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
  mergeBaseOf,
  nearestAncestorBranch,
  readFileAtRef,
  type KnownBranch,
} from "./git.mts";
import { normalizeBuildId } from "./tasklist.mts";
import { buildsAtRef, resolveViews, type TasklistViews } from "./views.mts";
import { openCycle, type CycleContext } from "./workspace.mts";

export function requirePhase(raw: string | undefined): Phase {
  if (raw === undefined) {
    throw new HikyakuError(
      "フェーズを指定してください",
      "使用できる値: init | token-guide | create | plan | architect | build-NN | close | through | conductor | patch-YYYYMM-slug",
    );
  }
  if (!isPhase(raw)) {
    throw new HikyakuError(
      `フェーズの値が不正です: ${raw}`,
      "使用できる値: init | token-guide | create | plan | architect | build-NN（NN は2桁以上の数字）| close | through | conductor | patch-YYYYMM-slug（slug は英小文字・数字・ハイフン）",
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
 * conductor ブランチ（/hikyaku:conductor の統合ブランチ）は、他の候補より先に別に判定する。
 * conductor ブランチは統合の終点で、サイクルの最後までデフォルトブランチにマージされない。
 * ところが最新の base から切った直後は先端が base 上のコミットになり（その後 base が
 * 進めば祖先になり）、祖先関係だけで判定すると取り込み済みに見える。そこで conductor
 * ブランチは、base の祖先であることに加えて、base で完了したビルドが1つ以上あるとき
 * （conductor の PR がマージされ、ビルドの完了の記録がデフォルトブランチに届いたあと）だけ
 * 取り込み済みとみなす。未マージの plan のブランチから切ったときのように、取り込む前の
 * フェーズのブランチと先端が同じなら、conductor ブランチを選ぶ。
 * conductor ブランチ自身の PR は常にデフォルトブランチへ向ける（統合の終点なので）。通し実行（through）も同じで、
 * PR が1本なので何にも積まない。通し実行から切り替えたサイクルでも、PR を作らない through のブランチは
 * スタック元にしない。
 */
export async function stackParent(
  config: ResolvedConfig,
  context: CycleContext | undefined,
  phase: Phase,
  base: string | undefined,
  options: { fetch: boolean; inputs?: StackInputs },
): Promise<KnownBranch | undefined> {
  if (context === undefined || phase === "conductor" || phase === "through") return undefined;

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

  const conductor = conductorOf(config, context, candidates);
  const nearest = await nearestAncestorBranch(
    config.repoRoot,
    candidates.filter((branch) => branch !== conductor),
    baseRefs,
  );
  if (conductor === undefined || !(await isUnmergedConductor(config.repoRoot, conductor, baseRefs, views.mergedIds))) {
    return nearest;
  }
  // conductor ブランチにまだ取り込んでいないブランチの上に積んでいれば、そちらを選ぶ（conductor の上に積んだビルド、
  // 並列のビルドの上に積んだビルド）。conductor に取り込み済みのブランチ（消し損ねた architect、先端が同じ plan）は選ばない
  if (nearest !== undefined && !(await isAncestor(config.repoRoot, nearest.ref, conductor.ref))) {
    return nearest;
  }
  return conductor;
}

/** スタック元と統合ブランチの判定の材料。branch verify はこれを1回だけ作り、両方に渡す */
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

/** そのサイクルの conductor ブランチ */
function conductorOf(config: ResolvedConfig, context: CycleContext, branches: KnownBranch[]): KnownBranch | undefined {
  return branches.find((branch) => {
    const parsed = parseBranch(config.branch, branch.name);
    return parsed?.cycle === context.name && parsed.phase === "conductor";
  });
}

async function isAncestorOfBase(repoRoot: string, branch: KnownBranch, baseRefs: string[]): Promise<boolean> {
  for (const baseRef of baseRefs) {
    if (await isAncestor(repoRoot, branch.ref, baseRef)) return true;
  }
  return false;
}

export interface IntegrationBranch {
  /** ブランチ名（PR の base・表示に使う） */
  name: string | undefined;
  /** ブランチを切るときに渡す ref。追跡参照しか無ければ origin/<name> */
  ref: string | undefined;
}

/**
 * サイクルの統合ブランチ。まだ base に取り込まれていない conductor ブランチがあればそれ、
 * 無ければ base（サイクルの base_branch か、デフォルトブランチ）。
 *
 * patch がどこからブランチを切るかに使う。統合ブランチから切れば、PR の base は
 * stackParent が同じ conductor ブランチを導く（pr base と食い違わない）。
 *
 * 取り込み済みかは stackParent と別の規則で決める。stackParent は「切ったばかりの conductor」を
 * 取り込み済みと読まないことが要るので、祖先関係と base の完了の記録の両方を条件にしている。
 * それだけだと squash merge で取り込んだ conductor（先端が base の祖先にならない）を、
 * 未マージと読む。patch が知りたいのは「統合ブランチにまだ base に無い成果があるか」なので、
 * conductor の先端の tasklist で完了しているのに base で完了していないビルドがあるかで決める。
 * conductor を building の途中から始めたサイクル（先に main へ入ったビルドがある）でも、
 * conductor で完了したビルドが base に無いうちは未マージと読める。conductor でまだビルドを
 * 1つも終えていなければ、取り込む成果が無いので base を返す。base の完了の記録を読めないときは、
 * 取り込み済みと言えないので conductor ブランチを返す。
 */
export async function integrationBranch(
  config: ResolvedConfig,
  context: CycleContext,
  base: string | undefined,
  options: { fetch: boolean; inputs?: StackInputs },
): Promise<IntegrationBranch> {
  const inputs = options.inputs ?? (await stackInputs(config, context, base, options));
  const fallback = async (): Promise<IntegrationBranch> => ({
    name: base,
    ref: base === undefined ? undefined : await resolvableRef(config.repoRoot, base),
  });
  const conductor = conductorOf(config, context, inputs.branches);
  if (conductor === undefined) return fallback();

  const merged = inputs.views.mergedIds;
  if (merged !== undefined) {
    const atTip = await readFileAtRef(config.repoRoot, conductor.ref, inputs.views.relativePath);
    // 先端の記録を読めなければ、取り込んでいない成果があるとみなす（conductor ブランチを返す向き）
    const done =
      atTip.state !== "found"
        ? []
        : await buildsAtRef(config.repoRoot, { ...atTip, state: "found" }, inputs.views.relativePath)
            .then((builds) => builds.filter((build) => build.pr.trim() !== ""))
            .catch(() => undefined);
    if (done === undefined) return { name: conductor.name, ref: conductor.ref };
    if (!done.some((build) => !merged.has(build.id))) return fallback();
  }
  return { name: conductor.name, ref: conductor.ref };
}

/**
 * HEAD が conductor ブランチから切られていて、conductor ブランチがまだ base に取り込まれていないか。
 * base の祖先でも、base で完了したビルドが無ければ（切った直後や、base だけが進んだとき）
 * 取り込み済みにしない
 *
 * 「切られている」は、conductor の先端が HEAD の祖先か、両者の分岐点が base に無い（conductor にだけある
 * コミットの上に HEAD が載っている）かで読む。並列のビルドでは、相手のビルドを先に取り込むと conductor の先端が
 * 進んで HEAD の祖先でなくなる。先端だけで判定すると、取り込み済みの architect のブランチや base を
 * スタック元に選んでしまう
 */
async function isUnmergedConductor(
  repoRoot: string,
  conductor: KnownBranch,
  baseRefs: string[],
  mergedIds: Set<string> | undefined,
): Promise<boolean> {
  if (!(await isCutFromConductor(repoRoot, conductor, baseRefs))) return false;
  if (mergedIds === undefined || mergedIds.size === 0) return true;
  return !(await isAncestorOfBase(repoRoot, conductor, baseRefs));
}

async function isCutFromConductor(repoRoot: string, conductor: KnownBranch, baseRefs: string[]): Promise<boolean> {
  if (await isAncestor(repoRoot, conductor.ref, "HEAD")) return true;
  // HEAD が conductor の祖先なら、HEAD は conductor の上に積んだのではなく、conductor が HEAD の上に積んでいる
  // （conductor を切った元の、未マージの plan のブランチなど）。分岐点が HEAD そのものになるので、下の判定より先に外す
  if (await isAncestor(repoRoot, "HEAD", conductor.ref)) return false;
  const fork = await mergeBaseOf(repoRoot, conductor.ref);
  if (fork === undefined) return false;
  for (const baseRef of baseRefs) {
    if (await isAncestor(repoRoot, fork, baseRef)) return false;
  }
  // base を解決できないときは、分岐点が base に無いと言い切れないので切られていないとみなす（従来どおり）
  return baseRefs.length > 0;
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
  /** ブランチを切る元。patch では統合ブランチ、それ以外は base */
  start: IntegrationBranch;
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
  // 判定の材料（tasklist の断面とブランチの一覧）は1回だけ集め、統合ブランチとスタック元で共有する
  const inputs = context === undefined ? undefined : await stackInputs(config, context, base, { fetch: false });
  // patch はサイクルの統合ブランチから切る（未マージの conductor ブランチがあればそれ）
  const start =
    isPatchPhase(phase) && context !== undefined && inputs !== undefined
      ? await integrationBranch(config, context, base, { fetch: false, inputs })
      : { name: base, ref: base === undefined ? undefined : await resolvableRef(config.repoRoot, base) };
  const startPoint = start.name;
  const onBaseBranch = startPoint === undefined || actual === undefined ? null : actual === startPoint;

  const stacked = await stackParent(config, context, phase, base, { fetch: false, ...(inputs === undefined ? {} : { inputs }) });
  const prBase = stacked?.name ?? base;
  return { ok, expected, actual, parsed, base, start, startPoint, onBaseBranch, stacked, prBase };
}
