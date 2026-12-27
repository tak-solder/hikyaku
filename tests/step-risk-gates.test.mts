/**
 * 設計に、ユーザーの同意（G4）が要るかの判定（scripts/lib/steps/design-consent.mts。ADR risk-ceiling-table・
 * approval-kind-in-step-definitions）。
 *
 * design の done の申告（--harm / --paths）を AI に任せてよい害の上限（[app]）・重い領域（[[app.areas]]）と比べ、
 * 設計の文書が触れるパスを申告・外との境界（[boundaries]）と照合して、サイクル（through）の G4 が手順に入るかを確かめる。
 * G4 に確認の回は無く、同意が要る回だけ手順に入る。基準の宣言は origin/HEAD との merge-base から読むので、
 * 一時リポジトリに origin を作る
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// steps/index.mts から読む（steps/<skill>.mts を先に読み込むと、循環で初期化前に参照される）
import { lintApproval } from "../scripts/lib/steps/engine.mts";
import { stepsOf } from "../scripts/lib/steps/index.mts";
import { cli, repository, succeeds, temporaryDirectory, testEnvironment, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const DESIGN = `${CYCLE}/design`;

function git(directory: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function commit(directory: string, message: string): void {
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "--allow-empty", "-m", message);
}

function withOrigin(t: TestContext, directory: string): void {
  const remote = temporaryDirectory(t);
  git(remote, "init", "--quiet", "--bare");
  git(directory, "remote", "add", "origin", remote);
  git(directory, "push", "-q", "origin", "main");
  git(directory, "remote", "set-head", "origin", "main");
}

interface Axes {
  exposure: string;
  data: string;
  impact: string;
}
/** 上限: 高まで / 中まで / 何も任せない */
const HIGH: Axes = { exposure: "personal", data: "none", impact: "low" };
const MEDIUM: Axes = { exposure: "internal", data: "none", impact: "low" };
const NONE: Axes = { exposure: "public", data: "none", impact: "low" };

interface Area {
  name: string;
  paths: string[];
}

function declaration(axes: Axes, areas: Area[] = []): string {
  const lines = ["", "[app]", `exposure = "${axes.exposure}"`, `data = "${axes.data}"`, `impact = "${axes.impact}"`];
  for (const area of areas) {
    lines.push("", "[[app.areas]]", `name = "${area.name}"`, `paths = [${area.paths.map((path) => `"${path}"`).join(", ")}]`);
  }
  return `${lines.join("\n")}\n`;
}

const GUIDE = [
  "# ドキュメントガイド",
  "",
  "| 論理名 | 管理 | パス | 概要 |",
  "| --- | --- | --- | --- |",
  "| decisions | hikyaku | `docs/adr/` | 設計判断 |",
  "",
].join("\n");

interface Setup {
  /** cycles.md の profile（G4 はどの profile でも同じ判定） */
  profile?: string;
  /** main にコミットして origin へ push する宣言（undefined なら宣言なし） */
  committed?: string;
  /** コミットしたあと作業ツリーだけで書き換える宣言（committed を置き換える） */
  working?: string;
  /** origin を作らない */
  noOrigin?: boolean;
  /** document-guide.md に decisions を登録する */
  guide?: boolean;
}

/** サイクル 001-test を持つワークスペース。宣言を main にコミットし、origin/HEAD → origin/main にする */
function workspace(t: TestContext, setup: Setup): string {
  const directory = repository(t);
  succeeds(directory, "init", "--root", "docs/hikyaku");
  succeeds(directory, "cycle", "new", "test");
  if (setup.profile !== undefined) {
    const cycles = join(directory, "docs/hikyaku/cycles.md");
    writeFileSync(cycles, readFileSync(cycles, "utf8").replace("| active | standard |", `| active | ${setup.profile.padEnd(8)} |`));
  }
  const config = join(directory, ".hikyaku.config");
  const original = readFileSync(config, "utf8");
  writeFileSync(config, `${original}${setup.committed ?? ""}`);
  if (setup.guide === true) write(directory, "docs/hikyaku/document-guide.md", GUIDE);
  write(directory, "src/api/handler.ts", "export {};\n");
  write(directory, "src/auth/session.ts", "export {};\n");
  write(directory, "src/billing/invoice.ts", "export {};\n");
  commit(directory, "main");
  if (setup.noOrigin !== true) withOrigin(t, directory);
  if (setup.working !== undefined) writeFileSync(config, `${original}${setup.working}`);
  return directory;
}

