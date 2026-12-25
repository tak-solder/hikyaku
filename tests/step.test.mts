import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ProgressEvent } from "../scripts/lib/progress.mts";
import { currentRound, evaluate, lintApproval, type SkillSteps, type StepContext } from "../scripts/lib/steps/engine.mts";
import { stepsOf } from "../scripts/lib/steps/index.mts";
import { publicationStep } from "../scripts/lib/steps/publication.mts";
import { cli, cliWith, ESCALATION_BODY, returnRecord, succeeds, temporaryDirectory, workspace, write } from "./helpers.mts";

const BUILD = "docs/hikyaku/cycles/001-test/build-01";

test("publication: 明示したスキルの今回の PR だけを使い、restart 前の PR は拾わない", () => {
  const events: ProgressEvent[] = [
    { at: "2026-11-14T00:00:00Z", skill: "builder", step: "pr", result: "done", pr: "old" },
    { at: "2026-11-14T00:01:00Z", skill: "builder", step: "*", result: "restart" },
    { at: "2026-11-14T00:02:00Z", skill: "architect", step: "pr", result: "done", pr: "other-skill" },
  ];
  const ctx: StepContext = { config: {} as StepContext["config"], cycle: undefined,
    unit: "arbitrary-unit", unitDirectory: "/unused", events };
  const definition = publicationStep("builder");
  assert.equal(definition.args?.(ctx)["pr"], undefined);
  events.push({ at: "2026-11-14T00:03:00Z", skill: "builder", step: "pr", result: "done", pr: "current" });
  assert.equal(definition.args?.(ctx)["pr"], "current", "unit 名からスキルを推測しない");
  assert.equal(publicationStep("architect").args?.(ctx)["pr"], "other-skill");
});

/** サイクル 001 にビルド 1 を登録し、issue.md まで置いた状態 */
function built(t: TestContext): string {
  const directory = workspace(t, true);
  succeeds(directory, "tasklist", "add", "001", "--title", "基盤", "--peak", "350k");
  write(directory, `${BUILD}/issue.md`);
  return directory;
}

/** ルートの設定に、テーブルより前の最上位のキーを足す */
function configure(directory: string, line: string): void {
  const path = join(directory, ".hikyaku.config");
  writeFileSync(path, `${line}\n${readFileSync(path, "utf8")}`);
}

interface Directive {
  kind: string;
  step?: string;
  read?: string;
  report?: Record<string, string>;
  note?: string;
  revise?: string;
  call?: string;
  context?: {
    tokens: number | null;
    limit: number;
    unavailable: string | null;
    forecast: { checkpoint: string; remaining: number; continueAt: number; over: boolean; recommendation: string } | null;
  };
  overruns?: { checkpoint: string; tokens: number }[];
  message?: string;
}

function next(directory: string, env: NodeJS.ProcessEnv = {}): Directive {
  const result = cliWith(directory, env, "step", "next", "build-01", "001", "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

function report(directory: string, step: string, ...extra: string[]): Directive {
  return reportWith(directory, {}, step, ...extra);
}

function reportWith(directory: string, env: NodeJS.ProcessEnv, step: string, ...extra: string[]): Directive {
  const result = cliWith(directory, env, "step", "report", "build-01", step, "001", ...extra, "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

function events(directory: string): Record<string, unknown>[] {
  const path = join(directory, BUILD, "progress.jsonl");
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** G8 の手前まで進める（standard: plan → test-spec → plan-review） */
function upToG8(directory: string): void {
  write(directory, `${BUILD}/plan.md`, "# plan\n");
  report(directory, "plan", "--result", "done", "--peak", "350k");
  write(directory, `${BUILD}/test-spec.md`, "# test-spec\n");
  report(directory, "test-spec", "--result", "done");
  report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0");
}

test("step next: 最初の1手は plan で、指示ファイルと報告のコマンドが返る", (t) => {
  const directory = built(t);
  const directive = next(directory);
  assert.equal(directive.kind, "run");
  assert.equal(directive.step, "plan");
  assert.ok(directive.read !== undefined && existsSync(directive.read), String(directive.read));
  assert.match(directive.report?.["done"] ?? "", /step report build-01 plan 001-test --result done/);
  assert.equal(directive.report?.["skipped"], undefined, "plan はスキップできない");
});

test("step report: 成果物が無ければ done を受け付けず、記録もしない", (t) => {
  const directory = built(t);
  const result = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /成果物がまだありません/);
  assert.equal(existsSync(join(directory, BUILD, "progress.jsonl")), false);
});

test("step report: 記録して次の1手を返す。--dry-run では書かない", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  const dry = JSON.parse(succeeds(directory, "step", "report", "build-01", "plan", "001", "--result", "done", "--peak", "350k", "--dry-run", "--json"));
  assert.equal(dry.dryRun, true);
  assert.equal(existsSync(join(directory, BUILD, "progress.jsonl")), false);

  const directive = report(directory, "plan", "--result", "done", "--peak", "350k");
  assert.equal(directive.step, "test-spec");
  const [event] = events(directory);
  assert.equal(event?.["step"], "plan");
  assert.equal(event?.["result"], "done");
  assert.equal(event?.["peak"], 350_000);
  assert.equal(typeof event?.["hikyaku"], "string");
  assert.match(String(event?.["contextUnavailable"]), /CLAUDE_CODE_SESSION_ID/);
});

test("step report: 現在地以外のステップと、スキップできないステップは受け付けない", (t) => {
  const directory = built(t);
  const ahead = cli(directory, "step", "report", "build-01", "verify", "001", "--result", "done");
  assert.equal(ahead.status, 1);
  assert.match(ahead.stderr, /現在地のステップ（plan）か/);

  const skip = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "skipped", "--reason", "小さいので");
  assert.equal(skip.status, 1);
  assert.match(skip.stderr, /スキップできません/);
});

test("step: 設定で無効なステップは返らない（plan_review = false）", (t) => {
  const directory = built(t);
  configure(directory, "plan_review = false");
  write(directory, `${BUILD}/plan.md`);
  assert.equal(report(directory, "plan", "--result", "done", "--peak", "350k").step, "test-spec");
  const off = cli(directory, "step", "report", "build-01", "plan-review", "001", "--result", "done", "--findings", "0", "--adopted", "0");
  assert.equal(off.status, 1);
  assert.match(off.stderr, /行わないステップ/);
});

test("step: test-spec のスキップは理由が必須で、スキップしても plan.md のレビューは行う", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "350k");
  const noReason = cli(directory, "step", "report", "build-01", "test-spec", "001", "--result", "skipped");
  assert.equal(noReason.status, 1);
  assert.match(noReason.stderr, /--reason/);
  const directive = report(directory, "test-spec", "--result", "skipped", "--reason", "ドキュメントのみ");
  assert.equal(directive.step, "plan-review");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "G8");
});

