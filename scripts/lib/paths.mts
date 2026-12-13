/**
 * パス解決。
 *
 * - プラグインルート: このスクリプト自身の位置から導出する
 * - リポジトリルート: .git を上方向に探索する（git バイナリに依存しない）
 * - HIKYAKU_ROOT:  --root → config の hikyaku_root → 上方向探索 の順
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HikyakuError } from "./errors.mts";

/** プラグインのルート（scripts/lib/ から2階層上） */
export function pluginRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** plugin.json に記載されたバージョン */
export function pluginVersion(): string {
  const manifest = join(pluginRoot(), ".claude-plugin", "plugin.json");
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** 指定ディレクトリから上方向に、述語を満たす最初のディレクトリを探す */
function searchUpward(from: string, matches: (dir: string) => boolean): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (matches(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * リポジトリ相対パス。TOML の文字列・`git show <ref>:<path>`・GitHub の URL に
 * 埋めるので、区切りは OS に依らず常に `/`（Windows の `\` は TOML では
 * エスケープ、git では無効なパスになる）。同じ場所なら `.`
 */
export function repoRelative(repoRootPath: string, target: string): string {
  return relative(repoRootPath, target).split(sep).join("/") || ".";
}

/** .git を上方向に探索する。見つからなければ cwd を返す */
export function repoRoot(from: string = process.cwd()): string {
  return searchUpward(from, (dir) => existsSync(join(dir, ".git"))) ?? resolve(from);
}

/** HIKYAKU_ROOT らしさの判定に使うマーカー */
const ROOT_MARKERS = ["document-guide.md", "cycles.md"];

/**
 * HIKYAKU_ROOT を上方向探索で見つける。
 *
 * 解決経路には使わない（正はリポジトリルートの .hikyaku.config の hikyaku_root）。
 * 設定が無い / 食い違うときに doctor が候補を示すための診断用。
 *
 * .hikyaku.config はマーカーにしない。サイクルディレクトリにも置けるようになったため、
 * 見つけたものが HIKYAKU_ROOT だとは限らない。
 */
export function findHikyakuRoot(from: string = process.cwd()): string | undefined {
  return searchUpward(from, (dir) =>
    ROOT_MARKERS.some((marker) => existsSync(join(dir, marker))),
  );
}

/** HIKYAKU_ROOT が実在し、マーカーを持つか検証する */
export function assertHikyakuRoot(root: string): void {
  if (!existsSync(root)) {
    throw new HikyakuError(
      `HIKYAKU_ROOT が存在しません: ${root}`,
      "パスを確認するか、/hikyaku:init で初期化してください。",
    );
  }
  const hasMarker = ROOT_MARKERS.some((marker) => existsSync(join(root, marker)));
  if (!hasMarker) {
    throw new HikyakuError(
      `${root} は Hikyaku ワークスペースとして初期化されていません`,
      "/hikyaku:init を実行してください。",
    );
  }
}

/** CLI を起動したときの作業ディレクトリ（--cwd で移る前）。ファイルの引数はここから解決する */
let invocationCwd: string | undefined;

export function setInvocationCwd(path: string): void {
  invocationCwd = path;
}

/**
 * ファイルの引数（相対パス）を、CLI を起動した場所から解決する。--cwd で作業ディレクトリを移しても、
 * 監督が手元に書いた回答や結果のファイルを指せるようにするため
 */
export function fromInvocation(path: string): string {
  return isAbsolute(path) ? path : resolve(invocationCwd ?? process.cwd(), path);
}
