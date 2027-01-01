import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cli, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

// start: サイクルを進める冒頭の準備（作業サイクルの記録・ブランチ・状態・セッション名）

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

/** base_branch を main にしてコミットしたワークスペース（サイクル 001-test あり） */
function committed(t: TestContext): string {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "main"\n');
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "init");
  return directory;
}

function start(directory: string, ...args: string[]): { status: number | null; data: Record<string, any> } {
  const result = cli(directory, "start", ...args, "--json");
  return { status: result.status, data: JSON.parse(result.stdout) as Record<string, any> };
}

const CYCLE = "docs/hikyaku/cycles/001-test";

test("start: デフォルトブランチに居ればブランチを作って切り替え、栞とセッション名を返す", (t) => {
  const directory = committed(t);
  const { status, data } = start(directory, "through");
  assert.equal(status, 0);
  assert.equal(data["branch"].status, "created");
  assert.equal(git(directory, "branch", "--show-current"), "hikyaku/001-test/through");
  assert.ok(existsSync(join(directory, "docs/hikyaku/.hikyaku.local")), "作業サイクルを記録する");
  assert.equal(data["sessionTitle"], "001-test through");
  assert.deepEqual(data["state"], { phase: "planning", resumeAt: "planning/user-stories.md" });
  assert.deepEqual(data["outcome"], { kind: "continue" });
  assert.equal(data["next"], "step next through 001-test");

  // 2回目はそのブランチに居るので何もしない
  assert.equal(start(directory, "through").data["branch"].status, "ok");

  // 作業中の控えの置き場（.tmp/）は、まるごと git の除外に入る。メインのセッションが自分で置いた下書きも、git add -A で入らない
  write(directory, ".tmp/g10-draft.md", "下書き\n");
  assert.doesNotMatch(git(directory, "status", "--porcelain", "-uall"), /\.tmp/);
  assert.equal(readFileSync(join(directory, ".git/info/exclude"), "utf8").split("\n").filter((line) => line === "/.tmp/").length, 1, "何度始めても、1行だけ");
});

test("start: --dry-run はブランチも栞も作らない", (t) => {
  const directory = committed(t);
  const { status, data } = start(directory, "through", "--dry-run");
  assert.equal(status, 0);
  assert.equal(data["branch"].status, "created");
  assert.equal(data["dryRun"], true);
  assert.equal(git(directory, "branch", "--show-current"), "main");
  assert.equal(existsSync(join(directory, "docs/hikyaku/.hikyaku.local")), false);
  assert.doesNotMatch(existsSync(join(directory, ".git/info/exclude")) ? readFileSync(join(directory, ".git/info/exclude"), "utf8") : "", /^\/\.tmp\/$/m, "除外にも足さない");
  assert.match(succeeds(directory, "start", "through", "--dry-run"), /--dry-run のため作っていません/);
});

test("start: 切る元ではない作業ブランチに居れば尋ね、--keep-branch で続ける", (t) => {
  const directory = committed(t);
  git(directory, "switch", "-q", "-c", "work");
  const asked = start(directory, "through");
  assert.equal(asked.status, 2);
  assert.equal(asked.data["outcome"].kind, "ask");
  assert.equal(asked.data["outcome"].ask, "branch");
  // 選択肢は出力にある（SKILL.md には置かない。尋ねる回にだけ要るため）
  assert.match(asked.data["outcome"].message, /切る元ではない作業ブランチに居ます。.*規則どおりのブランチを作って.*--keep-branch.*別のブランチへ切り替えて/);
  assert.equal(asked.data["state"], undefined, "尋ねる前に状態を読まない");
  assert.equal(git(directory, "branch", "--show-current"), "work");

  const kept = start(directory, "through", "--keep-branch");
  assert.equal(kept.status, 0);
  assert.equal(kept.data["branch"].status, "kept");
  assert.equal(kept.data["outcome"].kind, "continue");
  assert.equal(git(directory, "branch", "--show-current"), "work");
});

test("start: 状態は文書の有無から導き、セッション名には要約か --build-title が入る", (t) => {
  const directory = committed(t);
  write(directory, `${CYCLE}/planning/user-stories.md`);
  assert.deepEqual(start(directory, "through", "--dry-run").data["state"], { phase: "designing", resumeAt: "design/design-delta.md" });
  write(directory, `${CYCLE}/design/design-delta.md`);
  const { data } = start(directory, "through", "--dry-run", "--build-title", "請求テーブル");
  assert.deepEqual(data["state"], { phase: "building", resumeAt: null });
  assert.equal(data["sessionTitle"], "001-test through 請求テーブル");
  assert.equal(data["outcome"].kind, "continue");
});

