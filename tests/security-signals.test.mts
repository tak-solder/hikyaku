import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileHunks } from "../scripts/lib/diff-facts.mts";
import { diffSignals } from "../scripts/lib/security-signals.mts";

function titles(path: string, lines: string[], options: { side?: "+" | "-"; kind?: "implementation" | "test" | "generated" } = {}): string[] {
  const hunk: FileHunks = { path, lines: lines.map((text, index) => ({ side: options.side ?? "+", line: index + 1, text })) };
  return diffSignals([{ path, kind: options.kind ?? "implementation" }], [hunk]).map((signal) => signal.title);
}

test("security-signals: 5つの区分をパスと語で拾う", () => {
  assert.deepEqual(titles("src/a.ts", ["if (!user.isAdmin) return;"]), ["認証・権限・秘密情報"]);
  assert.deepEqual(titles("src/a.ts", ['server.listen(3000, "0.0.0.0");']), ["外から呼べる口"]);
  assert.deepEqual(titles("src/a.ts", ['const allowed = headers["host"] === x;']), ["外から呼べる口"]);
  assert.deepEqual(titles("src/a.ts", ["row.push(member.email);"]), ["個人情報・金額・帳票"]);
  assert.deepEqual(titles("src/a.ts", ["el.innerHTML = name;"]), ["パス・コマンド・クエリ・HTML を組み立てる処理"]);
  for (const path of ["package.json", "package-lock.json", ".github/workflows/ci.yml", "scripts/build.sh", "sub/Dockerfile"]) {
    assert.deepEqual(titles(path, []), ["依存パッケージ・CI・ビルドスクリプト"], path);
  }
  assert.deepEqual(titles("package-lock.json", [], { kind: "generated" }), ["依存パッケージ・CI・ビルドスクリプト"], "生成物の分類でもパスは見る");
});

test("security-signals: 消した検査も拾い、ファイル操作は外から来た値と一緒のときだけ拾う", () => {
  assert.deepEqual(titles("src/a.ts", ["requireAuth(req);"], { side: "-" }), ["認証・権限・秘密情報"]);
  assert.deepEqual(titles("src/a.ts", ["readFileSync(path.join(root, x))"]), []);
  assert.deepEqual(titles("src/a.ts", ["const x = req.query.x;", "readFileSync(path.join(root, x))"]), ["パス・コマンド・クエリ・HTML を組み立てる処理"]);
});

test("security-signals: 関わりの無い変更・テスト・文書は拾わない", () => {
  assert.deepEqual(titles("src/a.ts", ["export const author = 1;", "const m = PATTERN.exec(text);", '<div role="button">', "return total + 1;"]), []);
  assert.deepEqual(titles("tests/a.test.ts", ["login(password)"], { kind: "test" }), []);
  assert.deepEqual(titles("README.md", ["password を設定する"]), []);
});

test("security-signals: 根拠に行の中身を出さない", () => {
  const hunk: FileHunks = { path: "src/a.ts", lines: [{ side: "+", line: 1, text: 'const apiKey = "sk-live-123";' }] };
  const [signal] = diffSignals([{ path: "src/a.ts", kind: "implementation" }], [hunk]);
  assert.deepEqual(signal?.evidence, ["src/a.ts:1 apiKey"]);
});

test("security-signals: 間を任意の文字で埋める語（SELECT … FROM）でも、根拠には最初の語だけを出す", () => {
  const lines = ["const q = `SELECT 'sk-live-abc' FROM t`;", "db.run(`UPDATE users SET token = 'tok-123'`);", "{{ html | safe }}", "await db.query(sql);"];
  for (const [index, text] of lines.entries()) {
    const hunk: FileHunks = { path: "src/a.ts", lines: [{ side: "-", line: index + 1, text }] };
    const evidence = diffSignals([{ path: "src/a.ts", kind: "implementation" }], [hunk]).flatMap((signal) => signal.evidence);
    assert.ok(evidence.length > 0, text);
    for (const entry of evidence) assert.match(entry, /^src\/a\.ts:\d+（削除） (SELECT|UPDATE|safe|query|token)$/, entry);
  }
});
