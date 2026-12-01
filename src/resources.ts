/**
 * MCP Resource Template `cosense:///{project}/{title}` と、それを読む resources/read。
 *
 * index.ts は import するとサーバーが起動してテストから読めないので、ロジックはここに置く。
 *
 * URI の形:
 *  - `cosense:///{title}`            … プロジェクトなし。セッションの既定プロジェクト（従来の resources/list の形式）
 *  - `cosense:///{project}/{title}`  … プロジェクト付き
 * 生の `/` で区切って1区画ならタイトルのみ、2区画以上なら先頭がプロジェクト・残りがタイトル。
 * タイトルに `/` を含むページは `%2F` で書く（resources/list もそう出す）。
 * デコードはパーセントデコードのみで、`_` は空白に戻さない（utils/cosense-url.ts と同じ理由）。
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { getPage, toReadablePage, withUserNames } from './cosense.js';
import { formatEditorLines, formatYmd } from './utils/format.js';
import { checkProjectAllowed } from './utils/project.js';
import type { SessionConfig } from './session.js';

export interface ResourceRef {
  projectName: string | undefined;
  title: string;
}

/** resources/list が出す URI。タイトル中の `/` はプロジェクト区切りと区別するため `%2F` にする。 */
export function pageResourceUri(title: string): string {
  return `cosense:///${title.replace(/\//g, '%2F')}`;
}

export function parseResourceUri(uri: string): ResourceRef {
  let pathname: string;
  try {
    pathname = new URL(uri).pathname;
  } catch {
    throw new McpError(ErrorCode.InvalidParams, `Invalid resource URI: ${uri}`);
  }
  const raw = pathname.replace(/^\/+/, '');
  const slash = raw.indexOf('/');
  try {
    if (slash === -1) {
      const title = decodeURIComponent(raw);
      if (!title) throw new Error('empty');
      return { projectName: undefined, title };
    }
    const projectName = decodeURIComponent(raw.slice(0, slash));
    const title = decodeURIComponent(raw.slice(slash + 1));
    if (!projectName || !title) throw new Error('empty');
    return { projectName, title };
  } catch {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid resource URI: ${uri}. Expected cosense:///{project}/{title} or cosense:///{title}`
    );
  }
}

/** 許可プロジェクトは接続ごとに違うので、固定文にせず session から組み立てる。 */
function permittedNote(session: SessionConfig): string {
  if (!session.allowedProjects || session.allowedProjects.length === 0) {
    return `Defaults to '${session.projectName}' when no project is given.`;
  }
  const allowed = [...new Set([session.projectName, ...session.allowedProjects].filter(Boolean))];
  return `Defaults to '${session.projectName}' when no project is given. This connection may only read these projects: ${allowed.join(', ')}.`;
}

export function listCosenseResourceTemplates(session: SessionConfig) {
  const note = permittedNote(session);
  return [
    {
      uriTemplate: 'cosense:///{project}/{title}',
      name: 'Cosense page (project + title)',
      description: `Any Cosense/Scrapbox page, addressed by project name and page title (percent-encode '/' in a title as %2F). ${note}`,
      mimeType: 'text/plain',
    },
    {
      uriTemplate: 'cosense:///{title}',
      name: 'Cosense page (default project)',
      description: `A Cosense/Scrapbox page in the default project, addressed by page title. ${note}`,
      mimeType: 'text/plain',
    },
  ];
}

export async function readCosenseResource(session: SessionConfig, uri: string) {
  const ref = parseResourceUri(uri);
  const projectName = ref.projectName ?? session.projectName;

  // 許可外は、ページを取りに行く前に止める
  const denied = checkProjectAllowed(projectName, session.projectName, session.allowedProjects);
  if (denied) throw new McpError(ErrorCode.InvalidParams, denied);

  const page = await getPage(projectName, ref.title, session.cosenseSid);
  if (!page) {
    throw new Error(`Page ${ref.title} not found`);
  }
  const readable = toReadablePage(page);
  const [named] = await withUserNames(projectName, [page], session.cosenseSid);
  const text = [
    `Title: ${readable.title}`,
    `Created: ${formatYmd(new Date(readable.created * 1000))}`,
    `Updated: ${formatYmd(new Date(readable.updated * 1000))}`,
    ...formatEditorLines(named ?? page),
    '',
    readable.lines.map((line) => line.text).join('\n'),
    '',
    `Links:\n${page.links.length > 0 ? page.links.map((link: string) => `- ${link}`).join('\n') : '(None)'}`,
  ].join('\n');

  return { contents: [{ uri, mimeType: 'text/plain', text }] };
}
