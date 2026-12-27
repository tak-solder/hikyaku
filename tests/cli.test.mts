import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pluginVersion } from "../scripts/lib/paths.mts";
import { addTables, cli, cliWith, repository, snapshot, succeeds, testEnvironment, workspace, write } from "./helpers.mts";
import { githubRepositoryOf } from "../scripts/lib/github.mts";
import { cycleRefLine } from "../scripts/lib/refs.mts";

test("CLI: version・help は成功し、引数なし・不明なコマンドは終了コード 1", (t) => {
  const directory = repository(t);
  assert.equal(succeeds(directory, "version").trim(), pluginVersion());
  assert.equal(succeeds(directory, "--version").trim(), pluginVersion());
  assert.match(succeeds(directory, "--help"), /Hikyaku/);
  assert.match(succeeds(directory, "cycle", "new", "--help"), /--ticket/);
  assert.match(succeeds(directory, "help", "cycle", "new"), /--ticket/);
  const missing = cli(directory);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /Hikyaku/);
  assert.equal(cli(directory, "unknown-command").status, 1);
});

test("CLI: init の dry-run は生成予定を JSON で返し、ファイルを作らない", (t) => {
  const directory = repository(t);
  const before = snapshot(directory);
  const output = JSON.parse(succeeds(directory, "init", "--root", "docs/hikyaku", "--dry-run", "--json"));
  assert.equal(output.dryRun, true);
  assert.equal(output.files.length, 4, "bp-guide/ も token-guide/ も生成しない");
  assert.ok(output.files.every((file: { status: string }) => file.status === "create"));
  assert.deepEqual(snapshot(directory), before);
  assert.equal(existsSync(join(directory, "docs/hikyaku")), false);
});

test("CLI: init を再実行しても既存文書を上書きせず、gitignore の追記を重複させない", (t) => {
  const directory = workspace(t);
  write(directory, "docs/hikyaku/.gitignore", "custom-entry");
  write(directory, "docs/hikyaku/document-guide.md", "# 手書きのガイド\n");
  succeeds(directory, "init", "--root", "docs/hikyaku");
  const before = snapshot(directory);
  succeeds(directory, "init", "--root", "docs/hikyaku");
  assert.deepEqual(snapshot(directory), before);
  assert.equal(readFileSync(join(directory, "docs/hikyaku/document-guide.md"), "utf8"), "# 手書きのガイド\n");
  assert.match(readFileSync(join(directory, "docs/hikyaku/.gitignore"), "utf8"), /^custom-entry\n/);
  const lines = readFileSync(join(directory, "docs/hikyaku/.gitignore"), "utf8").split("\n");
  assert.equal(lines.filter((line) => line === ".hikyaku.local").length, 1);
  assert.equal(lines.filter((line) => line === "feedback/").length, 1);
});

test("CLI: init は .gitignore に無い除外の行だけを足す（先頭の / 付きも揃っているとみなす）", (t) => {
  const directory = repository(t);
  write(directory, "docs/hikyaku/.gitignore", ".hikyaku.local\n");
  const appended = JSON.parse(succeeds(directory, "init", "--root", "docs/hikyaku", "--json"));
  assert.equal(appended.files.find((file: { path: string }) => file.path.endsWith(".gitignore")).status, "append");
  assert.equal(readFileSync(join(directory, "docs/hikyaku/.gitignore"), "utf8").split("\n").filter((line) => line === ".hikyaku.local").length, 1);
  assert.match(readFileSync(join(directory, "docs/hikyaku/.gitignore"), "utf8"), /^feedback\/$/m);

  const other = repository(t);
  write(other, "docs/hikyaku/.gitignore", "/.hikyaku.local\n/feedback\n");
  const skipped = JSON.parse(succeeds(other, "init", "--root", "docs/hikyaku", "--json"));
  assert.equal(skipped.files.find((file: { path: string }) => file.path.endsWith(".gitignore")).status, "skip");

  // `.hikyaku.local/` はディレクトリにだけ当たり、ファイルの .hikyaku.local を除外しない
  const directoryOnly = repository(t);
  write(directoryOnly, "docs/hikyaku/.gitignore", ".hikyaku.local/\nfeedback/\n");
  succeeds(directoryOnly, "init", "--root", "docs/hikyaku");
  assert.match(readFileSync(join(directoryOnly, "docs/hikyaku/.gitignore"), "utf8"), /^\.hikyaku\.local$/m);

  // `!feedback/` はユーザーが追跡に戻すと決めた方針。後ろに feedback/ を足して覆さない
  const negated = repository(t);
  write(negated, "docs/hikyaku/.gitignore", ".hikyaku.local\n!feedback/\n");
  const kept = JSON.parse(succeeds(negated, "init", "--root", "docs/hikyaku", "--json"));
  assert.equal(kept.files.find((file: { path: string }) => file.path.endsWith(".gitignore")).status, "skip");
});

