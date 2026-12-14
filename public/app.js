'use strict';
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
let roomId = localStorage.getItem('trpg.roomId') || '';
let token = localStorage.getItem('trpg.token') || '';
let state = null;
let es = null;

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  setTimeout(() => t.classList.add('hidden'), 3500);
}
async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-room-token': token } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function enterRoom(id, tok, st) {
  roomId = id; token = tok; state = st;
  localStorage.setItem('trpg.roomId', roomId);
  localStorage.setItem('trpg.token', token);
  $('#lobby').classList.add('hidden');
  $('#room').classList.remove('hidden');
  $('#roomInfo').classList.remove('hidden');
  connectSSE();
  render();
  refreshSaveStatus();
}
function leaveRoom() {
  if (es) es.close();
  roomId = ''; token = ''; state = null;
  localStorage.removeItem('trpg.roomId'); localStorage.removeItem('trpg.token');
  $('#lobby').classList.remove('hidden');
  $('#room').classList.add('hidden');
  $('#roomInfo').classList.add('hidden');
}
function connectSSE() {
  if (es) es.close();
  es = new EventSource(`/api/rooms/${roomId}/events?token=${encodeURIComponent(token)}`);
  es.onmessage = ev => {
    try { const d = JSON.parse(ev.data); if (d.state) { state = d.state; render(); } } catch (_) {}
  };
  es.onerror = () => { /* EventSourceが自動再接続。ダメならポーリングで補う */ pollOnce(); };
}
let pollTimer = null;
async function pollOnce() {
  if (!roomId || !token) return;
  try { const d = await api('GET', `/api/rooms/${roomId}/state`); state = d.state; render(); } catch (_) {}
  clearTimeout(pollTimer); pollTimer = setTimeout(pollOnce, 5000);
}

// ---------- ロビー ----------
$('#createRoom').onclick = async () => {
  try {
    const d = await api('POST', '/api/rooms', { name: $('#newRoomName').value, password: $('#newRoomPass').value });
    enterRoom(d.roomId, d.token, d.state);
    toast('ルームID: ' + d.roomId + '（共有用にコピーできます）');
  } catch (e) { toast(e.message); }
};
$('#joinRoom').onclick = async () => {
  const idv = $('#joinRoomId').value.trim();
  if (!idv) return toast('ルームIDを入れてください');
  try {
    const d = await api('POST', `/api/rooms/${encodeURIComponent(idv)}/join`, { password: $('#joinRoomPass').value });
    enterRoom(d.roomId, d.token, d.state);
  } catch (e) { toast(e.message); }
};
$('#importRoom').onclick = async () => {
  try {
    const data = JSON.parse($('#importRoomText').value);
    const d = await api('POST', '/api/import', { data: data.data || data, password: $('#importRoomPass').value });
    enterRoom(d.roomId, d.token, d.state);
    toast('インポートしました');
  } catch (e) { toast('インポート失敗: ' + e.message); }
};
$('#leaveRoom').onclick = leaveRoom;
$('#copyRoomId').onclick = async () => { await navigator.clipboard.writeText(roomId); toast('ルームIDをコピーしました'); };

// ---------- タブ ----------
document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tabpage').forEach(p => p.classList.toggle('hidden', p.id !== 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'chat') scrollChat();
});

