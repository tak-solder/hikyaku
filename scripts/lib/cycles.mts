/**
 * cycles.md の読み書き。
 *
 * サイクルレベルの状態はすべてここに集約する。status はサイクルの生涯で
 * 2回しか変わらない（create で active、close で closed）ため、分散させる理由がない。
 *
 * hikyaku 列には「作成時のバージョン」を記録する。ディレクトリレイアウトや
 * ファイル形式は作成時に決まるので、それを解釈するために必要。以後は更新しない。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HikyakuError } from "./errors.mts";
import { findTableByHeaders, renderTable } from "./markdown.mts";

/** 保存する状態は3値だけ。フェーズは導出するので持たない */
export type CycleStatus = "active" | "closed" | "abandoned";
const CYCLE_STATUSES: CycleStatus[] = ["active", "closed", "abandoned"];

const CYCLES_HEADERS = [
  "ID",
  "slug",
  "status",
  "profile",
  "hikyaku",
  "チケット",
  "外部",
  "依存",
  "開始",
  "完了",
  "要約",
];

/**
 * テーブルを特定するための最小の見出し。
 *
 * 列の並びで読まず見出し名で引くので、列が増えても既存の cycles.md を
 * 読めなくならない（外部列を後から足せたのはこのため）。
 */
const CYCLES_MATCH_HEADERS = ["ID", "slug", "status"];

export interface CycleRecord {
  id: string;
  slug: string;
  status: CycleStatus;
  profile: string;
  /** 作成時の Hikyaku バージョン */
  hikyaku: string;
  ticket: string;
  /** Hikyaku が起票したサイクルの GitHub issue への参照 */
  external: string;
  /** 依存するサイクルの ID。サイクルレベルに留める（ビルドレベルは持たない） */
  dependsOn: string[];
  started: string;
  finished: string;
  summary: string;
}

/** ディレクトリ名 = {ID}-{slug} */
export function cycleDirName(record: Pick<CycleRecord, "id" | "slug">): string {
  return `${record.id}-${record.slug}`;
}

export function cycleDir(hikyakuRoot: string, record: Pick<CycleRecord, "id" | "slug">): string {
  return join(hikyakuRoot, "cycles", cycleDirName(record));
}

export function cyclesPath(hikyakuRoot: string): string {
  return join(hikyakuRoot, "cycles.md");
}

/**
 * ID / slug / ディレクトリ名からサイクルを引く。
 *
 * slug は全履歴で一意ではない（closed になった slug は再利用できる）。
 * 単に最初の1件を返すと、同名で作り直したサイクルを指したつもりが、
 * 古い closed のサイクルを操作してしまう。複数当たったときは active を採り、
 * それでも決まらなければ推測せずに候補を挙げて尋ねる。
 */
export function findCycleByKey(records: CycleRecord[], key: string): CycleRecord | undefined {
  const exact = records.find((record) => record.id === key || cycleDirName(record) === key);
  if (exact) return exact;

  const bySlug = records.filter((record) => record.slug === key);
  if (bySlug.length <= 1) return bySlug[0];

  const active = bySlug.filter((record) => record.status === "active");
  if (active.length === 1) return active[0];

  throw new HikyakuError(
    `slug が複数のサイクルに一致します: ${key}`,
    [
      "ディレクトリ名か ID で指定してください:",
      ...bySlug.map((record) => `  ${cycleDirName(record)}（${record.status}）`),
    ].join("\n"),
  );
}

/**
 * 依存列の値（ID・ディレクトリ名・slug）が指すサイクル。3.2 までは依存列が表示だけだったので、手で ID 以外を
 * 書いたものもある。解決できない・曖昧なら undefined
 */
export function dependencyTarget(records: CycleRecord[], value: string): CycleRecord | undefined {
  try {
    return findCycleByKey(records, value);
  } catch {
    return undefined;
  }
}