test("CLI: init は、サイクルの文書と記録を git の管理から外す除外設定だけを知らせる", (t) => {
  const directory = workspace(t);
  const issues = (): string[] => JSON.parse(succeeds(directory, "init", "--root", "docs/hikyaku", "--dry-run", "--json")).repoConfigIssues;
  // 関係のない行（名前の一部が重なるだけ）は拾わない
  write(directory, "docs/hikyaku/.gitignore", ".hikyaku.local\nfeedback/\nbuild-output/\nretrospective.md\n");
  write(directory, ".gitignore", "node_modules/\nbuild-*/\n");
  assert.deepEqual(issues(), []);

  write(directory, "docs/hikyaku/.gitignore", ".hikyaku.local\nfeedback/\nbuild-output/\nquestions.md\n");
  write(directory, ".gitignore", "*.jsonl\n");
  const found = issues();
  assert.equal(found.length, 2, found.join("\n"));
  assert.ok(found.some((issue) => /docs\/hikyaku\/\.gitignore:4 の「questions\.md」が、サイクルの文書と記録（.*planning\/questions\.md など）/.test(issue)), found.join("\n"));
  assert.ok(found.some((issue) => /^\.gitignore:1 の「\*\.jsonl」/.test(issue)), found.join("\n"));
  assert.doesNotMatch(found.join("\n"), /build-output|close-cycle|retrospective/);
});

test("CLI: 正規化するとリポジトリルートになる init のパスを拒否する", (t) => {
  const directory = repository(t);
  for (const root of [".", "sub/..", `${directory}/.`]) {
    const result = cli(directory, "init", "--root", root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /リポジトリルート自身/);
  }
  assert.deepEqual(snapshot(directory), {});
});

test("CLI: cycle new の dry-run は索引とサイクル設定を書き込まない", (t) => {
  const directory = workspace(t);
  const before = snapshot(directory);
  const output = JSON.parse(succeeds(directory, "cycle", "new", "User Auth", "--branch-prefix", "work", "--dry-run", "--json"));
  assert.equal(output.cycle.id, "001");
  assert.equal(output.cycle.slug, "user-auth");
  assert.equal(output.dryRun, true);
  assert.ok(output.cycleConfig);
  assert.deepEqual(snapshot(directory), before);
  assert.equal(existsSync(output.directory), false);
});

test("CLI: cycle depends の dry-run と循環の検証失敗はいずれも既存データを書き換えない", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "cycle", "new", "second", "--depends", "001");
  const before = snapshot(directory);
  const output = JSON.parse(succeeds(directory, "cycle", "depends", "002", "--remove", "001", "--dry-run", "--json"));
  assert.equal(output.dryRun, true);
  assert.deepEqual(output.before, ["001"]);
  assert.deepEqual(output.dependsOn, []);
  assert.deepEqual(snapshot(directory), before);

  const loop = cli(directory, "cycle", "depends", "001", "--on", "002");
  assert.equal(loop.status, 1);
  assert.match(loop.stderr, /依存が循環します: 001 → 002 → 001/);
  const self = cli(directory, "cycle", "depends", "001", "--on", "001-test");
  assert.equal(self.status, 1);
  assert.match(self.stderr, /自分自身には依存できません/);
  const unknown = cli(directory, "cycle", "depends", "001", "--on", "099");
  assert.equal(unknown.status, 1);
  assert.deepEqual(snapshot(directory), before);

  // 依存先は slug でも渡せ、ID で記録する
  succeeds(directory, "cycle", "depends", "002", "--remove", "test");
  assert.deepEqual(JSON.parse(succeeds(directory, "cycle", "list", "--json")).cycles[1].dependsOn, []);
});

