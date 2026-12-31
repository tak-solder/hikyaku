import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import "../scripts/lib/ledger.mts";
import { conditionTerms, docEntries, premiseHits, statementSentences } from "../scripts/lib/doc-review.mts";
import { cli, cliInput, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const adr = (title: string, decision: string, condition: string, paths: string, status = "implemented") =>
  `---\nstatus: ${status}\n---\n\n# ${title}\n\n## 決定\n\n${decision}\n\n## 外の前提\n\n履歴は 10 万件\n\n## 再評価条件\n\n${condition}\n\n## 影響範囲\n\n${paths}\n`;

function git(directory: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
}

/** 保存の仕組みを変えるサイクル。main に ADR と制約があり、through のブランチでコードと設計を変えた */
function changed(t: TestContext): string {
  const directory = workspace(t, true);
  writeFileSync(join(directory, ".hikyaku.config"), `base_branch = "main"\n${readFileSync(join(directory, ".hikyaku.config"), "utf8")}`);
  write(directory, "docs/hikyaku/document-guide.md", "# Document Guide\n\n| 論理名 | 管理 | パス | 概要 |\n|---|---|---|---|\n| decisions | hikyaku | docs/adr/ | 判断 |\n| constraints | hikyaku | docs/constraints.md | 制約 |\n");
  write(directory, "docs/adr/20260101-serialize.md", adr("更新は1件ずつ行う", "次の状態を別に作り、差し替える", "毎秒 10 件を超えたとき", "`src/store.ts`"));
  write(directory, "docs/adr/20260102-count.md", adr("数は保存しない", "毎回数える", "保存の仕組みを変えるとき（期日: 2027-01-01）", "`src/count.ts`"));
  write(directory, "docs/adr/20260103-tax.md", adr("税率は写しておく", "写す", "税率が変わるとき", "`src/tax.ts`"));
  write(directory, "docs/adr/20260104-old.md", adr("古い判断", "x", "保存の仕組みを変えるとき", "`src/store.ts`", "superseded"));
  write(directory, "docs/constraints.md", "# 制約\n\n## 保存\n- **制約**: 1つのファイル（`src/store.ts`）\n- **外の前提**:\n  - 10 万件\n- **再評価条件**: 件数が増えたとき\n\n## 接続\n- **制約**: 社内だけ\n- **再評価条件**: 公開するとき\n");
  for (const name of ["store", "count", "tax"]) write(directory, `src/${name}.ts`, "export const a = 1;\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "base");
  git(directory, "switch", "-qc", "hikyaku/001-test/through");
  write(directory, "src/store.ts", "export const a = 2;\n");
  write(directory, `${CYCLE}/design/design-delta.md`, "# 設計差分\n\n保存の仕組みを、書き足す形に変える\n");
  write(directory, "docs/adr/20260201-append.md", adr("書き足す", "書き足す", "遅くなったとき", "`src/store.ts`"));
  return directory;
}

test("conditionTerms: 語だけを取り出し、期日とありふれた語を除く", () => {
  assert.deepEqual(conditionTerms("保存の仕組みを変えるとき、または JSON ファイルの更新の時間が増えたとき（期日: 2027-01-01）"), ["保存", "仕組", "JSON", "ファイル"]);
});

test("docEntries: ADR は文書1つ、constraints は項目ごとに分ける", () => {
  assert.equal(docEntries("a.md", "# A\n\n## 決定\n\nx\n\n## 文脈\n\ny\n", "decisions").length, 1);
  assert.deepEqual(docEntries("c.md", "# 制約\n\n## 保存\nx\n\n## 接続\ny\n", "constraints").map((entry) => entry.heading), ["保存", "接続"]);
});

test("docEntries: コードブロックの中の ## は項目にせず、同じ見出しの項目はそれぞれの本文を読む", () => {
  const source = "# 制約\n\n## 保存\n1つ目\n\n```markdown\n## 例\n- 書き方\n```\n続き\n\n## 接続\ny\n\n## 保存\n2つ目\n";
  assert.deepEqual(docEntries("c.md", source, "constraints").map((entry) => [entry.heading, entry.occurrence, entry.text]), [
    ["保存", undefined, "1つ目\n\n```markdown\n## 例\n- 書き方\n```\n続き"], ["接続", undefined, "y"], ["保存", 1, "2つ目"],
  ]);
  assert.equal(docEntries("c.md", "~~~\n# 例\n## 例\n~~~\n本文だけ\n", "constraints").length, 1);
});

test("docs review: 変えたファイルを指すものと、再評価条件に当たりうるものだけを並べる", (t) => {
  const directory = changed(t);
  const review = JSON.parse(succeeds(directory, "docs", "review", "through", "001", "--json")) as { candidates: { key: string; hits: string[]; conditionHit: boolean }[] };
  assert.deepEqual(review.candidates.map((candidate) => [candidate.key, candidate.conditionHit]), [
    ["docs/constraints.md#保存", false],
    ["docs/adr/20260101-serialize.md", false],
    ["docs/adr/20260102-count.md", true],
  ], "無関係なもの・前から superseded のもの・今回足したものは並べない");
  assert.match(review.candidates[2]?.hits.join() ?? "", /再評価条件の語.*保存、仕組/);
  const text = succeeds(directory, "docs", "review", "through", "001");
  assert.match(text, /2\. 更新は1件ずつ行う[\s\S]*文1: 次の状態を別に作り[\s\S]*外の前提: 履歴は 10 万件[\s\S]*再評価条件: 毎秒/);
});

test("docs review: 全件を決め、直すと決めた文書が変わるまで、通し実行の pr を完了にしない。決めたことは PR に並ぶ", (t) => {
  const directory = changed(t);
  write(directory, `${CYCLE}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n");
  const event = (step: string, result = "done") => JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "through", step, result, ...(result === "skipped" ? { reason: "x" } : {}) });
  write(directory, `${CYCLE}/progress.jsonl`, `${[event("stories"), event("G1", "approved"), event("design"), event("build"), event("candidates"), event("G10", "approved")].join("\n")}\n`);
  succeeds(directory, "cycle", "close", "001");
  write(directory, ".tmp/hikyaku-pr-through.md", "| 基準 | 確認 |\n|---|---|\n| US-1.1 | t |\n\nビルドの実行: Workflow（エージェント 3 体）\n");
  const report = () => cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr;
  const record = (text: string) => cliInput(directory, text, {}, "docs", "review", "through", "001", "--record");
  assert.match(report(), /見直していません.*docs review through 001-test/);
  assert.match(record("1: そのまま — x").stderr, /先に --record を付けずに/);
  const listed = succeeds(directory, "docs", "review", "through", "001");
  // 文ごとの照合を求めるのは、名指ししているファイルが今回変わった文書だけ（ほかは理由だけで残せる。決まりが多いと、毎回ほぼ全件の照合になる）
  assert.match(listed, /2\. 更新は1件ずつ行う[\s\S]*「そのまま」にするなら、照合の場所が 1 か所要る[\s\S]*3\. 数は保存しない/);
  assert.doesNotMatch(listed.slice(listed.indexOf("3. 数は保存しない")), /照合の場所が \d+ か所要る|文1:/);
  assert.match(record("2: そのまま — 変えていない").stderr, /1 件のうち、いまのコードと照らした場所が 0 件[\s\S]*文1: 次の状態を別に作り/, "読まずに残させない");
  assert.match(record("2: そのまま — 変えていない。照合: src/store.ts:99").stderr, /無い場所です: src\/store\.ts:99/);
  assert.match(record("2: そのまま — 変えていない。照合: ../x.ts:1").stderr, /無い場所です/);
  assert.match(record("3: そのまま — 数えるだけなので影響しない").stderr, /再評価条件か外の前提に/);
  assert.match(record("9: そのまま — x").stderr, /一覧に無い番号/);
  assert.match(record("1: そのまま").stderr, /行を読めません/);
  assert.match(record("1: 直す — 前提の件数が増えた\n2: 置き換える — 差し替えではなく書き足す").stdout, /残り 1 件/);
  assert.match(report(), /決めていない.*20260102-count/);
  assert.equal(record("3: そのまま — 再評価条件: 当たった。書き足す形でも、数える手間は変わらない。照合: `src/count.ts:1`").status, 0);
  assert.match(report(), /変わっていません: docs\/constraints\.md#保存（直す）, docs\/adr\/20260101-serialize\.md（置き換える）/);

  const edit = (path: string, from: string, to: string) => writeFileSync(join(directory, path), readFileSync(join(directory, path), "utf8").replace(from, to));
  edit("docs/constraints.md", "社内だけ", "社内と拠点だけ");
  edit("docs/adr/20260101-serialize.md", "10 万件", "100 万件");
  assert.match(report(), /#保存（直す）, .*serialize\.md（置き換える）/, "別の項目の変更や、数字だけの直しでは済まない");
  edit("docs/constraints.md", "  - 10 万件", "  - 100 万件");
  edit("docs/adr/20260101-serialize.md", "status: implemented", "status: superseded");
  assert.equal(report(), "");
  assert.match(succeeds(directory, "docs", "review", "through", "001"), /3\. 数は保存しない.*→ そのまま/, "並べ直しても、決めたことは残る");
  const body = succeeds(directory, "pr", "body", "through", "001");
  assert.match(body, /## 見直した既存の決まり[\s\S]*3 件（直す 1 件、置き換える 1 件、そのまま 1 件）[\s\S]*\*\*置き換える\*\* 更新は1件ずつ行う/);
  // 「そのまま」は折りたたみ、照合の場所は写さない（既存の決まりが多いと、この節だけで本文の上限に迫る）
  assert.match(body, /<details>\n<summary>そのままにしたもの（1 件）<\/summary>\n\n- `[^`\n]+`\n  - 数は保存しない: 再評価条件: 当たった。書き足す形でも、数える手間は変わらない。\n\n<\/details>/);
  assert.doesNotMatch(body, /照合|src\/count\.ts:1|\*\*そのまま\*\*/);
});

test("docs review: 今回の答えで前提の種類が変わったものは、語が違い、ファイルが変わっていなくても並べる", (t) => {
  const directory = changed(t);
  const keys = () => (JSON.parse(succeeds(directory, "docs", "review", "through", "001", "--json")) as { candidates: { key: string; hits: string[] }[] }).candidates;
  const found = () => keys().find((candidate) => candidate.key === "docs/constraints.md#接続");
  write(directory, `${CYCLE}/planning/questions.md`, "### Q2: 別の拠点からどう使うか\n示した案: a 端末を VPN で入れる\n**回答**:\n");
  assert.equal(found(), undefined, "まだ答えの無い問いは数えない");
  write(directory, `${CYCLE}/planning/questions.md`, "### Q2: 別の拠点からどう使うか\n**回答**: a。端末を VPN で入れる\n");
  assert.match(found()?.hits.join() ?? "", /使う場所と経路.*公開.*Q2/);
  assert.equal(keys().some((candidate) => candidate.key.endsWith("tax.md")), false, "量の前提は、量に触れた答えが無ければ並べない");
});

test("premiseHits・statementSentences: 答えの書き添えは前提に数えず、文は1つずつに分ける", () => {
  const answers = [{ id: "Q1", text: "使う人は 9 人になる" }];
  assert.deepEqual(premiseHits("税率は 10%（事実。ユーザーの回答、2026-01-01 確認）", answers), []);
  assert.match(premiseHits("使うのは3人", answers).join(), /使う人.*3人.*Q1/);
  assert.deepEqual(statementSentences("列で処理する。別の状態を作り、差し替える（失敗したら捨てる。）。\n- 数は残さない"), ["列で処理する。", "別の状態を作り、差し替える（失敗したら捨てる。）。", "数は残さない"]);
});
