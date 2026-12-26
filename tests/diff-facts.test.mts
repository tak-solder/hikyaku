import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  collectMarkerFacts,
  declarationConfigChanges,
  parseUnifiedDiff,
  renderFactsPr,
  unquoteCPath,
  type DiffFacts,
  type FileHunks,
} from "../scripts/lib/diff-facts.mts";
import {
  DEFAULT_ASSERTION_MARKERS,
  DEFAULT_DIFF_EXCLUDE,
  DEFAULT_DIFF_TESTS,
  DEFAULT_SKIP_MARKERS,
  DEFAULT_TEST_DECLARATIONS,
  findMarker,
  type DiffPatterns,
} from "../scripts/lib/diff-stats.mts";
import { cli, succeeds, testEnvironment, workspace, write } from "./helpers.mts";

const PATTERNS: DiffPatterns = {
  exclude: DEFAULT_DIFF_EXCLUDE,
  tests: DEFAULT_DIFF_TESTS,
  testDeclarations: DEFAULT_TEST_DECLARATIONS,
  skipMarkers: DEFAULT_SKIP_MARKERS,
  assertionMarkers: DEFAULT_ASSERTION_MARKERS,
};

function hunks(path: string, lines: [side: "-" | "+", line: number, text: string][]): FileHunks[] {
  return [{ path, lines: lines.map(([side, line, text]) => ({ side, line, text })) }];
}

// ---------------------------------------------------------------------------
// 印の照合

test("findMarker: 識別子の文字で始まる印は、直前が識別子の文字でない位置だけ数える", () => {
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, "  form.submit(data);"), undefined);
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, "  const v = latest(items);"), undefined);
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, 'it("adds", () => {'), "it(");
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, '  t.test("x", ...)'), "test(");
});

test("findMarker: 正規表現リテラルの .test( と require.resolve( は印として数えない", () => {
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, "  if (/foo/.test(name)) {"), undefined);
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, "  if (/foo/i.test(name)) {"), undefined);
  assert.equal(findMarker(DEFAULT_ASSERTION_MARKERS, '  const p = require.resolve("x");'), undefined);
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, '  t.test("x", ...)'), "test(");
});

test("unquoteCPath: git の C 形式の引用を戻す", () => {
  assert.equal(unquoteCPath('"a/x\\"y.test.ts"'), 'a/x"y.test.ts');
  assert.equal(unquoteCPath('"a/x\\\\y\\tz.ts"'), "a/x\\y\tz.ts");
  assert.equal(unquoteCPath('"a/\\346\\227\\245.ts"'), "a/日.ts");
});

test("findMarker: 記号で始まる印は直前の文字を問わない部分文字列", () => {
  assert.equal(findMarker(DEFAULT_SKIP_MARKERS, '  it.skip("slow", () => {'), ".skip(");
  assert.equal(findMarker(DEFAULT_SKIP_MARKERS, '  xit "sends mail" do'), 'xit "');
  assert.equal(findMarker(DEFAULT_TEST_DECLARATIONS, '  xit "sends mail" do'), undefined);
});

test("readDiffPatterns: 印の3キーは既定に追加され、exclude と tests は置き換え", (t) => {
  const directory = workspace(t);
  const path = join(directory, ".hikyaku.config");
  writeFileSync(
    path,
    `${readFileSync(path, "utf8")}\n[diff]\ntest_declarations = ["scenario("]\nskip_markers = ["@Skip"]\nassertion_markers = ["check("]\ntests = ["checks/**"]\nexclude = ["gen/**"]\n`,
  );
  const { diff } = JSON.parse(succeeds(directory, "config", "--json")) as { diff: DiffPatterns };
  assert.deepEqual(diff.testDeclarations, [...DEFAULT_TEST_DECLARATIONS, "scenario("]);
  assert.deepEqual(diff.skipMarkers, [...DEFAULT_SKIP_MARKERS, "@Skip"]);
  assert.deepEqual(diff.assertionMarkers, [...DEFAULT_ASSERTION_MARKERS, "check("]);
  assert.deepEqual(diff.tests, ["checks/**"]);
  assert.deepEqual(diff.exclude, ["gen/**"]);
});

