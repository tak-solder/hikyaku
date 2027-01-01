import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { cli, cliInput, cliWith, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";
import { CRITERIA_BEGIN, CRITERIA_END, replaceGenerated } from "../scripts/commands/pr-body.mts";
import { fallbackSteps } from "../scripts/lib/build-fallback.mts";
import { AI_ANSWERS_KEY, CONSENT_PLACES, compactAnswers } from "../scripts/lib/build-run.mts";
import { isUnmet } from "../scripts/lib/criteria-record.mts";
import { draftTableProblem } from "../scripts/lib/through.mts";
import { estimateAgents, parseBuilds, planWaves, wholeInParallel, type BuildInput } from "../scripts/lib/through-build.mts";

const SOURCE = readFileSync(fileURLToPath(new URL("../workflows/build.js", import.meta.url)), "utf8");

interface Call { prompt: string; label: string; agentType?: string | undefined; effort?: string | undefined; schema: { required: string[] } }
interface Stop { build: string; answerKey: string | null; reason: string }
interface Result { started: boolean; finished: boolean; reason?: string; next: string; agents: number; stops: Stop[]; status: Record<string, string>; remarks: string[] }
type Reply = (call: Call) => unknown;

const work = (extra: object = {}) => ({ files: ["src/a.ts"], decisions: [], unfixed: [], ...extra });
const passed = (extra: object = {}) => ({ commit: "c1c1c1c", passed: true, failure: "", securityRequired: false, securityEvidence: "[]", ...extra });
const review = (...severities: string[]) => ({ findings: severities.map((severity) => ({ severity, confidence: "高", where: "src/a.ts:1", what: `指摘${severity}`, evidence: "e", fix: "f", userRisk: false, consent: "" })), unmet: [] });
const decision = { what: "w", tried: "t", options: "o", recommendation: "r" };

const standard: Reply = (call) => (call.label.startsWith("検証") ? passed() : /レビュー|2回目|セキュリティ/.test(call.label) ? review() : work());

/** Workflow の実行環境を真似る。返り値はスキーマの必須の欄をすべて持つこと（実物は持たない返答を通さない） */
async function workflow(args: unknown, reply: Reply): Promise<{ result: Result; calls: Call[]; logs: string[] }> {
  const calls: Call[] = [];
  const logs: string[] = [];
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
  const result = await new start("agent", "parallel", "phase", "log", "args", body)(agent, parallel, () => {}, (line: string) => logs.push(line), args);
  return { result, calls, logs };
}

const build = (id: string, extra: object = {}) => ({ id, goal: `g${id}`, criteria: ["US-1.1"], dependsOn: [], scope: [`src/${id}/**`], ...extra });
const input = (extra: Partial<BuildInput> = {}): BuildInput => ({
  unit: "001-test", answersFile: ".tmp/answers.json", commands: { criteria: "HK build criteria through 001-test", facts: "HK diff facts through 001-test", check: "HK build check through 001-test" }, base: "c0c0c0c", tests: "npm test", docs: { stories: "s.md", design: ["d.md"], rules: [] }, builds: [build("B1")], waves: [["B1"]], ...extra,
});
const labels = (calls: Call[]) => calls.map((call) => call.label);
/** サイクルの入力（questions.md がある）。既定の input() の s.md は、patch と同じく questions.md が無い */
const stories = { stories: "c/planning/user-stories.md", design: [], rules: [] };

test("build workflow: 指摘が無ければ 実装 → 検証 → レビュー の3体で終わる", async () => {
  const { result, calls } = await workflow(input(), standard);
  assert.deepEqual(labels(calls), ["実装 B1", "検証 B1", "レビュー B1"]);
  assert.deepEqual([result.finished, result.agents, result.status["B1"]], [true, 3, "終えた"]);
  assert.deepEqual(calls.map((call) => call.agentType), ["hikyaku:build-worker", "hikyaku:build-checker", "hikyaku:change-reviewer"]);
  assert.match(calls[1]?.prompt ?? "", /1回だけ実行し[^\n]*\nprintf '%s\\n' 'src\/a\.ts' \| HK build check through 001-test --build B1 --since c0c0c0c --message '001-test のビルド（B1）' --tests 'npm test'$/, "コミット・全体のテスト・基準の検査・セキュリティの判定を、1つのコマンドで");
  assert.match(calls[2]?.prompt ?? "", /git diff -W c0c0c0c[\s\S]*セキュリティ: 含める/);
});

test("build workflow: 判定が当たれば専任を並行に足し、低も一緒に直させて検証を通し、高が無ければ2回目は行わない", async () => {
  const { result, calls } = await workflow(input(), (call) =>
    call.label.startsWith("検証") ? passed({ securityRequired: true }) : call.label.startsWith("レビュー") ? review("中", "低") : standard(call));
  assert.deepEqual(labels(calls), ["実装 B1", "検証 B1", "レビュー B1", "セキュリティ B1", "直し B1", "検証 B1"]);
  assert.match(calls[2]?.prompt ?? "", /専任が見る/);
  assert.match(calls[4]?.prompt ?? "", /F1 .*指摘中[\s\S]*F2 .*指摘低/);
  assert.match(calls[5]?.prompt ?? "", /build check [^\n]*--since c1c1c1c [^\n]*--tests 'npm test'/, "直しの差分も検証を通す");
  assert.deepEqual(result.remarks, []);
});

test("build workflow: 高があれば直しの差分だけを2回目に見せ、まだ残れば3回目に進まず止まる。答えで終える", async () => {
  const reply: Reply = (call) => (/^(レビュー|2回目)/.test(call.label) ? review("高") : standard(call));
  const first = await workflow(input(), reply);
  assert.deepEqual(labels(first.calls), ["実装 B1", "検証 B1", "レビュー B1", "直し B1", "検証 B1", "2回目 B1"]);
  assert.match(first.calls[5]?.prompt ?? "", /git diff -W c1c1c1c -- 'src\/a\.ts'/);
  assert.equal(first.result.finished, false);
  assert.equal(first.result.stops[0]?.answerKey, "B1:レビュー");

  const accepted = await workflow({ ...input(), answers: { "B1:レビュー": "accept" } }, reply);
  assert.equal(accepted.result.finished, true);
  assert.deepEqual(accepted.calls, first.calls, "再開しても、終わったエージェントの指示は変わらない");
  const fixed = await workflow({ ...input(), answers: { "B1:レビュー": "fix" } }, reply);
  assert.deepEqual(labels(fixed.calls).slice(6), ["直し B1", "検証 B1"]);
  assert.deepEqual(fixed.calls.slice(0, 6), first.calls);
});

test("build workflow: 実装が判断を求めたら段の終わりで止まり、答えを渡すと続きだけを始める", async () => {
  const two = input({ builds: [build("B1"), build("B2"), build("B3", { dependsOn: ["B1"] })], waves: [["B1", "B2"], ["B3"]] });
  const reply: Reply = (call) => (call.label === "実装 B1" ? work({ decisions: [decision] }) : standard(call));
  const first = await workflow(two, reply);
  assert.deepEqual(labels(first.calls), ["実装 B1", "実装 B2"], "並行のビルドは終わりまで進め、後の段は始めない");
  assert.deepEqual(first.result.stops.map((stop) => stop.answerKey), ["B1:実装:1"]);
  const resumed = await workflow({ ...two, answers: { "B1:実装:1": "fix" } }, reply);
  assert.deepEqual(resumed.calls.slice(0, 2), first.calls);
  assert.deepEqual(labels(resumed.calls).slice(2), ["実装の続き B1", "検証 B1, B2", "レビュー B1", "レビュー B2", "実装 B3", "検証 B3", "レビュー B3"]);
  assert.match(resumed.calls[2]?.prompt ?? "", /\.tmp\/answers\.json の answers の「B1:実装:1」/);
  assert.match(resumed.calls.at(-2)?.prompt ?? "", /--since c1c1c1c/, "後の段は、前の段のコミットからの差分を見る");
  assert.equal(resumed.result.finished, true);
});

test("build workflow: 後の段と並行の担当の基準をレビューに渡し、未達と返っても数えない。前の段の基準は数える", async () => {
  const staged = input({
    builds: [build("B1"), build("B2", { criteria: ["US-2.1", "US-1.1"], dependsOn: ["B1"] }), build("B3", { criteria: ["US-3.1"], dependsOn: ["B2"] })],
    waves: [["B1"], ["B2"], ["B3"]],
  });
  const { result, calls, logs } = await workflow(staged, (call) =>
    call.label === "レビュー B1" ? { findings: [], unmet: ["US-3.1 README に手順が無い"] }
      : call.label === "レビュー B3" ? { findings: [], unmet: ["US-2.1 壊れた"] } : standard(call));
  const prompt = (label: string) => calls.find((call) => call.label === label)?.prompt ?? "";
  assert.match(prompt("レビュー B1"), /担当の外の基準[^\n]*\n- US-2\.1 — 後の段で作る（B2: gB2）\n- US-3\.1 — 後の段で作る/, "自分の担当でもある US-1.1 は外さない");
  assert.doesNotMatch(prompt("レビュー B3"), /担当の外/);
  assert.deepEqual(labels(calls).filter((label) => label.startsWith("直し")), ["直し B3"], "後の段の未達では直しも停止もしない");
  assert.ok(logs.some((line) => /B1 の未達に数えません: US-3\.1/.test(line)));
  assert.equal(result.finished, true);
  assert.match(prompt("2回目 B3"), /2回目/);
});

test("build workflow: 残すと害が残る指摘を直さなかったら、重要度によらず止まる。直したものと、害の残らない指摘では止まらない", async () => {
  const risky = { findings: [{ ...review("低").findings[0], what: "外から届く", userRisk: true }, review("中").findings[0]], unmet: [] };
  const reply = (unfixed: string[]): Reply => (call) =>
    call.label.startsWith("検証") ? passed({ securityRequired: true }) : call.label.startsWith("セキュリティ") ? risky : call.label.startsWith("直し") ? work({ unfixed }) : standard(call);
  const stopped = await workflow(input(), reply(["F1", "F2"]));
  assert.match(stopped.calls.find((call) => call.label === "直し B1")?.prompt ?? "", /F1 （残すならユーザーの同意が要る）.*外から届く/);
  assert.deepEqual([stopped.result.finished, stopped.result.stops.map((stop) => stop.answerKey)], [false, ["B1:直し"]]);
  assert.match(JSON.stringify(stopped.result.stops), /設計や README の記述は同意ではない.*外から届く/);
  assert.doesNotMatch(JSON.stringify(stopped.result.stops), /指摘中/);
  for (const unfixed of [[], ["F2"]]) assert.equal((await workflow(input(), reply(unfixed))).result.finished, true);

  // ユーザーの同意が残る場所を示したときだけ止まらない。設計や README の記述では外れない
  const cited = async (consent: string) => (await workflow(input(), (call) => (call.label.startsWith("セキュリティ") ? { ...risky, findings: [{ ...risky.findings[0], consent }] } : reply(["F1"])(call)))).result;
  for (const consent of ["Q6", "合意の下書きの「同意する文面」", "docs/constraints.md の「受け入れたこと」"]) {
    const result = await cited(consent);
    assert.equal(result.finished, true, consent);
    assert.match(result.remarks.join(), /同意済みとして残した危険: .*外から届く.*違えばユーザーに尋ねる/);
  }
  for (const consent of ["", "design-delta.md の「残る危険」", "README に注意がある"]) assert.equal((await cited(consent)).finished, false, consent);

  const accepted = await workflow({ ...input({ docs: stories }), answers: { "B1:直し": "accept Q8" } }, reply(["F1"]));
  assert.equal(accepted.result.finished, true);
  assert.match(accepted.result.remarks.join(), /constraints の「受け入れたこと」に書く/);
  const fixed = await workflow({ ...input(), answers: { "B1:直し": "fix 受け入れたこと" } }, reply(["F1"]));
  assert.deepEqual(fixed.calls.slice(0, stopped.calls.length).map((call) => call.label), labels(stopped.calls));
  assert.deepEqual(labels(fixed.calls).slice(-2), ["直し B1", "検証 B1"], "答えに沿った直しも検証を通す");
});

const risk = (extra: object = {}) => ({ ...review("低").findings[0], what: "外から届く", userRisk: true, ...extra });

test("build workflow: 同じ指摘の判断と危険は1回で止まり、危険を残す答えには同意の番号が要る", async () => {
  const reply: Reply = (call) => (call.label.startsWith("レビュー") ? { findings: [risk()], unmet: [] } : call.label.startsWith("直し") ? work({ unfixed: ["F1"], decisions: [{ ...decision, finding: "F1" }] }) : standard(call));
  const start = input({ docs: stories });
  const first = await workflow(start, reply);
  assert.deepEqual(first.result.stops.map((stop) => stop.answerKey), ["B1:直し"]);
  assert.match(JSON.stringify(first.result.stops), /直していない危険.*F1（残すならユーザーの同意が要る。上の判断のとおり）/);
  assert.match(first.result.next, /同じ危険とは.*途中経過・時間・見込みは書かない/);

  const accepted = await workflow({ ...start, answers: { "B1:直し": "accept Q9" } }, reply);
  assert.equal(accepted.result.finished, true, "2回目の停止は無い");
  assert.match(accepted.result.remarks.join(), /F1 は、答え B1:直し（Q9）でユーザーが受け入れた/);
  const unsupported = await workflow({ ...start, answers: { "B1:直し": "accept" } }, reply);
  assert.match(JSON.stringify(unsupported.result.stops), /B1:直し".*同意の在処（questions\.md の番号）が無い/);

  // 番号の無い「直す」でも、直らなければ残せない。直れば終わる
  const left = await workflow({ ...start, answers: { "B1:直し": "fix" } }, reply);
  assert.deepEqual(left.result.stops.map((stop) => stop.answerKey), ["B1:直し:2"]);
  assert.deepEqual(left.calls.slice(0, first.calls.length), first.calls);
  let fixes = 0;
  const cured = await workflow({ ...start, answers: { "B1:直し": "fix" } }, (call) => (call.label.startsWith("直し") && (fixes += 1) > 1 ? work() : reply(call)));
  assert.equal(cured.result.finished, true);
});

test("build workflow: 2回目のレビューの指摘も、残すと害が残るものは重要度によらず :レビュー の1回で止まり、同意の在処の無い accept では進まない", async () => {
  const start = input({ docs: stories });
  const reply = (...second: object[]): Reply => (call) => (call.label.startsWith("レビュー") ? review("高") : call.label.startsWith("2回目") ? { findings: second, unmet: [] } : standard(call));
  const low = reply(risk(), review("中").findings[0] as object);
  const first = await workflow(start, low);
  assert.deepEqual(first.result.stops.map((stop) => stop.answerKey), ["B1:レビュー"]);
  assert.match(JSON.stringify(first.result.stops), /直していない危険.*（残すならユーザーの同意が要る）\[重要度 低.*外から届く/);
  assert.doesNotMatch(JSON.stringify(first.result.stops), /指摘中/, "害の残らない中は、報告に並べるだけ");
  assert.match(first.result.remarks.join(), /指摘中/);
  assert.match(first.result.next, /同じ危険への同意の番号/);

  const bare = await workflow({ ...start, answers: { "B1:レビュー": "accept" } }, low);
  assert.deepEqual(bare.result.stops.map((stop) => stop.answerKey), ["B1:レビュー"]);
  assert.match(bare.result.stops[0]?.reason ?? "", /同意の在処（questions\.md の番号）が無い/);
  assert.deepEqual(bare.calls, first.calls, "呼び出しの順は変わらない");
  const accepted = await workflow({ ...start, answers: { "B1:レビュー": "accept Q9" } }, low);
  assert.equal(accepted.result.finished, true);
  assert.deepEqual(accepted.calls, first.calls);
  assert.match(accepted.result.remarks.join(), /危険 1 件.*答え B1:レビュー（Q9）.*constraints の「受け入れたこと」に書く/);
  const fixed = await workflow({ ...start, answers: { "B1:レビュー": "fix" } }, low);
  assert.deepEqual(labels(fixed.calls).slice(first.calls.length), ["直し B1", "検証 B1"], "直す答えの流れは変えない");

  // 高と危険は、1つの停止にまとめる。高だけなら、在処の無い accept で進める
  const both = await workflow(start, reply(risk(), review("高").findings[0] as object));
  assert.deepEqual(both.result.stops.map((stop) => stop.answerKey), ["B1:レビュー"]);
  assert.match(JSON.stringify(both.result.stops[0]), /外から届く.*指摘高/);
  assert.equal((await workflow({ ...start, answers: { "B1:レビュー": "accept" } }, reply(review("高").findings[0] as object))).result.finished, true);

  // レビューが同意の在処を示した危険は、止まらずに報告に並べる
  const consented = await workflow(start, reply(risk({ consent: "questions.md の Q6" })));
  assert.equal(consented.result.finished, true);
  assert.match(consented.result.remarks.join(), /同意済みとして残した危険: .*外から届く.*Q6/);
});

test("build workflow: patch でも、危険を残す accept には同意の在処（同意する文面・受け入れたこと）が要り、取り直し方を next が示す", async () => {
  const patch = input({ unit: "patch-202612-fix", docs: { stories: ".tmp/hikyaku-pr-patch-202612-fix.md", design: [], rules: [] } });
  const reply: Reply = (call) => (call.label.startsWith("レビュー") ? { findings: [risk()], unmet: [] } : call.label.startsWith("直し") ? work({ unfixed: ["F1"] }) : standard(call));
  for (const answer of ["accept", "accept Q9"]) {
    const { result } = await workflow({ ...patch, answers: { "B1:直し": answer } }, reply);
    assert.deepEqual(result.stops.map((stop) => stop.answerKey), ["B1:直し"], answer);
    assert.match(result.stops[0]?.reason ?? "", /同意の在処（合意の下書きの「同意する文面」か、constraints・ADR の「受け入れたこと」）が無い/);
    assert.doesNotMatch(JSON.stringify(result), /questions\.md|Q9 など/, "patch には questions.md が無い");
    assert.match(result.next, /合意に無い危険を受け入れるなら.*「同意する文面」に足し.*scope.*P1/);
  }
  for (const answer of ["accept 同意する文面", "accept 受け入れたこと"]) {
    const { result } = await workflow({ ...patch, answers: { "B1:直し": answer } }, reply);
    assert.equal(result.finished, true, answer);
    assert.doesNotMatch(result.remarks.join(), /constraints の「受け入れたこと」に書く/, "patch の受け入れは、同意した文面（ADR）に書いてある");
  }
  // 答えを縮める側は、patch の在処も拾う
  assert.deepEqual(compactAnswers({ k: { action: "accept", text: "P1 を取り直した「同意する文面」の ADR の「受け入れたこと」のとおり" } }), { k: "accept 同意する文面 受け入れたこと" });

  // 2回目のレビューでも同じ
  const second: Reply = (call) => (call.label.startsWith("レビュー") ? review("高") : call.label.startsWith("2回目") ? { findings: [risk()], unmet: [] } : standard(call));
  assert.match((await workflow({ ...patch, answers: { "B1:レビュー": "accept" } }, second)).result.stops[0]?.reason ?? "", /「同意する文面」か、constraints・ADR の「受け入れたこと」）が無い/);
  assert.equal((await workflow({ ...patch, answers: { "B1:レビュー": "accept 同意する文面" } }, second)).result.finished, true);
});

test("build workflow: 同意済みの危険は、作業役が判断を求めても止まらない。別の判断は止まる", async () => {
  const reply = (finding: string): Reply => (call) => (call.label.startsWith("レビュー") ? { findings: [risk({ consent: "questions.md の Q9" }), review("低").findings[0]], unmet: [] } : call.label.startsWith("直し") ? work({ decisions: [{ ...decision, finding }] }) : standard(call));
  const same = await workflow(input({ docs: stories }), reply("F1"));
  assert.equal(same.result.finished, true);
  assert.match(same.result.remarks.join(), /同意済みとして残した危険.*Q9/);
  assert.match(same.calls.find((call) => call.label === "直し B1")?.prompt ?? "", /同意済み: questions\.md の Q9.*判断は求めない/);
  for (const finding of ["F2", ""]) assert.equal((await workflow(input({ docs: stories }), reply(finding))).result.finished, false);
});

test("build workflow: 後の段で直る指摘はその段へ回し、そこで直らなければ止まる", async () => {
  const staged = input({ docs: stories, builds: [build("B1"), build("B2", { dependsOn: ["B1"], criteria: ["US-2.1"] })], waves: [["B1"], ["B2"]] });
  const reply = (target: string, unfixed: string[]): Reply => (call) =>
    call.label === "レビュー B1" ? { findings: [risk()], unmet: [] } : call.label === "直し B1" ? work({ unfixed: ["F1"], later: [{ finding: "F1", build: target }] })
      : call.label === "実装 B2" || call.label === "直し B2" ? work({ unfixed }) : standard(call);
  const done = await workflow(staged, reply("B2", []));
  assert.equal(done.result.finished, true);
  const prompt = (label: string) => done.calls.find((call) => call.label === label)?.prompt ?? "";
  assert.match(prompt("直し B1"), /後の段: B2 gB2/);
  assert.match(prompt("実装 B2"), /前の段から回ってきた指摘[\s\S]*F1 .*外から届く/);
  assert.match(prompt("レビュー B2"), /直ったかも見る[\s\S]*F1 /);
  assert.deepEqual((await workflow(staged, reply("B2", ["F1"]))).result.stops.map((stop) => stop.answerKey), ["B2:直し"]);
  assert.deepEqual((await workflow(staged, reply("B9", []))).result.stops.map((stop) => stop.answerKey), ["B1:直し"], "無いビルドには回せない");
});

test("build workflow: 検証が落ちたら1回直し、まだ落ちれば止まる", async () => {
  const failing = await workflow(input(), (call) => (call.label.startsWith("検証") ? passed({ passed: false, failure: "x 失敗" }) : standard(call)));
  assert.deepEqual(labels(failing.calls), ["実装 B1", "検証 B1", "直し B1", "検証 B1"]);
  assert.equal(failing.result.stops[0]?.answerKey, "B1:検証:1");
  const answered = await workflow({ ...input(), answers: { "B1:検証:1": "fix" } }, (call) => (call.label.startsWith("検証") ? passed({ passed: false, failure: "x 失敗" }) : standard(call)));
  assert.deepEqual([labels(answered.calls).slice(4), answered.result.stops[0]?.answerKey], [["直し B1", "検証 B1"], "B1:検証:2"], "答えで直しても、通るまで先へ進めない");
});

test("build workflow: レビューの指摘の直しで検証が落ちたら、直すか止まるまで終えない", async () => {
  let fixes = 0;
  const reply: Reply = (call) => {
    if (call.label.startsWith("レビュー")) return review("低");
    if (call.label.startsWith("直し")) { fixes += 1; return work(); }
    return call.label.startsWith("検証") ? passed({ passed: fixes !== 1, failure: "壊れた", securityRequired: fixes > 0 }) : standard(call);
  };
  const { result, calls } = await workflow(input(), reply);
  assert.deepEqual(labels(calls), ["実装 B1", "検証 B1", "レビュー B1", "直し B1", "検証 B1", "直し B1", "検証 B1"]);
  assert.equal(result.finished, true);
  assert.match(result.remarks.join() ?? "", /専任のレビューは見ていない/);
  const stopped = await workflow(input(), (call) => (call.label.startsWith("検証") && call.prompt.includes("レビューの指摘の直し") ? passed({ passed: false }) : call.label.startsWith("検証") && call.prompt.includes("検証で落ちた") ? passed({ passed: false }) : call.label.startsWith("レビュー") ? review("低") : standard(call)));
  assert.equal(stopped.result.stops[0]?.answerKey, "B1:直しの検証:1");
});

test("build workflow: 読むだけのエージェントは1回だけやり直し、build-worker はやり直さずに止まる", async () => {
  for (const [name, order] of [["検証", ["実装 B1", "検証 B1", "検証 B1:やり直し", "レビュー B1"]], ["レビュー", ["実装 B1", "検証 B1", "レビュー B1", "レビュー B1:やり直し"]]] as const) {
    const once = await workflow(input(), (call) => (call.label === `${name} B1` ? null : standard(call)));
    assert.deepEqual(labels(once.calls), order);
    assert.equal(once.result.finished, true);
    const retried = once.calls.find((call) => call.label.endsWith("やり直し"));
    assert.equal(retried?.prompt, once.calls.find((call) => call.label === `${name} B1`)?.prompt);
    const twice = await workflow(input(), (call) => (call.label.startsWith(name) ? null : standard(call)));
    assert.deepEqual([twice.result.finished, twice.result.stops[0]?.answerKey, labels(twice.calls).filter((label) => label.startsWith(name)).length], [false, null, 2]);
    assert.match(twice.result.next, /再開すればやり直される/);
  }
  const worker = await workflow(input(), (call) => (call.label.startsWith("実装") ? null : standard(call)));
  assert.deepEqual([labels(worker.calls), worker.result.finished], [["実装 B1"], false]);
});

test("build workflow: args が無い・壊れているときは、何も起動せずに理由と next を返す", async () => {
  const { waves: _, ...withoutWaves } = input();
  const broken: [unknown, RegExp][] = [
    [undefined, /args がありません/], ["{", /JSON/], [[], /オブジェクト/], [{}, /unit.*commands.*builds/], [withoutWaves, /waves/],
    [input({ base: "main; rm -rf x" }), /base/], [input({ waves: [["B9"]] }), /waves/], [input({ builds: [] }), /builds/],
  ];
  for (const [args, reason] of broken) {
    const { result, calls } = await workflow(args, standard);
    assert.deepEqual([result.started, calls.length], [false, 0]);
    assert.match(result.reason ?? "", reason);
    assert.match(result.next, /build input/);
  }
  assert.equal((await workflow(JSON.stringify(input()), standard)).result.finished, true, "文字列で渡された JSON は読む");
});

test("build workflow: 返させた文字列を上限で切り、切ったことを log に出す。読めないコミットは指示に入れない", async () => {
  const long = "x".repeat(9000);
  let fixed = false;
  const { result, calls, logs } = await workflow(input(), (call) => {
    if (call.label.startsWith("検証")) return passed({ passed: call.label !== "検証 B1" || fixed, failure: `${long}最後`, commit: "$(rm -rf x)" });
    if (call.label.startsWith("直し")) { fixed = true; return work({ decisions: [{ ...decision, what: long }] }); }
    return call.label.startsWith("レビュー") ? { findings: [{ ...review("低").findings[0], evidence: long }], unmet: [] } : standard(call);
  });
  const fix = calls.find((call) => call.label === "直し B1");
  assert.ok((fix?.prompt.length ?? 0) < 6000);
  assert.match(fix?.prompt ?? "", /最後/, "落ちた出力は末尾を残す");
  assert.ok(JSON.stringify(result).length < 6000);
  assert.ok(logs.some((line) => /切りました.*9000 字/.test(line)));
  assert.ok(calls.every((call) => !call.prompt.includes("$(rm")));
});

test("build workflow: 返り値は、段を重ねても前の実行で返した報告を繰り返さず、通知で切られない大きさに収める", async () => {
  const staged = input({ builds: [build("B1"), build("B2", { dependsOn: ["B1"] })], waves: [["B1"], ["B2"]] });
  const many = (severity: string) => ({ findings: Array.from({ length: 20 }, () => ({ ...review(severity).findings[0], what: "あ".repeat(280) })), unmet: [] });
  const reply: Reply = (call) => {
    if (call.label.startsWith("レビュー")) return review("高");
    if (call.label === "2回目 B1") return many("中");
    return call.label === "実装 B2" ? work({ decisions: [decision] }) : standard(call);
  };
  const first = await workflow(staged, reply);
  assert.equal(first.result.remarks.length, 20, "件数は減らさない");
  assert.ok(Buffer.byteLength(JSON.stringify(first.result)) < 12_000);
  assert.ok(first.logs.some((line) => /縮めました/.test(line)));
  const answers = { "B2:実装:1": "accept Q3" };
  const second = await workflow({ ...staged, answers }, reply);
  assert.deepEqual(second.calls.slice(0, first.calls.length), first.calls);
  assert.deepEqual(second.result.remarks, ["B2 ユーザーが受け入れた: 答え B2:実装:1（Q3）"]);
  assert.deepEqual(second.result.status, { B1: "終えた", B2: "終えた" });
});

test("build workflow: 答えを番号で指せば、questions.md の在処を作業役に渡す", async () => {
  const answered = await workflow({ ...input(), docs: { stories: "c/planning/user-stories.md", design: [], rules: [] }, answers: { "B1:実装:1": "fix Q13" } }, (call) => (call.label === "実装 B1" ? work({ decisions: [decision] }) : standard(call)));
  assert.match(answered.calls[1]?.prompt ?? "", /「B1:実装:1」（Q の問いと答えは c\/planning\/questions\.md）/);
});

test("build workflow: next が、答えのキーと再開のしかたを示す", async () => {
  assert.match((await workflow(input(), standard)).result.next, /確かめる.*全文は読まない/);
  const asking: Reply = (call) => (call.label.startsWith("実装") ? work({ decisions: [decision] }) : standard(call));
  assert.match((await workflow(input({ docs: stories }), asking)).result.next, /チケット・questions\.md・設計.*B1:実装:1.*resumeFromRunId/);
  const patch = (await workflow(input(), asking)).result.next;
  assert.match(patch, /依頼と合意の下書き.*B1:実装:1.*resumeFromRunId/);
  assert.doesNotMatch(patch, /questions\.md/, "patch には questions.md が無い");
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
  assert.deepEqual(estimateAgents([["B1"]], false), { usual: 3, most: 7 });
});

test("parseBuilds: 決まった形の行を読み、崩れた行はエラーにする", () => {
  const builds = parseBuilds("## ビルド\n\n- B1: 取り込み（基準: US-1.1, US-1.2 / 依存: なし / 触る: `src/{a,b}/**`, tests/a/**）\n");
  assert.deepEqual(builds, [{ id: "B1", goal: "取り込み", criteria: ["US-1.1", "US-1.2"], dependsOn: [], scope: ["src/{a,b}/**", "tests/a/**"] }]);
  assert.throws(() => parseBuilds("## ビルド\n- B1: 取り込み\n"), /読めません/);
  assert.deepEqual(parseBuilds("## ビルド\n\n1つ\n"), []);
});

test("build input: 設計から Workflow の入力を作り、割り当ての漏れを拒む", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n- [ ] US-1.2: b（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n");
  for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0);
  const make = () => JSON.parse(succeeds(directory, "build", "input", "through", "001", "--tests", "npm test", "--json")) as { args: BuildInput; confirm: boolean };
  const one = make();
  assert.deepEqual(one.args.waves, [["B1"]]);
  assert.deepEqual(one.args.builds[0]?.criteria, ["US-1.1", "US-1.2"]);
  assert.match(one.args.base, /^[0-9a-f]{40}$/);
  assert.equal(one.confirm, false);
  const config = join(directory, ".hikyaku.config");
  const original = readFileSync(config, "utf8");
  writeFileSync(config, `${original}\n[agents]\nbuild_limit = 6\n`);
  assert.equal(make().confirm, true, "多いほうの見込み（7体）が上限を超えるときだけ尋ねる");
  assert.match(succeeds(directory, "build", "input", "through", "001", "--tests", "t"), /build_limit（6 体）を超えうる/);
  writeFileSync(config, `${original}\n[agents]\nbuild_limit = 7\n`);
  assert.equal(make().confirm, false);
  writeFileSync(config, original);
  assert.match(succeeds(directory, "build", "input", "through", "001", "--tests", "t"), /答えを待たない/);
  assert.match(cli(directory, "build", "input", "through", "001").stderr, /--tests/);
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n\n## ビルド\n\n- B1: a（基準: US-1.1 / 依存: なし / 触る: src/a.ts）\n");
  assert.match(cli(directory, "build", "input", "through", "001", "--tests", "t").stderr, /割り当てられていない.*US-1\.2/);
  const security = JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--since", "HEAD", "--format", "security")) as { required: boolean };
  assert.equal(security.required, false);
  assert.ok(join(directory, cycle));
});

test("build criteria: ビルドごとに記録し、漏れと無いファイルを拒み、pr body --draft が表にする", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n- [ ] US-1.2: b（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n\n## ビルド\n\n- B1: a（基準: US-1.1 / 依存: なし / 触る: src/a.ts）\n- B2: b（基準: US-1.2 / 依存: なし / 触る: src/b.ts）\n");
  write(directory, "tests/a.test.ts", "x\n");
  const record = (text: string, ...args: string[]) => cliInput(directory, text, {}, "build", "criteria", "through", "001", "--record", ...args);
  assert.match(record("US-9.9: x", "--build", "B1").stderr, /無い基準/);
  assert.match(record("よくわからない行", "--build", "B1").stderr, /行を読めません/);
  assert.match(record("US-1.1: x", "--build", "B9").stderr, /設計に無いビルド/);
  assert.equal(record("US-1.1: x", "--build", "B1", "--dry-run").status, 0);
  assert.equal(cli(directory, "build", "criteria", "through", "001", "--build", "B1", "--check").status, 2, "--dry-run は書かない");
  assert.equal(record("US-1.1: `tests/none.test.ts` の「x」", "--build", "B1").status, 0);
  assert.match(cli(directory, "build", "criteria", "through", "001", "--build", "B1", "--check").stdout, /ファイルがありません: tests\/none/);
  assert.equal(record("- US-1.1: `tests/a.test.ts` の「a | b」", "--build", "B1").status, 0);
  assert.match(cli(directory, "build", "criteria", "through", "001", "--build", "B1", "--check").stdout, /違えた点の報告がありません.*B1/);
  assert.equal(record("違えた点: 列の順を変えた\n直さなかった指摘: [低] src/a.ts:1 名前 — 範囲の外", "--build", "B1").status, 0);
  assert.equal(record("違えた点: なし", "--build", "B2").status, 0);
  assert.equal(cli(directory, "build", "criteria", "through", "001", "--build", "B1", "--check").status, 0);
  assert.equal(succeeds(directory, "build", "criteria", "through", "001", "--notes").trim(), "- B1 違えた点: 列の順を変えた\n- B1 直さなかった指摘: [低] src/a.ts:1 名前 — 範囲の外");
  assert.match(cli(directory, "build", "criteria", "through", "001", "--check").stdout, /記録の無い基準があります: US-1\.2/);
  assert.equal(record("US-1.2: 未確認: 手元に無い", "--build", "B2").status, 0);
  assert.match(succeeds(directory, "build", "criteria", "through", "001", "--check"), /確かめていない: US-1\.2/);
  const vague = record("US-1.2: `tests/a.test.ts` で確認。ただし再試行は未達", "--build", "B2");
  assert.equal(vague.status, 1, "先頭でない「未達」は、満たしたのかが読めないので書かせない");
  assert.match(vague.stderr, /US-1\.2: 「未達」が先頭以外にあります/);
  assert.equal(record("US-1.2: `tests/a.test.ts` の `未達のときは拒む`", "--build", "B2", "--dry-run").status, 0, "囲んだテスト名の「未達」は読まない");
  assert.equal(record("US-1.2: 未達。through.1-aaaa: 後でよい").status, 0, "メインの行はビルドの記録より優先する");

  assert.match(cli(directory, "pr", "body", "through", "001", "--draft").stderr, /下書き.*がありません/);
  write(directory, ".tmp/hikyaku-pr-through.md", "## 何が変わるか\n\n人の文\n");
  const shown = succeeds(directory, "pr", "body", "through", "001", "--draft");
  assert.match(shown, /受け入れ基準ごとの確認[\s\S]*確かめていない基準: US-1\.2/);
  assert.doesNotMatch(shown, /tests\/a\.test\.ts/, "中身は出さない");
  const draft = () => readFileSync(join(directory, ".tmp/hikyaku-pr-through.md"), "utf8");
  const once = draft();
  // 開いて見せるのは確かめていない行だけ。確かめた行は折りたたむ（基準が多いと、表が本文の大半を占める）
  assert.match(once, /人の文[\s\S]*基準 2 件のうち、確かめていないもの（未確認・未達）が 1 件ある。\n\n\| 基準 \| 何で確かめたか \|\n\|---\|---\|\n\| US-1\.2 \| 未達。through\.1-aaaa[^\n]*\n\n<details>\n<summary>確かめた基準（1 件）<\/summary>\n\n\| 基準 \| 何で確かめたか \|\n\|---\|---\|\n\| US-1\.1 \| `tests\/a\.test\.ts` の「a \\\| b」 \|\n\n<\/details>/);
  succeeds(directory, "pr", "body", "through", "001", "--draft");
  assert.equal(draft(), once, "やり直しても増えない");
  const status = spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: directory, encoding: "utf8", env: testEnvironment() }).stdout;
  assert.doesNotMatch(status, /\.tmp/, "記録も下書きもコミットの対象にしない");
});

