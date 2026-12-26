import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addTables, cli, snapshot, succeeds, workspace, write } from "./helpers.mts";

test("設定: ルート・サイクルの優先順でマージし、未上書きキーを保持する", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"
base_branch = "develop"
security_review = "on"
ask = ["branch.prefix", "pr.title"]
[context]
limit = 500000
[branch]
prefix = "root"
separator = "/"
[pr]
auto_ready = false
[external]
target = "github"
github_repo = "example/repo"
`);
  const cycleConfig = "docs/hikyaku/cycles/001-test/.hikyaku.config";
  write(directory, cycleConfig, `security_review = "off"\n[branch]\nprefix = "cycle"\n[pr]\nreviewers = ["alice"]\n[external]\ntarget = "none"\n`);
  const config = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.equal(config.baseBranch, "develop");
  assert.equal(config.securityReview, "off");
  assert.deepEqual(config.context, { limit: 500_000 });
  assert.deepEqual(config.branch, { prefix: "cycle", separator: "/" });
  assert.deepEqual([config.pr.autoReady, config.pr.reviewers], [false, ["alice"]]);
  assert.deepEqual(config.external, { target: "none", githubRepo: "example/repo" });
  assert.deepEqual(config.askAtCreate, ["pr.title"]);
  assert.deepEqual(config.sources, [join(directory, ".hikyaku.config"), join(directory, cycleConfig)]);
  assert.deepEqual(config.ignored, []);

  const root = JSON.parse(succeeds(directory, "config", "--no-cycle", "--json"));
  assert.deepEqual([root.securityReview, root.branch.prefix, root.external.target], ["on", "root", "github"]);
});

test("設定: 既定は security_review = recommended で、プロファイルとゲートの設定は解決結果に無い", (t) => {
  const directory = workspace(t, true);
  const config = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.equal(config.securityReview, "recommended");
  for (const key of ["profile", "gates", "reviews", "review", "dataIntegrity", "consent", "metrics"]) assert.equal(key in config, false, key);
  assert.deepEqual(config.agents, {});
  const text = succeeds(directory, "config", "001");
  assert.match(text, /設定では外せません/);
  assert.match(text, /G1 +要件の合意 +必ず/);

  // --profile は無い（cycle new も config も、不明なオプションとして拒む）
  const before = snapshot(directory);
  const created = cli(directory, "cycle", "new", "other", "--profile", "express");
  assert.equal(created.status, 1);
  assert.match(created.stderr, /不明なオプションです: --profile/);
  assert.match(cli(directory, "config", "001", "--profile", "express").stderr, /不明なオプションです: --profile/);
  assert.deepEqual(snapshot(directory), before);
});

test("設定: 廃止した設定は、ルートでもサイクルでも止めずに読み飛ばして警告し、ルートの分は config migrate で消せる", (t) => {
  const directory = workspace(t, true);
  const rootPath = join(directory, ".hikyaku.config");
  const cyclePath = join(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config");
  const retiredRoot = `profile = "express"
plan_gate = false
code_review = true
user_stories_gate = false
test_spec_review = false
security_review = "on"
[review]
provider = "codex"
max_rounds = 5
[review.security]
triggers = "決済"
[context]
limit = "400k"
merge_ratio = "50%"
[agents]
cycle_scanner = "haiku"
build_limit = 4
[pr]
reviewers_skip = ["init", "build", "patch"]
[data_integrity]
release_branches = ["release/*"]
[consent]
deferred = true
[metrics]
enabled = true
[conductor]
max_turns = 3
`;
  write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n${retiredRoot}`);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", 'profile = "thorough"\narchitecture_gate = true\n[review]\nmax_rounds = 9\n[data_integrity]\nrelease_branches = ["feature/*"]\n[context]\nestimate_ratio = 0.8\n');

  const loaded = cli(directory, "config", "001", "--json");
  assert.equal(loaded.status, 0, loaded.stderr);
  const config = JSON.parse(loaded.stdout);
  // 残っているキーは効き、廃止したキーは解決結果に現れない
  assert.equal(config.securityReview, "on");
  assert.deepEqual(config.context, { limit: 400_000 });
  assert.deepEqual(config.agents, { buildLimit: 4 });
  assert.deepEqual(config.pr.reviewersSkip, ["init", "patch"]);
  assert.equal(config.security.triggers, "決済");
  for (const key of ["profile", "gates", "reviews", "review"]) assert.equal(key in config, false, key);
  const ignored: string[] = config.ignored;
  for (const name of ["profile", "plan_gate", "code_review", "user_stories_gate", "test_spec_review", "[review] provider / max_rounds", "[context] merge_ratio", "[agents] cycle_scanner", "[data_integrity] release_branches", "[consent] deferred", "[metrics] enabled", "[conductor] max_turns"]) {
    assert.ok(ignored.includes(`${rootPath}: ${name}`), `${name}\n${ignored.join("\n")}`);
  }
  assert.ok(ignored.some((entry) => entry.startsWith(`${rootPath}: [pr] reviewers_skip`) && entry.includes('"build"')), ignored.join("\n"));
  for (const name of ["profile", "architecture_gate", "[review] max_rounds", "[data_integrity] release_branches", "[context] estimate_ratio"]) {
    assert.ok(ignored.includes(`${cyclePath}: ${name}`), `${name}\n${ignored.join("\n")}`);
  }
  assert.match(loaded.stderr, /profile は廃止したので効きません/);
  assert.match(loaded.stderr, /hikyaku config migrate/);
  // 手順も止まらない
  assert.notEqual(JSON.parse(succeeds(directory, "step", "next", "through", "001", "--json")).directive.kind, "stop");

  // validate は警告にとどめる（終了コード 0）
  const validated = cli(directory, "config", "validate", "--json");
  assert.equal(validated.status, 0, validated.stderr);
  const report = JSON.parse(validated.stdout);
  assert.equal(report.errors, 0);
  for (const file of report.files) {
    assert.ok(file.problems.length > 0, file.path);
    for (const problem of file.problems) assert.deepEqual([problem.kind, problem.severity], ["ignored", "warning"], problem.message);
  }
  assert.equal(report.warnings, ignored.length);

  // migrate はルートの設定だけを書き換え、残っているキーは変えない
  const dry = snapshot(directory);
  assert.equal(JSON.parse(succeeds(directory, "config", "migrate", "--dry-run", "--json")).written, false);
  assert.deepEqual(snapshot(directory), dry);
  const migrated = JSON.parse(succeeds(directory, "config", "migrate", "--json"));
  assert.equal(migrated.written, true);
  const content = readFileSync(rootPath, "utf8");
  for (const gone of ["profile", "plan_gate", "user_stories_gate", "test_spec_review", "provider", "merge_ratio", "cycle_scanner", "data_integrity", "consent", "metrics", "conductor", '"build"']) {
    assert.equal(content.includes(gone), false, `${gone}\n${content}`);
  }
  const after = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.deepEqual(after.ignored.filter((entry: string) => entry.startsWith(`${rootPath}:`)), []);
  assert.equal(after.ignored.filter((entry: string) => entry.startsWith(`${cyclePath}:`)).length, 5, "サイクルの設定は書き換えない");
  assert.deepEqual(
    [after.securityReview, after.context, after.agents, after.pr.reviewersSkip, after.security.triggers],
    [config.securityReview, config.context, config.agents, config.pr.reviewersSkip, config.security.triggers],
  );
  assert.equal(JSON.parse(succeeds(directory, "config", "migrate", "--json")).changed, false);
});

test("設定: サイクルを省いた表示は選択済みのサイクルだけを使い、作業の選択は厳密に解決する", (t) => {
  const empty = workspace(t);
  assert.equal(JSON.parse(succeeds(empty, "config", "--json")).cycle, undefined);
  const missing = cli(empty, "config", "--require-cycle", "--json");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /サイクルがまだありません/);
  const directory = workspace(t, true);
  const config = (...args: string[]) => JSON.parse(succeeds(directory, "config", ...args, "--json"));
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", '[context]\nlimit = "500k"\n');
  assert.equal(config().cycle, undefined, "1件だけでも設定表示はサイクルを選ばない");
  assert.equal(config().context.limit, 600_000);
  assert.equal(config("--require-cycle").cycleSource, "single-active");
  assert.equal(config("--require-cycle").context.limit, 500_000);
  assert.equal(JSON.parse(succeeds(directory, "context", "through", "--json")).cycle, "001-test", "作業では唯一の active を引き続き使う");

  succeeds(directory, "cycle", "new", "other");
  write(directory, "docs/hikyaku/cycles/002-other/.hikyaku.config", '[context]\nlimit = "900k"\n');
  assert.equal(config().cycle, undefined, "複数 active でも設定表示は止まらない");
  const ambiguous = cli(directory, "config", "--require-cycle", "--json");
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /対象サイクルを決められません/);
  const guessed = cli(directory, "context", "through");
  assert.equal(guessed.status, 1, "作業で曖昧なサイクルは推測しない");
  assert.match(guessed.stderr, /対象サイクルを決められません/);
  succeeds(directory, "cycle", "use", "002");
  assert.equal(config().context.limit, 900_000, "通常表示は栞のサイクルを使う");
  const rootOnly = config("--no-cycle");
  assert.equal(rootOnly.cycle, undefined, "--no-cycle は栞のサイクルも参照しない");
  assert.equal(rootOnly.context.limit, 600_000);
  assert.deepEqual(rootOnly.sources, [join(directory, ".hikyaku.config")]);
  assert.equal(cli(directory, "config", "--require-cycle", "--no-cycle").status, 1);
  assert.equal(config("--require-cycle", "002").cycleSource, "explicit", "真偽値フラグは後続サイクルを消費しない");
  assert.equal(config("001").context.limit, 500_000, "明示したサイクルを栞より優先する");
  assert.equal(cli(directory, "config", "missing").status, 1);
});

test("設定: ブランチを栞より優先し、--no-cycle は両方を参照しない", (t) => {
  const directory = workspace(t, true);
  succeeds(directory, "cycle", "new", "other");
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "[context]\nlimit = '500k'\n");
  succeeds(directory, "cycle", "use", "002");
  write(directory, ".git/HEAD", "ref: refs/heads/hikyaku/001-test/through\n");
  const config = JSON.parse(succeeds(directory, "config", "--json"));
  assert.equal(config.cycle, "001-test");
  assert.equal(config.cycleSource, "branch");
  assert.equal(config.context.limit, 500_000);
  assert.equal(JSON.parse(succeeds(directory, "config", "--no-cycle", "--json")).context.limit, 600_000);
  assert.equal(JSON.parse(succeeds(directory, "context", "through", "--json")).cycle, "001-test", "作業もブランチのサイクルを使う");

  write(directory, ".git/HEAD", "ref: refs/heads/main\n");
  succeeds(directory, "cycle", "close", "002", "--summary", "test");
  assert.equal(JSON.parse(succeeds(directory, "config", "--json")).cycle, undefined, "closed の栞は参照しない");
});

for (const content of [
  'hikyaku_root = "other"',
  'ask = ["pr.title"]',
]) {
  test(`設定: サイクル側の禁止キー ${content.split(" =")[0]} を拒否する`, (t) => {
    const directory = workspace(t, true);
    write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", content);
    const result = cli(directory, "config", "001", "--json");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /サイクル設定/);
  });
}

test("設定: ワークスペース直下に残った旧配置の設定を黙って無視しない", (t) => {
  const directory = workspace(t);
  write(directory, "docs/hikyaku/.hikyaku.config", "base_branch = \"develop\"\n");
  const result = cli(directory, "config", "--json");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /読み込まれません/);
});

test("設定: 不正な型・範囲外の値を既定値に落とさずエラーにする", (t) => {
  const directory = workspace(t);
  for (const content of ['security_review = "typo"', "security_review = true", '[pr]\nauto_ready = "false"', '[pr]\nreviewers_skip = "init"', '[context]\nlimit = "big"', "[agents]\nbuild_limit = 0", '[external]\ntarget = "jira"']) {
    write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n${content}\n`);
    const result = cli(directory, "config", "--json");
    assert.equal(result.status, 1, content);
    assert.match(result.stderr, /error:/);
  }
});

test("設定: [areas] dormant_days は既定 180、サイクル設定で上書きでき、正の整数でなければエラー", (t) => {
  const directory = workspace(t, true);
  const defaults = JSON.parse(succeeds(directory, "config", "--json"));
  assert.deepEqual(defaults.areas, { dormantDays: 180 });

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[areas]\ndormant_days = 90\n');
  assert.equal(JSON.parse(succeeds(directory, "config", "--json")).areas.dormantDays, 90);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "[areas]\ndormant_days = 30\n");
  const cycle = JSON.parse(succeeds(directory, "config", "001", "--json"));
  assert.equal(cycle.areas.dormantDays, 30);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "");

  const invalid: [string, string, string][] = [["areas", "dormant_days", "0"], ["areas", "dormant_days", '"180"'], ["areas", "dormant_days", "-1"], ["areas", "dormant_days", "1.5"]];
  for (const [table, key, value] of invalid) {
    write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n[${table}]\n${key} = ${value}\n`);
    const result = cli(directory, "config", "--json");
    assert.notEqual(result.status, 0, `${key} = ${value}`);
    assert.match(result.stderr, new RegExp(key));
  }
});

test("設定: [context] の limit は整数か、k / m の単位を付けた文字列で書ける", (t) => {
  const directory = workspace(t, true);
  for (const [value, tokens] of [['"0.4m"', 400_000], ['"250k"', 250_000], ["300000", 300_000]] as const) {
    write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n[context]\nlimit = ${value}\n`);
    assert.deepEqual(JSON.parse(succeeds(directory, "config", "--json")).context, { limit: tokens }, value);
  }

  for (const value of ['"500"', '"500x"', "0", '"0k"', '"1.5"', "-1"]) {
    write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n[context]\nlimit = ${value}\n`);
    const result = cli(directory, "config", "--json");
    if (value === '"500"') {
      assert.equal(result.status, 0, "単位の無い文字列は整数と同じ");
      continue;
    }
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, /\[context\]\.limit はトークン数で指定してください/);
  }
});

test("設定: v3 で廃止した [context] の目安と帯のキーは、移行先を示して止める", (t) => {
  const directory = workspace(t);
  for (const key of ["split_above", "merge_below", "approval", "implement", "review"]) {
    write(directory, ".hikyaku.config", `hikyaku_root = "docs/hikyaku"\n[context]\n${key} = "300k"\n`);
    const result = cli(directory, "config", "--json");
    assert.equal(result.status, 1, key);
    assert.match(result.stderr, new RegExp(`\\[context\\] ${key} は v3 で廃止しました`));
    assert.match(result.stderr, /limit/);
  }
});

test("設定: v3 で廃止した bp_max と [bp_actual] は、移行先を示して止める", (t) => {
  const directory = workspace(t);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\nbp_max = 8\n');
  let result = cli(directory, "config", "--json");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /bp_max は v3 で廃止/);
  assert.match(result.stderr, /\[context\] limit/);

  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[bp_actual]\nexclude = []\n');
  result = cli(directory, "config", "--json");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[diff\] に改名/);

  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "bp_max = 8\n");
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n');
  assert.equal(JSON.parse(succeeds(directory, "config", "--json")).context.limit, 600_000, "サイクルを選ばない表示は、サイクル設定の廃止キーで止まらない");
});

const ROOT = 'hikyaku_root = "docs/hikyaku"\n';
const APP = '[app]\nexposure = "internal"\ndata = "none"\nimpact = "low"\n';

test("設定: ルート設定の [app]・[[app.areas]]・[boundaries] を読み、表示する", (t) => {
  const directory = workspace(t);
  write(directory, ".hikyaku.config", `${ROOT}${APP}[[app.areas]]\nname = "auth"\npaths = ["src/auth/**"]\nimpact = "high"\n[boundaries]\nexternal = ["api/**"]\ninternal = ["src/lib/**"]\n`);
  const config = JSON.parse(succeeds(directory, "config", "--json"));
  assert.deepEqual(config.app, {
    axes: { exposure: "internal", data: "none", impact: "low" },
    areas: [{ name: "auth", paths: ["src/auth/**"], impact: "high" }],
  });
  assert.deepEqual(config.boundaries, { external: ["api/**"], internal: ["src/lib/**"] });

  const text = succeeds(directory, "config");
  assert.match(text, /internal \/ none \/ low/);
  assert.match(text, /害「中」まで/);
  assert.match(text, /重い領域 auth\s+src\/auth\/\*\*（impact=high）/);
  assert.match(text, /external\s+api\/\*\*/);
  assert.match(text, /この版では検査と表示だけで、ゲートの判定にはまだ使わない/);
});