test("step: 見積もり直した予測ピークが上限（[context] limit）を超えたら build-manager を呼ぶ", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "400k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  const directive = report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0", "--peak", "650k");
  assert.equal(directive.kind, "call");
  assert.equal(directive.step, "split");
  assert.equal(directive.call, "build-manager");
  assert.equal(report(directory, "split", "--result", "done").step, "G8");
});

test("step: 見積もりの上限（limit × estimate_ratio）を超えても、limit 以下なら builder は分割を尋ねない", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "580k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "G8");
});

test("step: 分割の検討を見送ったら、split を skipped で報告して先へ進める", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "650k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "split");
  assert.equal(report(directory, "split", "--result", "skipped", "--reason", "ユーザーが分割せずに進めると判断").step, "G8");
});

test("step: 分割の検討を見送ったら、同じ予測ピークで plan をやり直しても尋ね直さない", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "650k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0");
  report(directory, "split", "--result", "skipped", "--reason", "ユーザーが分割せずに進めると判断");
  report(directory, "G8", "--result", "rejected", "--input", "異常系を足して");
  report(directory, "plan", "--result", "done", "--peak", "650k");
  report(directory, "test-spec", "--result", "done");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "G8", "合意した 650k 以下");
});

test("step: 合意した予測ピークより大きく見積もり直したら、理由を添えて尋ね直す", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "650k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0");
  report(directory, "split", "--result", "skipped", "--reason", "ユーザーが分割せずに進めると判断");
  report(directory, "G8", "--result", "rejected", "--input", "範囲を広げて");
  report(directory, "plan", "--result", "done", "--peak", "700k");
  report(directory, "test-spec", "--result", "done");
  const result = cli(directory, "step", "report", "build-01", "plan-review", "001", "--result", "done", "--findings", "0", "--adopted", "0");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /call: split/);
  assert.match(result.stdout, /分割の検討を見送ったときに合意した 650k より大きくなりました/);
});

/** architect の G6 の承認を記録する（監督の答えなら、その答えの記録も足す） */
function approveG6(directory: string, by: "user" | "supervisor"): void {
  const design = "docs/hikyaku/cycles/001-test/design";
  write(directory, `${design}/progress.jsonl`, `${JSON.stringify({ at: "2026-12-01T00:00:10Z", skill: "build-manager", step: "G6", result: "approved", input: "承認" })}\n`);
  if (by === "supervisor") {
    const open = { record: "open", at: "2026-12-01T00:00:05Z", id: "architect.1-aaaa", unit: "architect", step: "G6", type: "provisional",
      summary: "監督の答え: G6 / 承認する", when: "now", who: "supervisor", ask: "G6" };
    const decide = { record: "decide", at: "2026-12-01T00:00:05Z", id: "architect.1-aaaa", unit: "architect", decision: "decided",
      by: "supervisor", input: "承認", from: "supervisor", ask: "G6", choice: "approved" };
    write(directory, `${design}/decisions.jsonl`, `${JSON.stringify(open)}\n${JSON.stringify(decide)}\n`);
  }
}

test("step: tasklist の予測ピークが上限を超えたまま、ユーザー自身が G6 で承認していれば尋ねない", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "tasklist", "add", "001", "--title", "基盤", "--peak", "650k");
  write(directory, `${BUILD}/issue.md`);
  approveG6(directory, "user");
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "620k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "G8");
});

test("step: G6 の承認が監督の答えなら、合意として数えずに尋ねる", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "tasklist", "add", "001", "--title", "基盤", "--peak", "650k");
  write(directory, `${BUILD}/issue.md`);
  approveG6(directory, "supervisor");
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "620k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "split");
});

