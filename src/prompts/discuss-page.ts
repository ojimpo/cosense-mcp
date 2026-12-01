/**
 * MCP Prompt `discuss_page` —「このページについて話す」。
 *
 * ページを明示的に指定した時点で覚悟は決まっているので、既定はリンク先1hop込み（context=linked）。
 * 返すのは user ロールの1メッセージだけ。要約を assistant ロールで先に入れない（要約は会話側のモデルの仕事）。
 * 読み取り専用。許可プロジェクトとセッション資格情報はツールと同じものを使う。
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { getPage, getSmartContext, searchPages, toReadablePage, withUserNames } from '../cosense.js';
import { formatEditorLines, formatYmd } from '../utils/format.js';
import { resolveCredential } from '../utils/auth.js';
import { checkProjectAllowed } from '../utils/project.js';
import { resolvePageRef } from '../utils/cosense-url.js';
import { describeProjectName, type SessionConfig } from '../session.js';

export const DISCUSS_PAGE_PROMPT = 'discuss_page';
export const DEFAULT_PROMPT_MAX_CHARS = 200_000;
const CANDIDATE_LIMIT = 5;

/** 合計上限。モデルの窓が広がったら環境変数の数字だけ上げられるようにしてある。 */
export function promptMaxChars(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.COSENSE_PROMPT_MAX_CHARS?.trim();
  if (!raw) return DEFAULT_PROMPT_MAX_CHARS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_PROMPT_MAX_CHARS;
}

export function listDiscussPagePrompts(session: SessionConfig) {
  return [
    {
      name: DISCUSS_PAGE_PROMPT,
      description:
        'Load a Cosense page (and by default the pages it links to) as context, then discuss it with the user. ' +
        'Pass a page title or a Cosense/Scrapbox page URL.',
      arguments: [
        { name: 'page', description: 'Page title, or a Cosense/Scrapbox page URL.', required: true },
        { name: 'project', description: describeProjectName(session), required: false },
        {
          name: 'context',
          description: "'linked' (default): the page plus pages it links to (1 hop). 'page': the page body only.",
          required: false,
        },
        { name: 'focus', description: 'What the user wants to talk about. Optional free text.', required: false },
      ],
    },
  ];
}

/** 本体を守りつつ、スマートコンテキストのリンク先ページを上限に収まるまで残す。 */
export function fitSmartContext(text: string, budget: number, project: string): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false };

  const blockRe = /<Page [^>]*>[\s\S]*?<\/Page>/g;
  const blocks = [...text.matchAll(blockRe)].map((m) => ({ text: m[0], index: m.index ?? 0 }));
  const first = blocks[0];
  if (!first) return { text: cut(text, budget, project), truncated: true };

  const head = text.slice(0, first.index);
  const lastEnd = text.lastIndexOf('</PageList>');
  const tail = lastEnd >= 0 ? text.slice(lastEnd) : '';

  const titleOf = (b: string) => /title="([^"]*)"/.exec(b)?.[1] ?? '?';
  const kept: string[] = [];
  let used = head.length + tail.length;

  // 本体（先頭ブロック）は常に残す。単体で収まらないときだけ本体を切る。
  const main = first.text;
  const mainBudget = Math.max(budget - used - 400, 1000);
  const mainText = main.length > mainBudget ? `${main.slice(0, mainBudget)}\n[... main page truncated: ${main.length - mainBudget} chars omitted. Use get_page for the rest ...]\n</Page>` : main;
  kept.push(mainText);
  used += mainText.length;

  const dropped: string[] = [];
  for (const b of blocks.slice(1)) {
    if (dropped.length === 0 && used + b.text.length + 2 + 600 <= budget) {
      kept.push(b.text);
      used += b.text.length + 2;
    } else {
      dropped.push(titleOf(b.text));
    }
  }

  const notice = dropped.length > 0 || main.length > mainBudget
    ? `\n\n[Truncated to fit the size limit (COSENSE_PROMPT_MAX_CHARS). ` +
      (dropped.length > 0
        ? `${dropped.length} linked page(s) omitted: ${dropped.slice(0, 50).join(', ')}${dropped.length > 50 ? ', ...' : ''}. `
        : '') +
      `The rest can be fetched with get_page (project: ${project}).]`
    : '';
  return { text: head + kept.join('\n\n') + tail + notice, truncated: true };
}

