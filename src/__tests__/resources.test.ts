import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { listCosenseResourceTemplates, pageResourceUri, parseResourceUri, readCosenseResource } from '@/resources.js';
import * as cosense from '@/cosense.js';
import type { SessionConfig } from '@/session.js';

jest.mock('@/cosense.js');
const m = cosense as jest.Mocked<typeof cosense>;

const session = (over: Partial<SessionConfig> = {}): SessionConfig => ({
  projectName: 'kouki', cosenseSid: 'sid', allowedProjects: ['kouki', 'nbca-kit'], enableDelete: false,
  allowServerToken: true, isDefaultSession: true, userId: 'default', ...over,
});
const page = (title: string) => ({
  title, persistent: true, created: 1, updated: 2, links: ['L'],
  lines: [{ text: title }, { text: 'body' }],
}) as never;

beforeEach(() => {
  jest.resetAllMocks();
  m.toReadablePage.mockImplementation(((p: never) => p) as never);
  m.withUserNames.mockImplementation((async (_p: string, ps: unknown[]) => ps) as never);
});

describe('parseResourceUri', () => {
  test('タイトルのみ', () => {
    expect(parseResourceUri('cosense:///granum')).toEqual({ projectName: undefined, title: 'granum' });
  });
  test('プロジェクト付き・日本語・%20', () => {
    expect(parseResourceUri('cosense:///nbca-kit/%E8%AD%B0%E4%BA%8B%E9%8C%B2%20A'))
      .toEqual({ projectName: 'nbca-kit', title: '議事録 A' });
  });
  test('_ は空白に戻さない', () => {
    expect(parseResourceUri('cosense:///kouki/log_20260510').title).toBe('log_20260510');
  });
  test('%2F はタイトル内の / として扱う', () => {
    expect(parseResourceUri('cosense:///a%2Fb')).toEqual({ projectName: undefined, title: 'a/b' });
    expect(pageResourceUri('a/b')).toBe('cosense:///a%2Fb');
    expect(parseResourceUri(pageResourceUri('a/b'))).toEqual({ projectName: undefined, title: 'a/b' });
  });
  test('空・壊れたエンコードは InvalidParams', () => {
    expect(() => parseResourceUri('cosense:///')).toThrow(McpError);
    expect(() => parseResourceUri('cosense:///kouki/')).toThrow(McpError);
    expect(() => parseResourceUri('cosense:///kouki/%E3%81')).toThrow(McpError);
  });
});

describe('listCosenseResourceTemplates', () => {
  test('2形式を返し、許可プロジェクトを接続ごとに書く', () => {
    const t = listCosenseResourceTemplates(session());
    expect(t.map((x) => x.uriTemplate)).toEqual(['cosense:///{project}/{title}', 'cosense:///{title}']);
    expect(t[0]?.description).toContain('kouki, nbca-kit');
    const friend = listCosenseResourceTemplates(session({ projectName: 'lab', allowedProjects: ['lab'] }));
    expect(JSON.stringify(friend)).not.toContain('nbca-kit');
  });
});

describe('readCosenseResource', () => {
  test('プロジェクト付きは別の許可プロジェクトで読む', async () => {
    m.getPage.mockResolvedValue(page('議事録'));
    const r = await readCosenseResource(session(), 'cosense:///nbca-kit/%E8%AD%B0%E4%BA%8B%E9%8C%B2');
    expect(m.getPage).toHaveBeenCalledWith('nbca-kit', '議事録', 'sid');
    expect(m.withUserNames).toHaveBeenCalledWith('nbca-kit', expect.anything(), 'sid');
    expect(r.contents[0]?.text).toContain('Title: 議事録');
  });
  test('プロジェクトなしは既定プロジェクト（従来動作）', async () => {
    m.getPage.mockResolvedValue(page('granum'));
    await readCosenseResource(session(), 'cosense:///granum');
    expect(m.getPage).toHaveBeenCalledWith('kouki', 'granum', 'sid');
  });
  test('許可外は読む前に拒否する', async () => {
    await expect(readCosenseResource(session(), 'cosense:///secret/x')).rejects.toThrow(/not allowed/);
    expect(m.getPage).not.toHaveBeenCalled();
  });
  test('許可リスト未設定なら無制限（従来どおり）', async () => {
    m.getPage.mockResolvedValue(page('x'));
    await readCosenseResource(session({ allowedProjects: undefined }), 'cosense:///other/x');
    expect(m.getPage).toHaveBeenCalledWith('other', 'x', 'sid');
  });
  test('ページが無ければエラー', async () => {
    m.getPage.mockResolvedValue(null as never);
    await expect(readCosenseResource(session(), 'cosense:///kouki/none')).rejects.toThrow(/not found/);
  });
});
