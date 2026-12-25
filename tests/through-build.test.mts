import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { cli, succeeds, testEnvironment, workspace, write } from "./helpers.mts";
import { estimateAgents, parseBuilds, planWaves, type BuildInput } from "../scripts/lib/through-build.mts";

const SOURCE = readFileSync(fileURLToPath(new URL("../workflows/build.js", import.meta.url)), "utf8");

interface Call { prompt: string; label: string; agentType?: string | undefined; effort?: string | undefined; schema: { required: string[] } }
interface Stop { build: string; answerKey: string | null; reason: string }
interface Result { finished: boolean; agents: number; stops: Stop[]; builds: { id: string; status: string; files: string[]; openFindings: string[]; deviations: string[] }[] }
type Reply = (call: Call) => unknown;

const work = (extra: object = {}) => ({ summary: "", files: ["src/a.ts"], criteria: [{ id: "US-1.1", verifiedBy: "t" }], deviations: [], rejected: [], decisions: [], ...extra });
const passed = (extra: object = {}) => ({ commit: "c1", passed: true, failure: "", securityRequired: false, securityEvidence: "[]", ...extra });
const review = (...severities: string[]) => ({ findings: severities.map((severity) => ({ severity, confidence: "高", where: "src/a.ts:1", what: `指摘${severity}`, evidence: "e", fix: "f" })), unmet: [] });
const decision = { what: "w", tried: "t", options: "o", recommendation: "r" };

const standard: Reply = (call) => (call.label.startsWith("検証") ? passed() : /レビュー|2回目|セキュリティ/.test(call.label) ? review() : work());

