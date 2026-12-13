import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { prFromMessage, prOfRecord } from "../scripts/lib/pr-history.mts";
import { succeeds, testEnvironment, workspace, write } from "./helpers.mts";

const BUILD = "docs/hikyaku/cycles/001-test/build-01";
const RECORD = `${BUILD}/progress.jsonl`;
const AT = "2026-12-13T02:03:10.292Z";

function git(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

/** main から build-01 のブランチを切り、PR を作る前の完了の記録（URL なし）をコミットしたワークスペース */
function recorded(t: Parameters<typeof workspace>[0]): string {
  const directory = workspace(t, true);
  succeeds(directory, "tasklist", "add", "001", "--title", "基盤", "--peak", "350k");
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "plan");
  git(directory, "switch", "-q", "-c", "hikyaku/001-test/build-01");
  write(directory, RECORD, `${JSON.stringify({ at: AT, skill: "builder", step: "pr", result: "done" })}\n`);
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "build-01: 完了の記録");
  return directory;
}

test("prFromMessage: マージコミット・squash の件名・conductor の取り込みの URL から PR を読む", () => {
  assert.equal(prFromMessage("Merge pull request #12 from owner/hikyaku/001-test/build-01\n\n題"), "#12");
  assert.equal(prFromMessage("build-01 の実装 (#34)\n\n本文"), "#34");
  assert.equal(prFromMessage("build-01 を conductor に取り込む（https://github.com/o/r/pull/10）"), "https://github.com/o/r/pull/10");
  assert.equal(prFromMessage("Merge branch 'main' into feature"), undefined);
  assert.equal(prFromMessage("本文に #5 とあるだけ"), undefined, "件名の末尾の (#N) とマージの文言だけを読む");
});

test("prOfRecord: 記録を入れたコミットを最初に取り込んだマージの PR を返す", (t) => {
  const directory = recorded(t);
  git(directory, "switch", "-q", "main");
  git(directory, "merge", "-q", "--no-ff", "hikyaku/001-test/build-01", "-m", "Merge pull request #7 from owner/hikyaku/001-test/build-01");
  // そのあとの無関係なマージは拾わない
  git(directory, "switch", "-q", "-c", "other");
  write(directory, "other.txt", "x\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-q", "-m", "other");
  git(directory, "switch", "-q", "main");
  git(directory, "merge", "-q", "--no-ff", "other", "-m", "Merge pull request #8 from owner/other");
  assert.equal(prOfRecord(directory, RECORD, AT), "#7", "origin が無ければ番号のまま");
  git(directory, "remote", "add", "origin", "https://github.com/owner/repo.git");
  assert.equal(prOfRecord(directory, RECORD, AT), "https://github.com/owner/repo/pull/7");
});

test("prOfRecord: squash マージは件名の (#N) から、記録が履歴に無ければ undefined", (t) => {
  const directory = recorded(t);
  git(directory, "switch", "-q", "main");
  git(directory, "merge", "-q", "--squash", "hikyaku/001-test/build-01");
  git(directory, "commit", "-q", "-m", "build-01 の実装 (#21)");
  assert.equal(prOfRecord(directory, RECORD, AT), "#21");
  assert.equal(prOfRecord(directory, RECORD, "2000-01-01T00:00:00.000Z"), undefined);
});

test("cycle close: URL の無い完了の記録は、履歴から導いた PR で PR 列を埋め、出力に並べる", (t) => {
  const directory = recorded(t);
  git(directory, "remote", "add", "origin", "https://github.com/owner/repo.git");
  git(directory, "switch", "-q", "main");
  git(directory, "merge", "-q", "--no-ff", "hikyaku/001-test/build-01", "-m", "Merge pull request #7 from owner/hikyaku/001-test/build-01");
  const output = JSON.parse(succeeds(directory, "cycle", "close", "001", "--json"));
  assert.deepEqual(output.prs, [{ id: "1", title: "基盤", pr: "[#7](https://github.com/owner/repo/pull/7)" }]);
  const tasklist = readFileSync(join(directory, "docs/hikyaku/cycles/001-test/tasklist.md"), "utf8");
  assert.match(tasklist, /\| 1 +\| 基盤 .*\[#7\]\(https:\/\/github\.com\/owner\/repo\/pull\/7\)/);
});
