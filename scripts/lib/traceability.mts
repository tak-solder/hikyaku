/**
 * 受け入れ基準の追跡 — user-stories.md の受け入れ基準（US-N.M）と、
 * 各ビルドの issue.md が実現する受け入れ基準を突き合わせる。
 *
 * 番号を振るかどうかはサイクルごとに決まる。user-stories.md に番号付きの
 * 受け入れ基準が1つも無ければ追跡しない（番号を導入する前に作ったサイクルを
 * 壊さないため）。
 */

import { sectionItems } from "./promotions.mts";

/** issue.md で、そのビルドが実現する受け入れ基準を列挙する節の見出し */
export const ISSUE_CRITERIA_HEADING = "対応する受け入れ基準";

const CRITERION = /US-\d+\.\d+/g;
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

/**
 * issue.md の「対応する受け入れ基準」節に書かれた番号。
 * 節が無ければ undefined（節があって番号が無いのとは区別する）。
 */
export function referencedCriteria(issue: string): string[] | undefined {
  let inSection = false;
  let found = false;
  const ids: string[] = [];
  for (const line of proseLines(issue)) {
    const heading = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (heading) {
      inSection = heading[2] === ISSUE_CRITERIA_HEADING;
      if (inSection) found = true;
      continue;
    }
    if (inSection) ids.push(...(line.match(CRITERION) ?? []));
  }
  return found ? ids : undefined;
}

/**
 * test-spec.md で、受け入れ基準から一意に決まらず AI が解釈で決めた振る舞いの行に付ける印。
 * 番号の直後に付ける。G8 の提示（gate brief G8）がこの印の行だけを示す
 */
export const INTERPRETED_MARK = "（解釈）";
/** 印の読み取り。半角の括弧で書かれた印も拾う（見落とすと、解釈した振る舞いが G8 で示されない） */
const INTERPRETED = /[（(]\s*解釈\s*[）)]/;

/** test-spec.md の見出し（形はテンプレートの skills/builder/steps/test-spec.md と組） */
export const TEST_CHECKS_HEADING = "受け入れ基準ごとに確かめること";
export const UNTESTED_HEADING = "テストで確かめないこと";
export const TEST_CHANGES_HEADING = "既存テストの削除・スキップ・期待値の変更";

/** test-spec.md の「- US-1.1: 確かめること」の1行（続きの字下げの行を含む） */
export interface TestCheck {
  text: string;
  interpreted: boolean;
  /** 行頭のラベル（最初のコロンまで）に書かれた受け入れ基準の番号 */
  criteria: string[];
}

export interface TestSpec {
  checks: TestCheck[];
  /** テストで確かめないこと（なし は除く） */
  untested: TestCheck[];
  /** 既存テストの削除・スキップ・期待値の変更（なし は除く） */
  testChanges: string[];
}

function toCheck(text: string): TestCheck {
  const label = /^[^:：]*/.exec(text)?.[0] ?? "";
  return { text, interpreted: INTERPRETED.test(label), criteria: label.match(CRITERION) ?? [] };
}

/** test-spec.md を読む。コードブロックの中は読まない */
export function parseTestSpec(source: string): TestSpec {
  const items = (heading: string) => sectionItems(source, heading).filter((item) => !/^(なし|無し|該当なし)[。.]?$/.test(item));
  return {
    checks: items(TEST_CHECKS_HEADING).map(toCheck),
    untested: items(UNTESTED_HEADING).map(toCheck),
    testChanges: items(TEST_CHANGES_HEADING),
  };
}

/** user-stories.md の受け入れ基準の出所（行末の `（出所: …）`）。形は planner のテンプレートと組 */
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

/** issue.md の見出しの節（見出しの次の行から、同じかより上の階層の次の見出しの手前まで）。無ければ undefined */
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

export interface TraceabilityIssue {
  /** buildID */
  id: string;
  /** issue.md の本文。読めなかったビルドは渡さない */
  text: string;
}

export interface TraceabilityProblem {
  /** 問題のあるビルド。サイクル全体の問題なら undefined */
  build?: string;
  message: string;
}

/**
 * 番号の重複、存在しない番号への参照、どのビルドにも割り当てられていない
 * 受け入れ基準を返す。番号が定義されていなければ何も検査しない。
 */
export function validateTraceability(
  defined: string[],
  issues: TraceabilityIssue[],
): TraceabilityProblem[] {
  if (defined.length === 0) return [];
  const problems: TraceabilityProblem[] = [];

  const seen = new Set<string>();
  for (const id of defined) {
    if (seen.has(id)) problems.push({ message: `受け入れ基準の番号が重複しています: ${id}` });
    seen.add(id);
  }

  // ビルド分割の前（tasklist が空）は割り当てが無くて当然なので、網羅は見ない
  if (issues.length === 0) return problems;

  const covered = new Set<string>();
  for (const issue of issues) {
    const ids = referencedCriteria(issue.text);
    if (ids === undefined) {
      problems.push({
        build: issue.id,
        message: `issue.md に「${ISSUE_CRITERIA_HEADING}」の節がありません`,
      });
      continue;
    }
    for (const id of ids) {
      if (!seen.has(id)) {
        problems.push({ build: issue.id, message: `user-stories.md に無い受け入れ基準を参照しています: ${id}` });
      }
      covered.add(id);
    }
  }

  const missing = [...seen].filter((id) => !covered.has(id));
  if (missing.length > 0) {
    problems.push({
      message: `どのビルドにも割り当てられていない受け入れ基準があります: ${missing.join(", ")}`,
    });
  }
  return problems;
}
