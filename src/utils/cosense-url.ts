/**
 * Cosense / Scrapbox のページ URL を「プロジェクト名 + タイトル」に正規化する。
 *
 * ツール（get_page / get_smart_context）と Prompt（discuss_page）で共用する。
 * 「URL をコピーして貼る」使い方で、モデル側がタイトルを抜き出し損ねるのを無くすのが目的。
 *
 * タイトル表記ルール（2026-12-01 に実ページと API で照合済み。詳細は PHASE1_REPORT.md）:
 *  - パスはパーセントデコードする（`%E3...` → 日本語、`%20` → 空白、`%2F` → `/`）
 *  - ブラウザの URL では空白が `_` で表される（smart-context 出力の `url=` 属性も同じ）。
 *    ただし **`_` を空白へ戻さない**。実在タイトルに `lot_nr` や `ログ_20260510` のような
 *    本物のアンダースコアがあり、戻すと壊れる。Cosense の API はタイトル照合で `_` と空白を
 *    同一視するので、デコードしただけの文字列を渡せば両方のケースで同じページが引ける
 *  - `+` は空白ではなく文字そのまま（`Claude+Code` は `Claude+Code` という別名として扱われる）
 *  - `?query` と `#fragment`（行 ID へのリンク）は捨てる
 */

const COSENSE_HOSTS = new Set(['scrapbox.io', 'cosense.io', 'www.scrapbox.io', 'www.cosense.io']);

export interface ParsedPageRef {
  projectName: string;
  title: string;
}

/** `https://scrapbox.io/<project>/<title>` 形式でなければ null。タイトルだけの入力はここで null になる。 */
export function parseCosenseUrl(input: string, extraHosts: string[] = []): ParsedPageRef | null {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (!COSENSE_HOSTS.has(host) && !extraHosts.map((h) => h.toLowerCase()).includes(host)) return null;

  // 先頭の `/` を除いた最初のセグメントがプロジェクト、残り全部がタイトル。
  // タイトルに `/` が入る場合は `%2F` で来るが、URL パース後も生のまま残るので、
  // 分割してからデコードすれば取り違えない。
  const path = url.pathname.replace(/^\/+/, '');
  const slash = path.indexOf('/');
  if (slash <= 0) return null;

  const rawProject = path.slice(0, slash);
  const rawTitle = path.slice(slash + 1).replace(/\/+$/, '');
  // `/api/...` や `/<project>/search/page` など、ページではない URL は拒否
  if (rawProject === 'api' || rawTitle === '') return null;

  try {
    const projectName = decodeURIComponent(rawProject);
    const title = decodeURIComponent(rawTitle);
    if (!projectName || !title) return null;
    return { projectName, title };
  } catch {
    return null; // 壊れたパーセントエンコード
  }
}

/**
 * 入力が URL ならその指定を、そうでなければ呼び出し側の指定をそのまま返す。
 * URL に含まれるプロジェクトは明示指定として優先する（許可リストの検証は呼び出し側）。
 */
export function resolvePageRef(
  input: string,
  explicitProject: string | undefined,
  extraHosts: string[] = []
): { title: string; projectName: string | undefined } {
  const parsed = parseCosenseUrl(input, extraHosts);
  if (parsed) return { title: parsed.title, projectName: parsed.projectName };
  return { title: input, projectName: explicitProject };
}
