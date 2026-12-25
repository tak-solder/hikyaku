import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addTables, cli, cliInput, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const DELTA = `${CYCLE}/through/design-delta.md`;
const STORIES = "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n- [ ] US-1.2: 消せる（出所: チケット）\n";

interface Directive { kind: string; skill: string; step?: string; section?: string; read?: string; args?: Record<string, unknown>; approvalReason?: string; message?: string }

function git(directory: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(directory: string): void {
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "x", "--allow-empty");
}

function directive(directory: string, ...args: string[]): Directive {
  return (JSON.parse(succeeds(directory, "step", ...args, "--json")) as { directive: Directive }).directive;
}
const next = (directory: string, phase = "through") => directive(directory, "next", phase, "001");
const report = (directory: string, step: string, ...extra: string[]) => directive(directory, "report", "through", step, "001", "--result", ...extra);
const design = (directory: string, ...extra: string[]) => report(directory, "design", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts", ...extra);

interface Start { branch: { status: string }; outcome: { kind: string; message?: string }; fit: { fit: boolean; reasons: string[] } }
const start = (directory: string, ...extra: string[]) => JSON.parse(succeeds(directory, "start", "through", "001", "--no-fetch", ...extra, "--json")) as Start;

/** 企画を終えてコミットした、main に居るワークスペース */
function planned(t: Parameters<typeof workspace>[0], tables = ""): string {
  const directory = workspace(t, true);
  if (tables !== "") addTables(directory, tables);
  writeFileSync(join(directory, ".hikyaku.config"), `base_branch = "main"\n${readFileSync(join(directory, ".hikyaku.config"), "utf8")}`);
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  write(directory, "src/a.ts", "export const a = 1;\n");
  commit(directory);
  return directory;
}

const draft = (directory: string, rows: string) => write(directory, ".tmp/hikyaku-pr-through.md", `# x\n\n| 基準 | 確認 |\n|---|---|\n${rows}\n`);

test("through: 設計から PR までを通し、確認だけの回では止まらない", (t) => {
  const directory = planned(t);
  const started = start(directory);
  assert.equal(started.outcome.kind, "continue");
  assert.equal(started.branch.status, "created");
  assert.equal(git(directory, "branch", "--show-current"), "hikyaku/001-test/through");
  const first = next(directory);
  assert.equal(first.step, "design");
  assert.equal(first.section, "design");
  assert.ok(first.read !== undefined && existsSync(first.read));
  assert.equal(cli(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "1k").status, 1, "design-delta.md が無ければ受け付けない");
  write(directory, DELTA, "# 設計差分\n\n## 運用する人の行動を変えること\n\nなし\n");
  assert.equal(design(directory).step, "build", "standard でも、確認の G4 は手順に入らない");
  assert.equal(report(directory, "build", "done").step, "candidates");
  assert.equal(report(directory, "candidates", "skipped", "--reason", "同意が要る候補なし").step, "pr");

  draft(directory, "| US-1.1 | t |");
  const open = cli(directory, "step", "report", "through", "pr", "001", "--result", "done");
  assert.match(open.stderr, /サイクルを閉じていません/);
  succeeds(directory, "cycle", "close", "001");
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /行の無い基準.*US-1\.2/);
  draft(directory, "| US-1.1 | t |\n| US-1.2 | 未達 |");
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /未達の基準.*US-1\.2/);

  const id = (JSON.parse(succeeds(directory, "ledger", "open", "through", "001", "--type", "risk", "--who", "user", "--when", "now", "--summary", "消せない", "--loses", "x", "--json")) as { record?: { id: string }; id?: string });
  const itemId = id.record?.id ?? id.id ?? "";
  assert.match(itemId, /^through\./);
  draft(directory, `| US-1.1 | t |\n| US-1.2 | 未達。${itemId} |`);
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /ユーザーの決定がありません/);
  succeeds(directory, "ledger", "decide", "through", itemId, "001", "--decision", "consented", "--by", "user", "--input", "後でよい", "--accepts", "消せないまま出す");
  commit(directory);
  assert.equal(report(directory, "pr", "done").step, "publish");
  assert.equal(report(directory, "publish", "done").kind, "done");
});

