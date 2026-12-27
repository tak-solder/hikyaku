/**
 * Markdown テーブルの読み書き。
 *
 * document-guide.md と cycles.md はどちらも Markdown テーブルを
 * 構造化データとして使うため、解析と再生成をここに集約する。
 *
 * テーブル以外の本文（見出し・説明文・Mermaid ブロックなど）は
 * 書き換え時にそのまま保持する。人間が書いた部分を壊さないため。
 */

export interface MarkdownTable {
  headers: string[];
  rows: string[][];
  /** 元のソースにおける開始行（0 始まり） */
  startLine: number;
  /** 元のソースにおける終了行（0 始まり、この行を含む） */
  endLine: number;
}

const SEPARATOR_ROW = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** `|` 区切りのセルへ分割する（`\|` はエスケープとして扱う） */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (ch === "\\" && line[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current);

  // 行頭・行末の `|` による空セルを落とす
  if (cells.length > 0 && cells[0]?.trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]?.trim() === "") cells.pop();
  return cells.map((cell) => cell.trim());
}

/**
 * `|` を含むだけでは表の行と見なさない。表の直後に空行を挟まず本文が続くと、
 * 本文中の `|` で行が丸ごと表に取り込まれる（cycles.md なら status 不正で全コマンドが止まる）
 */
function isTableRow(line: string): boolean {
  return line.trimStart().startsWith("|");
}

/** ソース中のすべての Markdown テーブルを見つける */
export function parseTables(source: string): MarkdownTable[] {
  const lines = source.split("\n");
  const tables: MarkdownTable[] = [];

  for (let i = 0; i < lines.length - 1; i += 1) {
    const header = lines[i] as string;
    const separator = lines[i + 1] as string;
    if (!isTableRow(header) || !SEPARATOR_ROW.test(separator)) continue;

    const headers = splitRow(header);
    if (headers.length === 0) continue;

    const rows: string[][] = [];
    let end = i + 1;
    for (let j = i + 2; j < lines.length; j += 1) {
      const line = lines[j] as string;
      if (!isTableRow(line) || line.trim() === "") break;
      rows.push(splitRow(line));
      end = j;
    }

    tables.push({ headers, rows, startLine: i, endLine: end });
    i = end;
  }

  return tables;
}

/** 見出しの並びが一致する最初のテーブルを探す */
export function findTableByHeaders(source: string, required: string[]): MarkdownTable | undefined {
  return parseTables(source).find((table) =>
    required.every((name, index) => table.headers[index] === name),
  );
}

/** セル内の `|` をエスケープする */
export function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

/**
 * 表示幅を揃えた Markdown テーブルを生成する。
 *
 * セル内の `|` は必ずエスケープする。エスケープを忘れると行が余分な列に割れ、
 * 再パース時に値が隣の列へずれる（cycles.md では、要約の `|` で status の列がずれる）。静かなデータ破壊になる。
 */
export function renderTable(headers: string[], rows: string[][]): string {
  const escapedHeaders = headers.map(escapeCell);
  const escapedRows = rows.map((row) => padRow(row, headers.length).map(escapeCell));
  const all = [escapedHeaders, ...escapedRows];
  const widths = escapedHeaders.map((_, column) => Math.max(...all.map((row) => cellWidth(row[column] ?? ""))));

  const line = (cells: string[]): string =>
    `| ${cells.map((cell, i) => cell + " ".repeat(Math.max((widths[i] ?? 0) - cellWidth(cell), 0))).join(" | ")} |`;

  const separator = `| ${widths.map((w) => "-".repeat(Math.max(w, 3))).join(" | ")} |`;
  return [line(escapedHeaders), separator, ...escapedRows.map(line)].join("\n");
}

function padRow(row: string[], length: number): string[] {
  const out = [...row];
  while (out.length < length) out.push("");
  return out.slice(0, length);
}

function cellWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width +=
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
        ? 2
        : 1;
  }
  return width;
}

/**
 * マーカーで囲まれたブロックを差し替える。無ければ末尾に追加する。
 * 人間が書いた部分を壊さずに冪等な更新を行うための仕組み。
 */
export function upsertMarkerBlock(
  source: string,
  marker: string,
  body: string,
): { content: string; created: boolean } {
  const begin = `<!-- ${marker}:begin -->`;
  const end = `<!-- ${marker}:end -->`;
  const block = `${begin}\n${body.trimEnd()}\n${end}`;

  const beginIndex = source.indexOf(begin);
  const endIndex = source.indexOf(end);

  if (beginIndex !== -1 && endIndex !== -1 && endIndex > beginIndex) {
    const before = source.slice(0, beginIndex);
    const after = source.slice(endIndex + end.length);
    return { content: `${before}${block}${after}`, created: false };
  }

  const trimmed = source.replace(/\s+$/, "");
  const separator = trimmed === "" ? "" : "\n\n";
  return { content: `${trimmed}${separator}${block}\n`, created: true };
}

// ---------------------------------------------------------------------------
// コードブロックと「なし」

/**
 * 行ごとに、コードブロック（囲みの行を含む）の中かどうか。コードブロックの判定はここだけに置く
 * （場所ごとに違うと、ある検査は例として読み飛ばし、別の検査は本文として拾う）。
 *
 * 開くのは ``` か ~~~ の3つ以上（字下げは問わない。箇条書きの中の囲みも読む）。閉じるのは、開いたのと同じ文字で、
 * 同じ長さ以上の、後ろに何も続かない行だけ（``` の中の ~~~ や、```` の中の ``` では閉じない）。
 * バッククォートの囲みは、同じ行の後ろにバッククォートがあれば開かない（行頭のインラインコード）。
 * 閉じていない囲みは、文書の終わりまでを中とする
 */
export function fenceMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
    const run = marker?.[1] ?? "";
    const rest = marker?.[2] ?? "";
    if (fence !== undefined) {
      if (run[0] === fence.char && run.length >= fence.length && rest.trim() === "") fence = undefined;
      mask.push(true);
    } else if (marker !== null && !(run[0] === "`" && rest.includes("`"))) {
      fence = { char: run[0] as string, length: run.length };
      mask.push(true);
    } else {
      mask.push(false);
    }
  }
  return mask;
}

/** 「なし」とだけ書いた項目（`なし`・`無し`・`該当なし`。句点は問わない）。理由を添えたものは項目として読む */
export function isNone(text: string): boolean {
  return /^(なし|無し|該当なし)[。.]?$/.test(text.trim());
}
