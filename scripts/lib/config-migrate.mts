/**
 * 廃止した設定を、読み込みで読み飛ばし、リポジトリルートの設定ファイルから消す。
 *
 * 廃止したもの（以前の版の設定を読むための処理は、ここ1か所に置く）:
 *   - [conductor]（v4 で廃止した監督の経路）
 *   - profile と、確認のゲート・中間レビュー・振り返り・validate のキー（承認は同意だけになった）
 *   - [review] のプロバイダ・回数・モデル（残るのは [review.security] triggers だけ）
 *   - [data_integrity]・[consent]・[metrics]・[rules]、[context] の割合、[agents] cycle_scanner
 *   - [areas]（areas dormant と一緒に廃止。[[app.areas]] は別物で、現役）
 *   - [pr] reviewers_skip の、無くなった作業の種類
 *
 * ユーザーの設定ファイルなので、書き換えは最小にする。TOML を組み直さず、該当するテーブルと行だけを消し、
 * ほかの行とコメントには触らない。書き換えたあとの内容を解析し直して、消えたことと、ほかの値が変わっていないことを
 * 確かめてから返す。
 */

import { HikyakuError } from "./errors.mts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.mts";

interface MigrationResult {
  /** 消すものが無ければ false（書き込む必要が無い） */
  changed: boolean;
  /** 消すもの（表示用） */
  removed: string[];
  /** 書き換えたあとの内容 */
  content: string;
}

