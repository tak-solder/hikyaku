/**
 * サイクルをまたぐ依存（#161）— cycle depends の記録と、next・start・conductor slots の待機
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { planSlots } from "../scripts/lib/parallel.mts";
import { cli, recordBuildPr, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

const FIRST = "docs/hikyaku/cycles/001-test";
const SECOND = "docs/hikyaku/cycles/002-other";

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function commit(directory: string, message: string): void {
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", message);
}

/** 2つのサイクルを設計まで進めたワークスペース（001 に1ビルド、002 に1ビルド） */
function twoCycles(t: TestContext): string {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "main"\n');
  succeeds(directory, "cycle", "new", "other", "--profile", "standard");
  for (const cycle of [FIRST, SECOND]) {
    write(directory, `${cycle}/planning/user-stories.md`);
    write(directory, `${cycle}/design/design-delta.md`);
  }
  succeeds(directory, "tasklist", "add", "001", "--title", "共通の基盤");
  succeeds(directory, "tasklist", "add", "002", "--title", "基盤の上の画面");
  commit(directory, "design");
  return directory;
}

function nextJson(directory: string, cycle: string): Record<string, any> {
  return JSON.parse(succeeds(directory, "next", cycle, "--no-fetch", "--json")) as Record<string, any>;
}

test("cycle depends: 依存を足して外し、自分自身・存在しないサイクル・循環を拒む。--dry-run は書かない", (t) => {
  const directory = twoCycles(t);
  const cycles = (): string => readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8");

  const before = cycles();
  assert.match(succeeds(directory, "cycle", "depends", "002", "--on", "test", "--dry-run"), /なし → 001-test/);
  assert.equal(cycles(), before, "--dry-run は書かない");

  const json = JSON.parse(succeeds(directory, "cycle", "depends", "other", "--on", "001", "--json"));
  assert.deepEqual(json.dependsOn, ["001"]);
  assert.match(cycles(), /\| 002 +\| other +\|.*\| 001 +\|/);

  assert.equal(cli(directory, "cycle", "depends", "002", "--on", "002").status, 1, "自分自身");
  assert.equal(cli(directory, "cycle", "depends", "002", "--on", "009").status, 1, "存在しないサイクル");
  const loop = cli(directory, "cycle", "depends", "001", "--on", "002");
  assert.equal(loop.status, 1);
  assert.match(loop.stderr, /循環します: 001 → 002 → 001/);
  assert.equal(cli(directory, "cycle", "depends", "002").status, 1, "--on も --remove も無い");

  succeeds(directory, "cycle", "depends", "002", "--remove", "001");
  assert.doesNotMatch(cycles(), /\| 002 +\| other +\|.*\| 001 +\|/);
});

test("next / start: 依存先の全ビルドの完了の記録が HEAD に入るまで、どのビルドにも着手させない", (t) => {
  const directory = twoCycles(t);
  assert.deepEqual(nextJson(directory, "002")["available"], ["1"], "依存が無ければ着手できる");

  succeeds(directory, "cycle", "depends", "002", "--on", "001");
  commit(directory, "depends");
  const waiting = nextJson(directory, "002");
  assert.deepEqual(waiting["available"], []);
  assert.equal(waiting["recommended"], null);
  assert.deepEqual(waiting["cycleDependencies"], [
    { cycle: "001", name: "001-test", spike: false, reason: "001-test の build-01 の完了の記録がこのツリーにありません" },
  ]);
  assert.match(succeeds(directory, "next", "002", "--no-fetch"), /依存しているサイクルの成果がこのツリーにないため/);

  const stopped = JSON.parse(cli(directory, "start", "build-01", "002", "--json").stdout);
  assert.equal(stopped.outcome.kind, "stop");
  assert.match(stopped.outcome.message, /依存しているサイクルを待っています（001-test の build-01/);
  assert.equal(stopped.branch.status, "skipped", "待つときはブランチを作らない");

  // 作業ツリーにあるだけでは数えない（HEAD を見る）
  recordBuildPr(directory, 1, "https://github.com/o/r/pull/1", FIRST);
  assert.deepEqual(nextJson(directory, "002")["available"], []);
  commit(directory, "001 の build-01 を完了");
  const ready = nextJson(directory, "002");
  assert.deepEqual(ready["available"], ["1"]);
  assert.deepEqual(ready["cycleDependencies"], []);
});

test("next: 依存先が中止・未設計なら理由を添えて待たせる", (t) => {
  const directory = twoCycles(t);
  succeeds(directory, "cycle", "new", "third", "--profile", "standard");
  succeeds(directory, "cycle", "depends", "002", "--on", "001,003");
  commit(directory, "depends");
  const reasons = (nextJson(directory, "002")["cycleDependencies"] as { reason: string }[]).map((entry) => entry.reason);
  assert.match(reasons[1] ?? "", /003-third の tasklist.md がこのツリーにありません/);

  succeeds(directory, "cycle", "close", "003", "--status", "abandoned");
  commit(directory, "abandon");
  const abandoned = (nextJson(directory, "002")["cycleDependencies"] as { reason: string }[]).map((entry) => entry.reason);
  assert.match(abandoned[1] ?? "", /中止（abandoned）されました.*cycle depends --remove/);
});

