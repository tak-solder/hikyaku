/**
 * 通し実行と patch のビルドの段取り。通し実行では、design-delta.md の「ビルド」の節と user-stories.md から、Workflow（workflows/build.js）に渡す入力を作る。
 *
 * 並行にするのは、依存が無く、触るファイルも重ならないビルドだけ。Workflow の worktree の分離は使わない（既定で
 * リモートのデフォルトブランチから切られ、このサイクルの企画と設計が入らず、終わったあとの取り込みも要るため）。
 * 重なるビルドは、書いた順に直列にする。
 *
 * 並行に進めるために、ビルドは「骨組み → レイヤーごと → 結合」に分けられる（#196）。骨組みとレイヤーごとのビルドは受け入れ基準を
 * 持たなくてよく、設計の「インターフェース」の節と突き合わせる。基準は、結合のビルドか最上位のレイヤーのビルドが受け持つ
 * （どの基準も、どれかのビルドの担当であることは変わらない）
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { buildRunFile } from "./build-run.mts";
import type { ResolvedConfig } from "./config.mts";
import { HikyakuError } from "./errors.mts";
import { hasSectionBody, INTERFACE_HEADING, UNVERIFIABLE_HEADING, unverifiableIds } from "./gate-brief.mts";
import { agreedItems, agreementProblem, draftPath, readDraft } from "./patch-agreement.mts";
import { overlaps, repositoryFiles } from "./risk.mts";
import { splitList } from "./rules.mts";
import { sectionEntries } from "./promotions.mts";
import { definedCriteria } from "./traceability.mts";
import type { CycleContext } from "./workspace.mts";

interface PlannedBuild {
  id: string;
  goal: string;
  criteria: string[];
  dependsOn: string[];
  scope: string[];
  /** そのビルドの範囲のテストのコマンド（`確かめる:`）。作業役はこれだけを実行し、全体のテストは段の終わりに検証役が流す */
  tests?: string;
}

/** Workflow の入力。workflows/build.js が読む */
export interface BuildInput {
  /** 作業単位の名前（コミットの要約に使う） */
  unit: string;
  /** 基準ごとの確認の記録（build criteria）・差分の事実（diff facts）・段の終わりの検証（build check）のコマンド。後ろにオプションだけを足して使う */
  commands: { criteria: string; facts: string; check: string };
  base: string;
  tests: string;
  /** 止まった理由への答えの本文を控えるファイル。args の answers には動きと番号だけを載せる */
  answersFile: string;
  docs: { stories: string; design: string[]; rules: string[] };
  builds: PlannedBuild[];
  /** 順に進める段。段の中は並行 */
  waves: string[][];
  /** 設計が「ビルドの中では確かめられない」と挙げた基準の番号。テストが無くても、作業役は未確認と記録し、レビューは未達に数えない */
  unverifiable?: string[];
  /** 実行の記録を読めないので、エージェントに開始と終了の印を記録させる（build timing が読む）。コマンドの前半（後ろにラベルと start|end を足す） */
  marks?: string;
  /** true なら、判定に関わらずセキュリティ専任のレビューを起動する（LLM は足すことだけできる） */
  security?: true;
  /** 調べてある、変える場所・倣う先例・直すテスト（patch。作業役が探し直して、ファイルを全文で読まないように） */
  places?: string;
  /** 前の実行を再開できず、作業ツリーの続きから始める */
  continuing?: true;
}

const LINE = /^[-*]\s+(B\d+)\s*[:：]\s*(.+?)（(.+)）\s*$/;
const FIELD = /^(基準|依存|触る|確かめる)\s*[:：]\s*(.*)$/;
const SHAPE = "- B1: 目的（基準: US-1.1, US-1.2 / 依存: なし / 触る: src/a/**, tests/a/** / 確かめる: npm test -- tests/a）";
const none = (value: string): boolean => /^(なし|無し|-|—)?$/.test(value.trim());

