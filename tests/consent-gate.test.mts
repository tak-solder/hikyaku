/**
 * マージの前にユーザーが同意する項目（when=merge@<作業単位> の risk・objection）と、ledger consent-list / pr-section。
 *
 * サイクル（through）は同意ゲートのステップを持たず、決定の無い項目は G10 が尋ね、pr の accepts（consentProblem）が
 * 決定を確かめる。同意ゲートのステップ（consentStep）は patch の定義にだけ残る。
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  consentItemsOf,
  isConsentItem,
  undecidedConsentItems,
  unitHasConsentItems,
  type DecideRecord,
  type Ledger,
  type LedgerItem,
  type OpenRecord,
} from "../scripts/lib/ledger.mts";
import { consentProblem } from "../scripts/lib/steps/consent.mts";
import type { SkillSteps, StepContext, StepDefinition } from "../scripts/lib/steps/engine.mts";
import { PATCH_STEPS } from "../scripts/lib/steps/patch.mts";
import { THROUGH_STEPS } from "../scripts/lib/steps/through.mts";
import { spawnSync } from "node:child_process";
import { cli, snapshot, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const PATCH = "patch-202611-fix";
const PATCH_DIR = "patches/202611/fix";

// ---------------------------------------------------------------------------
// 同意の対象（単体）

function open(id: string, overrides: Partial<OpenRecord> = {}): OpenRecord {
  return {
    record: "open", at: "2026-11-16T00:00:00.000Z", id, unit: "through", type: "risk", summary: "キャッシュの無効化を遅らせる",
    when: "merge@through", who: "user", premises: ["app.data"], loses: "古いデータを返さない", ...overrides,
  };
}

function decide(id: string, overrides: Partial<DecideRecord> = {}): DecideRecord {
  return { record: "decide", at: "2026-11-16T01:00:00.000Z", id, unit: "through", decision: "consented", by: "user", input: "同意する", ...overrides };
}

function item(o: OpenRecord, ds: DecideRecord[] = []): LedgerItem {
  return { open: o, decisions: ds, latest: ds[ds.length - 1] };
}

const ids = (items: LedgerItem[]) => items.map((entry) => entry.open.id);

test("isConsentItem: when=merge@その単位・who=user の risk / objection だけが対象で、記録した単位は問わない", () => {
  assert.equal(isConsentItem(item(open("a")), "through"), true);
  assert.equal(isConsentItem(item(open("a", { type: "objection", harm: "中" })), "through"), true);
  assert.equal(isConsentItem(item(open("a", { unit: "patch-202611-fix" })), "through"), true, "別の単位で記録した事項");
  assert.equal(isConsentItem(item(open("a", { type: "question" })), "through"), false);
  assert.equal(isConsentItem(item(open("a", { type: "provisional" })), "through"), false);
  assert.equal(isConsentItem(item(open("a", { who: "ai:through" })), "through"), false);
  assert.equal(isConsentItem(item(open("a", { when: "merge@patch-202611-fix" })), "through"), false);
  assert.equal(isConsentItem(item(open("a", { when: "close" })), "through"), false);
  const ledger: Ledger = { items: [item(open("x")), item(open("y", { when: "merge@patch-202611-fix" })), item(open("z", { unit: "patch-202611-fix" }))], orphans: [] };
  assert.deepEqual(ids(consentItemsOf(ledger, "through")), ["x", "z"]);
});

test("undecidedConsentItems: ユーザーの consented / decided / resolved を決定として数え、最新の決定で判定する", () => {
  assert.deepEqual(ids(undecidedConsentItems([item(open("none"))])), ["none"]);
  for (const decision of ["consented", "decided", "resolved"] as const) {
    assert.deepEqual(ids(undecidedConsentItems([item(open("a"), [decide("a", { decision })])])), [], decision);
  }
  assert.deepEqual(ids(undecidedConsentItems([item(open("a"), [decide("a", { decision: "rejected" })])])), ["a"], "rejected は数えない");
  assert.deepEqual(ids(undecidedConsentItems([item(open("a"), [decide("a"), decide("a", { decision: "rejected", at: "2026-11-16T02:00:00.000Z" })])])), ["a"]);
  assert.deepEqual(ids(undecidedConsentItems([item(open("a"), [decide("a", { decision: "rejected" }), decide("a", { decision: "resolved", at: "2026-11-16T02:00:00.000Z" })])])), []);
  assert.deepEqual(ids(undecidedConsentItems([item(open("a"), [decide("a", { by: "ai:through" })])])), ["a"], "ユーザーの決定でない");
});

test("undecidedConsentItems: 害が高の異議は受け入れの言葉の無い consented を数えない（中は数える）", () => {
  const high = open("h", { type: "objection", harm: "高" });
  assert.deepEqual(ids(undecidedConsentItems([item(high, [decide("h")])])), ["h"]);
  assert.deepEqual(ids(undecidedConsentItems([item(high, [decide("h", { accepts: "  " })])])), ["h"]);
  assert.deepEqual(ids(undecidedConsentItems([item(high, [decide("h", { accepts: "古いデータが返ることを受け入れる" })])])), []);
  assert.deepEqual(ids(undecidedConsentItems([item(high, [decide("h", { decision: "decided" })])])), []);
  assert.deepEqual(ids(undecidedConsentItems([item(high, [decide("h", { decision: "resolved" })])])), [], "作り直したあとの resolved");
  assert.deepEqual(ids(undecidedConsentItems([item(open("m", { type: "objection", harm: "中" }), [decide("m")])])), []);
});

test("unitHasConsentItems: その単位のファイル1つだけを読み、読めなければ true（安全側）", (t) => {
  const directory = temporaryDirectory(t);
  assert.equal(unitHasConsentItems(directory, "through"), false, "ファイルが無い");
  const path = join(directory, "decisions.jsonl");
  writeFileSync(path, `${JSON.stringify(open("b.1", { when: "merge@patch-202611-fix" }))}\n${JSON.stringify(open("b.2", { type: "question" }))}\n`);
  assert.equal(unitHasConsentItems(directory, "through"), false, "対象が無い");
  writeFileSync(path, `${JSON.stringify(open("b.3"))}\n`);
  assert.equal(unitHasConsentItems(directory, "through"), true);
  writeFileSync(path, `${JSON.stringify(open("b.2", { type: "question" }))}\n{broken\n`);
  assert.equal(unitHasConsentItems(directory, "through"), true, "壊れていれば手順に入れる");
});

// ---------------------------------------------------------------------------
// 手順への配置（単体）

function stepOf(skill: SkillSteps, id: string): StepDefinition {
  const definition = skill.steps.find((step) => step.id === id);
  assert.ok(definition, `${skill.skill} に ${id} が無い`);
  return definition;
}

function stepIds(skill: SkillSteps): string[] {
  return skill.steps.map((step) => step.id);
}

/** サイクルのディレクトリに、作業単位ごとの decisions.jsonl を書いて ctx を作る（"" はサイクルの直下 = through） */
function context(t: TestContext, unit: string, records: Record<string, (OpenRecord | DecideRecord)[]>, overrides: Partial<StepContext> = {}): StepContext {
  const cycleDirectory = temporaryDirectory(t);
  for (const [relative, lines] of Object.entries(records)) {
    mkdirSync(join(cycleDirectory, relative), { recursive: true });
    writeFileSync(join(cycleDirectory, relative, "decisions.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  }
  const unitDirectory = join(cycleDirectory, unit === "through" ? "" : PATCH_DIR);
  mkdirSync(unitDirectory, { recursive: true });
  return {
    config: {} as StepContext["config"],
    cycle: { directory: cycleDirectory } as StepContext["cycle"],
    unit, unitDirectory, events: [], ...overrides,
  };
}

/** サイクルの中の patch で記録した、その patch のマージの前に同意する項目 */
const patchOpen = (id: string, overrides: Partial<OpenRecord> = {}) => open(id, { unit: PATCH, when: `merge@${PATCH}`, ...overrides });

test("配置: サイクル（through）も patch も同意ゲートのステップを持たず、サイクルは pr の accepts が決定を確かめる", () => {
  assert.ok(!stepIds(THROUGH_STEPS).includes("consent"));
  assert.ok(stepOf(THROUGH_STEPS, "pr").accepts);
  assert.ok(!stepIds(PATCH_STEPS).includes("consent"));
  assert.ok(stepOf(PATCH_STEPS, "publish").accepts);
});

test("consentProblem: 決定が足りなければ ID と、その場で示す案内を返す", (t) => {
  const ctx = context(t, "through", { "": [open("through.1-aaaa"), open("through.2-bbbb"), decide("through.2-bbbb")] });
  const problem = stepOf(THROUGH_STEPS, "pr").accepts?.({ ...ctx, cycle: { directory: ctx.cycle?.directory, record: { status: "closed" } } as StepContext["cycle"] }) ?? "";
  assert.match(problem, /through\.1-aaaa/);
  assert.doesNotMatch(problem, /through\.2-bbbb/);
  assert.match(problem, /その場で/);
  assert.match(problem, /ledger consent-list through/);
  assert.match(problem, /ledger decide through <ID> --decision/);
  assert.doesNotMatch(problem, /consent\.md/);
  assert.equal(consentProblem("through")(ctx), problem, "pr の accepts は consentProblem を最初に確かめる");
  assert.equal(consentProblem("through")({ ...ctx, cycle: undefined }), undefined, "サイクルに属さない");
  assert.equal(consentProblem("through")(context(t, "through", {})), undefined, "対象が無い");

  // 別の作業単位で記録した対象も、その場で示す案内で止める
  const cross = consentProblem("patch")(context(t, PATCH, { "": [patchOpen("through.1-aaaa", { unit: "through" })] })) ?? "";
  assert.match(cross, /through\.1-aaaa/);
  assert.match(cross, /その場で/);
});

test("consentProblem: 記録を読めなければ受け付けない（安全側）", (t) => {
  const ctx = context(t, "through", { "": [] });
  writeFileSync(join(ctx.unitDirectory, "decisions.jsonl"), "{broken\n");
  assert.match(consentProblem("through")(ctx) ?? "", /読めず/);
});

// ---------------------------------------------------------------------------
// CLI（サイクルの手順）

interface Directive {
  kind: string;
  step?: string;
  ask?: string;
  approval?: string;
  note?: string;
  args?: Record<string, unknown>;
}

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
}

function next(directory: string): Directive {
  return (JSON.parse(succeeds(directory, "step", "next", "through", "001", "--json")) as { directive: Directive }).directive;
}

function report(directory: string, step: string, ...extra: string[]): Directive {
  const result = cli(directory, "step", "report", "through", step, "001", ...extra, "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

const prRefused = (directory: string) => cli(directory, "step", "report", "through", "pr", "001", "--result", "done");

/** サイクルを始めたワークスペース（企画の前） */
function started(t: TestContext): string {
  const directory = workspace(t, true);
  const path = join(directory, ".hikyaku.config");
  writeFileSync(path, `base_branch = "main"\n${readFileSync(path, "utf8")}`);
  write(directory, "src/a.ts", "export const a = 1;\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "x");
  succeeds(directory, "start", "through", "001", "--no-fetch");
  return directory;
}

/** ビルドを終えたところ（次は candidates）まで進める。確認だけの G4 は手順に入らない */
function built(t: TestContext): string {
  const directory = started(t);
  write(directory, `${CYCLE}/planning/user-stories.md`, "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n");
  report(directory, "stories", "--result", "done");
  report(directory, "G1", "--result", "approved", "--input", "OK");
  write(directory, `${CYCLE}/design/design-delta.md`, "# 設計差分\n\n## 運用する人の行動を変えること\n\nなし\n");
  report(directory, "design", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts");
  assert.equal(report(directory, "build", "--result", "done").step, "candidates");
  write(directory, ".tmp/hikyaku-pr-through.md", "# x\n\n| 基準 | 確認 |\n|---|---|\n| US-1.1 | t |\n\nビルドの実行: Workflow（エージェント 3 体）\n");
  return directory;
}

const skipCandidates = (directory: string) => report(directory, "candidates", "--result", "skipped", "--reason", "同意が要る候補なし");

function openRisk(directory: string, summary = "キャッシュの無効化を遅らせる", type = "risk"): string {
  const output = succeeds(
    directory, "ledger", "open", "through", "001", "--type", type, "--when", "merge", "--who", "user",
    "--summary", summary, "--premises", "app.data", "--loses", "古いデータを返さない", "--json",
  );
  return (JSON.parse(output) as { record: OpenRecord }).record.id;
}

function decideByUser(directory: string, id: string, decision = "consented"): void {
  succeeds(directory, "ledger", "decide", "through", id, "001", "--decision", decision, "--by", "user", "--input", "一覧を見て決めた");
}

const escaped = (id: string) => new RegExp(id.replace(".", "\\."));

test("CLI: 対象が無ければ pr を完了でき、PR の本文を終えたあとに対象が足されても手順を戻さない", (t) => {
  const directory = built(t);
  assert.equal(skipCandidates(directory).step, "pr");
  succeeds(directory, "cycle", "close", "001");
  assert.equal(report(directory, "pr", "--result", "done").step, "publish");
  // pr を終えたあとに対象が足されても、承認の無いゲートを前に戻さない（終えた pr をやり直しにしない）
  openRisk(directory);
  assert.equal(next(directory).step, "publish");
});

test("CLI: 決定の無い対象は G10 が尋ね、サイクルを閉じる前にユーザーの決定を求める", (t) => {
  const directory = built(t);
  const id = openRisk(directory);
  const gate = skipCandidates(directory);
  assert.deepEqual([gate.kind, gate.step, gate.approval], ["gate", "G10", "consent"]);
  assert.match(JSON.stringify(gate.args?.["userItems"]), escaped(id));
  assert.match(succeeds(directory, "step", "next", "through", "001"), escaped(id), "テキストの directive でも ID が読める");
  // 現在地の G10 を飛ばして pr は報告できない
  assert.equal(prRefused(directory).status, 1);
  const closing = cli(directory, "cycle", "close", "001");
  assert.equal(closing.status, 1);
  assert.match(closing.stderr, escaped(id));
  // ユーザーの決定を記録すれば、尋ねるものが無くなって G10 は手順から外れる
  decideByUser(directory, id);
  assert.equal(next(directory).step, "pr");
  succeeds(directory, "cycle", "close", "001");
  assert.equal(report(directory, "pr", "--result", "done").step, "publish");
});

test("CLI: merge@through の未決の事項は、pr に来たときに期限が来る", (t) => {
  const directory = built(t);
  const question = (JSON.parse(succeeds(
    directory, "ledger", "open", "through", "001", "--type", "question", "--when", "merge", "--who", "ai:through", "--summary", "文言", "--json",
  )) as { record: OpenRecord }).record.id;
  const timing = () =>
    ((JSON.parse(succeeds(directory, "ledger", "list", "001", "--json")) as { open: { id: string; timing: string }[] }).open.find((entry) => entry.id === question))?.timing;
  assert.equal(timing(), "pending");
  assert.equal(skipCandidates(directory).step, "pr");
  assert.equal(timing(), "due");
});

test("CLI: G10 のあとに決定の無い対象が足されると、pr の accepts が止め、その場で示す案内を返す", (t) => {
  const directory = built(t);
  assert.equal(skipCandidates(directory).step, "pr");
  succeeds(directory, "cycle", "close", "001");
  const id = openRisk(directory);
  const before = snapshot(directory);
  const refused = prRefused(directory);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, escaped(id));
  assert.match(refused.stderr, /ledger consent-list through/);
  assert.doesNotMatch(refused.stderr, /consent\.md/);
  assert.deepEqual(snapshot(directory), before, "pr を記録しない");
  decideByUser(directory, id, "decided");
  assert.equal(report(directory, "pr", "--result", "done").step, "publish");
});

test("CLI: 高の異議は受け入れの言葉の無い consented では pr を完了できない", (t) => {
  const directory = built(t);
  // merge@ の異議は ledger open では書けない。記録の形だけを置く
  const id = "through.9-aaaa";
  const path = join(directory, CYCLE, "decisions.jsonl");
  writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify(open(id, {
    type: "objection", harm: "高", summary: "個人データをログに残す", at: new Date().toISOString(),
  }))}\n`);
  decideByUser(directory, id);
  assert.equal(skipCandidates(directory).step, "pr", "決定のある項目は G10 を出さない");
  succeeds(directory, "cycle", "close", "001");
  const refused = prRefused(directory);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, escaped(id));
  succeeds(directory, "ledger", "decide", "through", id, "001", "--decision", "consented", "--by", "user", "--input", "進める", "--accepts", "ログに残ることを受け入れる");
  assert.equal(report(directory, "pr", "--result", "done").step, "publish");
});

// ---------------------------------------------------------------------------
// ledger consent-list / pr-section

test("ledger consent-list: 1項目3行と決定の状態の見出し、--full で全文、--json で項目と決定", (t) => {
  const directory = started(t);
  assert.match(succeeds(directory, "ledger", "consent-list", "through", "001"), /同意する項目はありません。\n決定が足りない項目: なし/);
  const a = openRisk(directory);
  const b = openRisk(directory, "移行を後回しにする");
  decideByUser(directory, b);
  const before = snapshot(directory);
  const text = succeeds(directory, "ledger", "consent-list", "through", "001");
  assert.match(text, /2 件（決定が足りない 1 件）/);
  assert.match(text, new RegExp(`${a.replace(".", "\\.")}（受け入れたリスク）\\[決定なし\\]\\n  受け入れたリスク: キャッシュの無効化を遅らせる\\n  拠り所の前提: app\\.data\\n  失うもの: 古いデータを返さない`));
  assert.match(text, new RegExp(`${b.replace(".", "\\.")}（受け入れたリスク）\\[決定あり（consented）\\]`));
  assert.doesNotMatch(text, /記録した単位/);
  assert.match(text, new RegExp(`\\n決定が足りない項目: ${a.replace(".", "\\.")}\\n?$`), "最後の行に決定が足りない項目");
  const full = succeeds(directory, "ledger", "consent-list", "through", "001", "--full");
  assert.match(full, /いつ: merge@through/);
  assert.match(full, /記録した単位: through/);
  assert.match(full, /決定: .* consented（ユーザー・through） 答え「一覧を見て決めた」/);
  const json = JSON.parse(succeeds(directory, "ledger", "consent-list", "through", "001", "--json")) as {
    items: { id: string; decided: boolean; premises: string[]; loses: string; decisions: unknown[] }[]; undecided: string[];
  };
  assert.deepEqual(json.items.map((entry) => [entry.id, entry.decided, entry.decisions.length]), [[a, false, 0], [b, true, 1]]);
  assert.deepEqual(json.items[0]?.premises, ["app.data"]);
  assert.deepEqual(json.undecided, [a]);
  assert.deepEqual(snapshot(directory), before, "書き込まない");
});

test("ledger pr-section: 中身のある節だけを出し、どれも無ければ空", (t) => {
  const directory = started(t);
  assert.equal(succeeds(directory, "ledger", "pr-section", "through", "001").trim(), "");
  const accepted = openRisk(directory);
  decideByUser(directory, accepted);
  const undecided = openRisk(directory, "ログの保持を延ばす");
  const rejected = openRisk(directory, "退けた案");
  decideByUser(directory, rejected, "rejected");
  const question = (JSON.parse(succeeds(
    directory, "ledger", "open", "through", "001", "--type", "provisional", "--when", "merge", "--who", "user", "--summary", "暫定の文言", "--json",
  )) as { record: OpenRecord }).record.id;
  const resolvedLater = openRisk(directory, "後で解決");
  decideByUser(directory, resolvedLater, "rejected");
  decideByUser(directory, resolvedLater, "resolved");

  const before = snapshot(directory);
  const text = succeeds(directory, "ledger", "pr-section", "through", "001");
  const order = ["## 受け入れたリスク（事後同意）", "**同意の決定が無い項目**", "## 未解決の退け", "## マージの前に決める事項"].map((heading) => text.indexOf(heading));
  assert.ok(order.every((index, i) => index !== -1 && (i === 0 || index > (order[i - 1] ?? 0))), text);
  const acceptedPart = text.slice(0, text.indexOf("**同意の決定が無い項目**"));
  assert.match(acceptedPart, escaped(accepted));
  assert.doesNotMatch(acceptedPart, escaped(undecided), "決定の無い項目を「受け入れた」の下に出さない");
  const undecidedPart = text.slice(text.indexOf("**同意の決定が無い項目**"), text.indexOf("## 未解決の退け"));
  assert.match(undecidedPart, escaped(undecided));
  assert.doesNotMatch(undecidedPart, escaped(rejected), "退けた項目は未解決の退けにだけ出す");
  assert.match(text.slice(text.indexOf("## 未解決の退け")), escaped(rejected));
  assert.match(text.slice(text.indexOf("## マージの前に決める事項")), escaped(question));
  assert.doesNotMatch(text, /## 期限を過ぎた事項/);
  const json = JSON.parse(succeeds(directory, "ledger", "pr-section", "through", "001", "--json")) as Record<string, unknown>;
  assert.deepEqual([json["accepted"], json["undecided"], json["rejected"], json["beforeMerge"], json["overdue"]], [[accepted, resolvedLater], [undecided], [rejected], [question], []]);
  assert.equal(json["section"], text.trimEnd());
  assert.equal(json["markdown"], undefined, "本文は section の1つだけ");
  assert.deepEqual(snapshot(directory), before, "書き込まない");
});

test("ledger pr-section: 期限を過ぎた未決の事項を出す", (t) => {
  const directory = built(t);
  // 過ぎたゲート（G1）を期限にした事項
  const path = join(directory, CYCLE, "decisions.jsonl");
  const overdue = "through.9-aaaa";
  writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify(open(overdue, { type: "question", when: "gate:G1@through", summary: "企画の問い", at: "2026-01-01T00:00:00.000Z" }))}\n`);
  const text = succeeds(directory, "ledger", "pr-section", "through", "001");
  assert.match(text, /## 期限を過ぎた事項/);
  assert.match(text, escaped(overdue));
});