test("CLI: オプションを宣言したコマンドは不明なオプションと余分な引数を拒否し、書き込まない", (t) => {
  const directory = workspace(t, true);
  const open = ["ledger", "open", "through", "001", "--type", "question", "--when", "merge", "--who", "user", "--summary", "s"];
  const before = snapshot(directory);
  // zsh で ${3:+--ask $3} を展開したときのように、オプションと値が1つの引数で渡る
  const joined = cli(directory, ...open, "--ask G1");
  assert.equal(joined.status, 1);
  assert.match(joined.stderr, /不明なオプションです: --ask G1/);
  assert.match(joined.stderr, /--ask=G1/);
  const typo = cli(directory, ...open, "--asx", "G1");
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /不明なオプションです: --asx/);
  assert.match(typo.stderr, /使用できるオプション: .*--ask/);
  // 空白区切りの値は、2つ目以降が余分な位置引数になる
  const extra = cli(directory, ...open, "--premises", "app.data", "app.impact");
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /余分な引数があります: "app\.impact"/);
  assert.deepEqual(snapshot(directory), before);

  assert.match(succeeds(directory, ...open, "--ask=G1", "--dry-run"), /--dry-run のため書き込みません/);
  assert.deepEqual(snapshot(directory), before);
  assert.match(succeeds(directory, ...open, "--ask=G1"), /記録しました: through\.1-[0-9a-f]{4}/);
  assert.ok(existsSync(join(directory, "docs/hikyaku/cycles/001-test/decisions.jsonl")));
});

test("CLI: cycle close は綴りを誤ったオプションを黙って無視せず、closed にしない", (t) => {
  const directory = workspace(t, true);
  const before = snapshot(directory);
  const typo = cli(directory, "cycle", "close", "001", "--staus", "abandoned");
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /不明なオプションです: --staus/);
  assert.match(typo.stderr, /--status closed\|abandoned/);
  assert.deepEqual(snapshot(directory), before);
  // 位置引数の多すぎも、黙って捨てない
  assert.match(cli(directory, "cycle", "status", "001", "002").stderr, /余分な引数があります: "002"/);
});

test("CLI: validate は正常時 0、不整合は JSON と終了コード 2、対象の誤指定は 1", (t) => {
  const directory = workspace(t, true);
  assert.equal(JSON.parse(succeeds(directory, "validate", "--json")).ok, true);
  assert.equal(cli(directory, "validate", "missing", "--json").status, 1);
  const cycleDirectory = join(directory, "docs/hikyaku/cycles/001-test");
  rmSync(cycleDirectory, { recursive: true });
  const invalid = cli(directory, "validate", "--json");
  assert.equal(invalid.status, 2);
  const output = JSON.parse(invalid.stdout);
  assert.equal(output.ok, false);
  assert.equal(output.problems[0].scope, "cycles/001-test");
  assert.match(invalid.stderr, /ディレクトリが存在しません/);
  write(directory, "docs/hikyaku/cycles/001-test/planning/user-stories.md");
  assert.equal(JSON.parse(succeeds(directory, "validate", "001", "--json")).ok, true);
});

test("CLI: validate は手編集されたサイクル間の循環依存を検出する", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "cycle", "new", "second", "--depends", "001");
  const path = join(directory, "docs/hikyaku/cycles.md");
  // 001 の依存を 002 にして、002 → 001 → 002 の循環を作る。
  const lines = readFileSync(path, "utf8").split("\n");
  const index = lines.findIndex((line) => /^\| 001\s*\|/.test(line));
  assert.ok(index >= 0);
  const cells = (lines[index] as string).split("|");
  cells[8] = " 002 ";
  lines[index] = cells.join("|");
  write(directory, "docs/hikyaku/cycles.md", lines.join("\n"));
  const result = cli(directory, "validate", "--json");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /サイクル間の依存に循環/);
});