test("replaceGenerated: 表の記録が無くなっていれば、本文にある表を残す", () => {
  const current = `文\n\n${CRITERIA_BEGIN}\n表\n${CRITERIA_END}\n\n<!-- hikyaku:facts -->\n古い\n<!-- /hikyaku:facts -->\n`;
  const facts = "<!-- hikyaku:facts -->\n新しい\n<!-- /hikyaku:facts -->";
  assert.match(replaceGenerated(current, { body: facts }), /表[\s\S]*新しい/);
  assert.doesNotMatch(replaceGenerated(current, { body: facts, criteria: `${CRITERIA_BEGIN}\n別\n${CRITERIA_END}` }), /\n表\n|古い/);
});

test("build input: 文脈が圧縮されても、起動した入力・答え・Run ID を取り戻せる。始めたビルドの入力は作り直させない", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n");
  const commit = () => { for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0); };
  commit();
  const home = temporaryDirectory(t);
  const env = { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s1" };
  const make = (...args: string[]) => cliWith(directory, env, "build", "input", "through", "001", ...args, "--json");
  assert.match(make("--resume").stderr, /控えがありません/);
  const started = JSON.parse(make("--tests", "npm test").stdout) as { args: BuildInput };
  assert.equal(make("--tests", "npm test").status, 0, "起動する前なら作り直せる");
  // Claude Code が残す実行の記録（args は文字列のこともある）
  write(home, "projects/-x/s1/workflows/wf_old-1.json", JSON.stringify({ runId: "wf_old-1", timestamp: "2026-01-01T00:00:00Z", args: { ...started.args, base: "fffffff" } }));
  write(home, "projects/-x/s1/workflows/wf_run-1.json", JSON.stringify({ runId: "wf_run-1", timestamp: "2026-01-02T00:00:00Z", args: JSON.stringify(started.args) }));

  assert.match(make("--answer", "B1:レビュー").stderr, /答えを読めません/);
  assert.match(make("--answer", "B1:レビュー=fix:Q13 のとおり直す").stderr, /questions\.md に答えがありません: Q13/);
  write(directory, `${cycle}/planning/questions.md`, "### Q13: 並び\n**回答**: a\n");
  const text = cliWith(directory, env, "build", "input", "through", "001", "--answer", "B1:レビュー=fix:Q13 のとおり直す").stdout;
  assert.match(text, /resumeFromRunId: wf_run-1\nanswers: \{"B1:レビュー":"fix Q13"\}/);
  assert.doesNotMatch(text, /"waves"/, "起動の入力をもう一度出さない");
  // --answer を並べたら、どれも記録する（後ろの1つだけが残り、警告も出なかった）
  const both = cliWith(directory, env, "build", "input", "through", "001", "--answer", "B1:レビュー=fix:Q13 のとおり直す", "--answer", "B1:直し=fix:Q13 のとおり", "--dry-run").stdout;
  assert.match(both, /answers: \{"B1:レビュー":"fix Q13","B1:直し":"fix Q13"\}/);
  write(directory, "src/a.ts", "export const a = 1;\n");
  commit();
  assert.match(make("--tests", "npm test").stderr, /始めています（wf_run-1）/);
  const resumed = JSON.parse(make("--resume").stdout) as { resumeFromRunId: string; args: BuildInput & { answers: object } };
  assert.deepEqual(resumed.args, { ...started.args, answers: { "B1:レビュー": "fix Q13" } }, "コミットが進んでも、起動のときの基準のまま");
  assert.equal(resumed.resumeFromRunId, "wf_run-1");
  assert.doesNotMatch(make("--tests", "npm test", "--continuing").stderr, /始めています/, "分け方を変えて続きから始める道は残す");
});