// ---------- 描画 ----------
function render() {
  if (!state) return;
  $('#roomNameLabel').textContent = `${state.name}（ID: ${state.id}）`;
  $('#roundLabel').textContent = `ラウンド ${state.round}`;
  renderBoard(); renderPawns(); renderChat(); renderChars(); renderSpeakers();
}
function renderBoard() {
  const board = $('#board');
  board.querySelectorAll('.pawn').forEach(p => p.remove());
  for (const pawn of state.pawns) {
    const p = el('div', 'pawn' + (state.turnPawnId === pawn.id ? ' turn' : ''));
    p.style.left = pawn.x + '%'; p.style.top = pawn.y + '%';
    const face = el('div', 'face', (pawn.name || '?').slice(0, 2));
    face.style.background = pawn.color;
    p.append(face, el('div', 'pname', pawn.name), el('div', 'php', `HP ${pawn.hp}/${pawn.hpMax}`));
    makeDraggable(p, pawn);
    board.appendChild(p);
  }
}
function makeDraggable(node, pawn) {
  node.addEventListener('pointerdown', ev => {
    ev.preventDefault(); node.setPointerCapture(ev.pointerId);
    const board = $('#board'); const rect = board.getBoundingClientRect();
    const move = e => {
      const x = Math.min(100, Math.max(0, (e.clientX - rect.left) / rect.width * 100));
      const y = Math.min(100, Math.max(0, (e.clientY - rect.top) / rect.height * 100));
      node.style.left = x + '%'; node.style.top = y + '%';
      node.dataset.x = x; node.dataset.y = y;
    };
    const up = async () => {
      node.removeEventListener('pointermove', move); node.removeEventListener('pointerup', up);
      if (node.dataset.x !== undefined) {
        try { await api('POST', `/api/rooms/${roomId}/pawns`, { pawn: { id: pawn.id, x: +node.dataset.x, y: +node.dataset.y } }); }
        catch (e) { toast(e.message); }
      }
    };
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', up);
  });
}
const BAR_DEFS = [['hp', 'HP', '#e5534b'], ['mp', 'MP', '#4b8fe5'], ['san', 'SAN', '#b07ce5'], ['luck', '幸運', '#e5c14b']];
function renderPawns() {
  const wrap = $('#pawnList'); wrap.textContent = '';
  const order = [...state.pawns].sort((a, b) => b.initiative - a.initiative);
  if (!order.length) wrap.appendChild(el('p', 'hint', '駒がありません。「＋ 駒を追加」か、キャラシから駒化してください。'));
  for (const pawn of order) {
    const row = el('div', 'pawnRow' + (state.turnPawnId === pawn.id ? ' turn' : ''));
    const head = el('div', 'row');
    head.append(el('strong', null, (state.turnPawnId === pawn.id ? '▶ ' : '') + pawn.name));
    const ini = el('label', null, '行動順 '); ini.style.margin = '0';
    const iniInput = document.createElement('input'); iniInput.type = 'number'; iniInput.value = pawn.initiative; iniInput.style.width = '4.5rem';
    iniInput.onchange = () => updatePawn(pawn.id, { initiative: +iniInput.value });
    ini.appendChild(iniInput); head.appendChild(ini);
    const turnBtn = el('button', null, '手番にする'); turnBtn.type = 'button';
    turnBtn.onclick = async () => { const d = await api('POST', `/api/rooms/${roomId}/turn`, { action: 'set', pawnId: pawn.id }); state = d.state; render(); };
    const delBtn = el('button', null, '削除'); delBtn.type = 'button';
    delBtn.onclick = async () => { if (confirm(pawn.name + ' を削除しますか？')) { const d = await api('DELETE', `/api/rooms/${roomId}/pawns/${pawn.id}`); state = d.state; render(); } };
    head.append(turnBtn, delBtn);
    row.appendChild(head);
    const bars = el('div', 'bars');
    for (const [key, label, color] of BAR_DEFS) {
      const max = pawn[key + 'Max'];
      const bar = el('div', 'bar');
      const line = el('div', 'row'); line.style.margin = '0';
      line.append(el('span', null, `${label} ${pawn[key]}/${max}`));
      const minus = el('button', null, '−'); minus.type = 'button';
      const plus = el('button', null, '+'); plus.type = 'button';
      minus.onclick = () => updatePawn(pawn.id, { [key]: pawn[key] - 1 });
      plus.onclick = () => updatePawn(pawn.id, { [key]: pawn[key] + 1 });
      line.append(minus, plus);
      const track = el('div', 'track'); const fill = el('div', 'fill');
      fill.style.width = (max > 0 ? Math.max(0, Math.min(100, pawn[key] / max * 100)) : 0) + '%';
      fill.style.background = color; track.appendChild(fill);
      bar.append(line, track); bars.appendChild(bar);
    }
    row.appendChild(bars);
    wrap.appendChild(row);
  }
}
async function updatePawn(idv, patch) {
  try { const d = await api('POST', `/api/rooms/${roomId}/pawns`, { pawn: { id: idv, ...patch } }); state = d.state; render(); }
  catch (e) { toast(e.message); }
}
$('#addPawn').onclick = async () => {
  const name = prompt('駒の名前'); if (!name) return;
  const colors = ['#7c5cff', '#e5534b', '#2ea86b', '#4b8fe5', '#e58a4b', '#c24be5'];
  const d = await api('POST', `/api/rooms/${roomId}/pawns`, { pawn: { name, color: colors[state.pawns.length % colors.length], x: 20 + (state.pawns.length % 5) * 15, y: 50 } });
  state = d.state; render();
};
$('#nextTurn').onclick = async () => {
  try { const d = await api('POST', `/api/rooms/${roomId}/turn`, { action: 'next' }); state = d.state; render(); }
  catch (e) { toast(e.message); }
};