test("CLI: validate は slug やディレクトリ名で書かれた依存の循環も検出する", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "cycle", "new", "second", "--depends", "001");
  const path = join(directory, "docs/hikyaku/cycles.md");
  const lines = readFileSync(path, "utf8").split("\n");
  const index = lines.findIndex((line) => /^\| 001\s*\|/.test(line));
  const cells = (lines[index] as string).split("|");
  cells[8] = " 002-second ";
  lines[index] = cells.join("|");
  write(directory, "docs/hikyaku/cycles.md", lines.join("\n"));
  const result = cli(directory, "validate", "--json");
  assert.equal(result.status, 2);
  const loops = JSON.parse(result.stdout).problems.filter((problem: { message: string }) => /循環/.test(problem.message));
  assert.equal(loops.length, 1);
  assert.match(loops[0].message, /001 → 002 → 001/);
});

/** cycles.md に、同じ ID で slug の違う行を足す（並行するサイクルのマージの衝突を両方残して解いた形） */
function duplicateCycleRow(directory: string): void {
  const path = join(directory, "docs/hikyaku/cycles.md");
  const lines = readFileSync(path, "utf8").split("\n");
  const index = lines.findIndex((line) => /^\| 001\s*\|/.test(line));
  assert.ok(index >= 0);
  lines.splice(index + 1, 0, (lines[index] as string).replace(/\| test\s*\|/, "| other |"));
  write(directory, "docs/hikyaku/cycles.md", lines.join("\n"));
  write(directory, "docs/hikyaku/cycles/001-other/planning/user-stories.md");
}

test("CLI: 同じ ID の行が2つあっても、cycle close・link・depends は指したサイクルの行だけを書き換える", (t) => {
  const directory = workspace(t, true);
  duplicateCycleRow(directory);
  succeeds(directory, "cycle", "new", "third");
  const cycles = (): { slug: string; status: string; external: string; dependsOn: string[] }[] =>
    JSON.parse(succeeds(directory, "cycle", "list", "--json")).cycles;

  succeeds(directory, "cycle", "link", "001-other", "--external", "https://github.com/o/r/issues/12");
  succeeds(directory, "cycle", "depends", "001-other", "--on", "002");
  succeeds(directory, "cycle", "close", "001-other", "--status", "abandoned");
  const [first, other] = cycles();
  assert.deepEqual([first?.slug, first?.status, first?.external, first?.dependsOn], ["test", "active", "", []]);
  assert.deepEqual([other?.slug, other?.status, other?.dependsOn], ["other", "abandoned", ["002"]]);
  assert.match(other?.external ?? "", /#12/);
});

test("CLI: validate は同じ ID のサイクルが複数あることを報告する", (t) => {
  const directory = workspace(t, true);
  duplicateCycleRow(directory);
  const result = cli(directory, "validate", "--json");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /ID 001 のサイクルが複数あります（001-test・001-other）/);
});

test("CLI: cycle new・cycle close の日付は UTC ではなくローカルの日付", (t) => {
  const directory = workspace(t, true);
  // UTC+14 と UTC-12。どの時刻に実行しても、少なくとも片方は UTC の日付と違う
  for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12"]) {
    const expected = new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(new Date());
    const created = JSON.parse(cliWith(directory, { TZ: zone }, "cycle", "new", "zone", "--dry-run", "--json").stdout);
    assert.equal(created.cycle.started, expected, zone);
    const closed = JSON.parse(cliWith(directory, { TZ: zone }, "cycle", "close", "001", "--status", "abandoned", "--dry-run", "--json").stdout);
    assert.equal(closed.cycle.finished, expected, zone);
  }
});