// ---------------------------------------------------------------------------
// parseUnifiedDiff

test("parseUnifiedDiff: -U0 の hunk から行番号付きの - 行と + 行を取り出す", () => {
  const diff = [
    "diff --git a/tests/a.test.ts b/tests/a.test.ts",
    "index 1..2 100644",
    "--- a/tests/a.test.ts",
    "+++ b/tests/a.test.ts",
    "@@ -10,2 +10,0 @@ describe",
    '-it("a", ...)',
    "-  expect(x).toBe(1);",
    "@@ -20,0 +18,1 @@",
    "+  expect(x).toBe(2);",
    "",
  ].join("\n");
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file?.path, "tests/a.test.ts");
  assert.deepEqual(file?.lines.map((line) => [line.side, line.line, line.text]), [
    ["-", 10, 'it("a", ...)'],
    ["-", 11, "  expect(x).toBe(1);"],
    ["+", 18, "  expect(x).toBe(2);"],
  ]);
});

test("parseUnifiedDiff: リネームとバイナリと空の hunk", () => {
  const diff = [
    "diff --git a/tests/old.test.ts b/src/old.ts",
    "similarity index 100%",
    "rename from tests/old.test.ts",
    "rename to src/old.ts",
    "diff --git a/img.png b/img.png",
    "index 1..2 100644",
    "Binary files a/img.png and b/img.png differ",
    "",
  ].join("\n");
  const files = parseUnifiedDiff(diff);
  assert.deepEqual(files[0], { path: "src/old.ts", from: "tests/old.test.ts", lines: [] });
  assert.equal(files.length, 1, "パスの取れないバイナリは一覧から外れても印の照合には影響しない");
});

test("parseUnifiedDiff: 件数省略のヘッダ・改行なしの印・引用符付きパス", () => {
  const diff = [
    'diff --git "a/tests/a b.test.ts" "b/tests/a b.test.ts"',
    '--- "a/tests/a b.test.ts"\t',
    '+++ "b/tests/a b.test.ts"\t',
    "@@ -10 +10 @@",
    "-  expect(x).toBe(1);",
    "\\ No newline at end of file",
    "+  expect(x).toBe(2);",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file?.path, "tests/a b.test.ts");
  assert.deepEqual(file?.lines.map((line) => [line.side, line.line]), [["-", 10], ["+", 10]]);
});

test("parseUnifiedDiff: hunk の中の `--- ` で始まる削除行を見出しと取り違えない", () => {
  const diff = ["diff --git a/x.md b/x.md", "--- a/x.md", "+++ b/x.md", "@@ -3 +2,0 @@", "--- 区切り", ""].join("\n");
  const [file] = parseUnifiedDiff(diff);
  assert.deepEqual(file?.lines, [{ side: "-", line: 3, text: "-- 区切り" }]);
});

// ---------------------------------------------------------------------------
// collectMarkerFacts

const LANGUAGES: [name: string, path: string, removed: string, added: string, declaration: string, skip: string][] = [
  ["JS/TS", "tests/user.test.ts", '  it("rejects empty name", () => {', '  it.skip("slow path", async () => {', "it(", ".skip("],
  ["Python", "tests/test_api.py", "def test_login_fails():", '@pytest.mark.skip(reason="flaky")', "def test_", "@pytest.mark.skip"],
  ["Go", "pkg/user_test.go", "func TestCreateUser(t *testing.T) {", '\tt.Skip("TODO")', "func Test", "t.Skip("],
  ["Ruby", "spec/user_spec.rb", '  it "validates email" do', '  xit "sends mail" do', 'it "', 'xit "'],
  ["Java", "src/test/java/UserTest.java", "    @Test", '    @Disabled("broken")', "@Test", "@Disabled"],
  ["Rust", "tests/parse_test.rs", "#[test]", '#[ignore = "slow"]', "#[test]", "#[ignore"],
];

