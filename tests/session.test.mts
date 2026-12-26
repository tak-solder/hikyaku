import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { classifyPath, DEFAULT_DIFF_EXCLUDE, DEFAULT_DIFF_TESTS, matchesPathPattern } from "../scripts/lib/diff-stats.mts";
import { measureCurrent, parseClaudeTranscript } from "../scripts/lib/session.mts";
import { temporaryDirectory, write } from "./helpers.mts";

const jsonl = (lines: unknown[]): string => `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;

function assistant(id: string, context: number, options: { output?: number; branch?: string; sidechain?: boolean; model?: string } = {}) {
  return {
    type: "assistant",
    sessionId: "s-main",
    cwd: "/repo",
    version: "2.1.300",
    entrypoint: "cli",
    gitBranch: options.branch ?? "hikyaku/001-test/build-01",
    isSidechain: options.sidechain ?? false,
    timestamp: `2026-10-18T00:00:${String(context % 60).padStart(2, "0")}Z`,
    message: {
      id,
      model: options.model ?? "claude-opus-5-5",
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: context - 1010,
        cache_read_input_tokens: 1000,
        output_tokens: options.output ?? 100,
      },
    },
  };
}

test("session: Claude Code は message.id で重複を除き、サイドチェーンと合成メッセージを数えない", () => {
  const text = jsonl([
    { type: "user", sessionId: "s-main", cwd: "/repo", gitBranch: "main" },
    assistant("m1", 45_000, { branch: "main", output: 10 }),
    assistant("m1", 45_000, { branch: "main", output: 30 }),
    assistant("side", 900_000, { sidechain: true }),
    { ...assistant("synthetic", 0), message: { id: "x", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } } },
    assistant("m2", 120_000),
    { type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "manual", preTokens: 120_000 } },
    { type: "user", isCompactSummary: true, message: { content: "要約" } },
    assistant("m3", 60_000, { model: "claude-sonnet-5-5" }),
    "not json",
  ]).replace('"not json"', "{壊れた行");
  const measure = parseClaudeTranscript(text, "/tmp/s-main.jsonl");
  assert.ok(measure);
  assert.equal(measure.calls, 3);
  assert.equal(measure.peak, 120_000);
  assert.equal(measure.first, 45_000);
  assert.equal(measure.latest, 60_000);
  assert.equal(measure.outputTokens, 30 + 100 + 100);
  assert.equal(measure.compactions, 1);
  assert.equal(measure.model, "claude-opus-5-5");
  assert.deepEqual(measure.models, ["claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(measure.callsByBranch, { main: 1, "hikyaku/001-test/build-01": 2 });
  assert.equal(measure.hostVersion, "2.1.300");
  assert.equal(parseClaudeTranscript(jsonl([{ type: "user" }]), "/tmp/empty.jsonl"), undefined);
});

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

test("session: 現在のセッションは最後の呼び出しのコンテキストを測り、読めなければ推測せず理由を返す", (t) => {
  const claudeDir = join(temporaryDirectory(t), "claude");
  const env = { CLAUDE_CONFIG_DIR: claudeDir };
  // Claude Code は、作業ディレクトリのパスを変換した名前のディレクトリに記録を置く
  const project = "projects/-home-user-repo";
  write(claudeDir, `${project}/s-main.jsonl`, jsonl([assistant("m1", 45_000), assistant("m2", 90_000), assistant("m3", 60_000)]));
  write(claudeDir, `${project}/s-empty.jsonl`, jsonl([{ type: "user", sessionId: "s-empty" }]));

  assert.deepEqual(measureCurrent({ ...env, CLAUDE_CODE_SESSION_ID: "s-main" }), {
    sessionId: "s-main", tokens: 60_000, model: "claude-opus-5-5", reason: undefined,
  });

  const unset = measureCurrent(env);
  assert.equal(unset.sessionId, undefined);
  assert.equal(unset.tokens, undefined);
  assert.match(unset.reason ?? "", /CLAUDE_CODE_SESSION_ID/);

  const missing = measureCurrent({ ...env, CLAUDE_CODE_SESSION_ID: "s-none" });
  assert.equal(missing.sessionId, "s-none");
  assert.equal(missing.tokens, undefined);
  assert.match(missing.reason ?? "", /トランスクリプトが見つかりません.*s-none\.jsonl/);

  const empty = measureCurrent({ ...env, CLAUDE_CODE_SESSION_ID: "s-empty" });
  assert.equal(empty.tokens, undefined);
  assert.match(empty.reason ?? "", /API 呼び出しの記録がまだありません/);
});
