/**
 * patch（/hikyaku:patch）の作業単位の場所。
 *
 * patch はサイクルを要しない小さな変更で、サイクルに属さない。記録（progress.jsonl）は
 * {HIKYAKU_ROOT}/patches/{YYYYMM}/{slug}/ に置く。
 *
 * 以前の版には、進行中のサイクルに属す patch があり、記録をサイクルのディレクトリの下
 * （cycles/{NNN}-{slug}/patches/{YYYYMM}/{slug}/）に置いていた。その手順はもう進めないが、閉じたサイクルの
 * 決定の記録（decisions.jsonl）は読む（listPatchUnits を ledger.mts の unitDirectories が使う）。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isPatchPhase, parseBranch, parsePatchPhase, type Phase } from "./branch.mts";
import type { ResolvedConfig } from "./config.mts";
import { localDate } from "./dates.mts";
import { currentBranch } from "./git.mts";

export const PATCHES_DIR = "patches";

/** 作業単位のディレクトリ（HIKYAKU_ROOT からの相対パス） */
export function patchUnitDirectory(phase: string): string | undefined {
  const id = parsePatchPhase(phase);
  return id === undefined ? undefined : join(PATCHES_DIR, id.month, id.slug);
}

/** patches/{YYYYMM}/{slug} の相対パスから、patch のフェーズを逆に引く */
export function patchPhaseOf(relative: string): Phase | undefined {
  const parts = relative.split(/[\\/]/);
  if (parts.length !== 3 || parts[0] !== PATCHES_DIR) return undefined;
  const phase = `patch-${parts[1]}-${parts[2]}`;
  return parsePatchPhase(phase) === undefined ? undefined : phase as Phase;
}

/** その base（以前の版のサイクルのディレクトリ）の下にある patch の作業単位（相対パス）。記録を読むためだけに使う */
export function listPatchUnits(base: string): string[] {
  const root = join(base, PATCHES_DIR);
  if (!existsSync(root)) return [];
  const units: string[] = [];
  for (const month of readdirSync(root, { withFileTypes: true })) {
    if (!month.isDirectory() || !/^\d{6}$/.test(month.name)) continue;
    for (const entry of readdirSync(join(root, month.name), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relative = join(PATCHES_DIR, month.name, entry.name);
      if (patchPhaseOf(relative) !== undefined) units.push(relative);
    }
  }
  return units.sort();
}

/** 今日の年月（YYYYMM）。新しい patch の名前に使う */
export function currentMonth(now: Date = new Date()): string {
  return localDate(now).slice(0, 7).replace("-", "");
}

/** 現在のブランチが patch のブランチなら、そのフェーズ。ブランチ名はルートの [branch] で読む */
export function currentPatchPhase(config: ResolvedConfig): Phase | undefined {
  const branch = currentBranch(config.repoRoot);
  if (branch === undefined) return undefined;
  const parsed = parseBranch(config.branch, branch);
  return parsed !== undefined && isPatchPhase(parsed.phase) ? parsed.phase : undefined;
}

/** その patch の記録のディレクトリがあるか */
export function patchRecordExists(hikyakuRoot: string, phase: string): boolean {
  const relative = patchUnitDirectory(phase);
  return relative !== undefined && existsSync(join(hikyakuRoot, relative));
}
