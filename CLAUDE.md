# CLAUDE.md

worldnine/scrapbox-cosense-mcp のフォーク。Claude.ai Custom Connector対応（HTTP transport）を追加。

経緯・却下した案・実測値は [DEVLOG.md](./DEVLOG.md)（追記のみ）。このファイルは「いまの正しい姿」で、前提が変わったら古い記述を消す。

## このフォークの追加分

- `src/http-server.ts` — Express + StreamableHTTPServerTransport（HTTP transportの本体）
- `src/auth/` — OAuth 2.1 認可サーバー兼リソースサーバー（Claude.ai / ChatGPT 両対応の唯一の認証手段）
- `src/session.ts` — 接続ごとの設定解決。利用者を分けるときの分岐は全部ここ
- `src/admin-server.ts` — 管理画面（別ポート）。招待の発行と、誰が登録して使っているかの一覧
- `src/index.ts` — `TRANSPORT=http` でHTTPモード、デフォルトはstdio（フォーク元互換）
- `Dockerfile` — node:22-slim マルチステージビルド
- `docker-compose.yml` — `.env`で環境変数管理、ポート4100で稼働中
  - **compose に書いていない環境変数は`.env`に足しても届かない。** `COSENSE_PROJECT_ALLOW_LIST`は
    2026-08-25 まで`environment:`に無く、設定しても無視される状態だった
- デフォルトformatを`scrapbox`に変更（`create-page.ts`、`insert-lines.ts`）
- Cosense記法ガイドは`get_notation_guide`ツールのレスポンスで提供（descriptionには最小限のコア記法＋「先にget_notation_guideを呼ぶ」指示のみ）
- 不明セッションに404を返してクライアントの再接続を誘導
- `src/prompts/discuss-page.ts` — MCP Prompt `discuss_page`（このページについて話す）。既定でリンク先1hop込み、合計上限 `COSENSE_PROMPT_MAX_CHARS`（既定200000）。リンク先ページを丸ごと単位で先に落とし、本体は守る
- `src/utils/cosense-url.ts` — Cosense URL → プロジェクト＋タイトル。**`_` を空白へ戻さない**（実在タイトルに本物の `_` があり、API は両者を同一視するので、デコードだけで足りる）。URL 内プロジェクトの許可検証のため、正規化は `routes/index.ts` のディスパッチ境界で許可検証より前に行う

## デプロイ状況

- Docker (port 4100) → Cloudflare Tunnel → `cosense-mcp.ojimpo.com`
- CF Tunnel設定: `/etc/cloudflared/config.yml`（sudo必要）
- **認証: OAuth 2.1（2026-08-24 デプロイ済み）。** 匿名の `/mcp` は 401。
  パスフレーズは `.env` の `MCP_OAUTH_PASSPHRASE`
- クライアント登録とトークンは named volume `oauth-data` の `/data/oauth-store.json`。
  **`docker compose down -v` を打つと全クライアントの再認可が必要になる**ので、`-v` は付けない
