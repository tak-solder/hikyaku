/**
 * G4・G8 の提示（gate brief。build-12・US-12）— test-spec の「（解釈）」の読み取り、G8 の未対応の受け入れ基準、
 * 提示の描画、CLI。G4 の境界の照合と同意は step-risk-gates.test.mts（基準のブランチを用意するため）
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { g1Brief, g8Brief, operationChanges, renderG1Brief, NOT_COVERED_HEADING, renderG4Brief, renderG8Brief, type G4Brief, type G8Brief } from "../scripts/lib/gate-brief.mts";
import { INTERPRETED_MARK, markdownSection, parseTestSpec, TEST_CHANGES_HEADING, TEST_CHECKS_HEADING, UNTESTED_HEADING } from "../scripts/lib/traceability.mts";
import { cli, succeeds, temporaryDirectory, workspace, write } from "./helpers.mts";

const FENCE = "```";

// ---------------------------------------------------------------------------
// parseTestSpec

/** test-spec.md を組み立てる */
const spec = (checks: string[], untested: string[] = ["なし"], changes: string[] = ["なし"]): string => [
  "# Build 03: x テスト仕様", "",
  `## ${TEST_CHECKS_HEADING}`, "", ...checks.map((line) => `- ${line}`), "",
  "## 例外", "",
  `### ${UNTESTED_HEADING}`, "", ...untested.map((line) => `- ${line}`), "",
  `### ${TEST_CHANGES_HEADING}`, "", ...changes.map((line) => `- ${line}`), "",
].join("\n");

test("parseTestSpec: 行頭の番号だけを対応として読み、本文の番号は数えない", () => {
  const parsed = parseTestSpec(spec(["US-12.1: 外との境界に当たる", "US-12.2, US-12.4: US-9.9 と同じ順に並ぶ", "—: 補助"]));
  assert.deepEqual(parsed.checks.map((check) => check.criteria), [["US-12.1"], ["US-12.2", "US-12.4"], []]);
  assert.deepEqual(parsed.untested, []);
  assert.deepEqual(parsed.testChanges, []);
});

test("parseTestSpec: 番号の後ろの「（解釈）」（半角も）だけを印と読み、字下げの続きを含める", () => {
  const parsed = parseTestSpec(spec(["US-1.1（解釈）: 空行を区切りとみなす\n  基準に扱いが無い", "US-1.2 (解釈): y", "US-1.3: 本文の（解釈）は印ではない"]));
  assert.deepEqual(parsed.checks.map((check) => check.interpreted), [true, true, false]);
  assert.match(parsed.checks[0]?.text ?? "", /区切りとみなす 基準に扱いが無い/);
  assert.equal(INTERPRETED_MARK, "（解釈）");
});

test("parseTestSpec: 例外の節を読み、コードブロックの中は読まない", () => {
  const parsed = parseTestSpec(`${spec(["US-1.1: a"], ["US-1.2: 外部の画面なので手で確かめる"], ["`tests/a.test.ts`: 仕様の変更で期待値を変える"])}\n${FENCE}\n## ${TEST_CHECKS_HEADING}\n- US-9.9: 例\n${FENCE}\n`);
  assert.equal(parsed.checks.length, 1);
  assert.deepEqual(parsed.untested.map((check) => check.criteria), [["US-1.2"]]);
  assert.deepEqual(parsed.testChanges, ["`tests/a.test.ts`: 仕様の変更で期待値を変える"]);
});

test("g8Brief: 「対応する受け入れ基準」の節に番号が1つも無ければ追跡できない扱いにする", (t) => {
  const { cycle, build } = buildDirectory(t, {
    stories: STORIES,
    issue: "# Build 03\n\n## 対応する受け入れ基準\n\nなし\n\n## 受け入れ基準\n\n- [ ] 基準の文\n",
    testSpec: spec(["—: 1"]),
  });
  const brief = g8Brief(cycle, build);
  assert.equal(brief.uncovered, undefined);
  assert.equal(brief.criteriaSection, "- [ ] 基準の文");
});

test("markdownSection: コードブロックの中の # の行で節を切らない", () => {
  const issue = ["## 受け入れ基準", "", "- [ ] a", FENCE + "bash", "# setup", FENCE, "- [ ] b", "", "## 次", "x"].join("\n");
  assert.equal(markdownSection(issue, "受け入れ基準"), ["- [ ] a", FENCE + "bash", "# setup", FENCE, "- [ ] b"].join("\n"));
  assert.equal(markdownSection(`${FENCE}\n## 受け入れ基準\n${FENCE}\n`, "受け入れ基準"), undefined);
});

