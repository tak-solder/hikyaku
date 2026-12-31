import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cliWith, workspace, write } from "./helpers.mts";
import { execFileSync } from "node:child_process";

const SHA = "a".repeat(40);
const GRAPHQL_DENIED = "gh: GitHub GraphQL is not available from Claude Code sessions; use the REST API (gh api repos/{owner}/{repo}/...). (HTTP 403)";

interface Route {
  stdout?: unknown;
  stderr?: string;
  code?: number;
}

/**
 * GraphQL が拒まれる環境の gh。gh api の REST は routes（"METHOD パス" → 応答）で返し、それ以外
 * （gh pr view・gh pr ready・gh issue・gh api graphql）は Claude Code のセッションと同じ 403 で失敗する
 */
function cloudGh(t: TestContext, directory: string, routes: Record<string, Route | Route[]>) {
  const bin = join(directory, ".fake-bin");
  write(directory, ".fake-bin/routes.json", JSON.stringify(routes));
  write(directory, ".fake-bin/gh", `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\\n');
if (args[0] === '--version') { process.stdout.write('gh version 2.89.0\\n'); process.exit(0); }
if (args[0] !== 'api' || args[1] === 'graphql') { process.stderr.write(${JSON.stringify(GRAPHQL_DENIED)} + '\\n'); process.exit(1); }
const routes = JSON.parse(fs.readFileSync(path.join(dir, 'routes.json'), 'utf8'));
const methodAt = args.indexOf('--method');
const method = methodAt === -1 ? 'GET' : args[methodAt + 1];
const key = method + ' ' + args[1];
let route = routes[key] ?? routes[method + ' ' + args[1].split('?')[0]];
if (Array.isArray(route)) {
  // 同じルートを呼ぶたびに次の応答を返す（最後の応答はくり返す）
  const counter = path.join(dir, 'count-' + Buffer.from(key).toString('hex').slice(0, 40));
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  route = route[Math.min(n, route.length - 1)];
}
if (route === undefined) { process.stderr.write('no route: ' + key + '\\n'); process.exit(1); }
if (route.stderr) process.stderr.write(route.stderr + '\\n');
if (route.stdout !== undefined) process.stdout.write(typeof route.stdout === 'string' ? route.stdout : JSON.stringify(route.stdout));
process.exit(route.code ?? 0);
`);
  chmodSync(join(bin, "gh"), 0o755);
  void t;
  const env = { PATH: `${bin}:${process.env["PATH"]}` };
  return {
    run: (...args: string[]) => cliWith(directory, env, ...args),
    routes: (next: Record<string, Route | Route[]>) => writeFileSync(join(bin, "routes.json"), JSON.stringify(next)),
    calls: (): string[][] => {
      try {
        return readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

function pull(overrides: Record<string, unknown> = {}) {
  return {
    number: 7, state: "open", draft: false, merged: false,
    base: { ref: "main" }, head: { ref: "hikyaku/001-test/through", sha: SHA },
    user: { login: "author" }, requested_reviewers: [], requested_teams: [],
    ...overrides,
  };
}

test("pr ready: GraphQL が使えなければ REST で読み、CCR のルートで Ready にする", (t) => {
  const directory = workspace(t, true);
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls/7": { stdout: pull({ draft: true, base: { ref: "main" } }) },
    "POST repos/{owner}/{repo}/pulls/7/ccr/ready_for_review": { stdout: {} },
  });
  const result = gh.run("pr", "ready", "through", "001", "--pr", "7", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.ready, output.applied, output.via], [true, true, "rest"]);
  assert.ok(gh.calls().some((args) => args[1] === "repos/{owner}/{repo}/pulls/7/ccr/ready_for_review" && args.includes("POST")));

  const dryRun = gh.run("pr", "ready", "through", "001", "--pr", "7", "--dry-run", "--json");
  assert.equal(JSON.parse(dryRun.stdout).ready, true);
  assert.equal(gh.calls().filter((args) => args[1]?.endsWith("ready_for_review")).length, 1);
});

test("pr request-reviewers: GraphQL が使えなければ人は REST で依頼し、@copilot は manual で返す", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[pr]\nreviewers = ["alice", "org/team", "@copilot"]\n');
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls/7": { stdout: pull() },
    "GET repos/{owner}/{repo}/pulls/7/reviews": { stdout: [] },
    "POST repos/{owner}/{repo}/pulls/7/requested_reviewers": { stdout: {} },
  });
  const result = gh.run("pr", "request-reviewers", "through", "001", "--pr", "7", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.applied, output.reason, output.requested], [false, "graphql-unavailable", true]);
  assert.match(output.manual, /@copilot/);
  const post = gh.calls().find((args) => args[1] === "repos/{owner}/{repo}/pulls/7/requested_reviewers");
  assert.ok(post !== undefined);
  assert.ok(post.includes("reviewers[]=alice"));
  assert.ok(post.includes("team_reviewers[]=team"));
  assert.ok(!post.some((arg) => /copilot/.test(arg)));
});