- **`TZ=Asia/Tokyo` を必ず渡す**（2026-09-02）。`docker-compose.yml` の既定値。
  `formatYmd` が `getFullYear` / `getMonth` / `getDate`（**プロセスのローカル時刻**）を使うので、
  TZ 未設定のコンテナ（＝UTC）だと `get_page` の `Created:` / `Updated:` が JST から1日ずれる
  - **実測: `2026-04-19 05:55 JST` 作成のページが `Created: 2026/4/18` と出ていた。**
    JST は UTC+9 なので、**00:00〜09:00 JST に作ったページは全部前日になる**（1日の 37.5%）
  - **静かに間違うのが厄介。** 日付は出るし、もっともらしい値なので気づけない。
    LLM にその日付を使わせると、そのまま誤った日付が下流に流れる
  - 見つかったのは [cosense-publish](https://github.com/ojimpo/cosense-publish) 側の
    「公開日 < 作成日」チェックが止めたから。**ずれが必ず「1日前」に倒れるので、あの網に必ずかかる**
  - **フォーク元（`worldnine/scrapbox-cosense-mcp`）の `formatYmd` も同一**だが、あちらは
    Docker を持たない（Docker 化はこのフォークだけ）ので、ホストの TZ に従って正しく出る。
    **上流のバグではなく、このフォークのコンテナ設定の穴だった**
- ロールバック用: イメージ `cosense-mcp-cosense-mcp:rollback-20260824`、`.env.bak.20260824`
- **`COSENSE_ENABLE_DELETE=true`（2026-08-24 有効化）。** `delete_page` / `rewrite_page` が
  `tools/list` に出ている（13ツール）。Claude.ai 側は `Delete page` を「都度確認」に自動分類した。
  無効に戻すなら `.env` の行を消して再起動すればよい（コネクタの再追加は不要）

## 認証（OAuth 2.1）

**リモート公開でOAuth以外の選択肢は無い。** ChatGPTのMCPコネクタはOAuth 2.1しか受け付けず、
APIキーもカスタムヘッダもサポートしない（`https://developers.openai.com/apps-sdk/build/auth`）。
Claude.aiの`static_headers`はbeta。両方から使う前提なら OAuth 一本になる。

実装は`src/auth/`。SDK 1.29.0 の `mcpAuthRouter` に載せているが、**SDKだけでは足りない部分がある**:

- **audience（RFC 8707 `resource`）をSDKは一切検証しない。** `AuthInfo.resource` を設定しても
  `requireBearerAuth` は見ていない。他リソース向けに発行されたトークンの持ち込みを防ぐのは
  `CosenseOAuthProvider.verifyAccessToken` の責任。消すと仕様のMUST違反になる
- **`createOAuthMetadata` は `authorization_response_iss_parameter_supported` を出さない。**
  これが無いと ChatGPT はコールバックごとに異なるリダイレクトURIを使う。
  `src/auth/index.ts` で拡張済みメタデータを `mcpAuthRouter` より先にmountして上書きしている。
  順番を入れ替えるとSDK側の素のメタデータが勝つので注意
- **RFC 9728 のメタデータをSDKはパス付きURLにしか置かない。** パス無しを見に来るクライアントのため
  `/.well-known/oauth-protected-resource` にも同じ内容を置いている

### 利用者ごとの分離（2026-08-29）

単独利用前提だったところに、パスフレーズごとの「誰か」を入れた。`MCP_USERS_FILE`（未設定なら
従来どおり単独利用）。**設定の流れは `パスフレーズ → UserProfile → AuthInfo.extra → SessionConfig
→ createServer` の一本道**で、途中で `process.env` を読み直さないこと。読み直した瞬間に
プロセス全体で1つの設定に戻る。

- **`src/session.ts` の `resolveSessionConfig` が唯一の接続点。** 認可の結果から
  「どのプロジェクトに・どのSIDで・どこまでできるか」を決める。要はここのフォールバックが全部
- **利用者を特定できなければ既定に落とす。** stdio と users.json 未使用の構成のための道で、
  そこでは「既定＝運用者本人」なので問題にならない
- **`sidSource: 'consent'` の利用者は、絶対にサーバーのSIDへフォールバックさせない。**
  復号できなければSID無し（＝書き込みが認証エラー）で止める。「書けない」より
  「他人の権限で書けた」ほうが桁違いに悪い
- **プロジェクトを絞った接続には `resources` を返さない。** あれは起動時に既定プロジェクトから
  一度だけ取ったページ一覧なので、そのまま返すとその接続が触れないプロジェクトの一覧が漏れる
- **許可リストは柵であると同時にメニュー。** `describeProjectName`（`src/session.ts`）が
  ツールスキーマに候補を書く。ここを固定にすると、友人のクライアントに運用者のプロジェクト名が並ぶ
- **`tools/list` で `annotations`（`readOnlyHint` / `destructiveHint`）を宣言している**（`src/index.ts` の `ListTools` 末尾、ツール名で振り分け）。
  未宣言だと MCP 仕様の既定で全ツールが「破壊的な書き込み」扱いになり、ChatGPT が呼ぶたびに確認ダイアログを出して止まる。
  ツールを足すときは `readOnly` / `destructive` の集合に入れること。ChatGPT が書き込みの確認を出さなくなるかは未確認
- 破壊的ツールは `tools/list` に出さない側を先に効かせる。実行時ゲートもあるが、見えていると
  クライアントは「使える」と判断して提案してくる
- **パスフレーズ＝IDなので、重複は二重に弾く。** 起動時（`assertDistinctPassphrases`）で
  見抜けるのは「同じ文字列」と「平文とそのハッシュ」まで。**別々のソルトでハッシュ化された
  同一パスフレーズは原理的に検出できない**（それが scrypt の目的）ので、`authenticate` が
  複数一致で例外を投げる側も要る。黙って先頭を採ると、渡した相手が別人として振る舞い、
  本人も運用者も気づかない

**`index.ts` は import しただけでサーバーが起動するので、テストから読めない。** 分岐のある部分は
`src/session.ts` に出してテストしてある。`index.ts` はフォーク元のファイルなので、
マージコストを避けるため差分は最小に留めている（`tools` 配列が `session.enableDelete` を
見ていることだけは目視確認）。

### 招待と管理画面（2026-08-29）

利用者を1人増やすのに「JSONを編集して再起動」を要求すると、運用者しか動けない。
招待は**権限を先に確定させた使い捨ての合言葉**で、受け取った本人が同意画面で
パスフレーズとSIDを入れて登録を完了する。`MCP_USERS_STORE` を設定したときだけ有効。

- **利用者のソースは2系統ある。** `users.json`（静的・手書き）と `MCP_USERS_STORE`（実行時に増減）。
  **合成の順番が効いている** — 静的が先。逆にすると、保存先のレコードが `default` を名乗って
  運用者のSIDとプロジェクトを継承できてしまう
- **招待の消費は登録が全部通ってから。** 照合の時点で消費すると、パスフレーズの入力ミス1回で
  招待が消え、運用者が発行し直す羽目になる
- **登録時に「そのパスフレーズは使われているか」を必ず見る。** 通すと、以後その2人は
  どちらも認証できなくなる（複数一致で撥ねられる）
- **管理画面は運用者のパスフレーズだけで入る。** 利用者のもので入れると、招待された人が
  招待する側に回れる
- **利用者を消したら認可も落とす。** トークンを残すと、消したはずの人が寿命の分だけ使い続けられる。
  同時に鍵材料が消えるので、保存されていたSIDは永久に読めなくなる（これは仕様）

#### 管理画面のURL（arigato-nas の実際の構成）

管理画面は MCP とは**別ポート（4103）**。**`/etc/cloudflared/config.yml` の ingress に
4103 を足さないこと。** 足した瞬間にログイン画面がインターネットに晒される。

arigato-nas には `*.arigato-nas` を配る仕組みが既にあり、**新しく何も足さずにそこへ載せられる**
（2026-08-29 に実地調査）:

```
Tailscale Split DNS:   arigato-nas ドメイン → 100.85.219.71
AdGuard Home の書き換え: *.arigato-nas → 100.85.219.71   （ワイルドカード1本）
Nginx Proxy Manager:    :80 で 27個の *.arigato-nas を配信
```

NPM の既存のプロキシホストは全部 **`http://172.17.0.1:<port>`**（docker ブリッジのゲートウェイ
＝ホスト）を向いている。同じ形に合わせる:

1. `.env` に `MCP_ADMIN_BIND=172.17.0.1` と `MCP_ADMIN_PORT=4103`
   （`127.0.0.1` だと**NPMのコンテナから届かない**。0.0.0.0 は広すぎる）

**ポートを決める前に空きを確認すること。** 2026-08-29 に 4101 で組んだら
`otp-mcp` が2週間前から使っていて、`docker compose up` がバインドに失敗し
本番が数分余計に落ちた。`ss -ltn | grep -oE ':41[0-9]{2}'` を先に見る。
compose 側のポートは `${MCP_ADMIN_PORT}` を使って**1箇所で決まる**ようにしてある
——両側にベタ書きすると、`.env` を変えてもコンテナの中と外がズレて
「起動しているのに繋がらない」を作れる。
2. NPM に `cosense-mcp.arigato-nas` → `http://172.17.0.1:4103` を追加
3. `http://cosense-mcp.arigato-nas` で開ける。スマホからも Tailscale 経由で同じURL

**HTTPSではない。** NPM は :443 をホストに公開しておらず、この構成の27サービス全部が
HTTP。経路は Tailscale（WireGuard）なので盗聴の心配は無く、セッションcookieの `Secure` は
`req.secure` 判定なので自動的に付かない。

**NPM の :80 は 0.0.0.0 に公開されている**ので、LAN上の機器からも届く（他の27サービスと同条件）。
インターネットからは届かない。管理画面はパスフレーズで守られるが、LANに出ている点は認識しておく。

##### docker0 の IP が変わると、コンテナが「Up」のまま 502 になる（2026-10-24、恒久対策済み）

`MCP_ADMIN_BIND` は docker0 のアドレスそのもの。2026-10-24 に `/etc/docker/daemon.json` へ
`default-address-pools` を足して docker を再起動したところ、docker0 が `172.17.0.1` → `10.200.0.1` に移り、
旧アドレスへのバインドが失敗した。**コンテナはネットワーク無しで `Up` と表示され続け、ホストのポートが
待ち受けないので、Tunnel が 502 を返す**。コードの不具合ではない。NPM の転送先（39件）も同じ理由で全滅した。

**恒久対策: `daemon.json` に `"bip": "172.17.0.1/16"` を入れて docker0 を固定した。** `default-address-pools` は
ユーザー定義ネットワーク用で、docker0 の IP は決めない。`bip` が無いと、プールを足しただけで docker0 まで動く。
**`daemon.json` を触るときは `bip` を消さない。**

切り分けは `ss -ltn | grep :4100` と `docker inspect -f '{{json .NetworkSettings.Networks}}'`（`{}` なら異常）。
`ip -br addr show docker0` の IP が `.env` の `MCP_ADMIN_BIND` と NPM の転送先に一致しているかを見る。

##### `tailscale serve` を使うなら、先に Funnel を確認する

arigato-nas は `:443` と `:8443` の両方が **Funnel オン**（`/spotify-liked` 等を公開中）。
この状態で `tailscale serve --bg 4103` を打つと、管理画面が `:443` の `/` に載り、
**そのままインターネットに公開される**。`funnel` と打ち間違えなくても同じ結果になる。

```bash
tailscale serve status --json | jq .AllowFunnel   # true のポートに serve してはいけない
```

`tailscale service`（VIPサービス）で専用の名前を作る手もあるが、**1.102.2 のCLIは `list` しか
持たず、広告する側にはなれない**（`--advertise-services` が無い）。専用の MagicDNS 名が要るなら
サイドカーで tailscaled を別ノードとして動かすことになるが、**上のNPM構成があるので出番は無い**。

#### 1Passwordが管理画面のパスフレーズを保存しない（2026-08-29、未解決）

**深追いしないこと。** 手動でアイテムを作れば入力補完は効き、実用上はそれで足りる。
以下は「同じ順番で潰し直さない」ための記録。

フォーム側の標準的な対応は入れ終わっている（`src/auth/admin-pages.ts`、`pages.ts`）:

- フォームに `autocomplete="off"` を付けない（補完では無視されるが、**保存の判定には効く**）
- `autocomplete="username"` の**編集可能な**入力欄を置いて対にする。
  `readonly` / `tabindex="-1"` にすると「入力できない欄」として候補から外れて効かない（実測）
- 同意画面は `type=password` が2つ（passphrase と sid）あってパスワード変更フォームに見えるので、
  SID と招待コードに `data-1p-ignore` / `data-lpignore` を付けて候補から外す

潰した仮説:

| 仮説 | 結果 |
|---|---|
| HTTP だから | ✗ `nginx.arigato-nas` は保存できている |
| `.arigato-nas` が公開サフィックスに無いから | ✗ 同上 |
| CSP `default-src 'none'` が拡張のiframeを塞いでいる | ✗ **アイコンは出る**。緩めた変更は根拠が消えたので戻した |
| 同意画面が別オリジン(claude.ai)へリダイレクトするから | 管理画面は同一オリジン完結なので、こちらには当てはまらない |

残っている有力な説は「**1Password が `arigato-nas` 全体を1サイトとして扱っていて、
既存の別エントリがあるため新規保存を提案しない**」。確かめるにはパスフレーズ欄の
アイコンを開いて、他の `*.arigato-nas` の資格情報が候補に出るか見る。

### SIDの封筒暗号（2026-08-29）

**鍵はアクセストークンから導く。** ストアはトークンをSHA-256ハッシュでしか持たないので、
平文のトークンはクライアントにしか無い。だからディスク上には復号できない暗号文だけが残る。

代案を潰した理由も書いておく:

- 環境変数のマスターキー → 運用者が読めるので、ディスク漏洩にしか効かない
- パスフレーズ由来 → 平文鍵をメモリにしか置けず、**再起動のたびに全員再入力**になる

SID本体はグラント単位のDEKで1回だけ暗号化し、DEKだけをトークンごとに包む。鍵の連鎖は
**認可コード → アクセス/リフレッシュトークン**。踏むと痛い点:

- **リフレッシュでは、ローテーション前のトークンで包み直す。** ここを落とすとそのSIDは
  二度と開けない。2世代連続でローテートするテストがある
- **リフレッシュトークンが期限切れ＝そのSIDは永久に復号不能。** バグではなく仕様。
  復旧手段を用意する＝運用者が開ける鍵を持つ、なので両立しない
- **これはE2Eではない。** サーバーはCosense APIを叩く瞬間に平文を持つ。運用者がコードを
  書き換えれば読める。守れるのは「保存されたものから漏れないこと」だけ
- **平文のSIDをログに出さない。** `AuthInfo.extra.cosenseSid` から下流だけに存在する

**ストアの `version` は上げない。** `sids` フィールドは `?? {}` で吸収している。
バージョンを上げると全クライアントが再登録・再認可になる（＝利用者からは「突然切れた」に見える）。
互換性は `src/__tests__/auth/store-compat.test.ts` で固定してある。

### セッションはトークンではなく認可に縛る（2026-08-29）

`transports` は `Mcp-Session-Id` で引くだけだったので、有効なトークンを持つ別人が
セッションIDを知っていればそのセッションに乗れた。全員が同じ権限のうちは実害ゼロだが、
利用者を分けた瞬間に権限の乗っ取りになる。

- **所有者キーは `grantId`。トークン値ではない。** リフレッシュでトークンはローテートするので、
  トークンを鍵にすると1時間ごとに全セッションが切れる
- **拒否は 404。** 403 だと「そのセッションIDは実在する」と教えることになる
- POST / GET / DELETE の**3経路すべて**で照合する

### 同意画面で踏んだ罠（2026-08-24、本番で2回失敗した）

**どちらも curl では再現しない。** CSPもフォームの暗黙送信もブラウザ側の挙動なので、
curlプローブとJestの結合テストは壊れたフローを全部素通りした。同意画面を触ったら
**実ブラウザで1回通すまで直ったと思わないこと**。

- **CSPの`form-action`はリダイレクト先にも適用される。** `form-action 'self'` だけだと、
  承認後の `302 → https://claude.ai/api/mcp/auth_callback` をブラウザがブロックする。
  サーバーログには `consent approved` が出ているのに、利用者には「ボタンを押しても無反応」に見える。
  同意画面を出す時点の `redirect_uri` のオリジンを `form-action` に足すこと（クライアントごとに違う）
- **HTMLの暗黙送信はDOM順で最初のsubmitボタンを送る。** `Deny` を先に置くと、
  パスフレーズ欄でEnterを押した利用者が拒否を送る。`Approve` をDOM上で先に置き、
  見た目の並びはCSSの `order` で調整する。`Deny` には `formnovalidate` が要る
  （パスフレーズ欄が `required` なので、無いと拒否すらできない）
- **承認は冪等にしておく。** pendingを承認時に消すと、二重送信・戻るボタン・
  リダイレクトが見えなかった押し直しが全部「expired」の行き止まりになる。
  pendingはTTLまで残し、同じ認可コードを返す（コードの単発性はトークンEP側で担保される）
- **リダイレクトに付ける`iss`は、メタデータの`issuer`と文字列完全一致でなければならない（RFC 9207）。**
  `issuerUrl.origin`は末尾スラッシュを落とすが、`createOAuthMetadata`が返す`issuer`（`issuerUrl.href`由来）は
  付いたまま——1文字だけズレる。ChatGPTはこれを厳密比較していて、不一致だと**同意画面の承認自体は
  成功したように見えるのに**、リダイレクト後に黙って捨てて`/authorize`からやり直す。サーバーログには
  `consent approved`が複数回並ぶだけで例外もエラーも出ない。`iss`は必ず`issuerUrl.href`を使うこと
  （`.origin`ではない）。2026-08-27にChatGPT接続で発生、`provider.ts`の`approve()`/`deny()`両方が該当していた

**ログのミドルウェアはOAuthルーターより先にmountする。** 後ろに置くと `/authorize`・`/token`・
`/oauth/consent` が一切ログに残らず、認可の失敗を追う手段が無くなる。上の2つはログを出して初めて
「1回目の承認は成功していた」と分かった。

`Claude.ai` は `initialize` の前に `server/discover`（公開仕様に無い独自メソッド）をセッション無しで
投げてくる。**400を返すのが仕様どおり**なので直す対象ではない
（MCP Streamable HTTP: "Servers that require a session ID SHOULD respond to requests without an
`Mcp-Session-Id` header (other than initialization) with HTTP 400 Bad Request"）。
クライアントは`initialize`にフォールバックする。ログの文言だけ、事故に見えないようにしてある。

**Claude.ai は `Origin` ヘッダを送らない**（2026-08-24 に本番ログで実測。実リクエストに
`[origin]` の行が1つも出ない）。ブラウザではなくサーバー間で呼んでいるため。

**`Origin` 検証は既定で report モード。** 仕様は検証をMUSTと書いているが、**既定を enforce にすると
未知のクライアントが `Origin` を送ってきた瞬間に本番が落ちる**。`MCP_ALLOWED_ORIGINS` を明示したときだけ
拒否に切り替わる。実トラフィックのログ（`[origin] would block ...`）を見てから締めること。
ブラウザ以外は `Origin` を送らないので、**ヘッダが無いリクエストは常に通す**（ここで弾くと
Claude.ai / ChatGPT のサーバー間呼び出しが全滅する）。

**トークンの失効は認可単位。** アクセスとリフレッシュは同じ `grantId` で束ねてあり、
どちらを取り消しても対で消える（RFC 7009 2.1）。リフレッシュのローテーション時も `grantId` を
引き継ぐ — ここで新しいIDを振ると、古い世代が取り残されて失効しない。

リソース識別子は `<MCP_PUBLIC_URL の origin>/mcp`。**利用者が入力するURLと完全一致していないと
再認可ループに入る**ので、`MCP_PUBLIC_URL` を変えるときはクライアント側の登録も揃えること。

`TRANSPORT=http` で認証が1つも設定されていないと**起動を拒否する**（`MCP_ALLOW_UNAUTHENTICATED=true`
で明示的にオプトアウト可）。旧実装は `if (authToken)` の内側で認証ミドルウェアをmountしていたため、
`.env` の `MCP_AUTH_TOKEN` がコメントアウトされているだけで**認証ごと消える**という失敗の仕方をした。
2026-08-24 時点の本番はその状態で、URLを知っていれば誰でも非公開プロジェクトを読み書きできた。

### 共有サーバーの WebSocket ユーザー ID 混同（2026-10-29 修正）

`@cosense/std` 0.29.14 の `websocket/pull.js` は userId をモジュール全体で1つだけキャッシュする。
別の SID で書くと、最初の利用者の ID を commit に付けて `Your session is invalid.` になる。
読み取りは成功するので SID 失効に見えるが、取り直しても根本解決にならない。

- `scripts/patch-cosense-user-cache.mjs` が userId のキャッシュを除く。毎回その SID でプロフィールを取得する
- npm の postinstall / prebuild / pretest と、Docker 本番ステージの install 後に適用する。`--ignore-scripts` で導入するときは明示的に実行する
- 修正前後の SHA-256 を照合し、未知のソースなら停止する。依存更新時は upstream の修正を確認し、このパッチ・ハッシュ・テストを見直す。更新後も黙って古い置換を続けない
- `scripts/test-cosense-user-isolation.mjs` は実ライブラリを使い、架空の2アカウントの順次・並行処理と失効セッションの拒否を検証する。ネットワーク・実 SID は使わない
- Hermes の既存認証で nbca-kit の `apto テスト` を作成・追記・読み直し、作成者・最終更新者 apto を確認。`kouki` 拒否も維持。Slack 経由でモデルを通す確認は別途残る
- 退避は `~/.hermes/backups/cosense-user-cache-20261029-091230/`、旧 Docker イメージは `cosense-mcp-cosense-mcp:rollback-user-cache-20261029`

### Cosense の websocket プロトコル変更への暫定パッチ（2026-11-01）

2026-10-31 に Cosense が websocket のプロトコルを変え、`@cosense/std` 0.29.14 の SID 書き込みが全部、応答が返らず止まった。
ブラウザは接続時に `auth: { protocolVersion: 2 }` を送り、`commit` / `room:join` を `socket.io-request` で包まず直接 emit する。
旧形式のままでも接続は受け付けられるので、**エラーにならず待ち続ける**のが厄介（`push` はタイムアウトで回数制限なしに再送する）。

- `scripts/patch-cosense-protocol.mjs` が `socket.js` と `emit.js` を直す。ユーザー ID キャッシュのパッチと同じく SHA-256 を検査し、未知の版なら停止する。postinstall / prebuild / pretest と Docker に組み込み済み。テストは `scripts/test-cosense-protocol.mjs`
- 依存を更新するときは、新しい版が protocol 2 を話すか確認し、パッチ・ハッシュ・テストを見直す。**黙って古い置換を続けない**
- `writePage`（`src/page-writer.ts`）は SID 経路で自前のソケットを持ち、`COSENSE_REQUEST_TIMEOUT_MS` で打ち切る。ライブラリ任せにしない
- 再発したら、ブラウザ（Playwright に SID を渡す）の websocket フレームを読み取り専用で捕まえて、今のプロトコルと比べる。**socket.io の接続が成功することは、プロトコルが合っている証拠にならない**

## 変更時の手順

```bash
npm run build
docker compose down && docker compose build && docker compose up -d
```

tool description（ツール名・スキーマ含む）を変更した場合、**Claude.ai は設定画面でコネクタを開いた時点で
`tools/list` を取り直す**。削除→再追加までは要らない（2026-08-24、`COSENSE_ENABLE_DELETE` で
ツールが11→13に増えたとき、再認可も再追加もせずに反映されたのを実測）。
反映されないときの最終手段として削除→再追加が使える。
ただしハンドラー側ロジック変更（formatデフォルト、`get_notation_guide`が返す記法ガイド本文等）はサーバー再起動のみで反映。
記法ガイドを育てる変更は`buildNotationGuide`（`src/utils/notation-config.ts`）側に入れること — descriptionを触ると再登録が必要になる。

## フォーク元の更新取り込み

```bash
git fetch upstream
git merge upstream/main
```

現在の取り込み済み地点: upstream `e5510c3`（v0.13.0 = #78 HTTP transport + #79 PAT、2026-10-21）。

### upstream への HTTP transport の持ち込み（進行中）

#67 で合意した順番: SDK 1.x（upstream が #72 で実施）→ `createServer()` 化（#76、マージ済み）→
`TRANSPORT=http`（#78、2026-10-19 マージ済み）→ **OAuth 2.1（PR 4 = [#81](https://github.com/worldnine/scrapbox-cosense-mcp/pull/81)、
2026-10-21 に提出、レビュー待ち）**。#77 で合意済み
（案A=OAuth 2.1、トークンは `MCP_OAUTH_STORE` のファイル、PR 3 / PR 4 に分ける）。
upstream に入れるのは「各自が自分の資格情報で自分用サーバーを立てる」範囲だけで、
招待・ユーザー管理・管理画面・SID の保管はフォークに残す（worldnine の方針）。

- **upstream の `createServer` は引数なしの包み直し、フォークのは `SessionConfig` を受け取る。**
  `src/index.ts` は取り込みのたびに衝突するので、フォーク側を採る（2026-10-06 の #76 取り込みでもそうした）
- **PAT（#79）は取り込み済み。** `resolveCredential(sid)` は SID が無いと環境変数の `COSENSE_MCP_PAT` に落ちる。
  これは利用者を分けた構成では穴になる——`sidSource: 'consent'` の友人が SID を復号できなかったとき、
  運用者の PAT で書けてしまう。そこで `SessionConfig.allowServerToken`（consent なら false）を作り、
  `withServerToken()`（AsyncLocalStorage、`src/utils/auth.ts`）で **呼び出し境界の2箇所だけ**
  （`routes/index.ts` の CallTool と `index.ts` の ReadResource）を包んでいる。ハンドラに引数を通さないのは、
  ツールを足した人が忘れた時点で穴になるから。テストは `routes-project-allow-list.test.ts` の末尾。
  upstream に持ち込む PR 4 には含めない（利用者の分離はフォークに残す範囲）
- **`rename_page` は SID 専用のまま。** 編集 API で1行目の `_update` がリネームになるか未確認なので、
  PAT 対応にしていない。確かめるなら実際の PAT で検証してから
- **PR 81 の中身と、入れなかったもの。** ブランチは `feat/oauth-2.1`（upstream の `e5510c3` から切った。
  フォークの `src/auth/` を1人用に削って移植）。入れたのは OAuth 本体・セッションの所有者検証・
  `MCP_TRUST_PROXY`・`express.json()` の失敗応答・`cors` 依存の削除。**入れていないのは、固定 Bearer（案B、
  #77 で不要と決まった）、CORS、Origin 検証、招待・管理画面・SID の封筒暗号・`allowServerToken`。**
  後ろの3つは今もフォークの `http-server.ts` / `auth/` にだけある。CORS と Origin 検証は、欲しければ
  別 PR で worldnine に相談する約束（PR 81 の本文に書いた）
- **認証は `ConsentAuthenticator`（`src/auth/authenticator.ts`）に切り出してある。** 「同意画面の入力から誰かを決める」
  だけを差し替え可能にした Strategy で、upstream の実装は環境変数のパスフレーズ1つ（`PassphraseAuthenticator`）。
  フォークは `directory-authenticator.ts`（利用者ディレクトリ + 招待）に差し替える。目的はフォークの維持コスト:
  `provider.ts` を直接改造せずに済ませ、upstream 取り込み時の衝突を減らす。**同意フォームの欄は欄名のまま
  `submission` に入る**（`sid`、`invite_code`）ので、フォームを変えても `auth/index.ts` は触らない
- **`security-scan` は単語だけで落ちる。** `.github/workflows/security-scan.yml` は `src/` に
  `password` / `access_token` / `secret` などの単語があるだけで失敗する（OAuth や暗号化を扱うコードは必ず当たる。
  フォークの `users.ts` / `sid-crypto.ts` も当たった）。検査を「秘密らしい名前への文字列リテラルの代入」だけに
  絞るコミットを、PR 81（`8f2d9df`）とフォークの `main`（`92a913e`、同じ内容）の両方に入れた。PR 81 を取り込むときは
  同じ変更なので衝突しない見込み。ワークフローの `run` を直すときは、YAML から取り出して `bash -e` で流して
  確かめる（引用符を16進で書いてあるのは、シェルのクォートと衝突させないため）
- **フォーク（ojimpo/cosense-mcp）の `main` への push で自動で走るのは `Security Scan` だけ。** `pr.yml`
  （テスト・lint・ビルド）は `pull_request` でしか動かず、フォークには PR が無いので、**テストはローカルで回す**。
  なお 2026-10-21 までフォークの CI は実行履歴が0件だった（ワークフローは `active` なのに走らない。使い捨て
  ブランチへの push を境に動いた。理由は未確定の仮説どまり）。**もしまた走らなくなったら、新しいワークフローを
  置いた使い捨てブランチを push して Actions 自体が動くかを先に切り分ける**
- **フォークを PR 81 の上に載せ替える試験を済ませてある（`trial/fork-on-oauth`、未マージ）。** PR 81 を
  フォークの `main` にマージし、フォーク側のテスト 587 件が通ることと、同意画面の見た目を確認した。
  フォーク固有の差分は `provider.ts` +79、`store.ts` +107（SID の封筒暗号。差し込み口を足すと upstream に
  「使わない機能」が増えるのでフォークのパッチとして持つ判断）、`config.ts` +44、SID と招待の同意画面は
  `consent-page.ts` に出して `pages.ts` の差分は1行（`layout` の export）。**どれも追加中心なので、upstream が
  すぐ隣の行を直さない限り自動でマージできる見込み**
- **PR 81 がマージされたら、`trial/fork-on-oauth` をそのまま `main` に入れず、実際のマージ結果から取り込み直す。**
  squash などでコミットが変わると、`auth/` が再び add/add 衝突になる（初回はそうなった）。解消の方針は
  「共有ファイルは upstream の版を採り、フォーク固有分を上に載せ直す」。レビューで PR 81 の形が変わった場合も同じ
- **PR の外のフォークの本番（Docker）には、まだ PR 81 は入っていない。** 入れるときは `trial/fork-on-oauth`
  ではなく、上の取り込み直しを済ませたものを使う
- `express.json()` の失敗（壊れた JSON → 400/-32700、上限超過 → 413）は `http-server.ts` の
  エラーハンドラが JSON-RPC で返す。無いと Express 既定が `NODE_ENV` によってスタックトレース入りの
  HTML を返す（worldnine が #78 で指摘）
- worktree の中では `npm test` が「No tests found」になる（`jest.config.js` が `.claude/worktrees` を除外している）。
  `npx jest --testPathIgnorePatterns node_modules build` で上書きして回す。**特定のファイルだけ回すときは
  パスを位置引数にせず `--runTestsByPath <files>` を使う**（位置引数は `--testPathIgnorePatterns` の
  引数として吸われ、全部流れる）
- **OAuth の実機確認の組み方**（PR 81 でやった。再現するときの手順）: ビルドしたサーバーに、SDK の
  `StreamableHTTPClientTransport` + `OAuthClientProvider`（`redirectToAuthorization` で URL を控えるだけ）をつなぎ、
  同意画面だけ Playwright（Python）で操作する。アクセストークン期限を `MCP_OAUTH_ACCESS_TTL=5` にすると
  リフレッシュも見られる。**罠は2つ**: コールバックのリダイレクト先に **9 番ポートを使うと Chromium が
  遮断する**（`ERR_UNSAFE_PORT`。サーバーは正常なのに「コールバックが来ない」ように見える）。
  また Playwright の `page.route` はクロスオリジンのリダイレクト先を捕まえられなかったので、
  コールバックは実際に HTTP サーバーを立てて受ける
- **共有の `git stash` は使わない**（グローバル設定どおり）。確認用の1コマンドでも、作業ツリーがクリーンな
  つもりで `git stash -u` を打たない

### 複数人対応を引っ込めるか（2026-10-06、残すと決めた）

「Slack ワークスペースでみんなで使う」想定で作ったが、Cosense「ChatGPTサブスク枠を各自で使うSlack bot」の
構成だと MCP の利用者は bot 1人で、誰がどのプロジェクトに触れるかは bot 側で絞れる。なので不要になる見込み。
**残す。** 研究室の Cosense のように、各自が自分のアカウントで書く場では役に立つ。各自が自分の SID で書くので、編集履歴に本人の名前が残る（bot 1本の構成では全部が bot の SID の持ち主になる）。致命的な不具合も無い。 2026-10-06 時点で招待から登録した人は0人
（`/data/users-store.json` が存在しない）。それでも引っ込めるなら、annotated tag（例: `archive/multi-user`）を打ってから
main で消す。セッションを認可に縛る処理（`ebd5bb0`）は1人で使う場合でも要るので残す。
upstream には #67 で「README からフォークへリンクしてほしい」と頼んであるが、文面は認証が決まってから
相談する約束で、まだリンクは無い。消すなら worldnine にその旨を伝える

### 意図的に取り込んでいない upstream のツール

マージで再登場するので、衝突したら毎回同じ判断をすること。

| upstream | 判断 | 理由 |
|---|---|---|
| `edit_lines` | 取り込まない | フォークの`replace_lines`が上位互換。`occurrence`指定＋曖昧時エラー（upstreamは黙って先頭1件、または`matchAll`で全件）、記法リント配線済み、formatデフォルトが`scrapbox` |

upstream由来で取り込んだもの:

- `delete_lines`のタイトル行削除ガード（フォークの実装に移植）
- `delete_page` / `rewrite_page`（2026-08-24 に取り込み。経緯は下記）

### `delete_page` / `rewrite_page` を取り込んだ経緯

**取り込まなかった理由は「破壊的だから」ではなく「無認証で公開していたから」だった。**
OAuthを入れて前提が消えたので取り込んだ。同じ問いが再燃したときのために、いまの判断軸を書いておく:

- `COSENSE_ENABLE_DELETE=true` のときだけ有効。**未設定なら`tools/list`にも出さない**
  （ツール登録側と実行時の両方でゲートしている）。呼べる形で置いておかないのが一番効く
- フォーク側の調整: `rewrite_page`の`format`デフォルトは`scrapbox`（upstreamは`markdown`。
  既定でMarkdown変換に落ちるとCosense記法で書いた本文が黙って壊れる）。記法リントも配線済み
- CLIサブコマンドは`delete-page` / `rewrite`（フォークの`delete`は`delete_lines`のため）
- **本番で有効にするならコネクタの再追加が必要**（`tools/list`が変わるため）

CLIサブコマンド名: フォークは`replace`（upstreamは`edit`）。行削除は**`delete-lines`でupstreamと揃えた**。

**`delete` は受け付けない。** upstreamでは`delete`=ページ削除、フォークでは`delete`=行削除だった。
`delete_page`を取り込んだ結果、同じ名前が両方に存在して意味が逆という状態になったので、
曖昧さを説明して`exit 2`するだけのコマンドにしてある。**どちらの癖で打っても、黙って違うことが起きない。**
名前を復活させるなら、必ずどちらか一方の意味に固定できる根拠を先に用意すること。

## Commands

```bash
npm run build        # TypeScript → JavaScript (uses tsconfig.build.json)
npm run watch        # Auto-rebuild during development
npm run test         # Run Jest tests (tests that hit the real API run only with COSENSE_E2E=true, to avoid 429s)
npm run lint         # ESLint (console.log triggers warning)
npm run inspector    # Debug with MCP Inspector
```

## Architecture

### Tools (13)

| Tool | Description | Auth |
|---|---|---|
| `get_page` | Retrieve page content, metadata, and links | - |
| `list_pages` | List pages with sorting and pagination (default 100, max 1000; default sort `updated`) | - |
| `search_pages` | Keyword search (API limit: 100 results) | - |
| `create_page` | Create new page. Rejects if page already exists | PAT/SID |
| `get_page_url` | Generate URL from page title | - |
| `insert_lines` | Insert text after a target line/block (exact match, `occurrence` for duplicates). Appends to end if not found | PAT/SID |
| `replace_lines` | Replace a line or consecutive block (exact match, `occurrence` for duplicates). Supports N→M line expansion | PAT/SID |
| `delete_lines` | Delete a line or consecutive block (exact match, `occurrence` for duplicates). Refuses to delete the title line | PAT/SID |
| `get_smart_context` | Get page + linked pages (1-hop/2-hop) in AI-optimized format | PAT/SID |
| `get_notation_guide` | Return the full Cosense notation guide (call before writing content) | - |
| `rename_page` | Rename a page by rewriting its title line. Backlinks are NOT auto-updated (response lists candidates) | PAT/SID |
| `delete_page` | Delete a whole page. Gated by `COSENSE_ENABLE_DELETE`; supports `dryRun` | PAT/SID + gate |
| `rewrite_page` | Replace a page's entire content (title preserved). Gated by `COSENSE_ENABLE_DELETE`; supports `dryRun` | PAT/SID + gate |

### CLI

All tools are also available as CLI subcommands (`get`, `list`, `search`, `create`, `url`, `insert`, `replace`, `delete-lines`, `context`, `guide`, `rename`, `delete-page`, `rewrite`). Bare `delete` is rejected on purpose — see the fork/upstream naming note above. Run `scrapbox-cosense-mcp <command> --help` for usage. Key flags:

- `--compact` — Token-efficient output (85% smaller for list)
- `--json` — JSON output
- `--project=NAME` — Override project name

### Skill (SKILL.md)

`skills/scrapbox/SKILL.md` defines a Claude Code skill that wraps the CLI. When users invoke `/cosense`, Claude Code reads SKILL.md and executes CLI commands via Bash. Keep SKILL.md concise — details should be discoverable via `--help`.

### Desktop Extensions (.mcpb)

`manifest.json` + `.mcpbignore` enable Claude Desktop Extensions packaging. The `.mcpb` file is auto-built and attached to GitHub Releases by `release-mcpb.yml`. To build locally: `npm install --omit=dev && npx @anthropic-ai/mcpb pack`.

### Directory Structure

- `src/cosense.ts` — Scrapbox REST API client (reads)
- `src/page-writer.ts` — `writePage`: writes through the edit API (PAT / Service Account) or the websocket (SID)
- `src/utils/auth.ts` — Credential resolution (`resolveCredential`) and request headers
- `src/routes/handlers/` — One handler module per tool
- `src/utils/format.ts` — Response formatting, `stringifyError`, `formatError`
- `src/utils/sort.ts` — Sorting with pinned page filtering
- `src/utils/markdown-converter.ts` — Markdown → Scrapbox conversion (uses `md2sb`)
- `src/utils/notation-lint.ts` — Pre-write lint for notation that the API accepts but Cosense renders wrong
- `src/auth/` — OAuth 2.1 (`config.ts` env resolution, `store.ts` persistence, `provider.ts` flow, `index.ts` Express wiring, `users.ts` per-user directory, `sid-crypto.ts` SID envelope encryption)
- `src/session.ts` — Turns an `AuthInfo` into one connection's settings (project, SID, allowlist, destructive tools)
- `src/admin-server.ts` — Admin page on its own port (invites, enrolled people). Never expose it publicly
- `src/types/` — API response and MCP request/response type definitions
- `src/cli.ts` — CLI entry point (args → CLI mode, no args → MCP server)
- `src/index.ts` — Server entry point

### Design Decisions

- **`COSENSE_PROJECT_ALLOW_LIST` is checked at the two dispatch boundaries, not in each handler.**
  Every tool accepts a `projectName` override — that is deliberate multi-project support, not a
  hole. The allowlist only bounds it, and stays unset-means-unrestricted for compatibility. The
  check lives in `src/routes/index.ts` (MCP) and `requireProjectName` in `src/cli.ts` (CLI)
  because that is where the override arrives; copying it into all 13 handlers would mean the next
  tool someone adds silently skips it. Trade-off: calling a handler directly bypasses the check

- **The allowlist helpers take the list as an argument; upstream's read `process.env`.** Upstream
  (v0.11, our own PR #68 reworked) calls `checkProjectAllowed(name)` from inside every handler and reads
  the env on each call. That cannot express "this connection may touch these projects, that one may
  touch others", so the fork keeps `checkProjectAllowed(name, default, allowList)` and passes
  `SessionConfig.allowedProjects`. Merging v0.12.0 we took upstream's *behaviour* (empty list restricts,
  the `(none)` message, the wording) but not its *shape*. Upstream's handler-level checks and
  `handlers/project-allow-list.test.ts` were dropped on purpose; `routes-project-allow-list.test.ts`
  now pins every tool at the dispatch boundary. CLI denial exits 2 (usage error), upstream exits 1

- **Page reads use `/api/pages/v2/` (upstream v0.12): same body as v1 minus `relatedPages`, which is most
  of v1's payload.** `rename_page` is fork-only and needs `relatedPages` for its backlink candidates, so
  `getPage(..., { withRelated: true })` goes back to v1 for that one call. Creator/editor names come from
  the project member list (`withUserNames`, cached 5 minutes per project+SID). The member lookup goes
  through `fetchWithTimeout` and rethrows `RequestTimeoutError`; a failed lookup is evicted from the
  cache, otherwise one timeout would break `list_pages` for five minutes

- **The allowlist doubles as the project *menu*, not just a fence.** A client only ever sees
  `COSENSE_PROJECT_NAME` in the tool descriptions, so a second project stays unreachable in
  practice even when nothing blocks it. `projectNameDescription` in `src/index.ts` appends the
  allowed names to all 12 `projectName` schemas. Adding a project therefore means editing `.env`,
  not code — but it does change `tools/list`, so Claude.ai has to refetch (opening the connector
  settings screen is enough)

- **Every Cosense API call goes through `fetchWithTimeout` in `src/cosense.ts`.** There was no
  timeout anywhere until 2026-08-25, so a stalled API meant the tool call never returned and the
  MCP client just sat there — indistinguishable from a frozen session. Do not add a bare `fetch`;
  the helper is the only place that owns the `AbortController`. Two details are load-bearing: the
  ponyfill (`@whatwg-node/fetch`) normalizes aborts to `AbortError`, not `TimeoutError`, so the
  timeout message is built by hand; and the timer is deliberately **not** cleared on success (only
  `unref`'d) because `fetch` resolves at the response headers — clearing it would leave the body
  read (`.json()` / `.text()`) unprotected. Timeouts throw `RequestTimeoutError`, and `getPage` /
  `listPages` re-throw it instead of applying their usual "API error → `null` / empty result"
  fallback. Adding the timeout without that carve-out just trades a hang for a silent lie: a
  stalled API renders as `0 pages` or "page not found"

- **Tool responses are sized for a context window, not for completeness.** `list_pages` defaulted
  to `limit = 1000` from the first commit; on a 484-page project that is one 253KB tool result
  (60k+ tokens). The default is now `DEFAULT_LIST_LIMIT` (100) in `src/routes/handlers/list-pages.ts`,
  and `src/index.ts` imports that same constant for the schema `default` so the advertised number
  cannot drift from the real one. Changing it changes `tools/list`

- **Resolve `sort` to an explicit value at the handler, never pass `undefined` downstream.**
  Three different notions of "default" used to disagree: `sortPages` fell through to *created*
  order, the compact header printed `sort:updated`, and `getSortValue(page, undefined)` hit its
  `default` branch and rendered every date as `Not specified`. `handleListPages` now resolves
  `sort ?? DEFAULT_LIST_SORT` once. `sortPages`'s own default is still created-order and is
  covered by a test that pins that intent — so the fix belongs at the caller, not in the util

- **All page writes go through `writePage` (`src/page-writer.ts`)** (upstream v0.13, #79), which picks the path by credential: a PAT or Service Account uses the edit API (`/api/pages/v2/<project>/page-edit-for-ai/preview` → `submit`), a SID uses the websocket `patch()` of `@cosense/std`. The edit API refuses cookie-authenticated writes and the websocket accepts only cookie auth, so neither path can serve both. Handlers pass a `patch`-shaped update callback and never know which path runs. The callback may return `undefined` to abort without writing (the fork's `selectBlockMatch` handlers rely on it; upstream's `writePage` did not support it)
- **Credentials come only from `COSENSE_MCP_PAT` and `COSENSE_SID`** (a `cs_` prefix means Service Account). `COSENSE_SID` wins when both are set. The variable is deliberately not the official CLI's `COSENSE_PAT`, and `~/.cosense/settings.json` is not read, so write power has to be configured for this server explicitly
- **`writePage()` returns `{ ok: true } | { ok: false; err: string }`**, not throw (the websocket `patch()` returns a `Result` the same way). Must check `result.ok`
- **Tests unset `COSENSE_MCP_PAT`** (`src/__tests__/setup-env.ts`), so a token in the developer's shell never reaches the edit API from a test
- **`create_page` rejects existing pages** (`persistent === true`). Without this check, `patch()` silently replaces all content since it's a diff-update API
- **`insert_lines` uses exact match**. Partial match risks inserting at unintended lines
- **Default sort is `updated`**. Aligned across API, display, and user expectations
- **Notation lint warns by default, it does not block.** The Cosense API stores whatever bytes it is given — breakage happens at render time, so the only place to catch it is before the write. Rules live in `src/utils/notation-lint.ts` and are validated against `@progfay/scrapbox-parser`, the parser Cosense actually renders with. Blocking is opt-in (`COSENSE_LINT=strict`) so a lint false positive can never make content unwritable

### Environment Variables

See README.md. Key variables:

- `COSENSE_PROJECT_NAME` — Target project (required)
- `COSENSE_MCP_PAT` — Personal Access Token (recommended) for private projects, writes, and Smart Context. Writes go through the edit API
- `COSENSE_SID` — Session ID (`connect.sid`). Takes precedence over `COSENSE_MCP_PAT`. Writes go through the websocket
- `COSENSE_TOOL_SUFFIX` — Tool name suffix for multiple server instances
- `COSENSE_CONVERT_NUMBERED_LISTS` — Convert numbered lists to bullet lists
- `COSENSE_NOTATION_CONFIG` — Path to notation config JSON (heading levels, math, linking, custom rules)
- `COSENSE_NOTATION_PAGE` — Cosense page title holding user-editable custom rules; appended to the `get_notation_guide` response as highest-priority rules (fetched per call, no restart needed)
- `COSENSE_LINT` — Pre-write notation lint: `warn` (default — writes, then warns), `strict` (rejects the write), `off`
- `COSENSE_REQUEST_TIMEOUT_MS` — Cut off a Cosense API request after this many ms (default 30000). Without it a stalled API means the tool call never returns
- `COSENSE_ENABLE_DELETE` — Exposes `delete_page` / `rewrite_page`. Unset means they are not registered at all
- `COSENSE_PROJECT_ALLOW_LIST` — Comma-separated projects the tools may touch. Unset means unrestricted; **set but empty (`""`, `",,,"`) means the default project only** (upstream's request: whoever wrote the variable meant to restrict). compose must pass it without `:-`, or an unset variable becomes an empty string and silently restricts. When set, the allowed names are listed in every tool's `projectName` description — that listing is the only way a client learns a non-default project exists
- `MCP_PUBLIC_URL` + `MCP_OAUTH_PASSPHRASE` — Enable OAuth. Both required; setting only one throws
- `MCP_OAUTH_STORE` — Where clients/tokens persist. Unset means a restart forces re-authorization
- `MCP_ALLOW_UNAUTHENTICATED` — Explicitly allow starting the HTTP transport with no auth
- `MCP_USERS_FILE` — Per-user settings (allowed projects, destructive tools, where the SID comes from) as JSON.
  Unset means single-user as before. The `.env` passphrase stays valid as the operator even when this file exists
- `MCP_USERS_STORE` — Where people who redeem an invite are persisted. Unset means invites are disabled
- `MCP_INVITE_STORE` — Invite file. Defaults to `invites.json` beside `MCP_USERS_STORE`
- `MCP_ADMIN_PORT` — Port for the admin page (invites, who is enrolled). Unset means it does not start.
  **Never route this port through the public tunnel**
- `MCP_ADMIN_BIND` — Host address compose publishes the admin port on. Defaults to `127.0.0.1`
- `COSENSE_MCP_PAT` — Personal Access Token（upstream #79）。`cs_` で始まれば Service Account。`COSENSE_SID` が優先。compose には未配線（足すなら `environment:` に書く）
- `MCP_HTTP_HOST` / `MCP_ALLOWED_HOSTS` — 待ち受けアドレス（既定 `127.0.0.1`）と Host ヘッダ許可リスト。0.0.0.0 で待ち受けるなら後者も設定する
- `COSENSE_PROMPT_MAX_CHARS` — `discuss_page` の返却合計上限（既定 200000）。compose に配線済み
- `MCP_ALLOWED_ORIGINS` — CORS allowlist and `Origin` validation list. Unset = report-only mode

## CI/CD & Release

### GitHub Actions

- **pr.yml** — Quality check on PRs (lint → test → build)
- **security-scan.yml** — Security scan
- **auto-release.yml** — `release/v*` PR merge → auto-create tag + GitHub Release
- **publish-npm.yml** — `v*` tag push → auto-publish to npm
- **release-mcpb.yml** — GitHub Release → auto-build and attach .mcpb

### Release Process

1. Create `release/vX.Y.Z` branch, bump version in `package.json` + `manifest.json` + `.claude-plugin/plugin.json`
   - Note: the MCP `serverInfo.version` is read from `package.json` at runtime, so no separate bump is needed for `src/index.ts`
2. Create PR → CI passes → merge
3. Everything after merge is automatic (tag → npm → GitHub Release → .mcpb)

## TypeScript

- **Strict mode**: includes `exactOptionalPropertyTypes: true`
- **Path aliases**: `@/` → `src/` (configured in both TypeScript and Jest; runtime uses relative paths)
- **ESM**: imports use `.js` extensions
- **Dual config**: `tsconfig.json` (dev) and `tsconfig.build.json` (prod, excludes tests)