test("next: 依存先が closed なら、未完了のビルドが残っていても・ビルドが無くても満たしたとする（3.2 までと同じ意味）", (t) => {
  const directory = twoCycles(t);
  succeeds(directory, "cycle", "new", "empty", "--profile", "standard");
  succeeds(directory, "cycle", "depends", "002", "--on", "001,003");
  succeeds(directory, "cycle", "close", "001", "--summary", "未完了のまま閉じた");
  succeeds(directory, "cycle", "close", "003", "--summary", "ビルドの無いサイクル");
  commit(directory, "閉じる");
  const ready = nextJson(directory, "002");
  assert.deepEqual(ready["cycleDependencies"], []);
  assert.deepEqual(ready["available"], ["1"]);
});

test("planSlots: 依存しているサイクルを待つあいだは、答えを受け取ったビルドも含めて起動しない", () => {
  const plan = planSlots({
    maxParallel: 2,
    ready: ["1", "2"],
    inFlight: [],
    unfinished: ["1", "2"],
    hasRemoteBranch: [],
    waiting: [],
    answered: ["2"],
    returned: undefined,
    cycleWait: "001-test",
    deferredConsent: false,
  });
  assert.deepEqual(plan.launch, []);
  assert.deepEqual(plan.held.map((entry) => [entry.id, entry.reason]), [
    ["2", "依存しているサイクルを待っています（001-test）"],
    ["1", "依存しているサイクルを待っています（001-test）"],
  ]);
});

test("CLI: conductor slots は依存先の成果が conductor ブランチに無ければ起動せず、デフォルトブランチで満たされているかを返す", (t) => {
  const directory = twoCycles(t);
  succeeds(directory, "cycle", "depends", "002", "--on", "001");
  commit(directory, "depends");
  git(directory, "switch", "-q", "-c", "hikyaku/002-other/conductor");
  const slots = (): Record<string, any> => JSON.parse(succeeds(directory, "conductor", "slots", "002", "--no-fetch", "--json")) as Record<string, any>;

  const waiting = slots();
  assert.deepEqual(waiting["launch"], []);
  assert.match(waiting["held"][0].reason, /依存しているサイクルを待っています（001-test）/);
  assert.deepEqual(waiting["cycleDependencies"], [
    { cycle: "001", name: "001-test", reason: "001-test の build-01 の完了の記録がこのツリーにありません", onBase: false },
  ]);
  assert.equal(waiting["baseBranch"], "main");

  // 依存先がデフォルトブランチに入った（conductor ブランチにはまだ無い）
  git(directory, "switch", "-q", "main");
  recordBuildPr(directory, 1, "https://github.com/o/r/pull/1", FIRST);
  commit(directory, "001 の build-01 をマージ");
  git(directory, "switch", "-q", "hikyaku/002-other/conductor");
  const onBase = slots();
  assert.deepEqual(onBase["launch"], []);
  assert.equal(onBase["cycleDependencies"][0].onBase, true);
  assert.match(succeeds(directory, "conductor", "slots", "002", "--no-fetch"), /デフォルトブランチでは満たされています（取り込めます）/);

  git(directory, "merge", "-q", "--no-ff", "main", "-m", "依存しているサイクルの成果を取り込む");
  const merged = slots();
  assert.deepEqual(merged["launch"].map((entry: { id: string }) => entry.id), ["1"]);
  assert.deepEqual(merged["cycleDependencies"], []);
  assert.equal(merged["baseBranch"], null);
});

test("依存列に ID 以外（ディレクトリ名・slug）が手で書かれていても、依存先として読み、cycle depends --remove で外せる", (t) => {
  const directory = twoCycles(t);
  const path = join(directory, "docs/hikyaku/cycles.md");
  // 3.2 までは依存列が表示だけだったので、ディレクトリ名や slug を書いた cycles.md がある
  const handWritten = readFileSync(path, "utf8").replace(/^(\| 002 .*?)\| — +\|( [0-9-]+ +\|)/m, "$1| 001-test |$2");
  assert.notEqual(handWritten, readFileSync(path, "utf8"), "依存列を書き換えられること");
  writeFileSync(path, handWritten);
  commit(directory, "手で書いた依存");

  const waits = nextJson(directory, "002")["cycleDependencies"] as { name: string; reason: string }[];
  assert.equal(waits[0]?.name, "001-test");
  assert.match(waits[0]?.reason ?? "", /001-test の build-01 の完了の記録/);

  const loop = cli(directory, "cycle", "depends", "001", "--on", "002");
  assert.equal(loop.status, 1, "ID 以外で書かれた依存も循環として辿る");

  succeeds(directory, "cycle", "depends", "002", "--on", "test");
  assert.equal((readFileSync(path, "utf8").match(/001-test \|/g) ?? []).length, 1, "同じ依存を二重に足さない");
  succeeds(directory, "cycle", "depends", "002", "--remove", "001");
  assert.deepEqual(nextJson(directory, "002")["cycleDependencies"], []);
});