for (const status of ["closed", "abandoned"]) {
  test(`start: ${status} のサイクルは止まり、ブランチを作らない`, (t) => {
    const directory = committed(t);
    const path = join(directory, "docs/hikyaku/cycles.md");
    const cycles = readFileSync(path, "utf8");
    assert.match(cycles, /\| active \|/);
    writeFileSync(path, cycles.replace("| active |", `| ${status} |`), "utf8");
    git(directory, "commit", "-q", "-am", status);

    const { status: code, data } = start(directory, "through", "001");
    assert.equal(code, 0);
    assert.equal(data["outcome"].kind, "stop");
    assert.match(data["outcome"].message, new RegExp(`サイクルは ${status} です`));
    assert.equal(data["next"], null);
    assert.equal(data["branch"].status, "skipped");
    assert.equal(git(directory, "branch", "--show-current"), "main");
  });
}

test("start: v3 の経路で設計かビルドを始めたサイクルは止まり、ブランチを作らない", (t) => {
  const directory = committed(t);
  write(directory, `${CYCLE}/planning/user-stories.md`);
  write(directory, `${CYCLE}/design/design-delta.md`);
  write(directory, `${CYCLE}/tasklist.md`);
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "v3");

  const { status, data } = start(directory, "through");
  assert.equal(status, 0);
  assert.equal(data["state"].phase, "legacy");
  assert.equal(data["outcome"].kind, "stop");
  assert.match(data["outcome"].message, /v3 までの経路で設計かビルドを始めたサイクルです/);
  assert.equal(data["branch"].status, "skipped");
  assert.equal(git(directory, "branch", "--show-current"), "main");
  const text = succeeds(directory, "start", "through");
  assert.match(text, /状態: v3 の経路で進行中/);
  assert.match(text, /は作らなかった（止まるため）/);
});

test("start: 依存しているサイクルが終わっていなければ止まる。もう始めているサイクルは問い直さない", (t) => {
  const directory = committed(t);
  succeeds(directory, "cycle", "new", "next", "--depends", "001");
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "second");

  const waiting = start(directory, "through", "002");
  assert.equal(waiting.data["outcome"].kind, "stop");
  assert.match(waiting.data["outcome"].message, /依存しているサイクルが終わっていません（001-test）/);
  assert.equal(waiting.data["branch"].status, "skipped");
  assert.equal(git(directory, "branch", "--show-current"), "main");

  const event = { at: "2026-11-20T00:00:00.000Z", skill: "through", step: "fit", result: "done" };
  write(directory, "docs/hikyaku/cycles/002-next/progress.jsonl", `${JSON.stringify(event)}\n`);
  const resumed = start(directory, "through", "002");
  assert.equal(resumed.data["outcome"].kind, "continue");
  assert.equal(git(directory, "branch", "--show-current"), "hikyaku/002-next/through");
});

test("start: through 以外は受け付けない", (t) => {
  const directory = committed(t);
  const result = cli(directory, "start", "init");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /start が扱うのは through です/);
  for (const removed of ["plan", "architect", "build-01", "close"]) {
    const rejected = cli(directory, "start", removed);
    assert.equal(rejected.status, 1, removed);
    assert.match(rejected.stderr, /フェーズの値が不正です/, removed);
  }
});

test("start through: --build-title が無ければサイクルの要約がセッション名の {title} に入る", (t) => {
  const directory = workspace(t);
  succeeds(directory, "cycle", "new", "test", "--summary", "請求機能");
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "main"\n');
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "init");
  const title = (...extra: string[]): string => JSON.parse(succeeds(directory, "start", "through", "001", "--dry-run", "--json", ...extra)).sessionTitle;
  assert.equal(title(), "001-test through 請求機能");
  assert.equal(title("--build-title", "別の題"), "001-test through 別の題");
});

test("cycle use: サイクル設定の値の誤りを、あとの段階まで持ち越さずに止める", (t) => {
  const directory = committed(t);
  write(directory, `${CYCLE}/.hikyaku.config`, '[context]\nlimit = "たくさん"\n');
  const result = cli(directory, "cycle", "use", "001");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[context\]\.limit/);
});
