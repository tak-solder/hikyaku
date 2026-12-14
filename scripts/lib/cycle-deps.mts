/**
 * サイクルをまたぐ依存（cycles.md の「依存」列）の判定（#161）。
 *
 * 依存先のサイクルの**全ビルドの完了の記録が、このツリーの履歴に在るか**で判定する。ビルド単位の依存と同じく
 * 「成果が履歴に在るか」を問うので、依存先が closed になるのを待たずに着手できる（マージかスタックで成果が
 * 入れば足りる）。ビルド単位のクロスサイクル依存は扱わない（サイクル単位で全ビルドを待つ）。
 *
 * 断面は2つ。着手判定（next・start・conductor slots）は HEAD、conductor が依存先を取り込めるかの判断は
 * デフォルトブランチ（origin/{base}）。依存先の一覧（cycles.md）と所在は作業ツリーから読む。
 *
 * 依存先が closed なら、ビルドを見ずに満たしたとする。3.2 までの「依存が満たされた = 依存先が closed」と同じ意味を
 * 保つため（未完了のビルドを残して閉じたサイクルや、ビルドの無いサイクルに依存する既存のサイクルを待たせ続けない）。
 *
 * 読めないときは満たしていないとする（安全側。手元に無い成果の上に実装を始めない）。
 */

import type { ResolvedConfig } from "./config.mts";
import { cycleDir, cycleDirName, loadCycles, type CycleRecord } from "./cycles.mts";
import { defaultBranch, readFileAtDefaultBranch, readFileAtRef, type FileAtRef } from "./git.mts";
import { repoRelative } from "./paths.mts";
import { buildDirName, isComplete, tasklistPath } from "./tasklist.mts";
import { buildsAtRef } from "./views.mts";
import { isSpikeCycle } from "./spike.mts";

export interface CycleDependencyState {
  /** 依存先のサイクルの ID */
  id: string;
  /** 依存先のディレクトリ名（{ID}-{slug}）。cycles.md に無ければ undefined */
  name: string | undefined;
  satisfied: boolean;
  /** 依存先がスパイクのサイクルか（#151）。スパイクに依存するサイクルは設計もその完了を待つ */
  spike: boolean;
  /** 満たしていない理由（1行） */
  reason: string | undefined;
}

export type DependencySection = "head" | "base";

/** 依存先のサイクルごとの状態（cycles.md の並びではなく、依存列の並び） */
export async function cycleDependencyStates(
  config: ResolvedConfig,
  record: Pick<CycleRecord, "dependsOn">,
  section: DependencySection = "head",
): Promise<CycleDependencyState[]> {
  if (record.dependsOn.length === 0) return [];
  const records = loadCycles(config.hikyakuRoot);
  const base = section === "base" ? (config.baseBranch ?? defaultBranch(config.repoRoot)) : undefined;
  const read = async (relativePath: string): Promise<FileAtRef> => {
    if (section === "head") return readFileAtRef(config.repoRoot, "HEAD", relativePath);
    if (base === undefined) {
      return { state: "unreadable", content: undefined, ref: undefined, sha: undefined, committedAt: undefined, unavailable: "デフォルトブランチを特定できません" };
    }
    return readFileAtDefaultBranch(config.repoRoot, base, relativePath);
  };
  const where = section === "head" ? "このツリー" : `デフォルトブランチ（${base ?? "不明"}）`;

  const states: CycleDependencyState[] = [];
  for (const id of record.dependsOn) {
    const target = records.find((candidate) => candidate.id === id);
    if (target === undefined) {
      states.push({ id, name: undefined, satisfied: false, spike: false, reason: `依存先のサイクル ${id} が cycles.md にありません` });
      continue;
    }
    const name = cycleDirName(target);
    const spike = isSpikeCycle(cycleDir(config.hikyakuRoot, target));
    const unsatisfied = (reason: string): CycleDependencyState => ({ id, name, satisfied: false, spike, reason });
    // closed（永続ドキュメントへの昇格まで終えた）なら満たした。3.2 までの意味と同じ
    if (target.status === "closed") {
      states.push({ id, name, satisfied: true, spike, reason: undefined });
      continue;
    }
    if (target.status === "abandoned") {
      states.push(unsatisfied(`依存先の ${name} は中止（abandoned）されました。依存を外すか（hikyaku cycle depends --remove）、設計を見直すかをユーザーが決めます`));
      continue;
    }
    const relativePath = repoRelative(config.repoRoot, tasklistPath(cycleDir(config.hikyakuRoot, target)));
    const file = await read(relativePath);
    if (file.state === "unreadable") {
      states.push(unsatisfied(`${name} の tasklist.md を${where}から読めません（${file.unavailable ?? "不明"}）`));
      continue;
    }
    if (file.state === "absent") {
      states.push(unsatisfied(`${name} の tasklist.md が${where}にありません（まだ設計されていないか、取り込まれていません）`));
      continue;
    }
    let builds;
    try {
      builds = await buildsAtRef(config.repoRoot, { ...file, state: "found" }, relativePath);
    } catch (error) {
      states.push(unsatisfied(`${name} の完了の記録を読めません（${error instanceof Error ? error.message : String(error)}）`));
      continue;
    }
    if (builds.length === 0) {
      states.push(unsatisfied(`${name} にはまだビルドがありません`));
      continue;
    }
    const missing = builds.filter((build) => !isComplete(build));
    if (missing.length > 0) {
      states.push(unsatisfied(`${name} の ${missing.map((build) => buildDirName(build.id)).join(", ")} の完了の記録が${where}にありません`));
      continue;
    }
    states.push({ id, name, satisfied: true, spike, reason: undefined });
  }
  return states;
}

/** 満たしていない依存だけ */
export async function pendingCycleDependencies(
  config: ResolvedConfig,
  record: Pick<CycleRecord, "dependsOn">,
  section: DependencySection = "head",
): Promise<CycleDependencyState[]> {
  return (await cycleDependencyStates(config, record, section)).filter((state) => !state.satisfied);
}

/** JSON に載せる形 */
export function dependencyJson(state: CycleDependencyState): Record<string, unknown> {
  return { cycle: state.id, name: state.name ?? null, spike: state.spike, reason: state.reason ?? null };
}
