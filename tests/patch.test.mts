import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { branchName, parseBranch } from "../scripts/lib/branch.mts";
import { currentMonth } from "../scripts/lib/patch.mts";
import { collectPromotions } from "../scripts/lib/promotions.mts";
import { skipTargetOf } from "../scripts/lib/reviewers.mts";
import { cli, cliInput, cliWith, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";

const MONTH = currentMonth();
const PHASE = `patch-${MONTH}-list-sort`;
const ROOT_UNIT = `docs/hikyaku/patches/${MONTH}/list-sort`;
const CYCLE_UNIT = `docs/hikyaku/cycles/001-test/patches/${MONTH}/list-sort`;
const SESSION = "s-patch";

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

/** base_branch を main にしてコミットしたワークスペース（サイクル 001-test あり） */
function committed(t: TestContext): string {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "main"\n');
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "init");
  return directory;
}

function json(directory: string, ...args: string[]): Record<string, any> {
  return JSON.parse(succeeds(directory, ...args, "--json"));
}

function report(t: TestContext, directory: string, step: string, ...extra: string[]): Record<string, any> {
  const env = { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: temporaryDirectory(t) };
  const result = cliWith(directory, env, "step", "report", PHASE, step, ...extra, "--json");
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).directive;
}

test("patch: ブランチ名は区切りに関わらず patch/YYYYMM/slug で、末尾がフェーズ名の slug も取り違えない", () => {
  const slash = { prefix: "hikyaku", separator: "/" };
  const dash = { prefix: "hikyaku", separator: "-" };
  assert.equal(branchName(slash, "patch-202611-list-sort"), "hikyaku/patch/202611/list-sort");
  assert.equal(branchName(dash, "patch-202611-list-sort", "001-test"), "hikyaku-patch-202611-list-sort");
  assert.deepEqual(parseBranch(slash, "hikyaku/patch/202611/list-sort"), { cycle: undefined, phase: "patch-202611-list-sort" });
  assert.deepEqual(parseBranch(dash, "hikyaku-patch-202611-list-sort"), { cycle: undefined, phase: "patch-202611-list-sort" });
  assert.deepEqual(parseBranch(slash, "hikyaku/patch/202611/close"), { cycle: undefined, phase: "patch-202611-close" });
  assert.equal(parseBranch(slash, "hikyaku/patch/202613/x"), undefined, "月が不正");
  assert.equal(parseBranch(slash, "hikyaku/patch/202611/a/b"), undefined, "slug に区切りを含む");
  assert.deepEqual(parseBranch(slash, "hikyaku/001-test/build-01"), { cycle: "001-test", phase: "build-01" });
});

test("patch: reviewers_skip の単位は patch", () => {
  assert.equal(skipTargetOf("patch-202611-list-sort"), "patch");
  assert.equal(skipTargetOf("build-01"), "build");
});

test("CLI: patch resolve はサイクルを推測せず、--cycle を渡したときだけサイクルに属す", (t) => {
  const directory = committed(t);
  succeeds(directory, "cycle", "use", "001");

  const independent = json(directory, "patch", "resolve", "List Sort");
  assert.equal(independent["phase"], PHASE);
  assert.equal(independent["cycle"], null, ".hikyaku.local の栞からサイクルを選ばない");
  assert.equal(independent["branch"], `hikyaku/patch/${MONTH}/list-sort`);
  assert.equal(independent["startPoint"], "main");
  assert.equal(independent["unitDirectory"], ROOT_UNIT);
  assert.equal(independent["resume"], false);

  succeeds(directory, "tasklist", "add", "001", "--title", "export", "--peak", "350k");
  const related = json(directory, "patch", "resolve", "list-sort", "--cycle", "001");
  assert.equal(related["cycle"], "001-test");
  assert.equal(related["unitDirectory"], CYCLE_UNIT);
  assert.deepEqual(related["pendingBuilds"], ["build-01"]);
});

