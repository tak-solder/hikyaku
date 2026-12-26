import assert from "node:assert/strict";
import { test } from "node:test";
import { definedCriteria } from "../scripts/lib/traceability.mts";

const stories = [
  "# ユーザーストーリー",
  "",
  "## US-1: ログイン",
  "**受け入れ基準**:",
  "- [ ] US-1.1: メールアドレスでログインできる",
  "- [x] US-1.2: 失敗時にエラーを表示する",
  "",
  "本文中の US-9.9 は定義ではない",
  "",
  "```markdown",
  "- [ ] US-8.1: コードブロックの例は数えない",
  "```",
  "",
].join("\n");

test("追跡: 定義はチェックボックス行の先頭の番号だけを拾い、コードブロックは無視する", () => {
  assert.deepEqual(definedCriteria(stories), ["US-1.1", "US-1.2"]);
});
