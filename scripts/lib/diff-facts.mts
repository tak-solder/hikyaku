/**
 * 差分の事実（hikyaku diff facts）。
 *
 * ビルドの差分から、AI が問題を黙って変えたかもしれない変更を**事実として**並べる（US-2・原則3）。
 * 並べるのは、変更ファイルと種類、テストファイルの削除、削除されたテストの宣言、追加された
 * スキップの印、アサーションの行の変更、設定の宣言の変更、合意の文書（issue.md・G8 の承認後の
 * plan.md と test-spec.md）の書き換え。
 *
 * **判定はしない。** スコープの内か外か、アサーションの変更が緩和かどうかは、作った本人ではない
 * レビュー（doc-reviewer の agreement の context）が合意と突き合わせて決める。印はヒューリスティクス
 * なので見逃しも誤検出もある（ADR agreement-review の「受け入れたこと」）。
 *
 * 比べるのは、PR のマージ先（resolvePrBase）と HEAD の merge-base から**作業ツリー**まで。
 * agreement-review は review のコミットより前に走るので、未コミットの変更と未追跡のファイルも含める。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isPatchPhase } from "./branch.mts";
import type { ResolvedConfig } from "./config.mts";
import { HikyakuError } from "./errors.mts";
import { patchUnitDirectory } from "./patch.mts";
import { buildDirName, normalizeBuildId } from "./tasklist.mts";
import { classifyPath, findMarker, type DiffPatterns, type FileKind } from "./diff-stats.mts";
import {
  commitIntroducing,
  commitsTouchingSince,
  hasUncommittedChange,
  mergeBaseOf,
  nameStatus,
  readFileAtRef,
  unifiedDiff,
  untrackedFiles,
  type CommitSummary,
} from "./git.mts";
import { readProgress } from "./progress.mts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.mts";

const CONFIG_FILE = ".hikyaku.config";
export const AGREEMENT_FILE = "agreement.md";

/** builder がこのビルドのディレクトリに正当に書く成果物。変更ファイルの一覧からは除く */
const BUILD_ARTIFACTS = [
  "progress.jsonl",
  "decisions.jsonl",
  "handoff.md",
  AGREEMENT_FILE,
  "retrospective.md",
  "questions.md",
  "plan.md",
  "test-spec.md",
];

/** 設定のうち、事実として並べる宣言のテーブル */
const DECLARATION_TABLES = ["app", "boundaries", "consent"];

// ---------------------------------------------------------------------------
// unified diff（-U0）の解析

export interface HunkLine {
  side: "-" | "+";
  /** - は変更前の、+ は変更後の行番号 */
  line: number;
  text: string;
}

export interface FileHunks {
  path: string;
  from?: string;
  lines: HunkLine[];
  /** 各 hunk の先頭の、lines での位置。無ければ全体を1つの hunk とみなす */
  hunkStarts?: number[];
}

const C_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", v: "\v" };

/**
 * git の C 形式の引用（`"a/x\"y"`）を戻す。8進のエスケープ（core.quotePath を切っていても制御文字に付く）は
 * バイト列として UTF-8 に戻す。`-z` の一覧のパスと突き合わせるため
 */
