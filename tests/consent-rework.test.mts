/**
 * マージの前に同意する項目を退けたときの、作り直しの経路（戻り先のステップ・pr の accepts・同意ゲートの args）。
 *
 * サイクル（through）は同意ゲートのステップを持たないので、退けは pr の accepts（consentProblem）が止める。
 * 同意ゲートのステップは patch の定義にだけ残る。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// ledger.mts を先に読む（steps/<skill>.mts から読むと、steps/index.mts との循環 import で未初期化の値を読む）
import { type DecideRecord, type LedgerItem, type OpenRecord, LEDGER_FILE } from "../scripts/lib/ledger.mts";
import { consentProblem, consentRejections, reworkStepOf } from "../scripts/lib/steps/consent.mts";
import { lintApproval, type SkillSteps, type StepContext } from "../scripts/lib/steps/engine.mts";
import { INIT_STEPS } from "../scripts/lib/steps/init.mts";
import { PATCH_STEPS } from "../scripts/lib/steps/patch.mts";
import { THROUGH_STEPS } from "../scripts/lib/steps/through.mts";
import { cli, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const PATCH = "patch-202611-fix";
const PATCH_DIR = "patches/202611/fix";

// ---------------------------------------------------------------------------
// 単体

/** サイクルの ctx。unit が through ならサイクルの直下、patch ならサイクルの中の patch の作業単位 */
function context(t: TestContext, unit = "through", overrides: Partial<StepContext> = {}): StepContext {
  const cycleDirectory = temporaryDirectory(t);
  const unitDirectory = join(cycleDirectory, unit === "through" ? "" : PATCH_DIR);
  mkdirSync(unitDirectory, { recursive: true });
  const config = { repoRoot: cycleDirectory } as unknown as StepContext["config"];
  return { config, cycle: { directory: cycleDirectory } as StepContext["cycle"], unit, unitDirectory, events: [], ...overrides };
}

const at = (minute: number) => `2026-11-17T00:${String(minute).padStart(2, "0")}:00.000Z`;

function open(id: string, overrides: Partial<OpenRecord> = {}): OpenRecord {
  return {
    record: "open", at: at(0), id, unit: "through", step: "build", type: "risk", summary: "キャッシュの無効化を遅らせる",
    when: "merge@through", who: "user", premises: ["app.data"], loses: "古いデータを返さない", ...overrides,
  };
}

function rejected(o: OpenRecord, when = at(10), unit = "through"): LedgerItem {
  const d: DecideRecord = { record: "decide", at: when, id: o.id, unit, decision: "rejected", by: "user", input: "受け入れない" };
  return { open: o, decisions: [d], latest: d };
}

function writeLedger(ctx: StepContext, relative: string, records: (OpenRecord | DecideRecord)[]): void {
  const directory = join(ctx.cycle?.directory ?? "", relative);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, LEDGER_FILE), records.map((record) => `${JSON.stringify(record)}\n`).join(""));
}

const done = (step: string, minute: number, skill = "through") => ({ at: at(minute), skill, step, result: "done" as const });

test("reworkStepOf: ゲートは対応する run へ戻す（G1→stories、G4→design、G10→candidates、P1→scope、P2→docs）", (t) => {
  const ctx = context(t);
  assert.equal(reworkStepOf(THROUGH_STEPS, "G1", ctx), "stories");
  assert.equal(reworkStepOf(THROUGH_STEPS, "G4", ctx), "design");
  assert.equal(reworkStepOf(THROUGH_STEPS, "G10", ctx), "candidates");
  const patch = context(t, PATCH);
  assert.equal(reworkStepOf(PATCH_STEPS, "P1", patch), "scope");
  assert.equal(reworkStepOf(PATCH_STEPS, "P2", patch), "docs");
});

test("reworkStepOf: 対応先が手順から外れていれば、ゲートより前で最も近い手順に入っている run へ戻す", () => {
  const skill: SkillSteps = {
    skill: "synthetic",
    steps: [
      { id: "questions", kind: "run", title: "t" },
      { id: "options", kind: "run", title: "t", when: () => false },
      { id: "G3", kind: "gate", title: "t", consent: false, reworks: "options" },
    ],
  };
  assert.equal(reworkStepOf(skill, "G3", {} as StepContext), "questions");
});

