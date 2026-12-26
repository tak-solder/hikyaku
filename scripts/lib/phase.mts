/**
 * サイクルの段階の導出。
 *
 * 状態ファイルは持たない。段階はファイルの存在から導く。重複した状態は必ず腐り、しかも腐っていることに
 * 気づけないため。手順の中の現在地（どのステップか）は、progress.jsonl から step where が導く。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CycleRecord } from "./cycles.mts";

export type DerivedPhase = "planning" | "designing" | "building" | "legacy" | "closed" | "abandoned";

export interface CycleState {
  phase: DerivedPhase;
  /** 次に作る文書。undefined なら、その段階の文書は揃っている */
  resumeAt: string | undefined;
}

const USER_STORIES = "planning/user-stories.md";
const DESIGN_DELTA_PATH = "design/design-delta.md";

/**
 * v3 までの、フェーズごとの経路で設計かビルドを始めたサイクルか。v4 はこの形のサイクルを進められない
 * （tasklist.md・build-NN/・差し戻しの記録を読む処理は、ここ1か所だけに置く）
 */
export function isLegacyCycle(cycleDirectory: string): boolean {
  if (existsSync(join(cycleDirectory, "tasklist.md")) || existsSync(join(cycleDirectory, "return.md"))) return true;
  if (existsSync(join(cycleDirectory, "design", "progress.jsonl"))) return true;
  return existsSync(cycleDirectory) && readdirSync(cycleDirectory).some((name) => /^build-\d{2,}$/.test(name));
}

/** closed / abandoned は保存された status をそのまま返す（導出できないため） */
export function deriveState(cycleDirectory: string, record: CycleRecord): CycleState {
  if (record.status === "closed" || record.status === "abandoned") return { phase: record.status, resumeAt: undefined };
  if (isLegacyCycle(cycleDirectory)) return { phase: "legacy", resumeAt: undefined };
  if (!existsSync(join(cycleDirectory, USER_STORIES))) return { phase: "planning", resumeAt: USER_STORIES };
  if (!existsSync(join(cycleDirectory, DESIGN_DELTA_PATH))) return { phase: "designing", resumeAt: DESIGN_DELTA_PATH };
  return { phase: "building", resumeAt: undefined };
}

export const LEGACY_NOTICE = "v3 までの経路で設計かビルドを始めたサイクルです。v4 では進められないので、v3 で終えてください";

/** 状態に対応する次の実行コマンドの案内。スキルは HIKYAKU_ROOT を引数に取らないので、渡すのはサイクルだけ */
export function suggestFor(state: CycleState, cycle: string): string {
  if (state.phase === "closed" || state.phase === "abandoned") return "（このサイクルは終了しています）";
  if (state.phase === "legacy") return `（${LEGACY_NOTICE}）`;
  return `/hikyaku:cycle ${cycle}`;
}

/** 表示用の段階 */
export function phaseLabel(state: CycleState): string {
  return state.phase === "legacy" ? "v3 の経路で進行中" : state.phase;
}