test("CLI: patch resolve は同じ月の同じ slug の記録があれば conflict を返し、patch のブランチでは再開として扱う", (t) => {
  const directory = committed(t);
  write(directory, `${ROOT_UNIT}/progress.jsonl`, "");
  assert.match(String(json(directory, "patch", "resolve", "list-sort")["conflict"]), /同じ名前の patch の記録/);

  git(directory, "switch", "-q", "-c", `hikyaku/patch/${MONTH}/list-sort`);
  const resumed = json(directory, "patch", "resolve", "other-name");
  assert.equal(resumed["resume"], true);
  assert.equal(resumed["phase"], PHASE);
  assert.equal(resumed["conflict"], null);
});

test("CLI: サイクルに属す patch も、サイクルの base_branch から切る", (t) => {
  const directory = committed(t);
  assert.equal(json(directory, "patch", "resolve", "list-sort", "--cycle", "001")["startPoint"], "main");
});

test("CLI: patch resolve は、ローカルにしか無い同名のブランチも重複として返す", (t) => {
  const directory = committed(t);
  git(directory, "branch", `hikyaku/patch/${MONTH}/list-sort`);
  const resolved = json(directory, "patch", "resolve", "list-sort");
  assert.match(String(resolved["conflict"]), /同じ名前のブランチ/);
  assert.notEqual(resolved["remoteUnavailable"], null, "origin が無ければ確かめられなかったことを返す");
});

test("CLI: 再開で記録が無ければ recordMissing を返し、--cycle と記録の場所が食い違えば止める", (t) => {
  const directory = committed(t);
  git(directory, "switch", "-q", "-c", `hikyaku/patch/${MONTH}/list-sort`);
  const missing = json(directory, "patch", "resolve");
  assert.equal(missing["resume"], true);
  assert.equal(missing["recordMissing"], true);

  write(directory, `${ROOT_UNIT}/progress.jsonl`, "");
  assert.equal(json(directory, "patch", "resolve")["recordMissing"], false);
  const mismatch = cli(directory, "patch", "resolve", "--cycle", "001");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /サイクルに属さない patch/);
});

test("CLI: サイクルの [branch] を上書きしていても、再開と Stop フックが patch のブランチを読む", (t) => {
  const directory = committed(t);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", '[branch]\nprefix = "cyc"\n');
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "cycle config");
  const created = json(directory, "patch", "resolve", "list-sort", "--cycle", "001");
  assert.equal(created["branch"], `cyc/patch/${MONTH}/list-sort`);

  git(directory, "switch", "-q", "-c", created["branch"]);
  const env = { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: temporaryDirectory(t) };
  assert.equal(cliWith(directory, env, "step", "report", PHASE, "scope", "001", "--result", "failed", "--reason", "x").status, 0);
  const resumed = json(directory, "patch", "resolve");
  assert.equal(resumed["resume"], true);
  assert.equal(resumed["cycle"], "001-test");

  const input = JSON.stringify({ hook_event_name: "Stop", cwd: directory, session_id: SESSION, stop_hook_active: false });
  const hooked = cliInput(directory, input, {}, "step", "hook", "stop");
  assert.equal(hooked.status, 0, hooked.stderr);
  assert.match(hooked.stdout, /scope/);
});

const DRAFT = `.tmp/hikyaku-pr-${PHASE}.md`;
const AGREED = "## 依頼\n\n> 並び順\n\n## 合意した挙動\n\n### P-1: 並び順\n- 変更後:\n- [ ] P-1.1: 更新日の降順\n- [ ] P-1.2: 空なら案内\n";
const RUN_LINE = "\nビルドの実行: Workflow（エージェント 3 体）\n";

/** 合意から build の完了まで進める */
function built(t: TestContext, directory: string, draft = AGREED): void {
  succeeds(directory, "patch", "start", "list-sort");
  write(directory, DRAFT, draft);
  report(t, directory, "scope", "--result", "done", "--peak", "200k");
  report(t, directory, "P1", "--result", "approved", "--input", "1a");
  report(t, directory, "pr", "--result", "done", "--pr", "https://github.com/o/r/pull/1");
  report(t, directory, "build", "--result", "done");
}