interface Directive {
  kind: string;
  step?: string;
  approval?: string;
  approvalReason?: string | null;
  args?: Record<string, unknown>;
  notices?: string[];
  report?: Record<string, string>;
}

function parse(stdout: string): Directive {
  return (JSON.parse(stdout) as { directive: Directive }).directive;
}

function next(directory: string): Directive {
  return parse(succeeds(directory, "step", "next", "through", "001", "--json"));
}

function report(directory: string, step: string, ...extra: string[]): Directive {
  return parse(succeeds(directory, "step", "report", "through", step, "001", ...extra, "--json"));
}

/** 企画を終えて、design の directive を返す */
function toDesign(directory: string): Directive {
  write(directory, `${CYCLE}/planning/user-stories.md`, "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n");
  report(directory, "stories", "--result", "done");
  const directive = report(directory, "G1", "--result", "approved", "--input", "OK");
  assert.equal(directive.step, "design");
  return directive;
}

/** 設計の文書。body は触れるパスなどの本文 */
function delta(body = ""): string {
  return `# 設計差分\n\n${body}\n## 運用する人の行動を変えること\n\nなし\n`;
}

interface Drive {
  /** design の done に添える申告 */
  declared?: string[];
  /** design-delta.md の本文 */
  delta?: string;
  /** design の報告の前に置くファイル（ADR・contracts.md など） */
  files?: Record<string, string>;
}

/** 企画を終えて design を報告する。返り値は次の1手（同意が要れば G4、要らなければ build） */
function designed(directory: string, drive: Drive = {}): Directive {
  toDesign(directory);
  for (const [path, content] of Object.entries(drive.files ?? {})) write(directory, path, content);
  write(directory, `${DESIGN}/design-delta.md`, drive.delta ?? delta());
  return report(directory, "design", "--result", "done", "--peak", "200k", ...(drive.declared ?? []));
}

function statuses(directory: string): string[] {
  return (JSON.parse(succeeds(directory, "step", "status", "through", "001", "--json")).steps as { id: string; status: string }[])
    .map((entry) => `${entry.id}:${entry.status}`);
}

interface Brief {
  boundaries: { declared: boolean; external: unknown[]; internal: unknown[] };
  undeclaredAreas: unknown[];
  verified: boolean;
  contracts?: string | null;
  contractsOutline?: { path: string; items: string[] };
}

/** gate brief G4 の JSON。境界は、宣言の有無と外・内の変更だけを取り出す */
function brief(directory: string): Brief {
  const json = JSON.parse(succeeds(directory, "gate", "brief", "G4", "through", "001", "--json")) as Brief;
  const { declared, external, internal } = json.boundaries;
  return { ...json, boundaries: { declared, external, internal } };
}

function designEvent(directory: string): { harm?: string; paths?: string[] } {
  const events = readFileSync(join(directory, CYCLE, "progress.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return events.findLast((event: { step: string }) => event.step === "design");
}

const AUTH: Area = { name: "auth", paths: ["src/auth/**"] };
const BILLING: Area = { name: "billing", paths: ["src/billing/**"] };
const WITHIN = ["--harm", "中", "--paths", "src/api/**"];

// ---------------------------------------------------------------------------
// step report の申告

test("step report: design の done に --harm と --paths（波括弧の外で区切る）を記録する", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH) });
  designed(directory, { declared: ["--harm", "中", "--paths", "src/{api,auth}/**,docs/x.md"] });
  const design = designEvent(directory);
  assert.equal(design.harm, "中");
  assert.deepEqual(design.paths, ["src/{api,auth}/**", "docs/x.md"]);
});

test("step report: 申告が欠けていても design の done は受け付ける", (t) => {
  const directory = workspace(t, {});
  assert.notEqual(designed(directory).step, "design");
});

