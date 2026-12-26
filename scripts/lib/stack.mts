/**
 * フェーズの解決と、PR のマージ先の導出。
 *
 * PR のマージ先（pr base）と、差分を測る基準は同じ答えでなければならない。基準がずれると、PR に含まれない
 * 差分を測る。導出をここに1つだけ置くのはそのため。サイクルも patch も PR は1本で、ほかのブランチには積まない。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { flagString, type ParsedArgs } from "./args.mts";
import { branchName, isCyclelessPhase, isPatchPhase, isPhase, parseBranch, type ParsedBranch, type Phase } from "./branch.mts";
import { loadConfig, type ResolvedConfig } from "./config.mts";
import { cycleDirName } from "./cycles.mts";
import { patchCycleOf, patchUnitDirectory } from "./patch.mts";
import { HikyakuError } from "./errors.mts";
import { currentBranch, defaultBranch, isAncestor, localSha } from "./git.mts";
import { openCycle, type CycleContext } from "./workspace.mts";

export function requirePhase(raw: string | undefined): Phase {
  if (raw === undefined) {
    throw new HikyakuError(
      "フェーズを指定してください",
      "使用できる値: init | through | patch-YYYYMM-slug",
    );
  }
  if (!isPhase(raw)) {
    throw new HikyakuError(
      `フェーズの値が不正です: ${raw}`,
      "使用できる値: init | through | patch-YYYYMM-slug（slug は英小文字・数字・ハイフン）",
    );
  }
  return raw;
}

export interface Scope {
  /** サイクル固有設定を重ねた設定。init ではリポジトリルートの設定 */
  config: ResolvedConfig;
  cycle: string | undefined;
  /** init 以外では対象サイクル */
  context: CycleContext | undefined;
}

/**
 * 対象サイクルと、そのサイクルの設定を決める。
 * init はサイクルに属さないのでリポジトリルートの設定だけを使う。
 *
 * 明示指定があっても解決を通す。[branch] / [pr] / [session] はサイクル側で
 * 上書きできるため、サイクルディレクトリを特定しないと名前を組み立てられない。
 * 引数を ID や slug で渡されたときにディレクトリ名へ正規化されるのも、
 * 解決を通す副次的な効果（`002` から `002-billing` のブランチ名が出る）。
 */
export function scopeFor(args: ParsedArgs, phase: Phase, operand: string | undefined): Scope {
  if (isPatchPhase(phase)) return patchScope(args, phase, operand);
  if (isCyclelessPhase(phase)) {
    return {
      config: loadConfig({ root: flagString(args, "root") }),
      cycle: undefined,
      context: undefined,
    };
  }
  const opened = openCycle(args, operand);
  return { config: opened.config, cycle: opened.context.name, context: opened.context };
}

/**
 * patch の対象。サイクルは推測しない（現在のブランチや .hikyaku.local から決めると、
 * サイクルに属さない patch が近くのサイクルに紛れ込む）。明示されたサイクルか、
 * そのディレクトリを持つ進行中のサイクルに属し、どちらも無ければサイクルに属さない
 */
function patchScope(args: ParsedArgs, phase: Phase, operand: string | undefined): Scope {
  const base = loadConfig({ root: flagString(args, "root") });
  const recorded = patchCycleOf(base.hikyakuRoot, phase);
  const unit = patchUnitDirectory(phase) as string;
  const atRoot = existsSync(join(base.hikyakuRoot, unit));
  if (operand === undefined) {
    if (recorded === undefined) return { config: base, cycle: undefined, context: undefined };
    return patchScope(args, phase, cycleDirName(recorded));
  }
  const opened = openCycle(args, operand);
  // 記録が正。渡されたサイクルと記録の場所が食い違えば、どちらかの取り違えなので止める
  if (atRoot || (recorded !== undefined && cycleDirName(recorded) !== opened.context.name)) {
    throw new HikyakuError(
      `${phase} の記録は ${atRoot ? "サイクルに属さない patch（HIKYAKU_ROOT の下）" : cycleDirName(recorded as NonNullable<typeof recorded>)} にあります`,
      "サイクルの指定を外すか、記録のある場所に合わせて指定し直してください。",
    );
  }
  if (opened.context.record.status !== "active") {
    throw new HikyakuError(
      `サイクル ${opened.context.name} は ${opened.context.record.status} です`,
      "終えたサイクルの後の小さな変更は、サイクルを指定せずに patch として進めてください。",
    );
  }
  return { config: opened.config, cycle: opened.context.name, context: opened.context };
}