test("step: 上限をわずかに超えた予測ピークも、表の値のまま渡せば分割の検討になる", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  const estimate = JSON.parse(succeeds(directory, "tokens", "estimate", "001",
    "--fixed", "90k", "--reading", "190.4k", "--implementation", "100k", "--tests", "60k", "--unknown", "160k", "--json"));
  assert.equal(estimate.peak, 600_400);
  assert.equal(estimate.verdict, "split");
  const shown = /\*\*予測ピーク\*\* \| \*\*([^*]+)\*\*/.exec(estimate.markdown)?.[1];
  assert.equal(shown, "600.4k", "表の予測ピークは丸めない");
  report(directory, "plan", "--result", "done", "--peak", shown ?? "");
  assert.equal(events(directory).at(-1)?.["peak"], 600_400);
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "split");
});

test("step next: 報告の行は、8文字の結果名（approved / rejected）でもコマンドとの間に空白を置く", (t) => {
  const directory = built(t);
  upToG8(directory);
  const text = cli(directory, "step", "next", "build-01", "001").stdout;
  assert.match(text, /^ {2}approved +node /m);
  assert.match(text, /^ {2}rejected +node /m);
});

test("step: G8 の承認は、差し戻しと報告し直しでだけ取り直しになる", (t) => {
  const directory = built(t);
  upToG8(directory);
  const rejected = cli(directory, "step", "report", "build-01", "G8", "001", "--result", "rejected");
  assert.equal(rejected.status, 1, "差し戻しには答えが要る");

  const revise = report(directory, "G8", "--result", "rejected", "--input", "異常系を足して");
  assert.equal(revise.step, "G8");
  assert.equal(revise.revise, "異常系を足して");

  const approved = report(directory, "G8", "--result", "approved", "--input", "OK");
  assert.equal(approved.step, "implement");
  const last = events(directory).at(-1);
  assert.equal(last?.["input"], "OK");
  assert.equal(last?.["hashes"], undefined, "承認対象のハッシュは記録しない");

  // 実装中のチェックボックスの更新など、承認後の plan.md の変更では巻き戻らない（変更は Git の履歴で追う）
  write(directory, `${BUILD}/plan.md`, "# plan\n- [x] ステップ 1\n");
  assert.equal(next(directory).step, "implement");
  report(directory, "implement", "--result", "done");
  assert.equal(next(directory).step, "verify");

  // 取り直すと決めたら、前のステップを報告し直す
  report(directory, "plan", "--result", "done", "--peak", "350k");
  assert.equal(next(directory).step, "test-spec");
});

test("step: 前のステップをやり直すと、後ろのステップもやり直しになる", (t) => {
  const directory = built(t);
  upToG8(directory);
  report(directory, "G8", "--result", "approved");
  // 成果物が消えれば、記録があってもそのステップからやり直す
  rmSync(join(directory, BUILD, "test-spec.md"));
  const directive = next(directory);
  assert.equal(directive.step, "test-spec");
  assert.match(directive.note ?? "", /成果物がありません/);
  write(directory, `${BUILD}/test-spec.md`, "# test-spec v2\n");
  report(directory, "test-spec", "--result", "done");
  assert.equal(next(directory).step, "plan-review", "古い plan-review の完了は数えない");

  // 差し戻しで plan.md / test-spec.md が消され、作り直された
  rmSync(join(directory, BUILD, "plan.md"));
  rmSync(join(directory, BUILD, "test-spec.md"));
  assert.equal(next(directory).step, "plan");
  write(directory, `${BUILD}/plan.md`, "# plan v2\n");
  report(directory, "plan", "--result", "done", "--peak", "350k");
  assert.equal(next(directory).step, "test-spec", "古い test-spec の完了は数えない");
});