/** 「## ビルド」の節。`- B1: 目的（基準: US-1.1, US-1.2 / 依存: なし / 触る: src/a/** / 確かめる: npm test -- tests/a）` の形の行を読む。`確かめる` は省ける */
export function parseBuilds(design: string): PlannedBuild[] {
  // 見出しに雛形の括弧書きを残した形（`## ビルド （1つなら省く。…）`）も読む。読み落とすと、分けた設計が黙って1つのビルドになる
  const inSection = sectionEntries(design, "ビルド").lines;
  const builds: PlannedBuild[] = [];
  for (const line of design.split(/\r?\n/).filter((_, index) => inSection.has(index)).map((raw) => raw.trim()).filter((raw) => /^[-*]\s+B\d/.test(raw))) {
    const match = LINE.exec(line);
    if (match === null) throw new HikyakuError(`design-delta.md の「ビルド」の行を読めません: ${line}`, `形: ${SHAPE}`);
    const fields = new Map((match[3] as string).split(/\s\/\s/).map((part) => {
      const field = FIELD.exec(part.trim());
      if (field === null) throw new HikyakuError(`design-delta.md の「ビルド」の欄を読めません: ${part}`, "欄は 基準・依存・触る・確かめる です（区切りは前後に空白のある /）。");
      return [field[1] as string, (field[2] as string).replaceAll("`", "")] as const;
    }));
    const values = (name: string): string[] => (none(fields.get(name) ?? "") ? [] : splitList(fields.get(name) as string).map((value) => value.trim()));
    // コマンドはカンマを含むので、区切らずにそのまま読む
    const tests = none(fields.get("確かめる") ?? "") ? undefined : (fields.get("確かめる") as string).trim();
    builds.push({ id: match[1] as string, goal: match[2] as string, criteria: values("基準"), dependsOn: values("依存"), scope: values("触る"), ...(tests === undefined ? {} : { tests }) });
  }
  return builds;
}

/** 段に分ける。依存と、触るファイルの重なりで順序を決める。重なりで直列にした組は notices に出す */
export function planWaves(builds: PlannedBuild[], files: string[]): { waves: string[][]; notices: string[] } {
  const notices: string[] = [];
  const ids = builds.map((build) => build.id);
  const after = new Map(builds.map((build) => [build.id, new Set(build.dependsOn)]));
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    [...(after.get(from) ?? [])].some((next) => next === to || (!seen.has(next) && reaches(next, to, seen.add(next))));
  for (const build of builds) {
    for (const id of build.dependsOn) if (!ids.includes(id)) throw new HikyakuError(`${build.id} の依存 ${id} が「ビルド」にありません`);
    if (reaches(build.id, build.id)) throw new HikyakuError(`ビルドの依存が循環しています: ${build.id}`);
  }
  builds.forEach((later, index) => {
    for (const earlier of builds.slice(0, index)) {
      if (reaches(later.id, earlier.id) || reaches(earlier.id, later.id)) continue;
      const open = [earlier, later].filter((build) => build.scope.length === 0).map((build) => `${build.id} の「触る」が空`);
      const pairs = earlier.scope.flatMap((a) => later.scope.filter((b) => overlaps(a, b, files)).map((b) => (a === b ? a : `${a} と ${b}`)));
      if (open.length === 0 && pairs.length === 0) continue;
      after.get(later.id)?.add(earlier.id);
      // 重なったパスを添える（設計が、組み直すかを決められるように）。多ければ先頭だけ
      const shown = open.length > 0 ? open.join("、") : `${pairs.slice(0, 3).join(" / ")}${pairs.length > 3 ? ` ほか ${pairs.length - 3} 組` : ""}`;
      notices.push(`${earlier.id} と ${later.id} は触るファイルが重なりうるので、並行にせず順に進める（${shown}）`);
    }
  });
  const waves: string[][] = [];
  const done = new Set<string>();
  while (done.size < ids.length) {
    const ready = ids.filter((id) => !done.has(id) && [...(after.get(id) ?? [])].every((dependency) => done.has(dependency)));
    waves.push(ready);
    for (const id of ready) done.add(id);
  }
  return { waves, notices };
}

/** エージェントの数の見込み。usual は指摘が無いとき、most は全ビルドに高の指摘が出て、専任のレビューも毎回要るとき（検証は、直しのあとにもう1回） */
export function estimateAgents(waves: string[][], security: boolean): { usual: number; most: number } {
  const builds = waves.flat().length;
  return { usual: builds * 2 + waves.length * (security ? 2 : 1), most: builds * 4 + waves.length * 3 };
}