test("CLI: 閉じたサイクルの設定に残った bp_max は履歴として許し、進行中のサイクルでは作業を止める", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "cycle", "new", "next");
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "bp_max = 13\n[bp_actual]\nexclude = []\n");
  write(directory, "docs/hikyaku/cycles/002-next/.hikyaku.config", "bp_max = 13\n");
  const cycles = "docs/hikyaku/cycles.md";
  write(directory, cycles, readFileSync(join(directory, cycles), "utf8").replace(/^(\| 001 \| test \| )active/m, "$1closed"));

  // 読むだけの操作は止めない
  succeeds(directory, "cycle", "list");
  succeeds(directory, "cycle", "status", "001");
  succeeds(directory, "cycle", "status", "002");
  const closedConfig = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.equal(closedConfig.retired.length, 1, "案内は1つにまとめる");
  assert.match(closedConfig.retired[0], /v2 以前の設定（bp_max、\[bp_actual\]）が残っています/);
  assert.equal(closedConfig.context.limit, 600_000);

  // validate は進行中のサイクルの分だけを知らせる
  const validate = cli(directory, "validate", "--json");
  assert.equal(validate.status, 2);
  assert.match(validate.stderr, /002-next\/\.hikyaku\.config: .*v2 以前の設定（bp_max）が残っています/);
  assert.doesNotMatch(validate.stderr, /001-test\/\.hikyaku\.config/);

  // 作業は止める
  const directive = JSON.parse(succeeds(directory, "step", "next", "through", "002", "--json")).directive;
  assert.equal(directive.kind, "stop");
  assert.match(directive.message, /v2 以前の設定（bp_max）が残っています/);
  const reported = cli(directory, "step", "report", "through", "fit", "002", "--result", "done");
  assert.equal(reported.status, 1);
  assert.match(reported.stderr, /bp_max/);
  const synced = cli(directory, "external", "sync", "002", "--dry-run");
  assert.equal(synced.status, 1);
  assert.match(synced.stderr, /bp_max/);
  assert.equal(existsSync(join(directory, "docs/hikyaku/cycles/002-next/progress.jsonl")), false);

  // ルート設定の bp_max は全サイクルに効くので、読んだ時点で止める
  write(directory, ".hikyaku.config", `bp_max = 8\n${readFileSync(join(directory, ".hikyaku.config"), "utf8")}`);
  assert.equal(cli(directory, "cycle", "list").status, 1);
});

test("CLI: doctor は v2 の bp-guide/ が残っていることを知らせる", (t) => {
  const directory = workspace(t);
  const before = JSON.parse(cli(directory, "doctor", "--json").stdout);
  assert.ok(!before.checks.some((c: { name: string }) => c.name === "v2 以前の置き場"));
  write(directory, "docs/hikyaku/bp-guide/rules.toml", "levels = [1]\n");
  const after = JSON.parse(cli(directory, "doctor", "--json").stdout);
  const check = after.checks.find((c: { name: string }) => c.name === "v2 以前の置き場");
  assert.equal(check?.status, "warn");
  assert.match(check.detail, /v2 以前の設定（bp-guide）が残っています[\s\S]*先に v3 に更新して/);
});

test("CLI: context は instructions.md があればそのパスを示す", (t) => {
  const directory = workspace(t, true);
  const refs = (): string[] => JSON.parse(succeeds(directory, "context", "through", "001", "--json")).suggestions.map((s: { ref: string }) => s.ref);
  assert.ok(!refs().includes("instructions.md"));
  assert.doesNotMatch(succeeds(directory, "context", "through", "001"), /docs\/hikyaku\/instructions\.md/);

  write(directory, "docs/hikyaku/instructions.md", "- 確認は日本語で行う\n");
  const suggestion = JSON.parse(succeeds(directory, "context", "through", "001", "--json")).suggestions.find((s: { ref: string }) => s.ref === "instructions.md");
  assert.equal(suggestion.path, "docs/hikyaku/instructions.md");
  assert.match(succeeds(directory, "context", "through", "001"), /docs\/hikyaku\/instructions\.md/);
});