test("reworkStepOf: PR を作るステップから後ろで記録した事項は、その前で最も近い run へ戻す", (t) => {
  // サイクルは同意ゲートを持たないので、pr より前の run
  const ctx = context(t);
  assert.equal(reworkStepOf(THROUGH_STEPS, "pr", ctx), "candidates");
  assert.equal(reworkStepOf(THROUGH_STEPS, "publish", ctx), "candidates");
  // patch は publish より前の run。Draft PR を作る pr は実装より前なので、そのまま
  const patch = context(t, PATCH);
  assert.equal(reworkStepOf(PATCH_STEPS, "publish", patch), "docs");
  assert.equal(reworkStepOf(PATCH_STEPS, "pr", patch), "pr");
});

test("reworkStepOf: reworks の無いゲートは、それより前で最も近い手順に入っている run へ戻し、無ければ最初の run", () => {
  const skill: SkillSteps = {
    skill: "synthetic",
    steps: [
      { id: "G0", kind: "gate", title: "t", consent: false },
      { id: "a", kind: "run", title: "t" },
      { id: "b", kind: "run", title: "t", when: () => false },
      { id: "G", kind: "gate", title: "t", consent: false },
    ],
  };
  assert.equal(reworkStepOf(skill, "G", {} as StepContext), "a");
  assert.equal(reworkStepOf(skill, "G0", {} as StepContext), "a");
});

test("reworkStepOf: 手順に入っている run はそのまま、外れた run は前の run へ戻す", (t) => {
  const ctx = context(t);
  assert.equal(reworkStepOf(THROUGH_STEPS, "build", ctx), "build");
  assert.equal(reworkStepOf(THROUGH_STEPS, "design", ctx), "design");
  // fit は、予測ピークか並行サイクルとの重なりに当たった回だけ手順に入る
  assert.equal(reworkStepOf(THROUGH_STEPS, "fit", ctx), "design");
  assert.equal(reworkStepOf(THROUGH_STEPS, "fit", { ...ctx, events: [done("fit", 1)] }), "fit");
});

test("reworkStepOf: 内部スキルのステップは、それを呼ぶ call として扱い、同じ ID は記録の時刻までに最後に記録を残した内部スキルで見分ける", (t) => {
  // いまの定義に call は無いので、登録済みのスキル（through・patch。どちらも build を持つ）を呼ぶ合成の手順で確かめる
  const skill: SkillSteps = {
    skill: "synthetic",
    steps: [
      { id: "a", kind: "run", title: "t" },
      { id: "first", kind: "call", title: "t", call: "through" },
      { id: "b", kind: "run", title: "t" },
      { id: "second", kind: "call", title: "t", call: "patch" },
      { id: "off", kind: "call", title: "t", call: "init", when: () => false },
    ],
  };
  const ctx = context(t);
  assert.equal(reworkStepOf(skill, "G4", ctx), "first");
  assert.equal(reworkStepOf(skill, "P1", ctx), "second");
  assert.equal(reworkStepOf(skill, "register", ctx), "b", "call が手順から外れていれば前の run");
  const events = [done("design", 3, "through"), done("scope", 5, "patch")];
  assert.equal(reworkStepOf(skill, "build", { ...ctx, events }, at(6)), "second");
  assert.equal(reworkStepOf(skill, "build", { ...ctx, events }, at(4)), "first");
  assert.equal(reworkStepOf(skill, "build", ctx, at(4)), "first", "見分けられなければ手順で前の call");
});

test("lintApproval: ゲートの reworks は、それより前の run ステップでなければならない", () => {
  const bad: SkillSteps = {
    skill: "synthetic",
    steps: [
      { id: "a", kind: "run", title: "t" },
      { id: "G", kind: "gate", title: "t", consent: false, reworks: "b" },
      { id: "b", kind: "run", title: "t" },
      { id: "H", kind: "gate", title: "t", consent: false, reworks: "missing" },
      { id: "c", kind: "run", title: "t", reworks: "a" },
    ],
  };
  const problems = lintApproval(bad);
  assert.ok(problems.some((problem) => problem.includes("G の reworks")));
  assert.ok(problems.some((problem) => problem.includes("H の reworks")));
  assert.ok(problems.some((problem) => problem.includes("c は gate でないのに reworks")));
  for (const skill of [INIT_STEPS, THROUGH_STEPS, PATCH_STEPS]) assert.deepEqual(lintApproval(skill), [], skill.skill);
});