/** ビルドごとの担当の基準。「ビルド」の節が無ければ、全基準が B1 の担当 */
function buildCriteria(cycle: CycleContext): Map<string, string[]> {
  const read = (name: string): string => (existsSync(join(cycle.directory, name)) ? readFileSync(join(cycle.directory, name), "utf8") : "");
  const planned = parseBuilds(read("design/design-delta.md"));
  if (planned.length > 0) return new Map(planned.map((build) => [build.id, build.criteria]));
  return new Map([["B1", [...new Set(definedCriteria(read("planning/user-stories.md")))]]]);
}

/** 記録のファイルに使う作業単位の名前 */
export const criteriaUnit = (phase: string, cycle: CycleContext | undefined): string => (phase === "through" ? (cycle?.name ?? phase) : phase);

/** 作業単位のビルドごとの基準。通し実行はサイクルの文書から、patch は合意の下書きから読む */
export function plannedCriteria(repoRoot: string, phase: string, cycle: CycleContext | undefined): Map<string, string[]> {
  if (phase === "through") return cycle === undefined ? new Map() : buildCriteria(cycle);
  return new Map([["B1", agreedItems(readDraft(repoRoot, phase) ?? "")]]);
}

export interface BuildOptions { cli: string; base: string; tests: string; rules: string[]; security: boolean; continuing: boolean; marks: boolean }

function common(options: BuildOptions, unit: string, operand: string): Pick<BuildInput, "unit" | "answersFile" | "commands" | "base" | "tests" | "security" | "continuing" | "marks"> {
  return {
    unit,
    answersFile: buildRunFile(unit),
    commands: { criteria: `${options.cli} build criteria ${operand}`, facts: `${options.cli} diff facts ${operand}`, check: `${options.cli} build check ${operand}` },
    base: options.base,
    tests: options.tests,
    ...(options.security ? { security: true as const } : {}),
    ...(options.continuing ? { continuing: true as const } : {}),
    ...(options.marks ? { marks: `${options.cli} build timing ${operand} --mark` } : {}),
  };
}

/** patch の入力。合意（PR の本文の下書き）を受け入れ基準として、いつも1つのビルドで作る */
export function patchBuildInput(config: ResolvedConfig, phase: string, goal: string, options: BuildOptions & { places?: string | undefined }): BuildInput {
  const problem = agreementProblem(config.repoRoot, phase);
  if (problem !== undefined) throw new HikyakuError(problem);
  const criteria = agreedItems(readDraft(config.repoRoot, phase) ?? "");
  return {
    ...common(options, phase, phase),
    ...(options.places === undefined || options.places.trim() === "" ? {} : { places: options.places.trim() }),
    docs: { stories: draftPath(phase), design: [], rules: options.rules },
    builds: [{ id: "B1", goal, criteria, dependsOn: [], scope: [] }],
    waves: [["B1"]],
  };
}

/**
 * 並行する段のビルドのうち、「確かめる」に全体のコマンド（--tests を && で分けた部分）と同じものが入っているもの。
 * 作業役は同じ作業ツリーで並行に書くので、全体の型検査や lint を流すと、相手の書きかけで落ちる。同じ文字列だけを見る
 * （範囲を絞った `tsc -p packages/a` は通す）
 */
export function wholeInParallel(input: Pick<BuildInput, "builds" | "waves">, tests: string): string[] {
  const parts = (command: string): string[] => command.split("&&").map((part) => part.trim().replace(/\s+/g, " ")).filter((part) => part !== "");
  const whole = new Set(parts(tests));
  return input.waves.filter((wave) => wave.length > 1).flatMap((wave) => wave.flatMap((id) => {
    const hit = parts(input.builds.find((build) => build.id === id)?.tests ?? "").filter((part) => whole.has(part));
    return hit.length === 0 ? [] : [`${id}（${hit.join(" && ")}）`];
  }));
}