test("CLI: cycle status・cycle list は文書の有無から段階を導き、v3 の経路のサイクルは進め方を案内しない", (t) => {
  const directory = workspace(t, true);
  const cycleDirectory = "docs/hikyaku/cycles/001-test";
  const status = () => JSON.parse(succeeds(directory, "cycle", "status", "001", "--json"));
  const listed = () => JSON.parse(succeeds(directory, "cycle", "list", "--json")).cycles[0];

  assert.equal(status().phase, "planning");
  assert.equal(status().resumeAt, "planning/user-stories.md");
  assert.equal(status().suggestion, "/hikyaku:cycle 001-test");
  assert.match(succeeds(directory, "cycle", "status", "001"), /^cycle 001-test: planning[\s\S]*次に作る文書: planning\/user-stories\.md[\s\S]*再開: \/hikyaku:cycle 001-test/);

  write(directory, `${cycleDirectory}/planning/user-stories.md`);
  assert.equal(status().phase, "designing");
  assert.equal(listed().phase, "designing");
  write(directory, `${cycleDirectory}/design/design-delta.md`);
  assert.equal(status().phase, "building");
  assert.equal(status().resumeAt, null);
  assert.match(succeeds(directory, "cycle", "list"), /001-test +building/);

  // v3 の経路で設計を終えたサイクル（tasklist.md がある）
  write(directory, `${cycleDirectory}/tasklist.md`);
  const legacy = status();
  assert.equal(legacy.phase, "legacy");
  assert.doesNotMatch(legacy.suggestion, /\/hikyaku:/);
  assert.match(legacy.suggestion, /v3 で終えてください/);
  assert.equal(listed().phase, "legacy");
  assert.match(succeeds(directory, "cycle", "list"), /001-test +v3 の経路で進行中/);
  assert.match(succeeds(directory, "cycle", "status", "001"), /^cycle 001-test: v3 の経路で進行中/);

  rmSync(join(directory, cycleDirectory, "tasklist.md"));
  assert.equal(status().phase, "building");
  assert.match(succeeds(directory, "cycle", "list", "--active"), /001-test/);
});

test("CLI: cycle status は依存しているサイクルのうち終わっていないものを示し、終了したサイクルは再開を案内しない", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "cycle", "new", "next", "--depends", "001");
  const waiting = JSON.parse(succeeds(directory, "cycle", "status", "002", "--json"));
  assert.deepEqual(waiting.cycleDependencies, [{ cycle: "001", name: "001-test" }]);
  assert.match(succeeds(directory, "cycle", "status", "002"), /依存しているサイクルを待っています:\n +001-test/);

  succeeds(directory, "cycle", "close", "001", "--status", "abandoned");
  assert.deepEqual(JSON.parse(succeeds(directory, "cycle", "status", "002", "--json")).cycleDependencies, []);
  const closed = JSON.parse(succeeds(directory, "cycle", "status", "001", "--json"));
  assert.equal(closed.phase, "abandoned");
  assert.equal(closed.suggestion, "（このサイクルは終了しています）");
  assert.doesNotMatch(succeeds(directory, "cycle", "list", "--active"), /001-test/);
});

