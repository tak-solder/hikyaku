import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { cli, cliWith, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";
import { buildMarksFile, buildTiming, formatDuration, parseLabel, recordsUnreadable, testSignatures } from "../scripts/lib/build-timing.mts";
import { readQuestions } from "../scripts/lib/question-answers.mts";

const RUN = "wf_aaaaaaaa-111";
const SESSION = "s1";
/** 2026-01-01T00:00:00Z からの秒 */
const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
const jsonl = (rows: object[]): string => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

const assistant = (seconds: number, request: string, context: number, ...content: object[]) => ({
  type: "assistant", timestamp: at(seconds), requestId: request,
  message: { role: "assistant", content, usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: context - 2, output_tokens: 10 } },
});
const use = (id: string, name: string, input: object = {}) => ({ type: "tool_use", id, name, input });
const result = (seconds: number, id: string, extra: object = {}) => ({ type: "user", timestamp: at(seconds), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, ...extra });
const prompt = (seconds: number) => ({ type: "user", timestamp: at(seconds), message: { role: "user", content: "指示" } });
const human = (seconds: number, text: string) => ({ type: "user", timestamp: at(seconds), origin: { kind: "human" }, message: { role: "user", content: text } });

/** Claude Code が残す記録を、一時ディレクトリに作る。実装 → 検証（止まる）→ ユーザーに尋ねて再開 → 直し → 検証 → レビュー */
function records(home: string, base: string): void {
  const args = { unit: "001-test", base, tests: "npm test && npx tsc --noEmit" };
  const project = "projects/-repo";
  const run = `${project}/${SESSION}/subagents/workflows/${RUN}`;
  write(home, `${project}/${SESSION}.jsonl`, jsonl([
    human(0, "進めて"),
    assistant(5, "m1", 1000, use("w1", "Workflow", { name: "hikyaku:build", args })),
    result(6, "w1", { toolUseResult: { status: "async_launched", runId: RUN } }),
    // 600 秒で止まる。メインが 60 秒処理して尋ね、ユーザーが 240 秒後に答え、30 秒処理して再開する
    assistant(660, "m2", 2000, { type: "text", text: "どちらにしますか？" }),
    human(900, "a で"),
    assistant(930, "m3", 3000, use("w2", "Workflow", { name: "hikyaku:build", resumeFromRunId: RUN, args: JSON.stringify(args) })),
    result(931, "w2", { toolUseResult: { status: "async_launched", runId: RUN } }),
  ]));
  // 再開のたびに上書きされるので、最後の起動の結果だけがある
  write(home, `${project}/${SESSION}/workflows/${RUN}.json`, JSON.stringify({ runId: RUN, timestamp: at(1300), args, startTime: Date.UTC(2026, 0, 1) + 931_000 }));
  write(home, `${run}/journal.jsonl`, jsonl([
    { type: "launched", inputSha256: "x" },
    { type: "started", key: "k1", agentId: "a1", label: "実装 B1", phase: "実装" },
    { type: "result", key: "k1", agentId: "a1", result: { files: ["src/secret-name.ts"], decisions: [] } },
    { type: "started", key: "k2", agentId: "a2", label: "検証 B1", phase: "検証" },
    { type: "started", key: "k3", agentId: "a3", label: "検証 B1:やり直し", phase: "検証" },
    { type: "result", key: "k3", agentId: "a3", result: { passed: false } },
    { type: "started", key: "k4", agentId: "a4", label: "直し B1", phase: "直し" },
    { type: "result", key: "k4", agentId: "a4", result: { files: [] } },
    { type: "started", key: "k5", agentId: "a5", label: "検証 B1", phase: "検証" },
    { type: "result", key: "k5", agentId: "a5", result: { passed: true } },
    { type: "started", key: "k6", agentId: "a6", label: "レビュー B1", phase: "レビュー" },
    { type: "result", key: "k6", agentId: "a6", result: { findings: [{ severity: "高", what: "本文は出さない" }, { severity: "低" }, { severity: "低" }], unmet: ["US-1.1 x"] } },
  ]));
  const agent = (id: string, rows: object[]) => write(home, `${run}/agent-${id}.jsonl`, jsonl([{ type: "user", timestamp: at(-100), message: { role: "user", content: "セッションの始まりの行" } }, ...rows]));
  // 実装: 10〜400 秒。50 秒で最初の書き込み、テスト 2 回（60 秒と 40 秒）、ほかのコマンド 1 回（20 秒）。文脈は 120k まで増え、圧縮で 40k に減る
  agent("a1", [
    prompt(10),
    assistant(30, "r1", 30_000, use("t1", "Read")),
    result(31, "t1"),
    assistant(60, "r2", 80_000, { type: "thinking" }),
    assistant(60, "r2", 80_000, use("t2", "Edit")),
    result(61, "t2"),
    assistant(100, "r3", 120_000, use("t3", "Bash", { command: "npm test -- tests/a.test.ts" })),
    result(160, "t3"),
    assistant(200, "r4", 40_000, use("t4", "Bash", { command: "cd pkg && npx tsc --noEmit" }), use("t5", "Bash", { command: "git status" })),
    result(240, "t4"),
    result(220, "t5"),
    assistant(400, "r5", 60_000, use("t6", "StructuredOutput")),
  ]);
  // 検証: 終わらず（result が無い）、その場でやり直す
  agent("a2", [prompt(405), assistant(420, "r1", 10_000, use("t1", "Bash", { command: "npm test && npx tsc --noEmit" }))]);
  agent("a3", [prompt(425), assistant(430, "r1", 10_000, use("t1", "Bash", { command: "npm test && npx tsc --noEmit" })), result(590, "t1"), assistant(600, "r2", 12_000, use("t2", "StructuredOutput"))]);
  // 再開のあと
  agent("a4", [prompt(940), assistant(1000, "r1", 50_000, use("t1", "Write")), result(1001, "t1"), assistant(1060, "r2", 55_000, use("t2", "StructuredOutput"))]);
  agent("a5", [prompt(1070), assistant(1075, "r1", 10_000, use("t1", "Bash", { command: "npm test && npx tsc --noEmit" })), result(1195, "t1"), assistant(1200, "r2", 12_000, use("t2", "StructuredOutput"))]);
  agent("a6", [prompt(1200), assistant(1300, "r1", 200_000, use("t1", "StructuredOutput"))]);
}

