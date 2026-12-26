import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ProgressEvent } from "../scripts/lib/progress.mts";
import { allowedResults, currentRound, evaluate, lintApproval, type SkillSteps, type StepContext } from "../scripts/lib/steps/engine.mts";
import { stepsOf } from "../scripts/lib/steps/index.mts";
import { publicationStep } from "../scripts/lib/steps/publication.mts";
import { currentMonth } from "../scripts/lib/patch.mts";
import { cli, cliWith, ESCALATION_BODY, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";

// 手順のエンジン（engine.mts・directive.mts・commands/step.mts）の性質を、サイクルの手順（through）を題材に確かめる。
// through だけの条件（G4・G10・fit・pr の完了の条件）は through.test.mts が確かめる

const CYCLE = "docs/hikyaku/cycles/001-test";
const STORIES = `${CYCLE}/planning/user-stories.md`;
const DELTA = `${CYCLE}/design/design-delta.md`;
const STORIES_BODY = "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n";
const PATCH = `patch-${currentMonth()}-list-sort`;
const PATCH_UNIT = `docs/hikyaku/patches/${currentMonth()}/list-sort`;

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

/** サイクル 001 を作っただけの状態（手順は stories から） */
function started(t: TestContext): string {
  return workspace(t, true);
}

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
}

interface Directive {
  kind: string;
  step?: string;
  read?: string;
  report?: Record<string, string>;
  note?: string;
  revise?: string;
  message?: string;
}