test("step: 後ろのステップの成果物があるのに記録が無ければ止まる", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/handoff.md`);
  const directive = next(directory);
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /その後のステップの成果物が先にあります/);
  assert.match(directive.message ?? "", /handoff/);
});

test("step: v2 で作成したサイクルは扱わない", (t) => {
  const directory = built(t);
  const path = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/\| \d+\.\d+\.\d+ +\|/, "| 2.9.2 |"));
  const directive = next(directory);
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /v2\.9\.2 で作成されています/);
  write(directory, `${BUILD}/plan.md`);
  const result = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done");
  assert.equal(result.status, 1);
});

test("step: 差し戻し中（return.md）なら止まる", (t) => {
  const directory = built(t);
  write(directory, "docs/hikyaku/cycles/001-test/return.md", "# 差し戻し: build-01\n");
  const directive = next(directory);
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /\/hikyaku:architect 001-test build-01/);
});

test("step: 差し戻し中（return.md）は、前に受け取った directive の報告も受け付けない", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  write(directory, "docs/hikyaku/cycles/001-test/return.md", "# 差し戻し: build-01\n");
  const result = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done", "--peak", "350k");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /差し戻されています/);
  assert.equal(existsSync(join(directory, BUILD, "progress.jsonl")), false);
});

test("step: 差し戻しの記録に欠けがあれば、builder の止まる理由に欠けを示す", (t) => {
  const directory = built(t);
  write(directory, "docs/hikyaku/cycles/001-test/return.md", returnRecord().replace(" 失うもの: CSV での取り込み", ""));
  const directive = next(directory);
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /差し戻しの記録が欠けています/);
  assert.match(directive.message ?? "", /「選択肢」の1件目に「失うもの:」がありません/);
});

test("step restart: --round return は、return.md が無いか欠けていれば受け付けない", (t) => {
  const directory = built(t);
  const restart = () => cli(directory, "step", "restart", "architect", "001", "--round", "return", "--reason", "build-01 からの差し戻し");
  const missing = restart();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /差し戻しの記録（return\.md）がありません/);

  write(directory, "docs/hikyaku/cycles/001-test/return.md", "# 差し戻し: build-01\n\n## 何が崩れたか\n\n- x\n");
  const lacking = restart();
  assert.equal(lacking.status, 1);
  assert.match(lacking.stderr, /欠けています/);
  assert.match(lacking.stderr, /「推奨」の節がありません/);
  assert.equal(existsSync(join(directory, "docs/hikyaku/cycles/001-test/design/progress.jsonl")), false);

  write(directory, "docs/hikyaku/cycles/001-test/return.md", returnRecord());
  assert.equal(restart().status, 0);
});

test("step restart: --round return 以外は return.md を見ない", (t) => {
  const directory = built(t);
  const result = cli(directory, "step", "restart", "architect", "001", "--round", "add", "--reason", "指摘からの追加設計");
  assert.equal(result.status, 0, result.stderr);
});

test("step report: escalates のステップの failed は、行き詰まりの報告の形式を満たさなければ受け付けない", (t) => {
  const directory = built(t);
  const failed = (step: string, reason: string) => cli(directory, "step", "report", "build-01", step, "001", "--result", "failed", "--reason", reason);
  // escalates の無い plan は自由文のまま記録する
  assert.equal(failed("plan", "issue.md を読めない").status, 0);
  upToG8(directory);
  report(directory, "G8", "--result", "approved", "--input", "OK");

  const lacking = failed("implement", "テストが通らない。リトライ上限に達した");
  assert.equal(lacking.status, 1);
  assert.match(lacking.stderr, /行き詰まりの報告の形式を満たしていません/);
  assert.match(lacking.stderr, /「試したこと」の節がありません/);
  assert.equal(failed("implement", ESCALATION_BODY).status, 0);
});

test("step: patch の implement・verify も escalates（builder と同じ retry-policy に従う）", () => {
  const escalating = (stepsOf("patch")?.steps ?? []).filter((step) => step.escalates === true).map((step) => step.id);
  assert.deepEqual(escalating, ["implement", "verify"]);
});

test("step lint: gate に escalates を付けた定義を問題として返す", () => {
  const problems = lintApproval({ skill: "synthetic", steps: [{ id: "G", kind: "gate", title: "t", consent: false, escalates: true }] });
  assert.deepEqual(problems, ["synthetic: ゲート G は escalates を持てません（failed を報告しないため）"]);
});

test("step lint: gate に countsFindings を付けた定義を問題として返す", () => {
  const problems = lintApproval({ skill: "synthetic", steps: [{ id: "G", kind: "gate", title: "t", consent: false, countsFindings: true }] });
  assert.deepEqual(problems, ["synthetic: ゲート G は countsFindings を持てません（done を報告しないため）"]);
});

test("step: 件数を数える中間レビューは、プロファイルで外せる doc-reviewer のステップだけ", () => {
  const counted = ["planner", "architect", "build-manager", "builder", "patch"].flatMap((skill) =>
    (stepsOf(skill)?.steps ?? []).filter((step) => step.countsFindings === true).map((step) => `${skill}/${step.id}`),
  );
  assert.deepEqual(counted, ["planner/review", "architect/architecture-review", "build-manager/tasklist-review", "builder/plan-review"]);
});

test("step: plan の done には見積もり直した予測ピークが必須（分割の検討を報告の漏れで飛ばさない）", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  assert.match(next(directory).report?.["done"] ?? "", / --peak <見積もり直した予測ピーク>$/);
  const missing = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--peak/);
  const retired = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done", "--bp", "3");
  assert.equal(retired.status, 1);
  assert.match(retired.stderr, /--bp は廃止/);
  const invalid = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done", "--peak", "big");
  assert.equal(invalid.status, 1);
  const directive = report(directory, "plan", "--result", "done", "--peak", "350k");
  assert.equal(directive.step, "test-spec");
  write(directory, `${BUILD}/test-spec.md`);
  const review = report(directory, "test-spec", "--result", "done");
  assert.match(review.report?.["done"] ?? "", /\[--peak <見積もり直した予測ピーク>\]/, "plan-review では任意");
  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0").step, "G8");
});

test("step: 中間レビューの done には指摘の件数と反映した件数が必須で、記録に残る", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "350k");
  write(directory, `${BUILD}/test-spec.md`);
  const directive = report(directory, "test-spec", "--result", "done");
  assert.match(directive.report?.["done"] ?? "", / --findings <指摘の件数> --adopted <反映した件数>/);
  const reportPlanReview = (...extra: string[]) => cli(directory, "step", "report", "build-01", "plan-review", "001", "--result", "done", ...extra);

  const missing = reportPlanReview();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--findings/);
  const half = reportPlanReview("--findings", "2");
  assert.equal(half.status, 1);
  assert.match(half.stderr, /組で/);
  const over = reportPlanReview("--findings", "2", "--adopted", "3");
  assert.equal(over.status, 1);
  assert.match(over.stderr, /超えています/);
  assert.equal(reportPlanReview("--findings", "-1", "--adopted", "0").status, 1);
  for (const invalid of ["1.5", "two"]) {
    const result = reportPlanReview("--findings", invalid, "--adopted", "0");
    assert.equal(result.status, 1, invalid);
    assert.match(result.stderr, /0 以上の整数/);
  }
  const failed = cli(directory, "step", "report", "build-01", "plan-review", "001", "--result", "failed", "--reason", "起動できない", "--findings", "1", "--adopted", "0");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /done の報告にだけ/);

  assert.equal(report(directory, "plan-review", "--result", "done", "--findings", "4", "--adopted", "3").step, "G8");
  const recorded = events(directory).find((event) => event["step"] === "plan-review" && event["result"] === "done");
  assert.equal(recorded?.["findings"], 4);
  assert.equal(recorded?.["adopted"], 3);
});

test("step: 中間レビューでないステップには --findings を添えられない", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  const result = cli(directory, "step", "report", "build-01", "plan", "001", "--result", "done", "--peak", "350k", "--findings", "1", "--adopted", "1");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /plan には --findings/);
  assert.doesNotMatch(next(directory).report?.["done"] ?? "", /--findings/);
});

test("review findings: 件数のある回だけから採用率を出し、件数の無い回は別に数える", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "350k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  report(directory, "plan-review", "--result", "done", "--findings", "4", "--adopted", "3");
  // 記録を始める前の報告（件数なし）と、指摘0件の回
  const path = join(directory, BUILD, "progress.jsonl");
  writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify({ at: "2026-11-01T00:00:00Z", skill: "builder", step: "plan-review", result: "done" })}\n`);

  const output = JSON.parse(succeeds(directory, "review", "findings", "001", "--json")) as {
    summary: { skill: string; step: string; runs: number; uncounted: number; withFindings: number; findings: number; adopted: number; rate: number | null }[];
  };
  const of = (step: string) => output.summary.find((entry) => entry.step === step);
  assert.deepEqual(
    { ...of("plan-review") },
    { skill: "builder", step: "plan-review", runs: 2, uncounted: 1, withFindings: 1, findings: 4, adopted: 3, rate: 0.75 },
  );
  assert.equal(of("tasklist-review")?.rate, null, "指摘が0件なら採用率は出さない");
  assert.deepEqual(
    output.summary.map((entry) => `${entry.skill}/${entry.step}`),
    ["planner/review", "architect/architecture-review", "build-manager/tasklist-review", "builder/plan-review"],
    "回が無いステップも並ぶ",
  );
  const text = succeeds(directory, "review", "findings", "001");
  assert.match(text, /builder plan-review\s+2\s+1\s+1\s+4\s+3\s+75%/);
  assert.equal(cli(directory, "review", "findings", "999").status, 1);
});

