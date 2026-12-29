import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { asksUser } from "../scripts/lib/steps/hook.mts";
import { cliInput, cliWith, repository, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";

// Stop フック（steps/hook.mts）と、作業単位の探索（steps/locate.mts。step where も使う）。題材はサイクルの手順（through）

const CYCLE = "docs/hikyaku/cycles/001-test";
const STORIES = `${CYCLE}/planning/user-stories.md`;
const DELTA = `${CYCLE}/design/design-delta.md`;
const STORIES_BODY = "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n";
const SESSION = "s-hook";

/** セッション SESSION として、任意のフェーズの手順を報告する。記録を探しに行く先は空の一時ディレクトリにする */
function reportAs(t: TestContext, directory: string, phase: string, step: string, ...extra: string[]): void {
  const env = { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: temporaryDirectory(t) };
  const operands = phase === "init" ? [phase, step] : [phase, step, "001"];
  const result = cliWith(directory, env, "step", "report", ...operands, ...extra);
  assert.equal(result.status, 0, result.stderr);
}

function report(t: TestContext, directory: string, step: string, ...extra: string[]): void {
  reportAs(t, directory, "through", step, ...extra);
}

/** サイクル 001 で、要件の合意（G1）の手前まで進めた状態（次の1手は gate） */
function atGate(t: TestContext): string {
  const directory = workspace(t, true);
  write(directory, STORIES, STORIES_BODY);
  report(t, directory, "stories", "--result", "done");
  return directory;
}

/** 要件に合意し、設計（design。run）の手前まで進めた状態 */
function designing(t: TestContext): string {
  const directory = atGate(t);
  report(t, directory, "G1", "--result", "approved", "--input", "OK");
  return directory;
}

function hook(directory: string, input: Record<string, unknown>): { decision?: string; reason?: string } | undefined {
  const result = cliInput(directory, JSON.stringify({ hook_event_name: "Stop", cwd: directory, ...input }), {}, "step", "hook", "stop");
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() === "" ? undefined : (JSON.parse(result.stdout) as { decision?: string; reason?: string });
}

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
}

test("step hook stop: 手順が run の途中なら、1回だけ止める", (t) => {
  const directory = designing(t);

  const blocked = hook(directory, { session_id: SESSION, stop_hook_active: false });
  assert.equal(blocked?.decision, "block");
  assert.match(blocked?.reason ?? "", /through through 001-test: 次は run design/);
  assert.match(blocked?.reason ?? "", /step next through 001-test/);

  assert.equal(hook(directory, { session_id: SESSION, stop_hook_active: true }), undefined, "同じターンの2回目は止めない");
});

test("step hook stop: 別のセッションと、セッションの無い入力と、Hikyaku を使っていないリポジトリでは止めない", (t) => {
  const directory = designing(t);
  assert.equal(hook(directory, { session_id: "other" }), undefined);
  assert.equal(hook(directory, {}), undefined);

  const plain = repository(t);
  assert.equal(hook(plain, { session_id: SESSION }), undefined);
});

test("step hook stop: ゲートで止まるのは止めない", (t) => {
  const directory = atGate(t);
  assert.equal(hook(directory, { session_id: SESSION }), undefined, "G1 は gate なので止まってよい");
  assert.equal(hook(directory, { session_id: SESSION, last_assistant_message: "続けます" }), undefined);
  report(t, directory, "G1", "--result", "approved", "--input", "OK");
  assert.equal(hook(directory, { session_id: SESSION, last_assistant_message: "続けます" })?.decision, "block", "承認のあとは run の途中");
});

test("step hook stop: 入力が壊れていても止めず、終了コードは 0", (t) => {
  const directory = designing(t);
  const result = cliInput(directory, "{not json", {}, "step", "hook", "stop");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /hikyaku step hook stop/);
});