test("build timing: エージェントごとの所要・テストの時間・停止の内訳・指摘の数・文脈の実績を、実行の記録から導く", (t) => {
  const home = temporaryDirectory(t);
  records(home, "abc1234");
  const timing = buildTiming({ unit: "001-test", env: { CLAUDE_CONFIG_DIR: home }, hasCommit: (commit) => commit === "abc1234" });
  assert.ok(timing.readable && timing.source === "records");
  assert.deepEqual(timing.runs, [{ runId: RUN, session: SESSION, launches: 2 }]);
  assert.deepEqual(timing.agents.map((agent) => [agent.kind, agent.builds.join(), agent.nth, agent.retry, agent.finished, agent.durationMs / 1000]), [
    ["実装", "B1", 1, false, true, 390],
    ["検証", "B1", 1, false, false, 15],
    ["検証", "B1", 1, true, true, 175],
    ["直し", "B1", 1, false, true, 120],
    ["検証", "B1", 2, false, true, 130],
    ["レビュー", "B1", 1, false, true, 100],
  ]);
  const worker = timing.agents[0];
  assert.deepEqual([worker?.tests, worker?.commands, (worker?.restMs ?? 0) / 1000, worker?.firstWriteMs, worker?.turns, worker?.contextPeak, worker?.compactions],
    [{ count: 2, ms: 100_000 }, { count: 1, ms: 20_000 }, 270, 50_000, 5, 120_000, 1], "テストは全体のコマンドの各部分の先頭の2語で見分ける");
  assert.equal(timing.agents[3]?.firstWriteMs, 60_000, "直しの、最初の書き込みまでの時間");
  assert.deepEqual(timing.agents.map((agent) => agent.gapBeforeMs / 1000), [0, 5, 5, 0, 10, 0], "停止をはさんだところは、あいだの時間に数えない");
  assert.deepEqual(timing.stops, [{ at: at(600), totalMs: 340_000, userWaitMs: 240_000, mainMs: 100_000, asked: true }]);
  assert.deepEqual(timing.findings, [{ kind: "レビュー", builds: ["B1"], 高: 1, 中: 0, 低: 2, 未達: 1 }]);
  assert.deepEqual(timing.totals, { wallMs: 1_290_000, agentsMs: 930_000, stopsMs: 340_000, betweenMs: 20_000, testsMs: 380_000, testRuns: 4, unfinished: 1, retries: 1, compactions: 1, contextMax: 200_000 });
  const shown = JSON.stringify(timing);
  for (const secret of ["secret-name", "本文は出さない", "npm test", "git status", "どちらにしますか"]) assert.doesNotMatch(shown, new RegExp(secret), "コマンドの文字列・ファイルの名前・本文は出さない");
});

