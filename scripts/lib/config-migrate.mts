/**
 * 以前の版の設定の扱い（ここ1か所に置く）。
 *
 * 1. v3 の設定のうち v4 で廃止したものは、読み込みで読み飛ばし（withoutRetired）、リポジトリルートの設定ファイルから
 *    消す（removeRetired）。
 * 2. v2 以前の設定と置き場（下の LEGACY_*）は、読み替えも読み飛ばしもせず、先に v3 に更新するよう1つの案内で止める
 *    （withoutLegacy・legacyPlaces・legacyError）。v4 は v2 以前からの直接の更新を扱わない。
 *
 * v4 で廃止したもの:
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

import { existsSync } from "node:fs";
import { join } from "node:path";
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

// ---------------------------------------------------------------------------
// v2 以前の設定と置き場

/** v2 以前のトップレベルのキーとテーブル（doc_root・issue_backend は v1、bp_max・[bp_actual] は v2） */
const LEGACY_KEYS = ["doc_root", "issue_backend", "bp_max", "bp_actual"];
/** v2 以前の、テーブルの中のキー（[context] は v2 の目安と帯、[external] は Asana への投影） */
const LEGACY_SUBKEYS: Record<string, string[]> = {
  context: ["merge_below", "split_above", "approval", "implement", "review"],
  external: ["asana_project_gid"],
};
/** いまもあるキーの、v2 以前の値 */
const LEGACY_VALUES = [{ table: "external", key: "target", value: "asana" }];
/**
 * ワークスペース（HIKYAKU_ROOT）に残る v2 以前の置き場。blocks は、残っていると設定の読み込みを止めるか
 * （中間層の設定は、書いた値が効かないので止める。BP 基準表は読まれないだけなので doctor が知らせる）
 */
const LEGACY_PLACES = [
  { name: ".hikyaku.config", blocks: true },
  { name: "bp-guide", blocks: false },
];

/** v2 以前の設定を除いた表（元の表は変えない）と、見つけたものの名前 */
export function withoutLegacy(table: TomlTable): { table: TomlTable; found: string[] } {
  const rest: TomlTable = structuredClone(table);
  const found: string[] = [];
  for (const key of LEGACY_KEYS) {
    const value = rest[key];
    if (value === undefined) continue;
    delete rest[key];
    found.push(isTable(value) ? `[${key}]` : key);
  }
  for (const [name, keys] of Object.entries(LEGACY_SUBKEYS)) {
    const value = rest[name];
    if (!isTable(value)) continue;
    const present = keys.filter((key) => value[key] !== undefined);
    for (const key of present) delete value[key];
    if (present.length > 0) found.push(`[${name}] ${present.join(" / ")}`);
  }
  for (const { table: name, key, value } of LEGACY_VALUES) {
    const inner = rest[name];
    if (!isTable(inner) || inner[key] !== value) continue;
    delete inner[key];
    found.push(`[${name}] ${key} = "${value}"`);
  }
  return { table: rest, found };
}

/** ワークスペースに残っている v2 以前の置き場（パスと、読み込みを止めるか） */
export function legacyPlaces(hikyakuRoot: string): { path: string; blocks: boolean }[] {
  return LEGACY_PLACES.map(({ name, blocks }) => ({ path: join(hikyakuRoot, name), blocks })).filter((place) => existsSync(place.path));
}

/**
 * v2 以前の設定・置き場が残っているときの、ただ1つの案内。キーごとの移行手順は v2 → v3 の移行ガイドにあり、
 * v4 はそれを持たない。where は設定ファイルのパス（置き場なら省く）
 */
export function legacyError(found: string[], where?: string): HikyakuError {
  return new HikyakuError(
    `${where === undefined ? "" : `${where}: `}v2 以前の設定（${found.join("、")}）が残っています`,
    [
      "v4 は v2 以前からの直接の更新を扱いません。先に v3 に更新して移行を終えてから、v4 に更新してください",
      "（docs/migration/v2-to-v3.md、docs/migration/v3-to-v4.md）。",
    ].join("\n"),
  );
}
