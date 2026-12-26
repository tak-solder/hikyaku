/**
 * 受け入れ基準の読み取り — user-stories.md の受け入れ基準（US-N.M）の番号と出所を読む。
 *
 * PR の本文の「受け入れ基準ごとの確認」の表（through.mts の acceptanceProblem）と、ビルドの入力（through-build.mts）、
 * G1 の提示（gate-brief.mts）が、同じ定義行の形を読む。
 */

/** 受け入れ基準の定義行: `- [ ] US-1.1: ...`（チェック済みも含む） */
const DEFINITION = /^\s*[-*]\s+\[[ xX]\]\s+(US-\d+\.\d+)\b/;

/** 行ごとに、コードブロック（囲みの行を含む）の中かどうか */
function fenceMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let fence: number | undefined;
  for (const line of lines) {
    const marker = /^\s*(`{3,})/.exec(line);
    if (fence === undefined && marker) {
      fence = marker[1]?.length;
      mask.push(true);
    } else if (fence !== undefined) {
      if (new RegExp(`^\\s*\`{${fence},}\\s*$`).test(line)) fence = undefined;
      mask.push(true);
    } else {
      mask.push(false);
    }
  }
  return mask;
}

/** コードブロックの外にある行だけを返す（テンプレートや例示の番号を拾わないため） */
function proseLines(source: string): string[] {
  const lines = source.split("\n");
  const mask = fenceMask(lines);
  return lines.filter((_, index) => mask[index] !== true);
}

const HEADING = /^(#{1,6})\s+(.*?)\s*$/;

/** user-stories.md で定義された受け入れ基準の番号。出現順で、重複もそのまま返す */
export function definedCriteria(userStories: string): string[] {
  const ids: string[] = [];
  for (const line of proseLines(userStories)) {
    const match = DEFINITION.exec(line);
    if (match?.[1]) ids.push(match[1]);
  }
  return ids;
}

/** user-stories.md の受け入れ基準の出所（行末の `（出所: …）`）。形は skills/cycle/references/plan.md の雛形と組 */
export interface SourcedCriterion {
  id: string;
  /** 番号と出所を除いた文 */
  text: string;
  /** 出所。書かれていなければ undefined */
  source: string | undefined;
}

/** 行末の出所の欄。複数ならカンマ区切り */
const SOURCE = /[（(]\s*出所\s*[:：]\s*([^）)]*?)\s*[）)]\s*$/;
/** 出所の値のうち、AI が補ったもの */
export const SUPPLEMENTED = "補完";
/** 出所のうち、答えに含まれず AI が補った部分（`（出所: Q2、推測: 上限の 100）`） */
export const GUESSED_PART = /推測\s*[:：]\s*(.+)$/;
/** 受け入れ基準の外（概要・スコープ外など）で、AI が補ったことを示す印 */
const SUPPLEMENT_MARK = /[（(]\s*(推測|解釈|補完)\s*[）)]/;

/** 受け入れ基準と出所（字下げの続きの行も含める）、受け入れ基準の外で補った行。コードブロックの中は読まない */
export function sourcedStories(source: string): { criteria: SourcedCriterion[]; marked: string[] } {
  const lines = source.split("\n");
  const mask = fenceMask(lines);
  const items: { id: string; text: string }[] = [];
  const marked: string[] = [];
  let open = false;
  lines.forEach((line, index) => {
    if (mask[index] === true) return;
    const definition = DEFINITION.exec(line);
    if (definition) {
      items.push({ id: definition[1] as string, text: line.slice(definition[0].length).replace(/^\s*[:：]\s*/, "").trim() });
      open = true;
      return;
    }
    const current = items[items.length - 1];
    if (open && current !== undefined && /^\s+[^\s*-]/.test(line)) {
      current.text = `${current.text} ${line.trim()}`;
      return;
    }
    open = false;
    if (SUPPLEMENT_MARK.test(line)) marked.push(line.replace(/^\s*[-*]\s+/, "").trim());
  });
  const criteria = items.map(({ id, text }) => {
    const mark = SOURCE.exec(text);
    const value = mark?.[1]?.trim();
    return { id, text: mark === null ? text : text.slice(0, mark.index).trim(), source: value === "" ? undefined : value };
  });
  return { criteria, marked };
}

/** 見出しの節（見出しの次の行から、同じかより上の階層の次の見出しの手前まで）。無ければ undefined */
export function markdownSection(source: string, title: string): string | undefined {
  const lines = source.split("\n");
  // コードブロックの中の `#` の行（シェルのコメントなど）は見出しとして読まない
  const inFence = fenceMask(lines);
  const headingOf = (index: number) => (inFence[index] === true ? null : HEADING.exec(lines[index] ?? ""));
  const start = lines.findIndex((_, index) => headingOf(index)?.[2] === title);
  if (start === -1) return undefined;
  const level = headingOf(start)?.[1]?.length ?? 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = headingOf(i);
    if (match && (match[1]?.length ?? 0) <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n").trim();
}