test("設定: 廃止した [app] merge_gate は読み飛ばして警告し、config migrate で消せる", (t) => {
  const directory = workspace(t);
  write(directory, ".hikyaku.config", `${ROOT}${APP}merge_gate = "user"\n`);
  const config = JSON.parse(succeeds(directory, "config", "--json"));
  assert.deepEqual(config.app.axes, { exposure: "internal", data: "none", impact: "low" });
  assert.ok((config.ignored as string[]).some((entry) => entry.endsWith("[app] merge_gate")), config.ignored.join("\n"));
  succeeds(directory, "config", "migrate");
  assert.doesNotMatch(readFileSync(join(directory, ".hikyaku.config"), "utf8"), /merge_gate/);
});

test("設定: 宣言が無ければ app は無く、boundaries は空で、「宣言なし（上限を設けない）」と出す", (t) => {
  const directory = workspace(t);
  const config = JSON.parse(succeeds(directory, "config", "--json"));
  assert.equal("app" in config, false);
  assert.deepEqual(config.boundaries, { external: [], internal: [] });
  assert.match(succeeds(directory, "config"), /宣言なし（上限を設けない）/);
});

test("設定: [app]・[[app.areas]]・[boundaries] の欠け・不正な値・知らないキー・名前の重複はエラー", (t) => {
  const directory = workspace(t);
  const area = (body: string) => `${APP}[[app.areas]]\n${body}\n`;
  for (const [body, pattern] of [
    ['[app]\nexposure = "public"\ndata = "none"\n', /exposure・data・impact/],
    ['[app]\nexposure = "world"\ndata = "none"\nimpact = "low"\n', /exposure の値が不正/],
    ['[app]\nexposure = "public"\ndata = "none"\nimpact = "low"\nceiling = "高"\n', /指定できないキーです: ceiling/],
    [area('name = "auth"\npaths = ["src/auth/**"]\ndata = "secret"'), /data の値が不正/],
    [area('name = "auth"\npaths = ["a/**"]\n[[app.areas]]\nname = "auth"\npaths = ["b/**"]'), /name が重複しています: auth/],
    [area('name = "auth"\npaths = []'), /paths が空/],
    [area('name = "auth"'), /paths がありません/],
    [area('paths = ["a/**"]'), /name がありません/],
    [area('name = "auth"\npaths = ["a/**"]\nowner = "x"'), /指定できないキーです: owner/],
    ['[boundaries]\nexternal = "api/**"\n', /external/],
    ["[boundaries]\ninternal = [1]\n", /internal/],
    ['[boundaries]\npublic = ["a"]\n', /指定できないキーです: public/],
  ] as const) {
    write(directory, ".hikyaku.config", `${ROOT}${body}`);
    const result = cli(directory, "config", "--json");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, pattern, body);
  }
});