test("step report: --harm に高・中以外、--paths に空の要素はエラー", (t) => {
  const directory = workspace(t, {});
  toDesign(directory);
  write(directory, `${DESIGN}/design-delta.md`, delta());
  const done = ["step", "report", "through", "design", "001", "--result", "done", "--peak", "200k"];
  const harm = cli(directory, ...done, "--harm", "低");
  assert.equal(harm.status, 1);
  assert.match(harm.stderr, /--harm は 高 か 中/);
  for (const paths of ["src/a/**,,src/b/**", "src/a/**,", ",", "src/{api,web/**,src/auth/**", "src/a}/**"]) {
    const result = cli(directory, ...done, "--paths", paths);
    assert.equal(result.status, 1, paths);
    assert.match(result.stderr, /--paths は/);
  }
});

test("step report: 波括弧の中の空の選択肢は glob として受け付ける", (t) => {
  const directory = workspace(t, {});
  designed(directory, { declared: ["--harm", "中", "--paths", "src/foo{,.test}.ts,src/{a,,b}/**"] });
  assert.deepEqual(designEvent(directory).paths, ["src/foo{,.test}.ts", "src/{a,,b}/**"]);
});

test("step report: design 以外のステップや、design の done 以外の報告には申告を添えられない", (t) => {
  const directory = workspace(t, {});
  write(directory, `${CYCLE}/planning/user-stories.md`, "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n");
  const stories = cli(directory, "step", "report", "through", "stories", "001", "--result", "done", "--harm", "中");
  assert.equal(stories.status, 1);
  assert.match(stories.stderr, /stories には --harm \/ --paths を添えられません/);
  toDesign(directory);
  const failed = cli(directory, "step", "report", "through", "design", "001", "--result", "failed", "--reason", "x", "--harm", "中");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /done の報告にだけ/);
});

test("directive: design の done の報告コマンドに申告の欄が載る", (t) => {
  const directory = workspace(t, {});
  const design = toDesign(directory);
  assert.match(design.report?.["done"] ?? "", /--harm 高\|中 --paths <触れるパスの glob,\.\.\.>/);
  assert.doesNotMatch(design.report?.["failed"] ?? "", /--harm/);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /done .*--harm 高\|中 --paths/, "テキストの directive でも読める");
});

test("step lint: gate に declaresRisk を付けた定義は弾く", () => {
  const problems = lintApproval({ skill: "x", steps: [{ id: "G9", kind: "gate", title: "t", consent: false, declaresRisk: true }] });
  assert.ok(problems.some((problem) => problem.includes("declaresRisk")), problems.join("\n"));
  const through = stepsOf("through");
  assert.ok(through !== undefined);
  assert.deepEqual(lintApproval(through), []);
});

// ---------------------------------------------------------------------------
// 害の上限と重い領域（申告）

test("G4: 申告が上限以内で重い領域に当たらなければ、どのプロファイルでも手順に入らない", (t) => {
  for (const profile of ["express", "standard", "thorough"]) {
    const directory = workspace(t, { profile, committed: declaration(MEDIUM, [AUTH]) });
    const directive = designed(directory, { declared: WITHIN, delta: delta("- `src/api/handler.ts`\n") });
    assert.equal(directive.step, "build", profile);
    assert.ok(statuses(directory).includes("G4:off"), profile);
  }
});

test("G4: 害の申告が上限を超えれば、express でも同意として返る", (t) => {
  const directory = workspace(t, { profile: "express", committed: declaration(MEDIUM) });
  const directive = designed(directory, { declared: ["--harm", "高", "--paths", "src/api/**"] });
  assert.deepEqual([directive.kind, directive.step, directive.approval], ["gate", "G4", "consent"]);
  assert.match(directive.approvalReason ?? "", /害の申告（高）が上限（中まで）を超える/);
  assert.equal(report(directory, "G4", "--result", "approved", "--input", "受け入れる").step, "build");
});

