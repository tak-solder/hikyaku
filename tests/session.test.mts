import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { classifyPath, DEFAULT_DIFF_EXCLUDE, DEFAULT_DIFF_TESTS, matchesPathPattern, parseSplitCount, renderDiffMarkdown, summarizeDiff } from "../scripts/lib/diff-stats.mts";
import {
  collectBranchSessions,
  encodeProjectPath,
  measureCurrent,
  parseClaudeTranscript,
  renderSessionMarkdown,
  selectMain,
  type SessionMeasure,
} from "../scripts/lib/session.mts";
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

test("session: 本体はそのブランチでの呼び出しが最も多いセッション。表は計測不可も同じ形で出す", () => {
  const base = parseClaudeTranscript(jsonl([assistant("a", 50_000)]), "/tmp/a.jsonl") as SessionMeasure;
  const candidates = [
    { measure: { ...base, path: "/tmp/long.jsonl", calls: 500 }, branchCalls: 3, current: false },
    { measure: { ...base, path: "/tmp/builder.jsonl", calls: 120 }, branchCalls: 110, current: false },
    { measure: { ...base, path: "/tmp/review.jsonl", calls: 20 }, branchCalls: 20, current: true },
  ];
  assert.equal(selectMain(candidates)?.measure.path, "/tmp/builder.jsonl");
  assert.equal(selectMain([]), undefined);

  const measured = renderSessionMarkdown({ measure: { ...base, peak: 312_400 }, reason: undefined, hikyakuVersion: "2.9.0", note: "本体" });
  assert.match(measured, /^\| 計測項目 \| 値 \|/);
  assert.match(measured, /\| ピーク \| 312,400 \|/);
  assert.match(measured, /\| Hikyaku \| 2\.9\.0 \|/);
  assert.doesNotMatch(measured, /ウィンドウ/, "ウィンドウの行はもう書かない");
  const missing = renderSessionMarkdown({ measure: undefined, reason: "記録が無い", hikyakuVersion: undefined, note: undefined });
  assert.match(missing, /\| ピーク \| 計測不可（記録が無い） \|/);
  assert.equal(missing.split("\n").length, measured.split("\n").length);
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

  const stats = summarizeDiff(
    [
      { path: "src/a.ts", added: 100, deleted: 5, isNew: true },
      { path: "src/b.ts", added: 20, deleted: 10, isNew: false },
      { path: "tests/a.test.ts", added: 60, deleted: 0, isNew: true },
      { path: "pnpm-lock.yaml", added: 4000, deleted: 300, isNew: false },
      { path: "assets/logo.png", added: undefined, deleted: undefined, isNew: true },
    ],
    patterns,
  );
  assert.equal(stats.addedLines, 180);
  assert.equal(stats.implementationLines, 120);
  assert.equal(stats.testLines, 60);
  assert.equal(stats.newFiles, 3);
  assert.equal(stats.implementationNewFiles, 2);
  assert.equal(stats.testNewFiles, 1);
  assert.equal(stats.changedFiles, 4);
  assert.equal(stats.deletedLines, 15);
  assert.equal(stats.binaryFiles, 1);
  assert.deepEqual(stats.generatedPaths, ["pnpm-lock.yaml"]);
  assert.equal(stats.generatedLines, 4000);

  const markdown = renderDiffMarkdown(stats);
  assert.match(markdown, /\| 追加行数 \| 180（実装 120 \/ テスト 60） \|/);
  assert.deepEqual(parseSplitCount("1,180（実装 1,120 / テスト 60）"), { total: 1180, implementation: 1120, tests: 60 });
  assert.match(renderDiffMarkdown(undefined, "起点が無い"), /計測不可（起点が無い）/);
});

test("session: 現在のセッションは最後の呼び出しのコンテキストを測り、読めなければ推測せず理由を返す", (t) => {
  const repo = temporaryDirectory(t);
  const claudeDir = join(temporaryDirectory(t), "claude");
  const env = { CLAUDE_CONFIG_DIR: claudeDir };
  const project = `projects/${encodeProjectPath(repo)}`;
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

test("session: ブランチのセッションは、リポジトリの作業ツリー（worktree を含む）の記録だけから集める", (t) => {
  const repo = temporaryDirectory(t);
  const claudeDir = join(temporaryDirectory(t), "claude");
  const env = { CLAUDE_CONFIG_DIR: claudeDir };
  const scope = { roots: [repo] };
  const branch = "hikyaku/001-test/build-01";
  assert.deepEqual(collectBranchSessions(env, scope, branch), []);

  const project = `projects/${encodeProjectPath(repo)}`;
  const withCwd = (line: ReturnType<typeof assistant>) => ({ ...line, cwd: repo });
  write(claudeDir, `${project}/builder.jsonl`, jsonl([
    withCwd(assistant("b0", 44_000, { branch: "main" })),
    ...[1, 2, 3, 4].map((n) => withCwd(assistant(`b${n}`, 100_000 * n))),
  ]).replaceAll('"s-main"', '"builder"'));
  write(claudeDir, `${project}/review.jsonl`, jsonl([1, 2].map((n) => withCwd(assistant(`r${n}`, 30_000 * n)))).replaceAll('"s-main"', '"review"'));
  // そのブランチでの呼び出しが無いセッションは集めない
  write(claudeDir, `${project}/elsewhere.jsonl`, jsonl([withCwd(assistant("e1", 20_000, { branch: "main" }))]).replaceAll('"s-main"', '"elsewhere"'));
  // サブエージェントの記録（<session>/subagents/）は読まない
  write(claudeDir, `${project}/builder/subagents/agent.jsonl`, jsonl([withCwd(assistant("a1", 900_000))]).replaceAll('"s-main"', '"agent"'));
  // worktree（メインの作業ツリーの配下）のディレクトリも拾う
  write(claudeDir, `${project}--claude-worktrees-x/other.jsonl`, jsonl([{ ...assistant("o1", 10_000), cwd: `${repo}/.claude/worktrees/x` }]).replaceAll('"s-main"', '"other"'));
  // 別のリポジトリの同名ブランチは数えない（ディレクトリ名が前方一致しても、cwd が外なら外す）
  write(claudeDir, "projects/-elsewhere/foreign.jsonl", jsonl([1, 2, 3, 4, 5, 6].map((n) => ({ ...assistant(`f${n}`, 10_000), cwd: "/elsewhere" }))));
  write(claudeDir, `${project}-sibling/sibling.jsonl`, jsonl([{ ...assistant("x1", 10_000), cwd: `${repo}-sibling` }]).replaceAll('"s-main"', '"sibling"'));

  const sessions = collectBranchSessions(env, scope, branch);
  assert.deepEqual(sessions.map((measure) => measure.sessionId).sort(), ["builder", "other", "review"]);

  const main = selectMain(sessions.map((measure) => ({ measure, branchCalls: measure.callsByBranch[branch] ?? 0, current: false })));
  assert.equal(main?.measure.sessionId, "builder");
  assert.equal(main?.measure.peak, 400_000);
  assert.equal(main?.measure.first, 44_000);
  assert.equal(main?.measure.calls, 5);
});