function cut(text: string, budget: number, project: string): string {
  return `${text.slice(0, budget)}\n[Truncated to fit the size limit. The rest can be fetched with get_page (project: ${project}).]`;
}

async function formatPageBody(project: string, page: NonNullable<Awaited<ReturnType<typeof getPage>>>, sid: string | undefined): Promise<string> {
  const readable = toReadablePage(page);
  const [named] = await withUserNames(project, [page], sid);
  return [
    `Title: ${readable.title}`,
    `Created: ${formatYmd(new Date(readable.created * 1000))}`,
    `Updated: ${formatYmd(new Date(readable.updated * 1000))}`,
    ...formatEditorLines(named ?? page),
    '',
    readable.lines.map((l) => l.text).join('\n'),
    '',
    `Links:\n${readable.links.length > 0 ? readable.links.map((l: string) => `- ${l}`).join('\n') : '(None)'}`,
  ].join('\n');
}

export async function getDiscussPagePrompt(
  session: SessionConfig,
  args: Record<string, string> | undefined,
  maxChars: number = promptMaxChars()
) {
  const rawPage = args?.page?.trim();
  if (!rawPage) throw new McpError(ErrorCode.InvalidParams, "Missing required argument 'page' (page title or Cosense URL).");

  const context = args?.context?.trim() || 'linked';
  if (context !== 'linked' && context !== 'page') {
    throw new McpError(ErrorCode.InvalidParams, `Invalid context '${context}'. Use 'linked' (default) or 'page'.`);
  }

  // URL のプロジェクトは明示指定として扱い、許可リストで検証する
  const ref = resolvePageRef(rawPage, args?.project?.trim() || undefined);
  const project = ref.projectName || session.projectName;
  const denied = checkProjectAllowed(project, session.projectName, session.allowedProjects);
  if (denied) throw new McpError(ErrorCode.InvalidParams, denied);

  const sid = session.cosenseSid;
  const title = ref.title;

  const page = await getPage(project, title, sid);
  const exists = page && (page.persistent !== false || toReadablePage(page).lines.length > 1);
  if (!page || !exists) {
    let hint = '';
    try {
      const found = await searchPages(project, title, sid);
      const titles = (found?.pages ?? []).slice(0, CANDIDATE_LIMIT).map((p) => p.title);
      if (titles.length > 0) hint = ` Did you mean: ${titles.map((t) => `"${t}"`).join(', ')}?`;
    } catch {
      // 候補が出せなくても「見つからない」は返す
    }
    throw new McpError(ErrorCode.InvalidParams, `Page "${title}" not found in project ${project}.${hint}`);
  }

  const header =
    `以下は Cosense ページ「${page.title}」（プロジェクト: ${project}）の内容です。これについてユーザーと対話してください。` +
    (args?.focus?.trim() ? `\nユーザーが話したいこと: ${args.focus.trim()}` : '');
  const budget = Math.max(maxChars - header.length - 20, 1000);

  let body: string;
  let note = '';
  if (context === 'linked' && resolveCredential(sid)) {
    const sc = await getSmartContext(project, page.title, 1, sid);
    if (sc.ok) {
      body = fitSmartContext(sc.text, budget, project).text;
    } else {
      note = `\n[Linked pages could not be loaded (${sc.error}); showing the page only.]`;
      body = await formatPageBody(project, page, sid);
    }
  } else {
    if (context === 'linked') note = '\n[Linked pages need credentials (COSENSE_MCP_PAT or COSENSE_SID); showing the page only.]';
    body = await formatPageBody(project, page, sid);
  }
  if (body.length > budget) {
    body = `${body.slice(0, budget)}\n[Page truncated at ${budget} chars (COSENSE_PROMPT_MAX_CHARS). The rest can be fetched with get_page (project: ${project}).]`;
  }

  return {
    description: `Discuss Cosense page: ${page.title}`,
    messages: [
      { role: 'user' as const, content: { type: 'text' as const, text: `${header}\n\n${body}${note}` } },
    ],
  };
}