test("through: 手順書の節と報告の案内がテキストで読める", (t) => {
  const directory = planned(t);
  start(directory);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /through\.md の「design」の節/);
});

test("through: 運用する人の行動を変える設計は G4 の同意になり、差し戻せる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n\n## 運用する人の行動を変えること\n\n- 年に1回、証明書を更新する\n");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /運用する人/);
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001"), /証明書/);
  assert.equal(report(directory, "G4", "rejected", "--input", "やめて").step, "G4");
  assert.equal(report(directory, "G4", "approved", "--input", "よい").step, "build");
  assert.equal(report(directory, "build", "done").step, "candidates", "ビルドのあとに G4 へ戻らない");
});

test("through: 外との境界・上限を超える害・申告の欠けも G4 の同意になる", (t) => {
  const directory = planned(t, '\n[app]\nexposure = "public"\ndata = "personal-or-secret"\nimpact = "high"\n\n[boundaries]\nexternal = ["src/api/**"]\n');
  start(directory);
  write(directory, DELTA, "# 設計差分\n\n`src/api/x.ts` を足す\n");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /外との境界/);
});

test("through: 同意の無い constraints の差分があれば G10 が現れ、pr を報告できない", (t) => {
  const directory = planned(t);
  const guide = join(directory, "docs/hikyaku/document-guide.md");
  const text = readFileSync(guide, "utf8").split("\n").map((line) => (/^\|\s*constraints\s*\|/.test(line) ? "| constraints | hikyaku | docs/constraints.md | 制約 |" : line)).join("\n");
  writeFileSync(guide, text);
  commit(directory);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  report(directory, "build", "done");
  assert.equal(report(directory, "candidates", "skipped", "--reason", "なし").step, "pr");
  write(directory, "docs/constraints.md", "# 制約\n");
  commit(directory);
  const gate = next(directory);
  assert.equal(gate.step, "G10", "コミットした差分も見る");
  assert.match(JSON.stringify(gate.args?.["written"]), /constraints/);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /written=\["constraints/);
  assert.equal(report(directory, "G10", "approved", "--input", "よい").step, "pr");
});

test("through: 未決の事項があれば G10 で尋ねる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  report(directory, "build", "done");
  succeeds(directory, "ledger", "open", "plan", "001", "--type", "question", "--who", "user", "--when", "phase:architect", "--summary", "期限は");
  const gate = report(directory, "candidates", "skipped", "--reason", "なし");
  assert.equal(gate.step, "G10");
  assert.match(JSON.stringify(gate.args?.["userItems"]), /期限は/);
});

test("through: 予測ピークが上限を超えたら fit で止まり、切り替えると企画の残りの手順に戻る", (t) => {
  const directory = planned(t);
  git(directory, "switch", "-qc", "hikyaku/001-test/plan");
  for (const [step, ...rest] of [["inputs", "done"], ["scope", "done"], ["user-stories", "done"], ["review", "done", "--findings", "0", "--adopted", "0"]] as string[][]) {
    directive(directory, "report", "plan", step as string, "001", "--result", ...rest);
  }
  const route = directive(directory, "report", "plan", "G1", "001", "--result", "approved", "--input", "OK");
  assert.equal(route.step, "route");
  assert.equal(route.args?.["fit"], true);
  assert.equal(directive(directory, "report", "plan", "route", "001", "--result", "done").kind, "done", "企画だけの PR は作らない");

  const started = start(directory);
  assert.equal(started.branch.status, "ok", "企画のブランチのまま進める");
  assert.equal(git(directory, "branch", "--show-current"), "hikyaku/001-test/plan");
  assert.match(succeeds(directory, "pr", "base", "through", "001", "--no-fetch"), /main/);

  write(directory, DELTA, "# 設計差分\n");
  const fit = report(directory, "design", "done", "--peak", "900k", "--harm", "中", "--paths", "src/a.ts");
  assert.equal(fit.step, "fit");
  assert.match(String(fit.args?.["overPeak"]), /900k/);
  assert.equal(cli(directory, "step", "report", "through", "fit", "001", "--result", "done").status, 1);
  assert.equal(report(directory, "fit", "skipped", "--reason", "大きい").kind, "stop");
  assert.equal(next(directory, "plan").step, "retrospective");
  assert.equal(next(directory, "architect").step, "survey", "through/ の設計の下書きは、記録の欠けにならない");
  assert.equal(start(directory).outcome.kind, "stop");
});