test("reworkStepOf: 記録の無い step・手順に無い step は最初の run、when が投げたら入っているとみなす", (t) => {
  const ctx = context(t);
  assert.equal(reworkStepOf(THROUGH_STEPS, undefined, ctx), "stories");
  assert.equal(reworkStepOf(THROUGH_STEPS, "unknown-step", ctx), "stories");
  const throwing: SkillSteps = {
    skill: "synthetic",
    steps: [{ id: "a", kind: "run", title: "t" }, { id: "b", kind: "run", title: "t", when: () => { throw new Error("x"); } }],
  };
  assert.equal(reworkStepOf(throwing, "b", {} as StepContext), "b");
});

test("consentRejections: 同じ単位は戻り先を退けより後に done で報告し直したかで分け、別の単位は returns", (t) => {
  const same = rejected(open("through.1-aaaa", { step: "G4" }));
  const other = rejected(open(`${PATCH}.1-bbbb`, { unit: PATCH, step: "build" }));
  const before = consentRejections("through", [same, other], context(t, "through", { events: [done("design", 5)] }));
  assert.deepEqual(before, { rework: [{ id: same.open.id, step: "design" }], reworked: [], returns: [other.open.id], resumed: [] }, "退けの前の報告は再開に数えない");
  const resumed = consentRejections("through", [other], context(t, "through", { events: [done("design", 11)] }));
  assert.deepEqual(resumed.resumed, [other.open.id], "退けのあとに報告がある（再開した）");
  // skippable な戻り先を作り直しで skipped にした回も作り直しに数える
  const late = rejected(open("through.2-cccc", { step: "pr" }));
  const skipped = consentRejections("through", [late], context(t, "through", { events: [{ at: at(11), skill: "through", step: "candidates", result: "skipped" as const, reason: "x" }] }));
  assert.deepEqual(skipped.reworked, [late.open.id]);
  const equal = consentRejections("through", [same], context(t, "through", { events: [done("design", 10)] }));
  assert.deepEqual(equal.reworked, [], "同じ時刻は作り直していない扱い");
  const after = consentRejections("through", [same], context(t, "through", { events: [done("design", 11)] }));
  assert.deepEqual(after, { rework: [], reworked: [same.open.id], returns: [], resumed: [] });
  // step restart の区切りより前の報告し直しは数えない
  const restart = { at: at(12), skill: "through", step: "*", result: "restart" as const };
  const restarted = consentRejections("through", [same], context(t, "through", { events: [done("design", 11), restart] }));
  assert.deepEqual(restarted.reworked, []);
});

test("consentProblem: 作り直していない退けは戻り先、別の単位で記録した退けは resolved まで受け付けない。作り直せば resolved の前でも受け付ける", (t) => {
  const ctx = context(t);
  const a = open("through.1-aaaa", { step: "G4" });
  writeLedger(ctx, "", [a, ...rejected(a).decisions]);
  const problem = consentProblem("through")(ctx) ?? "";
  assert.match(problem, /through\.1-aaaa → design/);
  assert.match(problem, /戻り先のステップ（design）/);
  assert.match(problem, /done で報告し直して/);
  assert.doesNotMatch(problem, /ユーザーの決定がありません/, "退けた項目を、決定の無い項目として重ねて挙げない");
  assert.equal(consentProblem("through")({ ...ctx, events: [done("design", 20)] }), undefined, "作り直したあと");

  // 戻り先が複数あれば、手順で最も前のものを示す
  const b = open("through.2-bbbb", { step: "build" });
  writeLedger(ctx, "", [a, b, ...rejected(a).decisions, ...rejected(b).decisions]);
  assert.match(consentProblem("through")(ctx) ?? "", /through\.1-aaaa → design, through\.2-bbbb → build）。戻り先のステップ（design）/);

  // サイクルの中の patch で記録した項目は、サイクルの手順では作り直せない
  const c = open(`${PATCH}.1-cccc`, { unit: PATCH });
  writeLedger(ctx, PATCH_DIR, [c]);
  writeLedger(ctx, "", [...rejected(c).decisions]);
  const back = consentProblem("through")(ctx) ?? "";
  assert.match(back, /patch-202611-fix\.1-cccc/);
  assert.match(back, /記録した作業単位で作り直して/);
  assert.match(back, /resolved/);
  // 退けのあとに作業を再開していれば、作り直しが済んだかを尋ねる
  const resumedProblem = consentProblem("through")({ ...ctx, events: [done("design", 20)] }) ?? "";
  assert.doesNotMatch(resumedProblem, /記録した作業単位で作り直して/);
  assert.match(resumedProblem, /作業を再開しています/);
  assert.match(resumedProblem, /--decision resolved/);
  const resolved: DecideRecord = { record: "decide", at: at(30), id: c.id, unit: "through", decision: "resolved", by: "user", input: "作り直した" };
  writeLedger(ctx, "", [...rejected(c).decisions, resolved]);
  assert.equal(consentProblem("through")(ctx), undefined);
});