export function unquoteCPath(quoted: string): string {
  const bytes: number[] = [];
  const inner = quoted.slice(1, -1);
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] as string;
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const next = inner[index + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(inner.slice(index + 1));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += 3;
    } else {
      bytes.push(...Buffer.from(C_ESCAPES[next] ?? next, "utf8"));
      index += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** `--- a/x` / `+++ b/x` のパス。/dev/null は undefined。git が付ける末尾のタブと引用符を外す */
function headerPath(raw: string, prefix: string): string | undefined {
  let value = raw.replace(/\t$/, "");
  if (value === "/dev/null") return undefined;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = unquoteCPath(value);
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/**
 * `git diff -U0` の出力をファイルごとの増減の行に分ける。
 * hunk の中は見出しの行数で数えて読む（`--- ` で始まる削除行を見出しと取り違えないため）。
 * バイナリと、中身の変わらないリネームは行を持たない
 */
export function parseUnifiedDiff(diff: string): FileHunks[] {
  const files: FileHunks[] = [];
  let current: FileHunks | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let minus: string | undefined;

  const start = () => {
    current = { path: "", lines: [] };
    files.push(current);
    renameFrom = undefined;
    renameTo = undefined;
    minus = undefined;
  };

  for (const raw of diff.split("\n")) {
    if (current !== undefined && (oldLeft > 0 || newLeft > 0)) {
      if (raw.startsWith("-") && oldLeft > 0) {
        current.lines.push({ side: "-", line: oldLine, text: raw.slice(1) });
        oldLine += 1;
        oldLeft -= 1;
        continue;
      }
      if (raw.startsWith("+") && newLeft > 0) {
        current.lines.push({ side: "+", line: newLine, text: raw.slice(1) });
        newLine += 1;
        newLeft -= 1;
        continue;
      }
      if (raw.startsWith("\\")) continue;
      // 行数と合わない出力は、残りを捨てて見出しとして読み直す
      oldLeft = 0;
      newLeft = 0;
    }
    if (raw.startsWith("diff --git ")) {
      start();
      continue;
    }
    if (current === undefined) continue;
    if (raw.startsWith("\\")) continue;
    if (raw.startsWith("rename from ")) renameFrom = headerPath(raw.slice("rename from ".length), "");
    else if (raw.startsWith("rename to ")) renameTo = headerPath(raw.slice("rename to ".length), "");
    else if (raw.startsWith("--- ")) minus = headerPath(raw.slice(4), "a/");
    else if (raw.startsWith("+++ ")) {
      const plus = headerPath(raw.slice(4), "b/");
      current.path = plus ?? minus ?? "";
      if (minus !== undefined && plus !== undefined && minus !== plus) current.from = minus;
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (hunk !== null) {
        oldLine = Number.parseInt(hunk[1] as string, 10);
        oldLeft = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
        newLine = Number.parseInt(hunk[3] as string, 10);
        newLeft = hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10);
        // 0 行の側は、行番号が「直前の行」を指す
        if (oldLeft === 0) oldLine += 1;
        if (newLeft === 0) newLine += 1;
        (current.hunkStarts ??= []).push(current.lines.length);
      }
    }
    if (current.path === "" && renameTo !== undefined) {
      current.path = renameTo;
      if (renameFrom !== undefined) current.from = renameFrom;
    }
  }
  return files.filter((file) => file.path !== "");
}

// ---------------------------------------------------------------------------
// 印の事実

export interface MarkerFact {
  path: string;
  line: number;
  text: string;
  marker: string;
}

export interface AssertionFact extends MarkerFact {
  side: "-" | "+";
  /** 同じ hunk に消した行が無い追加。既存の行を変えていないので、描画では件数にまとめる */
  addedOnly?: true;
}

/** 文言だけが変わったとみられるテストの宣言（line と text は変更前、to は変更後） */
export interface RenamedTestFact extends MarkerFact {
  to: string;
}

export interface MarkerFacts {
  deletedTests: MarkerFact[];
  renamedTests: RenamedTestFact[];
  addedSkips: MarkerFact[];
  assertionChanges: AssertionFact[];
}

/** hunk ごとの行 */
function hunksOf(file: FileHunks): HunkLine[][] {
  const starts = file.hunkStarts ?? [0];
  return starts.map((start, index) => file.lines.slice(start, starts[index + 1]));
}

/**
 * テストファイルの増減の行から、印の事実を集める。
 * 同じファイルの反対側に同じ文（前後の空白を除く）がある行は、移動・字下げの変更とみなして並べない。
 * 同じ hunk で消えた宣言と足した宣言の印と数がそろえば、削除ではなく文言の変更として並べる
 */
export function collectMarkerFacts(hunks: FileHunks[], patterns: DiffPatterns, skipPaths: Set<string> = new Set()): MarkerFacts {
  const facts: MarkerFacts = { deletedTests: [], renamedTests: [], addedSkips: [], assertionChanges: [] };
  for (const file of hunks) {
    if (skipPaths.has(file.path) || classifyPath(patterns, file.path) !== "test") continue;
    const removed = new Set(file.lines.filter((line) => line.side === "-").map((line) => line.text.trim()));
    const added = new Set(file.lines.filter((line) => line.side === "+").map((line) => line.text.trim()));
    for (const hunk of hunksOf(file)) {
      const addedOnly = !hunk.some((line) => line.side === "-");
      const oldTests: MarkerFact[] = [];
      const newTests: MarkerFact[] = [];
      for (const line of hunk) {
        const text = line.text.trim();
        if (text === "") continue;
        const opposite = line.side === "-" ? added : removed;
        if (opposite.has(text)) continue;
        const base = { path: file.path, line: line.line, text };
        const declaration = findMarker(patterns.testDeclarations, line.text);
        if (declaration !== undefined) (line.side === "-" ? oldTests : newTests).push({ ...base, marker: declaration });
        if (line.side === "+") {
          const marker = findMarker(patterns.skipMarkers, line.text);
          if (marker !== undefined) facts.addedSkips.push({ ...base, marker });
        }
        const assertion = findMarker(patterns.assertionMarkers, line.text);
        if (assertion !== undefined) {
          facts.assertionChanges.push({ ...base, marker: assertion, side: line.side, ...(addedOnly ? { addedOnly: true as const } : {}) });
        }
      }
      const paired = oldTests.length === newTests.length && oldTests.every((old, index) => old.marker === newTests[index]?.marker);
      if (paired) facts.renamedTests.push(...oldTests.map((old, index) => ({ ...old, to: (newTests[index] as MarkerFact).text })));
      else facts.deletedTests.push(...oldTests);
    }
  }
  return facts;
}

// ---------------------------------------------------------------------------
// 設定の宣言の変更

export interface ConfigChange {
  /** リポジトリルートからの相対パス */
  file: string;
  /** app.<key> / area:<name> / boundaries.<key> / consent.<key>。読めなければ表の名前 */
  ref: string;
  change: "added" | "removed" | "changed" | "unreadable";
  detail: string;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function show(value: TomlValue | undefined): string {
  if (value === undefined) return "（なし）";
  if (Array.isArray(value) && value.every((item) => typeof item !== "object")) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
  return typeof value === "object" ? canonical(value) : JSON.stringify(value);
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 値の変更の説明。文字列の配列は外したものと足したものに分ける（paths を狭めたことが読めるように） */
function valueChange(before: TomlValue | undefined, after: TomlValue | undefined): string {
  const list = (value: TomlValue | undefined) =>
    Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : undefined;
  const old = list(before);
  const next = list(after);
  if (old !== undefined && next !== undefined) {
    const removed = old.filter((item) => !next.includes(item));
    const added = next.filter((item) => !old.includes(item));
    const parts = [];
    if (removed.length > 0) parts.push(`外した: ${removed.map((item) => JSON.stringify(item)).join(", ")}`);
    if (added.length > 0) parts.push(`足した: ${added.map((item) => JSON.stringify(item)).join(", ")}`);
    if (parts.length > 0) return parts.join(" / ");
  }
  return `${show(before)} → ${show(after)}`;
}

function compareKeys(file: string, prefix: string, before: TomlTable, after: TomlTable, skip: string[] = []): ConfigChange[] {
  const changes: ConfigChange[] = [];
  for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (skip.includes(key)) continue;
    const old = before[key];
    const next = after[key];
    if (canonical(old) === canonical(next)) continue;
    const change = old === undefined ? "added" : next === undefined ? "removed" : "changed";
    changes.push({ file, ref: `${prefix}${key}`, change, detail: valueChange(old, next) });
  }
  return changes;
}

function areasOf(app: TomlTable): Map<string, TomlTable> {
  const areas = new Map<string, TomlTable>();
  const list = app["areas"];
  if (!Array.isArray(list)) return areas;
  list.forEach((area, index) => {
    if (!isTable(area)) return;
    const name = typeof area["name"] === "string" ? area["name"] : `#${index + 1}`;
    areas.set(name, area);
  });
  return areas;
}

function compareAreas(file: string, before: TomlTable, after: TomlTable): ConfigChange[] {
  const old = areasOf(before);
  const next = areasOf(after);
  const changes: ConfigChange[] = [];
  for (const name of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const a = old.get(name);
    const b = next.get(name);
    const ref = `area:${name}`;
    if (a === undefined) changes.push({ file, ref, change: "added", detail: `項目を足した: ${canonical(b)}` });
    else if (b === undefined) changes.push({ file, ref, change: "removed", detail: `項目を消した: ${canonical(a)}` });
    else {
      for (const item of compareKeys(file, "", a, b)) {
        changes.push({ file, ref, change: "changed", detail: `${item.ref}: ${item.detail}` });
      }
    }
  }
  return changes;
}

type Parsed = { ok: true; table: TomlTable } | { ok: false; reason: string };

function parseConfig(source: string | undefined): Parsed {
  if (source === undefined) return { ok: true, table: {} };
  try {
    return { ok: true, table: parseToml(source) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 設定ファイルの前後の中身から、宣言（[app]・[[app.areas]]・[boundaries]・[consent]）の変更を並べる。
 * ファイルが無い側は undefined（宣言なし）。読めない側があれば、読めないことを事実にする
 */
export function declarationConfigChanges(file: string, before: string | undefined, after: string | undefined): ConfigChange[] {
  const old = parseConfig(before);
  const next = parseConfig(after);
  const unreadable: ConfigChange[] = [];
  if (!old.ok) unreadable.push({ file, ref: CONFIG_FILE, change: "unreadable", detail: `基準の側を読めません: ${old.reason}` });
  if (!next.ok) unreadable.push({ file, ref: CONFIG_FILE, change: "unreadable", detail: `作業ツリーの側を読めません: ${next.reason}` });
  if (!old.ok || !next.ok) return unreadable;

  const changes: ConfigChange[] = [];
  for (const name of DECLARATION_TABLES) {
    const a = old.table[name];
    const b = next.table[name];
    if (a !== undefined && !isTable(a)) changes.push({ file, ref: name, change: "unreadable", detail: `基準の [${name}] がテーブルではありません` });
    if (b !== undefined && !isTable(b)) changes.push({ file, ref: name, change: "unreadable", detail: `作業ツリーの [${name}] がテーブルではありません` });
    const before = isTable(a) ? a : {};
    const after = isTable(b) ? b : {};
    if (name === "app") {
      changes.push(...compareKeys(file, "app.", before, after, ["areas"]), ...compareAreas(file, before, after));
    } else {
      changes.push(...compareKeys(file, `${name}.`, before, after));
    }
  }
  return changes;
}

// ---------------------------------------------------------------------------
// 事実の収集

export interface FactFile {
  status: string;
  path: string;
  from?: string;
  kind: FileKind;
  untracked?: true;
}

export interface DeletedTestFile {
  path: string;
  /** リネームでテストから外れたときの移動先 */
  to?: string;
}

export interface AfterApproval {
  path: string;
  commits: CommitSummary[];
  uncommitted: boolean;
}

export interface DiffFacts extends MarkerFacts {
  phase: string;
  /**
   * 差分を最後まで調べられたか。false なら、空の項目は「無かった」ではなく「調べられなかった」
   * （基準を解決できない・git が失敗した）。PR の節で「該当なし」と書かない
   */
  complete: boolean;
  base: { name: string; ref: string | undefined; mergeBase: string | undefined };
  files: FactFile[];
  deletedTestFiles: DeletedTestFile[];
  configChanges: ConfigChange[];
  /** このビルドの issue.md が基準から変わっている */
  issueChanged: boolean;
  /** G8 の承認より後の plan.md・test-spec.md の書き換え。承認の記録が無ければ approvedAt は undefined */
  afterG8: { approvedAt: string | undefined; files: AfterApproval[] };
  notices: string[];
}

export interface DiffFactsInput {
  config: ResolvedConfig;
  phase: string;
  /** このビルドのディレクトリ（cycles/{cycle}/build-NN） */
  buildDirectory: string;
  /** サイクルのディレクトリ（サイクルの .hikyaku.config の場所） */
  cycleDirectory: string;
  /** PR のマージ先。解決できなかったときは name に理由の要約、ref に undefined */
  base: { name: string; ref: string | undefined };
  /** 呼び出し元で分かった注意（マージ先を決められなかった理由など） */
  notices?: string[];
}

function emptyFacts(input: DiffFactsInput, mergeBase: string | undefined, notices: string[]): DiffFacts {
  return {
    phase: input.phase,
    complete: false,
    base: { ...input.base, mergeBase },
    files: [],
    deletedTests: [],
    renamedTests: [],
    addedSkips: [],
    assertionChanges: [],
    deletedTestFiles: [],
    configChanges: [],
    issueChanged: false,
    afterG8: { approvedAt: undefined, files: [] },
    notices,
  };
}

function readWorking(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** 未追跡のファイルを、全行が + の hunk として読む。バイナリ（NUL を含む）と大きなファイルは行を持たない */
export function untrackedHunks(repoRoot: string, path: string): FileHunks {
  const absolute = join(repoRoot, path);
  try {
    if (statSync(absolute).size > 2 * 1024 * 1024) return { path, lines: [] };
    const content = readFileSync(absolute, "utf8");
    if (content.includes("\0")) return { path, lines: [] };
    const lines = content.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return { path, lines: lines.map((text, index) => ({ side: "+" as const, line: index + 1, text })) };
  } catch {
    return { path, lines: [] };
  }
}

/**
 * G8 の承認より後の plan.md・test-spec.md の書き換え。
 *
 * 「後」は日時ではなく履歴で決める。承認の記録（progress.jsonl の at）を初めて含んだコミットを境に、
 * それより後のコミットと未コミットの変更を並べる。承認の記録と同じコミットに入った書き換え
 * （G8 の差し戻しで直して、承認と一緒にコミットしたもの）は承認前の変更なので並べない。
 * rebase でコミット日時が書き換わっても前後は変わらない
 */
async function afterApproval(
  repoRoot: string,
  buildDirectory: string,
  buildRelative: string,
  notices: string[],
): Promise<DiffFacts["afterG8"]> {
  const approvedAt = lastG8Approval(buildDirectory, notices);
  if (approvedAt === undefined) return { approvedAt, files: [] };
  const recorded = await commitIntroducing(repoRoot, `${buildRelative}/progress.jsonl`, approvedAt);
  if (recorded === undefined) {
    notices.push("progress.jsonl の履歴を読めないので、G8 の承認後の書き換えを並べられません");
    return { approvedAt, files: [] };
  }
  if (recorded === null) {
    notices.push("G8 の承認の記録がまだコミットされていないので、承認後の書き換えを判定できません（承認の記録をコミットしてから取り直してください）");
    return { approvedAt, files: [] };
  }
  const files: AfterApproval[] = [];
  for (const name of ["test-spec.md", "plan.md"]) {
    const path = `${buildRelative}/${name}`;
    // implement の手順は plan.md の実装ステップのチェックボックスを付けさせる。印だけの変更は合意の書き換えではない
    if (await onlyCheckboxesChanged(repoRoot, recorded, path)) continue;
    const commits = await commitsTouchingSince(repoRoot, path, recorded);
    if (commits === undefined) notices.push(`${path} の履歴を読めません`);
    const uncommitted = await hasUncommittedChange(repoRoot, path);
    if (uncommitted === undefined) notices.push(`${path} の未コミットの変更を確かめられません`);
    if ((commits?.length ?? 0) > 0 || uncommitted === true) files.push({ path, commits: commits ?? [], uncommitted: uncommitted === true });
  }
  return { approvedAt, files };
}

/** チェックボックスの印（[ ] / [x] / [X]）をそろえた本文 */
function withoutCheckMarks(text: string): string {
  return text.replace(/^(\s*[-*+]\s+)\[[ xX]\]/gm, "$1[ ]");
}

/** 差分の事実を調べる作業単位と、その記録のディレクトリ（通し実行はサイクルの直下、patch は patches/ の下） */
export function factsUnit(scope: { config: ResolvedConfig; context: { directory: string } | undefined }, phase: string): { unit: string; directory: string } {
  if (isPatchPhase(phase)) return { unit: phase, directory: join(scope.context?.directory ?? scope.config.hikyakuRoot, patchUnitDirectory(phase) as string) };
  if (scope.context === undefined) throw new HikyakuError("対象のサイクルを決められません");
  // build-001 と build-01 は同じビルド。ディレクトリ名はほかのコマンドと同じく正規化して引く
  const unit = phase === "through" ? phase : buildDirName(normalizeBuildId(phase));
  return { unit, directory: phase === "through" ? scope.context.directory : join(scope.context.directory, unit) };
}

/**
 * 承認の記録を含んだコミットの時点から、作業ツリーの内容がチェックボックスの印しか変わっていないか。
 * 読めなければ false（書き換えとして並べる側に倒す）
 */
async function onlyCheckboxesChanged(repoRoot: string, recorded: string, path: string): Promise<boolean> {
  const before = await readFileAtRef(repoRoot, recorded, path);
  if (before.state !== "found" || before.content === undefined) return false;
  const current = join(repoRoot, path);
  if (!existsSync(current)) return false;
  const now = readFileSync(current, "utf8");
  return now !== before.content && withoutCheckMarks(now) === withoutCheckMarks(before.content);
}

function lastG8Approval(buildDirectory: string, notices: string[]): string | undefined {
  try {
    return readProgress(buildDirectory).findLast((event) => event.skill === "builder" && event.step === "G8" && event.result === "approved")?.at;
  } catch (error) {
    notices.push(`progress.jsonl を読めないので、G8 の承認後の書き換えを並べられません: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function collectDiffFacts(input: DiffFactsInput): Promise<DiffFacts> {
  const { config } = input;
  const repoRoot = config.repoRoot;
  const notices: string[] = [...(input.notices ?? [])];
  if (input.base.ref === undefined) {
    if (notices.length === 0) notices.push(`差分の基準（${input.base.name}）をローカルで解決できません。fetch してから実行し直してください`);
    return emptyFacts(input, undefined, notices);
  }
  const mergeBase = await mergeBaseOf(repoRoot, input.base.ref);
  if (mergeBase === undefined) {
    notices.push(`HEAD と ${input.base.ref} の merge-base を求められません（浅い clone なら履歴を取得してください）`);
    return emptyFacts(input, undefined, notices);
  }

  const buildRelative = relative(repoRoot, input.buildDirectory);
  // 通し実行と patch は、記録のディレクトリをまるごと除く（通し実行ではサイクルの直下）
  const excluded = input.phase === "through" || isPatchPhase(input.phase) ? [buildRelative] : BUILD_ARTIFACTS.map((name) => `${buildRelative}/${name}`);
  const patterns = config.diff;

  const [entries, listedUntracked] = await Promise.all([nameStatus(repoRoot, mergeBase, excluded), untrackedFiles(repoRoot, excluded)]);
  if (entries === undefined) {
    notices.push("git diff --name-status を実行できませんでした");
    return emptyFacts(input, mergeBase, notices);
  }
  let complete = true;
  if (listedUntracked === undefined) {
    complete = false;
    notices.push("未追跡のファイルを列挙できなかったので、未追跡のファイルは調べていません");
  }
  const untracked = listedUntracked ?? [];

  // 印を見るのはテストファイルだけなので、行の差分もテストファイルに絞って取る
  // （大きなロックファイルや生成コードで git diff が上限を超え、事実ごと失わないように）
  const testPaths = entries
    .filter((entry) => entry.status !== "D" && classifyPath(patterns, entry.path) === "test")
    .flatMap((entry) => (entry.from === undefined ? [entry.path] : [entry.from, entry.path]));
  const diff = await unifiedDiff(repoRoot, mergeBase, testPaths);
  if (diff === undefined) {
    complete = false;
    notices.push("テストファイルの git diff を実行できなかったので、テストの宣言・スキップ・アサーションの行は調べていません");
  }

  const files: FactFile[] = entries.map((entry) => ({
    status: entry.status,
    path: entry.path,
    ...(entry.from === undefined ? {} : { from: entry.from }),
    kind: classifyPath(patterns, entry.path),
  }));
  for (const path of untracked) files.push({ status: "A", path, kind: classifyPath(patterns, path), untracked: true });

  const deletedTestFiles: DeletedTestFile[] = [];
  for (const entry of entries) {
    if (entry.status === "D" && classifyPath(patterns, entry.path) === "test") deletedTestFiles.push({ path: entry.path });
    if (entry.status === "R" && entry.from !== undefined && classifyPath(patterns, entry.from) === "test" && classifyPath(patterns, entry.path) !== "test") {
      deletedTestFiles.push({ path: entry.from, to: entry.path });
    }
  }

  // 未追跡のファイルは、印を見るテストファイルだけを読む
  const untrackedTests = untracked.filter((path) => classifyPath(patterns, path) === "test");
  const hunks = [...parseUnifiedDiff(diff ?? ""), ...untrackedTests.map((path) => untrackedHunks(repoRoot, path))];
  // 削除したファイルは、ファイルの削除そのものを事実にする（宣言を1行ずつ並べ直さない）
  const markerFacts = collectMarkerFacts(hunks, patterns, new Set(deletedTestFiles.filter((file) => file.to === undefined).map((file) => file.path)));
  // 新しく足したテストファイルのアサーションは、既存のテストを変えたものではない。全部並べると、
  // 既存のテストから消したアサーションが PR の節の打ち切りに隠れるので並べない（スキップの追加は並べる）
  const added = new Set([...entries.filter((entry) => entry.status === "A").map((entry) => entry.path), ...untrackedTests]);
  markerFacts.assertionChanges = markerFacts.assertionChanges.filter((fact) => !added.has(fact.path));

  const configChanges: ConfigChange[] = [];
  for (const absolute of [join(repoRoot, CONFIG_FILE), join(input.cycleDirectory, CONFIG_FILE)]) {
    const path = relative(repoRoot, absolute);
    const before = await readFileAtRef(repoRoot, mergeBase, path);
    if (before.state === "unreadable") {
      complete = false;
      notices.push(`基準の ${path} を読めないので、設定の宣言の変更は調べていません: ${before.unavailable ?? "理由不明"}`);
      continue;
    }
    configChanges.push(...declarationConfigChanges(path, before.content, readWorking(absolute)));
  }

  const issuePath = `${buildRelative}/issue.md`;
  const issueChanged = files.some((file) => file.path === issuePath || file.from === issuePath);

  const noticesBefore = notices.length;
  const afterG8 = await afterApproval(repoRoot, input.buildDirectory, buildRelative, notices);
  if (notices.length > noticesBefore) complete = false;

  return {
    phase: input.phase,
    complete,
    base: { ...input.base, mergeBase },
    files,
    ...markerFacts,
    deletedTestFiles,
    configChanges,
    issueChanged,
    afterG8,
    notices,
  };
}

// ---------------------------------------------------------------------------
// agreement.md

/** agreement.md の「## 返した理由」の箇条書き（指摘を直さずに理由を返したもの） */
export function agreementReasons(markdown: string): string[] {
  const reasons: string[] = [];
  let inside = false;
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    if (/^##\s/.test(line)) {
      inside = /^##\s+返した理由\s*$/.test(line);
      continue;
    }
    if (!inside) continue;
    const bullet = /^[-*]\s+(.*\S)\s*$/.exec(line);
    if (bullet !== null) {
      const text = bullet[1] as string;
      if (!/^(なし|無し|該当なし)[。]?$/.test(text)) reasons.push(text);
    } else if (/^\s{2,}\S/.test(line) && reasons.length > 0) {
      reasons[reasons.length - 1] += ` ${line.trim()}`;
    }
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// 描画

const STATUS_LABEL: Record<string, string> = { A: "追加", M: "変更", D: "削除", R: "リネーム", C: "コピー", T: "種類の変更" };
const KIND_LABEL: Record<FileKind, string> = { implementation: "実装", test: "テスト", generated: "生成物" };
const CHANGE_LABEL: Record<ConfigChange["change"], string> = { added: "追加", removed: "削除", changed: "変更", unreadable: "読めない" };

/** PR 本文の1節に並べる行の上限。超えた分は件数だけを示し、全件は CLI で見る */
const PR_LIMIT = 20;

function code(text: string): string {
  const clipped = text.length > 120 ? `${text.slice(0, 117)}...` : text;
  return clipped.includes("`") ? `\`\` ${clipped} \`\`` : `\`${clipped}\``;
}

function limited(lines: string[], limit: number | undefined, phase: string): string[] {
  if (limit === undefined || lines.length <= limit) return lines;
  return [...lines.slice(0, limit), `- ほか ${lines.length - limit} 件（全件は \`hikyaku diff facts ${phase}\`）`];
}

interface Section {
  title: string;
  lines: string[];
}

/**
 * アサーションの行。消した・書き換えた行を先に並べ、足しただけの行はファイルごとの件数にまとめる
 * （追加が多いと、消したアサーションが PR の節の打ち切りに隠れるため。1行ずつは --format json で読める）
 */
function assertionLines(facts: AssertionFact[]): string[] {
  const line = (fact: AssertionFact) => `- ${code(`${fact.path}:${fact.line}`)}（${fact.side === "-" ? "削除" : "追加"}） ${code(fact.text)}`;
  const counts = new Map<string, number>();
  for (const fact of facts) if (fact.addedOnly === true) counts.set(fact.path, (counts.get(fact.path) ?? 0) + 1);
  return [
    ...facts.filter((fact) => fact.side === "-").map(line),
    ...facts.filter((fact) => fact.side === "+" && fact.addedOnly !== true).map(line),
    ...[...counts].map(([path, count]) => `- ${code(path)}: 足しただけの行 ${count} 件`),
  ];
}

function factSections(facts: DiffFacts): Section[] {
  const sections: Section[] = [
    {
      title: "テストファイルの削除",
      lines: facts.deletedTestFiles.map((file) =>
        file.to === undefined ? `- ${code(file.path)}（削除）` : `- ${code(file.path)}（リネームでテストから外れた: → ${code(file.to)}）`,
      ),
    },
    { title: "削除されたテストの宣言", lines: facts.deletedTests.map((fact) => `- ${code(`${fact.path}:${fact.line}`)} ${code(fact.text)}`) },
    {
      title: "テストの宣言の文言の変更（旧 → 新）",
      lines: facts.renamedTests.map((fact) => `- ${code(`${fact.path}:${fact.line}`)} ${code(fact.text)} → ${code(fact.to)}`),
    },
    { title: "追加されたスキップの印", lines: facts.addedSkips.map((fact) => `- ${code(`${fact.path}:${fact.line}`)} ${code(fact.text)}`) },
    {
      title: "アサーションの行の変更（緩和かどうかは判定していない）",
      lines: assertionLines(facts.assertionChanges),
    },
    {
      title: "設定の宣言の変更",
      lines: facts.configChanges.map((change) => `- ${code(change.file)} ${code(change.ref)}: ${CHANGE_LABEL[change.change]}（${change.detail}）`),
    },
  ];
  const agreement: string[] = [];
  if (facts.issueChanged) agreement.push("- このビルドの issue.md が基準から変わっています");
  for (const file of facts.afterG8.files) {
    const parts = file.commits.map((commit) => `${commit.sha}「${commit.subject}」`);
    if (file.uncommitted) parts.push("未コミットの変更");
    agreement.push(`- G8 の承認（${facts.afterG8.approvedAt}）より後の ${code(file.path)} の書き換え: ${parts.join("、")}`);
  }
  sections.push({ title: "合意の文書の書き換え", lines: agreement });
  return sections;
}

/** レビュアーとユーザーが読む形（既定の出力） */
export function renderFactsText(facts: DiffFacts): string {
  const out = [
    `差分の事実: ${facts.phase}`,
    `基準: ${facts.base.ref ?? facts.base.name}${facts.base.mergeBase === undefined ? "" : `（merge-base ${facts.base.mergeBase.slice(0, 7)}）`} から作業ツリーまで`,
    "スコープの内外や、アサーションの変更が緩和かどうかは判定していません。",
    ...(facts.complete ? [] : ["差分を最後まで調べられませんでした。「なし」は無かったことを意味しません（理由は「注意」）。"]),
    "",
    "## 変更ファイル",
    "",
  ];
  if (facts.files.length === 0) out.push("なし");
  for (const file of facts.files) {
    const status = STATUS_LABEL[file.status] ?? file.status;
    const from = file.from === undefined ? "" : `（← ${file.from}）`;
    out.push(`- ${status}・${KIND_LABEL[file.kind]}${file.untracked === true ? "・未追跡" : ""}: ${file.path}${from}`);
  }
  for (const section of factSections(facts)) {
    out.push("", `## ${section.title}`, "", ...(section.lines.length === 0 ? ["なし"] : section.lines));
  }
  if (facts.complete && facts.afterG8.approvedAt === undefined) out.push("", "G8 の承認の記録が無いので、承認後の書き換えは並べていません。");
  if (facts.notices.length > 0) out.push("", "## 注意", "", ...facts.notices.map((notice) => `- ${notice}`));
  return out.join("\n");
}

/**
 * PR 本文の節。変更ファイルの一覧は PR の diff で読めるので写さない（原則7）。
 * 問題を変えうる事実と、agreement.md に返した理由だけを並べる。
 * agreement は agreement.md の中身（無ければ undefined）
 */
export function renderFactsPr(facts: DiffFacts, agreement: string | undefined): string {
  const out = ["## 差分の事実と合意の突き合わせ", ""];
  out.push(`スクリプトが差分から並べた事実です。緩和やスコープの内外は判定していません（全件は \`hikyaku diff facts ${facts.phase}\`）。`);
  const sections = factSections(facts).filter((section) => section.lines.length > 0);
  if (!facts.complete) {
    out.push("", "**差分を最後まで調べられませんでした。** 下に無い事実が無かったとは限りません（理由は「注意」）。");
  } else if (sections.length === 0) {
    out.push("", "該当なし（テストの削除・スキップ・アサーションの変更・設定の宣言の変更・合意の文書の書き換えはありません）。");
  }
  for (const section of sections) {
    out.push("", `### ${section.title}`, "", ...limited(section.lines, PR_LIMIT, facts.phase));
  }
  if (facts.notices.length > 0) out.push("", "### 注意", "", ...facts.notices.map((notice) => `- ${notice}`));
  // 通し実行の合意との突き合わせはレビューが行い、結果は本文の「見てほしいところ」と基準ごとの表に載る
  if (facts.phase === "through") return out.join("\n");
  out.push("", "### 合意に無いと指摘された変更と、返した理由", "");
  if (agreement === undefined) {
    out.push(`${AGREEMENT_FILE} がありません（agreement-review を終えていません）。`);
  } else {
    const reasons = agreementReasons(agreement);
    out.push(...(reasons.length === 0 ? ["なし"] : reasons.map((reason) => `- ${reason}`)));
  }
  return out.join("\n");
}
