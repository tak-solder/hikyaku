/** conductor slots / worktree — ビルドの子を起動する判定と、作業単位ごとの worktree の用意 */

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { flagBoolean, flagList, type ParsedArgs } from "../lib/args.mts";
import { branchName, buildPhase } from "../lib/branch.mts";
import type { ResolvedConfig } from "../lib/config.mts";
import { deferredConsent } from "../lib/deferred-consent.mts";
import { HikyakuError } from "../lib/errors.mts";
import { currentBranch, defaultBranch, gitPath, listRemoteBranches, mainWorktreeRoot } from "../lib/git.mts";
import { emit, table } from "../lib/output.mts";
import { describeParallelSource, parseWorktreeList, parseWorktreeUnit, planSlots, WORKTREE_EXCLUDE_LINE, worktreePathFor, type WorktreeEntry, type WorktreeUnit } from "../lib/parallel.mts";
import { requireDigest } from "./conductor.mts";
import { RETURN_FILE } from "../lib/phase.mts";
import { register } from "../lib/registry.mts";
import { buildDirName, isComplete, loadTasklist, normalizeBuildId, orderForStart, readyBuilds } from "../lib/tasklist.mts";
import { resolveViews } from "../lib/views.mts";
import { pendingCycleDependencies } from "../lib/cycle-deps.mts";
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
  summary: "今起動するビルドと、走っているビルドを返す（conductor ブランチの上で実行する）",
  usage: "hikyaku conductor slots [<cycle>] [--answered <build,...>] [--no-fetch] [--root <path>] [--json]",
  details: [
    "監督がビルドを起動するときに使います。並列数は [conductor] max_parallel（環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL が優先）です。",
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
    "サイクルに依存（cycles.md の依存列）があり、依存先の全ビルドの完了の記録が conductor ブランチ（HEAD）に",
    "無ければ、どのビルドも起動せず held に理由を添えます。JSON の cycleDependencies に依存先ごとの理由と、",
    "依存先がデフォルトブランチ（origin/{base}）では満たされているか（onBase）を返します。onBase がすべて true なら、",
    "監督はデフォルトブランチを conductor ブランチへ取り込めます（#161）。",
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
    // サイクルの依存（#161）。conductor ブランチ（HEAD）に依存先の成果が無ければ起動しない。
    // デフォルトブランチで満たされていれば、監督が取り込める（onBase）
    const cycleWaits = await pendingCycleDependencies(config, context.record);
    const onBase = cycleWaits.length === 0 ? [] : await pendingCycleDependencies(config, context.record, "base");
    const cycleDependencies = cycleWaits.map((wait) => ({
      cycle: wait.id,
      name: wait.name ?? null,
      reason: wait.reason ?? null,
      onBase: !onBase.some((pending) => pending.id === wait.id),
    }));

    const plan = planSlots({
      maxParallel: config.conductor.maxParallel,
      ready,
      inFlight: inFlight.map((entry) => entry.id),
      unfinished,
      hasRemoteBranch: ready.filter((id) => remote.names.includes(branchOf(id))),
      waiting: waiting.builds.map((build) => build.id),
      answered,
      returned: returned === undefined ? undefined : buildDirName(returned.id),
      cycleWait: cycleWaits.length === 0 ? undefined : cycleWaits.map((wait) => wait.name ?? wait.id).join(", "),
      deferredConsent: deferred,
    });
    const launch = plan.launch.map((id) => ({ id, branch: branchOf(id), path: worktreePathFor(mainRoot, context.name, buildDirName(id) as WorktreeUnit) }));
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
        cycleDependencies,
        // 依存先を取り込むときのデフォルトブランチ（cycleDependencies があるときだけ）
        baseBranch: cycleDependencies.length === 0 ? null : (config.baseBranch ?? defaultBranch(config.repoRoot) ?? null),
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
        if (cycleDependencies.length > 0) {
          lines.push("", "依存しているサイクル:");
          for (const dependency of cycleDependencies) {
            const base = dependency.onBase ? "デフォルトブランチでは満たされています（取り込めます）" : "デフォルトブランチでもまだ満たされていません";
            lines.push(`  ${dependency.reason ?? dependency.cycle}。${base}`);
          }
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

/** 作業単位の指定を読む。ビルドなら tasklist にあることを確かめる（タイプミスで別の worktree を作らない） */
function requireUnit(context: CycleContext, raw: string | undefined): WorktreeUnit {
  if (raw === undefined) throw new HikyakuError("作業単位を指定してください（architect / build-NN / close）");
  const unit = parseWorktreeUnit(raw);
  if (unit.startsWith("build-") && !loadTasklist(context.directory).some((build) => buildDirName(build.id) === unit)) {
    throw new HikyakuError(`tasklist に ${unit} がありません`);
  }
  return unit;
}

/** worktree_setup の出力のうち、示す末尾の行数 */
const SETUP_TAIL_LINES = 40;
/** worktree_setup の上限（ミリ秒）。依存関係のインストールを想定する */
const SETUP_TIMEOUT_MS = 30 * 60 * 1000;

interface SetupResult {
  command: string;
  ok: boolean;
  exitCode: number | null;
  /** 出力（標準出力と標準エラー）の末尾 */
  tail: string;
}

/** [conductor] worktree_setup を worktree の中で実行する。未設定なら undefined */
function runSetup(config: ResolvedConfig, path: string): SetupResult | undefined {
  const command = config.conductor.worktreeSetup;
  if (command === undefined) return undefined;
  const result = spawnSync(command, { cwd: path, shell: true, encoding: "utf8", timeout: SETUP_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd();
  const tail = output.split("\n").slice(-SETUP_TAIL_LINES).join("\n");
  return { command, ok: result.status === 0 && result.error === undefined, exitCode: result.status, tail: result.error === undefined ? tail : `${tail}\n${result.error.message}`.trim() };
}

function setupFailure(setup: SetupResult, path: string, unit: WorktreeUnit, cycle: string): HikyakuError {
  return new HikyakuError(
    `worktree の準備（[conductor] worktree_setup: ${setup.command}）が失敗しました（終了コード ${setup.exitCode ?? "なし"}）\n${setup.tail}`,
    `worktree は残しています（${path}）。原因を直したら hikyaku conductor worktree setup ${unit} ${cycle} で準備をやり直してください。子は起動しないでください。`,
  );
}

register({
  name: "conductor worktree",
  summary: "conductor の子を動かす作業単位の worktree を用意する（add）・準備し直す（setup）・外す（remove）",
  usage: "hikyaku conductor worktree <add|setup|remove> <architect|build-NN|close> [<cycle>] [--expect-digest <digest>] [--dry-run] [--root <path>] [--json]",
  details: [
    "conductor の子は、並列数に関わらず常に作業単位の worktree で動きます。監督の作業ツリーは conductor ブランチに",
    "置いたまま動かしません。",
    "",
    "add は作業単位のブランチを、メインの作業ツリーの .claude/worktrees/hikyaku-<cycle>-<unit> に checkout します。",
    "ブランチは、ローカルにあればそれを、origin にだけあれば追跡するブランチを作って、どちらにも無ければ",
    "architect / build-NN は conductor ブランチ（ローカル）から、close はベースブランチ（base_branch か",
    "デフォルトブランチ）を fetch した origin/<base> から作ります。答えを待って worktree を外した作業単位の",
    "再開でも同じコマンドを使います。worktree が既に同じ場所にあれば何もしません（created: false。前の子が",
    "途中で止まっている）。worktree の場所が git の除外に無ければ、.git/info/exclude に /.claude/worktrees/ を",
    "足します（コミットされるファイルは変えません）。",
    "",
    "[conductor] worktree_setup があれば、作った直後にそのコマンドを worktree の中で実行します（依存関係の",
    "インストールなど。新しい worktree には gitignore されたファイルが無いため）。失敗したら worktree を残して",
    "終了コード 1 で止まります。setup は、同じコマンドを既にある worktree でやり直します。add と setup は",
    "設定にあるコマンドを実行するので、--expect-digest（conductor asks の digest）が要ります。",
    "",
    "監督は、返った path を conductor launch / parse・cycle status・branch verify などの --cwd に渡し、",
    "子の成果物もその path の下で読みます。",
    "",
    "remove は worktree を git worktree remove で外します。ブランチは消しません。未コミットの変更や",
    "未追跡のファイルが残っていれば、git が拒むのでエラーで止まります（--force は使いません）。",
    "監督は、作業単位を conductor ブランチに取り込んだあと（ローカルのブランチを消す前）、close の子が done で",
    "終えたあと、子が答えを待つ blocked で終えたあとに外します。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const [action, ...rest] = operands;
    if (action === "add") return worktreeAdd(args, rest);
    if (action === "setup") return worktreeSetup(args, rest);
    if (action === "remove") return worktreeRemove(args, rest);
    throw new HikyakuError(`conductor worktree の操作を指定してください: ${action ?? "（なし）"}`, "使用できる操作: add | setup | remove");
  },
});

/** close の新しいブランチを切る元。ベースブランチを fetch して origin/<base> を返す（fetch できなければ手元の追跡参照） */
async function closeStart(config: ResolvedConfig, mainRoot: string): Promise<string> {
  const base = config.baseBranch ?? defaultBranch(config.repoRoot);
  if (base === undefined) {
    throw new HikyakuError(
      "ベースブランチを決められません",
      "base_branch を設定するか、git remote set-head origin --auto でデフォルトブランチを決めてください。",
    );
  }
  gitOk(mainRoot, ["fetch", "--quiet", "origin", base]);
  if (gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`])) return `origin/${base}`;
  if (gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${base}`])) return base;
  throw new HikyakuError(`ベースブランチ ${base} が見つかりません（origin/${base} もローカルにもありません）`);
}

async function worktreeAdd(args: ParsedArgs, operands: string[]): Promise<void> {
  const { config, context } = openCycle(args, operands[1]);
  const unit = requireUnit(context, operands[0]);
  const dryRun = flagBoolean(args, "dry-run");
  if (!dryRun) requireDigest(args, config);
  const mainRoot = await mainRootOf(config);
  const branch = branchName(config.branch, unit, context.name);
  const conductorBranch = branchName(config.branch, "conductor", context.name);
  const path = worktreePathFor(mainRoot, context.name, unit);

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

  const from: "existing" | "local" | "origin" | "base" =
    atPath !== undefined
      ? "existing"
      : gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
        ? "local"
        : gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])
          ? "origin"
          : "base";
  let start: string | undefined;
  if (from === "base") {
    if (unit === "close") {
      start = await closeStart(config, mainRoot);
    } else if (gitOk(mainRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${conductorBranch}`])) {
      start = conductorBranch;
    } else {
      throw new HikyakuError(
        `conductor ブランチ（${conductorBranch}）がローカルにありません`,
        `hikyaku branch verify conductor ${context.name} で名前を確かめ、conductor ブランチを用意してから実行してください。`,
      );
    }
  }
  const ignored = gitOk(mainRoot, ["check-ignore", "--quiet", "--no-index", relative(mainRoot, path)]);
  const argv =
    from === "local"
      ? ["worktree", "add", path, branch]
      : from === "origin"
        ? ["worktree", "add", "--track", "-b", branch, path, `origin/${branch}`]
        : ["worktree", "add", "--no-track", "-b", branch, path, start as string];

  let excludeAdded = false;
  let reused = false;
  let setup: SetupResult | undefined;
  if (!dryRun && from !== "existing") {
    if (!ignored) {
      const exclude = await gitPath(mainRoot, "info/exclude");
      if (exclude === undefined) throw new HikyakuError("git の除外ファイル（info/exclude）の場所を求められません");
      const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      if (!current.split("\n").includes(WORKTREE_EXCLUDE_LINE)) {
        mkdirSync(dirname(exclude), { recursive: true });
        appendFileSync(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${WORKTREE_EXCLUDE_LINE}\n`);
        excludeAdded = true;
      }
    }
    git(mainRoot, argv);
    // 取り込み済みのブランチを消せずに残っていれば（リモートの削除が拒まれる環境など）、古い先端からではなく
    // conductor ブランチの先端から始める。取り込んでいないコミットがあれば触らない（前の子の途中の成果）
    if (unit !== "close" && (from === "local" || from === "origin") && gitOk(path, ["merge-base", "--is-ancestor", "HEAD", conductorBranch])) {
      git(path, ["merge", "--quiet", "--ff-only", conductorBranch]);
      reused = true;
    }
    setup = runSetup(config, path);
    if (setup !== undefined && !setup.ok) throw setupFailure(setup, path, unit, context.name);
  }

  emit(
    {
      unit,
      cycle: context.name,
      branch,
      path,
      from,
      base: from === "base" ? start : from === "origin" ? `origin/${branch}` : branch,
      created: from !== "existing" && !dryRun,
      excludeAdded,
      reused,
      setup: setup ?? null,
      setupCommand: config.conductor.worktreeSetup ?? null,
      dryRun,
      command: from === "existing" ? null : `git ${argv.join(" ")}`,
    },
    () => {
      if (from === "existing") return `${unit} の worktree は既にあります（前の子が途中で止まっています）: ${path}`;
      const origin = from === "base" ? `${start} から ${branch} を作って` : `${branch}（${from === "origin" ? "origin のブランチを追跡" : "ローカル"}）を`;
      return [
        `${dryRun ? "（dry-run）" : ""}${origin} checkout ${dryRun ? "します" : "しました"}: ${path}`,
        ...(reused ? [`${branch} は取り込み済みだったので、${conductorBranch} の先端に進めました（前の作業の続きではありません）`] : []),
        ...(!ignored ? [`${dryRun ? "除外に足します" : excludeAdded ? "除外に足しました" : "除外に既にあります"}: ${WORKTREE_EXCLUDE_LINE}（.git/info/exclude）`] : []),
        ...(config.conductor.worktreeSetup === undefined ? [] : [`${dryRun ? "準備に実行します" : "準備を実行しました"}: ${config.conductor.worktreeSetup}`]),
      ].join("\n");
    },
  );
}