test("CLI: patch start は、ブランチと記録を作り、別の作業のブランチでは作らずに尋ねる", (t) => {
  const directory = committed(t);
  assert.match(succeeds(directory, "patch", "start", "list-sort", "--dry-run"), /--dry-run のため作っていません/);
  assert.equal(existsSync(join(directory, ROOT_UNIT)), false);
  git(directory, "switch", "-q", "-c", "feature/other");
  const asked = cli(directory, "patch", "start", "list-sort");
  assert.equal(asked.status, 2);
  assert.match(asked.stdout, /ユーザーに尋ねて/);
  git(directory, "switch", "-q", "main");
  assert.match(succeeds(directory, "patch", "start", "list-sort"), new RegExp(`次: step next ${PHASE}\\nコードは、.*要る行だけを読む`));
  assert.ok(existsSync(join(directory, ROOT_UNIT, "progress.jsonl")));
  assert.match(succeeds(directory, "patch", "start"), /再開/);
  write(directory, DRAFT, AGREED);
  assert.doesNotMatch(spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: directory, encoding: "utf8" }).stdout, /\.tmp/);
  git(directory, "switch", "-q", "main");
  assert.match(cli(directory, "patch", "start", "list-sort").stderr, /別の slug/);
});

test("CLI: サイクルに属さない patch は、合意 → Draft PR → ビルド → 公開と進み、合意した挙動の確認がそろうまで公開を終えられない", (t) => {
  const directory = committed(t);
  succeeds(directory, "patch", "start", "list-sort");
  const scope = json(directory, "step", "next", PHASE)["directive"];
  assert.deepEqual([scope["step"], scope["args"]["draft"], scope["args"]["cycle"]], ["scope", DRAFT, "なし"]);
  assert.match(cli(directory, "step", "report", PHASE, "scope", "--result", "done", "--peak", "200k").stderr, /合意の下書き/);
  write(directory, DRAFT, "## 依頼\n");
  assert.match(cli(directory, "step", "report", PHASE, "scope", "--result", "done", "--peak", "200k").stderr, /P-1\.1/);
  write(directory, DRAFT, AGREED);
  const p1 = report(t, directory, "scope", "--result", "done", "--peak", "900k");
  assert.deepEqual([p1.step, p1.approval, p1.args.overEstimate], ["P1", "consent", true], "大きさは止めずに P1 で一緒に尋ねる");
  assert.equal(report(t, directory, "P1", "--result", "approved", "--input", "1a").step, "pr");
  const build = report(t, directory, "pr", "--result", "done", "--pr", "https://github.com/o/r/pull/1");
  assert.equal(build.step, "build");
  assert.match(build.read, /through\/build\.md$/, "ビルドの手順書は通し実行と同じ");
  assert.equal(report(t, directory, "build", "--result", "done").step, "docs");
  const publish = report(t, directory, "docs", "--result", "skipped", "--reason", "なし");
  assert.deepEqual([publish.step, publish.args.pr], ["publish", "https://github.com/o/r/pull/1"]);

  const refused = () => cli(directory, "step", "report", PHASE, "publish", "--result", "done").stderr;
  assert.match(refused(), /ビルドの実行/);
  write(directory, DRAFT, `${AGREED}${RUN_LINE}`);
  write(directory, "tests/a.test.ts", "x\n");
  const record = (text: string) => assert.equal(cliInput(directory, text, {}, "build", "criteria", PHASE, "--build", "B1", "--record").status, 0);
  record("P-1.1: `tests/a.test.ts` の「降順」");
  succeeds(directory, "pr", "body", PHASE, "--draft", "--no-fetch");
  assert.match(refused(), /行の無い基準.*P-1\.2/);
  record("P-1.2: 未達。出さない");
  succeeds(directory, "pr", "body", PHASE, "--draft", "--no-fetch");
  assert.match(refused(), /合意した挙動を満たしていません: P-1\.2.*scope/);
  record("P-1.2: 手で確かめた");
  assert.match(succeeds(directory, "pr", "body", PHASE, "--draft", "--no-fetch"), /受け入れ基準ごとの確認、差分の事実/);
  assert.equal(report(t, directory, "publish", "--result", "done").kind, "done");
});

