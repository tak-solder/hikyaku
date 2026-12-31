/**
 * 通し実行と patch の「受け入れ基準ごとに何で確かめたか」の記録。書くのは確かめた本人（build-worker）で、PR の表は pr body が組み立てる。
 * 設計と違えた点と、直さなかった指摘も一緒に記録する。メインのセッションを経由させず、最後に1回だけ読ませる
 * （受け取って書き写すと、基準とビルドの数に比例して文脈が増えるため）。
 *
 * PR の本文になる途中のものなので、サイクルには残さず .tmp/ に置く。ビルドは並行に書くので、ビルドごとに1ファイル。
 * メインが足す行（未達の受け入れなど）は main に書き、同じ基準ではビルドの記録より優先する
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HikyakuError } from "./errors.mts";
import { isNone } from "./markdown.mts";

export const CRITERIA_EXCLUDE_LINE = "/.tmp/hikyaku-criteria-*.json";
/** 記録を書いた側。ビルドの番号か、メインのセッション */
export const MAIN_OWNER = "main";

const directory = (repoRoot: string): string => join(repoRoot, ".tmp");
const prefix = (unit: string): string => `hikyaku-criteria-${unit}-`;

type Entries = Record<string, string>;

interface BuildRecords {
  criteria: Entries;
  /** `違えた点: …`・`直さなかった指摘: …` の行。「なし」は入れない */
  notes: string[];
  /** 違えた点を（なしも含めて）報告したか */
  noted: boolean;
}

const NOTE = /^(?:[-*]\s+)?(違えた点|直さなかった指摘)\s*[:：]\s*(.+)$/;

function readRecords(path: string): BuildRecords {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<BuildRecords> | null;
    if (typeof value?.criteria === "object" && Array.isArray(value.notes)) return { criteria: value.criteria, notes: value.notes, noted: value.noted === true };
  } catch {
    // 下で同じ案内を出す
  }
  throw new HikyakuError(`基準ごとの確認の記録を読めません: ${path}`, "消して、build criteria --record で記録し直してください。");
}

/** 標準入力の `US-1.1: 何で確かめたか`・`違えた点: …`・`直さなかった指摘: …` の行を読む。読めない行・知らない番号はエラー */
export function parseRecordLines(source: string, defined: string[]): BuildRecords {
  const records: BuildRecords = { criteria: {}, notes: [], noted: false };
  for (const line of source.split("\n").map((raw) => raw.trim()).filter((raw) => raw !== "")) {
    const note = NOTE.exec(line);
    if (note !== null) {
      if (note[1] === "違えた点") records.noted = true;
      if (!isNone(note[2] as string)) records.notes.push(`${note[1]}: ${note[2]}`);
      continue;
    }
    const match = /^(?:[-*]\s+)?((?:US|P)-\d+\.\d+)\s*[:：]\s*(.+)$/.exec(line);
    if (match === null) throw new HikyakuError(`行を読めません: ${line}`, "形: US-1.1: `tests/a.test.ts` の「…」 / 違えた点: … / 直さなかった指摘: …（1件1行）");
    const id = match[1] as string;
    if (!defined.includes(id)) throw new HikyakuError(`合意に無い基準です: ${id}`);
    records.criteria[id] = match[2] as string;
  }
  if (Object.keys(records.criteria).length === 0 && records.notes.length === 0 && !records.noted) {
    throw new HikyakuError("記録する行がありません", "標準入力に「US-1.1: `tests/a.test.ts` の「…」」を1行ずつ渡してください。");
  }
  return records;
}