test("step: 振り返りを PR 前に終え、完了の記録のあと PR の作成と公開を終えるまで完了にしない", (t) => {
  const directory = built(t);
  configure(directory, 'retrospective = "auto"');
  upToG8(directory);
  report(directory, "G8", "--result", "approved");
  report(directory, "implement", "--result", "done");
  report(directory, "verify", "--result", "done");
  write(directory, `${BUILD}/agreement.md`);
  report(directory, "agreement-review", "--result", "done");
  report(directory, "review", "--result", "done");
  write(directory, `${BUILD}/handoff.md`);
  assert.equal(report(directory, "handoff", "--result", "done").step, "retrospective");
  const premature = cli(directory, "step", "report", "build-01", "pr", "001", "--result", "done", "--pr", "1");
  assert.equal(premature.status, 1, "振り返り前に PR 作成を完了できない");
  assert.match(premature.stderr, /現在地のステップ（retrospective）/);
  report(directory, "peak-actual", "--skill", "retrospective", "--result", "done");
  report(directory, "analyze", "--skill", "retrospective", "--result", "done");
  write(directory, `${BUILD}/retrospective.md`, "# 振り返り\n");
  assert.equal(report(directory, "write", "--skill", "retrospective", "--result", "done").kind, "done");
  assert.equal(report(directory, "retrospective", "--result", "done").step, "pr");
  assert.match(next(directory).report?.["done"] ?? "", / \[--pr <通常は添えない。PR はこのあとの publish で作る>\]$/);
  const invalid = cli(directory, "step", "report", "build-01", "pr", "001", "--result", "done", "--pr", "あとで");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /URL か番号/);
  const misplaced = cli(directory, "step", "report", "build-01", "handoff", "001", "--result", "done", "--pr", "1");
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /--pr を添えられません/);
  assert.equal(report(directory, "pr", "--result", "done").step, "publish", "完了の記録は PR を作る前に報告する");
  assert.equal(next(directory).step, "publish", "PR の作成と公開の処理が残っている");
  assert.equal(report(directory, "publish", "--result", "failed", "--reason", "Ready にできなかった").step, "publish", "失敗を報告しても公開は未完了のまま");
  assert.equal(report(directory, "publish", "--result", "done", "--pr", "https://github.com/o/r/pull/1").kind, "done", "公開を再実行してから完了になる");
  // publish はコミットしないローカルの記録に書き、完了の記録（progress.jsonl）には PR を持たない
  assert.deepEqual(events(directory).map((e) => e["step"]).filter((step) => step === "pr" || step === "publish"), ["pr"]);
  const local = readFileSync(join(directory, BUILD, "progress.local.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(local.map((e) => [e.step, e.result]), [["publish", "failed"], ["publish", "done"]]);
  const exclude = readFileSync(join(directory, ".git", "info", "exclude"), "utf8");
  assert.match(exclude, /^progress\.local\.jsonl$/m, "ローカルの記録は git の除外に入れる");
  assert.equal(cli(directory, "tasklist", "read", "001").stdout.includes("[#1](https://github.com/o/r/pull/1)"), true, "このマシンでは publish の PR を表示に使う");
});