// ---------------------------------------------------------------------------
// g8Brief

interface BuildFiles {
  stories?: string;
  issue?: string;
  testSpec?: string;
  plan?: string;
}

/** サイクルのディレクトリと build-03 を作る */
function buildDirectory(t: TestContext, files: BuildFiles): { cycle: string; build: string } {
  const cycle = temporaryDirectory(t);
  const build = join(cycle, "build-03");
  mkdirSync(join(cycle, "planning"), { recursive: true });
  mkdirSync(build, { recursive: true });
  if (files.stories !== undefined) writeFileSync(join(cycle, "planning", "user-stories.md"), files.stories);
  if (files.issue !== undefined) writeFileSync(join(build, "issue.md"), files.issue);
  if (files.testSpec !== undefined) writeFileSync(join(build, "test-spec.md"), files.testSpec);
  if (files.plan !== undefined) writeFileSync(join(build, "plan.md"), files.plan);
  return { cycle, build };
}

const STORIES = "# ストーリー\n\n- [ ] US-3.1: a\n- [ ] US-3.2: b\n- [ ] US-3.3: c\n";
const ISSUE = "# Build 03\n\n## 対応する受け入れ基準\n\n- US-3.1, US-3.2, US-3.3\n\n## 受け入れ基準\n\n- [ ] 基準の文\n";

test("g8Brief: 解釈の行・例外・備えない場面を返す", (t) => {
  const { cycle, build } = buildDirectory(t, {
    stories: STORIES,
    issue: ISSUE,
    testSpec: spec(
      ["US-3.1: 1", "US-3.2（解釈）: 空行を区切りとみなす"],
      ["US-3.3: 外部の画面なので手で確かめる"],
      ["`tests/a.test.ts`: 期待値を変える"],
    ),
    plan: `# plan\n\n## ${NOT_COVERED_HEADING}\n\n- 停電\n\n## 実装の単位\n`,
  });
  const brief = g8Brief(cycle, build);
  assert.equal(brief.testSpec, true);
  assert.deepEqual(brief.interpreted, ["US-3.2（解釈）: 空行を区切りとみなす"]);
  assert.deepEqual(brief.untested, ["US-3.3: 外部の画面なので手で確かめる"]);
  assert.deepEqual(brief.testChanges, ["`tests/a.test.ts`: 期待値を変える"]);
  assert.equal(brief.notCovered, "- 停電");
  assert.deepEqual(brief.uncovered, [], "確かめないと書いた基準は、書き漏れとは分ける");
});

test("g8Brief: どの行にも無い受け入れ基準を返す", (t) => {
  const { cycle, build } = buildDirectory(t, {
    stories: STORIES,
    issue: ISSUE,
    testSpec: spec(["US-3.1: 1", "US-3.3: 2"]),
  });
  const brief = g8Brief(cycle, build);
  assert.deepEqual(brief.uncovered, ["US-3.2"]);
  assert.equal(brief.criteriaSection, undefined);
  assert.deepEqual(brief.interpreted, []);
});

test("g8Brief: user-stories.md に番号付きの基準が無ければ、受け入れ基準の節をそのまま返す", (t) => {
  const { cycle, build } = buildDirectory(t, {
    stories: "# ストーリー\n\n- [ ] ログインできる\n",
    issue: "# Build 03\n\n## 受け入れ基準\n\n- [ ] ログインできる\n\n## 参照する設計ドキュメント\n\n- x\n",
    testSpec: spec(["—: 1"]),
  });
  const brief = g8Brief(cycle, build);
  assert.equal(brief.uncovered, undefined);
  assert.equal(brief.criteriaSection, "- [ ] ログインできる");
});

test("g8Brief: issue.md に「対応する受け入れ基準」の節が無ければ追跡できない扱いにする", (t) => {
  const { cycle, build } = buildDirectory(t, {
    stories: STORIES,
    issue: "# Build 03\n\n## 受け入れ基準\n\n- [ ] 基準の文\n",
    testSpec: spec(["US-3.1: 1"]),
  });
  const brief = g8Brief(cycle, build);
  assert.equal(brief.uncovered, undefined);
  assert.equal(brief.criteriaSection, "- [ ] 基準の文");
});

test("g8Brief: test-spec.md が無ければ未対応として並べず、受け入れ基準の節を残す", (t) => {
  const { cycle, build } = buildDirectory(t, { stories: STORIES, issue: ISSUE, plan: "# plan\n" });
  const brief = g8Brief(cycle, build);
  assert.equal(brief.testSpec, false);
  assert.deepEqual(brief.interpreted, []);
  assert.equal(brief.uncovered, undefined);
  assert.equal(brief.criteriaSection, "- [ ] 基準の文");
});