/**
 * ブランチ名を、ローカルで解決できる ref に直す。
 *
 * 追跡参照しか無いブランチ名をそのまま git merge-base に渡すと解決に失敗し、
 * コミット済み差分が空のまま扱われる（= 差分ゼロに見える）。
 * ローカルのブランチが追跡参照より遅れているだけなら追跡参照を使う。古いローカルの main を基準にすると、
 * fetch で取り込んだ他の PR の変更まで差分に混ざる。ローカルにしか無いコミットがあるときはローカルを使う
 */
export async function resolvableRef(
  repoRoot: string,
  branch: string,
): Promise<string | undefined> {
  const tracking = `origin/${branch}`;
  const [local, remote] = await Promise.all([localSha(repoRoot, branch), localSha(repoRoot, tracking)]);
  if (local !== undefined) {
    if (remote !== undefined && remote !== local && (await isAncestor(repoRoot, local, remote))) return tracking;
    return branch;
  }
  return remote === undefined ? undefined : tracking;
}

/** ベースブランチ（base_branch か、デフォルトブランチ）。resolvePrBase の defaultBase */
export function defaultBaseOf(config: ResolvedConfig): string | undefined {
  return config.baseBranch ?? defaultBranch(config.repoRoot);
}

export interface PrBase {
  /** PR の base に渡すブランチ名 */
  base: string;
  /** ローカルで解決できる ref（git merge-base / git diff に渡す） */
  ref: string | undefined;
  /** 設定または自動検出のデフォルトブランチ */
  defaultBase: string | undefined;
}

/**
 * PR のマージ先と、その ref を導出する。
 *
 * **PR を作るときも、差分を測るときも、基準はこの1つ。**
 */
export async function resolvePrBase(scope: Scope): Promise<PrBase> {
  const { config } = scope;
  const defaultBase = defaultBaseOf(config);
  const base = defaultBase;

  if (base === undefined) {
    throw new HikyakuError(
      "PR のマージ先を決められません",
      "base_branch を設定するか、origin/HEAD が解決できる状態にしてください。",
    );
  }

  return { base, ref: await resolvableRef(config.repoRoot, base), defaultBase };
}

export interface BranchCheck {
  ok: boolean;
  expected: string;
  actual: string | undefined;
  parsed: ParsedBranch | undefined;
  /** デフォルトブランチ（base_branch か origin/HEAD）。特定できなければ undefined */
  base: string | undefined;
  /** ブランチを切る元（base と、ローカルで解決できる ref） */
  start: { name: string | undefined; ref: string | undefined };
  startPoint: string | undefined;
  /** 切る元に居るか。切る元が分からなければ null（推測しない） */
  onBaseBranch: boolean | null;
  prBase: string | undefined;
}

/**
 * いま居るブランチを、フェーズの命名規則と突き合わせる（branch verify と start が共有する）。
 * 毎フェーズの冒頭とコミット直前に走るので fetch しない。PR の base として正なのは pr base
 */
export async function verifyBranch(
  config: ResolvedConfig,
  phase: Phase,
  cycle: string | undefined,
): Promise<BranchCheck> {
  const expected = branchName(config.branch, phase, cycle);
  const actual = currentBranch(config.repoRoot);
  const parsed = actual === undefined ? undefined : parseBranch(config.branch, actual);
  const ok = actual === expected;

  const base = config.baseBranch ?? defaultBranch(config.repoRoot);
  const start = { name: base, ref: base === undefined ? undefined : await resolvableRef(config.repoRoot, base) };
  const startPoint = start.name;
  const onBaseBranch = startPoint === undefined || actual === undefined ? null : actual === startPoint;

  return { ok, expected, actual, parsed, base, start, startPoint, onBaseBranch, prBase: base };
}