// ---------------------------------------------------------------------------
// CLI（サイクルの手順）

interface Directive {
  kind: string;
  step?: string;
  args?: Record<string, unknown>;
}

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
}

function report(directory: string, step: string, ...extra: string[]): Directive {
  const result = cli(directory, "step", "report", "through", step, "001", ...extra, "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

/** 要件の合意まで終えたサイクル（現在地は design） */
function agreed(t: TestContext): string {
  const directory = workspace(t, true);
  const path = join(directory, ".hikyaku.config");
  writeFileSync(path, `base_branch = "main"\n${readFileSync(path, "utf8")}`);
  write(directory, "src/a.ts", "export const a = 1;\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "x");
  succeeds(directory, "start", "through", "001", "--no-fetch");
  write(directory, `${CYCLE}/planning/user-stories.md`, "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n");
  report(directory, "stories", "--result", "done");
  assert.equal(report(directory, "G1", "--result", "approved", "--input", "OK").step, "design");
  write(directory, `${CYCLE}/design/design-delta.md`, "# 設計差分\n\n## 運用する人の行動を変えること\n\nなし\n");
  write(directory, ".tmp/hikyaku-pr-through.md", "# x\n\n| 基準 | 確認 |\n|---|---|\n| US-1.1 | t |\n\nビルドの実行: Workflow（エージェント 3 体）\n");
  return directory;
}

/** design からビルドを終え、永続化の候補を skipped にする */
function fromDesign(directory: string): Directive {
  assert.equal(report(directory, "design", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts").step, "build");
  report(directory, "build", "--result", "done");
  return report(directory, "candidates", "--result", "skipped", "--reason", "同意が要る候補なし");
}

function decideByUser(directory: string, id: string, decision: string): void {
  succeeds(directory, "ledger", "decide", "through", id, "001", "--decision", decision, "--by", "user", "--input", "一覧を見て決めた");
}

test("CLI: 退けた項目は、戻り先を報告し直すまで pr を完了できない。作り直したあとも resolved まで未解決の退けに出る", (t) => {
  const directory = agreed(t);
  // 現在地は design
  const id = (JSON.parse(succeeds(
    directory, "ledger", "open", "through", "001", "--type", "risk", "--when", "merge", "--who", "user",
    "--summary", "キャッシュの無効化を遅らせる", "--premises", "app.data", "--loses", "古いデータを返さない", "--json",
  )) as { record: OpenRecord }).record;
  assert.equal(id.step, "design");
  assert.equal(fromDesign(directory).step, "G10", "決定の無いあいだは G10 が尋ねる");
  decideByUser(directory, id.id, "rejected");
  succeeds(directory, "cycle", "close", "001");
  const refused = cli(directory, "step", "report", "through", "pr", "001", "--result", "done");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /→ design/);
  assert.match(refused.stderr, /退けた項目を作り直していません/);

  // 戻り先を報告し直すと、後ろはやり直し。pr に戻ってくれば通る
  assert.equal(fromDesign(directory).step, "pr");
  assert.equal(report(directory, "pr", "--result", "done").step, "publish");

  const section = JSON.parse(succeeds(directory, "ledger", "pr-section", "through", "001", "--json")) as { section: string; rejected: string[] };
  assert.deepEqual(section.rejected, [id.id]);
  assert.match(section.section, /## 未解決の退け/);
  const status = JSON.parse(succeeds(directory, "cycle", "status", "001", "--json")) as { ledger: { rejected: { id: string }[] } };
  assert.deepEqual(status.ledger.rejected.map((item) => item.id), [id.id]);
  decideByUser(directory, id.id, "resolved");
  const cleared = JSON.parse(succeeds(directory, "ledger", "pr-section", "through", "001", "--json")) as { rejected: string[] };
  assert.deepEqual(cleared.rejected, []);
});