// ---------------------------------------------------------------------------
// 描画

const NO_BOUNDARIES = { declared: false, external: [], internal: [], unverified: false, documents: [], notices: [] };
const NO_TEXTS = { contracts: undefined, delta: undefined };

test("renderG4Brief: 要約は外と内の境界を分けて示し、全文を含めない", () => {
  const brief: G4Brief = {
    operations: [],
    boundaries: {
      ...NO_BOUNDARIES,
      declared: true,
      external: [{ boundary: "api/public/**", touched: ["api/public/users.ts"] }],
      internal: [{ boundary: "src/core/**", touched: ["src/core/queue.ts"] }],
    },
    undeclaredAreas: [],
    verified: true,
  };
  const text = renderG4Brief(brief, NO_TEXTS);
  const external = text.indexOf("外との境界の変更（同意が要る）");
  const internal = text.indexOf("内部の境界の変更（確かめる）");
  assert.ok(external !== -1 && internal > external);
  assert.ok(text.indexOf("api/public/users.ts") > external && text.indexOf("api/public/users.ts") < internal);
  assert.ok(text.indexOf("src/core/queue.ts") > internal);
  assert.doesNotMatch(text, /全文/);
});

test("renderG4Brief: 宣言が無ければ従来どおりの提示で、境界の節を出さない", () => {
  const text = renderG4Brief({ operations: [], boundaries: NO_BOUNDARIES, undeclaredAreas: [], verified: true }, NO_TEXTS);
  assert.doesNotMatch(text, /外との境界の変更/);
  assert.match(text, /従来どおり/);
});

test("renderG4Brief: 境界の変更と、重い領域の裏取りを並べて示す", () => {
  const text = renderG4Brief({
    operations: [],
    boundaries: { ...NO_BOUNDARIES, declared: true, external: [{ boundary: "api/public/**", touched: ["api/public/users.ts"] }] },
    undeclaredAreas: [{ name: "billing", touched: ["src/billing/invoice.ts"] }],
    verified: true,
  }, NO_TEXTS);
  assert.match(text, /外との境界の変更/);
  assert.match(text, /G3 の申告に無い重い領域/);
  assert.match(text, /billing: src\/billing\/invoice\.ts/);
});

test("renderG4Brief: 境界を照合できなかった・unverified・裏取りできない旨を出す", () => {
  const error = renderG4Brief({ operations: [], boundaries: { error: "document-guide.md を読めません" }, undeclaredAreas: [], verified: true }, NO_TEXTS);
  assert.match(error, /境界を照合できませんでした.*document-guide\.md を読めません/);
  const unverified = renderG4Brief({
    operations: [],
    boundaries: { ...NO_BOUNDARIES, declared: true, unverified: true, notices: ["基準のブランチの [boundaries] を1つも読めないので、G4 を同意にしています"] },
    undeclaredAreas: [],
    verified: true,
  }, NO_TEXTS);
  assert.match(unverified, /G4 を同意にしています/);
  const unverifiedAreas = renderG4Brief({ operations: [], boundaries: NO_BOUNDARIES, undeclaredAreas: [], verified: false }, NO_TEXTS);
  assert.match(unverifiedAreas, /裏取りできませんでした/);
});

test("renderG4Brief: --full では design-delta.md の全文を添える", () => {
  const body = "# 設計差分\n\n- `api/public/users.ts` を変える\n";
  const text = renderG4Brief({ operations: [], boundaries: NO_BOUNDARIES, undeclaredAreas: [], verified: true }, { contracts: undefined, delta: body });
  assert.ok(text.includes(body.trimEnd()));
});

test("renderG4Brief: contracts.md は --full が無くても全文を添え、design-delta.md より前に置く", () => {
  const contracts = "# 外との契約の変更\n\n## API\n\n- `GET /users` に `email` を足す\n";
  const brief: G4Brief = { operations: [], boundaries: NO_BOUNDARIES, undeclaredAreas: [], verified: true };
  const summary = renderG4Brief(brief, { contracts, delta: undefined });
  assert.ok(summary.includes(contracts.trimEnd()));
  assert.match(summary, /contracts\.md（外との契約の変更。全文）/);
  assert.doesNotMatch(summary, /design-delta\.md（全文）/);
  const full = renderG4Brief(brief, { contracts, delta: "# 設計差分\n" });
  assert.ok(full.indexOf("contracts.md（") < full.indexOf("design-delta.md（全文）"));
});

const G8_BASE: G8Brief = { testSpec: true, interpreted: [], untested: [], testChanges: [], notCovered: undefined, uncovered: [], criteriaSection: undefined };

