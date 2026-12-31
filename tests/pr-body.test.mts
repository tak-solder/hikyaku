import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { OpenRecord } from "../scripts/lib/ledger.mts";
import { FACTS_BEGIN, FACTS_END, FEEDBACK_BEGIN, FEEDBACK_END, frameFeedback, replaceFacts } from "../scripts/commands/pr-body.mts";
import { cli, succeeds, workspace, write } from "./helpers.mts";

// pr body: PR 本文に貼る事実の節をまとめて出す

const LEDGER = "docs/hikyaku/cycles/001-test/decisions.jsonl";

function openItem(directory: string, summary: string, when = "merge"): string {
  const output = succeeds(directory, "ledger", "open", "through", "001", "--when", when, "--summary", summary, "--json");
  return (JSON.parse(output) as { record: OpenRecord }).record.id;
}

const decide = (directory: string, id: string, decision: string) =>
  succeeds(directory, "ledger", "decide", "through", id, "001", "--decision", decision, "--input", "決めた");

/** 本文の、見出しから次の見出しまで */
function sectionOf(body: string, heading: string): string {
  const start = body.indexOf(heading);
  if (start === -1) return "";
  const end = body.indexOf("\n## ", start + heading.length);
  return body.slice(start, end === -1 ? undefined : end);
}

test("pr body: 記録が無くても、差分の事実の節を目印で囲んで返す", (t) => {
  const directory = workspace(t, true);
  const result = cli(directory, "pr", "body", "through", "001", "--json");
  assert.equal(result.status, 0, result.stderr);
  const { body, sections } = JSON.parse(result.stdout) as { body: string; sections: { name: string }[] };
  assert.ok(body.startsWith(`${FACTS_BEGIN}\n`) && body.endsWith(`\n${FACTS_END}`));
  assert.deepEqual(sections.map((section) => section.name), ["facts"]);
});

test("pr body: 本文の下書き（.tmp/hikyaku-pr-*.md）を git の除外に足し、下書きが未追跡に現れない", (t) => {
  const directory = workspace(t, true);
  write(directory, ".tmp/hikyaku-pr-plan.md", "下書き\n");
  write(directory, ".tmp/other.md", "ほかのファイルは除外しない\n");
  succeeds(directory, "pr", "body", "through", "001");
  succeeds(directory, "pr", "body", "through", "001");
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: directory, encoding: "utf8" }).stdout;
  assert.doesNotMatch(status, /hikyaku-pr-plan\.md/);
  assert.match(status, /\.tmp\/other\.md/);
  const exclude = spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: directory, encoding: "utf8" }).stdout.trim();
  const lines = spawnSync("cat", [exclude], { cwd: directory, encoding: "utf8" }).stdout.split("\n").filter((line) => line === "/.tmp/hikyaku-pr-*.md");
  assert.equal(lines.length, 1, "二重に足さない");
});

test("replaceFacts: 目印の間だけを差し替え、目印が無ければ末尾に足す", () => {
  const facts = `${FACTS_BEGIN}\n新しい事実\n${FACTS_END}`;
  assert.equal(replaceFacts(`人の文\n\n${FACTS_BEGIN}\n古い事実\n${FACTS_END}\n\n末尾`, facts), `人の文\n\n${facts}\n\n末尾`);
  assert.equal(replaceFacts("人の文\n", facts), `人の文\n\n${facts}\n`);
  assert.equal(replaceFacts("", facts), `${facts}\n`);
});

