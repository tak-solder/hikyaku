/** conductor slots / worktree — ビルドの子を並列に走らせるための判定と、ビルドごとの worktree の用意 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { flagBoolean, flagList, type ParsedArgs } from "../lib/args.mts";
import { branchName, buildPhase } from "../lib/branch.mts";
import type { ResolvedConfig } from "../lib/config.mts";
import { deferredConsent } from "../lib/deferred-consent.mts";
import { HikyakuError } from "../lib/errors.mts";
import { currentBranch, gitPath, listRemoteBranches, mainWorktreeRoot } from "../lib/git.mts";
import { emit, table } from "../lib/output.mts";
import { describeParallelSource, parseWorktreeList, planSlots, WORKTREE_EXCLUDE_LINE, worktreePathFor, type WorktreeEntry } from "../lib/parallel.mts";
import { RETURN_FILE } from "../lib/phase.mts";
import { register } from "../lib/registry.mts";
import { buildDirName, isComplete, loadTasklist, normalizeBuildId, orderForStart, readyBuilds } from "../lib/tasklist.mts";
import { resolveViews } from "../lib/views.mts";
import { deriveWaiting } from "../lib/waiting.mts";
import { openCycle, type CycleContext } from "../lib/workspace.mts";

/** git を実行する。失敗は stderr の先頭行を添えた HikyakuError（worktree の操作は失敗を値で返さず止める） */
function git(cwd: string, argv: string[]): string {
  try {
    return execFileSync("git", argv, { cwd, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const line = typeof stderr === "string" ? stderr.split("\n").map((part) => part.trim()).find((part) => part !== "") : undefined;
    throw new HikyakuError(`git ${argv.join(" ")} に失敗しました: ${line ?? (error instanceof Error ? error.message : String(error))}`);
  }
}

function gitOk(cwd: string, argv: string[]): boolean {
  try {
    execFileSync("git", argv, { cwd, timeout: 15_000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function mainRootOf(config: ResolvedConfig): Promise<string> {
  return (await mainWorktreeRoot(config.repoRoot)) ?? config.repoRoot;
}

function worktrees(cwd: string): WorktreeEntry[] {
  return parseWorktreeList(git(cwd, ["worktree", "list", "--porcelain"]));
}

/** このサイクルのビルドのブランチを持つ worktree（メインの作業ツリーを除く）。ビルドの ID → worktree */
function buildWorktrees(config: ResolvedConfig, cycle: CycleContext, ids: string[], mainRoot: string): Map<string, WorktreeEntry> {
  const byBranch = new Map(ids.map((id) => [branchName(config.branch, buildPhase(id), cycle.name), id]));
  const found = new Map<string, WorktreeEntry>();
  for (const entry of worktrees(mainRoot)) {
    if (entry.path === mainRoot || entry.branch === undefined) continue;
    const id = byBranch.get(entry.branch);
    if (id !== undefined) found.set(id, entry);
  }
  return found;
}

register({
  name: "conductor slots",
  summary: "並列実行で、今起動するビルドと走っているビルドを返す（conductor ブランチの上で実行する）",
  usage: "hikyaku conductor slots [<cycle>] [--answered <build,...>] [--no-fetch] [--root <path>] [--json]",
  details: [
    "監督が [conductor] max_parallel（環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL が優先）が 2 以上のときに使います。",
    "走っているビルド（inFlight）は保存せず、このサイクルのビルドのブランチを持つ worktree から導きます。",
    "監督が落ちても、残った worktree から走っていたビルドが分かります。",
    "",
    "launch は今起動するビルドで、枠（max_parallel − 走っている数）の分だけ、next と同じ順に選びます。",
    "起動しないビルドは held に理由を添えて返します。",
    "",
    "  - 答えを待っているビルドと、origin にブランチのあるビルドは選びません（--answered に並べたビルドは、",
    "    監督がユーザーの答えを受け取ったビルドとして、ほかより先に選びます）",
    "  - 走っているビルドの worktree に差し戻しの記録（return.md）があれば、新しく起動しません",
    "  - 事後同意が有効なら、ほかの子と並べると起動しないビルドが残らないもの（最後のビルドになりうるもの）は",
    "    起動しません。最後の2つを並べると、どちらも最後のビルドにならず、同意ゲートが手順から消えるためです",
    "",
    "idle は、走っているビルドも今起動するビルドも無いことです。監督はこのときに、待っている問いをまとめて尋ねます。",
    "stale は、完了したビルドのブランチのまま残っている worktree です（取り込んだあとに消し損ねたもの）。",
    "",
    "現在のブランチが conductor ブランチでなければエラーにします。着手判定は HEAD の完了の記録で行うので、",
    "取り込んだ成果の見える conductor ブランチの上で読む必要があります。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const { config, context } = openCycle(args, operands[0]);
    const conductorBranch = branchName(config.branch, "conductor", context.name);
    const current = currentBranch(config.repoRoot);
    if (current !== conductorBranch) {
      throw new HikyakuError(
        `conductor slots は conductor ブランチ（${conductorBranch}）の上で実行してください（現在: ${current ?? "不明"}）`,
        "監督の作業ツリーは conductor ブランチに置いたまま、ビルドは worktree で走らせます。",
      );
    }
    const mainRoot = await mainRootOf(config);
    const remote = await listRemoteBranches(config.repoRoot);
    const views = await resolveViews(config, context, { remoteTips: remote.tips, fetch: !flagBoolean(args, "no-fetch") });
    const builds = views.builds;
    const ready = orderForStart(readyBuilds(builds), builds).map((build) => build.id);
    const unfinished = builds.filter((build) => !isComplete(build)).map((build) => build.id);
    const branchOf = (id: string): string => branchName(config.branch, buildPhase(id), context.name);

    const trees = buildWorktrees(config, context, builds.map((build) => build.id), mainRoot);
    const cycleRelative = relative(config.repoRoot, context.directory);
    const inFlight = [...trees]
      .filter(([id]) => unfinished.includes(id))
      .map(([id, entry]) => ({ id, branch: branchOf(id), path: entry.path, returned: existsSync(join(entry.path, cycleRelative, RETURN_FILE)) }));
    const stale = [...trees].filter(([id]) => !unfinished.includes(id)).map(([id, entry]) => ({ id, path: entry.path }));
    const returned = inFlight.find((entry) => entry.returned);

    const waiting = await deriveWaiting(config, context, builds);
    const answered = (flagList(args, "answered") ?? []).map(normalizeBuildId);
    const unknown = answered.filter((id) => !builds.some((build) => build.id === id));
    if (unknown.length > 0) throw new HikyakuError(`--answered に tasklist に無いビルドがあります: ${unknown.join(", ")}`);
    const deferred = deferredConsent(config, context.directory).effective;

    const plan = planSlots({
      maxParallel: config.conductor.maxParallel,
      ready,
      inFlight: inFlight.map((entry) => entry.id),
      unfinished,
      hasRemoteBranch: ready.filter((id) => remote.names.includes(branchOf(id))),
      waiting: waiting.builds.map((build) => build.id),
      answered,
      returned: returned === undefined ? undefined : buildDirName(returned.id),
      deferredConsent: deferred,
    });
    const launch = plan.launch.map((id) => ({ id, branch: branchOf(id), path: worktreePathFor(mainRoot, context.name, id) }));
    const idle = inFlight.length === 0 && launch.length === 0;

    emit(
      {
        cycle: context.name,
        conductorBranch,
        maxParallel: config.conductor.maxParallel,
        maxParallelSource: config.conductor.maxParallelSource,
        deferredConsent: deferred,
        inFlight,
        launch,
        held: plan.held,
        waiting: waiting.builds.map((build) => build.id),
        waitingItems: waiting.items.map((item) => item.id),
        stale,
        idle,
        remoteUnavailable: remote.unavailable ?? null,
      },
      () => {
        const lines = [
          `cycle ${context.name}: 並列数 ${config.conductor.maxParallel}（${describeParallelSource(config)}）`,
          "",
          "走っているビルド:",
          ...(inFlight.length === 0
            ? ["  （なし）"]
            : inFlight.map((entry) => `  ${buildDirName(entry.id)}  ${entry.path}${entry.returned ? "  差し戻し中" : ""}`)),
          "",
          "今起動するビルド:",
          ...(launch.length === 0 ? ["  （なし）"] : launch.map((entry) => `  ${buildDirName(entry.id)}  ${entry.path}`)),
        ];
        if (plan.held.length > 0) {
          lines.push("", "起動しないビルド:", table(plan.held.map((entry) => [buildDirName(entry.id), entry.reason])));
        }
        if (waiting.builds.length > 0) {
          lines.push("", `答えを待っているビルド: ${waiting.builds.map((build) => buildDirName(build.id)).join(", ")}`);
        }
        if (stale.length > 0) {
          lines.push("", "完了したビルドの worktree が残っています（hikyaku conductor worktree remove で消す）:", ...stale.map((entry) => `  ${buildDirName(entry.id)}  ${entry.path}`));
        }
        if (idle) {
          lines.push("", waiting.items.length > 0 ? "走っている子がいません。待っている問いをまとめて尋ねます（hikyaku conductor waiting）。" : "走っている子も、起動できるビルドもありません。");
        }
        if (remote.unavailable !== undefined) lines.push("", `! origin に到達できません（${remote.unavailable}）。着手済みのビルドを見分けられません`);
        return lines.join("\n");
      },
    );
  },
});

function requireBuild(context: CycleContext, raw: string | undefined): string {
  if (raw === undefined) throw new HikyakuError("ビルドを指定してください（例: build-02 か 2）");
  const id = normalizeBuildId(raw);
  if (!loadTasklist(context.directory).some((build) => build.id === id)) {
    throw new HikyakuError(`tasklist に ${buildDirName(id)} がありません`);
  }
  return id;
}

register({
  name: "conductor worktree",
  summary: "並列実行で、ビルドの子を動かす worktree を用意する（add）・外す（remove）",
  usage: "hikyaku conductor worktree <add|remove> <build> [<cycle>] [--dry-run] [--root <path>] [--json]",
  details: [
    "add はビルドのブランチを、メインの作業ツリーの .claude/worktrees/hikyaku-<cycle>-build-NN に checkout します。",
    "ブランチは、ローカルにあればそれを、origin にだけあれば追跡するブランチを作って、どちらにも無ければ",
    "conductor ブランチ（ローカル）から作ります。答えを待って worktree を外したビルドの再開でも同じコマンドを使います。",
    "そのビルドの worktree が既に同じ場所にあれば何もしません（created: false）。",
    "worktree の場所が git の除外に無ければ、.git/info/exclude に /.claude/worktrees/ を足します",
    "（コミットされるファイルは変えません）。",
    "",
    "監督は、返った path を conductor launch / parse・cycle status・branch verify などの --cwd に渡し、",
    "子の成果物もその path の下で読みます。",
    "",
    "remove は worktree を git worktree remove で外します。ブランチは消しません。未コミットの変更や",
    "未追跡のファイルが残っていれば、git が拒むのでエラーで止まります（--force は使いません）。",
    "監督は、ビルドを conductor ブランチに取り込んだあと（ローカルのブランチを消す前）と、子が答えを待つ",
    "blocked で終えたあと（枠を空けるため）に外します。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const [action, ...rest] = operands;
    if (action === "add") return worktreeAdd(args, rest);
    if (action === "remove") return worktreeRemove(args, rest);
    throw new HikyakuError(`conductor worktree の操作を指定してください: ${action ?? "（なし）"}`, "使用できる操作: add | remove");
  },
});

async function worktreeAdd(args: ParsedArgs, operands: string[]): Promise<void> {
  const { config, context } = openCycle(args, operands[1]);
  const id = requireBuild(context, operands[0]);
  const mainRoot = await mainRootOf(config);
  const branch = branchName(config.branch, buildPhase(id), context.name);
  const conductorBranch = branchName(config.branch, "conductor", context.name);
  const path = worktreePathFor(mainRoot, context.name, id);
  const dryRun = flagBoolean(args, "dry-run");

  const entries = worktrees(mainRoot);
  const holding = entries.find((entry) => entry.branch === branch);
  const atPath = entries.find((entry) => entry.path === path);
  if (holding !== undefined && holding.path !== path) {
    throw new HikyakuError(
      `${branch} は別の作業ツリーで checkout されています: ${holding.path}`,
      holding.path === mainRoot
        ? "監督の作業ツリーを conductor ブランチに切り替えてから、やり直してください。"
        : "その worktree を消すか、そこで作業しているセッションを確かめてください。",
    );
  }
  if (atPath !== undefined && atPath.branch !== branch) {
    throw new HikyakuError(`${path} には別のブランチの worktree があります（${atPath.branch ?? "detached"}）`);
  }

  const from: "existing" | "local" | "origin" | "conductor" =
    atPath !== undefined
      ? "existing"
      : gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
        ? "local"
        : gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])
          ? "origin"
          : "conductor";
  if (from === "conductor" && !gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${conductorBranch}`])) {
    throw new HikyakuError(
      `conductor ブランチ（${conductorBranch}）がローカルにありません`,
      `hikyaku branch verify conductor ${context.name} で名前を確かめ、conductor ブランチを用意してから実行してください。`,
    );
  }
  const ignored = gitOk(mainRoot, ["check-ignore", "--quiet", "--no-index", relative(mainRoot, path)]);
  const argv =
    from === "local"
      ? ["worktree", "add", path, branch]
      : from === "origin"
        ? ["worktree", "add", "--track", "-b", branch, path, `origin/${branch}`]
        : ["worktree", "add", "-b", branch, path, conductorBranch];

  let excludeAdded = false;
  if (!dryRun && from !== "existing") {
    if (!ignored) {
      const exclude = await gitPath(mainRoot, "info/exclude");
      if (exclude === undefined) throw new HikyakuError("git の除外ファイル（info/exclude）の場所を求められません");
      const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      if (!current.split("\n").includes(WORKTREE_EXCLUDE_LINE)) {
        appendFileSync(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${WORKTREE_EXCLUDE_LINE}\n`);
        excludeAdded = true;
      }
    }
    git(mainRoot, argv);
  }

  emit(
    {
      build: id,
      cycle: context.name,
      branch,
      path,
      from,
      base: from === "conductor" ? conductorBranch : from === "origin" ? `origin/${branch}` : branch,
      created: from !== "existing" && !dryRun,
      excludeAdded,
      dryRun,
      command: from === "existing" ? null : `git ${argv.join(" ")}`,
    },
    () => {
      if (from === "existing") return `${buildDirName(id)} の worktree は既にあります: ${path}`;
      const origin = from === "conductor" ? `${conductorBranch} から ${branch} を作って` : `${branch}（${from === "origin" ? "origin のブランチを追跡" : "ローカル"}）を`;
      return [
        `${dryRun ? "（dry-run）" : ""}${origin} checkout ${dryRun ? "します" : "しました"}: ${path}`,
        ...(!ignored ? [`${dryRun ? "除外に足します" : excludeAdded ? "除外に足しました" : "除外に既にあります"}: ${WORKTREE_EXCLUDE_LINE}（.git/info/exclude）`] : []),
      ].join("\n");
    },
  );
}

async function worktreeRemove(args: ParsedArgs, operands: string[]): Promise<void> {
  const { config, context } = openCycle(args, operands[1]);
  const id = requireBuild(context, operands[0]);
  const mainRoot = await mainRootOf(config);
  const path = worktreePathFor(mainRoot, context.name, id);
  const dryRun = flagBoolean(args, "dry-run");
  const present = worktrees(mainRoot).some((entry) => entry.path === path);
  if (present && !dryRun) {
    try {
      git(mainRoot, ["worktree", "remove", path]);
    } catch (error) {
      throw new HikyakuError(
        error instanceof Error ? error.message : String(error),
        "子の成果物がコミット・push 済みかを確かめてください。消してよいかはユーザーが決めます（監督は --force で消さない）。",
      );
    }
  }
  emit({ build: id, cycle: context.name, path, present, removed: present && !dryRun, dryRun }, () =>
    !present ? `${buildDirName(id)} の worktree はありません: ${path}` : `${dryRun ? "（dry-run）外します" : "外しました"}: ${path}`,
  );
}
