/** spike record — スパイクのビルドの実験のコードを残し、ビルドのブランチを結果の記録だけにする（#151） */

import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { flagBoolean } from "../lib/args.mts";
import { branchName } from "../lib/branch.mts";
import { HikyakuError } from "../lib/errors.mts";
import { currentBranch, gitPath, gitSync, mergeBaseOf } from "../lib/git.mts";
import { emit } from "../lib/output.mts";
import { repoRelative } from "../lib/paths.mts";
import { register } from "../lib/registry.mts";
import { requirePhase, resolvePrBase, scopeFor } from "../lib/stack.mts";
import { isSpikeCycle, SPIKE_FILE } from "../lib/spike.mts";

/** git を実行する。失敗は HikyakuError（標準エラーの先頭行を添える） */
function git(cwd: string, argv: string[], options: { env?: NodeJS.ProcessEnv; input?: string } = {}): string {
  const run = spawnSync("git", argv, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: options.env === undefined ? process.env : { ...process.env, ...options.env },
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (run.status !== 0) {
    const line = (run.stderr ?? "").split("\n").map((part) => part.trim()).find((part) => part !== "");
    throw new HikyakuError(`git ${argv.join(" ")} に失敗しました: ${line ?? `終了コード ${String(run.status)}`}`);
  }
  return run.stdout;
}

register({
  name: "spike record",
  summary: "スパイクのビルドの実験のコードを別のブランチに残し、ビルドのブランチを結果の記録だけにする",
  usage: "hikyaku spike record <build-NN> [<cycle>] [--no-fetch] [--dry-run] [--json]",
  writes: true,
  details: [
    "スパイク（サイクルのディレクトリに spike.md がある）のサイクルのビルドで、完了の記録（pr の done）をコミットしたあと、push の前に使います。",
    "",
    "  1. いまのビルドのブランチ（実験のコードを含む）を、origin の <ビルドのブランチ>-experiment に push して残す",
    "  2. ビルドのブランチを、PR のマージ先（pr base）の上に、サイクルのディレクトリの変更だけを載せた1つのコミットに作り直す",
    "     （結果の要約・handoff・完了の記録だけが入る。実験のコードと、その履歴は入らない）",
    "",
    "このあとビルドのブランチを push し（一度 push していれば --force-with-lease）、いつもどおり PR を作ります。",
    "その PR をマージすると、完了の記録がデフォルトブランチに入り、スパイクに依存するサイクルが進めます。",
    "実データ由来の生の結果はコミットしないでください（このコマンドは実験のブランチにもそのまま残します）。",
    "",
    "作業ツリーに未コミットの変更があると止まります。サイクルのディレクトリの外に変更が無ければ、何もしません（記録だけの状態）。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    if (!phase.startsWith("build-")) throw new HikyakuError(`spike record はビルド（build-NN）でだけ実行します: ${phase}`);
    const scope = scopeFor(args, phase, operands[1]);
    const { config, context } = scope;
    if (context === undefined) throw new HikyakuError("対象のサイクルを決められません");
    if (!isSpikeCycle(context.directory)) {
      throw new HikyakuError(`${context.name} はスパイクのサイクルではありません（サイクルのディレクトリに ${SPIKE_FILE} がありません）`);
    }
    const cwd = config.repoRoot;
    const head = currentBranch(cwd);
    const expected = branchName(config.branch, phase, context.name);
    if (head !== expected) {
      throw new HikyakuError(`いま居るブランチ（${head ?? "不明"}）が、${phase} のブランチ（${expected}）ではありません`);
    }
    if (git(cwd, ["status", "--porcelain"]).trim() !== "") {
      throw new HikyakuError("作業ツリーに未コミットの変更があります", "完了の記録までをコミットしてから実行してください。");
    }

    const prBase = await resolvePrBase(scope, phase, { fetch: !flagBoolean(args, "no-fetch") });
    if (prBase.ref === undefined) throw new HikyakuError(`PR のマージ先 ${prBase.base} をローカルで解決できません`, `git fetch origin ${prBase.base} を実行してください。`);
    const mergeBase = await mergeBaseOf(cwd, prBase.ref);
    if (mergeBase === undefined) throw new HikyakuError(`${prBase.ref} との merge-base を求められません`);
    const cycleRelative = repoRelative(cwd, context.directory);
    const outside = git(cwd, ["diff", "--name-only", "--no-ext-diff", mergeBase, "HEAD", "--", ".", `:(exclude,literal)${cycleRelative}`])
      .split("\n")
      .filter((line) => line !== "");
    const experiment = `${expected}-experiment`;
    // 一度 push していれば、履歴を作り直したあとの push は --force-with-lease になる（origin に届かなければ false）
    const remoteExists = (gitSync(cwd, ["ls-remote", "--heads", "origin", expected]) ?? "").trim() !== "";
    const dryRun = flagBoolean(args, "dry-run");
    const plan = { phase, cycle: context.name, branch: expected, base: prBase.base, experiment, removed: outside, remoteExists, dryRun };

    if (outside.length === 0) {
      emit({ ...plan, recorded: false, alreadyRecord: true }, () =>
        `${expected} はサイクルのディレクトリの外に変更がありません（記録だけの状態です）。何もしません`);
      return;
    }
    if (dryRun) {
      emit({ ...plan, recorded: false, alreadyRecord: false }, () =>
        [
          `（dry-run）${expected} の実験のコードを origin/${experiment} に残し、${prBase.base} の上にサイクルのディレクトリの変更だけを載せたコミットに作り直します`,
          `外す変更（${outside.length} ファイル）:`,
          ...outside.map((path) => `  ${path}`),
        ].join("\n"));
      return;
    }

    // 記録のあとに実験のコードを足して実行し直すと、HEAD は origin の実験のブランチの続きではない。上書きすると前の実験の
    // コードが消え、push も non-fast-forward で拒まれる。どちらのブランチも書き換える前に止める
    const remoteExperiment = (gitSync(cwd, ["ls-remote", "--heads", "origin", experiment]) ?? "").trim().split(/\s+/)[0] ?? "";
    if (remoteExperiment !== "" && spawnSync("git", ["merge-base", "--is-ancestor", remoteExperiment, "HEAD"], { cwd }).status !== 0) {
      throw new HikyakuError(
        `${expected} は origin/${experiment}（実験のコード）の続きではありません。記録のあとに実験のコードを足したようです`,
        [
          `追加の実験は ${experiment} の上で行い、${expected} には結果の文書（results.md など）と完了の記録だけを載せてください。`,
          `例: git switch ${experiment} で実験を足して push し、${expected} に戻って実験のコードのコミットを外してから、もう一度 spike record を実行する。`,
        ].join("\n"),
      );
    }

    // 1. 実験のコードを残す（ローカルと origin）
    git(cwd, ["branch", "-f", experiment, "HEAD"]);
    git(cwd, ["push", "origin", `HEAD:refs/heads/${experiment}`]);

    // 2. マージ先の上に、サイクルのディレクトリの変更だけを載せたコミットを作る（一時的な index で組み立てる）
    const index = await gitPath(cwd, "hikyaku-spike-index");
    if (index === undefined) throw new HikyakuError("一時的な index の置き場を求められません");
    const env = { GIT_INDEX_FILE: index };
    try {
      git(cwd, ["read-tree", prBase.ref], { env });
      const patch = git(cwd, ["diff", "--binary", "--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", mergeBase, "HEAD", "--", cycleRelative]);
      if (patch.trim() !== "") git(cwd, ["apply", "--cached", "--whitespace=nowarn"], { env, input: patch });
      const tree = git(cwd, ["write-tree"], { env }).trim();
      const parent = git(cwd, ["rev-parse", prBase.ref]).trim();
      const commit = git(cwd, ["commit-tree", tree, "-p", parent, "-m", `${phase}: スパイクの結果の記録（実験のコードは ${experiment} に残す）`]).trim();
      git(cwd, ["reset", "-q", "--hard", commit]);
    } finally {
      rmSync(index, { force: true });
    }

    emit({ ...plan, recorded: true, alreadyRecord: false }, () =>
      [
        `${expected} の実験のコードを origin/${experiment} に残しました`,
        `${expected} を ${prBase.base} の上の記録のコミットに作り直しました（外した変更: ${outside.length} ファイル）`,
        remoteExists
          ? `次: git push --force-with-lease origin ${expected}（一度 push したブランチの履歴を作り直したため）`
          : `次: git push -u origin ${expected}`,
      ].join("\n"));
  },
});