test("G4: 上限が「何も任せない」なら害が中でも同意", (t) => {
  const directory = workspace(t, { committed: declaration(NONE) });
  const directive = designed(directory, { declared: WITHIN });
  assert.deepEqual([directive.step, directive.approval], ["G4", "consent"]);
  assert.match(directive.approvalReason ?? "", /上限（何も任せない）を超える/);
});

test("G4: 3軸すべてが最下段なら害が高でも手順に入らない", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH) });
  assert.equal(designed(directory, { declared: ["--harm", "高", "--paths", "src/api/**"] }).step, "build");
});

test("G4: 申告したパスが重い領域に当たれば、害が中でも同意", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH, [AUTH]) });
  const directive = designed(directory, { declared: ["--harm", "中", "--paths", "src/auth/session.ts"] });
  assert.equal(directive.approval, "consent");
  assert.match(directive.approvalReason ?? "", /申告したパスが重い領域（auth）に当たる/);
});

test("G4: --harm か --paths のどちらかが欠ければ同意", (t) => {
  for (const [declared, missing] of [[["--harm", "中"], /（--paths）/], [["--paths", "src/api/**"], /（--harm）/], [[], /（--harm と --paths）/]] as const) {
    const directory = workspace(t, { committed: declaration(HIGH) });
    const directive = designed(directory, { declared: [...declared] });
    assert.deepEqual([directive.step, directive.approval], ["G4", "consent"], declared.join(" "));
    assert.match(directive.approvalReason ?? "", /design の申告（.*）が欠けている/);
    assert.match(directive.approvalReason ?? "", missing);
  }
});

test("G4: 宣言が無いワークスペースでは、申告が重くても欠けていても手順に入らず、notices を出さない", (t) => {
  const heavy = workspace(t, { noOrigin: true });
  const directive = designed(heavy, { declared: ["--harm", "高", "--paths", "src/auth/**"], delta: delta("- `src/auth/session.ts`\n") });
  assert.equal(directive.step, "build");
  assert.deepEqual(directive.notices, []);
  const missing = workspace(t, { profile: "thorough", noOrigin: true });
  assert.equal(designed(missing).step, "build");
  assert.deepEqual([brief(missing).undeclaredAreas, brief(missing).verified], [[], true]);
});

test("G4: 基準の宣言を読めない（incomplete）なら、申告が上限以内でも同意", (t) => {
  const directory = workspace(t, {
    committed: `\n[app]\nexposure = "everyone"\ndata = "none"\nimpact = "low"\n`,
    working: declaration(HIGH, [AUTH]),
  });
  const directive = designed(directory, { declared: WITHIN, delta: delta("- `src/api/handler.ts`\n") });
  assert.deepEqual([directive.step, directive.approval], ["G4", "consent"]);
  assert.equal(directive.approvalReason, "基準の宣言を読めず、AI に任せてよい害の上限が分からない", "申告と文書の両方から同じ理由が出ても重ねない");
});

test("G4: origin が無く作業ツリーにだけ宣言があると、上限が分からないので同意", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH), noOrigin: true });
  assert.equal(designed(directory, { declared: WITHIN }).approval, "consent");
});

test("G4: 作業ツリーで宣言を緩めても、基準の厳しい宣言で判定する", (t) => {
  const directory = workspace(t, { committed: declaration(MEDIUM), working: declaration(HIGH) });
  const directive = designed(directory, { declared: ["--harm", "高", "--paths", "src/api/**"] });
  assert.equal(directive.approval, "consent");
  assert.match(directive.approvalReason ?? "", /上限（中まで）/);
});

test("G4: ビルドを終えたあとに宣言が変わっても、承認の記録の無い G4 を現在地に戻さない", (t) => {
  const directory = workspace(t, { noOrigin: true });
  assert.equal(designed(directory, { declared: WITHIN }).step, "build");
  const config = join(directory, ".hikyaku.config");
  const original = readFileSync(config, "utf8");
  // ビルドの前なら、宣言が足されれば G4 が現れる
  writeFileSync(config, `${original}${declaration(NONE)}`);
  assert.equal(next(directory).step, "G4");
  writeFileSync(config, original);
  assert.equal(report(directory, "build", "--result", "done").step, "candidates");
  writeFileSync(config, `${original}${declaration(NONE)}`);
  assert.ok(statuses(directory).includes("G4:off"));
  assert.equal(next(directory).step, "candidates");
});