const HEADER = /^\s*\[\[?\s*([A-Za-z0-9_.\- ]+?)\s*\]\]?\s*(#.*)?$/;

/** テーブルごと廃止したもの */
const RETIRED_TABLES = ["conductor", "data_integrity", "consent", "metrics", "rules", "areas"];
/** トップレベルの廃止したキー */
const RETIRED_KEYS = [
  "profile", "codebase_survey_gate", "design_choice_gate", "architecture_gate", "plan_gate", "promotion_gate",
  "user_stories_review", "architecture_review", "tasklist_review", "plan_review", "code_review", "retrospective", "validate",
  // v3・v4 の途中で廃止したキー（以前は移行を示すエラーだった）
  "user_stories_gate", "test_spec_review",
];
/** テーブルの中の廃止したキー */
const RETIRED_SUBKEYS: Record<string, string[]> = { context: ["estimate_ratio", "merge_ratio"], agents: ["cycle_scanner"], app: ["merge_gate"] };
/** [review] で残すのは [review.security] triggers だけ */
const KEPT_REVIEW = { table: "review.security", key: "triggers" };
/** [pr] reviewers_skip に書ける作業の種類（config.mts の REVIEWER_SKIP_TARGETS と同じ。循環 import を避けてここにも置く） */
const SKIP_TARGETS = ["init", "through", "patch"];

const keyLine = (keys: string[]): RegExp => new RegExp(`^\\s*(${keys.join("|")})\\s*(\\.|=)`);
const ROOT_LINE = keyLine([...RETIRED_TABLES, ...RETIRED_KEYS, "review"]);

interface Block {
  /** 正規化したテーブル名（`conductor.models`）。最初のテーブルより前は undefined */
  path: string | undefined;
  lines: string[];
}

/** 複数行文字列の中の `[...]` を見出しと読まないよう、開閉を数えながらテーブルごとに分ける */
function splitBlocks(content: string): Block[] {
  const blocks: Block[] = [{ path: undefined, lines: [] }];
  let multiline: string | undefined;
  for (const line of content.split("\n")) {
    const header = multiline === undefined ? HEADER.exec(line) : null;
    if (header) blocks.push({ path: (header[1] as string).split(".").map((part) => part.trim()).join("."), lines: [line] });
    else (blocks[blocks.length - 1] as Block).lines.push(line);
    for (const quote of ['"""', "'''"]) {
      if ((line.split(quote).length - 1) % 2 === 1) multiline = multiline === quote ? undefined : multiline ?? quote;
    }
  }
  return blocks;
}

const isComment = (line: string): boolean => line.trim().startsWith("#");

/** テーブルの最後の内容（値の行）より後ろの、空行を挟んだコメント。次のテーブルの前置きなので残す */
function preface(lines: string[]): string[] {
  let index = lines.length;
  while (index > 1 && (lines[index - 1]?.trim() === "" || isComment(lines[index - 1] as string))) index -= 1;
  const tail = lines.slice(index);
  const blank = tail.findIndex((line) => line.trim() === "");
  return blank === -1 ? [] : tail.slice(blank);
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 廃止した設定を除いた表（設定の読み込みと、書き換えの検証が使う）。removed は表示用の名前 */
export function withoutRetired(table: TomlTable): { table: TomlTable; removed: string[] } {
  const rest: TomlTable = { ...table };
  const removed: string[] = [];
  for (const name of RETIRED_TABLES) {
    const value = rest[name];
    if (value === undefined) continue;
    delete rest[name];
    const keys = isTable(value) ? Object.keys(value) : [];
    removed.push(keys.length === 0 ? `[${name}]` : `[${name}] ${keys.join(" / ")}`);
  }
  for (const key of RETIRED_KEYS) {
    if (rest[key] === undefined) continue;
    delete rest[key];
    removed.push(key);
  }
  for (const [name, keys] of Object.entries(RETIRED_SUBKEYS)) {
    const value = rest[name];
    if (!isTable(value)) continue;
    const found = keys.filter((key) => value[key] !== undefined);
    if (found.length === 0) continue;
    rest[name] = Object.fromEntries(Object.entries(value).filter(([key]) => !found.includes(key)));
    removed.push(`[${name}] ${found.join(" / ")}`);
  }
  const review = rest["review"];
  if (review !== undefined) {
    const security = isTable(review) ? review["security"] : undefined;
    const triggers = isTable(security) ? security["triggers"] : undefined;
    const others = isTable(review)
      ? Object.entries(review).flatMap(([key, value]) =>
          key !== "security" ? [key] : isTable(value) ? Object.keys(value).filter((inner) => inner !== "triggers").map((inner) => `security.${inner}`) : [key])
      : ["（値）"];
    if (others.length > 0) {
      if (triggers === undefined) delete rest["review"];
      else rest["review"] = { security: { triggers } };
      removed.push(`[review] ${others.join(" / ")}`);
    }
  }
  const pr = rest["pr"];
  if (isTable(pr) && Array.isArray(pr["reviewers_skip"])) {
    const gone = pr["reviewers_skip"].filter((target) => typeof target === "string" && !SKIP_TARGETS.includes(target));
    if (gone.length > 0) {
      rest["pr"] = { ...pr, reviewers_skip: pr["reviewers_skip"].filter((target) => !gone.includes(target)) };
      removed.push(`[pr] reviewers_skip の ${gone.map((target) => `"${String(target)}"`).join("・")}`);
    }
  }
  return { table: rest, removed };
}

/** 空になったテーブルを除く（見出しだけが残った設定と、テーブルごと消した設定を同じとみなす） */
function pruned(table: TomlTable): TomlTable {
  const out: TomlTable = {};
  for (const [key, value] of Object.entries(table)) {
    if (!isTable(value)) out[key] = value;
    else {
      const inner = pruned(value);
      if (Object.keys(inner).length > 0) out[key] = inner;
    }
  }
  return out;
}

const dropsBlock = (path: string): boolean =>
  RETIRED_TABLES.some((name) => path === name || path.startsWith(`${name}.`)) ||
  ((path === "review" || path.startsWith("review.")) && path !== KEPT_REVIEW.table);

export function removeRetired(content: string): MigrationResult {
  const before = withoutRetired(parseToml(content));
  if (before.removed.length === 0) return { changed: false, removed: [], content };

  const kept: string[][] = [];
  for (const block of splitBlocks(content)) {
    if (block.path === undefined || !dropsBlock(block.path)) {
      const drop =
        block.path === undefined ? ROOT_LINE
        : block.path === KEPT_REVIEW.table ? /^\s*(?!triggers\b)[A-Za-z0-9_-]+\s*=/
        : RETIRED_SUBKEYS[block.path] === undefined ? undefined
        : keyLine(RETIRED_SUBKEYS[block.path] as string[]);
      // [review.security] の triggers は複数行文字列でありうるので、その中の行は消さない
      let multiline = false;
      kept.push(block.lines.filter((line, index) => {
        const inside = multiline;
        if ((line.split('"""').length - 1) % 2 === 1 || (line.split("'''").length - 1) % 2 === 1) multiline = !multiline;
        return drop === undefined || inside || (index === 0 && block.path !== undefined) || !drop.test(line);
      }));
      continue;
    }
    // 見出しの直前にあるコメント（空行を挟まない）は、消すテーブルの説明なので一緒に消す
    const above = kept[kept.length - 1];
    while (above !== undefined && above.length > 0 && isComment(above[above.length - 1] as string)) above.pop();
    kept.push(preface(block.lines));
  }
  const next = kept
    .flat()
    .join("\n")
    .replace(/^(\s*reviewers_skip\s*=\s*\[)([^\]]*)(\])/m, (_, open: string, items: string, close: string) =>
      `${open}${items.split(",").filter((item) => { const name = /^\s*["']([^"']*)["']\s*$/.exec(item)?.[1]; return name === undefined || SKIP_TARGETS.includes(name); }).join(",").trim()}${close}`)
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  const result = content.endsWith("\n") ? `${next}\n` : next;

  if (JSON.stringify(pruned(parseToml(result))) !== JSON.stringify(pruned(before.table))) {
    throw new HikyakuError(
      "設定の書き換えを自動では安全にできませんでした（何も書き換えていません）",
      `次を手で削除してください: ${before.removed.join("、")}`,
    );
  }
  return { changed: true, removed: before.removed, content: result };
}
