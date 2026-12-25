/**
 * 通し実行と patch のビルドの段取り。通し実行では、design-delta.md の「ビルド」の節と user-stories.md から、Workflow（workflows/build.js）に渡す入力を作る。
 *
 * 並行にするのは、依存が無く、触るファイルも重ならないビルドだけ。Workflow の worktree の分離は使わない（既定で
 * リモートのデフォルトブランチから切られ、このサイクルの企画と設計が入らず、終わったあとの取り込みも要るため）。
 * 重なるビルドは、書いた順に直列にする
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { buildRunFile } from "./build-run.mts";
import type { ResolvedConfig } from "./config.mts";
import { HikyakuError } from "./errors.mts";
import { agreedItems, agreementProblem, draftPath, readDraft } from "./patch-agreement.mts";
import { overlaps, repositoryFiles } from "./risk.mts";
import { splitList } from "./rules.mts";
import { definedCriteria, markdownSection } from "./traceability.mts";
import type { CycleContext } from "./workspace.mts";

export interface PlannedBuild {
  id: string;
  goal: string;
  criteria: string[];
  dependsOn: string[];
  scope: string[];
}

/** Workflow の入力。workflows/build.js が読む */
export interface BuildInput {
  /** 作業単位の名前（コミットの要約に使う） */
  unit: string;
  /** 基準ごとの確認の記録（build criteria）と、差分の事実（diff facts）のコマンド。後ろにオプションだけを足して使う */
  commands: { criteria: string; facts: string };
  base: string;
  tests: string;
  /** 止まった理由への答えの本文を控えるファイル。args の answers には動きと番号だけを載せる */
  answersFile: string;
  docs: { stories: string; design: string[]; rules: string[] };
  builds: PlannedBuild[];
  /** 順に進める段。段の中は並行 */
  waves: string[][];
  /** true なら、判定に関わらずセキュリティ専任のレビューを起動する（LLM は足すことだけできる） */
  security?: true;
  /** 調べてある、変える場所・倣う先例・直すテスト（patch。作業役が探し直して、ファイルを全文で読まないように） */
  places?: string;
  /** 前の実行を再開できず、作業ツリーの続きから始める */
  continuing?: true;
}

const LINE = /^[-*]\s+(B\d+)\s*[:：]\s*(.+?)（(.+)）\s*$/;
const FIELD = /^(基準|依存|触る)\s*[:：]\s*(.*)$/;
const none = (value: string): boolean => /^(なし|無し|-|—)?$/.test(value.trim());