test("CLI: 合意を尋ねたあとでも、すべて通常のサイクルへ引き継げば止まる。以前の版の fit の記録も読む", (t) => {
  const directory = committed(t);
  succeeds(directory, "patch", "start", "list-sort");
  write(directory, DRAFT, AGREED);
  report(t, directory, "scope", "--result", "done", "--peak", "200k");
  report(t, directory, "P1", "--result", "rejected", "--input", "1c");
  const stopped = report(t, directory, "scope", "--result", "skipped", "--reason", "002-sort へ引き継いだ");
  assert.equal(stopped.kind, "stop");
  assert.match(stopped.message, /通常のサイクルへ引き継ぎました/);
  write(directory, `${ROOT_UNIT}/progress.jsonl`, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "patch", step: "fit", result: "skipped", reason: "x" })}\n`);
  assert.equal(json(directory, "step", "next", PHASE)["directive"]["kind"], "stop");
});

test("CLI: decisions・constraints の差分は、P1 で示した文面なら尋ね直さず、その外に出たときだけ P2 で同意を取る", (t) => {
  const directory = committed(t);
  write(directory, "docs/hikyaku/document-guide.md", "# Document Guide\n\n| 論理名 | 管理 | パス | 概要 |\n|---|---|---|---|\n| overview | hikyaku | docs/overview.md | 構造 |\n| constraints | hikyaku | docs/constraints.md | 制約 |\n");
  write(directory, "docs/constraints.md", "# 制約\n\n## 件数\n\n- **制約**: 100 件まで\n");
  git(directory, "add", "-A");
  // 始める前の状態は、記録の1秒前までのコミットで区切られるので、日時を過去にする
  const dated = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--amend", "-m", "guide"], {
    cwd: directory, encoding: "utf8", env: { ...testEnvironment(), GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
  });
  assert.equal(dated.status, 0, dated.stderr);
  built(t, directory, `${AGREED}\n## 同意する文面\n\n\`\`\`diff\n-- **制約**: 100 件まで\n+- **制約**: 50 件まで\n\`\`\`\n`);
  write(directory, "docs/overview.md", "# overview\n\n直した\n");
  write(directory, "docs/constraints.md", "# 制約\n\n## 件数\n\n- **制約**: 50 件まで\n");
  assert.equal(report(t, directory, "docs", "--result", "done").step, "publish", "P1 で同意を得た文面と、overview の修正では尋ねない");

  // 承認のあとに下書きを書き換えても、同意の範囲は広がらない
  write(directory, DRAFT, readFileSync(join(directory, DRAFT), "utf8").replace("+- **制約**: 50 件まで", "+- **制約**: 50 件まで\n+- **受け入れたこと**: 消せない"));
  write(directory, "docs/constraints.md", "# 制約\n\n## 件数\n\n- **制約**: 50 件まで\n- **受け入れたこと**: 消せない\n");
  const gate = report(t, directory, "docs", "--result", "done");
  assert.equal(gate.step, "P2");
  assert.deepEqual(gate.args.consentChanges, ["constraints: docs/constraints.md（変更）"]);
  assert.equal(report(t, directory, "P2", "--result", "approved", "--input", "よい").step, "publish");
  write(directory, "docs/constraints.md", "# 制約\n");
  assert.equal(report(t, directory, "docs", "--result", "done").step, "P2", "同意に無い行を消したときも尋ねる");
});