test("step hook stop: 記録が壊れていて判定できなければ止めない", (t) => {
  const directory = designing(t);
  appendFileSync(join(directory, CYCLE, "progress.jsonl"), "{broken\n");
  const result = cliInput(directory, JSON.stringify({ hook_event_name: "Stop", cwd: directory, session_id: SESSION }), {}, "step", "hook", "stop");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("step where: 記録のある作業単位と、次の1手を並べる", (t) => {
  const directory = workspace(t, true);
  const empty = JSON.parse(succeeds(directory, "step", "where", "001", "--json"));
  assert.deepEqual(empty.units, []);

  write(directory, STORIES, STORIES_BODY);
  report(t, directory, "stories", "--result", "done");
  const output = JSON.parse(succeeds(directory, "step", "where", "001", "--json"));
  assert.equal(output.legacy, null);
  assert.equal(output.units.length, 1);
  assert.equal(output.units[0].directive.unit, "through");
  assert.equal(output.units[0].directive.skill, "through");
  assert.equal(output.units[0].directive.kind, "gate");
  assert.equal(output.units[0].directive.step, "G1");
  assert.match(output.units[0].next, /step next through 001-test$/);
  assert.match(succeeds(directory, "step", "where", "001"), /through +through +1\/7 +gate +G1（要件の合意）/);
});

test("step where: v2 で作成したサイクルは作業単位を読まずに案内する", (t) => {
  const directory = atGate(t);
  const path = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/\| \d+\.\d+\.\d+\S* +\|/, "| 2.9.2 |"));
  const output = JSON.parse(succeeds(directory, "step", "where", "001", "--json"));
  assert.match(output.legacy ?? "", /v2 のまま終えて/);
  assert.match(output.legacy ?? "", /v4 の手順では扱いません/);
  assert.deepEqual(output.units, []);
});

test("step where: 対象サイクルの作業単位だけを並べ、init は混ぜない", (t) => {
  const directory = atGate(t);
  reportAs(t, directory, "init", "cleanup", "--result", "done");
  const output = JSON.parse(succeeds(directory, "step", "where", "001", "--json"));
  assert.deepEqual(output.units.map((unit: { directive: { skill: string } }) => unit.directive.skill), ["through"]);
});

test("step hook stop: セッションが最後に記録した作業単位で判定する（init の途中なら init を示す）", (t) => {
  const directory = atGate(t);
  assert.equal(hook(directory, { session_id: SESSION }), undefined, "サイクルは gate で止まっている");
  reportAs(t, directory, "init", "cleanup", "--result", "done");
  const blocked = hook(directory, { session_id: SESSION });
  assert.equal(blocked?.decision, "block");
  assert.match(blocked?.reason ?? "", /init init: 次は run register/);
  assert.match(blocked?.reason ?? "", /step next init$/m);
});

test("step hook: cycle close のあとも、PR の公開を終えるまでサイクルの手順を探す", (t) => {
  const directory = designing(t);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, `base_branch = "main"\n${readFileSync(config, "utf8")}`);
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  write(directory, DELTA, "# 設計差分\n");
  report(t, directory, "design", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts");
  report(t, directory, "build", "--result", "done");
  report(t, directory, "candidates", "--result", "skipped", "--reason", "なし");
  write(directory, ".tmp/hikyaku-pr-through.md", "# x\n\n| 基準 | 確認 |\n|---|---|\n| US-1.1 | t |\n\nビルドの実行: Workflow（エージェント 3 体）\n");
  succeeds(directory, "cycle", "close", "001", "--summary", "テスト");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "work");

  // 終えたサイクルでも、pr が残っていれば Stop フックは止める
  const blocked = hook(directory, { session_id: SESSION });
  assert.equal(blocked?.decision, "block");
  assert.match(blocked?.reason ?? "", /through through 001-test: 次は run pr/);

  report(t, directory, "pr", "--result", "done");
  // PR の作成と公開（publish）が残っていれば、まだ止める
  assert.match(hook(directory, { session_id: SESSION })?.reason ?? "", /次は run publish/);
  report(t, directory, "publish", "--result", "done", "--pr", "https://github.com/o/r/pull/1");
  assert.equal(hook(directory, { session_id: SESSION }), undefined);
});