/** Workflow の実行環境を真似る。返り値はスキーマの必須の欄をすべて持つこと（実物は持たない返答を通さない） */
async function workflow(args: unknown, reply: Reply): Promise<{ result: Result; calls: Call[] }> {
  const calls: Call[] = [];
  const agent = async (prompt: string, options: Omit<Call, "prompt">) => {
    const call = { prompt, ...options };
    calls.push(call);
    const value = reply(call) as Record<string, unknown> | null;
    if (value !== null) for (const key of call.schema.required) assert.ok(key in value, `${call.label}: ${key}`);
    return value;
  };
  const parallel = (tasks: (() => Promise<unknown>)[]) => Promise.all(tasks.map((task) => task()));
  const body = SOURCE.replace("export const meta", "const meta");
  const start = Object.getPrototypeOf(async () => {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<Result>;
  const result = await new start("agent", "parallel", "phase", "log", "args", body)(agent, parallel, () => {}, () => {}, args);
  return { result, calls };
}

const build = (id: string, extra: object = {}) => ({ id, goal: `g${id}`, criteria: ["US-1.1"], dependsOn: [], scope: [`src/${id}/**`], ...extra });
const input = (extra: Partial<BuildInput> = {}): BuildInput => ({
  cycle: "001-test", cli: "HK", base: "c0", tests: "npm test", docs: { stories: "s.md", design: ["d.md"], rules: [] }, builds: [build("B1")], waves: [["B1"]], ...extra,
});
const labels = (calls: Call[]) => calls.map((call) => call.label);

test("build workflow: 指摘が無ければ 実装 → 検証 → レビュー の3体で終わる", async () => {
  const { result, calls } = await workflow(input(), standard);
  assert.deepEqual(labels(calls), ["実装 B1", "検証 B1", "レビュー B1"]);
  assert.deepEqual([result.finished, result.agents, result.builds[0]?.status], [true, 3, "終えた"]);
  assert.deepEqual(calls.map((call) => call.agentType), ["hikyaku:build-worker", undefined, "hikyaku:change-reviewer"]);
  assert.match(calls[1]?.prompt ?? "", /npm test[\s\S]*diff facts through 001-test --since c0 --format security/);
  assert.match(calls[2]?.prompt ?? "", /git diff c0[\s\S]*セキュリティ: 含める/);
});

test("build workflow: 判定が当たれば専任を並行に足し、中だけなら直して2回目は行わない。低は直さず返す", async () => {
  const { result, calls } = await workflow(input(), (call) =>
    call.label.startsWith("検証") ? passed({ securityRequired: true }) : call.label.startsWith("レビュー") ? review("中", "低") : standard(call));
  assert.deepEqual(labels(calls), ["実装 B1", "検証 B1", "レビュー B1", "セキュリティ B1", "直し B1"]);
  assert.match(calls[2]?.prompt ?? "", /専任が見る/);
  assert.match(calls[4]?.prompt ?? "", /指摘中/);
  assert.doesNotMatch(calls[4]?.prompt ?? "", /指摘低/);
  assert.match(result.builds[0]?.openFindings.join() ?? "", /指摘低/);
});

test("build workflow: 高があれば直しの差分だけを2回目に見せ、まだ残れば3回目に進まず止まる。答えで終える", async () => {
  const reply: Reply = (call) => (/^(レビュー|2回目)/.test(call.label) ? review("高") : standard(call));
  const first = await workflow(input(), reply);
  assert.deepEqual(labels(first.calls), ["実装 B1", "検証 B1", "レビュー B1", "直し B1", "2回目 B1"]);
  assert.match(first.calls[4]?.prompt ?? "", /git diff c1 -- 'src\/a\.ts'/);
  assert.equal(first.result.finished, false);
  assert.equal(first.result.stops[0]?.answerKey, "B1:レビュー");

  const accepted = await workflow({ ...input(), answers: { "B1:レビュー": { action: "accept", text: "受け入れる" } } }, reply);
  assert.equal(accepted.result.finished, true);
  assert.deepEqual(accepted.calls, first.calls, "再開しても、終わったエージェントの指示は変わらない");
  const fixed = await workflow({ ...input(), answers: { "B1:レビュー": { action: "fix", text: "こう直す" } } }, reply);
  assert.deepEqual(labels(fixed.calls).slice(5), ["直し B1"]);
  assert.deepEqual(fixed.calls.slice(0, 5), first.calls);
});

test("build workflow: 実装が判断を求めたら段の終わりで止まり、答えを渡すと続きだけを始める", async () => {
  const two = input({ builds: [build("B1"), build("B2"), build("B3", { dependsOn: ["B1"] })], waves: [["B1", "B2"], ["B3"]] });
  const reply: Reply = (call) => (call.label === "実装 B1" ? work({ decisions: [decision] }) : standard(call));
  const first = await workflow(two, reply);
  assert.deepEqual(labels(first.calls), ["実装 B1", "実装 B2"], "並行のビルドは終わりまで進め、後の段は始めない");
  assert.deepEqual(first.result.stops.map((stop) => stop.answerKey), ["B1:実装:1"]);
  const resumed = await workflow({ ...two, answers: { "B1:実装:1": { action: "fix", text: "案 b" } } }, reply);
  assert.deepEqual(resumed.calls.slice(0, 2), first.calls);
  assert.deepEqual(labels(resumed.calls).slice(2), ["実装の続き B1", "検証 B1, B2", "レビュー B1", "レビュー B2", "実装 B3", "検証 B3", "レビュー B3"]);
  assert.match(resumed.calls[2]?.prompt ?? "", /案 b/);
  assert.match(resumed.calls.at(-2)?.prompt ?? "", /--since c1/, "後の段は、前の段のコミットからの差分を見る");
  assert.equal(resumed.result.finished, true);
});

test("build workflow: 検証が落ちたら1回直し、まだ落ちれば止まる。終わらなかったエージェントは黙って飛ばさない", async () => {
  const failing = await workflow(input(), (call) => (call.label.startsWith("検証") ? passed({ passed: false, failure: "x 失敗" }) : standard(call)));
  assert.deepEqual(labels(failing.calls), ["実装 B1", "検証 B1", "直し B1", "検証 B1"]);
  assert.equal(failing.result.stops[0]?.answerKey, "B1:検証");
  const dead = await workflow(input(), (call) => (call.label.startsWith("レビュー") ? null : standard(call)));
  assert.deepEqual([dead.result.finished, dead.result.stops[0]?.answerKey], [false, null]);
});

test("build workflow: meta は値だけで、使えない API を使わない", () => {
  assert.doesNotMatch(SOURCE, /Date\.now|Math\.random|new Date\(|import\(|require\(|^import /m);
  assert.match(SOURCE, /^export const meta = \{/);
});

test("planWaves: 依存と触るファイルの重なりで段を分ける", () => {
  const plan = (builds: object[]) => planWaves(builds as Parameters<typeof planWaves>[0], ["src/B1/a.ts", "src/B2/a.ts"]);
  assert.deepEqual(plan([build("B1"), build("B2"), build("B3", { dependsOn: ["B1"] })]).waves, [["B1", "B2"], ["B3"]]);
  const shared = plan([build("B1"), build("B2", { scope: ["src/**"] })]);
  assert.deepEqual(shared.waves, [["B1"], ["B2"]]);
  assert.match(shared.notices.join(), /B1 と B2/);
  assert.throws(() => plan([build("B1", { dependsOn: ["B2"] }), build("B2", { dependsOn: ["B1"] })]), /循環/);
  assert.throws(() => plan([build("B1", { dependsOn: ["B9"] })]), /B9/);
  assert.deepEqual(estimateAgents([["B1"]], false), { usual: 3, most: 6 });
});

test("parseBuilds: 決まった形の行を読み、崩れた行はエラーにする", () => {
  const builds = parseBuilds("## ビルド\n\n- B1: 取り込み（基準: US-1.1, US-1.2 / 依存: なし / 触る: `src/{a,b}/**`, tests/a/**）\n");
  assert.deepEqual(builds, [{ id: "B1", goal: "取り込み", criteria: ["US-1.1", "US-1.2"], dependsOn: [], scope: ["src/{a,b}/**", "tests/a/**"] }]);
  assert.throws(() => parseBuilds("## ビルド\n- B1: 取り込み\n"), /読めません/);
  assert.deepEqual(parseBuilds("## ビルド\n\n1つ\n"), []);
});

test("through input: 設計から Workflow の入力を作り、割り当ての漏れを拒む", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n- [ ] US-1.2: b（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n");
  for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0);
  const make = () => JSON.parse(succeeds(directory, "through", "input", "001", "--tests", "npm test", "--json")) as { args: BuildInput; confirm: boolean };
  const one = make();
  assert.deepEqual(one.args.waves, [["B1"]]);
  assert.deepEqual(one.args.builds[0]?.criteria, ["US-1.1", "US-1.2"]);
  assert.match(one.args.base, /^[0-9a-f]{40}$/);
  assert.equal(one.confirm, false);
  assert.match(cli(directory, "through", "input", "001").stderr, /--tests/);
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n\n## ビルド\n\n- B1: a（基準: US-1.1 / 依存: なし / 触る: src/a.ts）\n");
  assert.match(cli(directory, "through", "input", "001", "--tests", "t").stderr, /割り当てられていない.*US-1\.2/);
  const security = JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--since", "HEAD", "--format", "security")) as { required: boolean };
  assert.equal(security.required, false);
  assert.ok(join(directory, cycle));
});