export interface BuildPlan {
  builds: PlannedBuild[];
  waves: string[][];
  /** 重なりで直列にした組（重なったパスつき） */
  notices: string[];
  unverifiable: string[];
}

/**
 * サイクルの設計から、ビルドと段を決める。design の done の報告（段の並びを、G4 の前に見せる）と build input が同じものを使う。
 * 読めない行・無い依存・循環・割り当ての無い基準・突き合わせ先の無いビルドはエラー
 */
export function planBuilds(config: ResolvedConfig, cycle: CycleContext): BuildPlan {
  const path = (name: string): string => relative(config.repoRoot, join(cycle.directory, name)).split("\\").join("/");
  const read = (name: string): string => {
    const absolute = join(cycle.directory, name);
    if (!existsSync(absolute)) throw new HikyakuError(`${path(name)} がありません`);
    return readFileSync(absolute, "utf8");
  };
  const criteria = [...new Set(definedCriteria(read("planning/user-stories.md")))];
  const design = read("design/design-delta.md");
  const planned = parseBuilds(design);
  const builds = planned.length > 0 ? planned : [{ id: "B1", goal: cycle.record.summary || "受け入れ基準を満たす", criteria, dependsOn: [], scope: [] }];
  const duplicated = builds.map((build) => build.id).filter((id, index, all) => all.indexOf(id) !== index);
  if (duplicated.length > 0) throw new HikyakuError(`「ビルド」の番号が重複しています: ${duplicated.join(", ")}`);
  const unknown = builds.flatMap((build) => build.criteria).filter((id) => !criteria.includes(id));
  if (unknown.length > 0) throw new HikyakuError(`user-stories.md に無い基準が「ビルド」にあります: ${unknown.join(", ")}`);
  const missing = criteria.filter((id) => !builds.some((build) => build.criteria.includes(id)));
  if (missing.length > 0) throw new HikyakuError(`どのビルドにも割り当てられていない基準があります: ${missing.join(", ")}`, "骨組みとレイヤーごとのビルドは基準を持たなくてよいが、どの基準も、結合のビルドか最上位のレイヤーのビルドが受け持ちます。");
  // 基準を持たないビルドは、設計の「インターフェース」の節と突き合わせる。節が無いと、作業役もレビューも突き合わせる先が無い
  const bare = builds.filter((build) => build.criteria.length === 0).map((build) => build.id);
  if (bare.length > 0 && !hasSectionBody(design, INTERFACE_HEADING)) {
    throw new HikyakuError(
      `受け入れ基準を持たないビルド（${bare.join(", ")}）の突き合わせ先がありません`,
      `design-delta.md に「## ${INTERFACE_HEADING}」の節を書いてください（骨組みが作り、ほかのビルドが守る型・関数の形・スキーマ・生成物の作り方）。`,
    );
  }
  const unverifiable = unverifiableIds(design);
  const strange = unverifiable.filter((id) => !criteria.includes(id));
  if (strange.length > 0) throw new HikyakuError(`user-stories.md に無い基準が「${UNVERIFIABLE_HEADING}」にあります: ${strange.join(", ")}`);
  const { waves, notices } = planWaves(builds, builds.length > 1 ? repositoryFiles(config) : []);
  return { builds, waves, notices, unverifiable };
}

/** 段の並びの表示（`B1 → B2 + B3 → B4`） */
export const wavesLine = (waves: string[][]): string => waves.map((wave) => wave.join(" + ")).join(" → ");

export function buildInput(
  config: ResolvedConfig,
  cycle: CycleContext,
  options: BuildOptions,
): { input: BuildInput; notices: string[] } {
  const path = (name: string): string => relative(config.repoRoot, join(cycle.directory, name)).split("\\").join("/");
  const { builds, waves, notices, unverifiable } = planBuilds(config, cycle);
  return {
    input: {
      ...common(options, cycle.name, `through ${cycle.name}`),
      docs: {
        stories: path("planning/user-stories.md"),
        design: ["design/design-delta.md", "design/contracts.md"].filter((name) => existsSync(join(cycle.directory, name))).map(path),
        rules: options.rules,
      },
      builds,
      waves,
      ...(unverifiable.length === 0 ? {} : { unverifiable }),
    },
    notices,
  };
}
