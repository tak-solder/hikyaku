import assert from "node:assert/strict";
import { test } from "node:test";
import { parseToml, TomlError } from "../scripts/lib/toml.mts";

test("TOML: コメント・文字列・数値・真偽値・配列・階層を解析する", () => {
  assert.deepEqual(parseToml(String.raw`
# 設定
hikyaku_root = "docs/#hikyaku" # 文字列内の # は保持する
bp_max = 1_000
enabled = true
ratio = 1.5e2
branch.prefix = 'work'
[review.security]
triggers = [
  "認証", # 配列内のコメント
  '決済',
]
`), {
    hikyaku_root: "docs/#hikyaku", bp_max: 1000, enabled: true, ratio: 150,
    branch: { prefix: "work" }, review: { security: { triggers: ["認証", "決済"] } },
  });
});

test("TOML: エスケープとリテラル文字列を区別する", () => {
  assert.deepEqual(parseToml(String.raw`basic = "a\n\t\u65e5\U0001F600"
literal = 'a\n\t'`), { basic: "a\n\t日😀", literal: String.raw`a\n\t` });
});

test("TOML: 複数行文字列の先頭改行を除去し、行末の継続を畳む", () => {
  assert.deepEqual(parseToml(`basic = """\n一行目\\\n  二行目\n"""\nliteral = '''\n一行目\n二行目\n'''`), {
    basic: "一行目二行目\n", literal: "一行目\n二行目\n",
  });
});

test("TOML: 引用されたキー内のドットは階層にしない", () => {
  assert.deepEqual(parseToml(`"branch.prefix" = 'work'\nbranch.separator = '/'`), {
    "branch.prefix": "work", branch: { separator: "/" },
  });
});

for (const [name, source] of [
  ["重複キー", "x = 1\nx = 2"],
  ["値とテーブルの衝突", "x = 1\n[x.y]"],
  ["未閉鎖文字列", 'x = "abc'],
  ["未閉鎖配列", "x = [1, 2"],
  ["区切りのない配列", "x = ['a' 'b']"],
  ["不明なエスケープ", String.raw`x = "\q"`],
  ["日時型", "x = 2026-10-03"],
  ["インラインテーブル", "x = { y = 1 }"],
  ["既存のテーブルを [[x]] で開く", "[app]\nexposure = 'public'\n[[app]]"],
  ["既存の値を [[x]] で開く", "x = 1\n[[x]]"],
  ["テーブル配列を [x] で開く", "[[areas]]\nname = 'a'\n[areas]\nname = 'b'"],
  ["閉じていないテーブル配列", "[[x]\ny = 1"],
  ["ドット区切りのキーでテーブル配列の要素を書く", "[[app.areas]]\nname = 'auth'\n[app]\nareas.paths = ['x/**']"],
] as const) {
  test(`TOML: ${name}を黙って無視しない`, () => {
    assert.throws(() => parseToml(source), TomlError);
  });
}

test("TOML: テーブル配列の要素を順に積み、後続のキーは最後の要素に入る", () => {
  const parsed = parseToml('[[app.areas]]\nname = "auth"\npaths = ["src/auth/**"]\n[[app.areas]]\nname = "billing"\npaths = ["src/billing/**"]\n');
  assert.deepEqual(parsed, {
    app: { areas: [{ name: "auth", paths: ["src/auth/**"] }, { name: "billing", paths: ["src/billing/**"] }] },
  });
});

test("TOML: テーブル配列の要素の下の [a.b] は最後の要素に降りる", () => {
  const parsed = parseToml('[[a]]\nname = "x"\n[[a]]\nname = "y"\n[a.b]\nk = 1\n');
  assert.deepEqual(parsed, { a: [{ name: "x" }, { name: "y", b: { k: 1 } }] });
});

test("TOML: エラーに問題がある行番号を含める", () => {
  assert.throws(() => parseToml("# コメント\nx = 1\nx = 2"), { name: "TomlError", line: 3 });
});

test("TOML: 同じテーブルを2回書いたら止め、親を後から書く形とテーブル配列の中の同名は許す", () => {
  assert.throws(() => parseToml("[context]\nmodel = \"a\"\n[review]\n[context]\nmax_parallel = 2\n"), (error: unknown) => error instanceof TomlError && /テーブルが重複しています: \[context\]/.test(error.message));
  assert.deepEqual(parseToml("[a.b]\nx = 1\n[a]\ny = 2\n"), { a: { b: { x: 1 }, y: 2 } });
  assert.deepEqual(parseToml("[[a]]\n[a.b]\nx = 1\n[[a]]\n[a.b]\nx = 2\n"), { a: [{ b: { x: 1 } }, { b: { x: 2 } }] });
});

test("TOML: Unicode エスケープの範囲の外とサロゲートは、スタックトレースではなく TomlError にする", () => {
  assert.deepEqual(parseToml(String.raw`a = "\u3042\U0001F600"`), { a: "あ😀" });
  for (const value of [String.raw`"\UFFFFFFFF"`, String.raw`"\U00110000"`, String.raw`"\uD800"`, String.raw`"\UDFFF"`.replace("U", "u")]) {
    assert.throws(() => parseToml(`a = ${value}`), (error: unknown) => error instanceof TomlError && /文字の範囲の外/.test(error.message), value);
  }
});
