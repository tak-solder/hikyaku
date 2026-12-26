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
const deferred = () => ({ timing: "deferred" as const, reason: "r" });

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
  assert.equal(isOn(gate({ when: yes, consent: deferred, enabled: no }), ctx), false, "deferred の回は enabled で決まる");
  assert.equal(isOn(gate({ when: yes, consent: deferred, enabled: yes }), ctx), true);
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
    retired: [], context: { limit: 600_000, estimateRatio: 0.9, mergeRatio: 2 / 3 }, consent: { deferred: undefined }, user: { engineer: true },
  } as unknown as ResolvedConfig;
  return { phase: "through", skill, ctx: { ...ctx, config } };
}

test("directive: deferred の回は確認として示し、now は同意と理由を示す", () => {
  const later = opened(gate({ consent: deferred, enabled: () => true }));
  const directive = buildDirective(later, evaluate(later.skill, later.ctx), { measure: false });
  assert.equal(directive.approval, "confirm");
  assert.equal(directive.approvalReason, null);

  const consent = opened(gate({ consent: now }));
  const now_ = buildDirective(consent, evaluate(consent.skill, consent.ctx), { measure: false });
  assert.equal(now_.approval, "consent");
  assert.equal(now_.approvalReason, "r");

  const run = opened({ id: "x", kind: "run", title: "t" });
  assert.equal(buildDirective(run, evaluate(run.skill, run.ctx), { measure: false }).approval, undefined);

  // テキストの directive は、確認と同意を言い分ける
  const confirm = opened(gate({ consent: false }));
  const text = renderDirective(buildDirective(confirm, evaluate(confirm.skill, confirm.ctx), { measure: false }));
  assert.match(text, /承認: 確認/);
  assert.doesNotMatch(text, /承認: 同意/);
  assert.match(renderDirective(now_), /承認: 同意（r）/);
});

test("patch: P1（対応方針の合意）と P2（decisions・constraints の変更）は同意", () => {
  for (const id of ["P1", "P2"]) {
    const judged = consentOf(PATCH_STEPS.steps.find((step) => step.id === id) as StepDefinition, ctx);
    assert.ok(judged !== false && judged.timing === "now" && judged.reason !== "", id);
  }
});

test("through: G1（要件の合意）と G10 は同意で、G4 は確認の回を持たない（enabled は常に false）", () => {
  for (const id of ["G1", "G10"]) {
    const judged = consentOf(THROUGH_STEPS.steps.find((step) => step.id === id) as StepDefinition, ctx);
    assert.ok(judged !== false && judged.timing === "now" && judged.reason !== "", id);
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

/** 指定の profile のサイクル 001-test を始めたワークスペース（profile は cycles.md が正） */
function workspaceWith(t: TestContext, profile: string, ...rootLines: string[]): string {
  const directory = repository(t);
  succeeds(directory, "init", "--root", "docs/hikyaku");
  succeeds(directory, "cycle", "new", "test");
  const cycles = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(cycles, readFileSync(cycles, "utf8").replace("| active | standard |", `| active | ${profile.padEnd(8)} |`));
  const path = join(directory, ".hikyaku.config");
  writeFileSync(path, `${['base_branch = "main"', ...rootLines].join("\n")}\n${readFileSync(path, "utf8")}`);
  assert.equal(JSON.parse(succeeds(directory, "config", "001", "--json")).profile, profile);
  write(directory, "src/a.ts", "export const a = 1;\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "x");
  succeeds(directory, "start", "through", "001", "--no-fetch");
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
const ALL_OFF = ["user_stories_review = false", "codebase_survey_gate = false", "design_choice_gate = false", "architecture_gate = false", "plan_gate = false"];

for (const profile of ["express", "economy", "standard", "thorough"]) {
  test(`through: ${profile} でも G1 は同意として返る`, (t) => {
    const directory = workspaceWith(t, profile);
    const directive = upToG1(t, directory);
    assert.deepEqual([directive.kind, directive.step, directive.approval], ["gate", "G1", "consent"]);
    assert.match(directive.approvalReason ?? "", /要件の合意/);
  });
}

test("through: 関連するキーをすべて外しても G1 は外れず、テキストに「承認: 同意（…）」を出す", (t) => {
  const directory = workspaceWith(t, "express", ...ALL_OFF);
  assert.equal(upToG1(t, directory).step, "G1");
  assert.ok(statuses(directory, "through").includes("G1:pending"));
  assert.match(succeeds(directory, "step", "next", "through", "001"), /承認: 同意（要件の合意/);
});

test("設定: user_stories_gate は値に関わらず、移行のヒントつきのエラーにして設定を書き換えない", (t) => {
  for (const value of ["false", "true"]) {
    const directory = workspaceWith(t, "standard");
    const path = join(directory, ".hikyaku.config");
    writeFileSync(path, `user_stories_gate = ${value}\n${readFileSync(path, "utf8")}`);
    const before = snapshot(directory);
    const result = cli(directory, "config", "--json");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /user_stories_gate は v3 で廃止/);
    assert.match(result.stderr, /同意/);
    assert.deepEqual(snapshot(directory), before);
  }
});

test("設定: サイクル設定の user_stories_gate は step で止まる", (t) => {
  const directory = workspaceWith(t, "standard");
  write(directory, `${CYCLE}/.hikyaku.config`, "user_stories_gate = false\n");
  const before = snapshot(directory);
  const directive = step(t, directory, "next", "through", "001");
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /user_stories_gate/);
  assert.deepEqual(snapshot(directory), before);
});

test("設定: 解決した gates に userStories は無く、表示は G1 を常に有効（同意）と示す", (t) => {
  const directory = workspaceWith(t, "economy");
  const config = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.deepEqual(Object.keys(config.gates).sort(), ["architecture", "codebaseSurvey", "designChoice", "plan", "promotion"]);
  assert.match(succeeds(directory, "config", "001"), /G1 user-stories\s+常に有効（同意）/);
});

test("through: express で全ゲートを off にしても、同意が要る設計の回は G4 が同意として返り、profile と設定は変わらない", (t) => {
  const directory = workspaceWith(t, "express", ...ALL_OFF);
  const cyclesBefore = readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8");
  upToG1(t, directory);
  const g4 = design(t, directory, OPERATION);
  assert.deepEqual([g4.kind, g4.step, g4.approval], ["gate", "G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /運用する人の行動を変える/);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /承認: 同意（.*運用する人/);

  const before = snapshot(directory);
  step(t, directory, "next", "through", "001");
  assert.deepEqual(snapshot(directory), before, "step next は何も書き換えない");
  const config = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.deepEqual([config.profile, config.gates.designChoice, config.gates.architecture], ["express", false, false]);
  assert.equal(readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8"), cyclesBefore);
  assert.equal(step(t, directory, "report", "through", "G4", "001", "--result", "approved", "--input", "よい").step, "build");
});

test("through: 同意が要らない設計の回は、thorough で architecture_gate を有効にしても G4 が手順に入らない", (t) => {
  for (const [profile, lines] of [["express", []], ["thorough", ["architecture_gate = true", "design_choice_gate = true"]]] as const) {
    const directory = workspaceWith(t, profile, ...lines);
    upToG1(t, directory);
    assert.equal(design(t, directory, PLAIN).step, "build", profile);
    assert.ok(statuses(directory, "through").includes("G4:off"), profile);
  }
});
