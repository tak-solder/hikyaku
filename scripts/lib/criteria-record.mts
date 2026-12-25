/**
 * 通し実行の「受け入れ基準ごとに何で確かめたか」の記録。書くのは確かめた本人（build-worker）で、PR の表は pr body が組み立てる。
 * メインのセッションを経由させない（受け取って書き写すと、基準の数に比例して文脈が増えるため）。
 *
 * PR の本文になる途中のものなので、サイクルには残さず .tmp/ に置く。ビルドは並行に書くので、ビルドごとに1ファイル。
 * メインが足す行（未達の受け入れなど）は main に書き、同じ基準ではビルドの記録より優先する
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HikyakuError } from "./errors.mts";

export const CRITERIA_EXCLUDE_LINE = "/.tmp/hikyaku-criteria-*.json";
/** 記録を書いた側。ビルドの番号か、メインのセッション */
export const MAIN_OWNER = "main";

const directory = (repoRoot: string): string => join(repoRoot, ".tmp");
const prefix = (cycle: string): string => `hikyaku-criteria-${cycle}-`;

type Entries = Record<string, string>;

function readEntries(path: string): Entries {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value === "object" && value !== null && Object.values(value).every((entry) => typeof entry === "string")) return value as Entries;
  } catch {
    // 下で同じ案内を出す
  }
  throw new HikyakuError(`基準ごとの確認の記録を読めません: ${path}`, "消して、through criteria --record で記録し直してください。");
}

/** 標準入力の `US-1.1: 何で確かめたか` の行を読む。読めない行・知らない番号はエラー */
export function parseCriteriaLines(source: string, defined: string[]): Entries {
  const entries: Entries = {};
  for (const line of source.split("\n").map((raw) => raw.trim()).filter((raw) => raw !== "")) {
    const match = /^(?:[-*]\s+)?(US-\d+\.\d+)\s*[:：]\s*(.+)$/.exec(line);
    if (match === null) throw new HikyakuError(`行を読めません: ${line}`, "形: US-1.1: `tests/a.test.ts` の「…」（1基準1行）");
    const id = match[1] as string;
    if (!defined.includes(id)) throw new HikyakuError(`user-stories.md に無い基準です: ${id}`);
    entries[id] = match[2] as string;
  }
  if (Object.keys(entries).length === 0) throw new HikyakuError("記録する行がありません", "標準入力に「US-1.1: `tests/a.test.ts` の「…」」を1行ずつ渡してください。");
  return entries;
}

export function recordCriteria(repoRoot: string, cycle: string, owner: string, entries: Entries): void {
  const path = join(directory(repoRoot), `${prefix(cycle)}${owner}.json`);
  const merged = { ...(existsSync(path) ? readEntries(path) : {}), ...entries };
  mkdirSync(directory(repoRoot), { recursive: true });
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

/** 基準ごとの記録。複数のビルドが同じ基準を担当していれば、番号の順に並べる。owners を渡すと、そのビルドの分だけ */
export function readCriteria(repoRoot: string, cycle: string, owners?: string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (!existsSync(directory(repoRoot))) return result;
  const found = readdirSync(directory(repoRoot))
    .filter((name) => name.startsWith(prefix(cycle)) && name.endsWith(".json"))
    .map((name) => name.slice(prefix(cycle).length, -".json".length))
    .filter((owner) => owner === MAIN_OWNER || /^B\d+$/.test(owner))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const read = (owner: string): [string, string][] => Object.entries(readEntries(join(directory(repoRoot), `${prefix(cycle)}${owner}.json`)));
  for (const owner of found.filter((name) => name !== MAIN_OWNER && (owners === undefined || owners.includes(name)))) {
    for (const [id, text] of read(owner)) result.set(id, result.has(id) ? `${result.get(id)} / ${text}` : text);
  }
  if (found.includes(MAIN_OWNER)) for (const [id, text] of read(MAIN_OWNER)) if (owners === undefined || result.has(id)) result.set(id, text);
  return result;
}

/** テストなどで確かめていないと書かれた行 */
export const isOpen = (text: string): boolean => /未確認|未達/.test(text);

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

/** PR の本文の表。改行と縦棒は表を崩すので置き換える */
export function criteriaTable(defined: string[], records: Map<string, string>): string {
  const rows = defined.filter((id) => records.has(id)).map((id) => `| ${id} | ${(records.get(id) as string).replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|")} |`);
  return ["## 受け入れ基準ごとの確認", "", "| 基準 | 何で確かめたか |", "|---|---|", ...rows].join("\n");
}
