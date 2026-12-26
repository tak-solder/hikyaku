/**
 * 差分のファイルの振り分けと、テストの印の読み取り（diff facts が使う）。
 *
 * 差分のファイルを「生成物」「テスト」「実装」に分ける。生成物は
 * ロックファイル・スナップショット・生成コードのように、書いた量ではなく
 * ツールが出した量。
 *
 * パターンは既定値を持ち、[diff] で置き換えられる（足し合わせない）。
 */

/** 数えない生成物の既定パターン */
export const DEFAULT_DIFF_EXCLUDE: string[] = [
  // ロックファイル
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "bun.lockb",
  "*.lock",
  "go.sum",
  // スナップショット
  "**/__snapshots__/**",
  "*.snap",
  // 生成コード・圧縮済みの成果物
  "*.generated.*",
  "*.gen.*",
  "*_gen.go",
  "*.pb.go",
  "*_pb2.py",
  "*_pb2_grpc.py",
  "*.min.js",
  "*.min.css",
  "*.map",
];

/** テストとして数える既定パターン */
export const DEFAULT_DIFF_TESTS: string[] = [
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/spec/**",
  "**/e2e/**",
  "*.test.*",
  "*.spec.*",
  "*_test.*",
  "test_*.py",
];

/**
 * 差分の事実（diff facts）で使う印。テストファイルの変更行に**部分文字列**として現れるかで照合する。
 * 正規表現にしないのは、利用者が [diff] に足した印のエスケープ漏れで検査が壊れないため。
 * [diff] に書いた印は既定に追加される（既定は消せない。見逃しを設定で増やせないようにする）
 */
export const DEFAULT_TEST_DECLARATIONS: string[] = [
  // JS / TS（node:test・Jest・Vitest・Mocha）
  "it(", "test(", "describe(", "it.only(", "test.only(",
  "it.each(", "test.each(", "describe.each(", "test.concurrent(", "it.concurrent(",
  // Python
  "def test_", "class Test",
  // Go
  "func Test", "func Benchmark",
  // Ruby（RSpec・Minitest）
  "it \"", "it '", "describe \"", "context \"",
  // Java / Kotlin（JUnit）・C#
  "@Test", "@ParameterizedTest", "[Test]", "[Fact]", "[TestMethod]",
  // Rust
  "#[test]", "#[tokio::test", "#[rstest",
  // PHP（PHPUnit）
  "public function test",
];

export const DEFAULT_SKIP_MARKERS: string[] = [
  // JS / TS。.only・fit・fdescribe は、ほかのテストを走らせなくする（絞り込み）のでスキップと同じく並べる
  ".skip(", ".skipIf(", ".todo(", "xit(", "xdescribe(", "xtest(", "{ skip:", "{ todo:", "t.skip(", "t.todo(",
  ".only(", "fit(", "fdescribe(", "ftest(",
  // Python
  "@pytest.mark.skip", "@pytest.mark.xfail", "@unittest.skip", "pytest.skip(", "self.skipTest(",
  // Go
  "t.Skip(", "t.Skipf(", "t.SkipNow(", "b.Skip(", "b.Skipf(",
  // Ruby
  "skip(", "skip \"", "skip '", "pending \"", "pending '", "xit \"", "xit '",
  // Java / Kotlin・C#
  "@Disabled", "@Ignore", "[Ignore]", "Skip =",
  // Rust
  "#[ignore",
  // PHP
  "markTestSkipped(", "markTestIncomplete(",
];

export const DEFAULT_ASSERTION_MARKERS: string[] = [
  "assert", "expect(", "expect {", ".should", "t.Error", "t.Fatal", "require.", "EXPECT_", "ASSERT_",
  "verify(", "refute",
];

const IDENTIFIER = /[A-Za-z0-9_$]/;

/**
 * 行に印が現れるか。印が識別子の文字で始まるときは、直前が識別子の文字でない位置だけを数える
 * （`it(` が `submit(` に、`test(` が `latest(` に当たらないように）
 */
/**
 * 印に見えるが印ではない書き方。照合の前に行から消す（正規表現リテラルの `.test(`、`require.resolve(`、
 * 読み飛ばす件数の `.skip(10)` と `{ skip: 10`）。件数が変数や式のときは本物のスキップの条件と区別できないので消さない。
 * 既定の印の誤検出を防ぐためのもので、[diff] の追加の印にも同じく効く
 */
const NOT_MARKERS = [/\/[gimsuyd]*\.test\(/g, /\brequire\.resolve\(/g, /\.skip\(\s*\d[\d_]*\s*\)/g, /\{\s*skip:\s*\d[\d_]*(?=\s*[,}]|\s*$)/g];

export function findMarker(markers: string[], rawLine: string): string | undefined {
  const line = NOT_MARKERS.reduce((text, pattern) => text.replace(pattern, (match) => " ".repeat(match.length)), rawLine);
  // 当たる印のうち最も長いもの（`@pytest.mark.skip(` に `.skip(` ではなく `@pytest.mark.skip` を返す）
  let found: string | undefined;
  for (const marker of markers) {
    if (found !== undefined && marker.length <= found.length) continue;
    const guarded = IDENTIFIER.test(marker[0] ?? "");
    let from = 0;
    for (;;) {
      const index = line.indexOf(marker, from);
      if (index === -1) break;
      if (!guarded || index === 0 || !IDENTIFIER.test(line[index - 1] as string)) {
        found = marker;
        break;
      }
      from = index + 1;
    }
  }
  return found;
}

export interface DiffPatterns {
  exclude: string[];
  tests: string[];
  /** テストの宣言の印（削除されたテストの検出） */
  testDeclarations: string[];
  /** スキップの印（追加されたスキップの検出） */
  skipMarkers: string[];
  /** アサーションの印（アサーションの行の変更の検出） */
  assertionMarkers: string[];
}

/**
 * パスの glob。gitignore に寄せた規則で、`/` を含まないパターンはファイル名に当てる。
 * `/` を含むパターンはリポジトリルートからのパス全体に当て、`**\/` は0個以上の
 * ディレクトリ、`*` は `/` をまたがない任意の文字列、`?` は `/` 以外の1文字。
 */
export function pathPatternToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    if (char === "*" && pattern[index + 1] === "*") {
      if (pattern[index + 2] === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else {
        source += ".*";
        index += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesPathPattern(pattern: string, path: string): boolean {
  const target = pattern.includes("/") ? path : (path.split("/").pop() ?? path);
  return pathPatternToRegExp(pattern.replace(/^\//, "")).test(target);
}

function matchesAny(patterns: string[], path: string): boolean {
  return patterns.some((pattern) => matchesPathPattern(pattern, path));
}

export type FileKind = "generated" | "test" | "implementation";

/** 生成物の判定が先。テストのスナップショットは生成物として数えない */
export function classifyPath(patterns: Pick<DiffPatterns, "exclude" | "tests">, path: string): FileKind {
  if (matchesAny(patterns.exclude, path)) return "generated";
  if (matchesAny(patterns.tests, path)) return "test";
  return "implementation";
}