function next(directory: string): Directive {
  const result = cli(directory, "step", "next", "through", "001", "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

function report(directory: string, step: string, ...extra: string[]): Directive {
  return reportWith(directory, {}, step, ...extra);
}

function reportWith(directory: string, env: NodeJS.ProcessEnv, step: string, ...extra: string[]): Directive {
  const result = cliWith(directory, env, "step", "report", "through", step, "001", ...extra, "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

function events(directory: string): Record<string, unknown>[] {
  const path = join(directory, CYCLE, "progress.jsonl");
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

const DESIGN_DONE = ["--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts"];

/** G1 の手前まで進める（stories） */
function upToG1(directory: string): void {
  write(directory, STORIES, STORIES_BODY);
  report(directory, "stories", "--result", "done");
}

/** build の手前まで進める（stories → G1 → design。同意の要らない設計なので G4 は手順に入らない） */
function upToBuild(directory: string): void {
  upToG1(directory);
  report(directory, "G1", "--result", "approved", "--input", "OK");
  write(directory, DELTA, "# 設計差分\n");
  assert.equal(report(directory, "design", ...DESIGN_DONE).step, "build");
}

test("step next: 最初の1手は stories で、指示ファイルと報告のコマンドが返る", (t) => {
  const directory = started(t);
  const directive = next(directory);
  assert.equal(directive.kind, "run");
  assert.equal(directive.step, "stories");
  assert.ok(directive.read !== undefined && existsSync(directive.read), String(directive.read));
  assert.match(directive.report?.["done"] ?? "", /step report through stories 001-test --result done/);
  assert.equal(directive.report?.["skipped"], undefined, "stories はスキップできない");
});

test("step report: 成果物が無ければ done を受け付けず、記録もしない", (t) => {
  const directory = started(t);
  const result = cli(directory, "step", "report", "through", "stories", "001", "--result", "done");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /成果物がまだありません/);
  assert.match(result.stderr, /planning\/user-stories\.md/);
  assert.equal(existsSync(join(directory, CYCLE, "progress.jsonl")), false);
});

test("step report: 記録して次の1手を返す。--dry-run では書かない", (t) => {
  const directory = started(t);
  write(directory, STORIES, STORIES_BODY);
  const dry = JSON.parse(succeeds(directory, "step", "report", "through", "stories", "001", "--result", "done", "--dry-run", "--json"));
  assert.equal(dry.dryRun, true);
  assert.equal(existsSync(join(directory, CYCLE, "progress.jsonl")), false);

  const directive = report(directory, "stories", "--result", "done");
  assert.equal(directive.kind, "gate");
  assert.equal(directive.step, "G1");
  const [event] = events(directory);
  assert.equal(event?.["skill"], "through");
  assert.equal(event?.["step"], "stories");
  assert.equal(event?.["result"], "done");
  assert.equal(typeof event?.["hikyaku"], "string");
  assert.match(String(event?.["contextUnavailable"]), /CLAUDE_CODE_SESSION_ID/, "計測できないときは推測せず、理由を残す");
});

test("step report: 報告した時点のセッションとコンテキストを記録する", (t) => {
  const directory = started(t);
  write(directory, STORIES, STORIES_BODY);
  const home = temporaryDirectory(t);
  const line = (id: string, context: number) => JSON.stringify({
    type: "assistant", sessionId: "s-1", cwd: "/repo", isSidechain: false, timestamp: "2026-10-23T00:00:00Z",
    message: { id, model: "claude-opus-5-5", usage: { input_tokens: context, output_tokens: 10 } },
  });
  write(home, "projects/-repo/s-1.jsonl", `${line("a", 120_000)}\n${line("b", 420_000)}\n`);
  reportWith(directory, { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "s-1" }, "stories", "--result", "done");
  const last = events(directory).at(-1);
  assert.equal(last?.["context"], 420_000);
  assert.equal(last?.["session"], "s-1");
  assert.equal(last?.["contextUnavailable"], undefined);
});

test("step report: 現在地以外のステップと、スキップできないステップは受け付けない", (t) => {
  const directory = started(t);
  const ahead = cli(directory, "step", "report", "through", "build", "001", "--result", "done");
  assert.equal(ahead.status, 1);
  assert.match(ahead.stderr, /現在地のステップ（stories）か/);

  const skip = cli(directory, "step", "report", "through", "stories", "001", "--result", "skipped", "--reason", "小さいので");
  assert.equal(skip.status, 1);
  assert.match(skip.stderr, /スキップできません/);

  const unknown = cli(directory, "step", "report", "through", "plan", "001", "--result", "done");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /through にステップ plan はありません/);
});

test("step: 手順に入らないステップ（同意の要らない回の G4）は返らず、報告も受け付けない", (t) => {
  const directory = started(t);
  upToBuild(directory);
  const off = cli(directory, "step", "report", "through", "G4", "001", "--result", "approved", "--input", "OK");
  assert.equal(off.status, 1);
  assert.match(off.stderr, /行わないステップ/);
});

test("step: スキップできるステップも理由が必須で、スキップしたら次のステップへ進む", (t) => {
  const directory = started(t);
  upToBuild(directory);
  assert.equal(report(directory, "build", "--result", "done").step, "candidates");
  const noReason = cli(directory, "step", "report", "through", "candidates", "001", "--result", "skipped");
  assert.equal(noReason.status, 1);
  assert.match(noReason.stderr, /--reason/);
  assert.equal(report(directory, "candidates", "--result", "skipped", "--reason", "同意が要る候補なし").step, "pr");
  assert.equal(events(directory).at(-1)?.["reason"], "同意が要る候補なし");
});

test("step next: 手順書をまとめないスキルの報告の行は、8文字の結果名（approved / rejected）でもコマンドとの間に空白を置く", (t) => {
  const directory = workspace(t);
  succeeds(directory, "step", "report", "init", "cleanup", "--result", "done");
  succeeds(directory, "step", "report", "init", "register", "--result", "done");
  const text = succeeds(directory, "step", "next", "init");
  assert.match(text, /^gate: link-approval/m);
  assert.match(text, /^ {2}approved +node /m);
  assert.match(text, /^ {2}rejected +node /m);
});

test("step next: 段階ごとに手順書をまとめたスキルでは、報告のコマンドの共通の部分を1回だけ出す", (t) => {
  const directory = started(t);
  upToG1(directory);
  const text = succeeds(directory, "step", "next", "through", "001");
  assert.match(text, /plan\.md の「G1」の節/);
  assert.match(text, /^報告: node .* step report through G1 001-test --result <結果>\n {2}approved --input .*\n {2}rejected --input /m);
});

test("step: ゲートの承認は、差し戻しと報告し直しでだけ取り直しになる", (t) => {
  const directory = started(t);
  upToG1(directory);
  const rejected = cli(directory, "step", "report", "through", "G1", "001", "--result", "rejected");
  assert.equal(rejected.status, 1, "差し戻しには答えが要る");
  assert.match(rejected.stderr, /--input/);
  assert.equal(cli(directory, "step", "report", "through", "G1", "001", "--result", "done").status, 1, "ゲートに done は報告できない");

  const revise = report(directory, "G1", "--result", "rejected", "--input", "異常系を足して");
  assert.equal(revise.step, "G1");
  assert.equal(revise.revise, "異常系を足して");

  const approved = report(directory, "G1", "--result", "approved", "--input", "OK");
  assert.equal(approved.step, "design");
  const last = events(directory).at(-1);
  assert.equal(last?.["input"], "OK");
  assert.equal(last?.["approval"], "consent");
  assert.equal(last?.["hashes"], undefined, "承認対象のハッシュは記録しない");

  // 承認後の成果物の変更では巻き戻らない（変更は Git の履歴で追う）
  write(directory, STORIES, `${STORIES_BODY}- [x] US-1.2: 消せる（出所: チケット）\n`);
  assert.equal(next(directory).step, "design");

  // 取り直すと決めたら、前のステップを報告し直す
  report(directory, "stories", "--result", "done");
  assert.equal(next(directory).step, "G1");
});

test("step: 前のステップをやり直すと、後ろのステップもやり直しになる", (t) => {
  const directory = started(t);
  upToBuild(directory);
  assert.equal(report(directory, "build", "--result", "done").step, "candidates");
  // 成果物が消えれば、記録があってもそのステップからやり直す
  rmSync(join(directory, DELTA));
  const directive = next(directory);
  assert.equal(directive.step, "design");
  assert.match(directive.note ?? "", /成果物がありません/);
  write(directory, DELTA, "# 設計差分 v2\n");
  report(directory, "design", ...DESIGN_DONE);
  assert.equal(next(directory).step, "build", "古い build の完了は数えない");

  rmSync(join(directory, STORIES));
  rmSync(join(directory, DELTA));
  assert.equal(next(directory).step, "stories");
  write(directory, STORIES, STORIES_BODY);
  report(directory, "stories", "--result", "done");
  assert.equal(next(directory).step, "G1", "古い G1 の承認は数えない");
});

test("step: 後ろのステップの成果物があるのに記録が無ければ止まる", (t) => {
  const directory = started(t);
  write(directory, DELTA);
  const directive = next(directory);
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /現在地は stories ですが、その後のステップの成果物が先にあります: design/);
});

test("step: 前のステップに戻っても、記録のある後ろのステップの成果物は記録の欠けにしない", (t) => {
  const directory = started(t);
  upToBuild(directory);
  // stories を報告し直す（design-delta.md は残っている）
  const directive = report(directory, "stories", "--result", "done");
  assert.equal(directive.kind, "gate");
  assert.equal(directive.step, "G1");
});

test("step: v2 で作成したサイクルは扱わない", (t) => {
  const directory = started(t);
  const path = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/\| \d+\.\d+\.\d+ +\|/, "| 2.9.2 |"));
  const directive = next(directory);
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /v2\.9\.2 で作成されています/);
  write(directory, STORIES, STORIES_BODY);
  const result = cli(directory, "step", "report", "through", "stories", "001", "--result", "done");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v2\.9\.2/);
});