test("step feedback: PR を出したあとの修正を記録し、手順の現在地は変えない", (t) => {
  const directory = built(t);
  const early = cli(directory, "step", "feedback", "build-01", "001", "--summary", "直した");
  assert.equal(early.status, 1, "PR を出す前は記録しない");
  assert.match(early.stderr, /まだ PR を出していません/);

  const done: Record<string, unknown> = { at: "2026-12-01T00:00:00Z", skill: "builder", step: "pr", result: "done" };
  write(directory, `${BUILD}/progress.jsonl`, `${JSON.stringify(done)}\n`);
  const before = cli(directory, "step", "next", "build-01", "001", "--json").stdout;
  const noSummary = cli(directory, "step", "feedback", "build-01", "001");
  assert.equal(noSummary.status, 1);
  const recorded = JSON.parse(succeeds(directory, "step", "feedback", "build-01", "001",
    "--summary", "境界値の指摘を受けてテストを足した", "--source", "https://github.com/o/r/pull/1#discussion_r1", "--json"));
  assert.equal(recorded.count, 1);
  const last = events(directory).at(-1);
  assert.deepEqual([last?.["step"], last?.["result"], last?.["reason"], last?.["sources"]],
    ["pr-feedback", "done", "境界値の指摘を受けてテストを足した", ["https://github.com/o/r/pull/1#discussion_r1"]]);
  assert.equal(cli(directory, "step", "next", "build-01", "001", "--json").stdout, before, "現在地は変わらない");
  assert.match(succeeds(directory, "step", "status", "build-01", "001"), /PR を出したあとの修正（1 回）:\n.*境界値の指摘を受けてテストを足した/);
});

test("engine: PR を作るステップは、記録に PR の無い done を完了とみなさない", () => {
  const skill: SkillSteps = { skill: "helper", steps: [{ id: "pr", kind: "run", title: "PR", recordsPr: true }] };
  const at = "2026-11-13T00:00:00Z";
  const ctx = (events: ProgressEvent[]): StepContext => ({
    config: {} as StepContext["config"], cycle: undefined, unit: "init", unitDirectory: "/nonexistent", events,
  });
  const without = evaluate(skill, ctx([{ at, skill: "helper", step: "pr", result: "done" }]));
  assert.equal(without.current?.definition.id, "pr");
  assert.match(without.current?.note ?? "", /PR がありません/);
  assert.equal(evaluate(skill, ctx([{ at, skill: "helper", step: "pr", result: "done", pr: "12" }])).current, undefined);
});

