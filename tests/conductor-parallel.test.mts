/**
 * conductor の並列実行（[conductor] max_parallel・conductor slots / worktree・launch の worktree での起動）
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseWorktreeList, parseWorktreeUnit, planSlots, worktreePathFor, type SlotInput } from "../scripts/lib/parallel.mts";
import { cli, cliWith, recordBuildPr, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const CONDUCTOR = "hikyaku/001-test/conductor";

function slots(overrides: Partial<SlotInput> = {}): SlotInput {
  return {
    maxParallel: 2,
    ready: [],
    inFlight: [],
    unfinished: [],
    hasRemoteBranch: [],
    waiting: [],
    answered: [],
    returned: undefined,
    deferredConsent: false,
    ...overrides,
  };
}

test("planSlots: 空いている枠の分だけ、着手する順に起動する", () => {
  const plan = planSlots(slots({ ready: ["3", "1", "2"], unfinished: ["1", "2", "3"] }));
  assert.deepEqual(plan.launch, ["3", "1"]);
  assert.deepEqual(plan.held.map((entry) => entry.id), ["2"]);
  assert.match(plan.held[0]?.reason ?? "", /上限（2）/);

  const running = planSlots(slots({ ready: ["1", "2", "3"], inFlight: ["1"], unfinished: ["1", "2", "3"] }));
  assert.deepEqual(running.launch, ["2"], "走っているビルドは起動し直さず、枠から引く");

  const sequential = planSlots(slots({ maxParallel: 1, ready: ["1", "2"], unfinished: ["1", "2"] }));
  assert.deepEqual(sequential.launch, ["1"]);

  const wide = planSlots(slots({ maxParallel: 4, ready: ["1", "2", "3"], inFlight: ["4"], unfinished: ["1", "2", "3", "4"] }));
  assert.deepEqual(wide.launch, ["1", "2", "3"], "上限は設定の値だけで決まる");
});

test("planSlots: 答えを待つビルドと origin にブランチのあるビルドは選ばず、--answered のビルドを先に選ぶ", () => {
  const plan = planSlots(slots({ ready: ["1", "2", "3"], unfinished: ["1", "2", "3"], waiting: ["1"], hasRemoteBranch: ["1", "2"] }));
  assert.deepEqual(plan.launch, ["3"]);
  assert.deepEqual(plan.held.map((entry) => entry.id), ["2"], "待っているビルドは held に出さない（waiting で示す）");

  const answered = planSlots(slots({ ready: ["1", "2", "3"], unfinished: ["1", "2", "3"], waiting: ["2"], hasRemoteBranch: ["2"], answered: ["2"] }));
  assert.deepEqual(answered.launch, ["2", "1"]);
});

test("planSlots: 差し戻し中は新しく起動しない", () => {
  const plan = planSlots(slots({ ready: ["2"], inFlight: ["1"], unfinished: ["1", "2"], returned: "build-01" }));
  assert.deepEqual(plan.launch, []);
  assert.match(plan.held[0]?.reason ?? "", /build-01 が architect に差し戻されています/);
});

test("planSlots: 事後同意が有効なら、最後のビルドになりうるビルドをほかの子と並べない", () => {
  // 残りが2つなら、並べるとどちらも最後のビルドにならない
  const two = planSlots(slots({ ready: ["1", "2"], unfinished: ["1", "2"], deferredConsent: true }));
  assert.deepEqual(two.launch, ["1"]);
  assert.match(two.held[0]?.reason ?? "", /最後のビルドになりうる/);

  // 並列数が大きくても、最後になりうるビルドだけは残す
  const wide = planSlots(slots({ maxParallel: 5, ready: ["1", "2", "3"], unfinished: ["1", "2", "3"], deferredConsent: true }));
  assert.deepEqual(wide.launch, ["1", "2"]);

  // 後ろにまだ起動しないビルド（依存待ちを含む）が残るなら並べられる
  const three = planSlots(slots({ ready: ["1", "2"], unfinished: ["1", "2", "3"], deferredConsent: true }));
  assert.deepEqual(three.launch, ["1", "2"]);

  // 走っている子がいれば、残りの最後の1つは単独になるまで待つ
  const tail = planSlots(slots({ ready: ["3"], inFlight: ["2"], unfinished: ["2", "3"], deferredConsent: true }));
  assert.deepEqual(tail.launch, []);
  const alone = planSlots(slots({ ready: ["3"], unfinished: ["3"], deferredConsent: true }));
  assert.deepEqual(alone.launch, ["3"]);

  const off = planSlots(slots({ ready: ["1", "2"], unfinished: ["1", "2"] }));
  assert.deepEqual(off.launch, ["1", "2"], "事後同意が有効でなければ制限しない");
});

test("parseWorktreeList: worktree list --porcelain のパスとブランチを読む", () => {
  const entries = parseWorktreeList([
    "worktree /repo", "HEAD abc", "branch refs/heads/main", "",
    "worktree /repo/.claude/worktrees/x", "HEAD def", "branch refs/heads/hikyaku/001-test/build-01", "",
    "worktree /tmp/detached", "HEAD 123", "detached", "",
  ].join("\n"));
  assert.deepEqual(entries, [
    { path: "/repo", branch: "main" },
    { path: "/repo/.claude/worktrees/x", branch: "hikyaku/001-test/build-01" },
    { path: "/tmp/detached", branch: undefined },
  ]);
  assert.equal(worktreePathFor("/repo", "001-test", parseWorktreeUnit("2")), "/repo/.claude/worktrees/hikyaku-001-test-build-02");
});

test("CLI: max_parallel は既定 1・上限なしで、環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL が優先する", (t) => {
  const directory = workspace(t, true);
  const parallel = (env: NodeJS.ProcessEnv = {}) => {
    const result = cliWith(directory, env, "conductor", "asks", "001", "--json");
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).parallel;
  };
  assert.deepEqual(parallel(), { maxParallel: 1, source: "default" });

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = 2\n');
  assert.deepEqual(parallel(), { maxParallel: 2, source: "config" });
  assert.deepEqual(parallel({ HIKYAKU_CONDUCTOR_MAX_PARALLEL: "1" }), { maxParallel: 1, source: "env" });
  assert.deepEqual(parallel({ HIKYAKU_CONDUCTOR_MAX_PARALLEL: "8" }), { maxParallel: 8, source: "env" }, "上限は無い");
  assert.deepEqual(parallel({ HIKYAKU_CONDUCTOR_MAX_PARALLEL: "" }), { maxParallel: 2, source: "config" }, "空は未設定と同じ");
  assert.match(succeeds(directory, "conductor", "asks", "001"), /ビルドの並列数: 2（\[conductor\] max_parallel）/);

  for (const value of ["0", "1.5", "two"]) {
    const badEnv = cliWith(directory, { HIKYAKU_CONDUCTOR_MAX_PARALLEL: value }, "conductor", "asks", "001");
    assert.equal(badEnv.status, 1, value);
    assert.match(badEnv.stderr, /HIKYAKU_CONDUCTOR_MAX_PARALLEL の値が不正です/, value);
  }

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = 5\n');
  assert.deepEqual(parallel(), { maxParallel: 5, source: "config" });
  for (const value of ["0", "1.5"]) {
    write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = ${value}\n`);
    const rejected = cli(directory, "conductor", "asks", "001");
    assert.equal(rejected.status, 1, value);
    assert.match(rejected.stderr, /max_parallel は/, value);
  }
});

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

/** 3つのビルド（3 は 1 に依存）を登録してコミットし、conductor ブランチに居るワークスペース */
function conductorWorkspace(t: TestContext, config = ""): string {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = 2\n${config}`);
  succeeds(directory, "tasklist", "add", "001", "--title", "一", "--peak", "350k");
  succeeds(directory, "tasklist", "add", "001", "--title", "二", "--peak", "350k");
  succeeds(directory, "tasklist", "add", "001", "--title", "三", "--peak", "350k", "--deps", "1");
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "plan");
  git(directory, "switch", "-q", "-c", CONDUCTOR);
  return directory;
}

interface SlotsJson {
  inFlight: { id: string; path: string; returned: boolean }[];
  launch: { id: string; branch: string; path: string }[];
  held: { id: string; reason: string }[];
  stale: { id: string }[];
  idle: boolean;
}

function digestOf(directory: string): string {
  return JSON.parse(succeeds(directory, "conductor", "asks", "001", "--json")).digest;
}

/** conductor worktree add（digest を添える） */
function add(directory: string, unit: string): { path: string; from: string; created: boolean; excludeAdded: boolean; base: string; setup: { ok: boolean; tail: string } | null } {
  return JSON.parse(succeeds(directory, "conductor", "worktree", "add", unit, "001", "--expect-digest", digestOf(directory), "--json"));
}

function slotsOf(directory: string, ...extra: string[]): SlotsJson {
  return JSON.parse(succeeds(directory, "conductor", "slots", "001", "--no-fetch", "--json", ...extra));
}

test("CLI: conductor slots は conductor ブランチの上でだけ動き、worktree から走っているビルドを導く", (t) => {
  const directory = conductorWorkspace(t);
  const first = slotsOf(directory);
  assert.deepEqual(first.launch.map((entry) => entry.id), ["1", "2"]);
  assert.equal(first.launch[0]?.branch, "hikyaku/001-test/build-01");
  assert.equal(first.launch[0]?.path, join(directory, ".claude/worktrees/hikyaku-001-test-build-01"));
  assert.equal(first.idle, false);

  const added = add(directory, "1");
  assert.equal(added.from, "base");
  assert.equal(added.base, CONDUCTOR);
  assert.equal(added.created, true);
  assert.equal(added.excludeAdded, true);
  assert.ok(existsSync(join(added.path, CYCLE, "tasklist.md")));
  assert.equal(git(added.path, "branch", "--show-current"), "hikyaku/001-test/build-01");
  assert.match(readFileSync(join(directory, ".git/info/exclude"), "utf8"), /^\/\.claude\/worktrees\/$/m);
  assert.equal(git(directory, "status", "--porcelain"), "", "worktree は監督の作業ツリーの未追跡に見えない");

  const again = add(directory, "1");
  assert.equal(again.created, false, "同じ場所にあれば何もしない");

  const running = slotsOf(directory);
  assert.deepEqual(running.inFlight.map((entry) => [entry.id, entry.path]), [["1", added.path]]);
  assert.deepEqual(running.launch.map((entry) => entry.id), ["2"]);

  // 差し戻しの記録が走っているビルドの worktree にあれば、新しく起動しない
  write(added.path, `${CYCLE}/return.md`, "# 差し戻し: build-01\n");
  const returned = slotsOf(directory);
  assert.equal(returned.inFlight[0]?.returned, true);
  assert.deepEqual(returned.launch, []);

  git(directory, "switch", "-q", "main");
  const offConductor = cli(directory, "conductor", "slots", "001", "--no-fetch");
  assert.equal(offConductor.status, 1);
  assert.match(offConductor.stderr, /conductor ブランチ（hikyaku\/001-test\/conductor）の上で実行してください/);
});

test("CLI: conductor worktree remove は未コミットの変更があれば拒み、外したあとはローカルのブランチから作り直す", (t) => {
  const directory = conductorWorkspace(t);
  const added = add(directory, "2");
  write(added.path, "dirty.txt", "x\n");
  const refused = cli(directory, "conductor", "worktree", "remove", "2", "001");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--force で消さない/);

  git(added.path, "add", "-A");
  git(added.path, "commit", "-q", "-m", "work");
  const dry = JSON.parse(succeeds(directory, "conductor", "worktree", "remove", "2", "001", "--dry-run", "--json"));
  assert.equal(dry.removed, false);
  assert.ok(existsSync(added.path));
  const removed = JSON.parse(succeeds(directory, "conductor", "worktree", "remove", "2", "001", "--json"));
  assert.equal(removed.removed, true);
  assert.ok(!existsSync(added.path));

  const again = add(directory, "2");
  assert.equal(again.from, "local", "ブランチは消さないので、ローカルのブランチから作り直す");
  assert.ok(existsSync(join(again.path, "dirty.txt")));

  const unknown = cli(directory, "conductor", "worktree", "add", "9", "001", "--expect-digest", digestOf(directory));
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /tasklist に build-09 がありません/);
});

test("CLI: conductor slots は完了したビルドの worktree を stale とし、事後同意が無ければ依存の解けたビルドを並べる", (t) => {
  const directory = conductorWorkspace(t);
  const added = add(directory, "1");
  // build-01 を conductor ブランチに取り込んだ（完了の記録が conductor の HEAD にある）
  recordBuildPr(directory, 1, "https://example.com/pr/1");
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "merge build-01");
  const output = slotsOf(directory);
  assert.deepEqual(output.stale.map((entry) => entry.id), ["1"]);
  assert.deepEqual(output.inFlight, []);
  assert.deepEqual(output.launch.map((entry) => entry.id).sort(), ["2", "3"]);
  assert.ok(existsSync(added.path));
});

test("CLI: conductor launch は作業単位の worktree の中でしか組み立てず、cd してから子を起動する", (t) => {
  const directory = conductorWorkspace(t);
  const expected = digestOf(directory);
  const outside = cli(directory, "conductor", "launch", "builder", "001", "1", "--expect-digest", expected);
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /build-01 の worktree で起動します/);
  assert.match(outside.stderr, /conductor worktree add build-01 001-test/);

  const added = add(directory, "1");
  const forgot = cli(directory, "conductor", "launch", "builder", "001", "1", "--expect-digest", expected);
  assert.match(forgot.stderr, new RegExp(`--cwd ${added.path}`), "worktree があれば --cwd を案内する");
  const other = add(directory, "2");
  const wrong = cli(other.path, "conductor", "launch", "builder", "001", "1", "--expect-digest", expected);
  assert.equal(wrong.status, 1, "別の作業単位の worktree では組み立てない");

  const inTree = JSON.parse(succeeds(added.path, "conductor", "launch", "builder", "001", "1", "--out", "r.json", "--expect-digest", expected, "--json"));
  assert.equal(realpathSync(inTree.worktree), realpathSync(added.path));
  assert.ok(inTree.command.startsWith(`cd ${inTree.worktree} && claude -p `), inTree.command);
  assert.ok(inTree.command.endsWith(" < /dev/null > r.json"));
  const plain = JSON.parse(succeeds(added.path, "conductor", "launch", "builder", "001", "1", "--expect-digest", expected, "--json"));
  assert.ok(plain.command.endsWith(" --output-format json < /dev/null"), "既定では結果をリダイレクトしない（バックグラウンドの出力ファイルを読む）");
  assert.equal(plain.resultFile, null);
  const viaCwd = JSON.parse(succeeds(directory, "conductor", "launch", "builder", "001", "1", "--expect-digest", expected, "--cwd", added.path, "--json"));
  assert.equal(viaCwd.worktree, inTree.worktree, "--cwd でも同じ");

  // 差し戻しの再設計はビルドの worktree、指摘からの追加設計と最初の設計は architect の worktree
  const redesign = cli(added.path, "conductor", "launch", "architect", "001", "build-01", "--expect-digest", expected);
  assert.equal(redesign.status, 0, redesign.stderr);
  assert.match(cli(added.path, "conductor", "launch", "architect", "001", "--expect-digest", expected).stderr, /architect の worktree で起動します/);

  // --cwd で移っても、--message と parse の結果ファイルの相対パスは起動した場所から解決する
  write(directory, "answer.md", "回答（委任された判断）: 承認\n");
  const resumed = cli(directory, "conductor", "launch", "builder", "001", "1", "--cwd", added.path, "--resume", "s-1", "--message", "answer.md", "--notice", "--expect-digest", expected, "--json");
  assert.equal(resumed.status, 0, resumed.stderr);
  write(directory, "r.json", JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s-1", total_cost_usd: 0.1, result: "<hikyaku-done next=\"\">\nok\n</hikyaku-done>" }));
  const parsed = cli(directory, "conductor", "parse", "r.json", "001", "--cwd", added.path, "--expect-digest", expected, "--json");
  assert.equal(parsed.status, 0, parsed.stderr);

  const missing = cli(directory, "conductor", "asks", "001", "--cwd", join(directory, "nowhere"));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--cwd のディレクトリがありません/);
});

test("CLI: conductor worktree add は architect を conductor ブランチから、close をベースブランチから作り、digest を求める", (t) => {
  const directory = conductorWorkspace(t);
  const noDigest = cli(directory, "conductor", "worktree", "add", "architect", "001");
  assert.equal(noDigest.status, 1);
  assert.match(noDigest.stderr, /--expect-digest を指定してください/);
  const dry = JSON.parse(succeeds(directory, "conductor", "worktree", "add", "architect", "001", "--dry-run", "--json"));
  assert.equal(dry.created, false, "--dry-run は digest なしで何が起きるかだけを返す");
  assert.ok(!existsSync(dry.path));

  const architect = add(directory, "architect");
  assert.equal(architect.base, CONDUCTOR);
  assert.equal(git(architect.path, "branch", "--show-current"), "hikyaku/001-test/architect");

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "main"\n[conductor]\nmax_parallel = 2\n');
  const close = add(directory, "close");
  assert.equal(close.base, "main", "origin が無ければ手元のベースブランチから作る");
  assert.equal(git(close.path, "branch", "--show-current"), "hikyaku/001-test/close");
  assert.equal(git(close.path, "rev-parse", "HEAD"), git(directory, "rev-parse", "main"));
});

test("CLI: [conductor] worktree_setup は worktree を作った直後にその中で実行し、失敗したら worktree を残して止まる", (t) => {
  const directory = conductorWorkspace(t, 'worktree_setup = "echo ready > setup.txt"\n');
  const added = add(directory, "1");
  assert.equal(added.setup?.ok, true);
  assert.equal(readFileSync(join(added.path, "setup.txt"), "utf8").trim(), "ready");
  assert.equal(add(directory, "1").setup, null, "既にある worktree では実行しない");

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = 2\nworktree_setup = "echo broken && exit 3"\n');
  const failed = cli(directory, "conductor", "worktree", "add", "2", "001", "--expect-digest", digestOf(directory));
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /worktree の準備（\[conductor\] worktree_setup: echo broken && exit 3）が失敗しました（終了コード 3）/);
  assert.match(failed.stderr, /broken/);
  assert.match(failed.stderr, /conductor worktree setup build-02 001-test/);
  assert.ok(existsSync(join(directory, ".claude/worktrees/hikyaku-001-test-build-02")), "worktree は残す");

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = 2\nworktree_setup = "echo fixed > setup.txt"\n');
  const redone = JSON.parse(succeeds(directory, "conductor", "worktree", "setup", "2", "001", "--expect-digest", digestOf(directory), "--json"));
  assert.equal(redone.setup.ok, true);

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[conductor]\nworktree_setup = " "\n');
  assert.match(cli(directory, "conductor", "asks", "001").stderr, /worktree_setup に空文字は指定できません/);
});

test("CLI: conductor parse は子の記録が作業ディレクトリに無く別の worktree にあれば、--cwd を案内する", (t) => {
  const directory = conductorWorkspace(t);
  const added = add(directory, "1");
  write(added.path, `${CYCLE}/build-01/progress.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), skill: "builder", step: "plan", result: "done", session: "s-child" })}\n`);
  write(directory, "r.json", JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s-child", total_cost_usd: 0.1, result: '<hikyaku-gate id="G8">\nq\n</hikyaku-gate>' }));
  const output = JSON.parse(succeeds(directory, "conductor", "parse", "r.json", "001", "--expect-digest", digestOf(directory), "--json"));
  assert.equal(output.stepProblems.length, 1);
  assert.match(output.stepProblems[0], new RegExp(`--cwd ${added.path}`));
});

test("CLI: conductor slots は事後同意が有効でなくても、走っている子と答えを待つビルドを除いて枠を埋める（max_parallel = 1 なら1つ）", (t) => {
  const directory = conductorWorkspace(t);
  const output = JSON.parse(cliWith(directory, { HIKYAKU_CONDUCTOR_MAX_PARALLEL: "1" }, "conductor", "slots", "001", "--no-fetch", "--json").stdout) as SlotsJson;
  assert.deepEqual(output.launch.map((entry) => entry.id), ["1"]);
  assert.match(output.held.find((entry) => entry.id === "2")?.reason ?? "", /上限（1）/);
});

test("CLI: 合意したときと環境変数の並列数だけが違えば、設定の書き換えではなく環境変数の違いとして止める", (t) => {
  const directory = conductorWorkspace(t);
  const env = { HIKYAKU_CONDUCTOR_MAX_PARALLEL: "3" };
  const digest = JSON.parse(cliWith(directory, env, "conductor", "asks", "001", "--json").stdout).digest as string;
  // --dry-run はダイジェストを確かめないので、確かめに失敗して何も作らない本番の呼び出しで見る
  const missing = cli(directory, "conductor", "worktree", "add", "build-01", "001", "--expect-digest", digest);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ビルドの並列数が、合意したときから変わっています（合意時: 3・環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL \/ 現在: 2・設定ファイル）/);
  assert.doesNotMatch(missing.stderr, /子が \.hikyaku\.config を/);
  // 設定ファイルが変われば、従来どおり設定の変化として止める
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[conductor]\nmax_parallel = 2\nreview_timeout = 5\n');
  const changed = cliWith(directory, env, "conductor", "worktree", "add", "build-01", "001", "--expect-digest", digest);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /子が \.hikyaku\.config を/);
});

test("CLI: conductor worktree add は、消せずに残った取り込み済みのブランチを conductor の先端に進め、途中の成果には触らない", (t) => {
  const directory = conductorWorkspace(t, "");
  const add = (unit: string) => JSON.parse(succeeds(directory, "conductor", "worktree", "add", unit, "001", "--expect-digest", digestOf(directory), "--json"));
  const tip = (ref: string) => git(directory, "rev-parse", ref).trim();
  git(directory, "branch", "hikyaku/001-test/architect");
  git(directory, "commit", "-q", "--allow-empty", "-m", "ahead");
  const merged = add("architect");
  assert.equal(merged.reused, true);
  assert.equal(tip("hikyaku/001-test/architect"), tip("hikyaku/001-test/conductor"));

  git(directory, "branch", "hikyaku/001-test/build-01");
  git(directory, "switch", "-q", "hikyaku/001-test/build-01");
  git(directory, "commit", "-q", "--allow-empty", "-m", "途中の成果");
  const before = tip("HEAD");
  git(directory, "switch", "-q", "hikyaku/001-test/conductor");
  git(directory, "commit", "-q", "--allow-empty", "-m", "ahead again");
  assert.equal(add("build-01").reused, false);
  assert.equal(tip("hikyaku/001-test/build-01"), before);
});