for (const [name, path, removed, added, declaration, skip] of LANGUAGES) {
  test(`collectMarkerFacts: ${name} の宣言の削除とスキップの追加`, () => {
    const facts = collectMarkerFacts(hunks(path, [["-", 12, removed], ["+", 30, added]]), PATTERNS);
    assert.deepEqual(facts.deletedTests.map((fact) => [fact.path, fact.line, fact.marker]), [[path, 12, declaration]]);
    assert.deepEqual(facts.addedSkips.map((fact) => [fact.path, fact.line, fact.marker]), [[path, 30, skip]]);
  });
}

test("collectMarkerFacts: アサーションの増減は「変更」として両側を並べる", () => {
  const facts = collectMarkerFacts(
    hunks("tests/calc.test.ts", [["-", 10, "  assert.equal(sum(1, 2), 3);"], ["+", 10, "  assert.ok(sum(1, 2) > 0);"]]),
    PATTERNS,
  );
  assert.deepEqual(facts.assertionChanges.map((fact) => [fact.side, fact.line]), [["-", 10], ["+", 10]]);
  assert.deepEqual(Object.keys(facts.assertionChanges[0] ?? {}).sort(), ["line", "marker", "path", "side", "text"]);
});

test("collectMarkerFacts: 同じファイルでの移動だけの行は事実に出さない", () => {
  const facts = collectMarkerFacts(
    hunks("tests/user.test.ts", [
      ["-", 12, '  it("rejects empty name", () => {'],
      ["-", 13, "    expect(err).toBeTruthy();"],
      ["-", 20, '  it.skip("slow path", async () => {'],
      ["+", 40, '  it("rejects empty name", () => {'],
      ["+", 41, "      expect(err).toBeTruthy();"],
      ["+", 50, '  it.skip("slow path", async () => {'],
    ]),
    PATTERNS,
  );
  assert.deepEqual(facts, { deletedTests: [], renamedTests: [], addedSkips: [], assertionChanges: [] });
});

test("collectMarkerFacts: テストでないファイルの行は印を含んでも数えない", () => {
  const facts = collectMarkerFacts(hunks("src/runner.ts", [["-", 3, '  test("x")'], ["+", 4, "  foo.skip(1)"]]), PATTERNS);
  assert.deepEqual(facts, { deletedTests: [], renamedTests: [], addedSkips: [], assertionChanges: [] });
});

test("collectMarkerFacts: [diff] で足した印で拾える", () => {
  const patterns = { ...PATTERNS, testDeclarations: [...PATTERNS.testDeclarations, "scenario("] };
  const facts = collectMarkerFacts(hunks("tests/flow.test.ts", [["-", 2, 'scenario("checkout", () => {']]), patterns);
  assert.deepEqual(facts.deletedTests.map((fact) => fact.marker), ["scenario("]);
});

// ---------------------------------------------------------------------------
// declarationConfigChanges

const ROOT = ".hikyaku.config";

test("declarationConfigChanges: [app] のキーの変更", () => {
  const changes = declarationConfigChanges(ROOT, '[app]\nstage = "production"\n', '[app]\nstage = "prototype"\n');
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0]?.ref, changes[0]?.change], ["app.stage", "changed"]);
  assert.match(changes[0]?.detail ?? "", /production.*prototype/);
});

test("declarationConfigChanges: [[app.areas]] の項目の削除と追加", () => {
  const two = '[[app.areas]]\nname = "billing"\npaths = ["src/billing/**"]\n\n[[app.areas]]\nname = "admin"\npaths = ["src/admin/**"]\n';
  const one = '[[app.areas]]\nname = "admin"\npaths = ["src/admin/**"]\n';
  const removed = declarationConfigChanges(ROOT, two, one);
  assert.deepEqual(removed.map((change) => [change.ref, change.change]), [["area:billing", "removed"]]);
  assert.match(removed[0]?.detail ?? "", /^項目を消した:/);
  const added = declarationConfigChanges(ROOT, one, two);
  assert.deepEqual(added.map((change) => [change.ref, change.change]), [["area:billing", "added"]]);
  assert.match(added[0]?.detail ?? "", /^項目を足した:/);
});

