/**
 * origin への問い合わせから分かる、手元と origin の食い違い（別のブランチで進行中のサイクルと、切る元のブランチ）。
 *
 * スクリプトは気づいて知らせるところまで。fetch と取り込みはしない（手元の参照と差分の基準を動かすのは、知らせを受けた側が決める。
 * `.hikyaku/decisions/` の「スクリプトは fetch しない」）。聞くのは `git ls-remote`（ブランチの名前と先頭のコミットの ID）だけで、
 * 届かなければ何も知らせない（ワークフローは止めない）。設計の報告と PR の手順の入口でだけ使う（毎回の判定では聞かない）
 */

import { join, relative } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { cycleNamesInBranches } from "./cycles.mts";
import { gitSync } from "./git.mts";
import { defaultBaseOf } from "./scope.mts";

/** origin のブランチの名前と、先頭のコミットの ID。届かなければ undefined */
export function remoteHeads(repoRoot: string): Map<string, string> | undefined {
  const listed = gitSync(repoRoot, ["ls-remote", "--heads", "origin"]);
  if (listed === undefined) return undefined;
  const heads = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (sha !== undefined && ref?.startsWith("refs/heads/") === true) heads.set(ref.slice("refs/heads/".length), sha);
  }
  return heads;
}

const cycleOf = (branch: string): string | undefined => cycleNamesInBranches([branch])[0];

/** 手元にあるリモート追跡ブランチ（origin/ を除いた名前）と、その先頭 */
function trackedHeads(repoRoot: string): Map<string, string> {
  const listed = gitSync(repoRoot, ["for-each-ref", "--format=%(objectname)\t%(refname)", "refs/remotes/origin"]) ?? "";
  return new Map(listed.split("\n").flatMap((line) => {
    const [sha, ref] = line.split("\t");
    return sha === undefined || ref === undefined || ref === "refs/remotes/origin/HEAD" ? [] : [[ref.slice("refs/remotes/origin/".length), sha] as [string, string]];
  }));
}

/**
 * 手元の一覧（known）に無いサイクルの設計を、手元にあるリモート追跡ブランチから読む。サイクルごとに、ブランチと、設計の文書の本文。
 * 別のブランチで進行中のサイクルは、マージされるまで作業ツリーに無い
 */
export function trackedCycleDesigns(config: ResolvedConfig, known: Set<string>, documents: string[]): { cycle: string; branch: string; texts: string[] }[] {
  const root = relative(config.repoRoot, config.hikyakuRoot).split("\\").join("/");
  const found = new Map<string, { cycle: string; branch: string; texts: string[] }>();
  for (const branch of trackedHeads(config.repoRoot).keys()) {
    const cycle = cycleOf(branch);
    if (cycle === undefined || known.has(cycle) || found.has(cycle)) continue;
    const texts = documents.flatMap((name) => gitSync(config.repoRoot, ["show", `refs/remotes/origin/${branch}:${join(root, "cycles", cycle, "design", name).split("\\").join("/")}`]) ?? []);
    if (texts.length > 0) found.set(cycle, { cycle, branch, texts });
  }
  return [...found.values()];
}

/** origin にあって、手元に無いか、手元の先頭が違う、手元の一覧に無いサイクルのブランチ */
export function staleCycleBranches(repoRoot: string, known: Set<string>, heads: Map<string, string>): string[] {
  const tracked = trackedHeads(repoRoot);
  return [...heads].filter(([branch, sha]) => {
    const cycle = cycleOf(branch);
    return cycle !== undefined && !known.has(cycle) && tracked.get(branch) !== sha;
  }).map(([branch]) => branch).sort();
}

/** 切る元のブランチが、origin でいまの HEAD に無いコミットまで進んでいれば、その名前 */
export function advancedBase(config: ResolvedConfig): string | undefined {
  const base = defaultBaseOf(config);
  const sha = base === undefined ? undefined : remoteHeads(config.repoRoot)?.get(base);
  if (base === undefined || sha === undefined) return undefined;
  // 手元に無いコミットか、HEAD の祖先でないコミットなら、取り込んでいない
  return gitSync(config.repoRoot, ["merge-base", "--is-ancestor", sha, "HEAD"]) === undefined ? base : undefined;
}

/**
 * 切る元のブランチが origin で進んでいるときに、手順の「使うコマンド」に出す1行（サイクルの pr と、patch の docs の入口）。
 * 並行していた変更が先にマージされても、PR を作る前に気づく手順が無かった。取り込むかは受け取った側が決める
 */
export function advancedBaseCommand(config: ResolvedConfig): string[] {
  const base = advancedBase(config);
  if (base === undefined) return [];
  return [`git fetch origin ${base} && git merge origin/${base}   切る元（${base}）が origin で進んでいる。生成物・マイグレーションの番号・同じファイルに関わるなら取り込み、全体のテストを流し直してから進める（関わらなければ、取り込まずに進めてよい）`];
}