function onBranch(directory: string, branch: string): void {
  execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: directory });
}

test("pr create: 開いている PR が無ければ Draft で作り、あれば作らずに返す", (t) => {
  const directory = workspace(t, true);
  onBranch(directory, "hikyaku/001-test/through");
  write(directory, "body.md", "本文\n");
  const created = { number: 12, html_url: "https://github.com/o/r/pull/12", title: "t", draft: true };
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls": { stdout: [] },
    "POST repos/{owner}/{repo}/pulls": { stdout: created },
  });
  const args = ["pr", "create", "through", "001", "--base", "main", "--body-file", "body.md", "--build-title", "題", "--json"];
  const result = gh.run(...args);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.pr, output.url, output.created, output.draft, output.base, output.head], [12, created.html_url, true, true, "main", "hikyaku/001-test/through"]);
  const post = gh.calls().find((call) => call.includes("POST"));
  assert.ok(post?.includes("draft=true"));
  assert.ok(post?.includes("body=本文\n"));
  assert.ok(post?.some((arg) => arg.startsWith("title=") && arg.includes("題")));

  gh.routes({ "GET repos/{owner}/{repo}/pulls": { stdout: [{ number: 9, html_url: "https://github.com/o/r/pull/9", title: "既存", draft: true, head: { ref: "hikyaku/001-test/through" } }] } });
  const existing = JSON.parse(gh.run(...args).stdout);
  assert.deepEqual([existing.pr, existing.created], [9, false]);

  const dry = gh.run("pr", "create", "through", "001", "--base", "main", "--dry-run", "--json");
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).pr, 9);
});

test("pr create: --base を省くと pr base と同じマージ先を使い、渡せばその値を使う。空の値と、決められないときは止まる", (t) => {
  const directory = workspace(t, true);
  onBranch(directory, "hikyaku/001-test/through");
  write(directory, "body.md", "本文\n");
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls": { stdout: [] },
    "POST repos/{owner}/{repo}/pulls": { stdout: { number: 12, html_url: "https://github.com/o/r/pull/12", title: "t", draft: true } },
  });
  // デフォルトブランチを決められない（origin が無い）ので、省略すると pr base と同じ理由で止まる
  const unresolved = gh.run("pr", "create", "through", "001", "--body-file", "body.md", "--json");
  assert.equal(unresolved.status, 1);
  assert.match(unresolved.stderr, /PR のマージ先を決められません/);
  assert.equal(gh.calls().some((call) => call.includes("POST")), false);

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbase_branch = "develop"\n');
  const expected = gh.run("pr", "base", "through", "001").stdout.trim();
  assert.equal(expected, "develop");
  const omitted = gh.run("pr", "create", "through", "001", "--body-file", "body.md", "--json");
  assert.equal(omitted.status, 0, omitted.stderr);
  assert.equal(JSON.parse(omitted.stdout).base, expected);
  const calls = gh.calls();
  assert.ok(calls.find((call) => call.includes("POST"))?.includes("base=develop"));
  assert.ok(calls.some((call) => call.some((arg) => arg.includes("pulls?state=open&base=develop"))));

  const explicit = JSON.parse(gh.run("pr", "create", "through", "001", "--base", "release", "--dry-run", "--json").stdout);
  assert.equal(explicit.base, "release");
  // タイトルは [pr] title の規則。サイクルの要約が空なら区切りごと詰め、--build-title があればそれが {title} に入る
  assert.equal(explicit.title, "[hikyaku] 001-test: through");
  const titled = JSON.parse(gh.run("pr", "create", "through", "001", "--dry-run", "--build-title", "別の題", "--json").stdout);
  assert.equal(titled.title, "[hikyaku] 001-test: through 別の題");

  const empty = gh.run("pr", "create", "through", "001", "--base", "", "--body-file", "body.md", "--json");
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /--base の値が空です/);
});

