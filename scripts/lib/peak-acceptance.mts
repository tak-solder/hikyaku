/**
 * 予測ピークが見積もりの上限を超えたまま進めることへの、ユーザーの合意。
 *
 * builder は見積もり直した予測ピークが上限（[context] limit）を超えると、分割の検討に進むかをユーザーに尋ねる（split）。
 * 一度「分割せずに進める」と決めたあとに同じ大きさで尋ね直さないよう、合意したピークを記録から導く
 * （状態は保存しない）。合意は次の2つで、どちらもユーザー自身の決定だけを数える。
 *
 *   split  builder の split を見送った（skipped）。そのときに最後に報告していた予測ピーク
 *   G6     ビルド分割の承認（build-manager の G6）を、監督ではなくユーザーが承認した。tasklist.md の
 *          このビルドの予測ピークが上限（[context] limit）を超えていれば、その値で合意したとみなす
 *
 * G6 は、architect（design/）とこのビルド（build-NN/）の記録のうち最後の承認だけを見る。tasklist.md の行は
 * G6 を経てしか変わらないので、最後の承認がいまの行を承認している。最後の承認が監督の答え（conductor の子が
 * ledger conductor-answer で記録した、ask が G6 の決定）なら、それより前のユーザーの承認は数えない（安全側）。
 */

import { join } from "node:path";
import type { DecideRecord } from "./ledger.mts";
import { readLedger } from "./ledger.mts";
import { readProgress, type ProgressEvent } from "./progress.mts";
import type { StepContext } from "./steps/engine.mts";
import { buildDirName, normalizeBuildId } from "./tasklist.mts";

export interface PeakAcceptance {
  /** 合意した予測ピーク（トークン） */
  peak: number;
  /** どこで合意したか */
  source: "split" | "G6";
}

export interface AcceptanceInput {
  /** このビルドの記録（build-NN/progress.jsonl） */
  buildEvents: ProgressEvent[];
  /** architect の記録（design/progress.jsonl） */
  designEvents: ProgressEvent[];
  /** 監督の答え（by: supervisor の決定）。作業単位は unit で見分ける */
  supervisorDecisions: DecideRecord[];
  /** このビルドの作業単位（build-01 など） */
  unit: string;
  /** tasklist.md のこのビルドの予測ピーク */
  tasklistPeak: number | undefined;
  /** builder が分割を尋ねる上限（[context] limit） */
  limit: number;
}

export const ACCEPTANCE_LABELS: Record<PeakAcceptance["source"], string> = {
  split: "分割の検討を見送ったとき",
  G6: "ビルド分割の承認（G6）のとき",
};

/** split を見送ったときの予測ピーク（複数あれば最大） */
function acceptedAtSplit(events: ProgressEvent[]): number | undefined {
  let latest: number | undefined;
  let accepted: number | undefined;
  for (const event of events) {
    if (event.skill === "builder" && event.peak !== undefined) latest = event.peak;
    if (event.skill === "builder" && event.step === "split" && event.result === "skipped" && latest !== undefined) {
      accepted = Math.max(accepted ?? 0, latest);
    }
  }
  return accepted;
}

interface G6Event {
  unit: string;
  event: ProgressEvent;
  /** 同じ作業単位の、ひとつ前の G6 の記録の時刻（答えの記録をこの間に探す） */
  previousAt: string | undefined;
}

function g6Events(unit: string, events: ProgressEvent[]): G6Event[] {
  const found: G6Event[] = [];
  let previousAt: string | undefined;
  for (const event of events) {
    if (event.skill !== "build-manager" || event.step !== "G6") continue;
    if (event.result === "approved") found.push({ unit, event, previousAt });
    previousAt = event.at;
  }
  return found;
}

/** 最後の G6 の承認がユーザー自身のものなら、tasklist.md の予測ピーク（上限を超えるときだけ） */
function acceptedAtG6(input: AcceptanceInput): number | undefined {
  if (input.tasklistPeak === undefined || input.tasklistPeak <= input.limit) return undefined;
  const approvals = [...g6Events("architect", input.designEvents), ...g6Events(input.unit, input.buildEvents)];
  const last = approvals.sort((a, b) => a.event.at.localeCompare(b.event.at)).at(-1);
  if (last === undefined) return undefined;
  const bySupervisor = input.supervisorDecisions.some(
    (decision) =>
      decision.ask === "G6" &&
      decision.unit === last.unit &&
      decision.at <= last.event.at &&
      (last.previousAt === undefined || decision.at > last.previousAt),
  );
  return bySupervisor ? undefined : input.tasklistPeak;
}

/** 記録から、ユーザーが合意した予測ピークを導く。合意が無ければ undefined */
export function acceptedPeak(input: AcceptanceInput): PeakAcceptance | undefined {
  const split = acceptedAtSplit(input.buildEvents);
  const g6 = acceptedAtG6(input);
  if (split === undefined && g6 === undefined) return undefined;
  if (g6 === undefined || (split !== undefined && split >= g6)) return { peak: split as number, source: "split" };
  return { peak: g6, source: "G6" };
}

/** builder の作業単位の文脈から、合意した予測ピークを導く */
export function acceptedPeakOf(ctx: StepContext): PeakAcceptance | undefined {
  const cycle = ctx.cycle;
  if (cycle === undefined || !/^build-\d+$/.test(ctx.unit)) return undefined;
  const id = normalizeBuildId(ctx.unit);
  let designEvents: ProgressEvent[] = [];
  let supervisorDecisions: DecideRecord[] = [];
  let countG6 = true;
  try {
    designEvents = readProgress(join(cycle.directory, "design"));
  } catch {
    // 読めなければ G6 の合意は数えない（尋ね直す側に倒す）
  }
  try {
    supervisorDecisions = readLedger(cycle.directory).items.flatMap((item) => item.decisions.filter((decision) => decision.by === "supervisor"));
  } catch {
    // 監督の答えを確かめられなければ、G6 の承認（architect のものも、このビルドの build-manager のものも）をユーザーのものとして数えない
    countG6 = false;
  }
  return acceptedPeak({
    buildEvents: ctx.events,
    designEvents,
    supervisorDecisions,
    unit: buildDirName(id),
    // tasklistPeak が無ければ G6 の合意は導かれない
    tasklistPeak: countG6 ? cycle.builds.find((build) => build.id === id)?.peak : undefined,
    limit: ctx.config.context.limit,
  });
}
