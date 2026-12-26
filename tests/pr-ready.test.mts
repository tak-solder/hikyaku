import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cliWith, withoutGh, workspace, write } from "./helpers.mts";

function fakeGh(t: TestContext, extra: NodeJS.ProcessEnv = {}) {
  const directory = workspace(t, true);
  const bin = join(directory, "bin");
  write(directory, "bin/gh", `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.CALLS, process.argv.slice(2).join(' ') + '\\n');
if (process.argv[3] === 'view') process.stdout.write(process.env.VIEW);
else if (process.argv[3] === 'ready') process.exit(process.env.FAIL_READY === '1' ? 1 : 0);
else process.exit(1);
`);
  chmodSync(join(bin, "gh"), 0o755);
  const calls = join(directory, "calls");
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env.PATH}`, CALLS: calls,
    VIEW: JSON.stringify({ number: 7, state: "OPEN", isDraft: true, baseRefName: "main" }), ...extra };
  return { directory, env, calls: () => readFileSync(calls, "utf8"),
    run: (...args: string[]) => cliWith(directory, env, "pr", "ready", ...args) };
}

test("pr ready: 設定で公開し、dry-run・設定オフ・Ready 済みは変更しない", (t) => {
  const gh = fakeGh(t);
  const check = (...args: string[]) => {
    const r = gh.run("through", "001", "--pr", "7", "--json", ...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal(check("--dry-run").ready, true);
  assert.doesNotMatch(gh.calls(), /pr ready/);
  write(gh.directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[pr]\nauto_ready = false\n');
  assert.equal(check().reason, "auto-ready-off");
  write(gh.directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n');
  gh.env.VIEW = JSON.stringify({ number: 7, state: "OPEN", isDraft: false, baseRefName: "main" });
  assert.equal(check().reason, "already-ready");
  assert.doesNotMatch(gh.calls(), /pr ready/);
  gh.env.VIEW = JSON.stringify({ number: 7, state: "OPEN", isDraft: true, baseRefName: "main" });
  assert.equal(check().ready, true);
  assert.match(gh.calls(), /pr ready 7/);
});

test("pr ready: 不明な状態は成功扱いせず終了コード 1。公開の失敗は止めずに代わりに行うことを返す", (t) => {
  const gh = fakeGh(t);
  const args = ["through", "001", "--pr", "7", "--json"];
  const valid = gh.env.VIEW;
  for (const view of ['{}', 'not json', '{"number":7,"state":"CLOSED","isDraft":true,"baseRefName":"main"}']) {
    gh.env.VIEW = view;
    assert.equal(gh.run(...args).status, 1);
  }
  gh.env.VIEW = valid;
  gh.env.FAIL_READY = "1";
  const failed = gh.run(...args);
  assert.equal(failed.status, 0, failed.stderr);
  const output = JSON.parse(failed.stdout);
  assert.deepEqual([output.ready, output.applied, output.reason, output.stage], [false, false, "gh-failed", "gh pr ready"]);
  assert.match(output.manual, /gh pr ready 7/);
  gh.env.FAIL_READY = "0";
  assert.equal(JSON.parse(gh.run(...args).stdout).applied, true);
});

test("pr ready: gh が無い環境では止めずに、代わりに行うことを返す", (t) => {
  const directory = workspace(t, true);
  const result = withoutGh(t, directory, "pr", "ready", "through", "001", "--pr", "7", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.ready, output.applied, output.reason, output.stage], [false, false, "gh-unavailable", "gh pr view"]);
  assert.match(output.manual, /Draft のまま/);
});

test("pr ready: URL先と既定リポジトリが異なっても、確認したPRのURLを公開に使う", (t) => {
  const gh = fakeGh(t, { GH_REPO: "fork/project" });
  const pr = "https://github.com/upstream/project/pull/7";
  const result = gh.run("through", "001", "--pr", pr, "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.match(gh.calls(), /pr view https:\/\/github\.com\/upstream\/project\/pull\/7 --json/);
  assert.match(gh.calls(), /pr ready https:\/\/github\.com\/upstream\/project\/pull\/7/);
  assert.doesNotMatch(gh.calls(), /pr ready 7/);
});

test("pr ready: 手動公開の案内も元のPRのURLを保持する", (t) => {
  const gh = fakeGh(t, { GH_REPO: "fork/project", FAIL_READY: "1" });
  const pr = "https://github.com/upstream/project/pull/7";
  const failed = gh.run("through", "001", "--pr", pr);
  assert.ok(failed.stdout.includes(`gh pr ready ${pr}`), failed.stdout);

  gh.env.FAIL_READY = "0";
  write(gh.directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[pr]\nauto_ready = false\n');
  const manual = gh.run("through", "001", "--pr", pr);
  assert.equal(manual.status, 0, manual.stderr);
  assert.ok(manual.stdout.includes(`gh pr ready ${pr}`), manual.stdout);
  assert.doesNotMatch(manual.stdout, /gh pr ready 7/);
});