test("step: スキルが止まる状態（patch をサイクルへ引き継いだ）では stop を返し、前に受け取った directive の報告も受け付けない", (t) => {
  const directory = workspace(t);
  assert.equal(cli(directory, "step", "report", PATCH, "scope", "--result", "skipped", "--reason", "サイクルで進める").status, 0);
  const result = cli(directory, "step", "next", PATCH, "--json");
  assert.equal(result.status, 0, result.stderr);
  const directive = (JSON.parse(result.stdout) as { directive: Directive }).directive;
  assert.equal(directive.kind, "stop");
  assert.match(directive.message ?? "", /通常のサイクルへ引き継ぎました/);

  const before = readFileSync(join(directory, PATCH_UNIT, "progress.jsonl"), "utf8");
  const refused = cli(directory, "step", "report", PATCH, "scope", "--result", "failed", "--reason", "x");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /通常のサイクルへ引き継ぎました/);
  assert.equal(readFileSync(join(directory, PATCH_UNIT, "progress.jsonl"), "utf8"), before);
});

test("step report: escalates のステップの failed は、行き詰まりの報告の形式を満たさなければ受け付けない", (t) => {
  const directory = started(t);
  const failed = (step: string, reason: string) => cli(directory, "step", "report", "through", step, "001", "--result", "failed", "--reason", reason);
  // escalates の無い stories は自由文のまま記録する
  assert.equal(failed("stories", "チケットを読めない").status, 0);
  assert.match(next(directory).note ?? "", /前回は失敗しました: チケットを読めない/);
  upToBuild(directory);

  const lacking = failed("build", "テストが通らない。リトライ上限に達した");
  assert.equal(lacking.status, 1);
  assert.match(lacking.stderr, /行き詰まりの報告の形式を満たしていません/);
  assert.match(lacking.stderr, /「試したこと」の節がありません/);
  const partial = failed("build", ESCALATION_BODY.replace(" 失うもの: CSV での取り込み", ""));
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /「選択肢」の1件目に「失うもの:」がありません/);
  assert.equal(failed("build", ESCALATION_BODY).status, 0);
  assert.equal(next(directory).step, "build", "failed では現在地は動かない");
});

