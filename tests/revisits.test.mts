/** 再評価条件の期日（revisits.mts・hikyaku revisits・start plan） */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parseRevisits } from "../scripts/lib/revisits.mts";
import { cli, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

const TODAY = new Date(2026, 11, 25);

test("parseRevisits: 日・月（月末）の期日を読み、読めない期日は null、期日の無い行とコードブロックの中は読まない", () => {
  const found = parseRevisits([
    "# 制約", "## 保存方式の上限",
    "- **再評価条件**: 件数が 2 万を超えたら（期日: 2027-02）",
    "## 契約", "- **再評価条件**: 更新のとき（期日: 2026-12-20）",
    "- **再評価条件**: 出来事だけ",
    "- **再評価条件**: x（期日: 2027年夏）",
    "```", "- **再評価条件**: 例（期日: 2026-01-01）", "```",
    "~~~markdown", "```", "- **再評価条件**: ~~~ の中の例（期日: 2026-01-02）", "~~~",
    "````", "```", "- **再評価条件**: 長い囲みの中の例（期日: 2026-01-03）", "```", "- **再評価条件**: まだ中（期日: 2026-01-04）", "````",
  ].join("\n"), "docs/constraints.md", TODAY);
  assert.deepEqual(found.map((item) => [item.subject, item.due, item.days, item.line]), [
    ["保存方式の上限", "2027-02", 65, 3], ["契約", "2026-12-20", -5, 5], ["契約", "2027年夏", null, 7],
  ]);
  assert.equal(found[0]?.text, "再評価条件: 件数が 2 万を超えたら");
});

test("CLI: revisits と start plan は、過ぎた期日を示し、superseded の ADR と遠い期日は示さない", (t) => {
  const directory = workspace(t, true);
  const guide = "docs/hikyaku/document-guide.md";
  write(directory, guide, "# Document Guide\n\n| 論理名 | 管理 | パス | 概要 |\n|---|---|---|---|\n| decisions | hikyaku | docs/decisions/ | ADR |\n| constraints | hikyaku | docs/constraints.md | 制約 |\n");
  write(directory, "docs/constraints.md", "# 制約\n\n## 保存方式\n\n- **再評価条件**: 作り直す（期日: 2020-01-31）\n\n## 遠い\n\n- **再評価条件**: x（期日: 2999-01）\n");
  write(directory, "docs/decisions/20200101-a.md", "---\nstatus: superseded\n---\n# 旧\n\n- **再評価条件**: x（期日: 2020-01-01）\n");
  const { revisits } = JSON.parse(succeeds(directory, "revisits", "--json"));
  assert.deepEqual(revisits.map((item: { subject: string }) => item.subject), ["保存方式"]);
  assert.equal(cli(directory, "revisits", "--within", "x").status, 1);

  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "docs");
  git(directory, "switch", "-q", "-c", "hikyaku/001-test/through");
  assert.match(succeeds(directory, "start", "through", "001", "--no-fetch"), /再評価条件（このサイクルで扱うか[\s\S]*保存方式: .*日過ぎています/);
});