test("設定: サイクル設定に [app]・[boundaries] があるとエラー", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", `${ROOT}${APP}`);
  const cycleConfig = "docs/hikyaku/cycles/001-test/.hikyaku.config";
  for (const [body, key] of [['[app]\nimpact = "low"\n', "app"], ['[boundaries]\nexternal = ["x"]\n', "boundaries"]] as const) {
    write(directory, cycleConfig, body);
    const result = cli(directory, "config", "001", "--json");
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, new RegExp(`\\[${key}\\] はサイクル設定では指定できません`));
    assert.ok(result.stderr.includes(cycleConfig), result.stderr);
  }
});

test("設定: ルート直下・[branch]・[pr] などの知らないキーは、近いキーを添えて止める", (t) => {
  const directory = workspace(t);
  const cases: [string, RegExp, RegExp | undefined][] = [
    ['hikyaku_root = "docs/hikyaku"\nbase_branc = "main"\n', /トップレベルに指定できないキーです: base_branc/, /もしかして: base_branch/],
    ['hikyaku_root = "docs/hikyaku"\nsecurity-review = "on"\n', /トップレベルに指定できないキーです: security-review/, /もしかして: security_review/],
    ['hikyaku_root = "docs/hikyaku"\n[branch]\npreffix = "x"\n', /\[branch\] に指定できないキーです: preffix/, /もしかして: prefix/],
    ['hikyaku_root = "docs/hikyaku"\n[pr]\nreviewer = ["alice"]\n', /\[pr\] に指定できないキーです: reviewer/, /もしかして: reviewers/],
    ['hikyaku_root = "docs/hikyaku"\n[pr]\nauto-ready = false\n', /指定できないキーです: auto-ready/, /もしかして: auto_ready/],
    ['hikyaku_root = "docs/hikyaku"\n[session]\nname = "x"\n', /\[session\] に指定できないキーです: name/, undefined],
    ['hikyaku_root = "docs/hikyaku"\n[contxt]\nlimit = 1\n', /トップレベルに指定できないキーです: contxt/, /もしかして: context/],
    ['hikyaku_root = "docs/hikyaku"\n[diff]\nexcludes = ["a"]\n', /\[diff\] に指定できないキーです: excludes/, /もしかして: exclude/],
    ['hikyaku_root = "docs/hikyaku"\n[pr]\nauto_ready = "on"\n', /\[pr\]\.auto_ready は true \/ false/, undefined],
    ['hikyaku_root = "docs/hikyaku"\n[branch]\nprefix = 1\n', /\[branch\]\.prefix は文字列で指定してください/, undefined],
  ];
  for (const [content, message, hint] of cases) {
    write(directory, ".hikyaku.config", content);
    const result = cli(directory, "config", "--json");
    assert.equal(result.status, 1, content);
    assert.match(result.stderr, message);
    assert.match(result.stderr, /\.hikyaku\.config: /, "どの設定ファイルかを示す");
    if (hint !== undefined) assert.match(result.stderr, hint);
    assert.match(result.stderr, /hikyaku config validate/);
  }
});