test("build workflow: 検証で落ちたところの直しが返した判断は、止まらずに報告に残る", async () => {
  let fixed = false;
  const { result, calls } = await workflow(input(), (call) => {
    if (call.label.startsWith("検証")) return passed({ passed: fixed, failure: "x 失敗" });
    if (call.label.startsWith("直し")) { fixed = true; return work({ decisions: [{ ...decision, what: "型を広げた" }] }); }
    return standard(call);
  });
  assert.deepEqual(labels(calls), ["実装 B1", "検証 B1", "直し B1", "検証 B1", "レビュー B1"]);
  assert.equal(result.finished, true);
  assert.deepEqual(result.remarks, ["B1 直しのあとも判断が残っている: 型を広げた"]);
});

test("build workflow: 変えたファイルが無ければ、コミットするファイルを渡さない", async () => {
  const none = await workflow(input(), (call) => (call.label.startsWith("実装") ? work({ files: [] }) : standard(call)));
  const prompt = none.calls.find((call) => call.label === "検証 B1")?.prompt ?? "";
  assert.doesNotMatch(prompt, /git add|git commit/, "コミットは build check が、渡されたファイルだけで行う");
  assert.match(prompt, /\nprintf '%s\\n'  \| HK build check /, "ファイルを渡さなければ、何もステージしない");
});