export function recordCriteria(repoRoot: string, unit: string, owner: string, records: BuildRecords): void {
  const path = join(directory(repoRoot), `${prefix(unit)}${owner}.json`);
  const before: BuildRecords = existsSync(path) ? readRecords(path) : { criteria: {}, notes: [], noted: false };
  const merged: BuildRecords = {
    criteria: { ...before.criteria, ...records.criteria },
    notes: [...new Set([...before.notes, ...records.notes])],
    noted: before.noted || records.noted,
  };
  mkdirSync(directory(repoRoot), { recursive: true });
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

/** 記録のファイルを書いた側（ビルドの番号順、main は最後） */
function ownersOf(repoRoot: string, unit: string): string[] {
  if (!existsSync(directory(repoRoot))) return [];
  const found = readdirSync(directory(repoRoot))
    .filter((name) => name.startsWith(prefix(unit)) && name.endsWith(".json"))
    .map((name) => name.slice(prefix(unit).length, -".json".length));
  const builds = found.filter((owner) => /^B\d+$/.test(owner)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  return [...builds, ...found.filter((owner) => owner === MAIN_OWNER)];
}

const recordsOf = (repoRoot: string, unit: string, owner: string): BuildRecords => readRecords(join(directory(repoRoot), `${prefix(unit)}${owner}.json`));

/** 違えた点と直さなかった指摘。書いたビルドの番号を付ける */
export function readNotes(repoRoot: string, unit: string, owners?: string[]): string[] {
  return ownersOf(repoRoot, unit)
    .filter((owner) => owners === undefined || owners.includes(owner))
    .flatMap((owner) => recordsOf(repoRoot, unit, owner).notes.map((note) => `${owner} ${note}`));
}

/** 違えた点を報告していないビルド */
export function unreported(repoRoot: string, unit: string, builds: string[]): string[] {
  const owners = ownersOf(repoRoot, unit);
  return builds.filter((id) => !owners.includes(id) || !recordsOf(repoRoot, unit, id).noted);
}

/** 基準ごとの記録。複数のビルドが同じ基準を担当していれば、番号の順に並べる。owners を渡すと、そのビルドの分だけ */
export function readCriteria(repoRoot: string, unit: string, owners?: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const found = ownersOf(repoRoot, unit);
  const read = (owner: string): [string, string][] => Object.entries(recordsOf(repoRoot, unit, owner).criteria);
  for (const owner of found.filter((name) => name !== MAIN_OWNER && (owners === undefined || owners.includes(name)))) {
    for (const [id, text] of read(owner)) result.set(id, result.has(id) ? `${result.get(id)} / ${text}` : text);
  }
  if (found.includes(MAIN_OWNER)) for (const [id, text] of read(MAIN_OWNER)) if (owners === undefined || result.has(id)) result.set(id, text);
  return result;
}

/**
 * 満たさないまま出すと書かれた記録。バッククォートで囲んだ部分（テストのパスや名前）の外に「未達」があれば、どこにあっても未達と読む
 * （「…で確認。ただし再試行は未達」のような記録を、決定なしで通さないため）。テスト名に「未達」を含むだけの記録は、囲んであれば未達と読まない
 */
export const isUnmet = (text: string): boolean => /未達/.test(text.replace(/`[^`]*`/g, ""));

/**
 * --record に書かせる形（「未達。<決定の ID>: 理由」）から外れた未達の書き方。先頭でないところに「未達」があると、
 * 満たしたのか満たしていないのかが読む人に分からないので、書くときに直させる
 */
export function unmetShapeProblems(records: BuildRecords): string[] {
  return Object.entries(records.criteria)
    .filter(([, text]) => isUnmet(text) && !/^[\s*_]*未達/.test(text))
    .map(([id]) => `${id}: 「未達」が先頭以外にあります。満たしていないなら「未達。<決定の ID>: 理由」の形で書き、テストの名前などに含まれるだけなら、その部分をバッククォートで囲んでください`);
}

/** テストなどで確かめていないと書かれた行 */
export const isOpen = (text: string): boolean => /未確認/.test(text) || isUnmet(text);

/** 記録の無い基準と、指しているファイルが無い記録 */
export function criteriaProblems(repoRoot: string, expected: string[], records: Map<string, string>): string[] {
  const missing = expected.filter((id) => !records.has(id));
  const problems = missing.length === 0 ? [] : [`確かめた記録の無い基準があります: ${missing.join(", ")}`];
  for (const id of expected) {
    for (const [, quoted] of (records.get(id) ?? "").matchAll(/`([^`]+)`/g)) {
      const path = (quoted as string).replace(/:\d[\d:-]*$/, "");
      // パスと読めるものだけを見る（コマンドや URL、glob は見ない）
      if (!/^[\w.@-]+(\/[\w.@-]+)+\.\w+$/.test(path) || existsSync(join(repoRoot, path))) continue;
      problems.push(`${id} の記録が指すファイルがありません: ${path}`);
    }
  }
  return problems;
}

/**
 * PR の本文の表。改行と縦棒は表を崩すので置き換える。
 * 開いて見せるのは、確かめていない基準（未確認・未達）の行だけで、確かめた基準の表は折りたたむ（基準の多いサイクルでは、
 * 表だけで本文の4割を占め、確かめていない行が埋もれた）。行の形は変えない（through.mts の draftTableProblem が、行頭の縦棒で読む）
 */
export function criteriaTable(defined: string[], records: Map<string, string>): string {
  const ids = defined.filter((id) => records.has(id));
  const row = (id: string): string => `| ${id} | ${(records.get(id) as string).replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|")} |`;
  const head = ["| 基準 | 何で確かめたか |", "|---|---|"];
  const open = ids.filter((id) => isOpen(records.get(id) as string));
  const checked = ids.filter((id) => !open.includes(id));
  return [
    "## 受け入れ基準ごとの確認", "",
    open.length === 0 ? `基準 ${ids.length} 件のどれにも、確かめた記録がある。` : `基準 ${ids.length} 件のうち、確かめていないもの（未確認・未達）が ${open.length} 件ある。`,
    ...(open.length === 0 ? [] : ["", ...head, ...open.map(row)]),
    ...(checked.length === 0 ? [] : ["", "<details>", `<summary>確かめた基準（${checked.length} 件）</summary>`, "", ...head, ...checked.map(row), "", "</details>"]),
  ].join("\n");
}
