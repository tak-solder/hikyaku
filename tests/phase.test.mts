import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveState, isLegacyCycle, LEGACY_NOTICE, legacyCycleMessage, phaseLabel, suggestFor } from "../scripts/lib/phase.mts";
import { cycle, temporaryDirectory, write } from "./helpers.mts";

test("段階: 企画・設計の文書の有無から段階と、次に作る文書を導く", (t) => {
  const directory = temporaryDirectory(t);
  assert.deepEqual(deriveState(directory, cycle()), { phase: "planning", resumeAt: "planning/user-stories.md" });
  write(directory, "planning/user-stories.md");
  assert.deepEqual(deriveState(directory, cycle()), { phase: "designing", resumeAt: "design/design-delta.md" });
  write(directory, "design/design-delta.md");
  const state = deriveState(directory, cycle());
  assert.deepEqual(state, { phase: "building", resumeAt: undefined });
  assert.equal(phaseLabel(state), "building");
  assert.equal(suggestFor(state, "001-test"), "/hikyaku:cycle 001-test");
});

test("段階: 設計の文書だけがあっても、企画の文書が無ければ企画から始める", (t) => {
  const directory = temporaryDirectory(t);
  write(directory, "design/design-delta.md");
  assert.equal(deriveState(directory, cycle()).phase, "planning");
});

test("段階: サイクルのディレクトリがまだ無くても企画として扱う", (t) => {
  const directory = `${temporaryDirectory(t)}/missing`;
  assert.equal(isLegacyCycle(directory), false);
  assert.equal(deriveState(directory, cycle()).phase, "planning");
});

for (const status of ["closed", "abandoned"] as const) {
  test(`段階: ${status} は文書が無くても、v3 の記録があっても、保存された status を返す`, (t) => {
    const directory = temporaryDirectory(t);
    write(directory, "tasklist.md");
    const state = deriveState(directory, cycle("001", { status }));
    assert.deepEqual(state, { phase: status, resumeAt: undefined });
    assert.equal(phaseLabel(state), status);
    assert.equal(suggestFor(state, "001-test"), "（このサイクルは終了しています）");
  });
}

for (const marker of ["tasklist.md", "return.md", "design/progress.jsonl", "build-01/issue.md", "build-123/plan.md"]) {
  test(`段階: ${marker} があれば v3 の経路のサイクルとして扱い、進め方を案内しない`, (t) => {
    const directory = temporaryDirectory(t);
    write(directory, "planning/user-stories.md");
    write(directory, "design/design-delta.md");
    write(directory, marker);
    assert.equal(isLegacyCycle(directory), true);
    const state = deriveState(directory, cycle());
    assert.deepEqual(state, { phase: "legacy", resumeAt: undefined });
    assert.equal(phaseLabel(state), "v3 の経路で進行中");
    assert.equal(suggestFor(state, "001-test"), `（${LEGACY_NOTICE}）`);
    assert.doesNotMatch(suggestFor(state, "001-test"), /\/hikyaku:/);
  });
}

test("段階: v4 のサイクルが残す記録（サイクル直下の progress.jsonl・decisions.jsonl・build- で始まらない名前）は v3 の経路とみなさない", (t) => {
  const directory = temporaryDirectory(t);
  for (const path of ["progress.jsonl", "decisions.jsonl", "planning/progress.jsonl", "planning/questions.md", "design/contracts.md", "build-1/x.md", "builds/x.md"]) {
    write(directory, path);
  }
  assert.equal(isLegacyCycle(directory), false);
  assert.equal(deriveState(directory, cycle()).phase, "planning");
});

test("段階: v4 の手順の記録があるサイクルは、build-01/ が紛れても v3 の経路とみなさない", (t) => {
  const directory = temporaryDirectory(t);
  write(directory, "build-01/plan.md");
  assert.equal(isLegacyCycle(directory), true);
  write(directory, "progress.jsonl", `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "through", step: "stories", result: "done" })}\n`);
  assert.equal(isLegacyCycle(directory), false);
});

test("段階: v4 で進められないサイクルの案内は、作成時の版と v3 の経路の印の両方を見る", (t) => {
  const directory = temporaryDirectory(t);
  const context = (hikyaku: string) => ({ name: "001-test", directory, record: { hikyaku } });
  assert.equal(legacyCycleMessage(undefined), undefined);
  assert.equal(legacyCycleMessage(context("4.0.0")), undefined);
  assert.equal(legacyCycleMessage(context("3.2.0")), undefined, "v3 で作って企画だけ終えたサイクルは進められる");
  assert.match(legacyCycleMessage(context("2.9.2")) ?? "", /v2\.9\.2 で作成されています。v4 の手順では扱いません/);
  assert.match(legacyCycleMessage(context("")) ?? "", /作成時の版が記録されていない版/);
  write(directory, "tasklist.md");
  assert.match(legacyCycleMessage(context("3.2.0")) ?? "", /v3 までの経路で設計かビルドを始めた.*v3 で終えてください/);
});