test("設定: サイクル設定の知らないキーは、進行中なら止め、閉じたサイクルなら読み飛ばす", (t) => {
  const directory = workspace(t, true);
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", '[pr]\ntitel = "x"\n');
  const active = cli(directory, "config", "001", "--json");
  assert.equal(active.status, 1);
  assert.match(active.stderr, /001-test\/\.hikyaku\.config: \[pr\] に指定できないキーです: titel/);
  assert.match(active.stderr, /もしかして: title/);

  closeCycle(directory);
  const read = cli(directory, "cycle", "status", "001", "--json");
  assert.equal(read.status, 0, read.stderr);
});

test("config validate: ルートとサイクルの設定の問題をまとめて示し、閉じたサイクルは警告にとどめる", (t) => {
  const directory = workspace(t, true);
  assert.match(succeeds(directory, "config", "validate"), /問題はありません/);

  write(
    directory,
    ".hikyaku.config",
    'hikyaku_root = "docs/hikyaku"\nbase_branc = "main"\nbp_max = 8\n[pr]\nreviewer = ["alice"]\nauto_ready = "yes"\n[consent]\ndeferred = true\n',
  );
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", 'ask = ["pr.title"]\n[pr]\ntitel = "x"\n');
  const result = cli(directory, "config", "validate", "--json");
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  const [root, cycle] = report.files;
  assert.equal(root.scope, "root");
  assert.deepEqual(
    root.problems.map((problem: { kind: string }) => problem.kind).sort(),
    ["ignored", "invalid", "retired", "unknown", "unknown"],
  );
  assert.deepEqual(
    root.problems.filter((problem: { severity: string }) => problem.severity === "warning").map((problem: { kind: string }) => problem.kind),
    ["ignored"],
    "廃止して読み飛ばす設定だけが警告",
  );
  assert.ok(root.problems.some((problem: { hint?: string }) => problem.hint?.includes("もしかして: base_branch")));
  assert.ok(root.problems.some((problem: { hint?: string }) => problem.hint?.includes("もしかして: reviewers")));
  assert.ok(root.problems.every((problem: { message: string }) => !problem.message.includes(".hikyaku.config:")), "パスはファイルごとに示す");
  assert.equal(cycle.cycle, "001-test");
  assert.deepEqual(cycle.problems.map((problem: { kind: string; severity: string }) => [problem.kind, problem.severity]), [
    ["placement", "error"],
    ["unknown", "error"],
  ]);
  assert.equal(report.errors, 6);
  assert.equal(report.warnings, 1);

  // 閉じたサイクルでも、書けない場所のキーは読み込みを止めるのでエラー
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n');
  closeCycle(directory);
  const placement = cli(directory, "config", "validate");
  assert.equal(placement.status, 2, placement.stderr);
  assert.match(placement.stdout, /エラー 1 件・警告 1 件/);
  assert.equal(cli(directory, "cycle", "status", "001", "--json").status, 1, "書けない場所のキーは cycle status も止める");

  // 知らないキーと廃止キーだけなら警告にとどめ、終了コードは 0（読み込みもそれらを読み飛ばす）
  write(directory, "docs/hikyaku/cycles/001-test/.hikyaku.config", "bp_max = 8\n[pr]\ntitel = \"x\"\n");
  const closed = cli(directory, "config", "validate");
  assert.equal(closed.status, 0, closed.stderr);
  assert.match(closed.stdout, /! .*001-test.*closed/);
  assert.match(closed.stdout, /警告にとどめます/);
  assert.match(closed.stdout, /エラー 0 件・警告 2 件/);
  assert.equal(cli(directory, "cycle", "status", "001", "--json").status, 0);
});