test("build timing: 別のリポジトリの実行・別の作業単位の実行は拾わず、見つからなければ読めないと返す", (t) => {
  const home = temporaryDirectory(t);
  records(home, "abc1234");
  const read = (unit: string, known: boolean, env: Record<string, string> = { CLAUDE_CONFIG_DIR: home }) => buildTiming({ unit, env, hasCommit: () => known });
  for (const timing of [read("001-test", false), read("002-other", true)]) {
    assert.ok(!timing.readable);
    assert.match(timing.reason, /ビルドの実行の記録が見つかりません/);
  }
  const none = read("001-test", true, { CLAUDE_CONFIG_DIR: temporaryDirectory(t) });
  assert.ok(!none.readable);
  assert.match(none.reason, /記録の置き場（projects\/）がありません/);
  // 記録の置き場にファイルではないものがあっても、落ちずに読めないと返す
  const odd = temporaryDirectory(t);
  records(odd, "abc1234");
  spawnSync("rm", [`${odd}/projects/-repo/${SESSION}/subagents/workflows/${RUN}/journal.jsonl`]);
  for (const id of ["a1", "a2", "a3", "a4", "a5", "a6"]) { spawnSync("rm", [`${odd}/projects/-repo/${SESSION}/subagents/workflows/${RUN}/agent-${id}.jsonl`]); spawnSync("mkdir", [`${odd}/projects/-repo/${SESSION}/subagents/workflows/${RUN}/agent-${id}.jsonl`]); }
  const broken = read("001-test", true, { CLAUDE_CONFIG_DIR: odd });
  assert.ok(!broken.readable);
  assert.match(broken.reason, /エージェントの記録を読めません/);
  // メインの記録が無くても、エージェントの所要は出す（停止は分けられない）
  write(home, `projects/-repo/${SESSION}.jsonl`, "");
  spawnSync("rm", [`${home}/projects/-repo/${SESSION}.jsonl`]);
  const partial = read("001-test", true);
  assert.ok(partial.readable);
  assert.equal(partial.stops, null);
  assert.match(partial.notices.join(), /停止の時間を分けられません/);
  assert.equal(partial.agents[3]?.gapBeforeMs, 340_000);
});

test("build timing: ラベルとテストのコマンドの見分け、所要の表示", () => {
  assert.deepEqual(parseLabel("実装の続き B2"), { kind: "実装の続き", builds: ["B2"], retry: false });
  assert.deepEqual(parseLabel("セキュリティ B1, B2:やり直し"), { kind: "セキュリティ", builds: ["B1", "B2"], retry: true });
  assert.deepEqual(parseLabel("2回目 B3"), { kind: "2回目", builds: ["B3"], retry: false });
  assert.equal(parseLabel("知らない").kind, "その他");
  assert.deepEqual(testSignatures(["CI=1 npm test && npx tsc --noEmit; (pnpm lint)", "npm test -- tests/api"]), ["npm test", "npx tsc", "pnpm lint"]);
  assert.deepEqual(testSignatures(["cd web && export CI=1 && npm test"]), ["npm test"], "場所を移る・環境を整えるだけの部分は目印にしない");
  assert.deepEqual([formatDuration(12_400), formatDuration(250_000), formatDuration(3_900_000)], ["12秒", "4分10秒", "1時間05分"]);
});