/**
 * 同じサイクルの行か。ID だけで比べない: 並行するサイクルが同じ ID を取り、マージの衝突を両方残して解くと、
 * cycles.md に同じ ID の行が2つ並ぶ（validate が報告する）。ID で書き戻すと、別のサイクルの行まで上書きする
 */
export function sameCycle(a: Pick<CycleRecord, "id" | "slug">, b: Pick<CycleRecord, "id" | "slug">): boolean {
  return cycleDirName(a) === cycleDirName(b);
}

/** 2つ以上の行にある ID（cycles.md の並び順） */
export function duplicateCycleIds(records: CycleRecord[]): string[] {
  const ids = records.map((record) => record.id);
  return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
}

/** 依存列の値は ID 以外（ディレクトリ名・slug）でも書かれうるので、解決した ID で辿る */
function dependencyEdges(records: CycleRecord[]): Map<string, string[]> {
  return new Map(records.map((record) => [record.id, record.dependsOn.map((value) => dependencyTarget(records, value)?.id ?? value)]));
}

function loopFrom(edges: Map<string, string[]>, start: string): string[] | undefined {
  const visit = (id: string, path: string[], seen: Set<string>): string[] | undefined => {
    for (const next of edges.get(id) ?? []) {
      if (next === start) return [...path, next];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = visit(next, [...path, next], seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(start, [start], new Set());
}

/** start から依存を辿って start に戻る経路（循環）。無ければ undefined */
export function dependencyLoop(records: CycleRecord[], start: string): string[] | undefined {
  return loopFrom(dependencyEdges(records), start);
}

/** 依存の循環のすべて。同じサイクルの組を通る循環は1つにまとめる。自分自身への依存は別に報告するので含めない */
export function dependencyLoops(records: CycleRecord[]): string[][] {
  const edges = dependencyEdges(records);
  const found = new Map<string, string[]>();
  for (const id of edges.keys()) {
    const loop = loopFrom(edges, id);
    if (loop === undefined || loop.length <= 2) continue;
    const key = [...new Set(loop)].sort().join(",");
    if (!found.has(key)) found.set(key, loop);
  }
  return [...found.values()];
}

const EMPTY_CELLS = new Set(["", "—", "-"]);

function cellText(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  return EMPTY_CELLS.has(trimmed) ? "" : trimmed;
}

export function parseCycles(source: string): CycleRecord[] {
  const table = findTableByHeaders(source, CYCLES_MATCH_HEADERS);
  if (!table) {
    throw new HikyakuError(
      "cycles.md に想定するテーブルが見つかりません",
      `見出しを次の並びにしてください: | ${CYCLES_HEADERS.join(" | ")} |`,
    );
  }

  const column = (name: string): number => table.headers.indexOf(name);
  const at = (row: string[], name: string): string => {
    const index = column(name);
    return index === -1 ? "" : cellText(row[index]);
  };

  return table.rows
    .map((row) => {
      const rawStatus = at(row, "status");
      // 不正な status を黙って active に落とすと、次の書き込みでその値が永続化され、
      // closed のはずのサイクルが復活してしまう。誤りは黙って直さず報告する。
      if (!(CYCLE_STATUSES as string[]).includes(rawStatus)) {
        throw new HikyakuError(
          `cycles.md の status が不正です: ${JSON.stringify(rawStatus)}（サイクル ${at(row, "ID")}）`,
          `使用できる値: ${CYCLE_STATUSES.join(" | ")}`,
        );
      }
      return {
        id: at(row, "ID"),
        slug: at(row, "slug"),
        status: rawStatus as CycleStatus,
        profile: at(row, "profile"),
        hikyaku: at(row, "hikyaku"),
        ticket: at(row, "チケット"),
        external: at(row, "外部"),
        dependsOn: at(row, "依存")
          .split(/[,、]/)
          .map((item) => item.trim())
          .filter((item) => item !== ""),
        started: at(row, "開始"),
        finished: at(row, "完了"),
        summary: at(row, "要約"),
      };
    })
    .filter((record) => record.id !== "");
}

export function loadCycles(hikyakuRoot: string): CycleRecord[] {
  const path = cyclesPath(hikyakuRoot);
  if (!existsSync(path)) {
    throw new HikyakuError(
      `cycles.md が見つかりません: ${path}`,
      "/hikyaku:init を実行して生成してください。",
    );
  }
  return parseCycles(readFileSync(path, "utf8"));
}

function toRow(record: CycleRecord): string[] {
  const dash = (value: string): string => (value === "" ? "—" : value);
  return [
    record.id,
    record.slug,
    record.status,
    dash(record.profile),
    dash(record.hikyaku),
    dash(record.ticket),
    dash(record.external),
    record.dependsOn.length > 0 ? record.dependsOn.join(", ") : "—",
    dash(record.started),
    dash(record.finished),
    dash(record.summary),
  ];
}

/** cycles.md の全文を生成する（本文の説明は固定） */
export function renderCyclesFile(records: CycleRecord[]): string {
  const sorted = [...records].sort((a, b) => a.id.localeCompare(b.id));
  return [
    "# サイクル一覧",
    "",
    "このリポジトリで実施した / 実施中のサイクルの索引です。",
    "並行サイクルの検出はこのファイルを起点に行います。",
    "",
    "| 列 | 意味 |",
    "| --- | --- |",
    "| `status` | `active` 進行中 / `closed` 永続ドキュメントへの昇格まで完了 / `abandoned` 中止 |",
    "| `profile` | v3 までのサイクルが選んだプロファイル。v4 では使わない（以前のサイクルの記録として残す） |",
    "| `hikyaku` | 作成時の Hikyaku バージョン。ディレクトリ構造の解釈に使う。以後更新しない |",
    "| `チケット` | このサイクルの発端になった外部チケット（人が作ったもの） |",
    "| `外部` | Hikyaku が起票したサイクルの GitHub issue。可視化のためのビューで、判定には使わない |",
    "| `依存` | 依存するサイクルの ID。依存先が `active` の間は、このサイクルを始められない（`closed` か `abandoned` になれば始められる） |",
    "",
    renderTable(CYCLES_HEADERS, sorted.map(toRow)),
    "",
  ].join("\n");
}

/** 次のサイクル ID（3桁ゼロ埋め）。taken は、手元の一覧に無いが使われている番号（origin のブランチの名前から読んだもの） */
export function nextCycleId(records: CycleRecord[], taken: string[] = []): string {
  const max = [...records.map((record) => record.id), ...taken].reduce((acc, id) => {
    const value = Number.parseInt(id, 10);
    return Number.isInteger(value) ? Math.max(acc, value) : acc;
  }, 0);
  return String(max + 1).padStart(3, "0");
}

/**
 * ブランチの名前に入っているサイクル名（`015-import/through` の `015-import`）。別のブランチで進行中のサイクルは、マージされるまで
 * 手元の cycles.md に無いので、名前から読む（番号が重なると、マージのときにディレクトリと一覧がぶつかる）。
 * 接頭辞と区切りはサイクルごとに変えられるので、決め打ちにせず、番号-slug の後ろにフェーズ名が続く形を拾う
 */
export function cycleNamesInBranches(names: string[]): string[] {
  const found = names.flatMap((name) => /(?:^|[^A-Za-z0-9])(\d{3,}-[a-z0-9][a-z0-9-]*?)[^A-Za-z0-9-]+(?:through|plan|architect|build-\d+|close|conductor)$/.exec(name)?.[1] ?? []);
  return [...new Set(found)];
}

/** slug に使える文字へ正規化する（ブランチ名の解析を壊さないため） */
export function normalizeSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (slug === "") {
    throw new HikyakuError(
      `slug に使える文字が含まれていません: ${raw}`,
      "英数字とハイフンで指定してください（例: billing, user-auth）。",
    );
  }
  return slug;
}
