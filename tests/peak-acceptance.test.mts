import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DecideRecord } from "../scripts/lib/ledger.mts";
import { acceptedPeak, acceptedPeakOf, type AcceptanceInput } from "../scripts/lib/peak-acceptance.mts";
import type { ProgressEvent } from "../scripts/lib/progress.mts";
import type { StepContext } from "../scripts/lib/steps/engine.mts";

const LIMIT = 600_000;

function g6(at: string, result: "approved" | "rejected" = "approved"): ProgressEvent {
  return { at, skill: "build-manager", step: "G6", result };
}

function supervisor(at: string, unit = "architect"): DecideRecord {
  return { record: "decide", at, id: `${unit}.1-aaaa`, unit, decision: "decided", by: "supervisor" as DecideRecord["by"], ask: "G6" };
}

function input(overrides: Partial<AcceptanceInput>): AcceptanceInput {
  return { buildEvents: [], designEvents: [], supervisorDecisions: [], unit: "build-01", tasklistPeak: 650_000, limit: LIMIT, ...overrides };
}

test("peak-acceptance: 記録が無ければ合意は無い", () => {
  assert.equal(acceptedPeak(input({})), undefined);
});

test("peak-acceptance: split の見送りは、そのとき最後に報告していた予測ピークで合意する", () => {
  const buildEvents: ProgressEvent[] = [
    { at: "1", skill: "builder", step: "plan", result: "done", peak: 610_000 },
    { at: "2", skill: "builder", step: "plan-review", result: "done", peak: 640_000 },
    { at: "3", skill: "builder", step: "split", result: "skipped", reason: "進める" },
    { at: "4", skill: "builder", step: "plan", result: "done", peak: 660_000 },
  ];
  assert.deepEqual(acceptedPeak(input({ buildEvents, tasklistPeak: 400_000 })), { peak: 640_000, source: "split" });
});

test("peak-acceptance: 最後の G6 の承認が廃止した監督の答えなら、それより前のユーザーの承認も数えない", () => {
  const designEvents = [g6("2026-12-01T00:00:01Z"), g6("2026-12-01T00:00:10Z")];
  const decided = input({ designEvents, supervisorDecisions: [supervisor("2026-12-01T00:00:05Z")] });
  assert.equal(acceptedPeak(decided), undefined);
  // 廃止した監督の答えが前の承認のものなら、最後の承認はユーザーのもの
  const earlier = input({ designEvents, supervisorDecisions: [supervisor("2026-12-01T00:00:00Z")] });
  assert.deepEqual(acceptedPeak(earlier), { peak: 650_000, source: "G6" });
});

test("peak-acceptance: tasklist の予測ピークが上限以下なら、G6 の承認は上限超えへの合意ではない", () => {
  assert.equal(acceptedPeak(input({ designEvents: [g6("2026-12-01T00:00:10Z")], tasklistPeak: LIMIT })), undefined);
});

test("peak-acceptance: ビルドの中の G6（builder から呼んだ build-manager）も、そのビルドの単位の答えで見分ける", () => {
  const buildEvents = [g6("2026-12-01T00:00:10Z")];
  assert.equal(acceptedPeak(input({ buildEvents, supervisorDecisions: [supervisor("2026-12-01T00:00:05Z", "build-01")] })), undefined);
  assert.deepEqual(acceptedPeak(input({ buildEvents, supervisorDecisions: [supervisor("2026-12-01T00:00:05Z")] })), { peak: 650_000, source: "G6" });
});

test("peak-acceptance: split と G6 の両方があれば、大きいほうで合意する", () => {
  const buildEvents: ProgressEvent[] = [
    { at: "2026-12-02T00:00:01Z", skill: "builder", step: "plan", result: "done", peak: 700_000 },
    { at: "2026-12-02T00:00:02Z", skill: "builder", step: "split", result: "skipped", reason: "進める" },
  ];
  assert.deepEqual(acceptedPeak(input({ buildEvents, designEvents: [g6("2026-12-01T00:00:10Z")] })), { peak: 700_000, source: "split" });
});

test("peak-acceptance: 監督の答え（決定の記録）を読めなければ、ビルドの中の G6 の承認も数えない", () => {
  const directory = mkdtempSync(join(tmpdir(), "hikyaku-peak-"));
  try {
    mkdirSync(join(directory, "build-01"), { recursive: true });
    writeFileSync(join(directory, "build-01", "decisions.jsonl"), "{壊れた行\n");
    const ctx = {
      config: { context: { limit: LIMIT } },
      cycle: { directory, builds: [{ id: "1", peak: 650_000 }] },
      unit: "build-01",
      unitDirectory: join(directory, "build-01"),
      events: [g6("2026-12-01T00:00:10Z")],
    } as unknown as StepContext;
    assert.equal(acceptedPeakOf(ctx), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