async function worktreeSetup(args: ParsedArgs, operands: string[]): Promise<void> {
  const { config, context } = openCycle(args, operands[1]);
  const unit = requireUnit(context, operands[0]);
  const dryRun = flagBoolean(args, "dry-run");
  if (!dryRun) requireDigest(args, config);
  const mainRoot = await mainRootOf(config);
  const path = worktreePathFor(mainRoot, context.name, unit);
  if (!worktrees(mainRoot).some((entry) => entry.path === path)) {
    throw new HikyakuError(`${unit} の worktree がありません: ${path}`, `hikyaku conductor worktree add ${unit} ${context.name} で用意してください。`);
  }
  const setup = dryRun ? undefined : runSetup(config, path);
  if (setup !== undefined && !setup.ok) throw setupFailure(setup, path, unit, context.name);
  emit({ unit, cycle: context.name, path, setup: setup ?? null, setupCommand: config.conductor.worktreeSetup ?? null, dryRun }, () =>
    config.conductor.worktreeSetup === undefined
      ? "[conductor] worktree_setup がありません（何もしません）"
      : `${dryRun ? "（dry-run）準備に実行します" : "準備を実行しました"}: ${config.conductor.worktreeSetup}（${path}）`,
  );
}

async function worktreeRemove(args: ParsedArgs, operands: string[]): Promise<void> {
  const { config, context } = openCycle(args, operands[1]);
  const unit = requireUnit(context, operands[0]);
  const mainRoot = await mainRootOf(config);
  const path = worktreePathFor(mainRoot, context.name, unit);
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
  emit({ unit, cycle: context.name, path, present, removed: present && !dryRun, dryRun }, () =>
    !present ? `${unit} の worktree はありません: ${path}` : `${dryRun ? "（dry-run）外します" : "外しました"}: ${path}`,
  );
}