test("build workflow: 並行するビルドの答えを引いても、答えを受けた報告を消さず、返し終えた報告を繰り返さない", async () => {
  const two = input({ builds: [build("B1"), build("B2")], waves: [["B1", "B2"]] });

  // 2回目のレビュー: B1 は高が残って止まり、B2 は中だけ
  const second: Reply = (call) => (call.label.startsWith("レビュー") || call.label === "2回目 B1" ? review("高") : call.label === "2回目 B2" ? review("中") : standard(call));
  const stopped = await workflow(two, second);
  assert.deepEqual(stopped.result.stops.map((stop) => stop.answerKey), ["B1:レビュー"]);
  assert.equal(stopped.result.remarks.length, 1);
  assert.match(stopped.result.remarks[0] ?? "", /^B2 .*指摘中/);
  const resumed = await workflow({ ...two, answers: { "B1:レビュー": "accept" } }, second);
  assert.deepEqual(resumed.result.remarks, ["B1 2回目のレビューで残った高の指摘（1 件）は、答え B1:レビュー に沿って扱った"], "B2 の報告は前の実行で返している");
  const both: Reply = (call) => (/^(レビュー|2回目)/.test(call.label) ? review("高") : standard(call));
  assert.deepEqual((await workflow({ ...two, answers: { "B1:レビュー": "accept", "B2:レビュー": "accept" } }, both)).result.remarks.map((remark) => remark.slice(0, 2)), ["B1", "B2"]);

  // 実装の判断
  const asking: Reply = (call) => (call.label.startsWith("実装") ? work({ decisions: [decision] }) : standard(call));
  assert.deepEqual((await workflow({ ...two, answers: { "B1:実装:1": "accept Q1", "B2:実装:1": "accept Q2" } }, asking)).result.remarks,
    ["B1 ユーザーが受け入れた: 答え B1:実装:1（Q1）", "B2 ユーザーが受け入れた: 答え B2:実装:1（Q2）"]);

  // 直さなかった危険
  const risky: Reply = (call) =>
    call.label.startsWith("レビュー") ? { findings: [{ ...review("中").findings[0], userRisk: true }], unmet: [] }
      : call.label.startsWith("直し") ? work({ unfixed: [call.label === "直し B1" ? "F1" : "F2"] }) : standard(call);
  const accepted = await workflow({ ...two, answers: { "B1:直し": "accept 受け入れたこと", "B2:直し": "accept 同意する文面" } }, risky);
  assert.equal(accepted.result.finished, true);
  assert.deepEqual(accepted.result.remarks.map((remark) => remark.slice(0, 10)), ["B1 残る危険 F1", "B2 残る危険 F2"]);
});