// ---------- チャット ----------
function renderChat() {
  const log = $('#chatLog'); const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  log.textContent = '';
  for (const l of state.logs) {
    const row = el('div', 'log ' + l.kind);
    row.append(el('span', 'who', l.speaker), el('span', 'body', l.text),
      el('span', 'time', new Date(l.ts).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })));
    log.appendChild(row);
  }
  if (nearBottom) scrollChat();
}
function scrollChat() { const log = $('#chatLog'); log.scrollTop = log.scrollHeight; }
function renderSpeakers() {
  const names = new Set();
  state.characters.forEach(c => { names.add(c.name); if (c.player) names.add(c.player); });
  state.pawns.forEach(p => names.add(p.name));
  const dl = $('#speakerList'); dl.textContent = '';
  for (const n of names) { const o = document.createElement('option'); o.value = n; dl.appendChild(o); }
}
$('#speaker').value = localStorage.getItem('trpg.speaker') || '';
$('#chatForm').onsubmit = async ev => {
  ev.preventDefault();
  const speaker = $('#speaker').value.trim() || '名無し';
  localStorage.setItem('trpg.speaker', speaker);
  let text = $('#chatText').value.trim();
  if (!text) return;
  if ($('#secretCheck').checked && !/^s\s/i.test(text)) text = 's ' + text;
  $('#chatText').value = '';
  try {
    const d = await api('POST', `/api/rooms/${roomId}/log`, { speaker, text });
    state = d.state; render(); scrollChat();
    if (d.secretResult) toast('シークレット結果: ' + d.secretResult);
  } catch (e) { toast(e.message); }
};
$('#copyLog').onclick = async () => {
  const text = state.logs.map(l => `${l.speaker}: ${l.text}`).join('\n');
  await navigator.clipboard.writeText(text); toast('ログをコピーしました');
};