test("pr create: 作ったあと、手順の下書き（.tmp/hikyaku-pr-*.md）だけを消す", (t) => {
  const directory = workspace(t, true);
  onBranch(directory, "hikyaku/001-test/through");
  write(directory, ".tmp/hikyaku-pr-through.md", "本文\n");
  write(directory, ".tmp/keep.md", "ほかのファイル\n");
  write(directory, "body.md", "本文\n");
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls": { stdout: [] },
    "POST repos/{owner}/{repo}/pulls": { stdout: { number: 12, html_url: "https://github.com/o/r/pull/12", draft: true } },
  });
  const result = gh.run("pr", "create", "through", "001", "--base", "main", "--body-file", ".tmp/hikyaku-pr-through.md", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).draftRemoved, true);
  assert.equal(existsSync(join(directory, ".tmp/hikyaku-pr-through.md")), false);
  assert.equal(existsSync(join(directory, ".tmp/keep.md")), true, "手順の下書き以外は消さない");

  const other = gh.run("pr", "create", "through", "001", "--base", "main", "--body-file", "body.md", "--json");
  assert.equal(JSON.parse(other.stdout).draftRemoved, false);
  assert.equal(existsSync(join(directory, "body.md")), true);
});

test("pr update-body --facts: いまの本文の事実の節だけを作り直し、人が書いた部分は残す", (t) => {
  const directory = workspace(t, true);
  const current = "人が書いた要約\n\n<!-- hikyaku:facts -->\n古い事実\n<!-- /hikyaku:facts -->\n\n末尾のメモ";
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls/7": { stdout: { number: 7, body: current } },
    "PATCH repos/{owner}/{repo}/pulls/7": { stdout: {} },
  });
  const dry = gh.run("pr", "update-body", "through", "001", "--pr", "7", "--facts", "--dry-run", "--json");
  assert.equal(dry.status, 0, dry.stderr);
  const replaced = JSON.parse(dry.stdout).body as string;
  assert.ok(replaced.startsWith("人が書いた要約\n\n<!-- hikyaku:facts -->\n## 差分の事実") && replaced.endsWith("<!-- /hikyaku:facts -->\n\n末尾のメモ"));
  assert.doesNotMatch(replaced, /古い事実/);
  assert.equal(gh.calls().some((call) => call.includes("PATCH")), false, "--dry-run は書き込まない");

  const result = gh.run("pr", "update-body", "through", "001", "--pr", "7", "--facts", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).updated, true);
  const patch = gh.calls().find((call) => call.includes("PATCH"));
  assert.ok(patch?.some((arg) => arg.startsWith("body=人が書いた要約") && arg.includes("末尾のメモ") && !arg.includes("古い事実")));

  const noPhase = gh.run("pr", "update-body", "--pr", "7", "--facts");
  assert.equal(noPhase.status, 1);
  assert.match(noPhase.stderr, /フェーズを指定/);
});

test("pr create: Draft に対応していなければ Draft を外して作り直す。別のブランチでは作らない", (t) => {
  const directory = workspace(t, true);
  write(directory, "body.md", "本文\n");
  const gh = cloudGh(t, directory, { "GET repos/{owner}/{repo}/pulls": { stdout: [] } });
  const wrong = gh.run("pr", "create", "through", "001", "--base", "main", "--body-file", "body.md");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /through のブランチ/);

  onBranch(directory, "hikyaku/001-test/through");
  gh.routes({
    "GET repos/{owner}/{repo}/pulls": { stdout: [] },
    "POST repos/{owner}/{repo}/pulls": [
      { stderr: "gh: Draft pull requests are not supported in this repository. (HTTP 422)", code: 1 },
      { stdout: { number: 13, html_url: "https://github.com/o/r/pull/13", draft: false } },
    ],
  });
  const unsupported = gh.run("pr", "create", "through", "001", "--base", "main", "--body-file", "body.md", "--json");
  assert.equal(unsupported.status, 0, unsupported.stderr);
  assert.deepEqual([JSON.parse(unsupported.stdout).pr, JSON.parse(unsupported.stdout).draft], [13, false]);
  const posts = gh.calls().filter((call) => call.includes("POST"));
  assert.deepEqual(posts.map((call) => call.find((arg) => arg.startsWith("draft="))), ["draft=true", "draft=false"]);
});