test("build workflow: 同意の在処の式は、答えを縮める側（build-run.mts）と同じ", () => {
  assert.ok(SOURCE.includes(`/${CONSENT_PLACES.source}/.test(finding.consent)`), "workflows/build.js は import できないので、式を写して同じに保つ");
  assert.deepEqual(compactAnswers({ k: { action: "accept", text: "Q12 と Q3、合意の「同意する文面」のとおり。Q12" } }), { k: "accept Q12 Q3 同意する文面" });
});

test("build input: 控えがあるのに始めた実行を確かめられないときは、黙って作り直さない", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n");
  write(directory, `${cycle}/planning/questions.md`, "### Q13: 並び\n**回答**: a\n");
  const record = () => { for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0); };
  record();
  // 別のセッション（実行の記録が無い）
  const env = { CLAUDE_CONFIG_DIR: temporaryDirectory(t), CLAUDE_CODE_SESSION_ID: "s2" };
  const make = (...args: string[]) => cliWith(directory, env, "build", "input", "through", "001", ...args, "--json");
  const saved = () => readFileSync(join(directory, ".tmp/hikyaku-build-001-test.json"), "utf8");
  const started = JSON.parse(make("--tests", "npm test").stdout) as { args: BuildInput };
  assert.equal(make("--tests", "npm test && npx tsc").status, 0, "基準が同じで答えも無ければ、起動する前の作り直し");

  // 止まって答えたあと（実装で止まると、基準のコミットは進んでいない）
  assert.equal(make("--answer", "B1:実装:1=fix:Q13 のとおり").status, 0);
  const answered = saved();
  assert.match(make("--tests", "npm test").stderr, /控え.*答え[\s\S]*--resume[\s\S]*--continuing/);
  assert.equal(saved(), answered, "答えを消さない");

  // 控えを作っただけで起動せず、設計を直してコミットしたあと（ビルドの記録が無い）は、今のコミットから作り直せる
  write(directory, ".tmp/hikyaku-build-001-test.json", JSON.stringify({ args: started.args, answers: {} }));
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n\n直した\n");
  record();
  const remade = make("--tests", "npm test");
  assert.equal(remade.status, 0, remade.stderr);
  assert.notEqual((JSON.parse(remade.stdout) as { args: BuildInput }).args.base, started.args.base, "基準は今のコミット（設計の文書をレビューの差分に入れない）");

  // ビルドがコミットしたあと（作業役の記録がある）
  write(directory, ".tmp/hikyaku-build-001-test.json", JSON.stringify({ args: started.args, answers: {} }));
  assert.equal(cliInput(directory, "違えた点: 列の順を変えた", {}, "build", "criteria", "through", "001", "--record").status, 0);
  write(directory, "src/a.ts", "export const a = 1;\n");
  record();
  assert.match(make("--tests", "npm test").stderr, new RegExp(`控え.*${started.args.base.slice(0, 7)}[\\s\\S]*--resume[\\s\\S]*--continuing`));
  assert.notEqual(make("--tests", "npm test", "--dry-run").status, 0, "--dry-run でも同じ判定");
  assert.equal((JSON.parse(make("--resume").stdout) as { args: BuildInput }).args.base, started.args.base, "--resume は起動のときの基準のまま");
  assert.doesNotMatch(make("--tests", "npm test", "--continuing").stderr, /控え/, "--continuing は止めない（このリポジトリにはマージ先が無いので、その先で止まる）");
});

test("build: サイクルと patch のほかのフェーズには、v4 の言葉で案内する", (t) => {
  const refused = cli(workspace(t, true), "build", "input", "init", "--tests", "npm test").stderr;
  assert.match(refused, /through か patch-YYYYMM-slug を指定してください: init/);
  assert.match(refused, /サイクル（through）と patch/);
  assert.doesNotMatch(refused, /builder|フェーズごとの経路/);
});

test("draftTableProblem: バッククォートの外に「未達」がある行を未達と読む（囲んだテスト名は読まない）。案内には実際のフェーズ名を出す", () => {
  const draft = (...rows: string[]) => ["ビルドの実行: Workflow（3 体）", "", "| 基準 | 何で確かめたか |", "|---|---|", ...rows].join("\n");
  const through = (row: string) => draftTableProblem(draft("| US-1.1 | t |", row), ["US-1.1", "US-1.2"], ["Q14"]);
  for (const row of ["| US-1.2 | `tests/a.test.ts` の `未達の基準を拒む` |", "| US-1.2 | `未達を拒む` を手で確かめた |"]) assert.equal(through(row), undefined, row);
  for (const row of ["| US-1.2 | 未達 |", "| US-1.2 | 未達。後でよい |", "| US-1.2 | **未達**: 後でよい |", "| US-1.2 | `tests/a.test.ts` の「x」 / 未達。B2 は作っていない |", "| US-1.2 | `tests/a.test.ts` で確認。ただし再試行は未達 |"]) assert.match(through(row) ?? "", /未達の基準に、ユーザーの決定がありません: US-1\.2/, row);
  assert.equal(through("| US-1.2 | 未達。Q14: 後でよい |"), undefined);
  assert.equal(isUnmet("未確認: 手元に無い"), false);

  const patch = (text: string) => draftTableProblem(text, ["P-1.1"], undefined, "patch-202612-list-sort");
  assert.match(patch("ビルドの実行: Workflow（3 体）\n") ?? "", /build criteria patch-202612-list-sort --check.*pr body patch-202612-list-sort --draft/);
  assert.equal(patch(draft("| P-1.1 | `tests/a.test.ts` の `未達を拒む` |")), undefined);
  assert.match(patch(draft("| P-1.1 | 未達。出さない |")) ?? "", /合意した挙動を満たしていません: P-1\.1/);
});

// ---------------------------------------------------------------------------
// 骨組み・レイヤーごと・結合の分け方（#196）

test("build workflow: ビルドが複数なら、作業役には範囲のテストだけを渡し、全体のテストは検証役だけが流す", async () => {
  const two = input({ tests: "npm test && npx tsc --noEmit", builds: [build("B1", { tests: "npm test -- tests/B1" }), build("B2")], waves: [["B1", "B2"]] });
  const { calls } = await workflow(two, standard);
  const prompt = (label: string) => calls.find((call) => call.label === label)?.prompt ?? "";
  assert.match(prompt("実装 B1"), /確かめ方: npm test -- tests\/B1（自分の範囲のテスト。全体のテスト・型検査・lint は、段の終わりに検証役が流すので実行しない）/);
  assert.match(prompt("実装 B2"), /確かめ方: 自分が足した・変えたテストと、範囲のパスのテストだけを実行する/, "「確かめる」の無いビルドにも、全体は実行させない");
  assert.match(prompt("検証 B1, B2"), /--build B1,B2 [^\n]*--tests 'npm test && npx tsc --noEmit'$/);
  const one = await workflow(input({ tests: "npm test" }), standard);
  assert.match(one.calls[0]?.prompt ?? "", /確かめ方: npm test\n/, "ビルドが1つなら、範囲が全体");
});

test("build workflow: 受け入れ基準を持たないビルドは、設計のインターフェースの節と突き合わせる", async () => {
  const layered = input({ builds: [build("B1", { criteria: [] }), build("B2", { dependsOn: ["B1"] })], waves: [["B1"], ["B2"]] });
  const { result, calls } = await workflow(layered, standard);
  const prompt = (label: string) => calls.find((call) => call.label === label)?.prompt ?? "";
  for (const label of ["実装 B1", "レビュー B1"]) assert.match(prompt(label), /受け入れ基準: 担当なし。設計の「インターフェース」の節と突き合わせる/, label);
  assert.match(prompt("実装 B1"), /担当の基準は無いので、基準の行は書かない。設計や基準と違えた点/);
  assert.match(prompt("実装 B2"), /担当の基準ごとに/);
  assert.match(prompt("レビュー B1"), /担当の外の基準[^\n]*\n- US-1\.1 — 後の段で作る/, "後の段が受け持つ基準を、未達に数えさせない");
  assert.equal(result.finished, true);
});

test("build workflow: 検証で落ちたところの直しは、失敗の出力に出ているビルドだけに起動する", async () => {
  const two = input({ builds: [build("B1"), build("B2", { criteria: ["US-2.1"] })], waves: [["B1", "B2"]] });
  const failing = (failure: string): Reply => {
    let checks = 0;
    return (call) => call.label.startsWith("検証") ? ((checks += 1) === 1 ? passed({ passed: false, failure }) : passed())
      : call.label.startsWith("実装") ? work({ files: [`src/${call.label.slice(-2)}/x.ts`] }) : standard(call);
  };
  const fixes = async (failure: string) => labels((await workflow(two, failing(failure))).calls).filter((label) => label.startsWith("直し"));
  assert.deepEqual(await fixes("FAIL /repo/src/B2/x.ts: expected 1"), ["直し B2"], "変えたファイルが出ているビルド");
  assert.deepEqual(await fixes("確かめた記録の無い基準があります: US-2.1"), ["直し B2"], "担当の基準が出ているビルド");
  assert.deepEqual(await fixes("違えた点の報告がありません: B1"), ["直し B1"], "番号が出ているビルド");
  assert.deepEqual(await fixes("error TS2322 in generated/client.ts"), ["直し B1", "直し B2"], "出力からは決められなければ、段の全ビルド");
  const { logs } = await workflow(two, failing("FAIL src/B2/x.ts"));
  assert.ok(logs.some((line) => /直しを、出力に出ている B2 に絞ります/.test(line)));
});