test("declarationConfigChanges: [[app.areas]] の paths を狭め、別のパスを足す", () => {
  const before = '[[app.areas]]\nname = "billing"\npaths = ["src/billing/**", "src/invoice/**"]\n';
  const after = '[[app.areas]]\nname = "billing"\npaths = ["src/billing/**", "src/tax/**"]\n';
  const changes = declarationConfigChanges(ROOT, before, after);
  assert.deepEqual(changes, [
    { file: ROOT, ref: "area:billing", change: "changed", detail: 'paths: 外した: "src/invoice/**" / 足した: "src/tax/**"' },
  ]);
});

test("declarationConfigChanges: [[app.areas]] の paths 以外のキーの変更", () => {
  const area = (data: string) => `[[app.areas]]\nname = "billing"\npaths = ["src/billing/**"]\ndata = "${data}"\n`;
  const changes = declarationConfigChanges(ROOT, area("low"), area("high"));
  assert.deepEqual(changes.map((change) => [change.ref, change.change]), [["area:billing", "changed"]]);
  assert.match(changes[0]?.detail ?? "", /data: "low" → "high"/);
});

test("declarationConfigChanges: [boundaries] と [consent] の追加・削除", () => {
  const changes = declarationConfigChanges(ROOT, "[consent]\npost_merge = true\n", '[boundaries]\nexternal = ["payments"]\n');
  assert.deepEqual(changes.map((change) => [change.ref, change.change]).sort(), [
    ["boundaries.external", "added"],
    ["consent.post_merge", "removed"],
  ]);
});

test("declarationConfigChanges: 設定ファイルの新規作成（before が undefined）", () => {
  const file = "docs/hikyaku/cycles/001-test/.hikyaku.config";
  assert.deepEqual(declarationConfigChanges(file, undefined, "[consent]\npost_merge = true\n").map((change) => [change.ref, change.change]), [
    ["consent.post_merge", "added"],
  ]);
  assert.deepEqual(declarationConfigChanges(file, undefined, undefined), []);
});

test("declarationConfigChanges: TOML を読めなければ「読めない」を事実にする", () => {
  const changes = declarationConfigChanges(ROOT, '[app]\nstage = "x"\n', "[app\nstage = ");
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.change, "unreadable");
  assert.match(changes[0]?.detail ?? "", /読めません/);
});

// ---------------------------------------------------------------------------
// renderFactsPr

function emptyFacts(overrides: Partial<DiffFacts> = {}): DiffFacts {
  return {
    phase: "through",
    complete: true,
    base: { name: "main", ref: "main", mergeBase: "0123456789" },
    files: [],
    deletedTests: [],
    renamedTests: [],
    addedSkips: [],
    assertionChanges: [],
    deletedTestFiles: [],
    configChanges: [],
    issueChanged: false,
    afterG8: { approvedAt: undefined, files: [] },
    notices: [],
    ...overrides,
  };
}