test("pr create: Draft 非対応の文面が API のエラーの本文（stdout）にだけあっても、Draft を外して作り直す", (t) => {
  const directory = workspace(t, true);
  write(directory, "body.md", "本文\n");
  onBranch(directory, "hikyaku/001-test/through");
  // gh api は、API のエラーの本文を stdout に、要約だけを stderr に出すことがある
  const gh = cloudGh(t, directory, {
    "GET repos/{owner}/{repo}/pulls": { stdout: [] },
    "POST repos/{owner}/{repo}/pulls": [
      { stdout: { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "Draft pull requests are not supported in this repository." }] }, stderr: "gh: Validation Failed (HTTP 422)", code: 1 },
      { stdout: { number: 14, html_url: "https://github.com/o/r/pull/14", draft: false } },
    ],
  });
  const inBody = gh.run("pr", "create", "through", "001", "--base", "main", "--body-file", "body.md", "--json");
  assert.equal(inBody.status, 0, inBody.stderr);
  assert.deepEqual([JSON.parse(inBody.stdout).pr, JSON.parse(inBody.stdout).draft], [14, false]);
});

test("pr create: いまの HEAD を含むマージ済みの PR があれば作らずに返し、同じ名前で切り直したブランチでは作る", (t) => {
  const directory = workspace(t, true);
  onBranch(directory, "hikyaku/001-test/through");
  const commit = (message: string): string => {
    const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8" });
    run("commit", "-q", "--allow-empty", "-m", message);
    return run("rev-parse", "HEAD").trim();
  };
  const sha = commit("done");
  const branch = "hikyaku/001-test/through";
  const closed = `GET repos/{owner}/{repo}/pulls?state=closed&base=${encodeURIComponent("main")}&head={owner}:${encodeURIComponent(branch)}&per_page=100`;
  const pullOf = (merged_at: string | null) => ({ number: 5, html_url: "https://github.com/o/r/pull/5", title: "t", merged_at, head: { ref: branch, sha } });
  const gh = cloudGh(t, directory, { "GET repos/{owner}/{repo}/pulls": { stdout: [] }, [closed]: { stdout: [pullOf("2026-12-01T00:00:00Z")] } });
  const dry = () => JSON.parse(gh.run("pr", "create", "through", "001", "--base", "main", "--dry-run", "--json").stdout);
  assert.deepEqual([dry().pr, dry().merged, dry().created], [5, true, false]);
  assert.match(dry().note, /publish の done/);

  gh.routes({ "GET repos/{owner}/{repo}/pulls": { stdout: [] }, [closed]: { stdout: [pullOf(null)] } });
  assert.equal(dry().pr, null, "マージせずに閉じた PR は使わない");

  gh.routes({ "GET repos/{owner}/{repo}/pulls": { stdout: [] }, [closed]: { stdout: [pullOf("2026-12-01T00:00:00Z")] } });
  commit("次の回");
  assert.equal(dry().pr, null, "前の回の PR に含まれないコミットがあれば、新しい PR を作る");
});

test("pr update-body: REST で本文を差し替える", (t) => {
  const directory = workspace(t, true);
  write(directory, "body.md", "新しい本文\n");
  const gh = cloudGh(t, directory, { "PATCH repos/{owner}/{repo}/pulls/7": { stdout: {} } });
  const result = gh.run("pr", "update-body", "--pr", "7", "--body-file", "body.md", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).updated, true);
  assert.ok(gh.calls().some((call) => call.includes("PATCH") && call.includes("body=新しい本文\n")));
});

test("external sync: GraphQL が使えなければ REST で issue を作り、参照を記録する", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[external]\ntarget = "github"\n');
  const gh = cloudGh(t, directory, { "POST repos/{owner}/{repo}/issues": { stdout: { number: 5, html_url: "https://github.com/o/r/issues/5" } } });
  const result = gh.run("external", "sync", "001", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.applied, output.action], [true, "created"]);
  assert.match(output.ref, /5/);
  assert.match(readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8"), /issues\/5|#5/);
});

