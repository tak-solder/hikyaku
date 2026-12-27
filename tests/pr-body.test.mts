import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import type { OpenRecord } from "../scripts/lib/ledger.mts";
import { FACTS_BEGIN, FACTS_END, replaceFacts } from "../scripts/commands/pr-body.mts";
import { cli, succeeds, workspace, write } from "./helpers.mts";

// pr body: PR 本文に貼る事実の節をまとめて出し、同意の決定が足りなければ止める

function openItem(directory: string, type: string, summary: string): string {
  const output = succeeds(
    directory, "ledger", "open", "through", "001", "--type", type, "--when", "merge", "--who", "user",
    "--summary", summary, ...(type === "risk" ? ["--premises", "app.data", "--loses", "古いデータを返さない"] : []), "--json",
  );
  return (JSON.parse(output) as { record: OpenRecord }).record.id;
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

test("pr body: 同意の決定が足りなければ本文を出さずに止め、決定のあとは未決事項の節を出す", (t) => {
  const directory = workspace(t, true);
  const risk = openItem(directory, "risk", "キャッシュの無効化を遅らせる");
  openItem(directory, "question", "表示の文言");

  const refused = cli(directory, "pr", "body", "through", "001");
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, new RegExp(`ユーザーの決定がありません（${risk.replace(".", "\\.")}）`));
  assert.doesNotMatch(refused.stdout, /## 受け入れたリスク/);

  succeeds(directory, "ledger", "decide", "through", risk, "001", "--decision", "consented", "--by", "user", "--input", "同意する");
  const body = succeeds(directory, "pr", "body", "through", "001");
  assert.match(body, /## 受け入れたリスク（マージの前の同意）/);
  assert.match(body, /## マージの前に決める事項\n\n- .*表示の文言/);
  // ledger pr-section と同じ中身
  assert.ok(body.includes(succeeds(directory, "ledger", "pr-section", "through", "001").trim()));
});

test("pr body: issue への参照を本文の末尾に置く", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n\n[external]\ntarget = "github"\n');
  succeeds(directory, "cycle", "link", "001", "--external", "https://github.com/o/r/issues/12");
  openItem(directory, "question", "表示の文言");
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
