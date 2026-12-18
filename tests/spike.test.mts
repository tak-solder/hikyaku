/**
 * スパイクのサイクル（#151）— 印（spike.md）、設計の待ち、結果の受け渡し、spike record
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stepsOf } from "../scripts/lib/steps/index.mts";
import type { StepDefinition } from "../scripts/lib/steps/engine.mts";
import { cli, cliWith, recordBuildPr, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";

/** spike record はコミットを作るので、git の作者を渡す（テストの git は全体の設定を読まない） */
const AUTHOR = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

function record(directory: string, ...args: string[]): Record<string, any> {
  const run = cliWith(directory, AUTHOR, "spike", "record", "build-01", "001", "--no-fetch", ...args, "--json");
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as Record<string, any>;
}

const SPIKE = "docs/hikyaku/cycles/001-compare";
const MAIN = "docs/hikyaku/cycles/002-feature";

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function commit(directory: string, message: string): void {
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", message);
}

/** cycles.md の表の見出し（列の名前の並び） */
function headerOf(directory: string): string[] {
  const line = readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8").split("\n").find((row) => /^\| *ID *\|/.test(row)) ?? "";
  return line.split("|").map((cell) => cell.trim()).filter((cell) => cell !== "");
}

test("cycle new --spike: サイクルのディレクトリに spike.md を書き、cycles.md の書式は変えない。--dry-run は書かない", (t) => {
  const directory = workspace(t);
  const cyclesBefore = headerOf(directory);
  const dry = JSON.parse(succeeds(directory, "cycle", "new", "compare", "--profile", "standard", "--spike", "--dry-run", "--json"));
  assert.equal(dry.spike, true);
  assert.equal(existsSync(join(directory, SPIKE, "spike.md")), false);

  succeeds(directory, "cycle", "new", "compare", "--profile", "standard", "--spike");
  assert.match(readFileSync(join(directory, SPIKE, "spike.md"), "utf8"), /^# 001-compare はスパイクのサイクル/);
  assert.deepEqual(headerOf(directory), cyclesBefore, "cycles.md の見出しは変えない（以前の版が書き直しても印が消えない）");
});

/** スパイクのサイクル 001（ビルド1つ）と、それに依存する 002 を企画まで進めたワークスペース */
function spikeAndFeature(t: TestContext): string {
  const directory = workspace(t);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "main"\n');
  succeeds(directory, "cycle", "new", "compare", "--profile", "standard", "--spike");
  succeeds(directory, "cycle", "new", "feature", "--profile", "standard", "--depends", "001");
  for (const directoryOf of [SPIKE, MAIN]) write(directory, `${directoryOf}/planning/user-stories.md`);
  write(directory, `${SPIKE}/design/design-delta.md`);
  succeeds(directory, "tasklist", "add", "001", "--title", "方式を比べる");
  commit(directory, "plan");
  return directory;
}

test("start architect: 依存先がスパイクなら、その全ビルドの完了の記録が入るまで設計に着手しない（ほかの依存では止めない）", (t) => {
  const directory = spikeAndFeature(t);

  const waiting = JSON.parse(cli(directory, "start", "architect", "002", "--json").stdout);
  assert.equal(waiting.outcome.kind, "stop");
  assert.match(waiting.outcome.message, /スパイクのサイクルの完了を待っています（001-compare の build-01 の完了の記録がこのツリーにありません）/);
  assert.equal(waiting.branch.status, "skipped");

  const status = JSON.parse(succeeds(directory, "cycle", "status", "002", "--no-fetch", "--json"));
  assert.deepEqual(status.cycleDependencies, [{ cycle: "001", name: "001-compare", spike: true, reason: "001-compare の build-01 の完了の記録がこのツリーにありません" }]);

  recordBuildPr(directory, 1, "https://github.com/o/r/pull/1", SPIKE);
  write(directory, `${SPIKE}/build-01/results.md`, "# 結果\n");
  commit(directory, "スパイクの記録をマージ");
  assert.equal(JSON.parse(cli(directory, "start", "architect", "002", "--dry-run", "--json").stdout).outcome.kind, "continue");

  // context はスパイクの結果を architect の候補に返す
  const context = JSON.parse(succeeds(directory, "context", "architect", "002", "--json")) as { suggestions: { origin: string; path: string }[] };
  assert.deepEqual(context.suggestions.filter((s) => s.origin === "spike").map((s) => s.path), [`${SPIKE}/build-01/results.md`]);
  assert.match(succeeds(directory, "context", "architect", "002"), /依存しているスパイクの結果/);
});

test("start architect: スパイクでない依存は設計を止めない", (t) => {
  const directory = spikeAndFeature(t);
  rmSync(join(directory, SPIKE, "spike.md"));
  commit(directory, "スパイクでなくする");
  assert.equal(JSON.parse(cli(directory, "start", "architect", "002", "--dry-run", "--json").stdout).outcome.kind, "continue");
});

test("builder: スパイクのサイクルでは handoff と review の args に spike を載せる", (t) => {
  const directory = spikeAndFeature(t);
  const builder = stepsOf("builder");
  const ctxOf = (cycleDirectory: string) =>
    ({ config: { reviews: { code: "on", security: "recommended" } } as never, cycle: { directory: cycleDirectory } as never, unit: "build-01", unitDirectory: "/unused", events: [] }) as Parameters<NonNullable<StepDefinition["args"]>>[0];
  for (const id of ["handoff", "review"]) {
    const argsOf = (cycleDirectory: string) => builder?.steps.find((step) => step.id === id)?.args?.(ctxOf(cycleDirectory));
    assert.equal(argsOf(join(directory, SPIKE))?.["spike"], true, id);
    assert.equal(argsOf(join(directory, MAIN))?.["spike"], false, id);
  }
});

/** origin（裸のリポジトリ）を持ち、スパイクのビルドのブランチで実験のコードと記録をコミットした状態 */
function experimented(t: TestContext): { directory: string; remote: string; base: string } {
  const directory = spikeAndFeature(t);
  const remote = temporaryDirectory(t);
  git(remote, "init", "--quiet", "--bare");
  git(directory, "remote", "add", "origin", remote);
  git(directory, "push", "-q", "origin", "main");
  git(directory, "remote", "set-head", "origin", "main");
  const base = git(directory, "rev-parse", "HEAD");
  git(directory, "switch", "-q", "-c", "hikyaku/001-compare/build-01");
  write(directory, "src/experiment/a.ts", "export const a = 1;\n");
  write(directory, "README.md", "実験で書き換えた\n");
  commit(directory, "実験");
  write(directory, `${SPIKE}/build-01/results.md`, "# 結果\n\n方式 A が速い\n");
  recordBuildPr(directory, 1, "", SPIKE);
  commit(directory, "完了の記録");
  return { directory, remote, base };
}

test("spike record: 実験のコードを -experiment に残し、ビルドのブランチをマージ先の上の記録だけのコミットに作り直す", (t) => {
  const { directory, remote, base } = experimented(t);
  const experimentHead = git(directory, "rev-parse", "HEAD");

  const dry = record(directory, "--dry-run");
  assert.deepEqual(dry.removed.sort(), ["README.md", "src/experiment/a.ts"]);
  assert.equal(dry.recorded, false);
  assert.equal(git(directory, "rev-parse", "HEAD"), experimentHead, "--dry-run は書き換えない");

  const done = record(directory);
  assert.equal(done.recorded, true);
  assert.equal(done.experiment, "hikyaku/001-compare/build-01-experiment");
  assert.equal(git(remote, "rev-parse", "refs/heads/hikyaku/001-compare/build-01-experiment"), experimentHead, "実験のコードを origin に残す");

  assert.equal(git(directory, "rev-parse", "HEAD^"), base, "マージ先の上の1コミット");
  assert.deepEqual(git(directory, "diff", "--name-only", base, "HEAD").split("\n").sort(), [
    `${SPIKE}/build-01/progress.jsonl`,
    `${SPIKE}/build-01/results.md`,
  ]);
  assert.equal(existsSync(join(directory, "src/experiment/a.ts")), false);
  assert.equal(git(directory, "status", "--porcelain"), "");

  const again = record(directory);
  assert.equal(again.alreadyRecord, true, "記録だけになったあとは何もしない");
});

test("spike record: スパイクでないサイクル・ほかのブランチ・未コミットの変更では止まる", (t) => {
  const { directory } = experimented(t);
  write(directory, "src/experiment/b.ts", "dirty\n");
  const dirty = cli(directory, "spike", "record", "build-01", "001", "--no-fetch");
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /未コミットの変更があります/);
  git(directory, "checkout", "-q", "--", ".");
  spawnSync("rm", ["-f", join(directory, "src/experiment/b.ts")]);

  const notSpike = cli(directory, "spike", "record", "build-01", "002", "--no-fetch");
  assert.equal(notSpike.status, 1);
  assert.match(notSpike.stderr, /スパイクのサイクルではありません（サイクルのディレクトリに spike\.md がありません）/);

  git(directory, "switch", "-q", "main");
  const elsewhere = cli(directory, "spike", "record", "build-01", "001", "--no-fetch");
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /build-01 のブランチ/);
});

test("spike record: 記録のあとに実験のコードを足して実行し直すと、origin の実験のブランチを上書きせずに止まる", (t) => {
  const { directory, remote } = experimented(t);
  const experimentHead = git(directory, "rev-parse", "HEAD");
  record(directory);
  write(directory, "src/experiment/b.ts", "export const b = 2;\n");
  commit(directory, "追試");
  const run = cliWith(directory, AUTHOR, "spike", "record", "build-01", "001", "--no-fetch", "--json");
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /続きではありません/);
  assert.equal(git(remote, "rev-parse", "refs/heads/hikyaku/001-compare/build-01-experiment"), experimentHead, "origin の実験のコードは残る");
  assert.equal(git(directory, "rev-parse", "hikyaku/001-compare/build-01-experiment"), experimentHead, "ローカルの実験のブランチも書き換えない");
});