test("step: 区切りでは現在のセッションのコンテキストから完了時点を見込んで上限と比べ、報告に記録する", (t) => {
  const directory = built(t);
  upToG8(directory);
  const home = temporaryDirectory(t);
  const transcript = join(home, "projects", "-repo", "s-1.jsonl");
  const line = (id: string, context: number) => JSON.stringify({
    type: "assistant", sessionId: "s-1", cwd: "/repo", isSidechain: false, timestamp: "2026-10-23T00:00:00Z",
    message: { id, model: "claude-opus-5-5", usage: { input_tokens: context, output_tokens: 10 } },
  });
  write(home, "projects/-repo/s-1.jsonl", `${line("a", 120_000)}\n${line("b", 420_000)}\n`);
  assert.ok(existsSync(transcript));
  const env = { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s-1" };

  const gate = next(directory, env);
  assert.equal(gate.step, "G8");
  assert.equal(gate.context?.tokens, 420_000);
  assert.equal(gate.context?.limit, 600_000);
  // 既定の係数: 残り = 83k + 0.163 × 予測ピーク 350k、誤差 10%
  const remaining = Math.round(83_000 + 0.163 * 350_000);
  assert.equal(gate.context?.forecast?.remaining, remaining);
  assert.equal(gate.context?.forecast?.continueAt, 420_000 + remaining);
  assert.equal(gate.context?.forecast?.over, true);
  assert.equal(gate.context?.forecast?.recommendation, "split", "plan.md に内訳が無ければ切り替えを見込めない");
  assert.equal((gate.context as { peakAccepted?: unknown } | undefined)?.peakAccepted, null, "合意が無ければ添えない");
  const text = cliWith(directory, env, "step", "next", "build-01", "001").stdout;
  assert.match(text, /続けた場合の完了時点の見込み/);
  assert.match(text, /推奨: 分割/);

  const implement = reportWith(directory, env, "G8", "--result", "approved", "--input", "OK");
  assert.equal(implement.step, "implement");
  assert.equal(implement.context?.forecast?.checkpoint, "implement");
  const last = events(directory).at(-1);
  assert.equal(last?.["context"], 420_000);
  assert.equal(last?.["session"], "s-1");

  reportWith(directory, env, "implement", "--result", "done");
  assert.equal(reportWith(directory, env, "verify", "--result", "done").step, "agreement-review");
  write(directory, `${BUILD}/agreement.md`);
  const review = reportWith(directory, env, "agreement-review", "--result", "done");
  assert.equal(review.step, "review");
  assert.deepEqual(review.overruns?.map((entry) => entry.checkpoint), ["approval", "implement"]);
});

test("step: 区切りの推奨が分割でも、その予測ピークで合意済みなら合意を添えて返す", (t) => {
  const directory = built(t);
  write(directory, `${BUILD}/plan.md`, "# plan\n");
  report(directory, "plan", "--result", "done", "--peak", "650k");
  write(directory, `${BUILD}/test-spec.md`);
  report(directory, "test-spec", "--result", "done");
  report(directory, "plan-review", "--result", "done", "--findings", "0", "--adopted", "0");
  report(directory, "split", "--result", "skipped", "--reason", "ユーザーが分割せずに進めると判断");
  const home = temporaryDirectory(t);
  write(home, "projects/-repo/s-1.jsonl", `${JSON.stringify({
    type: "assistant", sessionId: "s-1", cwd: "/repo", isSidechain: false, timestamp: "2026-10-23T00:00:00Z",
    message: { id: "a", model: "claude-opus-5-5", usage: { input_tokens: 420_000, output_tokens: 10 } },
  })}\n`);
  const env = { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s-1" };
  const gate = next(directory, env) as Directive & { context?: { peakAccepted?: { peak: number; source: string } | null } };
  assert.equal(gate.context?.forecast?.recommendation, "split");
  assert.deepEqual(gate.context?.peakAccepted, { peak: 650_000, source: "split" });
  assert.match(cliWith(directory, env, "step", "next", "build-01", "001").stdout, /合意済み: 分割の検討を見送ったときに、予測ピーク 650,000 のまま/);
});

test("step: 計測できないときは推測せず、理由を返す", (t) => {
  const directory = built(t);
  upToG8(directory);
  const gate = next(directory);
  assert.equal(gate.context?.tokens, null);
  assert.match(gate.context?.unavailable ?? "", /特定できません/);
});

test("step lint: 定義と指示ファイルが揃っている", (t) => {
  const directory = temporaryDirectory(t);
  assert.match(succeeds(directory, "step", "lint"), /指示ファイルが揃っています/);
});

test("step status: 手順の一覧と現在地を返す", (t) => {
  const directory = built(t);
  const status = JSON.parse(succeeds(directory, "step", "status", "build-01", "001", "--json"));
  assert.equal(status.current, "plan");
  const ids = (status.steps as { id: string; status: string }[]).map((step) => `${step.id}:${step.status}`);
  assert.ok(ids.includes("G7:off"), ids.join(", "));
  assert.ok(ids.includes("G8:pending"));
});

test("engine: 内部スキルは、呼び出し元が最後に報告したあとの記録だけを今回の分として数える", () => {
  const internal: SkillSteps = { skill: "helper", internal: true, steps: [{ id: "work", kind: "run", title: "作業" }] };
  const at = "2026-10-23T00:00:00Z";
  const ctx = (events: ProgressEvent[]): StepContext => ({
    config: {} as StepContext["config"], cycle: undefined, unit: "build-01", unitDirectory: "/nonexistent", events,
  });
  const first: ProgressEvent[] = [
    { at, skill: "builder", step: "plan", result: "done" },
    { at, skill: "helper", step: "work", result: "done" },
  ];
  assert.equal(evaluate(internal, ctx(first)).current, undefined, "1回目の呼び出しは終わっている");
  const second: ProgressEvent[] = [...first, { at, skill: "builder", step: "split", result: "done" }];
  assert.equal(evaluate(internal, ctx(second)).current?.definition.id, "work", "2回目の呼び出しは最初から");
});

test("step: 作業単位のディレクトリがまだ無くても進められ、最初の報告で作られる", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "tasklist", "add", "001", "--title", "基盤", "--peak", "350k");
  assert.equal(existsSync(join(directory, BUILD)), false);
  assert.equal(next(directory).step, "plan");
  write(directory, `${BUILD}/plan.md`);
  report(directory, "plan", "--result", "done", "--peak", "350k");
  assert.equal(existsSync(join(directory, BUILD, "progress.jsonl")), true);
});

test("step: 前のステップに戻っても、記録のある後ろのステップの成果物は記録の欠けにしない", (t) => {
  const directory = built(t);
  upToG8(directory);
  // plan を報告し直す（test-spec.md は残っている）
  const directive = report(directory, "plan", "--result", "done", "--peak", "350k");
  assert.equal(directive.kind, "run");
  assert.equal(directive.step, "test-spec");
});

test("step restart: 区切りより前の記録を使わず、手順を最初から回し直す", (t) => {
  const directory = built(t);
  upToG8(directory);
  const result = cli(directory, "step", "restart", "build-01", "001", "--json");
  assert.equal(result.status, 1, "理由が要る");
  const restarted = JSON.parse(succeeds(directory, "step", "restart", "build-01", "001", "--reason", "回し直し", "--json"));
  assert.equal(restarted.directive.step, "plan", "plan.md があっても、区切りより後の記録が無ければ未完了");
  assert.equal(events(directory).at(-1)?.["result"], "restart");
});

test("engine: 内部スキルは step restart で、呼び出し元の報告を挟まずに呼び直せる", () => {
  const internal: SkillSteps = { skill: "helper", internal: true, steps: [{ id: "work", kind: "run", title: "作業" }] };
  const at = "2026-10-23T00:00:00Z";
  const ctx = (events: ProgressEvent[]): StepContext => ({
    config: {} as StepContext["config"], cycle: undefined, unit: "build-01", unitDirectory: "/nonexistent", events,
  });
  const done: ProgressEvent[] = [
    { at, skill: "builder", step: "implement", result: "failed", reason: "途中" },
    { at, skill: "helper", step: "work", result: "done" },
  ];
  assert.equal(evaluate(internal, ctx(done)).current, undefined);
  const again: ProgressEvent[] = [...done, { at, skill: "helper", step: "*", result: "restart", reason: "2回目" }];
  assert.equal(evaluate(internal, ctx(again)).current?.definition.id, "work");
});