// ---------------------------------------------------------------------------
// 申告の裏取り（設計の文書が触れる重い領域）

test("G4: design-delta.md が申告に無い重い領域に触れれば、express でも同意", (t) => {
  const directory = workspace(t, { profile: "express", committed: declaration(HIGH, [AUTH, BILLING]) });
  const g4 = designed(directory, { declared: WITHIN, delta: delta("- `src/api/handler.ts` と `src/billing/invoice.ts` を変える\n") });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /設計が申告に無い重い領域（billing）に触れている/);
  assert.deepEqual(brief(directory).undeclaredAreas, [{ name: "billing", touched: ["src/billing/invoice.ts"] }]);
});

test("G4: このサイクルで足した ADR が申告に無い重い領域に触れても同意", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH, [BILLING]), guide: true });
  const g4 = designed(directory, {
    declared: WITHIN,
    delta: delta("- `src/api/handler.ts`\n"),
    files: { "docs/adr/20261117-billing.md": "# 請求\n\n影響範囲: `src/billing/**`\n" },
  });
  assert.equal(g4.approval, "consent");
  assert.deepEqual(brief(directory).undeclaredAreas, [{ name: "billing", touched: ["src/billing/**"] }]);
});

test("G4: 申告が当たっている領域は裏取りから除く", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH, [AUTH, BILLING]) });
  const g4 = designed(directory, {
    declared: ["--harm", "中", "--paths", "src/auth/**"],
    delta: delta("- `src/auth/session.ts` と `src/billing/invoice.ts`\n"),
  });
  // 申告した auth は「申告したパスが重い領域に当たる」で上がり、裏取りは申告に無い billing だけを挙げる
  assert.match(g4.approvalReason ?? "", /申告したパスが重い領域（auth）に当たる。設計が申告に無い重い領域（billing）に触れている/);
  assert.deepEqual(brief(directory).undeclaredAreas, [{ name: "billing", touched: ["src/billing/invoice.ts"] }]);
});

test("G4: --paths が無い回は、申告を空とみなして裏取りする", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH, [AUTH]) });
  const g4 = designed(directory, { declared: ["--harm", "中"], delta: delta("- `src/auth/session.ts`\n") });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /欠けている。設計が申告に無い重い領域（auth）/);
  assert.deepEqual(brief(directory).undeclaredAreas, [{ name: "auth", touched: ["src/auth/session.ts"] }]);
});

test("G4: ADR の一覧を読めなければ同意に倒す", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH, [AUTH]) });
  toDesign(directory);
  write(directory, `${DESIGN}/design-delta.md`, delta("- `src/api/handler.ts`\n"));
  // ADR の所在を引く document-guide.md を壊す
  writeFileSync(join(directory, "docs/hikyaku/document-guide.md"), "壊れたガイド\n");
  const g4 = report(directory, "design", "--result", "done", "--peak", "200k", ...WITHIN);
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /申告を裏取りできない/);
  assert.equal(brief(directory).verified, false);
});

// ---------------------------------------------------------------------------
// 尋ねていない残る危険

test("G4: ユーザーの答えを指していない残る危険が設計にあれば同意で、答え（Q の番号）を指せば手順に入らない", (t) => {
  const risk = (item: string) => `# 設計差分\n\n## 受け入れる危険\n\n- ${item}\n\n## 運用する人の行動を変えること\n\nなし\n`;
  const unasked = workspace(t, { profile: "express", noOrigin: true });
  const g4 = designed(unasked, { declared: WITHIN, delta: risk("同時に登録すると片方が失われる") });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /ユーザーに尋ねていない残る危険/);
  assert.match(succeeds(unasked, "gate", "brief", "G4", "through", "001"), /同時に登録すると片方が失われる/);
  const asked = workspace(t, { noOrigin: true });
  const answered = { [`${CYCLE}/planning/questions.md`]: "### Q3: 同時の登録で片方が失われてよいか\n**回答**: 受け入れる\n" };
  assert.equal(designed(asked, { declared: WITHIN, delta: risk("同時に登録すると片方が失われる（Q3 で受け入れ）"), files: answered }).step, "build");
});