test("renderG8Brief: 解釈の行と未対応の基準、例外と備えない場面の節を示す", () => {
  const text = renderG8Brief({
    ...G8_BASE,
    interpreted: ["US-3.1（解釈）: x"],
    uncovered: ["US-3.2"],
  }, undefined);
  assert.match(text, /- US-3\.1（解釈）: x/);
  assert.match(text, /- US-3\.2/);
  assert.match(text, /テストで確かめないこと\n\nなし/);
  assert.match(text, /plan\.md に節がありません/);
});

test("renderG8Brief: 追跡できないときは受け入れ基準の節を出す", () => {
  const text = renderG8Brief({ ...G8_BASE, uncovered: undefined, criteriaSection: "- [ ] ログインできる" }, undefined);
  assert.match(text, /番号で追跡できない/);
  assert.match(text, /- \[ \] ログインできる/);
});

test("renderG8Brief: test-spec が無ければ plan.md を提示する旨を出し、未対応の一覧は出さない", () => {
  const text = renderG8Brief({ ...G8_BASE, testSpec: false, uncovered: undefined, criteriaSection: "- [ ] a" }, undefined);
  assert.match(text, /plan\.md を提示してください/);
  assert.doesNotMatch(text, /どの行にも無い受け入れ基準/);
});

// ---------------------------------------------------------------------------
// CLI（G8 と引数の検査。G4 は step-risk-gates.test.mts）

const BUILD = "docs/hikyaku/cycles/001-test";

