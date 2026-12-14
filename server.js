'use strict';
/*
* TRPGセッションサーバー（Render無料枠向け）
* Node.js標準ライブラリのみ。npm依存なし。
* 状態はサーバーメモリ保持。GITHUB_TOKEN と GITHUB_DATA_REPO を設定すると、
* 全ルーム状態をGitHubリポジトリへJSON保存し、再起動時に復元する（未設定ならメモリのみ）。
* 将来の外部DB用に DATABASE_URL 環境変数の口だけ用意（未設定でも動作。設定時も現状は未使用）。
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL} = require('url');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL || ''; // 将来用。現状はメモリ保持のみ
if (DATABASE_URL) console.log('[info] DATABASE_URL is set (external DB not implemented yet; using in-memory store)');

// ---------- GitHub保存設定 ----------
// GITHUB_TOKEN（fine-grained PAT、対象リポジトリのContents read/writeのみ）と
// GITHUB_DATA_REPO（owner/repo）が両方ある場合のみ有効。トークンはログにも保存データにも出さない。
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_DATA_REPO || '';
const GH_BRANCH = process.env.GITHUB_DATA_BRANCH || 'main';
const GH_PATH = process.env.GITHUB_DATA_PATH || 'data/rooms.json';
const GH_API_BASE = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, ''); // テスト用モック差し替え口
const persistence = {
enabled: !!(GH_TOKEN && /^[^/\s]+\/[^/\s]+$/.test(GH_REPO)),
sha: null, // 保存ファイルの現在のblob sha（競合検出用）
dirty: false,
saving: false,
saveQueued: false,
lastSavedAt: null,
lastError: '',
debounceTimer: null,
firstDirtyAt: 0,
};
if (GH_TOKEN && !persistence.enabled) console.log('[warn] GITHUB_DATA_REPO が owner/repo 形式でないためGitHub保存は無効です');
if (persistence.enabled) console.log(`[info] GitHub保存 有効: ${GH_REPO} (${GH_BRANCH}:${GH_PATH})`);
else console.log('[info] GitHub保存 未設定（メモリのみで動作）');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 1024 * 1024; // 1MB
const MAX_LOGS = 2000;
const MAX_ROOMS = 200;

// ---------- ユーティリティ ----------
const id = (n = 8) => crypto.randomBytes(n).toString('hex');
const now = () => Date.now();
function hashPassword(password, salt) {
return crypto.scryptSync(String(password), salt, 32).toString('hex');
}
function verifyPassword(password, room) {
if (!room.passHash) return true;
const h = hashPassword(password || '', room.salt);
return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(room.passHash));
}
const clampStr = (s, max) => String(s == null? '': s).slice(0, max);
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n)? n: d;};

// ---------- 状態 ----------
const rooms = new Map(); // roomId -> room
const tokens = new Map(); // token -> {roomId, expires}

function newRoom(name, password) {
const salt = id(16);
return {
id: id(6),
name: clampStr(name || '無題のルーム', 60),
salt,
passHash: password? hashPassword(password, salt): '',
createdAt: now(),
seq: 0,
logs: [], // {seq, ts, speaker, kind:'chat'|'dice'|'system'|'secret', text, dice?}
characters: [], // キャラシ（簡易）
pawns: [], // 駒 {id,name,charId,x,y,color,initiative,hp,hpMax,mp,mpMax,san,sanMax,luck,luckMax}
turnPawnId: null,
round: 1,
};
}
function publicState(room) {
const { passHash, salt,...rest} = room;
return {...rest, hasPassword:!!passHash};
}
function addLog(room, speaker, kind, text, dice) {
const entry = { seq: ++room.seq, ts: now(), speaker: clampStr(speaker, 40), kind, text: clampStr(text, 2000)};
if (dice) entry.dice = dice;
room.logs.push(entry);
if (room.logs.length > MAX_LOGS) room.logs.splice(0, room.logs.length - MAX_LOGS);
return entry;
}

// ---------- SSE ----------
const sseClients = new Map(); // roomId -> Set<res>
function broadcast(room) {
markDirty(); // 状態変更はすべてここを通る（ログ・駒・キャラシ・手番）
const set = sseClients.get(room.id);
if (!set ||!set.size) return;
const payload = `data: ${JSON.stringify({ type: 'state', state: publicState(room)})}\n\n`;
for (const res of set) { try { res.write(payload);} catch (_) {}}
}
setInterval(() => { // keepalive（Renderの接続維持）
for (const set of sseClients.values()) for (const res of set) { try { res.write(': ping\n\n');} catch (_) {}}
}, 25000).unref();

// ---------- GitHub保存（Contents API） ----------
// 保存対象: 全ルーム（ログ・駒・キャラシ・行動順・合言葉ハッシュ＋salt）。
// 参加トークンと合言葉の平文は保存しない。復元後は同じルームID・合言葉で再参加できる。
function serializeRooms() {
return {
version: 1,
savedAt: new Date().toISOString(),
rooms: [...rooms.values()].map(r => ({...r})),
};
}
function restoreRoom(data) {
if (!data || typeof data !== 'object' || !data.id) return null;
const room = newRoom(data.name || '復元したルーム', '');
room.id = clampStr(data.id, 40);
room.salt = clampStr(data.salt, 64) || room.salt;
room.passHash = /^[0-9a-f]{64}$/.test(data.passHash || '') ? data.passHash : '';
room.createdAt = num(data.createdAt, now());
room.characters = Array.isArray(data.characters) ? data.characters.slice(0, 100).map(sanitizeCharacter) : [];
room.pawns = Array.isArray(data.pawns) ? data.pawns.slice(0, 100).map(p => sanitizePawn(p)) : [];
room.logs = Array.isArray(data.logs) ? data.logs.slice(-MAX_LOGS).map(l => ({
seq: num(l.seq), ts: num(l.ts, now()), speaker: clampStr(l.speaker, 40),
kind: ['chat', 'dice', 'system', 'secret'].includes(l.kind) ? l.kind : 'chat',
text: clampStr(l.text, 2000),
...(l.dice && typeof l.dice === 'object' ? { dice: l.dice } : {}),
})) : [];
room.seq = Math.max(num(data.seq), room.logs.reduce((a, l) => Math.max(a, l.seq), 0));
room.round = Math.max(1, num(data.round, 1));
room.turnPawnId = room.pawns.some(p => p.id === data.turnPawnId) ? data.turnPawnId : null;
return room;
}
function ghHeaders() {
return {
Authorization: `Bearer ${GH_TOKEN}`,
Accept: 'application/vnd.github+json',
'X-GitHub-Api-Version': '2022-11-28',
'User-Agent': 'trpg-session-server',
};
}
function ghFileUrl() {
const encPath = GH_PATH.split('/').map(encodeURIComponent).join('/');
return `${GH_API_BASE}/repos/${GH_REPO}/contents/${encPath}`;
}
async function ghFetch(url, options = {}) {
return fetch(url, { ...options, headers: { ...ghHeaders(), ...(options.headers || {}) },
signal: AbortSignal.timeout(15000) });
}
// 起動時復元。失敗してもサーバーは起動する（メモリのみで継続）。
async function loadFromGitHub() {
if (!persistence.enabled) return;
try {
const res = await ghFetch(`${ghFileUrl()}?ref=${encodeURIComponent(GH_BRANCH)}`);
if (res.status === 404) { console.log('[info] GitHub保存ファイルなし（初回保存で作成されます）'); return; }
if (!res.ok) throw new Error(`GET contents HTTP ${res.status}`);
const data = await res.json();
persistence.sha = data.sha || null;
const text = Buffer.from(String(data.content || '').replace(/\n/g, ''), 'base64').toString('utf8');
const parsed = JSON.parse(text);
let count = 0;
for (const r of (Array.isArray(parsed.rooms) ? parsed.rooms : [])) {
const room = restoreRoom(r);
if (room && rooms.size < MAX_ROOMS) { rooms.set(room.id, room); count++; }
}
persistence.lastSavedAt = parsed.savedAt ? Date.parse(parsed.savedAt) || null : null;
console.log(`[info] GitHubから ${count} ルームを復元しました`);
} catch (e) {
persistence.lastError = String(e.message || e);
console.log(`[warn] GitHub復元に失敗（メモリのみで継続）: ${persistence.lastError}`);
}
}
async function putToGitHub() {
const body = {
message: `trpg-session-server: save rooms ${new Date().toISOString()}`,
content: Buffer.from(JSON.stringify(serializeRooms()), 'utf8').toString('base64'),
branch: GH_BRANCH,
...(persistence.sha ? { sha: persistence.sha } : {}),
};
return ghFetch(ghFileUrl(), { method: 'PUT',
headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
async function saveToGitHub(reason) {
if (!persistence.enabled) return { ok: false, error: 'GitHub保存は未設定です' };
if (persistence.saving) { persistence.saveQueued = true; return { ok: true, queued: true }; }
persistence.saving = true;
try {
let res = await putToGitHub();
if (res.status === 409 || res.status === 422) {
// sha競合（他所で更新された等）: 最新shaを取り直して1回だけリトライ
console.log(`[warn] GitHub保存の競合 (HTTP ${res.status})。shaを取り直してリトライします`);
const cur = await ghFetch(`${ghFileUrl()}?ref=${encodeURIComponent(GH_BRANCH)}`);
if (cur.ok) persistence.sha = (await cur.json()).sha || null;
else if (cur.status === 404) persistence.sha = null;
res = await putToGitHub();
}
if (!res.ok) {
const hint = (res.status === 403 || res.status === 429) ? '（レート制限の可能性）' : '';
throw new Error(`PUT contents HTTP ${res.status}${hint}`);
}
const data = await res.json().catch(() => ({}));
persistence.sha = data.content?.sha || persistence.sha;
persistence.dirty = false;
persistence.firstDirtyAt = 0;
persistence.lastSavedAt = now();
persistence.lastError = '';
console.log(`[info] GitHubへ保存しました（${reason}、${rooms.size}ルーム）`);
return { ok: true, savedAt: persistence.lastSavedAt };
} catch (e) {
persistence.lastError = String(e.message || e);
console.log(`[warn] GitHub保存に失敗（セッションは継続）: ${persistence.lastError}`);
return { ok: false, error: persistence.lastError };
} finally {
persistence.saving = false;
if (persistence.saveQueued) { persistence.saveQueued = false; saveToGitHub('queued'); }
}
}
// 変更通知: 最後の変更から10秒後、遅くとも最初の変更から60秒以内に保存する
function markDirty() {
if (!persistence.enabled) return;
if (!persistence.dirty) persistence.firstDirtyAt = now();
persistence.dirty = true;
clearTimeout(persistence.debounceTimer);
const wait = Math.max(0, Math.min(10000, persistence.firstDirtyAt + 60000 - now()));
persistence.debounceTimer = setTimeout(() => { if (persistence.dirty) saveToGitHub('auto'); }, wait);
persistence.debounceTimer.unref?.();
}
function persistenceStatus() {
return {
enabled: persistence.enabled,
dirty: persistence.dirty,
saving: persistence.saving,
lastSavedAt: persistence.lastSavedAt,
lastError: persistence.lastError,
};
}

// ---------- ダイス ----------
function rollDie(sides) { return 1 + crypto.randomInt(sides);}

// コマンド解析。ダイスでなければ null。
// 対応: 1d100<=50 目星 / CCB<=70 / 2d6+3 / 3d6 / emo3<=5 検索 / 1d10>=8
function parseDice(rawText) {
let text = String(rawText).trim();
let secret = false;
if (/^(s|\/s|secret)\s+/i.test(text)) { secret = true; text = text.replace(/^(s|\/s|secret)\s+/i, '');}

// エモクロア判定: emo<個数><=<<目標値> [ラベル]
let m = text.match(/^emo(\d{1,2})\s*<=\s*(\d{1,2})\s*(.*)$/i);
if (m) {
const count = Math.min(20, Math.max(1, parseInt(m[1], 10)));
const target = parseInt(m[2], 10);
const label = m[3] || '';
const rolls = Array.from({ length: count}, () => rollDie(10));
const successes = rolls.filter(r => r <= target).length;
const crit = rolls.filter(r => r === 1).length;
const fumble = rolls.filter(r => r === 10).length;
const judge = successes > 0? `成功数 ${successes}`: '失敗';
return { secret, label, expr: `emo${count}<=${target}`, rolls, total: successes,
text: `[エモクロア判定] ${label? label + ' ': ''}emo${count}<=${target} → [${rolls.join(', ')}] ${judge}` +
(crit? `（1が${crit}個）`: '') + (fumble? `（10が${fumble}個）`: '')};
}

// CCB（CoC技能ロール）: CCB<=70 [ラベル]
m = text.match(/^ccb\s*<=\s*(\d{1,3})\s*(.*)$/i);
if (m) {
const target = parseInt(m[1], 10);
const label = m[2] || '';
const r = rollDie(100);
let judge;
if (r <= 5 && r <= target) judge = 'クリティカル！';
else if (r >= 96 && r > target) judge = 'ファンブル！';
else if (r <= Math.floor(target / 5)) judge = 'イクストリーム成功';
else if (r <= Math.floor(target / 2)) judge = 'ハード成功';
else if (r <= target) judge = '成功';
else judge = '失敗';
return { secret, label, expr: `CCB<=${target}`, rolls: [r], total: r,
text: `[CCB] ${label? label + ' ': ''}1d100<=${target} → ${r} ${judge}`};
}

// 汎用: NdM(+/-K) [(<=|>=)目標値] [ラベル]
m = text.match(/^(\d{1,3})d(\d{1,4})([+-]\d{1,4})?\s*(<=|>=)?\s*(\d{1,4})?\s*(.*)$/i);
if (m &&!(m[4] && m[5] === undefined)) {
const count = Math.min(100, Math.max(1, parseInt(m[1], 10)));
const sides = Math.min(1000, Math.max(2, parseInt(m[2], 10)));
const mod = m[3]? parseInt(m[3], 10): 0;
const cmp = m[4] || null;
const target = m[5]!== undefined? parseInt(m[5], 10): null;
const label = (m[6] || '').trim();
// ラベルが数字始まり等の誤検出を避ける: 比較なしでラベルが長い文章なら通常チャット扱い
if (!cmp && label &&!/^[^\s]{1,30}$/.test(label)) return null;
const rolls = Array.from({ length: count}, () => rollDie(sides));
const total = rolls.reduce((a, b) => a + b, 0) + mod;
let judge = '';
if (cmp && target!== null) {
const ok = cmp === '<='? total <= target: total >= target;
judge = ok? ' 成功': ' 失敗';
if (count === 1 && sides === 100 && cmp === '<=') {
if (total <= 5 && ok) judge = ' クリティカル！';
else if (total >= 96 &&!ok) judge = ' ファンブル！';
else if (ok && total <= Math.floor(target / 5)) judge = ' イクストリーム成功';
else if (ok && total <= Math.floor(target / 2)) judge = ' ハード成功';
}
}
const expr = `${count}d${sides}${mod? (mod > 0? '+' + mod: mod): ''}${cmp? cmp + target: ''}`;
return { secret, label, expr, rolls, total,
text: `[ダイス] ${label? label + ' ': ''}${expr} → [${rolls.join(', ')}]${mod? (mod > 0? '+': '') + mod: ''} = ${total}${judge}`};
}
return null;
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
const body = JSON.stringify(obj);
res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
res.end(body);
}
function readBody(req) {
return new Promise((resolve, reject) => {
let size = 0; const chunks = [];
req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy();} else chunks.push(c);});
req.on('end', () => {
if (!chunks.length) return resolve({});
try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
catch (_) { reject(new Error('bad json'));}
});
req.on('error', reject);
});
}
function authRoom(req, roomId, url) {
const room = rooms.get(roomId);
if (!room) return null;
const token = req.headers['x-room-token'] || url.searchParams.get('token') || '';
const t = tokens.get(token);
if (!t || t.roomId!== roomId || t.expires < now()) return null;
return room;
}
function issueToken(roomId) {
const token = id(24);
tokens.set(token, { roomId, expires: now() + 1000 * 60 * 60 * 24 * 7});
return token;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8'};
function serveStatic(res, file) {
const fp = path.join(PUBLIC_DIR, file);
if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end();}
fs.readFile(fp, (err, data) => {
if (err) { res.writeHead(404); return res.end('not found');}
res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-cache'});
res.end(data);
});
}

function sanitizeCharacter(c) {
c = c && typeof c === 'object'? c: {};
const stats = {};
if (c.stats && typeof c.stats === 'object') {
for (const [k, v] of Object.entries(c.stats).slice(0, 60)) stats[clampStr(k, 30)] = clampStr(v, 30);
}
return {
id: clampStr(c.id, 40) || id(6),
system: ['coc6', 'coc7', 'emoklore', 'generic'].includes(c.system)? c.system: 'generic',
name: clampStr(c.name || '名無し', 60),
player: clampStr(c.player, 40),
stats,
skills: clampStr(c.skills, 4000),
memo: clampStr(c.memo, 4000),
raw: c.raw? clampStr(JSON.stringify(c.raw), 20000): '',
updatedAt: now(),
};
}
function sanitizePawn(p, existing) {
p = p && typeof p === 'object'? p: {};
const base = existing || {};
const pick = (k, d) => (p[k]!== undefined? p[k]: (base[k]!== undefined? base[k]: d));
return {
id: clampStr(pick('id', id(6)), 40),
name: clampStr(pick('name', '駒'), 40),
charId: clampStr(pick('charId', ''), 40),
color: /^#[0-9a-fA-F]{6}$/.test(pick('color', ''))? pick('color'): (base.color || '#7c5cff'),
x: Math.min(100, Math.max(0, num(pick('x', 50), 50))),
y: Math.min(100, Math.max(0, num(pick('y', 50), 50))),
initiative: num(pick('initiative', 0)),
hp: num(pick('hp', 10), 10), hpMax: Math.max(0, num(pick('hpMax', 10), 10)),
mp: num(pick('mp', 10), 10), mpMax: Math.max(0, num(pick('mpMax', 10), 10)),
san: num(pick('san', 50), 50), sanMax: Math.max(0, num(pick('sanMax', 50), 50)),
luck: num(pick('luck', 50), 50), luckMax: Math.max(0, num(pick('luckMax', 50), 50)),
};
}

const server = http.createServer(async (req, res) => {
const url = new URL(req.url, 'http://localhost');
const parts = url.pathname.split('/').filter(Boolean);
try {
if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, rooms: rooms.size, persistence: persistenceStatus()});
if (req.method === 'GET' && url.pathname === '/api/persistence') return sendJson(res, 200, persistenceStatus());
if (url.pathname === '/' || url.pathname === '/index.html') return serveStatic(res, 'index.html');
if (url.pathname === '/app.js') return serveStatic(res, 'app.js');
if (url.pathname === '/style.css') return serveStatic(res, 'style.css');

// POST /api/rooms ルーム作成
if (req.method === 'POST' && url.pathname === '/api/rooms') {
if (rooms.size >= MAX_ROOMS) return sendJson(res, 503, { error: 'ルーム数が上限です'});
const body = await readBody(req);
const room = newRoom(body.name, body.password? String(body.password): '');
rooms.set(room.id, room);
addLog(room, 'システム', 'system', `ルーム「${room.name}」が作成されました`);
markDirty();
return sendJson(res, 201, { roomId: room.id, token: issueToken(room.id), state: publicState(room)});
}
// POST /api/import ルームJSONインポート（新規ルームとして復元）
if (req.method === 'POST' && url.pathname === '/api/import') {
const body = await readBody(req);
const data = body.data || body;
if (!data || typeof data!== 'object') return sendJson(res, 400, { error: 'JSONが不正です'});
const room = newRoom(data.name || 'インポートしたルーム', body.password? String(body.password): '');
room.characters = Array.isArray(data.characters)? data.characters.slice(0, 100).map(sanitizeCharacter): [];
room.pawns = Array.isArray(data.pawns)? data.pawns.slice(0, 100).map(p => sanitizePawn(p)): [];
room.logs = Array.isArray(data.logs)? data.logs.slice(-MAX_LOGS).map(l => ({
seq: num(l.seq), ts: num(l.ts, now()), speaker: clampStr(l.speaker, 40),
kind: ['chat', 'dice', 'system', 'secret'].includes(l.kind)? l.kind: 'chat',
text: clampStr(l.text, 2000),
})): [];
room.seq = room.logs.reduce((a, l) => Math.max(a, l.seq), 0);
room.round = Math.max(1, num(data.round, 1));
rooms.set(room.id, room);
addLog(room, 'システム', 'system', 'ルームをインポートしました');
markDirty();
return sendJson(res, 201, { roomId: room.id, token: issueToken(room.id), state: publicState(room)});
}

if (parts[0] === 'api' && parts[1] === 'rooms' && parts[2]) {
const roomId = parts[2];
const room = rooms.get(roomId);
if (!room) return sendJson(res, 404, { error: 'ルームが見つかりません'});

// GET /api/rooms/:id メタ情報（合言葉要否）
if (req.method === 'GET' && parts.length === 3) {
return sendJson(res, 200, { roomId: room.id, name: room.name, hasPassword:!!room.passHash});
}
// POST /api/rooms/:id/join
if (req.method === 'POST' && parts[3] === 'join') {
const body = await readBody(req);
if (!verifyPassword(body.password, room)) return sendJson(res, 403, { error: '合言葉が違います'});
return sendJson(res, 200, { roomId: room.id, token: issueToken(room.id), state: publicState(room)});
}

const authed = authRoom(req, roomId, url);
if (!authed) return sendJson(res, 401, { error: '参加トークンが必要です。再入室してください'});

// POST save（手動で今すぐGitHubへ保存）
if (req.method === 'POST' && parts[3] === 'save') {
const result = await saveToGitHub('manual');
return sendJson(res, result.ok ? 200 : 502, { ...result, persistence: persistenceStatus() });
}
// GET state / events(SSE) / export
if (req.method === 'GET' && parts[3] === 'state') return sendJson(res, 200, { state: publicState(room)});
if (req.method === 'GET' && parts[3] === 'export') return sendJson(res, 200, { data: publicState(room)});
if (req.method === 'GET' && parts[3] === 'events') {
res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no'});
res.write(`data: ${JSON.stringify({ type: 'state', state: publicState(room)})}\n\n`);
if (!sseClients.has(room.id)) sseClients.set(room.id, new Set());
sseClients.get(room.id).add(res);
req.on('close', () => sseClients.get(room.id)?.delete(res));
return;
}
// POST log（チャット／ダイス）
if (req.method === 'POST' && parts[3] === 'log') {
const body = await readBody(req);
const speaker = clampStr(body.speaker || '名無し', 40);
const text = clampStr(body.text, 2000).trim();
if (!text) return sendJson(res, 400, { error: '本文が空です'});
const dice = parseDice(text);
let entry;
if (dice) {
entry = addLog(room, speaker, dice.secret? 'secret': 'dice',
dice.secret? 'シークレットロール': dice.text,
dice.secret? { secret: true, expr: dice.expr}: { expr: dice.expr, rolls: dice.rolls, total: dice.total, label: dice.label});
// シークレットの実結果は投稿者本人にだけ返す
broadcast(room);
return sendJson(res, 201, { entry, secretResult: dice.secret? dice.text: undefined, state: publicState(room)});
}
entry = addLog(room, speaker, 'chat', text);
broadcast(room);
return sendJson(res, 201, { entry, state: publicState(room)});
}
// キャラシ upsert / delete
if (req.method === 'POST' && parts[3] === 'characters') {
const body = await readBody(req);
const ch = sanitizeCharacter(body.character || body);
const i = room.characters.findIndex(c => c.id === ch.id);
if (i >= 0) room.characters[i] = ch; else room.characters.push(ch);
broadcast(room);
return sendJson(res, 200, { character: ch, state: publicState(room)});
}
if (req.method === 'DELETE' && parts[3] === 'characters' && parts[4]) {
room.characters = room.characters.filter(c => c.id!== parts[4]);
broadcast(room);
return sendJson(res, 200, { state: publicState(room)});
}
// 駒 upsert / delete
if (req.method === 'POST' && parts[3] === 'pawns') {
const body = await readBody(req);
const incoming = body.pawn || body;
const existing = room.pawns.find(p => p.id === incoming.id);
const pawn = sanitizePawn(incoming, existing);
const i = room.pawns.findIndex(p => p.id === pawn.id);
if (i >= 0) room.pawns[i] = pawn; else room.pawns.push(pawn);
broadcast(room);
return sendJson(res, 200, { pawn, state: publicState(room)});
}
if (req.method === 'DELETE' && parts[3] === 'pawns' && parts[4]) {
room.pawns = room.pawns.filter(p => p.id!== parts[4]);
if (room.turnPawnId === parts[4]) room.turnPawnId = null;
broadcast(room);
return sendJson(res, 200, { state: publicState(room)});
}
// 行動順: next / set
if (req.method === 'POST' && parts[3] === 'turn') {
const body = await readBody(req);
const order = [...room.pawns].sort((a, b) => b.initiative - a.initiative);
if (!order.length) return sendJson(res, 400, { error: '駒がありません'});
if (body.action === 'set' && order.some(p => p.id === body.pawnId)) {
room.turnPawnId = body.pawnId;
} else {
const idx = order.findIndex(p => p.id === room.turnPawnId);
const next = order[(idx + 1) % order.length];
if (idx >= 0 && (idx + 1) % order.length === 0) room.round += 1;
room.turnPawnId = next.id;
addLog(room, 'システム', 'system', `ラウンド${room.round}：${next.name} の手番`);
}
broadcast(room);
return sendJson(res, 200, { state: publicState(room)});
}
}
return sendJson(res, 404, { error: 'not found'});
} catch (e) {
return sendJson(res, 400, { error: String(e.message || e)});
}
});

loadFromGitHub().finally(() => {
server.listen(PORT, () => console.log(`TRPG session server listening on ${PORT}`));
});
