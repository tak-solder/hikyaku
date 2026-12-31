/**
 * G1・G4 の提示（gate brief。US-12）— 提示の描画、AI が補った受け入れ基準の読み取り、CLI。
 * G4 の境界の照合と同意は step-risk-gates.test.mts（基準のブランチを用意するため）
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { g1Brief, operationChanges, renderG1Brief, renderG4Brief, unaskedDecisions, unaskedRisks, type G4Brief } from "../scripts/lib/gate-brief.mts";
import { markdownSection } from "../scripts/lib/traceability.mts";
import { cli, succeeds, temporaryDirectory, workspace, write } from "./helpers.mts";

const FENCE = "```";

test("markdownSection: コードブロックの中の # の行で節を切らない", () => {
  const issue = ["## 受け入れ基準", "", "- [ ] a", FENCE + "bash", "# setup", FENCE, "- [ ] b", "", "## 次", "x"].join("\n");
  assert.equal(markdownSection(issue, "受け入れ基準"), ["- [ ] a", FENCE + "bash", "# setup", FENCE, "- [ ] b"].join("\n"));
  assert.equal(markdownSection(`${FENCE}\n## 受け入れ基準\n${FENCE}\n`, "受け入れ基準"), undefined);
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

test("renderG4Brief: 宣言が無ければ照合していない旨を出し、境界の節を出さない", () => {
  const text = renderG4Brief({ operations: [], boundaries: NO_BOUNDARIES, undeclaredAreas: [], verified: true }, NO_TEXTS);
  assert.doesNotMatch(text, /外との境界の変更/);
  assert.match(text, /境界は照合していません/);
});

test("renderG4Brief: 境界の変更と、重い領域の裏取りを並べて示す", () => {
  const text = renderG4Brief({
    operations: [],
    boundaries: { ...NO_BOUNDARIES, declared: true, external: [{ boundary: "api/public/**", touched: ["api/public/users.ts"] }] },
    undeclaredAreas: [{ name: "billing", touched: ["src/billing/invoice.ts"] }],
    verified: true,
  }, NO_TEXTS);
  assert.match(text, /外との境界の変更/);
  assert.match(text, /設計の申告（--paths）に無い重い領域/);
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

// ---------------------------------------------------------------------------
// CLI（引数の検査。G4 は step-risk-gates.test.mts）

test("gate brief: phase と G の組み合わせが違えばエラー", (t) => {
  const directory = workspace(t, true);
  const g1 = cli(directory, "gate", "brief", "G1", "init");
  assert.notEqual(g1.status, 0);
  assert.match(g1.stderr, /G1 はサイクル（through）でだけ/);
  const g4 = cli(directory, "gate", "brief", "G4", "init");
  assert.notEqual(g4.status, 0);
  assert.match(g4.stderr, /G4 はサイクル（through）でだけ/);
  // G8 は v3 までのビルドごとのゲートで、いまは無い
  const g8 = cli(directory, "gate", "brief", "G8", "through", "001");
  assert.notEqual(g8.status, 0);
  assert.match(g8.stderr, /ゲートの値が不正です/);
  const other = cli(directory, "gate", "brief", "G5", "through", "001");
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /ゲートの値が不正です/);
  const missing = cli(directory, "gate", "brief", "G1");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /フェーズを指定してください/);
});

test("gate brief G4: 宣言が無く design-delta.md が未作成でも止めずにその旨を出す", (t) => {
  const directory = workspace(t, true);
  const text = succeeds(directory, "gate", "brief", "G4", "through", "001");
  assert.match(text, /境界は照合していません/);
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

test("gate brief G1: through では planning/ の user-stories.md を読み、無くても止めない", (t) => {
  const directory = workspace(t, true);
  assert.match(succeeds(directory, "gate", "brief", "G1", "through", "001"), /まだありません/);
  write(directory, "docs/hikyaku/cycles/001-test/planning/user-stories.md", "# 企画の全文\n\n- [ ] US-1.1: 一覧を出せる（出所: チケット）\n- [ ] US-1.2: 空なら案内を出す（出所: 補完）\n");
  const brief = succeeds(directory, "gate", "brief", "G1", "through", "001");
  assert.match(brief, /- US-1\.2: 空なら案内を出す/);
  assert.doesNotMatch(brief, /US-1\.1|# 企画の全文/);
  assert.match(succeeds(directory, "gate", "brief", "G1", "through", "001", "--full"), /# 企画の全文/);
  const json = JSON.parse(succeeds(directory, "gate", "brief", "G1", "through", "001", "--json")) as { supplemented: { id: string }[] };
  assert.deepEqual(json.supplemented.map((item) => item.id), ["US-1.2"]);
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

test("operationChanges: 箇条書きの書き方が違っても項目を落とさず、「なし」だけの節は数えない", (t) => {
  const design = temporaryDirectory(t);
  const changes = (body: string, heading = "## 運用する人の行動を変えること") => {
    write(design, "design-delta.md", `# 設計差分\n\n${heading}\n\n${body}\n\n## ビルド\n\n- B1: x\n`);
    return operationChanges(design);
  };
  for (const body of ["  - 月に1回、再起動する", "+ 月に1回、再起動する", "* 月に1回、再起動する", "1. 月に1回、再起動する", "月に1回、再起動する", "### 定期\n\n- 月に1回、再起動する"]) {
    assert.deepEqual(changes(body), ["月に1回、再起動する"], body);
  }
  assert.deepEqual(changes("- 月に1回、再起動する", "## 運用する人の行動を変えること ##"), ["月に1回、再起動する"]);
  for (const body of ["なし", "なし。", "- 無し", "  - 該当なし", "（いつ・誰が・何を・しないと何が起きるか）\n\nなし", "1. なし"]) assert.deepEqual(changes(body), [], body);
  assert.deepEqual(changes("なし（ただし初回だけ手で移行する）"), ["なし（ただし初回だけ手で移行する）"], "理由を添えた「なし」は項目として示す");
});

test("unaskedRisks・unaskedDecisions: 問いの番号は、前後が英数字でなく、questions.md に答えのあるものだけを数える", (t) => {
  const cycle = temporaryDirectory(t);
  const design = `${cycle}/design`;
  const risks = (body: string) => {
    write(cycle, "design/design-delta.md", `# 設計差分\n\n## 受け入れる危険\n\n${body}\n\n## 運用する人の行動を変えること\n\nなし\n`);
    return unaskedRisks(design);
  };
  write(cycle, "planning/questions.md", "### Q4: 失われてよいか\n**回答**:\n受け入れる\n\n### Q6: 未回答の問い\n**回答**: （未回答）\n");
  assert.deepEqual(risks("- 同時に登録すると片方が失われる（Q4）"), [], "答えを次の行から書いた問いも、答えのある問い");
  assert.deepEqual(risks("- 2026Q4 までは片方が失われる"), ["2026Q4 までは片方が失われる"]);
  assert.deepEqual(risks("- FAQ3 に書いたとおり失われる"), ["FAQ3 に書いたとおり失われる"]);
  assert.deepEqual(risks("- 片方が失われる（Q6）"), ["片方が失われる（Q6）（Q6 の回答が questions.md に無い）"]);
  assert.deepEqual(risks("- 片方が失われる（Q4、Q9）"), ["片方が失われる（Q4、Q9）（Q9 の回答が questions.md に無い）"]);
  // 書き方の違いで落とさない
  for (const body of ["  - 片方が失われる", "1. 片方が失われる", "片方が失われる", "### 登録\n\n+ 片方が失われる"]) assert.deepEqual(risks(body), ["片方が失われる"], body);
  // 入れ子: 親か、すべての子が答えを指していれば尋ねた扱い。答えを指さない子が1つでもあれば示す
  assert.deepEqual(risks("- 片方が失われる\n  - 受け入れる（Q4）"), []);
  assert.deepEqual(risks("- 登録の危険（Q4）\n  - 片方が失われる"), []);
  assert.deepEqual(risks("- 登録の危険:\n  - 片方が失われる（Q4）\n  - 順序が入れ替わる"), ["登録の危険: 片方が失われる（Q4） 順序が入れ替わる"]);
  assert.deepEqual(risks("なし"), []);

  write(cycle, "design/design-delta.md", "# 設計差分\n\n## 決めたこと （判断 / 理由）\n\n1. ADR: 夜間に集計する（Q4）\n2. ADR: 既存の表に保存する（2026Q4 に見直す）\n+ ADR: 既定は名前順（Q6）\n");
  assert.deepEqual(unaskedDecisions(design), ["ADR: 既存の表に保存する（2026Q4 に見直す）", "ADR: 既定は名前順（Q6）（Q6 の回答が questions.md に無い）"]);
});

test("g1Brief: 答えを **回答**: の次の行から書いた問いも、答えのある問いとして読む", (t) => {
  const directory = temporaryDirectory(t);
  write(directory, "questions.md", "### Q1: 上限は\n案: 50 品目\n\n**回答**:\nそれでよい\n\n### Q2: 期限は\n**回答**:\n\n### Q3: 単位は\n**回答**: （未回答）\n");
  write(directory, "user-stories.md", "- [ ] US-1.1: 50 品目まで（出所: Q1）\n- [ ] US-1.2: 30 日まで（出所: Q2）\n- [ ] US-1.3: 円で示す（出所: Q3）\n");
  const brief = g1Brief(directory);
  assert.deepEqual(brief.unsourced.map((item) => [item.id, item.problem]), [["US-1.2", "Q2 の回答が questions.md に無い"], ["US-1.3", "Q3 の回答が questions.md に無い"]]);
  assert.deepEqual(brief.partial, [], "問いの本文にある値（50）は、補ったものにしない");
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