test("pr create: Draft と関係の無い失敗（認証切れ・未 push）では、Draft を外して作り直さない", (t) => {
  const directory = workspace(t, true);
  onBranch(directory, "hikyaku/001-test/through");
  write(directory, "body.md", "人が書いた本文\n2行目\n");
  const args = ["pr", "create", "through", "001", "--base", "main", "--body-file", "body.md", "--json"];
  for (const stderr of ["gh: Bad credentials (HTTP 401)", "gh: Validation Failed (HTTP 422)\nhead: invalid"]) {
    const gh = cloudGh(t, directory, {
      "GET repos/{owner}/{repo}/pulls": { stdout: [] },
      "POST repos/{owner}/{repo}/pulls": { stderr, code: 1 },
    });
    const before = gh.calls().filter((call) => call.includes("POST")).length;
    const result = gh.run(...args);
    assert.equal(result.status, 1);
    const posts = gh.calls().filter((call) => call.includes("POST")).slice(before);
    assert.deepEqual(posts.map((call) => call.find((arg) => arg.startsWith("draft="))), ["draft=true"], "コマンド行の draft=true を、Draft 非対応と取り違えない");
    assert.ok(result.stderr.includes(stderr.split("\n")[0] as string), "原因（gh の stderr）を示す");
    assert.doesNotMatch(result.stderr, /Command failed|人が書いた本文|2行目|body=/, "PR の本文を含むコマンド行を出さない");
  }
});

test("pr create: フォークの同じ名前のブランチの PR を、自分の PR と取り違えない", (t) => {
  const directory = workspace(t, true);
  const branch = "hikyaku/001-test/through";
  onBranch(directory, branch);
  const fork = { number: 9, html_url: "https://github.com/o/r/pull/9", title: "フォークの PR", draft: false, head: { ref: branch, repo: { full_name: "someone/r" } }, base: { repo: { full_name: "o/r" } } };
  const gh = cloudGh(t, directory, { "GET repos/{owner}/{repo}/pulls": { stdout: [fork] } });
  const dry = () => JSON.parse(gh.run("pr", "create", "through", "001", "--base", "main", "--dry-run", "--json").stdout);
  assert.equal(dry().pr, null, "head のリポジトリが違う PR は使わない");
  const query = gh.calls().find((call) => call[1]?.includes("state=open"))?.[1] ?? "";
  assert.ok(query.includes(`head={owner}:${encodeURIComponent(branch)}`), "開いている PR も head で絞って取る");

  const own = { ...fork, number: 10, html_url: "https://github.com/o/r/pull/10", head: { ref: branch, repo: { full_name: "o/r" } } };
  gh.routes({ "GET repos/{owner}/{repo}/pulls": { stdout: [fork, own] } });
  assert.equal(dry().pr, 10);
});

test("external sync: 失敗の理由は gh の stderr から取り、issue の本文を含むコマンド行を出さない", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[external]\ntarget = "github"\n');
  const gh = cloudGh(t, directory, { "POST repos/{owner}/{repo}/issues": { stderr: "gh: Resource not accessible by integration (HTTP 403)", code: 1 } });
  const result = gh.run("external", "sync", "001", "--json");
  assert.equal(result.status, 0, "失敗してもワークフローは止めない");
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.applied, output.reason, output.stage], [false, "failed", "gh api issues"]);
  assert.equal(output.ref, "gh: Resource not accessible by integration (HTTP 403)");
  assert.doesNotMatch(result.stderr, /Command failed|body=/);
});

test("external sync: 外部列に番号を読めない値があれば、issue を作らず、列を上書きしない", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[external]\ntarget = "github"\n');
  const gh = cloudGh(t, directory, { "POST repos/{owner}/{repo}/issues": { stdout: { number: 5, html_url: "https://github.com/o/r/issues/5" } } });
  assert.equal(gh.run("cycle", "link", "001", "--external", "https://example.atlassian.net/browse/ABC-1").status, 0);
  const cycles = () => readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8");
  const before = cycles();
  for (const extra of [[], ["--dry-run"]]) {
    const result = gh.run("external", "sync", "001", "--json", ...extra);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual([output.applied, output.reason], [false, "ref-unreadable"]);
    assert.match(result.stderr, /番号を読めない/);
  }
  assert.equal(gh.calls().some((call) => call.includes("POST") || call[0] === "issue"), false, "issue を作らない");
  assert.equal(cycles(), before);
});

test("external sync: REST の応答に issue の URL が無ければ、作ったことにしない", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[external]\ntarget = "github"\n');
  const cycles = () => readFileSync(join(directory, "docs/hikyaku/cycles.md"), "utf8");
  const before = cycles();
  const gh = cloudGh(t, directory, { "POST repos/{owner}/{repo}/issues": { stdout: { message: "accepted" } } });
  const result = gh.run("external", "sync", "001", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([output.applied, output.reason], [false, "failed"]);
  assert.match(output.ref, /URL を読めません/);
  assert.equal(cycles(), before, "外部列を書き換えない");
});
