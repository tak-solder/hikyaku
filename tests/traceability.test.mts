import assert from "node:assert/strict";
import { test } from "node:test";
import { definedCriteria, sourcedStories, unreadCriteria } from "../scripts/lib/traceability.mts";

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

test("追跡: 番号を太字にした定義行も読み、~~~ のコードブロックは無視する", () => {
  const source = [
    "- [ ] **US-1.1**: 太字の番号（出所: チケット）",
    "- [x] **US-1.2:** コロンまで太字（出所: Q2）",
    "+ [ ] __US-1.3__ 下線の太字（出所: 補完）",
    "- [ ] US-1.4: **強調**から始まる文（出所: チケット）",
    "~~~markdown",
    "- [ ] US-8.1: 例",
    "```",
    "- [ ] US-8.2: ~~~ の中の ``` では閉じない",
    "~~~",
    "- [ ] US-1.5: コードブロックのあと",
  ].join("\n");
  assert.deepEqual(definedCriteria(source), ["US-1.1", "US-1.2", "US-1.3", "US-1.4", "US-1.5"]);
  assert.deepEqual(sourcedStories(source).criteria.map((item) => [item.text, item.source]), [
    ["太字の番号", "チケット"], ["コロンまで太字", "Q2"], ["下線の太字", "補完"], ["**強調**から始まる文", "チケット"], ["コードブロックのあと", undefined],
  ]);
  assert.deepEqual(unreadCriteria(source), []);
});

test("追跡: 番号を含むチェックボックスの行なのに定義として読めない行を挙げる", () => {
  const source = [
    "- [ ] US-1.1: 読める（US-1.2 と同じ条件）",
    "- [ ] `US-1.2`: バッククォート",
    "- [ ] [US-1.3] 角括弧",
    "1. [ ] US-1.4: 番号付き",
    "- [ ] ~~US-1.5: 取り消し~~",
    "- US-1.6 に触れただけの行",
    "```",
    "- [ ] `US-9.1`: 例",
    "```",
  ].join("\n");
  assert.deepEqual(unreadCriteria(source), ["- [ ] `US-1.2`: バッククォート", "- [ ] [US-1.3] 角括弧", "1. [ ] US-1.4: 番号付き", "- [ ] ~~US-1.5: 取り消し~~"]);
});