test("step: 行き詰まりでユーザーに上げるステップ（escalates）は、サイクルと patch の build", () => {
  for (const skill of ["through", "patch"]) {
    const escalating = (stepsOf(skill)?.steps ?? []).filter((step) => step.escalates === true).map((step) => step.id);
    assert.deepEqual(escalating, ["build"], skill);
  }
});

test("step lint: gate に escalates を付けた定義を問題として返す", () => {
  const problems = lintApproval({ skill: "synthetic", steps: [{ id: "G", kind: "gate", title: "t", consent: false, escalates: true }] });
  assert.deepEqual(problems, ["synthetic: ゲート G は escalates を持てません（failed を報告しないため）"]);
});

test("step lint: gate に countsFindings を付けた定義を問題として返す", () => {
  const problems = lintApproval({ skill: "synthetic", steps: [{ id: "G", kind: "gate", title: "t", consent: false, countsFindings: true }] });
  assert.deepEqual(problems, ["synthetic: ゲート G は countsFindings を持てません（done を報告しないため）"]);
});

test("step lint: 承認の種類の無い gate と、gate でないステップの consent・reworks を問題として返す", () => {
  const problems = lintApproval({ skill: "synthetic", steps: [
    { id: "a", kind: "run", title: "t", consent: false },
    { id: "G", kind: "gate", title: "t" },
    { id: "H", kind: "gate", title: "t", consent: false, reworks: "missing" },
  ] });
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(problems[0] ?? "", /a は gate でないのに consent を持っています/);
  assert.match(problems[1] ?? "", /ゲート G が承認の種類（consent）を持っていません/);
  assert.match(problems[2] ?? "", /ゲート H の reworks（missing）が、それより前の run ステップではありません/);
});

test("step: 予測ピークが必須のステップの done には --peak が要り、記録に残る", (t) => {
  const directory = started(t);
  upToG1(directory);
  const design = report(directory, "G1", "--result", "approved", "--input", "OK");
  assert.match(design.report?.["done"] ?? "", / --peak <見積もり直した予測ピーク>/);
  write(directory, DELTA, "# 設計差分\n");
  const reportDesign = (...extra: string[]) => cli(directory, "step", "report", "through", "design", "001", "--result", "done", ...extra);
  const missing = reportDesign();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--peak/);
  const retired = reportDesign("--bp", "3");
  assert.equal(retired.status, 1);
  assert.match(retired.stderr, /--bp は廃止/);
  const invalid = reportDesign("--peak", "big");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /トークン数で指定/);
  assert.equal(report(directory, "design", ...DESIGN_DONE).step, "build");
  assert.equal(events(directory).at(-1)?.["peak"], 200_000);

  const misplaced = cli(directory, "step", "report", "through", "build", "001", "--result", "done", "--peak", "200k");
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /build には --peak を添えられません/);
});

test("step: 件数を数えないステップには --findings を、申告を受けないステップには --harm を添えられない", (t) => {
  const directory = started(t);
  write(directory, STORIES, STORIES_BODY);
  const result = cli(directory, "step", "report", "through", "stories", "001", "--result", "done", "--findings", "1", "--adopted", "1");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stories には --findings/);
  const harm = cli(directory, "step", "report", "through", "stories", "001", "--result", "done", "--harm", "中");
  assert.equal(harm.status, 1);
  assert.match(harm.stderr, /stories には --harm/);
  assert.doesNotMatch(next(directory).report?.["done"] ?? "", /--findings|--harm/);
});

