import assert from "node:assert/strict";
import { test } from "node:test";
import { fenceMask, isNone, parseTables, renderTable, upsertMarkerBlock } from "../scripts/lib/markdown.mts";

test("Markdown: エスケープされた | を含むセルを列ずれなく読み書きする", () => {
  const headers = ["title", "issue", "PR"];
  const rows = [["認証 | 認可", "[issue](./issue.md)", "—"]];
  const table = parseTables(renderTable(headers, rows))[0];
  assert.ok(table);
  assert.deepEqual(table.headers, headers);
  assert.deepEqual(table.rows, rows);
});

test("Markdown: 表の直後に続く | を含む本文は取り込まない", () => {
  const tables = parseTables("| ID | status |\n| --- | --- |\n| 001 | active |\n説明: active | closed\n");
  assert.equal(tables.length, 1);
  assert.deepEqual(tables[0]?.rows, [["001", "active"]]);
  assert.equal(tables[0]?.endLine, 2);
});

test("Markdown: マーカーブロック更新は冪等で前後の本文を保持する", () => {
  const source = "説明\n<!-- test:begin -->\n旧内容\n<!-- test:end -->\n注記\n";
  const updated = upsertMarkerBlock(source, "test", "新内容\n");
  assert.equal(updated.created, false);
  assert.equal(updated.content, "説明\n<!-- test:begin -->\n新内容\n<!-- test:end -->\n注記\n");
  assert.deepEqual(upsertMarkerBlock(updated.content, "test", "新内容\n"), updated);
});

const inFence = (source: string[]): string => fenceMask(source).map((fenced) => (fenced ? "x" : ".")).join("");

test("fenceMask: ``` と ~~~ を、開いたのと同じ文字で同じ長さ以上の行でだけ閉じる", () => {
  assert.equal(inFence(["a", "```ts", "b", "```", "c"]), ".xxx.");
  assert.equal(inFence(["~~~", "## 例", "~~~", "c"]), "xxx.");
  assert.equal(inFence(["~~~", "```", "中", "~~~", "外"]), "xxxx.", "~~~ の中の ``` では閉じも開きもしない");
  assert.equal(inFence(["````", "```", "中", "```", "まだ中", "````", "外"]), "xxxxxx.", "短い囲みでは閉じない");
  assert.equal(inFence(["```", "中", "``` まだ中", "```", "外"]), "xxxx.", "後ろに文字の続く行では閉じない");
  assert.equal(inFence(["- 項目", "  ```", "  中", "  ```", "外"]), ".xxx.", "字下げした囲み");
  assert.equal(inFence(["```js``` は行頭のインラインコード", "外"]), "..");
  assert.equal(inFence(["a", "```", "閉じていない"]), ".xx");
  assert.equal(inFence(["```\r", "中\r", "```\r", "外\r"]), "xxx.");
});

test("isNone: 「なし」とだけ書いたものだけを、無いと読む", () => {
  for (const text of ["なし", "無し", "該当なし", "なし。", " なし. "]) assert.equal(isNone(text), true, text);
  for (const text of ["", "なし（運用は変わらない）", "特になし", "手順なしで更新する"]) assert.equal(isNone(text), false, text);
});
