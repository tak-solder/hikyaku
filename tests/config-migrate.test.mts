import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { removeRetired } from "../scripts/lib/config-migrate.mts";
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

test("removeRetired: [conductor] だけを消し、ほかの行とコメントを変えない", () => {
  const result = removeRetired(FULL);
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
  assert.deepEqual(removeRetired(result.content), { changed: false, removed: [], content: result.content });
});

test("removeRetired: 空の見出し・ドット記法・v2 の形も消す", () => {
  assert.equal(removeRetired('a = 1\n\n[conductor]\n# worktree_setup = "npm ci"\n').content, "a = 1\n");
  assert.equal(removeRetired('conductor.model = "x"\na = 1\n').content, "a = 1\n");
  assert.equal(removeRetired('[conductor.claude]\nmodel = "x"\n\n[conductor.codex.models]\nbuilder = "y"\n\n[pr]\ntitle = "t"\n').content.trim(), '[pr]\ntitle = "t"');
});

test("removeRetired: 安全に書き換えられなければ止める", () => {
  assert.throws(() => removeRetired('a = 1\n[pr]\nreviewers_skip = [\n  "through", # 残す\n  "conductor", # 消す, ここも\n]\n[x]\nconductor = { a = 1 }\n'), Error);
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

test("CLI: 廃止した [areas] は読み飛ばして config validate・doctor・config が警告し、config migrate は [[app.areas]] を残して消す", (t) => {
  const directory = workspace(t, true);
  const app = '[app]\nexposure = "internal"\ndata = "internal"\nimpact = "low"\n\n[[app.areas]]\nname = "auth"\npaths = ["src/auth/**"]\n';
  const content = `hikyaku_root = "docs/hikyaku"\n\n# 休眠とみなす日数\n[areas]\ndormant_days = 90\n\n${app}`;
  write(directory, ".hikyaku.config", content);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "[areas]\ndormant_days = 30\n");
  succeeds(directory, "step", "next", "through", "001");

  const loaded = cli(directory, "config", "001", "--json");
  assert.equal(loaded.status, 0, loaded.stderr);
  const config = JSON.parse(loaded.stdout);
  assert.equal("areas" in config, false);
  assert.deepEqual(config.app.areas, [{ name: "auth", paths: ["src/auth/**"] }]);
  assert.ok(config.ignored.some((entry: string) => entry.endsWith("cycles/001-test/.hikyaku.config: [areas] dormant_days")), config.ignored.join("\n"));
  assert.match(loaded.stderr, /\[areas\] dormant_days は廃止したので効きません/);

  const validated = cli(directory, "config", "validate");
  assert.equal(validated.status, 0, validated.stderr);
  assert.match(validated.stdout, /\[areas\] dormant_days.*効きません/);
  assert.match(cli(directory, "doctor").stdout, /廃止した設定[\s\S]*config migrate/);

  succeeds(directory, "config", "migrate");
  assert.equal(readFileSync(join(directory, ".hikyaku.config"), "utf8"), `hikyaku_root = "docs/hikyaku"\n\n${app}`);
  // 消えたコマンドは、知らないコマンドとして止まる
  assert.notEqual(cli(directory, "areas", "dormant", "--paths", "src/**").status, 0);
});