/** 「## ビルド」の節。`- B1: 目的（基準: US-1.1, US-1.2 / 依存: なし / 触る: src/a/**）` の形の行を読む */
export function parseBuilds(design: string): PlannedBuild[] {
  const section = markdownSection(design, "ビルド") ?? "";
  const builds: PlannedBuild[] = [];
  for (const line of section.split("\n").map((raw) => raw.trim()).filter((raw) => /^[-*]\s+B\d/.test(raw))) {
    const match = LINE.exec(line);
    if (match === null) throw new HikyakuError(`design-delta.md の「ビルド」の行を読めません: ${line}`, "形: - B1: 目的（基準: US-1.1, US-1.2 / 依存: なし / 触る: src/a/**, tests/a/**）");
    const fields = new Map((match[3] as string).split(/\s\/\s/).map((part) => {
      const field = FIELD.exec(part.trim());
      if (field === null) throw new HikyakuError(`design-delta.md の「ビルド」の欄を読めません: ${part}`, "欄は 基準・依存・触る です（区切りは前後に空白のある /）。");
      return [field[1] as string, (field[2] as string).replaceAll("`", "")] as const;
    }));
    const values = (name: string): string[] => (none(fields.get(name) ?? "") ? [] : splitList(fields.get(name) as string).map((value) => value.trim()));
    builds.push({ id: match[1] as string, goal: match[2] as string, criteria: values("基準"), dependsOn: values("依存"), scope: values("触る") });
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
      const shared = later.scope.length === 0 || earlier.scope.length === 0 || later.scope.some((a) => earlier.scope.some((b) => overlaps(a, b, files)));
      if (!shared) continue;
      after.get(later.id)?.add(earlier.id);
      notices.push(`${earlier.id} と ${later.id} は触るファイルが重なりうるので、並行にせず順に進める`);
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
export function buildCriteria(cycle: CycleContext): Map<string, string[]> {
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

export interface BuildOptions { cli: string; base: string; tests: string; rules: string[]; security: boolean; continuing: boolean }

function common(options: BuildOptions, unit: string, operand: string): Pick<BuildInput, "unit" | "answersFile" | "commands" | "base" | "tests" | "security" | "continuing"> {
  return {
    unit,
    answersFile: buildRunFile(unit),
    commands: { criteria: `${options.cli} build criteria ${operand}`, facts: `${options.cli} diff facts ${operand}` },
    base: options.base,
    tests: options.tests,
    ...(options.security ? { security: true as const } : {}),
    ...(options.continuing ? { continuing: true as const } : {}),
  };
}

/** patch の入力。合意（PR の本文の下書き）を受け入れ基準として、いつも1つのビルドで作る */
export function patchBuildInput(config: ResolvedConfig, phase: string, cycle: CycleContext | undefined, goal: string, options: BuildOptions & { places?: string | undefined }): { input: BuildInput; notices: string[] } {
  const problem = agreementProblem(config.repoRoot, phase);
  if (problem !== undefined) throw new HikyakuError(problem);
  const criteria = agreedItems(readDraft(config.repoRoot, phase) ?? "");
  return {
    input: {
      ...common(options, phase, `${phase}${cycle === undefined ? "" : ` ${cycle.name}`}`),
      ...(options.places === undefined || options.places.trim() === "" ? {} : { places: options.places.trim() }),
      docs: { stories: draftPath(phase), design: [], rules: options.rules },
      builds: [{ id: "B1", goal, criteria, dependsOn: [], scope: [] }],
      waves: [["B1"]],
    },
    notices: [],
  };
}

export function buildInput(
  config: ResolvedConfig,
  cycle: CycleContext,
  options: BuildOptions,
): { input: BuildInput; notices: string[] } {
  const path = (name: string): string => relative(config.repoRoot, join(cycle.directory, name)).split("\\").join("/");
  const read = (name: string): string => {
    const absolute = join(cycle.directory, name);
    if (!existsSync(absolute)) throw new HikyakuError(`${path(name)} がありません`);
    return readFileSync(absolute, "utf8");
  };
  const criteria = [...new Set(definedCriteria(read("planning/user-stories.md")))];
  const planned = parseBuilds(read("design/design-delta.md"));
  const builds = planned.length > 0 ? planned : [{ id: "B1", goal: cycle.record.summary || "受け入れ基準を満たす", criteria, dependsOn: [], scope: [] }];
  const duplicated = builds.map((build) => build.id).filter((id, index, all) => all.indexOf(id) !== index);
  if (duplicated.length > 0) throw new HikyakuError(`「ビルド」の番号が重複しています: ${duplicated.join(", ")}`);
  const unknown = builds.flatMap((build) => build.criteria).filter((id) => !criteria.includes(id));
  if (unknown.length > 0) throw new HikyakuError(`user-stories.md に無い基準が「ビルド」にあります: ${unknown.join(", ")}`);
  const missing = criteria.filter((id) => !builds.some((build) => build.criteria.includes(id)));
  if (missing.length > 0) throw new HikyakuError(`どのビルドにも割り当てられていない基準があります: ${missing.join(", ")}`);
  const { waves, notices } = planWaves(builds, builds.length > 1 ? repositoryFiles(config) : []);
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
    },
    notices,
  };
}