test("step: 完了の記録のあと、PR の作成と公開を終えるまで完了にしない", (t) => {
  const directory = started(t);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, `base_branch = "main"\n${readFileSync(config, "utf8")}`);
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  upToBuild(directory);
  report(directory, "build", "--result", "done");
  const premature = cli(directory, "step", "report", "through", "pr", "001", "--result", "done");
  assert.equal(premature.status, 1, "前のステップを終える前に pr を完了できない");
  assert.match(premature.stderr, /現在地のステップ（candidates）/);
  const pr = report(directory, "candidates", "--result", "skipped", "--reason", "なし");
  assert.equal(pr.step, "pr");
  assert.match(pr.report?.["done"] ?? "", / \[--pr <通常は添えない。PR はこのあとの publish で作る>\]$/);
  const misplaced = cli(directory, "step", "report", "through", "candidates", "001", "--result", "done", "--pr", "1");
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /--pr を添えられません/);

  write(directory, ".tmp/hikyaku-pr-through.md", "# x\n\n| 基準 | 確認 |\n|---|---|\n| US-1.1 | t |\n\nビルドの実行: Workflow（エージェント 3 体）\n");
  succeeds(directory, "cycle", "close", "001");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "work");
  const invalid = cli(directory, "step", "report", "through", "pr", "001", "--result", "done", "--pr", "あとで");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /URL か番号/);
  assert.equal(report(directory, "pr", "--result", "done").step, "publish", "完了の記録は PR を作る前に報告する");
  assert.equal(next(directory).step, "publish", "PR の作成と公開の処理が残っている");
  assert.equal(report(directory, "publish", "--result", "failed", "--reason", "Ready にできなかった").step, "publish", "失敗を報告しても公開は未完了のまま");
  assert.equal(report(directory, "publish", "--result", "done", "--pr", "https://github.com/o/r/pull/1").kind, "done", "公開を再実行してから完了になる");
  // publish はコミットしないローカルの記録に書き、完了の記録（progress.jsonl）には PR を持たない
  assert.deepEqual(events(directory).map((e) => e["step"]).filter((step) => step === "pr" || step === "publish"), ["pr"]);
  const local = readFileSync(join(directory, CYCLE, "progress.local.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(local.map((e) => [e.step, e.result, e.pr]), [["publish", "failed", undefined], ["publish", "done", "https://github.com/o/r/pull/1"]]);
  const exclude = readFileSync(join(directory, ".git", "info", "exclude"), "utf8");
  assert.match(exclude, /^progress\.local\.jsonl$/m, "ローカルの記録は git の除外に入れる");
  const after = cli(directory, "step", "report", "through", "build", "001", "--result", "failed", "--reason", ESCALATION_BODY);
  assert.equal(after.status, 1);
  assert.match(after.stderr, /手順はすべて終わっています/);
});