test("build workflow: 設計が、ビルドの中では確かめられないと挙げた基準は、未達と返っても数えない", async () => {
  const reply: Reply = (call) => (call.label.startsWith("レビュー") ? { findings: [], unmet: ["US-1.1 外部のサービスの実際の出力を確かめるテストが無い"] } : standard(call));
  const listed = await workflow(input({ unverifiable: ["US-1.1"] }), reply);
  assert.deepEqual(labels(listed.calls), ["実装 B1", "検証 B1", "レビュー B1"], "直しも停止もしない");
  assert.match(listed.calls[0]?.prompt ?? "", /ビルドの中では確かめられない基準（設計の同名の節に、いつ・誰が確かめるかがある[^\n]*: US-1\.1/);
  assert.match(listed.calls[2]?.prompt ?? "", /ビルドの中では確かめられない基準/, "レビューにも渡す");
  assert.ok(listed.logs.some((line) => /ビルドの中では確かめられない基準なので、B1 の未達に数えません: US-1\.1/.test(line)));
  assert.ok(labels((await workflow(input(), reply)).calls).includes("直し B1"), "挙げていなければ、未達として直す");
});

test("build workflow: 入力に marks があるときだけ、どのエージェントにも開始と終了の印を記録させる", async () => {
  const marked = await workflow(input({ marks: "HK build timing through 001-test --mark" }), (call) => (call.label.startsWith("レビュー") ? review("中") : standard(call)));
  for (const call of marked.calls) {
    const label = call.label.replaceAll("'", "'\\''");
    assert.ok(call.prompt.endsWith(`最初に「HK build timing through 001-test --mark '${label}' --edge start」、結果を返す直前に「HK build timing through 001-test --mark '${label}' --edge end」を実行する（時刻を記録するだけ。出力は読まなくてよい）`), call.label);
  }
  assert.ok(marked.calls.length >= 5);
  for (const call of (await workflow(input(), standard)).calls) assert.doesNotMatch(call.prompt, /所要の記録/);
});

test("build workflow: サイクルの next は、AI が決めた答えと、ユーザーに尋ねる答えの書き分けを示す", async () => {
  const asking: Reply = (call) => (call.label.startsWith("実装") ? work({ decisions: [decision] }) : standard(call));
  const next = (await workflow(input({ docs: stories }), asking)).result.next;
  assert.match(next, /「\*\*AI の答え\*\*」として根拠と一緒に書いて答える。失うものがある選択（推奨と違う・危険を残す・未達）と、決まらないものは、AI が決めずに1回にまとめてユーザーに尋ね、「\*\*回答\*\*」に書く/);
  assert.match(JSON.stringify((await workflow(input(), standard)).calls[0]?.schema ?? {}), /./);
});

test("compactAnswers: ユーザーの答えのある番号だけを、同意の在処として載せる", () => {
  const answers = { "B1:直し": { action: "accept" as const, text: "Q9 と同じ危険（Q14 で確かめた）。受け入れたこと にもある" } };
  assert.deepEqual(compactAnswers(answers), { "B1:直し": "accept Q9 Q14 受け入れたこと" }, "patch は番号を見分けない（在処にもならない）");
  assert.deepEqual(compactAnswers(answers, { consented: new Set(["Q9"]), ai: ["Q14"] }), { "B1:直し": "accept Q9", "AI の答え": "Q14" }, "サイクルでは、ユーザーの答えの番号だけが在処。AI の答えの番号は別に渡す");
  assert.deepEqual(compactAnswers(answers, { consented: new Set(), ai: [] }), { "B1:直し": "accept" }, "答えの文に書いただけの「受け入れたこと」は、在処にならない");
  assert.ok(SOURCE.includes(`const AI_KEY = '${AI_ANSWERS_KEY}'`), "workflows/build.js は import できないので、キーを写して同じに保つ");
});

test("parseBuilds・planWaves: 範囲のテスト（確かめる）を読み、直列にした組には重なったパスを添える", () => {
  const builds = parseBuilds("## ビルド\n\n- B1: 骨組み（基準: なし / 依存: なし / 触る: src/types/** / 確かめる: `npx tsc --noEmit`）\n- B2: API（基準: US-1.1 / 依存: B1 / 触る: src/api/** / 確かめる: npm test -- tests/api, tests/shared）\n");
  assert.deepEqual(builds.map((item) => [item.id, item.criteria, item.tests]), [["B1", [], "npx tsc --noEmit"], ["B2", ["US-1.1"], "npm test -- tests/api, tests/shared"]]);
  assert.throws(() => parseBuilds("## ビルド\n- B1: a（基準: なし / 試す: x）\n"), /「ビルド」の欄を読めません: 試す: x/);
  const annotated = parseBuilds("## ビルドの中では確かめられない基準 （無ければ「なし」）\n\n- B9: 節が違う（基準: なし）\n\n## ビルド （1つなら省く。並行に進められるか、1体に収まらないときに分ける）\n- B1: a（基準: US-1.1 / 依存: なし / 触る: src/a.ts）\n\n## インターフェース\n\n- B8: 節が違う（基準: なし）\n");
  assert.deepEqual(annotated.map((item) => item.id), ["B1"], "見出しに雛形の括弧書きが残っていても読み、名前の似た節とは取り違えない");
  const files = ["src/api/users.ts", "src/ui/list.tsx"];
  const plan = (...scopes: string[][]) => planWaves(scopes.map((scope, index) => ({ id: `B${index + 1}`, goal: "g", criteria: [], dependsOn: [], scope })), files);
  assert.deepEqual(plan(["src/api/**"], ["src/ui/**"]), { waves: [["B1", "B2"]], notices: [] });
  assert.match(plan(["src/**", "docs/a.md"], ["src/api/users.ts"]).notices.join(), /B1 と B2 は触るファイルが重なりうるので、並行にせず順に進める（src\/\*\* と src\/api\/users\.ts）/);
  assert.match(plan(["src/api/**"], []).notices.join(), /（B2 の「触る」が空）/);
});