test("CLI: external はサイクルの issue だけを扱い、サイクルの PR だけが閉じる", (t) => {
  const directory = workspace(t, true);
  addTables(directory, '[external]\ntarget = "github"\ngithub_repo = "o/r"\n');
  // 参照が記録されていない・target が none・外部への参照でない値なら、PR に入れる行は空
  assert.equal(cycleRefLine("github", ""), "");
  assert.equal(cycleRefLine("none", "[#12](https://github.com/o/r/issues/12)"), "");
  assert.equal(cycleRefLine("github", "[設計メモ](docs/memo.md)"), "");

  succeeds(directory, "cycle", "link", "001", "--external", "https://github.com/o/r/issues/12");
  const linked = JSON.parse(succeeds(directory, "cycle", "list", "--json")).cycles[0].external;
  assert.equal(cycleRefLine("github", linked), "Closes #12", "Markdown リンクではなく素の番号で出す");
  assert.equal(cli(directory, "external", "ref", "through", "001").status, 1, "external ref は無くなった");

  // origin が GitHub でなければ、サイクルの在り処はリポジトリ相対パスにする（github_repo からは作らない）
  const local = JSON.parse(succeeds(directory, "external", "sync", "001", "--dry-run", "--json"));
  assert.equal(local.applied, false);
  assert.match(local.projection.body, /\*\*サイクル\*\*: docs\/hikyaku\/cycles\/001-test$/m);
  assert.doesNotMatch(local.projection.body, /## ビルド/, "ビルドの一覧は載せない");
  assert.doesNotMatch(local.projection.body, /次回の同期/, "同期し続けるビューのようには書かない");

  // 起票先（github_repo）が別のリポジトリでも、リンクはサイクルのファイルがある origin を指す
  const remote = spawnSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], { cwd: directory, env: testEnvironment() });
  assert.equal(remote.status, 0);
  const dry = JSON.parse(succeeds(directory, "external", "sync", "001", "--dry-run", "--json"));
  assert.match(dry.projection.body, /https:\/\/github\.com\/acme\/app\/tree\/.*\/docs\/hikyaku\/cycles\/001-test/);
  assert.doesNotMatch(dry.projection.body, /github\.com\/o\/r/);

  assert.equal(cli(directory, "external", "sync", "asana", "001").status, 1);
});

test("CLI: Asana の設定は、先に v3 に更新するよう案内して止まる", (t) => {
  const directory = workspace(t, true);
  const root = readFileSync(join(directory, ".hikyaku.config"), "utf8");
  addTables(directory, '[external]\ntarget = "asana"\n');
  const result = cli(directory, "config", "001");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v2 以前の設定（\[external\] target = "asana"）が残っています/);
  assert.match(result.stderr, /先に v3 に更新して/);

  // --external の値としての asana は、使えない値として止まる
  write(directory, ".hikyaku.config", root);
  const created = cli(directory, "cycle", "new", "other", "--external", "asana", "--dry-run");
  assert.equal(created.status, 1);
  assert.match(created.stderr, /--external の値が不正です: asana/);
});

test("github: リモートの URL から owner/repo を取り出し、GitHub 以外は undefined", () => {
  assert.equal(githubRepositoryOf("https://github.com/acme/app.git"), "acme/app");
  assert.equal(githubRepositoryOf("https://x-access-token:t@github.com/acme/app"), "acme/app");
  assert.equal(githubRepositoryOf("git@github.com:acme/app.git"), "acme/app");
  assert.equal(githubRepositoryOf("ssh://git@github.com/acme/app.git"), "acme/app");
  assert.equal(githubRepositoryOf("https://gitlab.com/acme/app.git"), undefined);
  assert.equal(githubRepositoryOf("http://127.0.0.1:8080/git/acme/app"), undefined);
  assert.equal(githubRepositoryOf(undefined), undefined);
});

test("CLI: 進行中のサイクルの設定に残った v2 以前の設定は、external と手順でも止まる", (t) => {
  const directory = workspace(t, true);
  addTables(directory, '[external]\ntarget = "github"\n');
  const cycleConfig = "docs/hikyaku/cycles/001-test/.hikyaku.config";

  // ルートの github に戻って起票しない
  write(directory, cycleConfig, '[external]\ntarget = "asana"\n');
  for (const args of [["external", "sync", "001", "--dry-run"]]) {
    const result = cli(directory, ...args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /v2 以前の設定（\[external\] target = "asana"）が残っています/, args.join(" "));
  }

  // v2 以前の設定は、読み飛ばさずに、先に v3 に更新するよう案内して止める
  write(directory, cycleConfig, "bp_max = 8\n");
  const synced = cli(directory, "external", "sync", "001", "--dry-run");
  assert.equal(synced.status, 1);
  assert.match(synced.stderr, /v2 以前の設定（bp_max）が残っています/);
  const directive = JSON.parse(succeeds(directory, "step", "next", "through", "001", "--json")).directive;
  assert.equal(directive.kind, "stop");
  assert.match(directive.message, /v2 以前の設定（bp_max）が残っています/);
  // 読むだけの操作は止めない
  assert.equal(cli(directory, "cycle", "status", "001").status, 0);
});
