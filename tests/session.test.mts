import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { classifyPath, DEFAULT_DIFF_EXCLUDE, DEFAULT_DIFF_TESTS, matchesPathPattern } from "../scripts/lib/diff-stats.mts";
import { claudeProjectDirectories, currentSessionId } from "../scripts/lib/session.mts";
import { temporaryDirectory, write } from "./helpers.mts";

test("diff: 生成物を除き、テストのパスで実装とテストを分ける", () => {
  const patterns = { exclude: DEFAULT_DIFF_EXCLUDE, tests: DEFAULT_DIFF_TESTS };
  assert.equal(classifyPath(patterns, "package-lock.json"), "generated");
  assert.equal(classifyPath(patterns, "apps/web/yarn.lock"), "generated");
  assert.equal(classifyPath(patterns, "src/__snapshots__/view.test.ts.snap"), "generated");
  assert.equal(classifyPath(patterns, "api/user.pb.go"), "generated");
  assert.equal(classifyPath(patterns, "tests/cli.test.mts"), "test");
  assert.equal(classifyPath(patterns, "pkg/user_test.go"), "test");
  assert.equal(classifyPath(patterns, "src/view.spec.tsx"), "test");
  assert.equal(classifyPath(patterns, "src/latest.ts"), "implementation");
  assert.equal(classifyPath(patterns, "src/contest/index.ts"), "implementation");
  assert.ok(matchesPathPattern("src/**/*.ts", "src/a/b/c.ts"));
  assert.ok(matchesPathPattern("src/**/*.ts", "src/c.ts"));
  assert.ok(!matchesPathPattern("src/*.ts", "src/a/c.ts"));

});

test("session: 現在のセッションの ID と、Claude Code の記録のディレクトリを環境変数から決める", (t) => {
  const claudeDir = join(temporaryDirectory(t), "claude");
  write(claudeDir, "projects/-home-user-repo/s-main.jsonl", "");
  write(claudeDir, "projects/readme.txt", "");
  assert.deepEqual(claudeProjectDirectories({ CLAUDE_CONFIG_DIR: claudeDir }), [join(claudeDir, "projects/-home-user-repo")]);
  assert.deepEqual(claudeProjectDirectories({ CLAUDE_CONFIG_DIR: join(claudeDir, "none") }), []);
  assert.equal(currentSessionId({ CLAUDE_CODE_SESSION_ID: "s-main" }), "s-main");
  assert.equal(currentSessionId({ CLAUDE_CODE_SESSION_ID: "" }), undefined);
  assert.equal(currentSessionId({}), undefined);
});
