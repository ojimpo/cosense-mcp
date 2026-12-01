# 第2弾 完了報告（Resource Template）

## 実装したもの
- `resources/templates/list` が `cosense:///{project}/{title}` と `cosense:///{title}` の2件を返す。description は接続ごとの許可プロジェクトと既定プロジェクトから組み立てる（他利用者のプロジェクト名は混ざらない。テストあり）。
- `resources/read` がプロジェクト付き URI に対応。プロジェクトなしは従来どおり既定プロジェクト。許可検証（`checkProjectAllowed`）は `getPage` の前に行い、許可外は InvalidParams で拒否する。
- タイトルのデコードはパーセントデコードのみ。`_` は空白に戻さない。本文の整形は従来と同一。
- ロジックは `index.ts`（テストから import できない）から新規 `src/resources.ts` に出した。

## 判断した点（要確認）
- **`resources/list` の URI を1点だけ変更した。** タイトルに `/` を含むページは `%2F` で出す（`pageResourceUri`）。`cosense:///{project}/{title}` を足すと、従来の `cosense:///a/b`（タイトル `a/b`）がプロジェクト `a` と解釈されてしまうため。`/` を含まないタイトルの URI は従来と同じ。件数・取得方法は不変。
- 手書きの旧形式 `cosense:///a/b`（`/` 未エンコード）は、今後は「プロジェクト a・タイトル b」として扱う。a が許可外なら拒否される。
- 許可外の拒否は、旧形式との暗黙フォールバックを設けず常に拒否とした。

## 変更ファイル／コミット
- `src/resources.ts`（新規）、`src/index.ts`、`src/__tests__/resources.test.ts`（新規、11件）
- コミット `b18194d`（`phase1-discuss-page` の続き、push 済み。main マージ・タグ・リリースはしていない）

## 結果
- build 成功／test 627 passed・10 skipped／lint エラー0（警告115は既存）

## 本番反映と実測
- `docker compose build` / `up -d`（`-v` なし）で反映。コンテナ Up、匿名 `/mcp` は 401。
- 実測は、ビルド済みサーバーを本番 `.env`（kouki 既定、許可 kouki / nbca-kit）で stdio 起動して実施（読み取りのみ）。本番の OAuth 経由の確認ではない。
  - templates/list: 2件。description に `kouki, nbca-kit` を含む。
  - resources/list: 100件（従来どおり）。
  - `cosense:///kouki/音楽レコメンド定期便` → 成功、199,570 文字（resources/read は上限なしの仕様どおり）。
  - `cosense:///nbca-kit/NBCA注入シミュレーター 試作0へのフィードバック` → 成功、1,373 文字。
  - `cosense:///secret-proj/x` → `-32602 Project 'secret-proj' is not allowed ... Permitted projects: kouki, nbca-kit`。

## 残課題
- Claude.ai / Claude Code の補完UIでテンプレートが実際にどう見えるかは未確認（本人の実機確認が必要。コネクタ設定画面を開くと `templates/list` が取り直される想定）。
- 本番 OAuth 接続経由のプロジェクト付き read は未実施（コードパスは stdio と同一）。