test("CLI: patch の build input と diff facts は、合意を基準にし、セキュリティ専任が要るかを差分と境界から判定する", (t) => {
  const directory = committed(t);
  writeFileSync(join(directory, ".hikyaku.config"), `${readFileSync(join(directory, ".hikyaku.config"), "utf8")}\n[boundaries]\nexternal = ["src/api/**"]\n`);
  write(directory, "src/api/list.ts", "export const a = 1;\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "boundaries");
  built(t, directory);
  const input = json(directory, "build", "input", PHASE, "--tests", "npm test")["args"];
  assert.deepEqual([input["docs"]["stories"], input["builds"][0]["criteria"], input["waves"]], [DRAFT, ["P-1.1", "P-1.2"], [["B1"]]]);
  assert.equal("places" in input, false);
  assert.equal(json(directory, "build", "input", PHASE, "--tests", "npm test", "--places", "src/api/list.ts:sort")["args"]["places"], "src/api/list.ts:sort");
  assert.match(input["commands"]["facts"], new RegExp(`diff facts ${PHASE}$`));
  const judge = () => json(directory, "diff", "facts", PHASE, "--no-fetch", "--format", "security") as unknown as { required: boolean; signals: { title: string }[] };
  assert.equal(judge().required, false, "記録と下書きだけでは当たらない");
  write(directory, "src/api/list.ts", "export const a = 2;\n");
  assert.deepEqual([judge().required, judge().signals.map((signal) => signal.title)], [true, ["外との境界に触れる"]]);
});

test("CLI: サイクルに属す patch は handoff.md を書かないと docs を終えられず、close-cycle の候補に入る", (t) => {
  const directory = committed(t);
  succeeds(directory, "patch", "start", "list-sort", "--cycle", "001");
  // 記録ができたあとは、サイクルを渡さなくても属すサイクルを導く
  assert.equal(json(directory, "step", "next", PHASE)["directive"]["cycle"], "001-test");
  write(directory, DRAFT, AGREED);
  const step = (name: string, ...extra: string[]) => cli(directory, "step", "report", PHASE, name, "001", ...extra);
  for (const [name, ...extra] of [["scope", "done", "--peak", "200k"], ["P1", "approved", "--input", "OK"], ["pr", "done", "--pr", "1"], ["build", "done"]]) {
    assert.equal(step(name as string, "--result", ...extra).status, 0);
  }
  assert.match(step("docs", "--result", "done").stderr, /handoff\.md/);
  write(directory, `${CYCLE_UNIT}/handoff.md`, "# patch\n\n## 永続化すること\n\n- `overview` [中]: 一覧は更新日の降順（patch で変更）\n");
  const next = JSON.parse(step("docs", "--result", "done", "--json").stdout).directive;
  assert.equal(next.step, "publish", "サイクルに属す patch は P2 を出さない");

  const promotions = collectPromotions(join(directory, "docs/hikyaku/cycles/001-test"));
  assert.ok(promotions.sources.includes(`patches/${MONTH}/list-sort/handoff.md`));
  assert.equal(promotions.candidates[0]?.target, "overview");
});

test("CLI: Stop フックは、現在のブランチの patch の手順が途中なら止め、別のブランチでは patch を見ない", (t) => {
  const directory = committed(t);
  git(directory, "switch", "-q", "-c", `hikyaku/patch/${MONTH}/list-sort`);
  report(t, directory, "scope", "--result", "failed", "--reason", "x");
  const hook = () => {
    const input = JSON.stringify({ hook_event_name: "Stop", cwd: directory, session_id: SESSION, stop_hook_active: false });
    const result = cliInput(directory, input, {}, "step", "hook", "stop");
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(hook(), /scope/);
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "start");
  git(directory, "switch", "-q", "main");
  git(directory, "merge", "-q", `hikyaku/patch/${MONTH}/list-sort`);
  assert.equal(hook(), "", "patch のブランチに居なければ、マージ済みの patch の記録は読まない");
});

test("CLI: patch prune は、PR を作った古い月の記録を消し、PR の無いものといま居るブランチの patch は残す", (t) => {
  const directory = committed(t);
  const done = (step: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "patch", step, result: "done", ...extra });
  const finished = ["start", "survey", "scope", "fit", "P1", "pr", "implement", "verify", "review", "publish"].map((step) =>
    step === "scope" ? done(step, { peak: 1000 }) : step === "pr" ? done(step, { pr: "1" }) : step === "P1" ? done(step, { result: "approved" }) : done(step),
  );
  finished.splice(9, 0, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "patch", step: "persist", result: "skipped", reason: "なし" }));
  write(directory, "docs/hikyaku/patches/202601/finished/progress.jsonl", `${finished.join("\n")}\n`);
  write(directory, "docs/hikyaku/patches/202601/halfway/progress.jsonl", `${done("start")}\n`);
  write(directory, "docs/hikyaku/patches/202605/recent/progress.jsonl", `${finished.join("\n")}\n`);
  // 公開の記録を push する前にマージされた（pr までしか記録が無い）
  write(directory, "docs/hikyaku/patches/202601/merged-early/progress.jsonl", `${finished.slice(0, 7).join("\n")}\n`);
  // いま居るブランチの patch
  write(directory, "docs/hikyaku/patches/202601/working/progress.jsonl", `${finished.join("\n")}\n`);
  git(directory, "switch", "-q", "-c", "hikyaku/patch/202601/working");

  const dry = json(directory, "patch", "prune", "--before", "202603", "--dry-run");
  assert.deepEqual(dry["removed"], ["docs/hikyaku/patches/202601/finished", "docs/hikyaku/patches/202601/merged-early"]);
  assert.ok(existsSync(join(directory, "docs/hikyaku/patches/202601/finished")), "--dry-run は消さない");

  json(directory, "patch", "prune", "--before", "202603");
  assert.ok(!existsSync(join(directory, "docs/hikyaku/patches/202601/finished")));
  assert.ok(existsSync(join(directory, "docs/hikyaku/patches/202601/halfway")), "PR の記録が無いものは残す");
  assert.ok(existsSync(join(directory, "docs/hikyaku/patches/202601/working")), "いま居るブランチの patch は残す");
  assert.ok(!existsSync(join(directory, "docs/hikyaku/patches/202601/merged-early")));
  assert.ok(existsSync(join(directory, "docs/hikyaku/patches/202605/recent")), "--before より後の月は残す");
});