test("gate brief G8: 要約は解釈と未対応だけで、--full で plan.md と test-spec.md の全文が出る", (t) => {
  const directory = workspace(t, true);
  write(directory, `${BUILD}/planning/user-stories.md`, STORIES);
  write(directory, `${BUILD}/build-03/issue.md`, ISSUE);
  write(directory, `${BUILD}/build-03/plan.md`, "# plan 本文\n");
  write(directory, `${BUILD}/build-03/test-spec.md`, spec(["US-3.1, US-3.3: 印なし", "—（解釈）: 解釈した"]));
  const brief = succeeds(directory, "gate", "brief", "G8", "build-03", "001");
  assert.match(brief, /—（解釈）: 解釈した/);
  assert.match(brief, /- US-3\.2/);
  assert.doesNotMatch(brief, /印なし/);
  const full = succeeds(directory, "gate", "brief", "G8", "build-03", "001", "--full");
  assert.match(full, /# plan 本文/);
  assert.match(full, /印なし/);
  const json = JSON.parse(succeeds(directory, "gate", "brief", "G8", "build-03", "001", "--json")) as G8Brief;
  assert.deepEqual(json.uncovered, ["US-3.2"]);
});

test("gate brief G8: test-spec.md が未作成でも止めずに plan.md の提示に回す", (t) => {
  const directory = workspace(t, true);
  write(directory, `${BUILD}/build-05/issue.md`, ISSUE);
  write(directory, `${BUILD}/build-05/plan.md`, "# plan 本文\n");
  assert.match(succeeds(directory, "gate", "brief", "G8", "build-05", "001"), /test-spec\.md がありません/);
  const full = succeeds(directory, "gate", "brief", "G8", "build-05", "001", "--full");
  assert.match(full, /# plan 本文/);
  assert.match(full, /（test-spec\.md がありません）/);
});

test("gate brief: phase と G の組み合わせが違えばエラー", (t) => {
  const directory = workspace(t, true);
  const g4 = cli(directory, "gate", "brief", "G4", "build-03", "001");
  assert.notEqual(g4.status, 0);
  assert.match(g4.stderr, /G4 は architect/);
  const g8 = cli(directory, "gate", "brief", "G8", "architect", "001");
  assert.notEqual(g8.status, 0);
  assert.match(g8.stderr, /G8 はビルド/);
  const other = cli(directory, "gate", "brief", "G5", "architect", "001");
  assert.notEqual(other.status, 0);
});

test("gate brief G4: 宣言が無く design-delta.md が未作成でも止めずにその旨を出す", (t) => {
  const directory = workspace(t, true);
  const text = succeeds(directory, "gate", "brief", "G4", "architect", "001");
  assert.match(text, /従来どおり/);
  assert.match(text, /design-delta\.md がまだありません/);
});

// ---------------------------------------------------------------------------
// G1（AI が補った点）と、G4 の運用の変更

test("g1Brief: 補ったもの・出所の無いもの・回答の無い質問を指すものを抜き出し、確かめられたものは出さない", (t) => {
  const planning = temporaryDirectory(t);
  write(planning, "questions.md", "### Q1: 上限は？\n**回答**: 100 件\n\n### Q2: 通知は？\n**回答**: 未回答\n");
  write(planning, "user-stories.md", [
    "- 対象は管理画面（推測）",
    "- [ ] US-1.1: 一覧を出せる（出所: チケット）",
    "- [ ] US-1.2: 100 件まで（出所: Q1）",
    "- [ ] US-1.3: 空なら案内を出す",
    "      続きの行（出所: チケット, 補完）",
    "- [ ] US-1.4: 通知する（出所: Q2, Q9）",
    "- [ ] US-1.5: 出所を書き忘れた",
    "```", "- [ ] US-9.9: 例（出所: 補完）", "```",
  ].join("\n"));
  const brief = g1Brief(planning);
  assert.deepEqual(brief.supplemented.map((item) => [item.id, item.text]), [["US-1.3", "空なら案内を出す 続きの行"]]);
  assert.deepEqual(brief.unsourced.map((item) => [item.id, item.problem]), [["US-1.4", "Q2, Q9 の回答が questions.md に無い"], ["US-1.5", "出所が書かれていない"]]);
  assert.deepEqual(brief.marked, ["対象は管理画面（推測）"]);
  const text = renderG1Brief(brief, undefined);
  assert.match(text, /- US-1\.3: 空なら案内を出す/);
  assert.doesNotMatch(text, /US-1\.[12]/);
});

test("gate brief G1: plan でだけ動き、user-stories.md が無くても止めない", (t) => {
  const directory = workspace(t, true);
  assert.match(succeeds(directory, "gate", "brief", "G1", "plan", "001"), /まだありません/);
  assert.equal(cli(directory, "gate", "brief", "G1", "architect", "001").status, 1);
});

test("operationChanges: 節の項目を読み、「なし」とテンプレートの例の括弧は数えない", (t) => {
  const design = temporaryDirectory(t);
  assert.deepEqual(operationChanges(design), []);
  write(design, "design-delta.md", "## 運用する人の行動を変えること\n\n- なし\n");
  assert.deepEqual(operationChanges(design), []);
  write(design, "design-delta.md", "## 運用する人の行動を変えること\n\n- 証明書を年に1回、手で更新する\n\n## 既存構造への影響\n\n- x\n");
  assert.deepEqual(operationChanges(design), ["証明書を年に1回、手で更新する"]);
  const text = renderG4Brief({ operations: ["証明書を年に1回、手で更新する"], boundaries: NO_BOUNDARIES, undeclaredAreas: [], verified: true }, NO_TEXTS);
  assert.match(text, /運用する人の行動を変えること（同意が要る）\n\n- 証明書/);
});

test("g1Brief: 答えの一部を AI が補った基準を、申告と、問いにも答えにも無い数字から分ける", (t) => {
  const directory = temporaryDirectory(t);
  write(directory, "questions.md", [
    "### Q1: 刻みはいくつか", "**回答**: 1%刻みで足りる", "",
    "### Q2: 上限は", "案: 50 品目", "**回答**: それでよい", "",
    "### Q3: 補った US-1.4・US-1.5 はこのままでよいか", "**回答**: よい", "",
    "### Q4: 直すところ", "**回答**: US-1.6: 切り捨て", "",
  ].join("\n"));
  write(directory, "user-stories.md", [
    "- [ ] US-1.1: 率は 1〜100 の整数（出所: Q1）",
    "- [ ] US-1.2: 1つの注文は５０品目まで。`400 error` を返す（出所: Q2）",
    "- [ ] US-1.3: 名前は 1,000 字まで（出所: Q2、推測: 1,000 字の上限）",
    "- [ ] US-1.4: 30 日で消える（出所: Q3）",
    "- [ ] US-1.6: 10 円未満は切り捨て（出所: Q4）",
    "- [ ] US-1.7: 20 件まで（出所: チケット, Q1）",
    "- [ ] US-1.8: 3 秒以内（出所: 推測）",
  ].join("\n"));
  const brief = g1Brief(directory);
  assert.deepEqual(brief.partial.map((item) => [item.id, item.part]), [
    ["US-1.1", "100 が Q1 の問いにも答えにも無い"],
    ["US-1.3", "推測: 1,000 字の上限"],
    ["US-1.6", "10 が Q4 の問いにも答えにも無い"],
  ]);
  assert.deepEqual(brief.supplemented.map((item) => item.id), ["US-1.8"]);
  assert.match(renderG1Brief(brief, undefined), /その部分を確かめる）\n\n- US-1\.1: .*100 が Q1/);
});