test("step feedback: PR を出したあとの修正を記録し、手順の現在地は変えない", (t) => {
  const directory = started(t);
  const early = cli(directory, "step", "feedback", "through", "001", "--summary", "直した");
  assert.equal(early.status, 1, "PR を出す前は記録しない");
  assert.match(early.stderr, /まだ PR を出していません/);

  const done: Record<string, unknown> = { at: "2026-12-01T00:00:00Z", skill: "through", step: "pr", result: "done" };
  write(directory, `${CYCLE}/progress.jsonl`, `${JSON.stringify(done)}\n`);
  const before = cli(directory, "step", "next", "through", "001", "--json").stdout;
  const noSummary = cli(directory, "step", "feedback", "through", "001");
  assert.equal(noSummary.status, 1);
  const dry = JSON.parse(succeeds(directory, "step", "feedback", "through", "001", "--summary", "x", "--dry-run", "--json"));
  assert.equal(dry.dryRun, true);
  assert.equal(events(directory).length, 1, "--dry-run では書かない");
  const recorded = JSON.parse(succeeds(directory, "step", "feedback", "through", "001",
    "--summary", "境界値の指摘を受けてテストを足した", "--source", "https://github.com/o/r/pull/1#discussion_r1", "--json"));
  assert.equal(recorded.count, 1);
  const last = events(directory).at(-1);
  assert.deepEqual([last?.["step"], last?.["result"], last?.["reason"], last?.["sources"]],
    ["pr-feedback", "done", "境界値の指摘を受けてテストを足した", ["https://github.com/o/r/pull/1#discussion_r1"]]);
  assert.equal(cli(directory, "step", "next", "through", "001", "--json").stdout, before, "現在地は変わらない");
  assert.match(succeeds(directory, "step", "status", "through", "001"), /PR を出したあとの修正（1 回）:\n.*境界値の指摘を受けてテストを足した/);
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

test("step lint: 定義と指示ファイルが揃っている", (t) => {
  const directory = temporaryDirectory(t);
  assert.match(succeeds(directory, "step", "lint"), /指示ファイルが揃っています/);
});

test("step status: 手順の一覧と現在地を返す", (t) => {
  const directory = started(t);
  const status = JSON.parse(succeeds(directory, "step", "status", "through", "001", "--json"));
  assert.equal(status.skill, "through");
  assert.equal(status.cycle, "001-test");
  assert.equal(status.current, "stories");
  const ids = (status.steps as { id: string; status: string }[]).map((step) => `${step.id}:${step.status}`);
  assert.ok(ids.includes("G4:off"), ids.join(", "));
  assert.ok(ids.includes("G1:pending"));
  upToG1(directory);
  const text = succeeds(directory, "step", "status", "through", "001");
  assert.match(text, /^ +stories +完了 /m);
  assert.match(text, /^→ +G1 +未完了 /m);
  assert.match(text, /^ +G4 +対象外 /m);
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
  const directory = workspace(t);
  assert.equal(existsSync(join(directory, PATCH_UNIT)), false);
  const first = JSON.parse(succeeds(directory, "step", "next", PATCH, "--json")) as { directive: Directive };
  assert.equal(first.directive.step, "scope");
  write(directory, `.tmp/hikyaku-pr-${PATCH}.md`, "## 依頼\n\n> 並び順\n\n## 合意した挙動\n\n### P-1: 並び順\n- [ ] P-1.1: 更新日の降順\n");
  succeeds(directory, "step", "report", PATCH, "scope", "--result", "done", "--peak", "200k");
  assert.equal(existsSync(join(directory, PATCH_UNIT, "progress.jsonl")), true);
});

test("step restart: 区切りより前の記録を使わず、手順を最初から回し直す", (t) => {
  const directory = started(t);
  upToBuild(directory);
  const result = cli(directory, "step", "restart", "through", "001", "--json");
  assert.equal(result.status, 1, "理由が要る");
  const count = events(directory).length;
  succeeds(directory, "step", "restart", "through", "001", "--reason", "回し直し", "--dry-run");
  assert.equal(events(directory).length, count, "--dry-run では書かない");
  const restarted = JSON.parse(succeeds(directory, "step", "restart", "through", "001", "--reason", "回し直し", "--json"));
  assert.equal(restarted.directive.step, "stories", "user-stories.md があっても、区切りより後の記録が無ければ未完了");
  assert.equal(events(directory).at(-1)?.["result"], "restart");
  assert.equal(events(directory).length, count + 1, "古い記録は消さない");
  assert.equal(report(directory, "stories", "--result", "done").step, "G1", "区切りより前の G1 の承認は数えない");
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
  const directory = started(t);
  const unknown = cli(directory, "step", "restart", "init", "--round", "add", "--reason", "x");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /使える値: migrate/, "init が定義した値だけを示す");
  const none = cli(directory, "step", "restart", "through", "001", "--round", "add", "--reason", "x");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /through には回の種類がありません/);
  assert.equal(existsSync(join(directory, CYCLE, "progress.jsonl")), false);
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

test("engine: セッションの切り替え（handover）は、それを持つステップだけが報告でき、完了にせず同じステップから続ける", (t) => {
  const skill: SkillSteps = {
    skill: "helper",
    steps: [
      { id: "a", kind: "run", title: "前" },
      { id: "b", kind: "run", title: "後", handover: true },
    ],
  };
  const [a, b] = skill.steps;
  assert.ok(a !== undefined && b !== undefined);
  assert.equal(allowedResults(a).includes("handover"), false);
  assert.equal(allowedResults(b).includes("handover"), true);
  const at = "2026-10-24T00:00:00Z";
  const ctx: StepContext = {
    config: {} as StepContext["config"], cycle: undefined, unit: "init", unitDirectory: "/nonexistent",
    events: [{ at, skill: "helper", step: "a", result: "done" }, { at, skill: "helper", step: "b", result: "handover", reason: "見込みが上限を超える" }],
  };
  const current = evaluate(skill, ctx).current;
  assert.equal(current?.definition.id, "b");
  assert.match(current?.note ?? "", /セッションを切り替えました（見込みが上限を超える）/);

  // いまの手順に handover を持つステップは無いので、CLI は受け付けない
  const directory = started(t);
  upToBuild(directory);
  const refused = cli(directory, "step", "report", "through", "build", "001", "--result", "handover", "--reason", "x");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /build に handover は報告できません/);
});