test("through: 並行サイクルの設計と触れるパスが重なれば fit で尋ねる", (t) => {
  const directory = planned(t);
  succeeds(directory, "cycle", "new", "other", "--profile", "standard");
  write(directory, "docs/hikyaku/cycles/002-other/design/design-delta.md", "`src/a.ts` を変える\n");
  commit(directory);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  const fit = design(directory);
  assert.equal(fit.step, "fit");
  assert.match(JSON.stringify(fit.args?.["overlapping"]), /002-other.*src\/a\.ts/);
  assert.equal(report(directory, "fit", "done").step, "build", "ユーザーが進めると決めれば続ける");
});

test("start through: 通し実行にできないサイクルでは理由を添えて止まり、ブランチを作らない", (t) => {
  const directory = planned(t);
  git(directory, "branch", "hikyaku/001-test/architect");
  const branched = start(directory);
  assert.equal(branched.outcome.kind, "stop");
  assert.equal(branched.branch.status, "skipped");
  assert.match(branched.fit.reasons.join(), /architect/);
  git(directory, "branch", "-D", "hikyaku/001-test/architect");
  const cycles = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(cycles, readFileSync(cycles, "utf8").replaceAll("| standard |", "| thorough |"));
  assert.match(start(directory).fit.reasons.join(), /thorough/);
});

test("diff facts through: サイクルの文書を除き、テストの削除を並べる。pr body に載る", (t) => {
  const directory = planned(t);
  write(directory, "tests/a.test.ts", 'test("x", () => { expect(1).toBe(1); });\n');
  commit(directory);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  git(directory, "rm", "-q", "tests/a.test.ts");
  const facts = JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--no-fetch", "--json")) as { files: { path: string }[]; deletedTestFiles: { path: string }[] };
  assert.deepEqual(facts.files.map((file) => file.path), ["tests/a.test.ts"]);
  assert.equal(facts.deletedTestFiles.length, 1);
  const body = succeeds(directory, "pr", "body", "through", "001", "--no-fetch");
  assert.match(body, /tests\/a\.test\.ts/);
  assert.doesNotMatch(body, /agreement/);
});

test("next: 通し実行の途中のサイクルは conductor から再開するよう案内する", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  assert.match(succeeds(directory, "next", "001", "--no-fetch"), /通し実行の途中[\s\S]*\/hikyaku:conductor 001-test/);
});

test("step hook stop: 通し実行は、サイクルを閉じたあとも PR を作るまで引き止める", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  report(directory, "build", "done");
  report(directory, "candidates", "skipped", "--reason", "なし");
  const log = join(directory, CYCLE, "through/progress.jsonl");
  writeFileSync(log, readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.stringify({ ...(JSON.parse(line) as object), session: "s1" })).join("\n") + "\n");
  succeeds(directory, "cycle", "close", "001");
  const result = cliInput(directory, JSON.stringify({ session_id: "s1", cwd: directory }), {}, "step", "hook", "stop");
  assert.match(result.stdout, /block[\s\S]*through through/);
});