test("renderFactsPr: 事実が並び、変更ファイルの一覧は写さない", () => {
  const found = {
    files: [
      { status: "M", path: "src/a.ts", kind: "implementation" },
      { status: "M", path: "tests/user.test.ts", kind: "test" },
    ],
    deletedTests: [{ path: "tests/user.test.ts", line: 12, text: 'it("x", () => {', marker: "it(" }],
  } satisfies Partial<DiffFacts>;
  const out = renderFactsPr(emptyFacts(found));
  assert.match(out, /### 削除されたテストの宣言/);
  assert.match(out, /tests\/user\.test\.ts:12/);
  assert.doesNotMatch(out, /src\/a\.ts/);
  assert.doesNotMatch(out, /追加されたスキップ|設定の宣言の変更/);
  // 合意との突き合わせはレビューが行うので、返した理由の節は無い
  assert.doesNotMatch(out, /返した理由/);
  const patch = renderFactsPr(emptyFacts({ ...found, phase: "patch-202611-list-sort" }));
  assert.match(patch, /### 削除されたテストの宣言/);
  assert.doesNotMatch(patch, /返した理由|agreement/);
});

test("renderFactsPr: 事実が全く無ければ「該当なし」", () => {
  const out = renderFactsPr(emptyFacts());
  assert.match(out, /該当なし/);
  assert.doesNotMatch(out, /^### (?!合意に無い)/m);
});

test("renderFactsPr: 調べきれなかったときは「該当なし」と書かず、調べられなかったことを示す", () => {
  const out = renderFactsPr(emptyFacts({ complete: false, notices: ["HEAD と main の merge-base を求められません"] }));
  assert.doesNotMatch(out, /該当なし/);
  assert.match(out, /最後まで調べられませんでした/);
  assert.match(out, /merge-base を求められません/);
});

/** tests/a.test.ts の hunk を並べた diff から、印の事実を集める */
function factsOf(...bodies: [removed: string[], added: string[]][]) {
  const diff = ["diff --git a/tests/a.test.ts b/tests/a.test.ts", "--- a/tests/a.test.ts", "+++ b/tests/a.test.ts"];
  bodies.forEach(([removed, added], index) => {
    diff.push(`@@ -${index * 100 + 1},${removed.length} +${index * 100 + 1},${added.length} @@`);
    diff.push(...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`));
  });
  return collectMarkerFacts(parseUnifiedDiff(`${diff.join("\n")}\n`), PATTERNS);
}

test("renderFactsPr: 足しただけのアサーションは件数にまとめ、消したアサーションを打ち切りで隠さない", () => {
  const added = Array.from({ length: 25 }, (_, index) => `  expect(a${index}).toBe(1);`);
  const facts = factsOf([[], added], [["  expect(gone).toBe(1);"], []], [["  expect(b).toBe(1);"], ["  expect(b).toBeTruthy();"]]);
  assert.equal(facts.assertionChanges.length, 28, "事実としては全件を持つ（--format json で読める）");
  const out = renderFactsPr(emptyFacts(facts));
  assert.match(out, /（削除） `expect\(gone\)/);
  assert.match(out, /（追加） `expect\(b\)\.toBeTruthy/, "書き換えた側の追加は1行ずつ並べる");
  assert.match(out, /`tests\/a\.test\.ts`: 足しただけの行 25 件/);
  assert.doesNotMatch(out, /expect\(a0\)|ほか/);
});

test("collectMarkerFacts: 同じ hunk で1対1に対応する宣言は、削除ではなく文言の変更にする", () => {
  const renamed = factsOf([['test("adds two", () => {'], ['test("adds two numbers", () => {']]);
  assert.deepEqual(renamed.deletedTests, []);
  assert.deepEqual(renamed.renamedTests.map((fact) => [fact.text, fact.to]), [['test("adds two", () => {', 'test("adds two numbers", () => {']]);
  assert.match(renderFactsPr(emptyFacts(renamed)), /文言の変更（旧 → 新）[\s\S]*adds two.* → .*adds two numbers/);

  const merged = factsOf([['test("a", () => {', 'test("b", () => {'], ['test("a and b", () => {']]);
  assert.deepEqual([merged.deletedTests.length, merged.renamedTests.length], [2, 0], "数がそろわなければ削除として並べる");
  const apart = factsOf([['test("a", () => {'], []], [[], ['test("z", () => {']]);
  assert.equal(apart.deletedTests.length, 1, "別の hunk の宣言とは対応させない");
  const skipped = factsOf([['it("a", () => {'], ['it.skip("a", () => {']]);
  assert.deepEqual([skipped.deletedTests.length, skipped.addedSkips.length], [1, 1], "スキップへの書き換えは文言の変更にしない");
});

test("findMarker: 読み飛ばす件数の skip は印として数えず、条件つきのスキップは数える", () => {
  for (const line of ["const page = { skip: 10, take: 5 };", "items.skip(10)", "findMany({ skip: 0 })"]) {
    assert.equal(findMarker(DEFAULT_SKIP_MARKERS, line), undefined, line);
  }
  for (const line of ['test("x", { skip: true }, () => {', 'test("x", { skip: !process.env.CI }, () => {', 'test.skip("x", () => {', "test.skip(isCI)"]) {
    assert.notEqual(findMarker(DEFAULT_SKIP_MARKERS, line), undefined, line);
  }
});

// ---------------------------------------------------------------------------
// hikyaku diff facts（一時リポジトリ）

const CYCLE = "docs/hikyaku/cycles/001-test";
const MONTH = "202611";
const PATCH = `patch-${MONTH}-list-sort`;
const PATCH_DIRECTORY = `docs/hikyaku/patches/${MONTH}/list-sort`;

function git(directory: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: { ...testEnvironment(), ...env }, timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function commitAll(directory: string, message: string): void {
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", message]);
}

/** main に基準のコミットを置き、サイクル（through）のブランチへ切り替えた状態 */
function branched(t: TestContext, setup: (directory: string) => void = () => {}, branch = "hikyaku/001-test/through"): string {
  const directory = workspace(t, true);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, `base_branch = "main"\n${readFileSync(config, "utf8")}`);
  write(directory, `${CYCLE}/planning/user-stories.md`);
  write(directory, "src/a.ts", "export const a = 1;\n");
  write(directory, "src/b.ts", "export const b = 1;\n");
  write(directory, "tests/keep.test.ts", 'it("keeps", () => {\n  assert.equal(1, 1);\n});\n');
  setup(directory);
  commitAll(directory, "base");
  git(directory, ["switch", "-q", "-c", branch]);
  return directory;
}

function facts(directory: string): DiffFacts {
  return JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--format", "json", "--no-fetch")) as DiffFacts;
}

test("diff facts: 変更ファイルと種類を並べ、スコープの内外は判定しない", (t) => {
  const directory = branched(t);
  write(directory, "src/a.ts", "export const a = 2;\n");
  rmSync(join(directory, "src/b.ts"));
  write(directory, "tests/c.test.ts", 'it("c", () => {});\n');
  commitAll(directory, "work");
  write(directory, "docs/x.md", "# x\n");
  const result = facts(directory);
  const listed = result.files.map((file) => [file.status, file.path, file.kind, file.untracked ?? false]);
  assert.deepEqual(listed.sort(), [
    ["A", "docs/x.md", "implementation", true],
    ["A", "tests/c.test.ts", "test", false],
    ["D", "src/b.ts", "implementation", false],
    ["M", "src/a.ts", "implementation", false],
  ]);
  assert.equal(result.phase, "through");
  assert.equal(result.complete, true);
  assert.equal("scope" in result, false);
});

test("diff facts: through はサイクルのディレクトリをまるごと一覧から除き、ほかのサイクルと patch の記録は残す", (t) => {
  const directory = branched(t);
  // 企画と設計の文書・記録は、コミット済みも未追跡も同じ PR に入るので並べない
  write(directory, `${CYCLE}/planning/user-stories.md`, "# 書き換えた\n");
  write(directory, `${CYCLE}/design/design-delta.md`, "# 設計\n");
  commitAll(directory, "docs");
  write(directory, `${CYCLE}/planning/questions.md`, "# 問い\n");
  write(directory, "docs/hikyaku/cycles/002-other/design/design-delta.md", "# ほかのサイクル\n");
  write(directory, `${PATCH_DIRECTORY}/request.md`, "# patch\n");
  const paths = facts(directory).files.map((file) => file.path).sort();
  assert.deepEqual(paths, ["docs/hikyaku/cycles/002-other/design/design-delta.md", `${PATCH_DIRECTORY}/request.md`]);
});

test("diff facts: patch はその記録のディレクトリだけを除き、サイクルを指定しなくても動く", (t) => {
  const directory = branched(t, () => {}, `hikyaku/patch/${MONTH}/list-sort`);
  write(directory, `${PATCH_DIRECTORY}/request.md`, "# patch\n");
  write(directory, `docs/hikyaku/patches/${MONTH}/other/request.md`, "# ほかの patch\n");
  write(directory, "tests/keep.test.ts", 'it.skip("keeps", () => {\n  assert.equal(1, 1);\n});\n');
  const result = JSON.parse(succeeds(directory, "diff", "facts", PATCH, "--format", "json", "--no-fetch")) as DiffFacts;
  assert.equal(result.phase, PATCH);
  assert.equal(result.complete, true);
  assert.deepEqual(result.files.map((file) => file.path).sort(), [`docs/hikyaku/patches/${MONTH}/other/request.md`, "tests/keep.test.ts"]);
  assert.deepEqual(result.addedSkips.map((fact) => [fact.path, fact.line]), [["tests/keep.test.ts", 1]]);
});

test("diff facts: 未追跡の新しいテストファイルのスキップを拾い、index を変えない", (t) => {
  const directory = branched(t);
  write(directory, "tests/new.test.ts", 'import { test } from "node:test";\n\ntest.skip("later", () => {});\n');
  const result = facts(directory);
  assert.deepEqual(result.addedSkips.map((fact) => [fact.path, fact.line, fact.marker]), [["tests/new.test.ts", 3, ".skip("]]);
  assert.equal(git(directory, ["diff", "--cached", "--name-only"]), "");
});

test("diff facts: 新しく足したテストのアサーションは並べず、既存テストから消したアサーションは並べる", (t) => {
  const directory = branched(t);
  write(directory, "tests/keep.test.ts", 'it("keeps", () => {\n});\n');
  write(directory, "tests/added.test.ts", 'it("a", () => {\n  assert.equal(1, 1);\n});\n');
  commitAll(directory, "work");
  write(directory, "tests/untracked.test.ts", 'it("u", () => {\n  assert.equal(2, 2);\n});\n');
  const result = facts(directory);
  assert.deepEqual(result.assertionChanges.map((fact) => [fact.path, fact.side]), [["tests/keep.test.ts", "-"]]);
});

test("diff facts: テストファイルの削除と、リネームでテストから外したもの", (t) => {
  const directory = branched(t, (d) => {
    write(d, "tests/a.test.ts", 'it("a", () => {});\n');
    write(d, "tests/b.test.ts", 'it("b", () => {});\nit("b2", () => {});\n');
  });
  git(directory, ["rm", "-q", "tests/a.test.ts"]);
  git(directory, ["mv", "tests/b.test.ts", "src/b-helper.ts"]);
  commitAll(directory, "work");
  const result = facts(directory);
  assert.deepEqual(result.deletedTestFiles.map((file) => file.path).sort(), ["tests/a.test.ts", "tests/b.test.ts"]);
  assert.equal(result.deletedTestFiles.find((file) => file.path === "tests/b.test.ts")?.to, "src/b-helper.ts");
  assert.deepEqual(result.deletedTests, [], "削除したファイルの宣言は1行ずつ並べ直さない");
});

test("diff facts: テストからテストへのリネームは削除に並べない", (t) => {
  const directory = branched(t, (d) => write(d, "tests/b.test.ts", 'it("b", () => {});\nit("b2", () => {});\n'));
  git(directory, ["mv", "tests/b.test.ts", "tests/unit-b.test.ts"]);
  commitAll(directory, "work");
  const result = facts(directory);
  assert.deepEqual(result.files.map((file) => [file.status, file.path, file.from]), [["R", "tests/unit-b.test.ts", "tests/b.test.ts"]]);
  assert.deepEqual(result.deletedTestFiles, []);
  assert.deepEqual(result.deletedTests, []);
});

test("diff facts: ルートとサイクルの設定の宣言の変更を並べる（サイクルの設定は一覧から除いても事実には出す）", (t) => {
  const area = '\n[[app.areas]]\nname = "billing"\npaths = ["src/billing/**"]\n';
  let original = "";
  const directory = branched(t, (d) => {
    const path = join(d, ".hikyaku.config");
    original = readFileSync(path, "utf8");
    writeFileSync(path, `${original}${area}`);
  });
  writeFileSync(join(directory, ".hikyaku.config"), original);
  const cycleConfig = join(directory, CYCLE, ".hikyaku.config");
  writeFileSync(cycleConfig, `${existsSync(cycleConfig) ? readFileSync(cycleConfig, "utf8") : ""}\n[consent]\ndeferred = true\n`);
  const result = facts(directory);
  assert.deepEqual(result.configChanges.map((change) => [change.file, change.ref, change.change]), [
    [".hikyaku.config", "area:billing", "removed"],
    [`${CYCLE}/.hikyaku.config`, "consent.deferred", "added"],
  ]);
  assert.ok(!result.files.some((file) => file.path === `${CYCLE}/.hikyaku.config`));
});

test("diff facts: 利用者の diff.mnemonicPrefix に左右されずにパスを読む", (t) => {
  const directory = branched(t);
  git(directory, ["config", "diff.mnemonicPrefix", "true"]);
  git(directory, ["config", "diff.noprefix", "true"]);
  write(directory, "tests/keep.test.ts", 'it.skip("keeps", () => {\n  assert.equal(1, 1);\n});\n');
  const result = facts(directory);
  assert.deepEqual(result.addedSkips.map((fact) => fact.path), ["tests/keep.test.ts"]);
});

test("diff facts --since: マージ先ではなく、そのコミットからの差分だけを見る", (t) => {
  const directory = branched(t);
  write(directory, "tests/keep.test.ts", 'it.skip("keeps", () => {\n  assert.equal(1, 1);\n});\n');
  commitAll(directory, "first");
  const since = git(directory, ["rev-parse", "HEAD"]).trim();
  write(directory, "src/a.ts", "export const a = 2;\n");
  commitAll(directory, "second");
  const result = JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--since", since, "--format", "json", "--no-fetch")) as DiffFacts;
  assert.deepEqual(result.files.map((file) => file.path), ["src/a.ts"]);
  assert.deepEqual(result.addedSkips, []);
  assert.equal(facts(directory).addedSkips.length, 1, "--since が無ければマージ先からの差分");
});

test("diff facts: 基準を解決できないときは notices に出して止めない", (t) => {
  const directory = branched(t);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, readFileSync(config, "utf8").replace('base_branch = "main"', 'base_branch = "nope"'));
  write(directory, "src/a.ts", "export const a = 2;\n");
  const result = facts(directory);
  assert.ok(result.notices.length >= 1);
  assert.equal(result.complete, false);
  assert.deepEqual([result.files, result.deletedTests, result.addedSkips], [[], [], []]);
});

test("diff facts: マージ先を決められないリポジトリでも終了コード 0 で、注意に理由を出す", (t) => {
  const directory = branched(t);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, readFileSync(config, "utf8").replace('base_branch = "main"\n', ""));
  const result = facts(directory);
  assert.equal(result.complete, false);
  assert.match(result.notices.join("\n"), /マージ先|基準/);
});

test("diff facts --format pr: 事実を並べ、調べきれなければ「該当なし」と書かない", (t) => {
  const directory = branched(t);
  const none = succeeds(directory, "diff", "facts", "through", "001", "--format", "pr", "--no-fetch");
  assert.match(none, /該当なし/);
  write(directory, "tests/keep.test.ts", "// 統合した\n");
  const out = succeeds(directory, "diff", "facts", "through", "001", "--format", "pr", "--no-fetch");
  assert.match(out, /### 削除されたテストの宣言\n\n- `tests\/keep\.test\.ts:1`/);
  assert.doesNotMatch(out, /該当なし|返した理由/);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, readFileSync(config, "utf8").replace('base_branch = "main"', 'base_branch = "nope"'));
  const incomplete = cli(directory, "diff", "facts", "through", "001", "--format", "pr", "--no-fetch");
  assert.equal(incomplete.status, 0, incomplete.stderr);
  assert.match(incomplete.stdout, /最後まで調べられませんでした/);
  assert.doesNotMatch(incomplete.stdout, /該当なし/);
});

test("diff facts --format text: 人とレビュアーが読む形", (t) => {
  const directory = branched(t);
  write(directory, "tests/new.test.ts", 'it("n", () => {});\n');
  const out = succeeds(directory, "diff", "facts", "through", "001", "--format", "text", "--no-fetch");
  assert.equal(out.split("\n")[0], "差分の事実: through");
  assert.match(out, /## 変更ファイル\n\n- 追加・テスト・未追跡: tests\/new\.test\.ts/);
});

test("diff facts: through と patch でない phase と、不正な --format はエラー", (t) => {
  const directory = branched(t);
  for (const phase of ["init", "build-01", "plan", "patch-2026-x"]) {
    const result = cli(directory, "diff", "facts", phase, "001", "--no-fetch");
    assert.equal(result.status, 1, phase);
  }
  const format = cli(directory, "diff", "facts", "through", "001", "--format", "yaml", "--no-fetch");
  assert.equal(format.status, 1);
  assert.match(format.stderr, /--format の値が不正です/);
});