// ---------------------------------------------------------------------------
// 外との境界（[boundaries]）

function boundaries(external: string[], internal: string[] = []): string {
  const list = (paths: string[]) => `[${paths.map((path) => `"${path}"`).join(", ")}]`;
  return `\n[boundaries]\nexternal = ${list(external)}\ninternal = ${list(internal)}\n`;
}

const PUBLIC_DELTA = delta("- `src/api/handler.ts` を変える\n");

test("G4: 外との境界に触れる設計は express でも同意で、提示に境界の変更が載る", (t) => {
  const directory = workspace(t, { profile: "express", committed: declaration(HIGH) + boundaries(["src/api/**"]) });
  const g4 = designed(directory, { declared: WITHIN, delta: PUBLIC_DELTA });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /外との境界（src\/api\/\*\*）/);
  assert.deepEqual(brief(directory).boundaries, {
    declared: true,
    external: [{ boundary: "src/api/**", touched: ["src/api/handler.ts"] }],
    internal: [],
  });
});

test("G4: design-delta.md が触れず contracts.md だけが外との境界に触れても同意で、提示に contracts.md の要点が載り、--full で全文が出る", (t) => {
  const directory = workspace(t, { committed: boundaries(["src/api/**"]) });
  const contracts = "# 外との契約の変更\n\n## API\n\n- `src/api/handler.ts` の応答に `email` を足す\n";
  const g4 = designed(directory, { delta: delta("- 外との契約は contracts.md\n"), files: { [`${DESIGN}/contracts.md`]: contracts } });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  const json = brief(directory);
  assert.deepEqual(json.boundaries, {
    declared: true,
    external: [{ boundary: "src/api/**", touched: ["src/api/handler.ts"] }],
    internal: [],
  });
  // サイクルでは、書いた本人が提示するので全文の代わりに契約ごとの要点とファイルの場所を添え、--full で全文を出す
  assert.equal(json.contracts, null);
  assert.equal(json.contractsOutline?.path, `${DESIGN}/contracts.md`);
  const text = succeeds(directory, "gate", "brief", "G4", "through", "001");
  assert.match(text, /照合した文書: .*contracts\.md/);
  assert.ok(!text.includes(contracts.trimEnd()));
  const full = JSON.parse(succeeds(directory, "gate", "brief", "G4", "through", "001", "--full", "--json")) as Brief;
  assert.equal(full.contracts, contracts);
  assert.ok(succeeds(directory, "gate", "brief", "G4", "through", "001", "--full").includes(contracts.trimEnd()));
});

test("G4: [app] が無く [boundaries] だけのワークスペースでも同意になる", (t) => {
  const directory = workspace(t, { committed: boundaries(["src/api/**"]) });
  const g4 = designed(directory, { delta: PUBLIC_DELTA });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  const json = brief(directory);
  assert.deepEqual(json.undeclaredAreas, []);
  assert.equal(json.boundaries.external.length, 1);
});

test("G4: 内部の境界にだけ触れるなら同意にせず、提示には内部の境界の変更として載る", (t) => {
  const directory = workspace(t, { committed: boundaries([], ["src/auth/**"]) });
  assert.equal(designed(directory, { delta: delta("- `src/auth/session.ts`\n") }).step, "build");
  assert.ok(statuses(directory).includes("G4:off"));
  assert.deepEqual(brief(directory).boundaries, {
    declared: true,
    external: [],
    internal: [{ boundary: "src/auth/**", touched: ["src/auth/session.ts"] }],
  });
});

test("G4: 作業ツリーで外との境界を消しても、基準の境界で同意になる", (t) => {
  const directory = workspace(t, { committed: boundaries(["src/api/**"]), working: "" });
  const g4 = designed(directory, { delta: PUBLIC_DELTA });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /外との境界（src\/api\/\*\*）/);
});