// ---------- キャラシ ----------
const STAT_FIELDS = {
  coc6: ['STR', 'CON', 'POW', 'DEX', 'APP', 'SIZ', 'INT', 'EDU', 'HP', 'MP', 'SAN', '幸運'],
  coc7: ['STR', 'CON', 'POW', 'DEX', 'APP', 'SIZ', 'INT', 'EDU', 'HP', 'MP', 'SAN', '幸運'],
  emoklore: ['身体', '器用', '精神', '五感', '知力', '魅力', '社会', 'HP', 'MP', '運勢'],
  generic: ['HP', 'MP'],
};
function renderStatInputs(system, values = {}) {
  const wrap = $('#charStats'); wrap.textContent = '';
  const grid = el('div', 'statGrid');
  for (const f of STAT_FIELDS[system] || []) {
    const label = el('label', null, f);
    const input = document.createElement('input'); input.dataset.stat = f; input.value = values[f] ?? '';
    label.appendChild(input); grid.appendChild(label);
  }
  wrap.appendChild(grid);
}
$('#charSystem').onchange = () => renderStatInputs($('#charSystem').value, collectStats());
function collectStats() {
  const stats = {};
  document.querySelectorAll('#charStats input[data-stat]').forEach(i => { if (i.value !== '') stats[i.dataset.stat] = i.value; });
  return stats;
}
function fillCharForm(c) {
  $('#charId').value = c.id || '';
  $('#charSystem').value = c.system || 'generic';
  $('#charName').value = c.name || '';
  $('#charPlayer').value = c.player || '';
  renderStatInputs(c.system || 'generic', c.stats || {});
  $('#charSkills').value = c.skills || '';
  $('#charMemo').value = c.memo || '';
  $('#charFormTitle').textContent = c.id ? 'キャラシ編集: ' + c.name : 'キャラシ作成・編集';
}
$('#clearChar').onclick = () => fillCharForm({ system: $('#charSystem').value });
$('#saveChar').onclick = async () => {
  const character = {
    id: $('#charId').value || undefined,
    system: $('#charSystem').value,
    name: $('#charName').value.trim() || '名無し',
    player: $('#charPlayer').value.trim(),
    stats: collectStats(),
    skills: $('#charSkills').value,
    memo: $('#charMemo').value,
  };
  try {
    const d = await api('POST', `/api/rooms/${roomId}/characters`, { character });
    state = d.state; fillCharForm(d.character); render(); toast('キャラシを保存しました');
  } catch (e) { toast(e.message); }
};
function renderChars() {
  const wrap = $('#charList'); wrap.textContent = '';
  if (!state.characters.length) wrap.appendChild(el('p', 'hint', 'キャラシはまだありません。下のフォームかJSONインポートで追加してください。'));
  const sysLabel = { coc6: 'CoC6', coc7: 'CoC7', emoklore: 'エモクロア', generic: '汎用' };
  for (const c of state.characters) {
    const row = el('div', 'charRow');
    const head = el('div', 'row');
    head.append(el('strong', null, c.name), el('span', 'hint', `${sysLabel[c.system] || c.system}${c.player ? ' / PL: ' + c.player : ''}`));
    const edit = el('button', null, '編集'); edit.type = 'button'; edit.onclick = () => fillCharForm(c);
    const pawnBtn = el('button', null, '駒化'); pawnBtn.type = 'button';
    pawnBtn.onclick = async () => {
      const s = c.stats || {};
      const n = (v, d) => { const x = parseInt(v, 10); return Number.isFinite(x) ? x : d; };
      const d = await api('POST', `/api/rooms/${roomId}/pawns`, { pawn: {
        name: c.name, charId: c.id, x: 30, y: 40,
        hp: n(s.HP, 10), hpMax: n(s.HP, 10), mp: n(s.MP, 10), mpMax: n(s.MP, 10),
        san: n(s.SAN, 50), sanMax: n(s.SAN, 50), luck: n(s['幸運'], 50), luckMax: n(s['幸運'], 50),
        initiative: n(s.DEX, 0),
      } });
      state = d.state; render(); toast(c.name + ' を駒化しました');
    };
    const exp = el('button', null, 'JSONコピー'); exp.type = 'button';
    exp.onclick = async () => { await navigator.clipboard.writeText(JSON.stringify(c, null, 2)); toast('キャラシJSONをコピーしました'); };
    const del = el('button', null, '削除'); del.type = 'button';
    del.onclick = async () => { if (confirm(c.name + ' を削除しますか？')) { const d = await api('DELETE', `/api/rooms/${roomId}/characters/${c.id}`); state = d.state; render(); } };
    head.append(edit, pawnBtn, exp, del);
    row.appendChild(head);
    const statText = Object.entries(c.stats || {}).map(([k, v]) => `${k}:${v}`).join(' ');
    if (statText) row.appendChild(el('div', 'hint', statText));
    if (c.skills) row.appendChild(el('div', 'hint', c.skills.split('\n').slice(0, 6).join(' / ')));
    wrap.appendChild(row);
  }
}
// キャラシ作成ソフト等のJSONから拾える範囲で変換
function convertImportedChar(data) {
  const src = data.character || data.data || data;
  const flat = {};
  const walk = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 3) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, depth + 1);
      else if (typeof v === 'number' || typeof v === 'string') { if (!(k in flat)) flat[k] = v; }
    }
  };
  walk(src, 0);
  const pick = (...keys) => { for (const k of keys) if (flat[k] !== undefined && flat[k] !== '') return flat[k]; return ''; };
  const sysRaw = String(pick('system', 'gameSystem', 'システム') || '').toLowerCase();
  const system = sysRaw.includes('emo') || sysRaw.includes('エモ') ? 'emoklore'
    : sysRaw.includes('coc6') || sysRaw.includes('6版') ? 'coc6'
    : sysRaw.includes('coc') || sysRaw.includes('クトゥルフ') ? 'coc7' : 'generic';
  const stats = {};
  for (const f of ['STR', 'CON', 'POW', 'DEX', 'APP', 'SIZ', 'INT', 'EDU', 'HP', 'MP', 'SAN', '幸運', '身体', '器用', '精神', '五感', '知力', '魅力', '社会', '運勢']) {
    const v = pick(f, f.toLowerCase());
    if (v !== '') stats[f] = String(v);
  }
  let skills = '';
  if (Array.isArray(src.skills)) skills = src.skills.map(s => typeof s === 'object' ? `${s.name || ''} ${s.value ?? s.level ?? ''}`.trim() : String(s)).join('\n');
  else if (typeof src.skills === 'string') skills = src.skills;
  return {
    system,
    name: String(pick('name', 'characterName', 'キャラ名', '名前') || 'インポートしたキャラ'),
    player: String(pick('player', 'playerName', 'PL名') || ''),
    stats, skills,
    memo: String(pick('memo', 'note', 'メモ', 'profile') || ''),
    raw: src,
  };
}
$('#importChar').onclick = async () => {
  try {
    const data = JSON.parse($('#importCharText').value);
    const character = convertImportedChar(data);
    const d = await api('POST', `/api/rooms/${roomId}/characters`, { character });
    state = d.state; render(); toast(character.name + ' をインポートしました');
  } catch (e) { toast('インポート失敗: ' + e.message); }
};

