# TRPGセッションルーム

みんなで使える、ココフォリア風のTRPGセッション用Webアプリです。
Node.js標準ライブラリのみで動くので、Render無料枠（512MB）でも軽く動きます。npm依存はありません。

## できること

- ルーム作成／参加（ルームID＋合言葉は任意）。リンクを開いてIDを入れれば誰でも同じルームに入れます
- 発言者名を切り替えてチャット（AIの名前もそのまま使えます）
- ダイスコマンド（チャット欄に打つと結果がログに流れます）
  - `1d100<=50 目星` 技能ロール（ハード／イクストリーム／クリティカル／ファンブル判定付き）
  - `CCB<=70 聞き耳` CoC技能ロール
  - `2d6+3`、`3d6` 汎用ダイス
  - `emo3<=5 検索` エモクロア判定（d10を3個振って5以下の成功数を数える）
  - 文頭に `s ` を付けるか「シークレット」にチェックすると、結果は自分にだけ表示されます
- キャラ駒：ボード上でドラッグ移動、HP／MP／SAN／幸運のバーと増減、行動順と手番管理
- キャラシ：CoC 6版／7版・エモクロア・汎用の簡易キャラシをルーム内で共有保存。JSONインポート／エクスポート対応（キャラシ作成ソフトのJSONを貼ると、名前・システム・能力値らしき項目を拾います）
- 同期：Server-Sent Eventsで、同じルームの全員の画面に数秒以内に反映されます
- GitHub保存（任意）：環境変数を設定すると、チャット履歴・駒・キャラシ・行動順をGitHubリポジトリへJSON保存し、サーバー再起動後に同じルームID・合言葉で復元できます（下記）
- ログのテキストコピー、ルーム全体のJSONエクスポート／インポート

## Renderへのデプロイ

### 方法A: GitHub連携（おすすめ）

1. このフォルダをGitHubリポジトリにpushします
2. [Render](https://render.com) にログインし、「New +」→「Blueprint」を選び、リポジトリを指定します（同梱の `render.yaml` が読まれ、無料プランで作成されます）
   - Blueprintが使えない場合は「New +」→「Web Service」でリポジトリを選び、以下を設定します
     - Runtime: Node
     - Build Command: （空欄）
     - Start Command: `node server.js`
     - Plan: Free
3. デプロイが終わると `https://<サービス名>.onrender.com` が発行されます。これを参加者に共有してください

### 方法B: 手動（GitHubを使わない場合）

Renderの無料Web Serviceは基本的にGit連携前提です。GitHubを使いたくない場合は、
Render公式の「Deploy to Render」ボタン用に公開リポジトリを用意するか、
方法Aの手順で非公開リポジトリを連携してください（非公開リポジトリでも連携できます）。

## GitHub保存の設定（チャット履歴などを消えないようにする）

Render無料枠は再起動でメモリが消えるため、ルーム状態をGitHubのプライベートリポジトリへ
JSON（既定 `data/rooms.json`）として保存する機能があります。変更後10秒（遅くとも60秒以内）に
自動保存し、画面の「今すぐ保存」ボタンでも保存できます。起動時に自動で復元します。
保存データには合言葉のハッシュのみ入り、平文や参加トークンは入りません（復元後は再参加で
トークンが再発行されます）。

### 1. データ用プライベートリポジトリを作る

1. GitHubで新しいリポジトリを作ります（例: `trpg-session-data`）。**必ず Private** にしてください
   （チャット履歴が入るため）
2. README付きで初期化しておくと、`main` ブランチができてスムーズです

### 2. fine-grained PAT（アクセストークン）を作る

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens**
   → Generate new token
2. Repository access: **Only select repositories** で、上記のデータ用リポジトリだけを選びます
3. Permissions → Repository permissions → **Contents: Read and write** だけを許可します
   （他の権限は付けない）
4. 有効期限を設定して生成し、トークンをコピーします

> ⚠️ トークンはパスワードと同じです。**コード・リポジトリ・チャット・Discord等に貼らない**でください。
> 入れる場所はRenderの環境変数だけです。漏れたら即座にGitHub側で失効（Revoke）してください。

### 3. Renderに環境変数を設定する

Renderダッシュボード → 対象サービス → Environment で以下を追加します
（Blueprint利用時は `render.yaml` の `sync: false` の口に入力欄が出ます）。

| 環境変数 | 値 | 必須 |
|---|---|---|
| `GITHUB_TOKEN` | 手順2のトークン | ○ |
| `GITHUB_DATA_REPO` | `owner/repo`（例: `yourname/trpg-session-data`） | ○ |
| `GITHUB_DATA_BRANCH` | 保存先ブランチ（既定 `main`） | 任意 |
| `GITHUB_DATA_PATH` | 保存ファイルパス（既定 `data/rooms.json`） | 任意 |

設定して再デプロイすると、画面上部に保存状態（保存済み時刻／エラー）が表示されます。
未設定の場合は従来通りメモリのみで動作します。

## ローカルで動かす

```bash
node server.js          # http://localhost:3000
PORT=8080 node server.js
```

## 制限事項（無料枠前提）

- **GitHub保存を設定しない場合、状態はサーバーメモリ保持です。** Render無料枠は15分無通信でスリープし、再起動・再デプロイでルームは消えます。GitHub保存を設定すれば再起動後に自動復元されます（保存は変更後10〜60秒のデバウンスのため、直前の数秒分は失われる可能性があります。大事な場面では「今すぐ保存」を押してください）。念のため、セッション前後のJSONエクスポートも併用できます
- スリープからの復帰に約1分かかります。セッション開始前に一度開いて起こしておくとスムーズです
- 合言葉はscryptハッシュで保存しますが、本格的な認証ではありません。個人情報や大事な秘密は書かないでください
- 将来の外部DB用に `DATABASE_URL` 環境変数の口だけ用意しています（現状は未使用）

## ファイル構成

- `server.js` … サーバー本体（API・ダイス・SSE同期）
- `public/index.html` / `public/app.js` / `public/style.css` … フロントエンド（スマホ優先）
- `render.yaml` … Render Blueprint設定（無料プラン、healthCheckPath: /healthz）
- `package.json` … startスクリプトのみ（依存なし）
