/**
 * 承認の種類（確認と同意）— ステップ定義の consent / enabled と、エンジン・directive の扱い（原則11）
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ResolvedConfig } from "../scripts/lib/config.mts";
import { buildDirective, renderDirective, type Opened } from "../scripts/lib/steps/directive.mts";
import {
  consentOf,
  evaluate,
  isOn,
  lintApproval,
  lintManual,
  MANUAL_LIMIT,
  MANUAL_TOTAL_LIMIT,
  SKILL_LIMIT,
  type SkillSteps,
  type StepContext,
  type StepDefinition,
} from "../scripts/lib/steps/engine.mts";
import { SKILL_STEPS } from "../scripts/lib/steps/index.mts";
import { PATCH_STEPS } from "../scripts/lib/steps/patch.mts";
import { THROUGH_STEPS } from "../scripts/lib/steps/through.mts";
import { spawnSync } from "node:child_process";
import { cli, cliWith, repository, snapshot, succeeds, temporaryDirectory, testEnvironment, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const DELTA = `${CYCLE}/design/design-delta.md`;
const SESSION = "s-1";

const ctx = { config: {} as ResolvedConfig, cycle: undefined, unit: "through", unitDirectory: "/unused", events: [] } as StepContext;

function gate(overrides: Partial<StepDefinition>): StepDefinition {
  return { id: "G9", kind: "gate", title: "t", ask: "G9", ...overrides };
}

const now = () => ({ timing: "now" as const, reason: "r" });

// ---------------------------------------------------------------------------
// engine

test("engine: consent を持たない・false の定義は確認になり、関数なら回ごとの判定を返す", () => {
  assert.equal(consentOf({ id: "x", kind: "run", title: "t" }, ctx), false);
  assert.equal(consentOf(gate({ consent: false }), ctx), false);
  assert.deepEqual(consentOf(gate({ consent: () => ({ timing: "now", reason: "要件の合意" }) }), ctx), { timing: "now", reason: "要件の合意" });
  const byUnit = gate({ consent: (c) => (c.unit === "through" ? { timing: "now", reason: "r" } : false) });
  assert.deepEqual(consentOf(byUnit, ctx), { timing: "now", reason: "r" });
  assert.equal(consentOf(byUnit, { ...ctx, unit: "patch-202611-fix" }), false);
});

test("engine: on = when && (consent が now || enabled !== false)", () => {
  const yes = () => true;
  const no = () => false;
  assert.equal(isOn(gate({ when: yes, consent: now, enabled: no }), ctx), true, "同意の回は設定で外さない");
  assert.equal(isOn(gate({ when: yes, consent: false, enabled: no }), ctx), false);
  assert.equal(isOn(gate({ when: yes, consent: false, enabled: yes }), ctx), true);
  assert.equal(isOn(gate({ when: yes, consent: false }), ctx), true, "enabled の省略は有効");
  assert.equal(isOn({ id: "x", kind: "run", title: "t" }, ctx), true);
  assert.equal(isOn(gate({ when: no, consent: now, enabled: yes }), ctx), false, "構造の条件は同意でも外す");
});

test("engine: evaluate は同意の回のゲートを off にしない", () => {
  const skill: SkillSteps = {
    skill: "synthetic",
    steps: [gate({ id: "A", consent: now, enabled: () => false }), gate({ id: "B", consent: false, enabled: () => false })],
  };
  const statuses = evaluate(skill, ctx).steps.map((step) => `${step.definition.id}:${step.status}`);
  assert.deepEqual(statuses, ["A:pending", "B:off"]);
});

// ---------------------------------------------------------------------------
// directive（合成した定義）

function opened(definition: StepDefinition): Opened {
  const skill: SkillSteps = { skill: "synthetic", steps: [definition] };
  const config = {
    retired: [], context: { limit: 600_000 }, user: { engineer: true },
  } as unknown as ResolvedConfig;
  return { phase: "through", skill, ctx: { ...ctx, config } };
}

test("directive: 確認の回は確認として示し、同意の回は同意と理由を示す", () => {
  const later = opened(gate({ consent: false, enabled: () => true }));
  const directive = buildDirective(later, evaluate(later.skill, later.ctx));
  assert.equal(directive.approval, "confirm");
  assert.equal(directive.approvalReason, null);

  const consent = opened(gate({ consent: now }));
  const now_ = buildDirective(consent, evaluate(consent.skill, consent.ctx));
  assert.equal(now_.approval, "consent");
  assert.equal(now_.approvalReason, "r");

  const run = opened({ id: "x", kind: "run", title: "t" });
  assert.equal(buildDirective(run, evaluate(run.skill, run.ctx)).approval, undefined);

  // テキストの directive は、確認と同意を言い分ける
  const confirm = opened(gate({ consent: false }));
  const text = renderDirective(buildDirective(confirm, evaluate(confirm.skill, confirm.ctx)));
  assert.match(text, /承認: 確認/);
  assert.doesNotMatch(text, /承認: 同意/);
  assert.match(renderDirective(now_), /承認: 同意（r）/);
});

test("patch: P1（対応方針の合意）と P2（decisions・constraints の変更）は同意", () => {
  for (const id of ["P1", "P2"]) {
    const judged = consentOf(PATCH_STEPS.steps.find((step) => step.id === id) as StepDefinition, ctx);
    assert.ok(judged !== false && judged.reason !== "", id);
  }
});

test("through: G1（要件の合意）と G10 は同意で、G4 は確認の回を持たない（enabled は常に false）", () => {
  for (const id of ["G1", "G10"]) {
    const judged = consentOf(THROUGH_STEPS.steps.find((step) => step.id === id) as StepDefinition, ctx);
    assert.ok(judged !== false && judged.reason !== "", id);
  }
  const g4 = THROUGH_STEPS.steps.find((step) => step.id === "G4") as StepDefinition;
  assert.equal(consentOf(g4, ctx), false, "design の done が無ければ判定するものが無い");
  assert.equal(g4.enabled?.(ctx), false);
  assert.equal(isOn(g4, ctx), false, "同意が要らない回は手順に入らない");
});

// ---------------------------------------------------------------------------
// step lint

test("step lint: gate は consent を持ち、gate でないステップは consent / enabled を持たない", () => {
  const problems = lintApproval({
    skill: "synthetic",
    steps: [
      gate({ id: "G9" }),
      gate({ id: "G8", consent: false }),
      { id: "x", kind: "run", title: "t", consent: false },
      { id: "y", kind: "run", title: "t", enabled: () => true },
    ],
  });
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(problems[0] ?? "", /G9 が承認の種類/);
  assert.match(problems[1] ?? "", /x は gate でないのに consent/);
  assert.match(problems[2] ?? "", /y は gate でないのに enabled/);
});

test("step lint: 手順書の大きさはファイルごとに1回だけ報告し、SKILL.md と合わせた上限も見る", () => {
  const steps: StepDefinition[] = ["a", "b", "c"].map((id) => ({ id, kind: "run", title: "t" }));
  const skill = { steps, manual: { a: "x/references/one.md", b: "x/references/one.md", c: "x/references/two.md" } };
  const files: Record<string, string> = {
    "x/SKILL.md": "# x\n",
    "x/references/one.md": `## a\n\n## b\n${"あ".repeat(MANUAL_LIMIT)}`,
    "x/references/two.md": "## c\n",
  };
  const problems = lintManual(skill, (path) => files[path]);
  assert.equal(problems.filter((problem) => /one\.md が \d+ バイト/.test(problem)).length, 1, problems.join("\n"));
  assert.equal(problems.length, 1, "1ファイルだけが大きく、合計は上限の中");

  // どのファイルも上限の中でも、合わせて上限を超えれば報告する
  const part = `${"x".repeat(MANUAL_LIMIT - 100)}\n`;
  const many: StepDefinition[] = ["a", "b", "c", "d"].map((id) => ({ id, kind: "run", title: "t" }));
  const total = lintManual(
    { steps: many, manual: Object.fromEntries(many.map(({ id }) => [id, `x/references/${id}.md`])) },
    (path) => (path === "x/SKILL.md" ? "x".repeat(SKILL_LIMIT - 100) : `## ${path.slice("x/references/".length, -3)}\n${part}`),
  );
  assert.equal(total.length, 1, total.join("\n"));
  assert.match(total[0] ?? "", new RegExp(`x/SKILL\\.md と段階ごとの手順書の合計が \\d+ バイトです（上限は ${MANUAL_TOTAL_LIMIT}）`));

  // SKILL.md は、段階ごとの手順書より小さい上限で見る（圧縮のあとに付け直されるのは先頭だけ）
  const skillOnly = lintManual({ steps: [{ id: "a", kind: "run", title: "t" }], manual: { a: "x/references/a.md" } }, (path) => (path === "x/SKILL.md" ? "x".repeat(SKILL_LIMIT + 1) : "## a\n"));
  assert.deepEqual(skillOnly, [`skills/x/SKILL.md が ${SKILL_LIMIT + 1} バイトです（SKILL.mdの上限は ${SKILL_LIMIT}）`]);

  // 節が無い・ファイルが無い
  assert.deepEqual(lintManual({ steps: [{ id: "a", kind: "run", title: "t" }], manual: { a: "x/references/none.md" } }, () => undefined), ["skills/x/references/none.md に a の節（## a）がありません"]);
  for (const entry of SKILL_STEPS) assert.deepEqual(lintManual(entry, (path) => readFileSync(new URL(`../skills/${path}`, import.meta.url), "utf8")), [], entry.skill);
});

test("step lint: プラグイン本体のゲートはすべて承認の種類を持つ", () => {
  // step lint（CLI）は手順書の節の検査も含むので、承認の種類の検査だけを全スキルに掛ける
  assert.deepEqual(SKILL_STEPS.map((skill) => skill.skill).sort(), ["init", "patch", "through"]);
  for (const skill of SKILL_STEPS) assert.deepEqual(lintApproval(skill), [], skill.skill);
});

// ---------------------------------------------------------------------------
// CLI

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
}

/** サイクル 001-test を始めたワークスペース。rootLines はルートの設定の先頭に足す行 */
function workspaceWith(t: TestContext, ...rootLines: string[]): string {
  const directory = repository(t);
  succeeds(directory, "init", "--root", "docs/hikyaku");
  succeeds(directory, "cycle", "new", "test");
  const path = join(directory, ".hikyaku.config");
  writeFileSync(path, `${['base_branch = "main"', ...rootLines].join("\n")}\n${readFileSync(path, "utf8")}`);
  write(directory, "src/a.ts", "export const a = 1;\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "x");
  succeeds(directory, "start", "through", "001");
  return directory;
}

interface Directive {
  kind: string;
  step?: string;
  approval?: string;
  approvalReason?: string | null;
  args?: Record<string, unknown>;
  message?: string;
}

function env(t: TestContext): NodeJS.ProcessEnv {
  return { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: temporaryDirectory(t) };
}

function step(t: TestContext, directory: string, ...args: string[]): Directive {
  const result = cliWith(directory, env(t), "step", ...args, "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

function statuses(directory: string, phase: string): string[] {
  return (JSON.parse(succeeds(directory, "step", "status", phase, "001", "--json")).steps as { id: string; status: string }[])
    .map((entry) => `${entry.id}:${entry.status}`);
}

/** 企画を G1 の手前まで進める */
function upToG1(t: TestContext, directory: string): Directive {
  write(directory, `${CYCLE}/planning/user-stories.md`, "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n");
  return step(t, directory, "report", "through", "stories", "001", "--result", "done");
}

/** 設計を報告する。返り値は次の1手 */
function design(t: TestContext, directory: string, delta: string): Directive {
  step(t, directory, "report", "through", "G1", "001", "--result", "approved", "--input", "OK");
  write(directory, DELTA, delta);
  return step(t, directory, "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts");
}

const PLAIN = "# 設計差分\n\n## 運用する人の行動を変えること\n\nなし\n";
const OPERATION = "# 設計差分\n\n## 運用する人の行動を変えること\n\n- 年に1回、証明書を更新する\n";
/** v3 までのゲートとレビューのキー。廃止したので、書いてあっても読み飛ばす */
const RETIRED_OFF = ["user_stories_review = false", "codebase_survey_gate = false", "design_choice_gate = false", "architecture_gate = false", "plan_gate = false"];

test("through: G1 は同意として返り、廃止したゲートのキーで外そうとしても外れない", (t) => {
  for (const lines of [[], RETIRED_OFF]) {
    const directory = workspaceWith(t, ...lines);
    const directive = upToG1(t, directory);
    assert.deepEqual([directive.kind, directive.step, directive.approval], ["gate", "G1", "consent"]);
    assert.match(directive.approvalReason ?? "", /要件の合意/);
    assert.ok(statuses(directory, "through").includes("G1:pending"));
    assert.match(succeeds(directory, "step", "next", "through", "001"), /承認: 同意（要件の合意/);
  }
});

test("設定: user_stories_gate は値に関わらず読み飛ばして警告し、設定を書き換えず、G1 は外れない", (t) => {
  for (const value of ["false", "true"]) {
    const directory = workspaceWith(t);
    const path = join(directory, ".hikyaku.config");
    writeFileSync(path, `user_stories_gate = ${value}\n${readFileSync(path, "utf8")}`);
    const before = snapshot(directory);
    const result = cli(directory, "config", "--json");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).ignored, [`${path}: user_stories_gate`]);
    assert.match(result.stderr, /user_stories_gate は廃止したので効きません/);
    assert.deepEqual(snapshot(directory), before);
    assert.equal(upToG1(t, directory).step, "G1", value);
  }
});

test("設定: サイクル設定の user_stories_gate は読み飛ばし、step は止まらずに G1 を返す", (t) => {
  const directory = workspaceWith(t);
  write(directory, `${CYCLE}/.hikyaku.config`, "user_stories_gate = false\n");
  const ignored: string[] = JSON.parse(succeeds(directory, "config", "001", "--json")).ignored;
  assert.deepEqual(ignored.map((entry) => entry.replace(/^.*: /, "")), ["user_stories_gate"]);
  assert.ok(ignored[0]?.includes(`${CYCLE}/.hikyaku.config`));
  const directive = upToG1(t, directory);
  assert.deepEqual([directive.kind, directive.step, directive.approval], ["gate", "G1", "consent"]);
});

test("through: 同意が要る設計の回は G4 が同意として返り、step next は何も書き換えない", (t) => {
  const directory = workspaceWith(t, ...RETIRED_OFF);
  upToG1(t, directory);
  const g4 = design(t, directory, OPERATION);
  assert.deepEqual([g4.kind, g4.step, g4.approval], ["gate", "G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /運用する人の行動を変える/);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /承認: 同意（.*運用する人/);

  const before = snapshot(directory);
  step(t, directory, "next", "through", "001");
  assert.deepEqual(snapshot(directory), before, "step next は何も書き換えない");
  assert.equal(step(t, directory, "report", "through", "G4", "001", "--result", "approved", "--input", "よい").step, "build");
});

test("through: 同意が要らない設計の回は、G4 が手順に入らない", (t) => {
  const directory = workspaceWith(t);
  upToG1(t, directory);
  assert.equal(design(t, directory, PLAIN).step, "build");
  assert.ok(statuses(directory, "through").includes("G4:off"));
});