test("recordsUnreadable: いまのセッションの記録に時刻があれば読める", (t) => {
  const home = temporaryDirectory(t);
  assert.match(recordsUnreadable({}) ?? "", /CLAUDE_CODE_SESSION_ID/);
  assert.match(recordsUnreadable({ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s1" }) ?? "", /projects\/）が無い/);
  write(home, "projects/-repo/s2.jsonl", jsonl([prompt(0)]));
  assert.match(recordsUnreadable({ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s1" }) ?? "", /<session>\.jsonl）が見つからない/);
  write(home, "projects/-repo/s1.jsonl", jsonl([{ type: "user", message: {} }]));
  assert.match(recordsUnreadable({ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s1" }) ?? "", /時刻（timestamp）が無い/);
  assert.equal(recordsUnreadable({ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s2" }), undefined);
});

test("build timing（CLI）: 所要と、設計の見込みとの比較を出す。読めなければ終了コード 2 で、印があれば印から出す", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n");
  write(directory, `${cycle}/progress.jsonl`, `${JSON.stringify({ at: at(0), skill: "through", step: "design", result: "done", peak: 150_000 })}\n`);
  for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8", env: testEnvironment() }).stdout.trim();
  const home = temporaryDirectory(t);
  const env = { CLAUDE_CONFIG_DIR: home };

  const unreadable = cliWith(directory, env, "build", "timing", "through", "001");
  assert.equal(unreadable.status, 2);
  assert.match(unreadable.stdout, /実行の記録を読めません: Claude Code の記録の置き場（projects\/）がありません/);

  records(home, head);
  const shown = cliWith(directory, env, "build", "timing", "through", "001");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /作業単位: 001-test（実行 wf_aaaaaaaa-111・起動 2 回）/);
  assert.match(shown.stdout, /全体: 21分30秒（エージェントが動いていた 15分30秒 \/ 停止 5分40秒 \/ エージェントのあいだ 20秒）/);
  assert.match(shown.stdout, /テストのコマンド: 4 回・計 6分20秒　終わらなかった 1 体　やり直し 1 回　文脈の圧縮 1 回/);
  assert.match(shown.stdout, /文脈: 設計の見込み 150k \/ 上限 600k \/ 実績の最大 200k（レビュー B1）/);
  assert.match(shown.stdout, /- 実装 B1: 6分30秒 \/ テスト 2 回 1分40秒 \/ ほかのコマンド 1 回 20秒 \/ 残り 4分30秒 \/ 最初の書き込みまで 50秒 \/ 文脈 120k \/ 圧縮 1 回/);
  assert.match(shown.stdout, /- 検証 B1（2回目）: 2分10秒[^\n]*前のエージェントから 10秒/);
  assert.match(shown.stdout, /- 検証 B1: 15秒[^\n]*終わらなかった/);
  assert.match(shown.stdout, /停止（[^\n]*\n- 1: 5分40秒（ユーザーの答えを待った 4分00秒 \/ メインが処理した 1分40秒）/);
  assert.match(shown.stdout, /指摘の数（重要度ごと）\n- レビュー B1: 高 1 \/ 中 0 \/ 低 2 \/ 未達の基準 1/);
  const json = JSON.parse(cliWith(directory, env, "build", "timing", "through", "001", "--json").stdout) as { context: { estimate: number; limit: number; max: number } };
  assert.deepEqual(json.context, { estimate: 150_000, limit: 600_000, max: 200_000 });
  assert.equal(cliWith(directory, env, "build", "timing", "through", "001", "--session", "other").status, 2, "--session で読む記録を絞る");
  assert.equal(cliWith(directory, env, "build", "timing", "through", "001", "--run", RUN).status, 0);

  // 印: エージェントが実行する。時刻は CLI が付け、.tmp/ に足す（コミットの対象にしない）
  const mark = (label: string, edge: string, ...extra: string[]) => cli(directory, "build", "timing", "through", "001", "--mark", label, "--edge", edge, ...extra);
  assert.match(mark("実装 B1", "middle").stderr, /--edge は start か end/);
  assert.equal(mark("実装 B1", "start", "--dry-run").status, 0);
  assert.equal(cli(directory, "build", "timing", "through", "001").status, 2, "--dry-run は書かない");
  // 検証は、終わらなかった1体目のあとにやり直している。終わりの印は、直近の start と組にする
  for (const [label, edge] of [["実装 B1", "start"], ["実装 B1", "end"], ["検証 B1", "start"], ["検証 B1", "start"], ["検証 B1", "end"]]) succeeds(directory, "build", "timing", "through", "001", "--mark", label as string, "--edge", edge as string);
  const marks = succeeds(directory, "build", "timing", "through", "001");
  assert.match(marks, /作業単位: 001-test（印から）[\s\S]*- 実装 B1: \d+秒\n- 検証 B1: 終わりの印が無い\n- 検証 B1（2回目）: \d+秒[\s\S]*注意: 実行の記録を読めないので、エージェントが記録した開始と終了の印から導いています/);
  assert.doesNotMatch(spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: directory, encoding: "utf8", env: testEnvironment() }).stdout, /\.tmp/);
  assert.equal(buildMarksFile("001-test"), ".tmp/hikyaku-build-marks-001-test.jsonl");
});

test("readQuestions: ユーザーの答えと AI の答えを読み分け、両方あればユーザーの答えを採る", () => {
  const found = readQuestions("### Q1: a\n**回答**: はい\n\n### Q2: b\n**AI の答え**: 新しい順\n- チケットにある\n**失うもの**: なし\n\n### Q3: c\n**AIの答え**: 省く\n**失うもの**: 残る\n\n### Q4: d\n**AI の答え**: 省く\n**回答**: 省かない\n\n### Q5: e\n**回答**: （未回答）\n");
  assert.deepEqual(found.map((question) => [question.id, question.by, question.answer, question.loses]), [
    ["Q1", "user", "はい", undefined],
    ["Q2", "ai", "新しい順\n- チケットにある", undefined],
    ["Q3", "ai", "省く", "残る"],
    ["Q4", "user", "省かない", undefined],
  ]);
});