test("engine: step restart --round の回の種類は、そのスキルが定義した値だけを受け付けて記録する", (t) => {
  const directory = built(t);
  const unknown = cli(directory, "step", "restart", "build-01", "001", "--round", "add", "--reason", "x");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /使える値: integrate/, "builder が定義した値だけを示す");
  const token = cli(directory, "step", "restart", "plan", "001", "--round", "add", "--reason", "x");
  assert.equal(token.status, 1);
  assert.match(token.stderr, /回の種類がありません/);
  const skill: SkillSteps = { skill: "helper", rounds: ["add"], steps: [] };
  const at = "2026-10-24T00:00:00Z";
  const events: ProgressEvent[] = [
    { at, skill: "helper", step: "*", result: "restart", reason: "x", round: "add" },
    { at, skill: "helper", step: "a", result: "done" },
  ];
  assert.equal(currentRound(skill, events), "add");
  assert.equal(currentRound(skill, [...events, { at, skill: "helper", step: "*", result: "restart", reason: "y" }]), undefined);
});

test("engine: requires は完了の条件にだけ使い、記録の欠けの判定には使わない", () => {
  let ready = false;
  const skill: SkillSteps = {
    skill: "helper",
    steps: [
      { id: "a", kind: "run", title: "前" },
      { id: "b", kind: "run", title: "後", requires: () => (ready ? undefined : "検証が通っていません") },
    ],
  };
  const at = "2026-10-24T00:00:00Z";
  const ctx = (events: ProgressEvent[]): StepContext => ({
    config: {} as StepContext["config"], cycle: undefined, unit: "init", unitDirectory: "/nonexistent", events,
  });
  // 前から条件を満たしていても、後ろのステップは記録の欠けにならない
  ready = true;
  assert.deepEqual(evaluate(skill, ctx([])).orphans, []);
  const events: ProgressEvent[] = [{ at, skill: "helper", step: "a", result: "done" }, { at, skill: "helper", step: "b", result: "done" }];
  assert.equal(evaluate(skill, ctx(events)).current, undefined);
  ready = false;
  assert.equal(evaluate(skill, ctx(events)).current?.definition.id, "b", "条件を満たさなくなれば未完了");
});

test("step: implement の手前でセッションを切り替えると、implement は完了にならず次のセッションが同じステップから続ける", (t) => {
  const directory = built(t);
  upToG8(directory);
  const implement = report(directory, "G8", "--result", "approved", "--input", "OK");
  assert.equal(implement.step, "implement");
  assert.match(implement.report?.handover ?? "", /--result handover --reason/);

  const missing = cli(directory, "step", "report", "build-01", "implement", "001", "--result", "handover");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--reason/);
  const notAllowed = cli(directory, "step", "report", "build-01", "verify", "001", "--result", "handover", "--reason", "x");
  assert.equal(notAllowed.status, 1);

  const after = report(directory, "implement", "--result", "handover", "--reason", "完了時点の見込みが上限を超える");
  assert.equal(after.kind, "run");
  assert.equal(after.step, "implement");
  assert.match(after.note ?? "", /セッションを切り替えました/);
  assert.equal(events(directory).at(-1)?.["result"], "handover");
});

test("step restart builder --round integrate: 取り込みと衝突の解消・検証・突き合わせ・レビュー・PR だけを回す（#163）", (t) => {
  const directory = built(t);
  configure(directory, 'retrospective = "auto"');
  upToG8(directory);
  report(directory, "G8", "--result", "approved");
  report(directory, "implement", "--result", "done");
  report(directory, "verify", "--result", "done");
  write(directory, `${BUILD}/agreement.md`);
  report(directory, "agreement-review", "--result", "done");
  report(directory, "review", "--result", "done");
  write(directory, `${BUILD}/handoff.md`);
  assert.equal(report(directory, "handoff", "--result", "done").step, "retrospective");
  report(directory, "peak-actual", "--skill", "retrospective", "--result", "done");
  report(directory, "analyze", "--skill", "retrospective", "--result", "done");
  write(directory, `${BUILD}/retrospective.md`, "# 振り返り\n");
  report(directory, "write", "--skill", "retrospective", "--result", "done");
  report(directory, "retrospective", "--result", "done");
  report(directory, "pr", "--result", "done");
  assert.equal(report(directory, "publish", "--result", "done", "--pr", "1").kind, "done");

  const refused = cli(directory, "step", "restart", "build-01", "001", "--round", "return", "--reason", "x");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /使える値: integrate/);

  const first = JSON.parse(succeeds(directory, "step", "restart", "build-01", "001", "--round", "integrate", "--reason", "conductor ブランチへの取り込みで衝突", "--json")).directive as Directive;
  assert.equal(first.step, "integrate");
  assert.ok(first.read?.endsWith("skills/builder/steps/integrate.md"), String(first.read));
  assert.ok(first.report?.["failed"] !== undefined, "合意を変えないと解けなければ行き詰まりで報告できる");
  assert.equal(report(directory, "integrate", "--result", "done").step, "verify");
  assert.equal(report(directory, "verify", "--result", "done").step, "agreement-review");
  assert.equal(report(directory, "agreement-review", "--result", "done").step, "review");
  assert.equal(report(directory, "review", "--result", "done").step, "pr", "handoff と振り返りは回さない");
  assert.equal(report(directory, "pr", "--result", "done").step, "publish");
  assert.equal(report(directory, "publish", "--result", "done", "--pr", "1").kind, "done");
});