// ---------- 入出力 ----------
$('#exportRoom').onclick = async () => {
  const d = await api('GET', `/api/rooms/${roomId}/export`);
  $('#exportText').value = JSON.stringify(d.data, null, 2);
};
$('#downloadRoom').onclick = async () => {
  const d = await api('GET', `/api/rooms/${roomId}/export`);
  const blob = new Blob([JSON.stringify(d.data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `trpg-room-${roomId}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};

// ---------- 起動時: 前回のルームに再接続 ----------
renderStatInputs('coc7');
(async () => {
  if (roomId && token) {
    try {
      const d = await api('GET', `/api/rooms/${roomId}/state`);
      enterRoom(roomId, token, d.state);
    } catch (_) { leaveRoom(); }
  }
})();

// ---------- GitHub保存状態 ----------
async function refreshSaveStatus() {
  try {
    const res = await fetch('/api/persistence');
    const p = await res.json();
    const label = $('#saveStatus');
    const btn = $('#saveNow');
    if (!p.enabled) { label.textContent = '保存: 未設定（メモリのみ）'; btn.classList.add('hidden'); return; }
    btn.classList.remove('hidden');
    if (p.lastError) label.textContent = '保存エラー: ' + p.lastError;
    else if (p.saving) label.textContent = '保存中…';
    else if (p.dirty) label.textContent = '未保存の変更あり（自動保存待ち）';
    else if (p.lastSavedAt) label.textContent = '保存済み ' + new Date(p.lastSavedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    else label.textContent = '保存: 有効（まだ保存なし）';
  } catch (_) {}
}
setInterval(refreshSaveStatus, 15000);
refreshSaveStatus();
$('#saveNow').onclick = async () => {
  try {
    await api('POST', `/api/rooms/${roomId}/save`);
    toast('GitHubへ保存しました');
  } catch (e) { toast('保存失敗: ' + e.message); }
  refreshSaveStatus();
};
