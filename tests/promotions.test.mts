import assert from "node:assert/strict";
import { test } from "node:test";
import { cli, succeeds, workspace, write } from "./helpers.mts";
import { consentChanges, sectionItems } from "../scripts/lib/promotions.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const PATCH = "patch-202611-list-sort";

test("sectionItems: 同名の節をレベルを問わず拾い、続きの行をつなげ、コードブロックは読まない", () => {
  const source = [
    "# 振り返り",
    "## 永続化すること",
    "- `constraints` [高]: 1行目",
    "  の続き",
    "```markdown",
    "## 永続化すること",
    "- `overview` [中]: 例",
    "```",
    "## 別の節",
    "- 読まない",
    "### 永続化すること",
    "- `workflow` [中]: 追記分",
  ].join("\n");
  assert.deepEqual(sectionItems(source, "永続化すること"), ["`constraints` [高]: 1行目 の続き", "`workflow` [中]: 追記分"]);
});

test("consentChanges: decisions・constraints の差分は、追加・変更・削除のすべてが同意の対象になる", () => {
  assert.deepEqual(
    consentChanges([
      { path: ".hikyaku/decisions/20261116-x.md", doc: "decisions", status: "A", after: "新しい判断\n" },
      { path: "docs/constraints.md", doc: "constraints", status: "M", before: "a\n", after: "b\n" },
      { path: ".hikyaku/decisions/20250101-old.md", doc: "decisions", status: "D", before: "古い判断\n" },
    ]),
    [
      { doc: "decisions", text: ".hikyaku/decisions/20261116-x.md（追加）" },
      { doc: "constraints", text: "docs/constraints.md（変更）" },
      { doc: "decisions", text: ".hikyaku/decisions/20250101-old.md（削除）" },
    ],
  );
  assert.deepEqual(consentChanges([]), []);
});

test("context: through は conventions を常に出し、patch は自動で読み込まれないときだけ出す。未作成は missingDocs に並べる", (t) => {
  const directory = workspace(t, true);
  write(directory, "docs/overview.md");
  write(directory, "docs/conventions.md");
  write(directory, "AGENTS.md");
  const guide = (conventions: string): string =>
    [
      "| 論理名 | 管理 | パス | 概要 |", "| --- | --- | --- | --- |",
      "| overview | repo | `docs/overview.md` | 概要 |",
      "| decisions | 未作成 | — | ADR |",
      "| constraints | 未作成 | — | 制約 |",
      `| conventions | repo | \`${conventions}\` | 規約 |`, "",
    ].join("\n");
  const read = (...phase: string[]) => JSON.parse(succeeds(directory, "context", ...phase, "--json")) as { cycle: string | null; suggestions: { ref: string; origin: string }[]; missingDocs: string[] };
  const docs = (...phase: string[]): string[] => read(...phase).suggestions.filter((s) => s.origin === "doc").map((s) => s.ref);

  write(directory, "docs/hikyaku/document-guide.md", guide("docs/conventions.md"));
  assert.deepEqual(docs("through", "001"), ["overview", "conventions"]);
  assert.deepEqual(docs(PATCH), ["overview", "conventions"], "AGENTS.md に無い規約は、自動では読み込まれないので渡す");
  assert.deepEqual(read("through", "001").missingDocs, ["decisions", "constraints"]);

  write(directory, "docs/hikyaku/document-guide.md", guide("AGENTS.md"));
  assert.deepEqual(docs("through", "001"), ["overview", "conventions"]);
  assert.deepEqual(docs(PATCH), ["overview"], "AGENTS.md の規約はホストが読み込むので出さない");
  assert.equal(read(PATCH).cycle, null, "patch はサイクルに属さない");
});

test("context through: サイクルの文書は在るものだけを候補に出し、patch には出さない", (t) => {
  const directory = workspace(t, true);
  const cycleRefs = (...phase: string[]): string[] =>
    (JSON.parse(succeeds(directory, "context", ...phase, "--json")) as { suggestions: { ref: string; origin: string }[] })
      .suggestions.filter((s) => s.origin === "cycle").map((s) => s.ref);
  assert.deepEqual(cycleRefs("through", "001"), []);
  write(directory, `${CYCLE}/planning/questions.md`);
  write(directory, `${CYCLE}/planning/user-stories.md`);
  write(directory, `${CYCLE}/design/design-delta.md`);
  assert.deepEqual(cycleRefs("through", "001"), ["planning/user-stories.md", "planning/questions.md"]);
  assert.deepEqual(cycleRefs(PATCH), []);
});

test("context: through でも patch でも指示の優先順を添え、ほかのフェーズは受け付けない（#51）", (t) => {
  const directory = workspace(t, true);
  for (const phase of [["through", "001"], [PATCH]]) {
    const json = JSON.parse(succeeds(directory, "context", ...phase, "--json")) as { precedence: string };
    assert.match(json.precedence, /^指示の優先順: リポジトリ全体の指示（AGENTS\.md・CLAUDE\.md など）→ instructions\.md → スキルの指示/, phase.join(" "));
    assert.match(succeeds(directory, "context", ...phase), /指示の優先順: .*上位と食い違えば上位に従う。/, phase.join(" "));
  }
  for (const phase of ["init", "plan", "build-01", "close"]) {
    const refused = cli(directory, "context", phase, "001");
    assert.equal(refused.status, 1, phase);
    assert.match(refused.stderr, /読むべきドキュメントを持たないフェーズです/, phase);
  }
});