test("build input: 基準を持たないビルドには突き合わせ先の節を求め、確かめられない基準と範囲のテストを入力に入れる", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n- [ ] US-1.2: b（出所: チケット）\n");
  const builds = "## ビルド\n\n- B1: 骨組み（基準: なし / 依存: なし / 触る: src/types/** / 確かめる: npx tsc --noEmit）\n- B2: API（基準: なし / 依存: B1 / 触る: src/api/**）\n- B3: 画面（基準: US-1.2 / 依存: B1 / 触る: src/ui/**）\n- B4: 結合（基準: US-1.1 / 依存: B2, B3 / 触る: tests/e2e/**）\n";
  const design = (extra: string) => write(directory, `${cycle}/design/design-delta.md`, `# 設計差分\n\n${builds}\n${extra}`);
  design("## インターフェース （骨組みが作り、ほかのビルドが守る形）\n\n（なし）\n");
  for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0);
  const make = (env: NodeJS.ProcessEnv = {}) => cliWith(directory, env, "build", "input", "through", "001", "--tests", "npm test", "--json");
  const refused = make().stderr;
  assert.match(refused, /受け入れ基準を持たないビルド（B1, B2）の突き合わせ先がありません/);
  assert.match(refused, /「## インターフェース」の節/);

  design("## インターフェース\n\n- `src/types/user.ts` の `User`（id・name）\n\n## ビルドの中では確かめられない基準\n\n- US-9.9: 無い基準\n");
  assert.match(make().stderr, /user-stories\.md に無い基準が「ビルドの中では確かめられない基準」にあります: US-9\.9/);
  design("## インターフェース\n\n- `src/types/user.ts` の `User`（id・name）\n\n## ビルドの中では確かめられない基準\n\n- US-1.1: 外部の翻訳サービスの実際の出力（確かめる: リリースの前に、運用の担当が本番の鍵で。Q5）\n");
  const made = JSON.parse(make().stdout) as { args: BuildInput; notices: string[] };
  assert.deepEqual(made.args.waves, [["B1"], ["B2", "B3"], ["B4"]], "骨組み → レイヤーごと（並行）→ 結合");
  assert.deepEqual(made.args.builds.map((item) => item.tests), ["npx tsc --noEmit", undefined, undefined, undefined]);
  assert.deepEqual(made.args.unverifiable, ["US-1.1"]);
  assert.match(made.args.marks ?? "", /hikyaku\.mts" build timing through 001-test --mark$/, "実行の記録を読めない環境では、印を記録させる");
  assert.match(made.notices.join(), /実行の記録を読めないので（いまのセッションの ID（CLAUDE_CODE_SESSION_ID）が分からない）/);

  // いまのセッションの記録を読めるなら、印は足さない
  const home = temporaryDirectory(t);
  write(home, "projects/-x/s1.jsonl", `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  const readable = JSON.parse(make({ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s1" }).stdout) as { args: BuildInput; notices: string[] };
  assert.equal(readable.args.marks, undefined);
  assert.deepEqual(readable.notices, []);
});

test("build input --answer: AI が尋ねずに決めた答えは by=ai で写し、同意の在処にせず、失うものがあれば受け付けない", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n");
  const questions = (text: string) => write(directory, `${cycle}/planning/questions.md`, text);
  questions("### Q9: 外から届く口を残すか\n**回答**: 残す\n**失うもの**: 社内の人なら誰でも消せる\n\n### Q14: 一覧の並び\n**AI の答え**: 新しい順。チケットに「最新を上に」とある\n");
  for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]]) assert.equal(spawnSync("git", args, { cwd: directory, env: testEnvironment() }).status, 0);
  succeeds(directory, "build", "input", "through", "001", "--tests", "npm test");
  const answer = (text: string) => cli(directory, "build", "input", "through", "001", "--answer", text, "--json");

  const decided = JSON.parse(answer("B1:実装:1=fix:Q14 のとおり\nB1:直し=accept:Q9 と同じ危険（Q14）").stdout) as { args: { answers: Record<string, string> } };
  assert.deepEqual(decided.args.answers, { "B1:実装:1": "fix", "B1:直し": "accept Q9", "AI の答え": "Q14" }, "AI の答えの番号は、同意の在処に載せず、別に渡す");
  // accept（このまま受け入れる）は、ユーザーの答えを指していなければ受け付けない（「失うもの」と書いたかという AI の申告に頼らない）
  for (const text of ["B1+B2:検証:1=accept:Q14 のとおり", "B1:レビュー=accept:ユーザーが受け入れたことにする", "B1:直し=accept:Q14。constraints の 受け入れたこと にある"]) {
    const unasked = answer(text);
    assert.equal(unasked.status, 1, text);
    assert.match(unasked.stderr, /accept（このまま受け入れる）に、ユーザーの答えがありません: B1[^\n]*\n[\s\S]*`\*\*回答\*\*`/);
  }
  assert.match(answer("AI の答え=fix:Q14").stderr, /答えのキーに使えません/);
  const records = readFileSync(join(directory, cycle, "decisions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
  const by = (summary: RegExp) => { const open = records.find((record) => record["record"] === "open" && summary.test(record["summary"] ?? "")); return [open?.["who"], records.find((record) => record["record"] === "decide" && record["id"] === open?.["id"])?.["by"]]; };
  assert.deepEqual([by(/^Q9 /), by(/^Q14 /)], [["user", "user"], ["ai", "ai"]]);
  const listed = succeeds(directory, "ledger", "list", "001", "--all");
  assert.match(listed, /Q14 一覧の並び: 新しい順。チケットに「最新を上に」とある（決めた人: AI）/, "一覧でも、AI が決めたものを見分けられる");
  assert.doesNotMatch(listed, /Q9 [^\n]*決めた人/);

  // 失うものがある選択は、AI が決められない
  questions("### Q15: 再試行を省くか\n**AI の答え**: 省く\n**失うもの**: 失敗した取り込みが、手で流し直すまで残る\n");
  const refused = answer("B1:レビュー=fix:Q15 のとおり");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /AI の答えに「失うもの」があります: Q15[\s\S]*ユーザーに尋ねてください[\s\S]*`\*\*回答\*\*` に書き直します/);
  assert.doesNotMatch(readFileSync(join(directory, cycle, "decisions.jsonl"), "utf8"), /Q15/, "受け付けなかった答えは写さない");
  // ユーザーが答えたら、その答えを by=user で写す
  questions("### Q15: 再試行を省くか\n**AI の答え**: 省く\n**回答**: 省く。手で流し直す\n**失うもの**: 失敗した取り込みが、手で流し直すまで残る\n");
  assert.deepEqual((JSON.parse(answer("B1:レビュー=accept:Q15 のとおり").stdout) as { args: { answers: Record<string, string> } }).args.answers["B1:レビュー"], "accept Q15");
  assert.match(readFileSync(join(directory, cycle, "decisions.jsonl"), "utf8"), /"decision":"consented","by":"user","input":"省く。手で流し直す"/);
});

test("build workflow: レビューが、AI が尋ねずに決めた答えの番号を同意の在処に挙げても、同意に数えない", async () => {
  const cited = (answers: Record<string, string>) => workflow({ ...input({ docs: stories }), answers }, (call) =>
    call.label.startsWith("レビュー") ? { findings: [risk({ consent: "Q14" })], unmet: [] } : call.label.startsWith("直し") ? work({ unfixed: ["F1"] }) : standard(call));
  assert.equal((await cited({})).result.finished, true, "ユーザーの答えの番号なら、止まらずに残す");
  const ai = await cited({ "AI の答え": "Q14 Q15" });
  assert.deepEqual([ai.result.finished, ai.result.stops.map((stop) => stop.answerKey)], [false, ["B1:直し"]], "AI の答えの番号だけなら、ユーザーに尋ねる");
  assert.match(ai.calls.find((call) => call.label === "直し B1")?.prompt ?? "", /F1 （残すならユーザーの同意が要る）/);
  const both = await workflow({ ...input({ docs: stories }), answers: { "AI の答え": "Q14" } }, (call) =>
    call.label.startsWith("レビュー") ? { findings: [risk({ consent: "Q14 と Q9" })], unmet: [] } : call.label.startsWith("直し") ? work({ unfixed: ["F1"] }) : standard(call));
  assert.equal(both.result.finished, true, "ユーザーの答えの番号も挙げていれば、同意済み");
});

test("build workflow: 確かめられない基準への未達の指摘は、止めないが、報告に残す", async () => {
  const { result } = await workflow(input({ unverifiable: ["US-1.1"] }), (call) => (call.label.startsWith("レビュー") ? { findings: [], unmet: ["US-1.1 処理そのものが無い"] } : standard(call)));
  assert.equal(result.finished, true);
  assert.deepEqual(result.remarks, ["B1 ビルドの中では確かめられない基準への、レビューの未達の指摘（止めていない）: US-1.1 処理そのものが無い"]);
});

test("build workflow: 前の段から回ってきた危険を実装で受け入れたら、直しのあとに同じ指摘でもう一度止まらない", async () => {
  const staged = input({ docs: stories, builds: [build("B1"), build("B2", { dependsOn: ["B1"], criteria: ["US-2.1"] })], waves: [["B1"], ["B2"]] });
  const reply: Reply = (call) =>
    call.label === "レビュー B1" ? { findings: [risk()], unmet: [] } : call.label === "直し B1" ? work({ unfixed: ["F1"], later: [{ finding: "F1", build: "B2" }] })
      : call.label === "実装 B2" ? work({ unfixed: ["F1"], decisions: [{ ...decision, finding: "F1" }] }) : call.label === "直し B2" ? work({ unfixed: ["F1"] }) : standard(call);
  const first = await workflow(staged, reply);
  assert.deepEqual(first.result.stops.map((stop) => stop.answerKey), ["B2:実装:1"]);
  // 回したときは log にしか出ていないので、止まる理由に危険の本文を添える（何に同意するのかを、ユーザーが読めるように）
  assert.match(first.result.stops[0]?.reason ?? "", /前の段から回ってきた、直していない危険への判断を含む/);
  assert.match(JSON.stringify(first.result.stops[0]), /F1 （残すならユーザーの同意が要る）\[重要度 低.*外から届く/);
  assert.match(first.result.next, /同じ危険への同意の番号/);
  const accepted = await workflow({ ...staged, answers: { "B2:実装:1": "accept Q9" } }, reply);
  assert.equal(accepted.result.finished, true, "同じ危険を、B2:直し でもう一度尋ねない");
  assert.deepEqual(accepted.calls.slice(0, first.calls.length), first.calls, "終わったエージェントへの指示は変えない");
  assert.match(accepted.calls.find((call) => call.label === "直し B2")?.prompt ?? "", /F1 （同意済み: 答え B2:実装:1。直さないなら unfixed に入れ、判断は求めない）/);
  assert.match(accepted.result.remarks.join(), /同意済みとして残した危険.*外から届く.*答え B2:実装:1/);
  // 指示に出すのは答えのキーだけ。答えの番号が増えても（questions.md を書き直すと変わる）、終わったエージェントへの指示は変わらない
  const renumbered = await workflow({ ...staged, answers: { "B2:実装:1": "accept Q9 Q10" } }, reply);
  assert.deepEqual(renumbered.calls, accepted.calls);
  // 同意の在処の無い受け入れでは進まない
  const bare = await workflow({ ...staged, answers: { "B2:実装:1": "accept" } }, reply);
  assert.deepEqual(bare.result.stops.map((stop) => stop.answerKey), ["B2:実装:1"]);
  assert.match(bare.result.stops[0]?.reason ?? "", /同意の在処（questions\.md の番号）が無い/);
  // 危険を指していない判断は、これまでどおり在処の無い accept で進む
  const other: Reply = (call) => (call.label === "実装 B2" ? work({ decisions: [decision] }) : reply(call));
  assert.equal((await workflow({ ...staged, answers: { "B2:実装:1": "accept" } }, other)).result.stops.some((stop) => stop.answerKey === "B2:実装:1"), false);
  // 受け入れたあとに、直しの役がコードで直した高の危険は、2回目のレビューが見る
  const high: Reply = (call) => (call.label === "レビュー B1" ? { findings: [risk({ severity: "高" })], unmet: [] } : call.label === "直し B2" ? work({ unfixed: [] }) : reply(call));
  assert.ok(labels((await workflow({ ...staged, answers: { "B2:実装:1": "accept Q9", "B1:レビュー": "accept Q9" } }, high)).calls).includes("2回目 B2"));
});

test("build workflow: 同じ指摘を2つのビルドへ回しても、片方の受け入れが、もう片方への指示を変えない", async () => {
  const staged = input({ docs: stories, builds: [build("B1"), build("B2", { dependsOn: ["B1"], criteria: ["US-2.1"] }), build("B3", { dependsOn: ["B1"], criteria: ["US-3.1"] })], waves: [["B1"], ["B2", "B3"]] });
  const reply: Reply = (call) =>
    call.label === "レビュー B1" ? { findings: [risk()], unmet: [] } : call.label === "直し B1" ? work({ unfixed: ["F1"], later: [{ finding: "F1", build: "B2" }, { finding: "F1", build: "B3" }] })
      : call.label === "実装 B2" ? work({ unfixed: ["F1"], decisions: [{ ...decision, finding: "F1" }] }) : call.label === "実装 B3" ? work({ unfixed: ["F1"], decisions: [decision] }) : standard(call);
  const partial = await workflow({ ...staged, answers: { "B3:実装:1": "fix Q8" } }, reply);
  const both = await workflow({ ...staged, answers: { "B3:実装:1": "fix Q8", "B2:実装:1": "accept Q9" } }, reply);
  assert.deepEqual(both.calls.slice(0, partial.calls.length), partial.calls);
  assert.match(both.calls.find((call) => call.label === "実装の続き B3")?.prompt ?? "", /F1 （残すならユーザーの同意が要る）/, "B3 に回した分は、B2 の答えでは同意済みにならない");
});

test("build workflow: 同意があって直さずに残した危険だけが高なら、2回目のレビューを起動しない。2回目に同意済みの高が返っても止まらない", async () => {
  const start = input({ docs: stories });
  const high = (extra: object = {}) => risk({ severity: "高", ...extra });
  const reply = (finding: object, unfixed: string[], second: object[] = []): Reply => (call) =>
    call.label.startsWith("レビュー") ? { findings: [finding], unmet: [] } : call.label.startsWith("直し") ? work({ unfixed }) : call.label.startsWith("2回目") ? { findings: second, unmet: [] } : standard(call);
  const left = await workflow(start, reply(high({ consent: "questions.md の Q6" }), ["F1"]));
  assert.deepEqual(labels(left.calls), ["実装 B1", "検証 B1", "レビュー B1", "直し B1", "検証 B1"], "直しの差分に見るものが無い");
  assert.equal(left.result.finished, true);
  // コードで直したなら、同意があっても直しを見る
  assert.ok(labels((await workflow(start, reply(high({ consent: "questions.md の Q6" }), []))).calls).includes("2回目 B1"));
  // 同意の無い高の危険は :直し で止まり、受け入れたあとは2回目を起動しない
  const asked = await workflow(start, reply(high(), ["F1"]));
  assert.deepEqual(asked.result.stops.map((stop) => stop.answerKey), ["B1:直し"]);
  const accepted = await workflow({ ...start, answers: { "B1:直し": "accept Q9" } }, reply(high(), ["F1"]));
  assert.deepEqual([accepted.result.finished, labels(accepted.calls).includes("2回目 B1")], [true, false]);
  // 「直す」と答えたものは、直ったかを2回目が見る（直らずに残っても、黙って終えない）
  assert.ok(labels((await workflow({ ...start, answers: { "B1:直し": "fix Q9" } }, reply(high(), ["F1"]))).calls).includes("2回目 B1"));
  // 害の残らない高があれば2回目を行い、そこで同意済みの危険が高で返っても、報告に並べるだけ
  const mixed: Reply = (call) => (call.label.startsWith("レビュー") ? review("高") : call.label.startsWith("2回目") ? { findings: [high({ consent: "questions.md の Q6" })], unmet: [] } : standard(call));
  const second = await workflow(start, mixed);
  assert.equal(second.result.finished, true);
  assert.match(second.result.remarks.join(), /同意済みとして残した危険.*Q6/);
  // 害の残らない高と一緒に、同意があって残した危険があれば、2回目には「挙げ直さない」と伝える（前回の高の指摘には入れない）
  const together: Reply = (call) => (call.label.startsWith("レビュー") ? { findings: [high({ consent: "questions.md の Q6" }), review("高").findings[0]], unmet: [] } : call.label.startsWith("直し") ? work({ unfixed: ["F1"] }) : standard(call));
  const again = (await workflow(start, together)).calls.find((call) => call.label === "2回目 B1")?.prompt ?? "";
  assert.match(again, /同意があって、直さずに残した危険（直しの対象ではない。[^\n]*\n- F1 （同意済み: questions\.md の Q6。[\s\S]*前回の高の指摘:\n- F2 /);
  assert.doesNotMatch(again.split("前回の高の指摘:")[1] ?? "", /F1 /);
  // 同意の無い高の危険と、害の残らない高は、これまでどおり止まる
  for (const finding of [high(), review("高").findings[0] as object]) {
    const stopped = await workflow(start, (call) => (call.label.startsWith("レビュー") ? review("高") : call.label.startsWith("2回目") ? { findings: [finding], unmet: [] } : standard(call)));
    assert.deepEqual(stopped.result.stops.map((stop) => stop.answerKey), ["B1:レビュー"]);
  }
});

test("build workflow: 検証で落ちたところが、この段のどの担当の範囲にも無ければ、1体にだけ範囲の外を直させる", async () => {
  const builds = [build("B1"), build("B2", { criteria: ["US-2.1"] }), build("B3", { criteria: ["US-3.1"], dependsOn: ["B1", "B2"], scope: ["tests/api.test.ts", "tests/e2e/**"] })];
  const staged = input({ builds, waves: [["B1", "B2"], ["B3"]] });
  const failing = (failure: string): Reply => {
    let checks = 0;
    return (call) => call.label.startsWith("検証") ? ((checks += 1) === 1 ? passed({ passed: false, failure }) : passed())
      : call.label.startsWith("実装") ? work({ files: [`src/${call.label.slice(-2)}/x.ts`] }) : standard(call);
  };
  const fixes = async (failure: string) => (await workflow(staged, failing(failure))).calls.filter((call) => call.label.startsWith("直し"));
  const outside = await fixes("not ok 3 - 応答の形\n  location: '/repo/tests/api.test.ts:12:1'");
  assert.deepEqual(labels(outside), ["直し B1"], "誰も直せない直しを、段の全ビルドに起動しない");
  assert.match(outside[0]?.prompt ?? "", /どの担当の範囲にも無い tests\/api\.test\.ts がある.*設計と契約のとおりなら、範囲の外のこのファイルの期待値を.*直してよい.*設計と契約に無い変化が原因なら、テストは変えずに decisions/);
  assert.deepEqual(labels(await fixes("FAIL tests/e2e/order.spec.ts")), ["直し B1"], "glob の範囲は、先頭のディレクトリで見る");
  assert.deepEqual(labels(await fixes("FAIL tests/api.test.ts\nat src/B2/x.ts:3")), ["直し B2"], "出力に出ているビルドがあれば、そのビルドに");
  assert.deepEqual(labels(await fixes("error in generated/client.ts")), ["直し B1", "直し B2"], "ほかの段の範囲が出ていなければ、これまでどおり");
  const { logs } = await workflow(staged, failing("FAIL tests/api.test.ts"));
  assert.ok(logs.some((line) => /この段の担当の範囲に無いので（tests\/api\.test\.ts）、B1 の1体に直させます/.test(line)));
  // この段の担当の範囲に入っているパスは、その担当が直せる
  const covered = input({ builds: [build("B1", { scope: ["src/B1/**", "tests/**"] }), builds[1] as object, builds[2] as object] as BuildInput["builds"], waves: [["B1", "B2"], ["B3"]] });
  assert.deepEqual(labels((await workflow(covered, failing("FAIL tests/api.test.ts"))).calls).filter((label) => label.startsWith("直し")), ["直し B1", "直し B2"]);
  // 後の段が親の glob を持っていても、出力に出ているのがこの段の範囲のファイルなら、外と読まない
  const parent = input({ builds: [build("B1", { scope: ["src/api/users/**"] }), build("B2", { criteria: ["US-2.1"], scope: ["src/api/orders/**"] }), build("B3", { criteria: ["US-3.1"], dependsOn: ["B1", "B2"], scope: ["src/api/**"] })], waves: [["B1", "B2"], ["B3"]] });
  assert.deepEqual(labels((await workflow(parent, failing("FAIL /repo/src/api/users/a.ts:3\nFAIL src/api/orders/b.ts"))).calls).filter((label) => label.startsWith("直し")), ["直し B1", "直し B2"]);
  const stray = (await workflow(parent, failing("FAIL src/api/users/a.ts\nFAIL src/api/router.ts:9"))).calls.filter((call) => call.label.startsWith("直し"));
  assert.deepEqual(labels(stray), ["直し B1"]);
  assert.match(stray[0]?.prompt ?? "", /どの担当の範囲にも無い src\/api\/router\.ts がある/);
});

test("build workflow: 直しの役に、数分を超える計測をさせず、同意が要る危険を注意書きのために後の段へ回させない", async () => {
  const staged = input({ builds: [build("B1"), build("B2", { dependsOn: ["B1"], criteria: ["US-2.1"] })], waves: [["B1"], ["B2"]] });
  const { calls } = await workflow(staged, (call) => (call.label.startsWith("レビュー") ? review("中") : standard(call)));
  const prompt = calls.find((call) => call.label === "直し B1")?.prompt ?? "";
  assert.match(prompt, /数分を超える計測（ベンチマークの流し直し・新旧の比較）が要るものは、測らずに unfixed に入れ、要る計測を理由に書く/);
  assert.match(prompt, /「残すならユーザーの同意が要る」ものを回せるのは、後の段がコードで危険そのものを無くすときだけ/);
});

test("build workflow: 検証のコマンド（commands.check）の無い入力では、何も起動しない", async () => {
  const old = input();
  const { result, calls } = await workflow({ ...old, commands: { criteria: old.commands.criteria, facts: old.commands.facts } }, standard);
  assert.deepEqual([result.started, calls.length], [false, 0]);
  assert.match(result.reason ?? "", /commands（build input で作り直す。途中のビルドは --continuing）/);
});

test("build workflow: 専任の指摘は、場所が絶対パスでも、そのファイルを変えたビルドに返す", async () => {
  const two = input({ security: true, builds: [build("B1"), build("B2", { criteria: ["US-2.1"] })], waves: [["B1", "B2"]] });
  const reply = (where: string): Reply => (call) =>
    call.label.startsWith("実装") ? work({ files: [`src/${call.label.slice(-2)}/x.ts`] }) : call.label.startsWith("セキュリティ") ? { findings: [{ ...review("中").findings[0], where }], unmet: [] } : standard(call);
  const fixes = async (where: string) => labels((await workflow(two, reply(where))).calls).filter((label) => label.startsWith("直し"));
  assert.deepEqual(await fixes("src/B2/x.ts:12"), ["直し B2"]);
  assert.deepEqual(await fixes("/repo/src/B2/x.ts:12"), ["直し B2"], "絶対パスの指摘を、段の先頭のビルドに渡さない（範囲の外なので直せない）");
  assert.deepEqual(await fixes("README.md:3、/repo/src/B2/x.ts:9（関数 f）"), ["直し B2"], "いくつか並んだ場所のうち、変えたファイルを指すもの");
  assert.deepEqual(await fixes("/repo/src/B2/x.tsx:1"), ["直し B1"], "名前の途中までの一致は、そのファイルではない");
  assert.deepEqual(await fixes("docs/guide.md:1"), ["直し B1"], "どのビルドの変えたファイルも指していなければ、段の先頭");
});

test("wholeInParallel: 並行するビルドの「確かめる」に全体のコマンドがあれば挙げる（範囲を絞ったコマンドと、並行しないビルドは挙げない）", () => {
  const build = (id: string, tests?: string) => ({ id, goal: "x", criteria: [], dependsOn: [], scope: [], ...(tests === undefined ? {} : { tests }) });
  const builds = [build("B1", "npm run lint"), build("B2", "npm test -- tests/a && npx tsc  --noEmit"), build("B3", "npm test -- tests/b && npx tsc -p packages/b"), build("B4")];
  const whole = "npm test && npx tsc --noEmit && npm run lint";
  assert.deepEqual(wholeInParallel({ builds, waves: [["B1"], ["B2", "B3", "B4"]] }, whole), ["B2（npx tsc --noEmit）"]);
  assert.deepEqual(wholeInParallel({ builds, waves: [["B1"], ["B2"], ["B3", "B4"]] }, whole), []);
});

test("build fallback: Workflow を使えないときの手順を、作業単位を埋めて出す", () => {
  const steps = fallbackSteps("HK", "through 001-x");
  assert.match(steps.join("\n"), /HK build criteria through 001-x --build B1 --record/);
  assert.match(steps.join("\n"), /HK build check through 001-x --build B1 --since/);
  // 順序は workflows/build.js と同じ（実装 → 検証 → レビュー → 直し → 検証 → 必要なら2回目）
  assert.deepEqual(steps.filter((line) => /^\d\./.test(line)).map((line) => /`(build-worker|change-reviewer|printf)|直しをコミット/.exec(line)?.[0]), ["`build-worker", "`printf", "`change-reviewer", "`build-worker", "直しをコミット", "`change-reviewer"]);
});
