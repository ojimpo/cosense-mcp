import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { fitSmartContext, getDiscussPagePrompt, listDiscussPagePrompts, promptMaxChars } from '@/prompts/discuss-page.js';
import * as cosense from '@/cosense.js';
import type { SessionConfig } from '@/session.js';

jest.mock('@/cosense.js');
const m = cosense as jest.Mocked<typeof cosense>;

const session = (over: Partial<SessionConfig> = {}): SessionConfig => ({
  projectName: 'kouki', cosenseSid: 'sid', allowedProjects: ['kouki', 'nbca-kit'], enableDelete: false,
  allowServerToken: true, isDefaultSession: true, userId: 'default', ...over,
});
const page = (title: string, extra: object = {}) => ({
  title, persistent: true, created: 1, updated: 2, links: ['L'],
  lines: [{ text: title }, { text: 'body' }], ...extra,
}) as never;

const block = (title: string, type: string, size: number) =>
  `<Page title="${title}" url="u" type="${type}">\n${'x'.repeat(size)}\n</Page>`;
const smart = (...blocks: string[]) => `HEADER\n<PageList>\n${blocks.join('\n\n')}\n</PageList>\nFOOTER`;

beforeEach(() => {
  jest.resetAllMocks();
  m.toReadablePage.mockImplementation(((p: never) => p) as never);
  m.withUserNames.mockImplementation((async (_p: string, ps: unknown[]) => ps) as never);
});

describe('listDiscussPagePrompts', () => {
  test('discuss_page を返し、page だけ必須', () => {
    const [p] = listDiscussPagePrompts(session());
    expect(p?.name).toBe('discuss_page');
    expect(p?.arguments.map((a) => [a.name, a.required])).toEqual([
      ['page', true], ['project', false], ['context', false], ['focus', false],
    ]);
    expect(p?.arguments[1]?.description).toContain('kouki, nbca-kit');
  });
});

describe('getDiscussPagePrompt', () => {
  test('既定は linked: get_smart_context 相当を user メッセージ1件で返す', async () => {
    m.getPage.mockResolvedValue(page('granum'));
    m.getSmartContext.mockResolvedValue({ ok: true, text: smart(block('granum', 'mainpage', 10), block('X', '1hopLink', 10)) });
    const r = await getDiscussPagePrompt(session(), { page: 'granum', focus: '設計を見直したい' });
    expect(m.getSmartContext).toHaveBeenCalledWith('kouki', 'granum', 1, 'sid');
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.role).toBe('user');
    const text = r.messages[0]!.content.text;
    expect(text).toContain('「granum」');
    expect(text).toContain('設計を見直したい');
    expect(text).toContain('type="1hopLink"');
  });

  test('context=page は smart context を呼ばない', async () => {
    m.getPage.mockResolvedValue(page('granum'));
    const r = await getDiscussPagePrompt(session(), { page: 'granum', context: 'page' });
    expect(m.getSmartContext).not.toHaveBeenCalled();
    expect(r.messages[0]!.content.text).toContain('Title: granum');
  });

  test('URL を渡すとプロジェクトとタイトルを取り出す', async () => {
    m.getPage.mockResolvedValue(page('x y'));
    await getDiscussPagePrompt(session(), { page: 'https://scrapbox.io/nbca-kit/x%20y', context: 'page' });
    expect(m.getPage).toHaveBeenCalledWith('nbca-kit', 'x y', 'sid');
  });

  test('許可外プロジェクトは読まずにエラー（URL 経由も）', async () => {
    await expect(getDiscussPagePrompt(session(), { page: 'x', project: 'secret' })).rejects.toThrow(/not allowed/);
    await expect(getDiscussPagePrompt(session(), { page: 'https://scrapbox.io/secret/x' })).rejects.toThrow(McpError);
    expect(m.getPage).not.toHaveBeenCalled();
  });

  test('見つからないときは search_pages の候補を添える', async () => {
    m.getPage.mockResolvedValue(page('nothing', { persistent: false, lines: [{ text: 'nothing' }] }));
    m.searchPages.mockResolvedValue({ pages: [{ title: 'granum' }, { title: 'granum 設計詳細' }] } as never);
    await expect(getDiscussPagePrompt(session(), { page: 'gran' })).rejects.toThrow(/Did you mean: "granum", "granum 設計詳細"/);
  });

  test('context の不正値と page 未指定はエラー', async () => {
    await expect(getDiscussPagePrompt(session(), { page: 'x', context: 'all' })).rejects.toThrow(/Invalid context/);
    await expect(getDiscussPagePrompt(session(), {})).rejects.toThrow(/Missing required/);
  });

  test('本体ページ単体が上限超えなら切った旨を明記', async () => {
    m.getPage.mockResolvedValue(page('big', { lines: [{ text: 'big' }, { text: 'y'.repeat(5000) }] }));
    const r = await getDiscussPagePrompt(session(), { page: 'big', context: 'page' }, 2000);
    const text = r.messages[0]!.content.text;
    expect(text).toContain('truncated');
    expect(text).toContain('get_page');
    expect(text.length).toBeLessThan(3000);
  });
});

describe('fitSmartContext (D6 安全弁)', () => {
  test('上限内ならそのまま', () => {
    const t = smart(block('M', 'mainpage', 10));
    expect(fitSmartContext(t, 10_000, 'kouki')).toEqual({ text: t, truncated: false });
  });

  test('リンク先から削り、本体は守り、削ったタイトルと get_page を明記', () => {
    const t = smart(block('M', 'mainpage', 1000), block('A', '1hopLink', 1000), block('B', '1hopLink', 1000), block('C', '1hopLink', 1000));
    const r = fitSmartContext(t, 2800, 'kouki');
    expect(r.truncated).toBe(true);
    expect(r.text).toContain('title="M"');
    expect(r.text).toContain('title="A"');
    expect(r.text).not.toContain('title="C"');
    expect(r.text).toMatch(/omitted: .*C/);
    expect(r.text).toContain('get_page');
    expect(r.text.length).toBeLessThanOrEqual(3600);
  });

  test('本体が単体で超過なら本体を切って明記', () => {
    const r = fitSmartContext(smart(block('M', 'mainpage', 5000), block('A', '1hopLink', 100)), 2000, 'kouki');
    expect(r.text).toContain('main page truncated');
    expect(r.text).not.toContain('title="A"');
  });
});

describe('promptMaxChars', () => {
  test('既定 200000、環境変数で変更、不正値は既定', () => {
    expect(promptMaxChars({})).toBe(200_000);
    expect(promptMaxChars({ COSENSE_PROMPT_MAX_CHARS: '500000' })).toBe(500_000);
    expect(promptMaxChars({ COSENSE_PROMPT_MAX_CHARS: 'abc' })).toBe(200_000);
    expect(promptMaxChars({ COSENSE_PROMPT_MAX_CHARS: '-1' })).toBe(200_000);
  });
});
