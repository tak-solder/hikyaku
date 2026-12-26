import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { removeConductor } from "../scripts/lib/config-migrate.mts";
import { cli, succeeds, workspace, write } from "./helpers.mts";

const FULL = `# 先頭のコメント
hikyaku_root = "docs/hikyaku"

[pr]
auto_ready = false # 残す
reviewers_skip = ["through", "conductor"]

# 子の worktree の準備
[conductor]
model = "opus" # 子のモデル
worktree_setup = """
[pr]
npm ci
"""

[conductor.models]
builder = "sonnet"

# 見積もり
[context]
limit = "600k"
`;

test("removeConductor: [conductor] だけを消し、ほかの行とコメントを変えない", () => {
  const result = removeConductor(FULL);
  assert.deepEqual(result.removed, ["[conductor] model / worktree_setup / models", '[pr] reviewers_skip の "conductor"']);
  assert.equal(result.content, `# 先頭のコメント
hikyaku_root = "docs/hikyaku"

[pr]
auto_ready = false # 残す
reviewers_skip = ["through"]

# 見積もり
[context]
limit = "600k"
`);
  assert.deepEqual(removeConductor(result.content), { changed: false, removed: [], content: result.content });
});

test("removeConductor: 空の見出し・ドット記法・v2 の形も消す", () => {
  assert.equal(removeConductor('a = 1\n\n[conductor]\n# worktree_setup = "npm ci"\n').content, "a = 1\n");
  assert.equal(removeConductor('conductor.model = "x"\na = 1\n').content, "a = 1\n");
  assert.equal(removeConductor('[conductor.claude]\nmodel = "x"\n\n[conductor.codex.models]\nbuilder = "y"\n\n[pr]\ntitle = "t"\n').content.trim(), '[pr]\ntitle = "t"');
});

test("removeConductor: 安全に書き換えられなければ止める", () => {
  assert.throws(() => removeConductor('a = 1\n[pr]\nreviewers_skip = [\n  "through", # 残す\n  "conductor", # 消す, ここも\n]\n[x]\nconductor = { a = 1 }\n'), Error);
});

test("CLI: [conductor] が残っていても止まらず、config validate・doctor・config が警告し、config migrate で消える", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", FULL);
  succeeds(directory, "step", "next", "through", "001");
  const validated = cli(directory, "config", "validate");
  assert.equal(validated.status, 0, validated.stderr);
  assert.match(validated.stdout, /\[conductor\].*効きません/);
  assert.match(cli(directory, "doctor").stdout, /廃止した設定[\s\S]*config migrate/);
  assert.match(cli(directory, "config").stderr, /効きません/);

  assert.match(succeeds(directory, "config", "migrate", "--dry-run"), /消します[\s\S]*書き込んでいません/);
  assert.equal(readFileSync(join(directory, ".hikyaku.config"), "utf8"), FULL);
  succeeds(directory, "config", "migrate");
  assert.doesNotMatch(readFileSync(join(directory, ".hikyaku.config"), "utf8"), /conductor/);
  assert.match(succeeds(directory, "config", "migrate"), /ありません/);
});

test("CLI: サイクルの設定に [conductor] が残っていても読み飛ばす", (t) => {
  const directory = workspace(t, true);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", '[conductor]\nmodel = "opus"\n');
  succeeds(directory, "step", "next", "through", "001");
  assert.match(cli(directory, "config", "001").stderr, /cycles\/001-test\/\.hikyaku\.config: \[conductor\]/);
});