test("step hook stop: バックグラウンドの作業が残っているあいだは止めない", (t) => {
  const directory = designing(t);

  const waiting = [{ id: "a1", type: "subagent", status: "running", description: "code-explorer", agent_type: "code-explorer" }];
  assert.equal(hook(directory, { session_id: SESSION, background_tasks: waiting }), undefined, "完了の通知を待つのは正しい止まり方");
  assert.equal(hook(directory, { session_id: SESSION, background_tasks: [] })?.decision, "block", "空なら従来どおり");
  const finished = [{ id: "a1", type: "shell", status: "completed", description: "review" }];
  assert.equal(hook(directory, { session_id: SESSION, background_tasks: finished })?.decision, "block", "終わった作業だけなら従来どおり");
});

test("step hook stop: 以前の版の記録（セッションの切り替えの handover）が残っていても読め、引き止めは変わらない", (t) => {
  const directory = designing(t);
  assert.equal(hook(directory, { session_id: SESSION })?.decision, "block", "design の手前で終えようとすると引き止める");

  // handover はもう報告できない。以前の版が書いた記録は、完了にも失敗にも数えない
  const handover = { at: new Date().toISOString(), skill: "through", step: "design", result: "handover", reason: "見込みが上限を超える", session: SESSION };
  appendFileSync(join(directory, CYCLE, "progress.jsonl"), `${JSON.stringify(handover)}\n`);
  assert.match(hook(directory, { session_id: SESSION })?.reason ?? "", /次は run design/);
  // 別のセッションが続きを進めても、同じステップの途中として引き止める
  const env = { CLAUDE_CODE_SESSION_ID: "s-next", CLAUDE_CONFIG_DIR: temporaryDirectory(t) };
  assert.match(cliWith(directory, env, "step", "report", "through", "design", "001", "--result", "handover", "--reason", "x").stderr, /--result は/);
  assert.equal(cliWith(directory, env, "step", "report", "through", "design", "001", "--result", "failed", "--reason", "調査中").status, 0);
  assert.match(hook(directory, { session_id: "s-next" })?.reason ?? "", /次は run design/);
});

test("step hook stop: ユーザーへの問いで終えるなら引き止めず、問いでない報告は引き止める", (t) => {
  const directory = designing(t);
  const gate = '設計の前に確認します。\n\n<hikyaku-gate id="questions">\n境界値はどれですか？\n</hikyaku-gate>';
  for (const message of [gate, "境界値はどれにしますか？\n\n1. 含む\n2. 含まない", "上の表でよければ「OK」と返信してください。", "**どちらで進めますか？**"]) {
    assert.equal(hook(directory, { session_id: SESSION, last_assistant_message: message }), undefined, message);
  }
  const plain = hook(directory, { session_id: SESSION, last_assistant_message: "design-delta.md を書きました。" });
  assert.equal(plain?.decision, "block");
  assert.match(plain?.reason ?? "", /問いの全文を書いて/);
  assert.match(plain?.reason ?? "", /終える前に PushNotification（あれば）で、何を待っているかを1行で知らせてください/, "止まっても通知が出ないと、ユーザーが気づけない");
});

test("asksUser: 答えを待つと締めたメッセージは問いと読み、次に知らせるだけの報告は読まない", () => {
  assert.equal(asksUser("- a（推奨）: 進める\n\n「a」とだけ答えていただければ始めます。次にお声がけするのは、PR ができたときです。"), true);
  assert.equal(asksUser("2つのご回答をお待ちしています。"), true);
  assert.equal(asksUser("ご回答を記録し、続きを始めました。\n\n次は、PR ができたときにお知らせします。"), false);
});
