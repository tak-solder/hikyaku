/**
 * サイクルの段階の導出。
 *
 * 状態ファイルは持たない。段階はファイルの存在から導く。重複した状態は必ず腐り、しかも腐っていることに
 * 気づけないため。手順の中の現在地（どのステップか）は、progress.jsonl から step where が導く。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CycleRecord } from "./cycles.mts";
import { readProgress } from "./progress.mts";

type DerivedPhase = "planning" | "designing" | "building" | "legacy" | "closed" | "abandoned";

interface CycleState {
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
  // v4 の手順の記録があれば、v4 で進めているサイクル。残さない文書（build-01/ など）が紛れても v3 の経路とは読まない
  // （pr の報告が、残さない文書として挙げる）
  if (startedThrough(cycleDirectory)) return false;
  if (existsSync(join(cycleDirectory, "tasklist.md")) || existsSync(join(cycleDirectory, "return.md"))) return true;
  if (existsSync(join(cycleDirectory, "design", "progress.jsonl"))) return true;
  return existsSync(cycleDirectory) && readdirSync(cycleDirectory).some((name) => /^build-\d{2,}$/.test(name));
}

function startedThrough(cycleDirectory: string): boolean {
  try {
    return readProgress(cycleDirectory).some((event) => event.skill === "through");
  } catch {
    return false;
  }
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

/**
 * v4 の手順で進められないサイクルなら、その案内。作成時の版のメジャーが 2 以下（版の記録が無いものを含む）か、
 * v3 の経路で設計かビルドを始めたサイクルが当たる。start・step next・step report・step where は、この1つの判定を使う
 */
export function legacyCycleMessage(cycle: { name: string; directory: string; record: Pick<CycleRecord, "hikyaku"> } | undefined): string | undefined {
  if (cycle === undefined) return undefined;
  const version = cycle.record.hikyaku;
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  if (!Number.isInteger(major) || major < 3) {
    const label = version === "" ? "作成時の版が記録されていない版" : `v${version}`;
    return [
      `サイクル ${cycle.name} は ${label} で作成されています。v4 の手順では扱いません。`,
      "v2 で始めたサイクルは v2 のまま終えてください（docs/migration/v2-to-v3.md）。",
    ].join("\n");
  }
  if (isLegacyCycle(cycle.directory)) return `サイクル ${cycle.name} は、${LEGACY_NOTICE}（docs/migration/v3-to-v4.md）。`;
  return undefined;
}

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