test("pr body: 未決事項の節は、未解決の退け・マージの前に決める事項・期限を過ぎた事項のうち、中身のあるものだけを出す", (t) => {
  const directory = workspace(t, true);
  const sections = () => (JSON.parse(succeeds(directory, "pr", "body", "through", "001", "--json")) as { sections: { name: string }[] }).sections.map((section) => section.name);
  assert.deepEqual(sections(), ["facts"], "記録が無ければ節を出さない");
  const question = openItem(directory, "表示の文言");
  const decided = openItem(directory, "決まった事項");
  decide(directory, decided, "decided");
  const rejected = openItem(directory, "退けた案", "now");
  decide(directory, rejected, "rejected");
  const resolved = openItem(directory, "作り直した案", "now");
  decide(directory, resolved, "rejected");
  decide(directory, resolved, "resolved");
  // サイクルを締めるときに決める事項（記録の時刻を過去にして置く）
  const overdue = "through.9-aaaa";
  const record = { record: "open", at: "2026-01-01T00:00:00.000Z", id: overdue, unit: "through", type: "question", summary: "過ぎた問い", when: "close", who: "user" };
  writeFileSync(join(directory, LEDGER), `${JSON.stringify(record)}\n`, { flag: "a" });

  let body = succeeds(directory, "pr", "body", "through", "001");
  assert.deepEqual(sections(), ["facts", "ledger"]);
  assert.match(sectionOf(body, "## 未解決の退け"), new RegExp(`- ${rejected.replace(".", "\\.")}: 退けた案`));
  assert.doesNotMatch(sectionOf(body, "## 未解決の退け"), /作り直した案/);
  const before = sectionOf(body, "## マージの前に決める事項");
  assert.match(before, new RegExp(`- ${question.replace(".", "\\.")}: 表示の文言（決める人: ユーザー）`));
  assert.doesNotMatch(before, /決まった事項|過ぎた問い/);
  assert.doesNotMatch(body, /## 期限を過ぎた事項/, "締める前の close の事項は、まだ過ぎていない");
  assert.ok(body.indexOf("## 未解決の退け") < body.indexOf("## マージの前に決める事項"));

  // サイクルを閉じると、close の事項は期限を過ぎる
  const cycles = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(cycles, readFileSync(cycles, "utf8").replace("| test | active", "| test | closed"));
  body = succeeds(directory, "pr", "body", "through", "001");
  assert.match(sectionOf(body, "## 期限を過ぎた事項"), /- through\.9-aaaa: 過ぎた問い（いつ: close・決める人: ユーザー）/);
});

test("pr body: 以前の版の、マージの前の同意を待つ記録（merge@ の risk・異議）は、本文を止めず、節にも出さない", (t) => {
  const directory = workspace(t, true);
  const at = "2026-01-01T00:00:00.000Z";
  const legacy = [
    { record: "open", at, id: "through.1-aaaa", unit: "through", type: "risk", summary: "キャッシュの無効化を遅らせる", when: "merge@through", who: "user", premises: ["app.data"], loses: "古いデータを返さない" },
    { record: "open", at, id: "through.2-bbbb", unit: "through", type: "objection", summary: "個人データをログに残す", when: "merge@through", who: "user", harm: "高", exceedsCeiling: true },
    { record: "decide", at, id: "through.2-bbbb", unit: "through", decision: "consented", by: "user", input: "進める" },
  ];
  writeFileSync(join(directory, LEDGER), legacy.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const result = cli(directory, "pr", "body", "through", "001");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /受け入れたリスク|マージの前に決める事項|キャッシュの無効化|個人データ/);
  // 決定の無いユーザーの事項としては、一覧に残る（G10 が尋ね、cycle close が止める）
  const list = JSON.parse(succeeds(directory, "ledger", "list", "001", "--json")) as { open: { id: string }[] };
  assert.deepEqual(list.open.map((item) => item.id), ["through.1-aaaa"]);
});

test("pr body: issue への参照を本文の末尾に置く", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n\n[external]\ntarget = "github"\n');
  succeeds(directory, "cycle", "link", "001", "--external", "https://github.com/o/r/issues/12");
  openItem(directory, "表示の文言");
  // サイクルの PR は1本で、マージするとサイクルが閉じるので、issue も閉じる
  assert.match(succeeds(directory, "pr", "body", "through", "001").trim(), /表示の文言[^]*\n\nCloses #12\n<!-- \/hikyaku:facts -->$/);
});

test("replaceFacts: 目印の片方だけが残っていれば、差し替えずに止める（間の人の文章を消さない）", () => {
  const facts = `${FACTS_BEGIN}\n新しい事実\n${FACTS_END}`;
  // 始まりだけ残った本文の末尾に足すと、次の差し替えが、残った始まりから新しい終わりまで（人の文を含む）を消す
  assert.throws(() => replaceFacts(`${FACTS_BEGIN}\n古い事実\n\n人が足した文\n`, facts), /片方/);
  assert.throws(() => replaceFacts(`古い事実\n${FACTS_END}\n\n人が足した文\n`, facts), /片方/);
  assert.throws(() => replaceFacts(`${FACTS_END}\n人が足した文\n${FACTS_BEGIN}\n`, facts), /片方/, "終わりが始まりより前にしか無い");
});

test("pr body: --dry-run では git の除外に足さない", (t) => {
  const directory = workspace(t, true);
  const exclude = spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: directory, encoding: "utf8" }).stdout.trim();
  const lines = () => spawnSync("cat", [exclude], { cwd: directory, encoding: "utf8" }).stdout.split("\n").filter((line) => line === "/.tmp/hikyaku-pr-*.md");
  succeeds(directory, "pr", "body", "through", "001", "--dry-run");
  assert.equal(lines().length, 0);
  succeeds(directory, "pr", "body", "through", "001");
  assert.equal(lines().length, 1);
});

