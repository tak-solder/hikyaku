/**
 * フェーズの解決と、スタック元の導出。
 *
 * PR のマージ先（pr base）と、差分を測る基準（tokens history build-NN）は同じ答えでなければ
 * ならない。基準がずれると、PR に含まれない差分を測ったり、逆に先行ビルドの
 * 差分まで数えたりする。導出をここに1つだけ置くのはそのため。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { flagString, type ParsedArgs } from "./args.mts";
import { branchName, isCyclelessPhase, isPatchPhase, isPhase, parseBranch, type ParsedBranch, type Phase } from "./branch.mts";
import { loadConfig, type ResolvedConfig } from "./config.mts";
import { cycleDirName } from "./cycles.mts";
import { patchCycleOf, patchUnitDirectory } from "./patch.mts";
import { HikyakuError } from "./errors.mts";
import {
  currentBranch,
  defaultBranch,
  isAncestor,
  listKnownBranches,
  localSha,
  nearestAncestorBranch,
  type KnownBranch,
} from "./git.mts";
import { normalizeBuildId } from "./tasklist.mts";
import { resolveViews, type TasklistViews } from "./views.mts";
import { openCycle, type CycleContext } from "./workspace.mts";

export function requirePhase(raw: string | undefined): Phase {
  if (raw === undefined) {
    throw new HikyakuError(
      "フェーズを指定してください",
      "使用できる値: init | token-guide | create | plan | architect | build-NN | close | through | patch-YYYYMM-slug",
    );
  }
  if (!isPhase(raw)) {
    throw new HikyakuError(
      `フェーズの値が不正です: ${raw}`,
      "使用できる値: init | token-guide | create | plan | architect | build-NN（NN は2桁以上の数字）| close | through | patch-YYYYMM-slug（slug は英小文字・数字・ハイフン）",
    );
  }
  return raw;
}

export interface Scope {
  /** サイクル固有設定を重ねた設定。init ではリポジトリルートの設定 */
  config: ResolvedConfig;
  cycle: string | undefined;
  /** init 以外では対象サイクル。スタック元の導出に使う */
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
 * スタック元のブランチを導出する。
 *
 * デフォルトブランチへマージせず、先行フェーズのブランチから積んだ場合、
 * PR の base はデフォルトブランチではなくそのブランチになる。状態は保存せず、
 * 「同じサイクルの Hikyaku ブランチのうち、HEAD の祖先で、まだ base に
 * 取り込まれていない、最も近いもの」として導出する。
 *
 * 取り込み済みの判定は2つ併用する。
 *
 *   祖先関係      git merge-base --is-ancestor で base に含まれるか
 *   base の完了の記録  そのビルドの完了の記録がデフォルトブランチに在るか
 *
 * 後者が要るのは、**squash merge / rebase merge ではマージ済みでも
 * ブランチの先端が base の祖先にならない**ため。どれだけ fetch しても
 * 祖先関係は false のままなので、Hikyaku 自身の完了の定義で補う。
 *
 * 積んでいなければ undefined を返す（＝PR の base はデフォルトブランチ）。
 *
 * 通し実行（through）は PR が1本なので何にも積まない。通し実行から切り替えたサイクルでも、PR を作らない
 * through のブランチはスタック元にしない。
 */
export async function stackParent(
  config: ResolvedConfig,
  context: CycleContext | undefined,
  phase: Phase,
  base: string | undefined,
  options: { fetch: boolean; inputs?: StackInputs },
): Promise<KnownBranch | undefined> {
  if (context === undefined || phase === "through") return undefined;

  const { views, branches, baseRefs } = options.inputs ?? (await stackInputs(config, context, base, options));

  const candidates = branches.filter((branch) => {
    if (branch.name === base) return false;
    const parsed = parseBranch(config.branch, branch.name);
    if (parsed === undefined || parsed.cycle !== context.name || parsed.phase === phase || parsed.phase === "through") {
      return false;
    }
    // マージ済みのビルドは、祖先関係に関わらずスタック元にならない
    const buildId = /^build-(\d+)$/.exec(parsed.phase)?.[1];
    if (buildId !== undefined && views.mergedIds?.has(normalizeBuildId(buildId)) === true) {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return undefined;

  // 取り込み済みを1つも除外できないなら、スタック元を推測しない。
  // この状態で祖先を拾うと、既にマージ済みのブランチや無関係のブランチへ
  // PR を向けることになる。デフォルトブランチへフォールバックするほうが安全
  if (views.mergedIds === undefined && baseRefs.length === 0) return undefined;

  return nearestAncestorBranch(config.repoRoot, candidates, baseRefs);
}

/** スタック元の判定の材料 */
export interface StackInputs {
  views: TasklistViews;
  branches: KnownBranch[];
  /** base のうち、ローカルで解決できる ref（origin/<base> と <base>） */
  baseRefs: string[];
}

export async function stackInputs(
  config: ResolvedConfig,
  context: CycleContext,
  base: string | undefined,
  options: { fetch: boolean },
): Promise<StackInputs> {
  const views = await resolveViews(config, context, { fetch: options.fetch });
  const branches = await listKnownBranches(config.repoRoot);
  const baseRefs: string[] = [];
  if (base !== undefined) {
    for (const ref of [`origin/${base}`, base]) {
      if ((await localSha(config.repoRoot, ref)) !== undefined) baseRefs.push(ref);
    }
  }
  return { views, branches, baseRefs };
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
  /** 積んでいる場合のスタック元 */
  stacked: KnownBranch | undefined;
  /** 設定または自動検出のデフォルトブランチ */
  defaultBase: string | undefined;
}

/**
 * PR のマージ先と、その ref を導出する。
 *
 * **PR を作るときも、差分を測るときも、基準はこの1つ。**
 */
export async function resolvePrBase(
  scope: Scope,
  phase: Phase,
  options: { fetch: boolean },
): Promise<PrBase> {
  const { config, context } = scope;
  const defaultBase = defaultBaseOf(config);
  const stacked = await stackParent(config, context, phase, defaultBase, options);
  const base = stacked?.name ?? defaultBase;

  if (base === undefined) {
    throw new HikyakuError(
      "PR のマージ先を決められません",
      "base_branch を設定するか、origin/HEAD が解決できる状態にしてください。",
    );
  }

  return { base, ref: await resolvableRef(config.repoRoot, base), stacked, defaultBase };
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
  stacked: KnownBranch | undefined;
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
  context: CycleContext | undefined,
): Promise<BranchCheck> {
  const expected = branchName(config.branch, phase, cycle);
  const actual = currentBranch(config.repoRoot);
  const parsed = actual === undefined ? undefined : parseBranch(config.branch, actual);
  const ok = actual === expected;

  const base = config.baseBranch ?? defaultBranch(config.repoRoot);
  const inputs = context === undefined ? undefined : await stackInputs(config, context, base, { fetch: false });
  const start = { name: base, ref: base === undefined ? undefined : await resolvableRef(config.repoRoot, base) };
  const startPoint = start.name;
  const onBaseBranch = startPoint === undefined || actual === undefined ? null : actual === startPoint;

  const stacked = await stackParent(config, context, phase, base, { fetch: false, ...(inputs === undefined ? {} : { inputs }) });
  const prBase = stacked?.name ?? base;
  return { ok, expected, actual, parsed, base, start, startPoint, onBaseBranch, stacked, prBase };
}
