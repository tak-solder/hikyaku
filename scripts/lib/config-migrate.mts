/**
 * 廃止した [conductor] の設定を、リポジトリルートの設定ファイルから消す。
 *
 * ユーザーの設定ファイルなので、書き換えは最小にする。TOML を組み直さず、[conductor] と [conductor.*] のテーブル、
 * ドット記法の conductor の行、[pr] reviewers_skip の conductor だけを消し、ほかの行とコメントには触らない。
 * 書き換えたあとの内容を解析し直して、消えたことと、ほかの値が変わっていないことを確かめてから返す。
 */

import { HikyakuError } from "./errors.mts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.mts";

export interface MigrationResult {
  /** 消すものが無ければ false（書き込む必要が無い） */
  changed: boolean;
  /** 消すもの（表示用） */
  removed: string[];
  /** 書き換えたあとの内容 */
  content: string;
}

const HEADER = /^\s*\[\[?\s*([A-Za-z0-9_.\- ]+?)\s*\]\]?\s*(#.*)?$/;
const ROOT_LINE = /^\s*conductor\s*(\.|=)/;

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
export function withoutConductor(table: TomlTable): { table: TomlTable; removed: string[] } {
  const { conductor, ...rest } = table;
  const removed: string[] = [];
  if (conductor !== undefined) {
    const keys = isTable(conductor) ? Object.keys(conductor) : [];
    removed.push(keys.length === 0 ? "[conductor]" : `[conductor] ${keys.join(" / ")}`);
  }
  const pr = rest["pr"];
  if (isTable(pr) && Array.isArray(pr["reviewers_skip"]) && pr["reviewers_skip"].includes("conductor")) {
    rest["pr"] = { ...pr, reviewers_skip: pr["reviewers_skip"].filter((target) => target !== "conductor") };
    removed.push('[pr] reviewers_skip の "conductor"');
  }
  return { table: rest, removed };
}

export function removeConductor(content: string): MigrationResult {
  const before = withoutConductor(parseToml(content));
  if (before.removed.length === 0) return { changed: false, removed: [], content };

  const kept: string[][] = [];
  for (const block of splitBlocks(content)) {
    if (block.path !== "conductor" && !block.path?.startsWith("conductor.")) {
      kept.push(block.path === undefined ? block.lines.filter((line) => !ROOT_LINE.test(line)) : [...block.lines]);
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
      `${open}${items.split(",").filter((item) => !/^\s*["']conductor["']\s*$/.test(item)).join(",").trim()}${close}`)
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  const result = content.endsWith("\n") ? `${next}\n` : next;

  if (JSON.stringify(parseToml(result)) !== JSON.stringify(before.table)) {
    throw new HikyakuError(
      "設定の書き換えを自動では安全にできませんでした（何も書き換えていません）",
      `次を手で削除してください: ${before.removed.join("、")}`,
    );
  }
  return { changed: true, removed: before.removed, content: result };
}