test("frameFeedback: 報告の行を、issue にそのまま貼れるコードブロックにまとめ、起票のリンクと注意を添える", () => {
  const draft = [
    "## 何が変わるか", "", "- [ ] [高] これは報告ではない（別の節）", "",
    "## Hikyaku への報告 （あるときだけ）", "",
    "- [ ] [中] 既存の決まりの見直しが、照合の場所を求めることを示さない（発生した版: 4.0.0）",
    "- [ ] [低] 案内の語が揃っていない（発生した版: 4.0.0）",
    "- [ ] [高] 本文に入る節だけで本文の上限を超える（発生した版: 4.0.0）", "",
    "ビルドの実行: Workflow（エージェント 80 体）", "",
    "<!-- hikyaku:criteria -->", "## 受け入れ基準ごとの確認", "", "| 基準 | 何で確かめたか |", "|---|---|", "| US-1.1 | t |", "<!-- /hikyaku:criteria -->", "",
  ].join("\n");
  const framed = frameFeedback(draft);
  const block = framed.slice(framed.indexOf(FEEDBACK_BEGIN), framed.indexOf(FEEDBACK_END) + FEEDBACK_END.length);
  assert.equal(block, [
    FEEDBACK_BEGIN,
    "[Hikyaku に起票する（簡易フィードバック）](https://github.com/tak-solder/hikyaku/issues/new?template=feedback-quick.md)。開いた issue の本文を、下のコードブロックの中身で置き換えてください。",
    "",
    "Hikyaku のリポジトリは公開されています。起票する前に全文を読み、プロジェクトの固有名が残っていないか確かめてください。詳しく伝えたい項目は、[詳しいフィードバック](https://github.com/tak-solder/hikyaku/issues/new?template=feedback-detail.yml)の issue を別に立ててください。",
    "",
    "```markdown",
    "## 報告",
    "",
    "- [ ] [高] 本文に入る節だけで本文の上限を超える（発生した版: 4.0.0）",
    "- [ ] [中] 既存の決まりの見直しが、照合の場所を求めることを示さない（発生した版: 4.0.0）",
    "- [ ] [低] 案内の語が揃っていない（発生した版: 4.0.0）",
    "```",
    FEEDBACK_END,
  ].join("\n"), "影響度の高い順に並べる");
  assert.match(framed, /## Hikyaku への報告 （あるときだけ）\n\n<!-- hikyaku:feedback -->/);
  assert.match(framed, /<!-- \/hikyaku:feedback -->\n\nビルドの実行: Workflow（エージェント 80 体）\n\n<!-- hikyaku:criteria -->\n## 受け入れ基準ごとの確認/, "報告の行のほかは、そのまま残す");
  assert.match(framed, /## 何が変わるか\n\n- \[ \] \[高\] これは報告ではない（別の節）/, "ほかの節の行は動かさない");
  assert.equal(frameFeedback(framed), framed, "何度実行しても同じ");

  // あとから足した行は、枠の中の行とまとめ直す（同じ行は増やさない）
  const added = frameFeedback(framed.replace("ビルドの実行:", "- [ ] [高] あとから足した報告（発生した版: 4.0.0）\n- [ ] [低] 案内の語が揃っていない（発生した版: 4.0.0）\n\nビルドの実行:"));
  assert.match(added, /## 報告\n\n- \[ \] \[高\] 本文に入る[^\n]*\n- \[ \] \[高\] あとから足した報告[^\n]*\n- \[ \] \[中\] [^\n]*\n- \[ \] \[低\] 案内の語が揃っていない[^\n]*\n```/);
  assert.equal(added.match(/あとから足した報告/g)?.length, 1);

  // 節が無い・報告の行が無い下書きは変えない。目印の片方だけなら止まる
  for (const plain of ["## 何が変わるか\n\n文\n", "## Hikyaku への報告\n\nなし\n\nビルドの実行: Workflow（エージェント 3 体）\n"]) assert.equal(frameFeedback(plain), plain);
  assert.throws(() => frameFeedback(`## Hikyaku への報告\n\n${FEEDBACK_BEGIN}\n- [ ] [高] x（発生した版: 4.0.0）\n`), /目印の片方（<!-- hikyaku:feedback -->）だけが残っている/);
});

test("pr body --draft: 下書きの「Hikyaku への報告」を、issue に貼れる形にまとめる", (t) => {
  const directory = workspace(t, true);
  write(directory, "docs/hikyaku/cycles/001-test/planning/user-stories.md", "- [ ] US-1.1: a（出所: チケット）\n");
  write(directory, ".tmp/hikyaku-pr-through.md", "## 何が変わるか\n\n文\n\n## Hikyaku への報告\n\n- [ ] [中] 手順の穴（発生した版: 4.0.0）\n\nビルドの実行: Workflow（エージェント 3 体）\n");
  const draft = () => readFileSync(join(directory, ".tmp/hikyaku-pr-through.md"), "utf8");
  succeeds(directory, "pr", "body", "through", "001", "--draft", "--dry-run");
  assert.doesNotMatch(draft(), /hikyaku:feedback/, "--dry-run は書かない");
  succeeds(directory, "pr", "body", "through", "001", "--draft");
  const once = draft();
  assert.match(once, /<!-- hikyaku:feedback -->\n\[Hikyaku に起票する（簡易フィードバック）\][\s\S]*```markdown\n## 報告\n\n- \[ \] \[中\] 手順の穴（発生した版: 4\.0\.0）\n```\n<!-- \/hikyaku:feedback -->\n\nビルドの実行: Workflow（エージェント 3 体）\n\n<!-- hikyaku:facts -->/);
  succeeds(directory, "pr", "body", "through", "001", "--draft");
  assert.equal(draft(), once, "やり直しても増えない");
});
