import { parseCosenseUrl, resolvePageRef } from '@/utils/cosense-url.js';

/**
 * タイトル表記ルールは 2026-12-01 に実ページと API で照合した結果。
 *  - 実在: 「Claude Code リモートコントロール常駐（arigato-nas）」（空白あり）。
 *    get_page_url は `%20` を返し、smart-context の url= 属性は `_` を返す。API はどちらでも同じページを返した
 *  - 実在: 「MrBambuSpoolPal lot_nr バグ修正PR メモ」（空白と本物の `_` が混在）。
 *    ブラウザ表記 `..._lot_nr_...` も、空白表記もすべて同じページ。だから `_` は戻さない
 *  - 実在: 「Immich移行作業ログ_20260510」（本物の `_` のみ）
 */
describe('parseCosenseUrl', () => {
  test('パーセントエンコードされた日本語と空白(%20)をデコードする', () => {
    expect(
      parseCosenseUrl('https://scrapbox.io/kouki/Claude%20Code%20%E3%83%AA%E3%83%A2%E3%83%BC%E3%83%88%E3%82%B3%E3%83%B3%E3%83%88%E3%83%AD%E3%83%BC%E3%83%AB%E5%B8%B8%E9%A7%90%EF%BC%88arigato-nas%EF%BC%89')
    ).toEqual({ projectName: 'kouki', title: 'Claude Code リモートコントロール常駐（arigato-nas）' });
  });

  test('`_` はそのまま残す（API が空白と同一視するので、本物の `_` を壊さない）', () => {
    expect(parseCosenseUrl('https://scrapbox.io/kouki/Immich%E7%A7%BB%E8%A1%8C%E4%BD%9C%E6%A5%AD%E3%83%AD%E3%82%B0_20260510')?.title).toBe(
      'Immich移行作業ログ_20260510'
    );
    expect(parseCosenseUrl('https://scrapbox.io/kouki/Claude_Code')?.title).toBe('Claude_Code');
  });

  test('`+` は空白にしない', () => {
    expect(parseCosenseUrl('https://scrapbox.io/kouki/Claude+Code')?.title).toBe('Claude+Code');
  });

  test('クエリと #行ID を捨てる', () => {
    expect(parseCosenseUrl('https://scrapbox.io/kouki/granum?foo=1#abc123')).toEqual({ projectName: 'kouki', title: 'granum' });
  });

  test('%2F はタイトル内のスラッシュ、末尾スラッシュは無視', () => {
    expect(parseCosenseUrl('https://scrapbox.io/kouki/a%2Fb')?.title).toBe('a/b');
    expect(parseCosenseUrl('https://scrapbox.io/kouki/granum/')?.title).toBe('granum');
  });

  test('cosense.io と www も受け付ける', () => {
    expect(parseCosenseUrl('https://cosense.io/nbca-kit/x')).toEqual({ projectName: 'nbca-kit', title: 'x' });
    expect(parseCosenseUrl('https://www.scrapbox.io/p/x')?.projectName).toBe('p');
  });

  test.each([
    ['タイトルだけ', 'granum'],
    ['プロジェクトだけ', 'https://scrapbox.io/kouki'],
    ['プロジェクトだけ(スラッシュ付き)', 'https://scrapbox.io/kouki/'],
    ['api パス', 'https://scrapbox.io/api/pages/kouki/x'],
    ['他ホスト', 'https://example.com/kouki/x'],
    ['壊れたエンコード', 'https://scrapbox.io/kouki/%E3%83'],
    ['URL風のタイトル', 'http//scrapbox.io/kouki/x'],
  ])('%s は null', (_n, input) => {
    expect(parseCosenseUrl(input)).toBeNull();
  });
});

describe('resolvePageRef', () => {
  test('タイトル指定は従来どおり（変換しない）', () => {
    expect(resolvePageRef('a_b c', 'nbca-kit')).toEqual({ title: 'a_b c', projectName: 'nbca-kit' });
  });
  test('URL はプロジェクトを上書きする', () => {
    expect(resolvePageRef('https://scrapbox.io/nbca-kit/x', 'kouki')).toEqual({ title: 'x', projectName: 'nbca-kit' });
  });
});