test("config validate: キー同士の関係の問題は、読み込んで確かめる", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[app]\nexposure = "public"\ndata = "none"\n');
  const result = cli(directory, "config", "validate", "--json");
  assert.equal(result.status, 2);
  const [root] = JSON.parse(result.stdout).files;
  assert.deepEqual(root.problems.map((problem: { kind: string }) => problem.kind), ["load"]);
  assert.match(root.problems[0].message, /exposure・data・impact/);
});

function closeCycle(directory: string): void {
  const path = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(path, readFileSync(path, "utf8").replace(/\| active \|/, "| closed |"));
}

test("config validate: 同じテーブルを2回書いた設定を問題として示す", (t) => {
  const directory = workspace(t, true);
  write(directory, ".hikyaku.config", 'hikyaku_root = "docs/hikyaku"\n[context]\nlimit = "600k"\n[context]\nlimit = "500k"\n');
  const result = cli(directory, "config", "validate");
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /テーブルが重複しています: \[context\]/);
});

test("設定: [user] engineer = false はゲートを外さず、ユーザーに示す手順に平易な言葉の案内を足す", (t) => {
  const directory = workspace(t, true);
  const stories = "docs/hikyaku/cycles/001-test/planning/user-stories.md";
  write(directory, stories, "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n");
  write(directory, ".git/HEAD", "ref: refs/heads/hikyaku/001-test/through\n");
  succeeds(directory, "step", "report", "through", "stories", "001", "--result", "done");
  const gate = () => JSON.parse(succeeds(directory, "step", "next", "through", "001", "--json")).directive;
  const plain = /エンジニアではないと宣言/;
  const engineer = gate();
  assert.deepEqual([engineer.step, engineer.approval], ["G1", "consent"]);
  assert.equal((engineer.notices as string[]).some((notice) => plain.test(notice)), false);

  addTables(directory, "[user]\nengineer = false\n");
  assert.equal(JSON.parse(succeeds(directory, "config", "001", "--json")).user.engineer, false);
  const user = gate();
  assert.deepEqual([user.step, user.approval], ["G1", "consent"], "ゲートは外れない");
  assert.ok((user.notices as string[]).some((notice) => plain.test(notice)), JSON.stringify(user.notices));
});