test("CLI: patch の context は永続ドキュメントを返し、サイクルに属すなら要件と設計も返す", (t) => {
  const directory = committed(t);
  write(directory, "docs/hikyaku/cycles/001-test/planning/user-stories.md");
  const independent = json(directory, "context", PHASE);
  assert.equal(independent["cycle"], null);
  assert.ok(!independent["suggestions"].some((s: { origin: string }) => s.origin === "cycle"));
  const related = json(directory, "context", PHASE, "001");
  assert.ok(related["suggestions"].some((s: { ref: string }) => s.ref === "planning/user-stories.md"));
});

test("CLI: patch のレビューは review を使わず、config --no-cycle はサイクルを選ばない", (t) => {
  const directory = committed(t);
  succeeds(directory, "cycle", "use", "001");
  git(directory, "switch", "-q", "-c", `hikyaku/patch/${MONTH}/list-sort`);
  assert.match(cli(directory, "review", "resolve", "code", PHASE, "--no-fetch").stderr, /ビルド（build-NN）でだけ/);
  assert.equal(json(directory, "config", "--no-cycle")["cycle"], undefined);
  assert.equal(json(directory, "config")["cycle"], "001-test");
  assert.equal(cli(directory, "config", "--require-cycle", "--no-cycle").status, 1);
  assert.match(readFileSync(join(directory, ".hikyaku.config"), "utf8"), /base_branch/);
});