test("G4: 作業ツリーだけの境界の宣言で基準を読めなければ、同意に倒す", (t) => {
  const directory = workspace(t, { noOrigin: true, working: boundaries([], ["src/auth/**"]) });
  const g4 = designed(directory, { delta: delta("- `src/billing/invoice.ts`\n") });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /基準の \[boundaries\] を確かめられず/);
});

test("G4: 基準の [boundaries] だけが壊れていれば、[app] の上限は読めたまま同意にする", (t) => {
  const directory = workspace(t, {
    committed: `${declaration(HIGH)}\n[boundaries]\nexternal = ["src/api/**"]\nunknown = ["x"]\n`,
    working: declaration(HIGH),
  });
  const g4 = designed(directory, { declared: WITHIN });
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /\[boundaries\]/);
  assert.doesNotMatch(g4.approvalReason ?? "", /害の上限が分からない|上限.*を超える/, "[app] は読めるので、上限は理由にならない（incomplete にしない）");
});

test("G4: 外との境界と重い領域の裏取りが両方あれば、提示に両方が並ぶ", (t) => {
  const directory = workspace(t, { committed: declaration(HIGH, [BILLING]) + boundaries(["src/api/**"]) });
  const g4 = designed(directory, { declared: WITHIN, delta: delta("- `src/api/handler.ts` と `src/billing/invoice.ts`\n") });
  assert.equal(g4.approval, "consent");
  const json = brief(directory);
  assert.equal(json.boundaries.external.length, 1);
  assert.deepEqual(json.undeclaredAreas, [{ name: "billing", touched: ["src/billing/invoice.ts"] }]);
});

test("G4: 宣言が無ければ境界は declared: false で、手順に入らない", (t) => {
  const directory = workspace(t, {});
  const directive = designed(directory, { delta: PUBLIC_DELTA });
  assert.equal(directive.step, "build");
  assert.deepEqual(directive.notices, []);
  assert.deepEqual(brief(directory).boundaries, { declared: false, external: [], internal: [] });
});

test("G4: 境界を宣言していて ADR を読めなければ同意に倒す", (t) => {
  const directory = workspace(t, { committed: boundaries(["src/api/**"]) });
  toDesign(directory);
  write(directory, `${DESIGN}/design-delta.md`, delta());
  writeFileSync(join(directory, "docs/hikyaku/document-guide.md"), "壊れたガイド\n");
  const g4 = report(directory, "design", "--result", "done", "--peak", "200k");
  assert.deepEqual([g4.step, g4.approval], ["G4", "consent"]);
  assert.match(g4.approvalReason ?? "", /外との境界を照合できない/);
});

test("G4: 境界を宣言していなければ、ADR を読めなくても境界を理由に同意にしない", (t) => {
  const directory = workspace(t, {});
  toDesign(directory);
  write(directory, `${DESIGN}/design-delta.md`, delta());
  writeFileSync(join(directory, "docs/hikyaku/document-guide.md"), "壊れたガイド\n");
  const directive = report(directory, "design", "--result", "done", "--peak", "200k");
  assert.equal(directive.step, "build");
  assert.doesNotMatch(JSON.stringify(directive.notices), /境界/);
});

test("gate brief G4: 境界の変更と裏取りを JSON で出し、テキストは外と内を分ける", (t) => {
  const directory = workspace(t, { committed: boundaries(["src/api/**"], ["src/auth/**"]) });
  designed(directory, { delta: delta("- `src/api/handler.ts` と `src/auth/session.ts`\n") });
  const json = brief(directory);
  assert.deepEqual(json.boundaries.external, [{ boundary: "src/api/**", touched: ["src/api/handler.ts"] }]);
  assert.deepEqual(json.boundaries.internal, [{ boundary: "src/auth/**", touched: ["src/auth/session.ts"] }]);
  assert.deepEqual([json.undeclaredAreas, json.verified], [[], true]);
  const text = succeeds(directory, "gate", "brief", "G4", "through", "001");
  assert.match(text, /外との境界の変更（同意が要る）\n\n- src\/api\/\*\*: src\/api\/handler\.ts/);
  assert.doesNotMatch(text, /全文/);
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001", "--full"), /design-delta\.md（全文）/);
});
