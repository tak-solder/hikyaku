import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { cli, cliInput, succeeds, testEnvironment, workspace, write } from "./helpers.mts";
import { readFileSync } from "node:fs";
import { committable, failureExcerpt, type BuildCheck } from "../scripts/lib/build-check.mts";

const git = (directory: string, ...args: string[]) => spawnSync("git", args, { cwd: directory, encoding: "utf8", env: testEnvironment() });
const exits = (code: number, ...lines: string[]): string => `node -e ${JSON.stringify(`${lines.map((line) => `console.log(${JSON.stringify(line)});`).join("")}process.exit(${code})`).replaceAll("$", "\\$")}`;

test("build check: 渡されたファイルだけをコミットし、テスト・基準の記録・セキュリティの判定を1回で返す", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n- [ ] US-1.2: b（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n\n## ビルド\n\n- B1: a（基準: US-1.1 / 依存: なし / 触る: src/a.ts, tests/a.test.ts）\n- B2: b（基準: US-1.2 / 依存: なし / 触る: src/b.ts）\n");
  write(directory, "node_modules/x/index.js", "x\n");
  write(directory, ".gitignore", "node_modules/\n");
  for (const args of [["config", "user.name", "t"], ["config", "user.email", "t@example.com"], ["add", "-A"], ["commit", "-qm", "base"]]) assert.equal(git(directory, ...args).status, 0);
  const base = git(directory, "rev-parse", "HEAD").stdout.trim();
  write(directory, "src/a.ts", "export const a = 1\n");
  write(directory, "tests/a.test.ts", "x\n");
  write(directory, "notes.txt", "手元のメモ\n");
  // コミットできるパスだけを残す: 絶対パスはルートからに直し、無視されるファイル・ディレクトリ・リポジトリの外・無いファイルは外す
  assert.deepEqual(committable(directory, [join(directory, "src/a.ts"), "src/a.ts", "node_modules/x/index.js", "src", ".", "../outside.ts", "/etc/hosts", "無い.ts"]), ["src/a.ts"]);
  assert.equal(cliInput(directory, "US-1.1: `tests/a.test.ts` の「a」\n違えた点: なし", {}, "build", "criteria", "through", "001", "--build", "B1", "--record").status, 0);
  const check = (files: string, ...args: string[]) => {
    const result = cliInput(directory, files, {}, "build", "check", "through", "001", "--since", base, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as BuildCheck;
  };

  // --dry-run は何も実行しない
  assert.match(cliInput(directory, "src/a.ts\n", {}, "build", "check", "through", "001", "--since", base, "--build", "B1", "--tests", exits(0), "--dry-run").stdout, /コミットします（--dry-run）: src\/a\.ts/);
  assert.equal(git(directory, "rev-parse", "HEAD").stdout.trim(), base);
  assert.equal(existsSync(join(directory, ".tmp/hikyaku-check-001-test.log")), false);

  // 落ちたテスト: 終了コードは 0 のまま、失敗の印のある行と全文の在処を返す。コミットは先に済んでいる
  const failed = check("src/a.ts\ntests/a.test.ts\n作って消した.ts\n", "--build", "B1", "--message", "ビルド（B1）", "--tests", exits(1, "ok 1 - a", "not ok 2 - 応答の形", "  location: 'tests/a.test.ts:3:1'", ...Array.from({ length: 40 }, (_, index) => `ok ${index + 3} - z`), "# fail 1"));
  assert.equal(failed.passed, false);
  assert.match(failed.failure, /全体のテストが落ちた（終了コード 1。全文: \.tmp\/hikyaku-check-001-test\.log）\nnot ok 2 - 応答の形\n  location: 'tests\/a\.test\.ts:3:1'[\s\S]*# fail 1/);
  assert.notEqual(failed.commit, base);
  assert.equal(git(directory, "log", "-1", "--format=%s").stdout.trim(), "ビルド（B1）");
  assert.deepEqual(git(directory, "show", "--name-only", "--format=", "HEAD").stdout.trim().split("\n"), ["src/a.ts", "tests/a.test.ts"]);
  assert.match(git(directory, "status", "--porcelain", "-uall").stdout, /^\?\? notes\.txt$/m, "渡されていないファイルはステージしない");
  assert.doesNotMatch(git(directory, "status", "--porcelain", "-uall").stdout, /\.tmp/, "出力の全文はコミットの対象にしない");

  // 通ったテスト: ファイルを渡さなければコミットしない
  const passed = check("\n", "--build", "B1", "--tests", exits(0, "ok 1 - a"));
  assert.deepEqual([passed.passed, passed.failure, passed.commit, passed.securityRequired], [true, "", failed.commit, false]);
  assert.equal(typeof passed.securityEvidence, "string");

  // 基準の記録が足りなければ、テストが通っても落とす（どの基準かが出る。Workflow が担当を絞るのに使う）
  const unrecorded = check("\n", "--build", "B1,B2", "--tests", exits(0));
  assert.equal(unrecorded.passed, false);
  assert.match(unrecorded.failure, /US-1\.2/);
  const both = check("\n", "--build", "B1,B2", "--tests", exits(1, "not ok 1 - a"));
  assert.match(both.failure, /^[^\n]*US-1\.2[\s\S]*全体のテストが落ちた/, "短い問題を先に置く（長い failure は後ろを残して切られる）");

  // 全体のテストのコマンドは、省けば build input の控えから読む
  assert.match(cliInput(directory, "\n", {}, "build", "check", "through", "001", "--since", base, "--build", "B1").stderr, /全体のテストのコマンドが分かりません/);
  succeeds(directory, "build", "input", "through", "001", "--tests", exits(1, "not ok 1 - 控えのコマンド"));
  assert.match(check("\n", "--build", "B1").failure, /not ok 1 - 控えのコマンド/);

  assert.match(cli(directory, "build", "check", "through", "001", "--build", "B1").stderr, /--since/);
  assert.match(cli(directory, "build", "check", "through", "001", "--since", base).stderr, /--build/);
  assert.match(cli(directory, "build", "check", "through", "001", "--since", base, "--build", "B9").stderr, /設計に無いビルド/);
});

test("failureExcerpt: 途中にある失敗の印からの数行と末尾を、上限の中で返す", () => {
  const passing = (from: number, count: number) => Array.from({ length: count }, (_, index) => `ok ${from + index} - returns error: none`);
  const output = [...passing(1, 300), "not ok 301 - 応答の形", "  ---", "  error: |-", "    + actual - expected", ...passing(302, 300), "# tests 601", "# fail 1"].join("\n");
  const excerpt = failureExcerpt(output);
  assert.match(excerpt, /^not ok 301 - 応答の形\n  ---\n  error: \|-\n    \+ actual - expected/, "通ったテストの名前の error は拾わない");
  assert.match(excerpt, /# tests 601\n# fail 1$/);
  assert.ok(excerpt.length <= 3400);
  // 失敗が多くても、上限を超えない
  const many = Array.from({ length: 400 }, (_, index) => `not ok ${index} - ${"長い名前".repeat(60)}`).join("\n");
  assert.ok(failureExcerpt(many).length <= 3400 + 40);
  assert.equal(failureExcerpt("Error: cannot find module\n"), "Error: cannot find module");
  assert.equal(failureExcerpt(""), "");
  // 通ったテストが出す Error の行が先にいくつあっても、落ちたテストの行を先に拾う
  const noisy = [...Array.from({ length: 8 }, (_, index) => `Error: 想定どおりの失敗 ${index}\n${"  at x\n".repeat(20)}`), "not ok 9 - 本当の失敗", ...passing(10, 30)].join("\n");
  assert.match(failureExcerpt(noisy), /not ok 9 - 本当の失敗/);
  // 末尾が長くても、最後の要約の行を残す
  const long = [...passing(1, 5), "not ok 6 - x", ...Array.from({ length: 12 }, () => "長い行".repeat(400)).slice(0, 11), "# fail 1"].join("\n");
  assert.match(failureExcerpt(long), /# fail 1$/);
  // 空行が大量に続く出力でも、すぐ終わる
  const started = Date.now();
  failureExcerpt(`not ok 1 - a${"\n".repeat(300_000)}x`);
  assert.ok(Date.now() - started < 2000);
});

test("build check: 整形のコマンドをテストの前に流し、この段で変えたファイルの整形だけをコミットに足す", (t) => {
  const directory = workspace(t, true);
  const cycle = "docs/hikyaku/cycles/001-test";
  write(directory, `${cycle}/planning/user-stories.md`, "- [ ] US-1.1: a（出所: チケット）\n");
  write(directory, `${cycle}/design/design-delta.md`, "# 設計差分\n\n## ビルド\n\n- B1: a（基準: US-1.1 / 依存: なし / 触る: src/**）\n");
  write(directory, "src/old.ts", "old  \n");
  for (const args of [["config", "user.name", "t"], ["config", "user.email", "t@example.com"], ["add", "-A"], ["commit", "-qm", "base"]]) assert.equal(git(directory, ...args).status, 0);
  const base = git(directory, "rev-parse", "HEAD").stdout.trim();
  // この段の前のコミットで変えたファイル（a）と、いま渡すファイル（b）と、段の外のファイル（old）
  write(directory, "src/a.ts", "a  \n");
  assert.equal(git(directory, "add", "src/a.ts").status, 0);
  assert.equal(git(directory, "commit", "-qm", "B1 の途中").status, 0);
  write(directory, "src/b.ts", "b  \n");
  assert.equal(cliInput(directory, "US-1.1: `src/a.ts` の「a」\n違えた点: なし", {}, "build", "criteria", "through", "001", "--build", "B1", "--record").status, 0);
  // 行末の空白を消す整形。リポジトリ全体に効く
  const format = `node -e ${JSON.stringify("const fs=require('fs');for(const f of ['src/old.ts','src/a.ts','src/b.ts'])fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/ +\\n/g,'\\n'))")}`;
  write(directory, ".tmp/hikyaku-build-001-test.json", JSON.stringify({ args: { tests: exits(0) }, answers: {}, format }));
  const result = cliInput(directory, "src/b.ts\n", {}, "build", "check", "through", "001", "--since", base, "--build", "B1");
  assert.equal(result.status, 0, result.stderr);
  assert.equal((JSON.parse(result.stdout) as BuildCheck).passed, true);
  assert.deepEqual(git(directory, "show", "--name-only", "--format=", "HEAD").stdout.trim().split("\n").sort(), ["src/a.ts", "src/b.ts"]);
  assert.equal(git(directory, "show", "HEAD:src/a.ts").stdout, "a\n");
  assert.equal(readFileSync(join(directory, "src/old.ts"), "utf8"), "old\n", "整形は効くが");
  assert.match(git(directory, "status", "--porcelain").stdout, / M src\/old\.ts/, "段の外のファイルはコミットしない");

  // 整形が失敗したら、そのことを failure に入れる
  write(directory, ".tmp/hikyaku-build-001-test.json", JSON.stringify({ args: { tests: exits(0) }, answers: {}, format: exits(3, "構文エラー") }));
  const failed = JSON.parse(cliInput(directory, "", {}, "build", "check", "through", "001", "--since", base, "--build", "B1").stdout) as BuildCheck;
  assert.equal(failed.passed, false);
  assert.match(failed.failure, /整形のコマンドが失敗した（終了コード 3）[\s\S]*構文エラー/);
});
