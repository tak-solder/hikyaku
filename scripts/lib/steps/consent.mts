/**
 * マージの前に、ユーザーが決める事項の決定がそろっているかの検査（サイクルの pr の accepts）。
 *
 * 対象は type が risk か objection で、who=user・when=merge@<その作業単位> の事項。全項目にユーザーの決定が
 * あるまで、pr は完了しない。
 *
 * ledger.mts は steps/index.mts を import しているので、ここからは ledger.mts の関数を呼び出し時にだけ使い、
 * ledger.mts からこのファイルを import しない（循環で未初期化の値を読まないため）。
 */

import { consentItemsOf, readLedger, undecidedConsentItems, type LedgerItem } from "../ledger.mts";
import { currentEvents, isOn, type SkillSteps, type StepContext, type StepDefinition } from "./engine.mts";
import { stepsOf } from "./index.mts";


// ---------------------------------------------------------------------------
// 退けた項目の作り直し

/**
 * 手順に入っているかを、1回の判定の中ではステップごとに1度だけ評価する（when・consent は記録や git を読むため）。
 * 評価が投げたら入っているとみなす（戻り先を手順から外して黙って飛ばさないため）
 */
function onChecker(ctx: StepContext): (definition: StepDefinition) => boolean {
  const cache = new Map<StepDefinition, boolean>();
  return (definition) => {
    let on = cache.get(definition);
    if (on === undefined) {
      try {
        on = isOn(definition, ctx);
      } catch {
        on = true;
      }
      cache.set(definition, on);
    }
    return on;
  };
}



/** 位置 index より前で最も近い、手順に入っている run ステップ */
function previousRun(steps: StepDefinition[], index: number, on: (definition: StepDefinition) => boolean): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const definition = steps[i] as StepDefinition;
    if (definition.kind === "run" && on(definition)) return definition.id;
  }
  return undefined;
}

/**
 * 事項を記録したステップ（OpenRecord.step）を、done で報告し直せる戻り先に対応させる。
 *
 *   - ゲートは定義の reworks（手順に入っている run のとき）。無ければそのゲートより前で最も近い run
 *   - run で手順に入っていればそのステップ。入っていなければそれより前で最も近い run
 *   - PR を作る区切り（pr。patch は publish）から後ろは、決定が足りないあいだ報告し直せないので、区切りより前で最も近い run
 *   - この手順に無いステップ（以前の版の記録など）や、それでも決まらないものは、手順に入っている最初の run（安全側＝全部やり直す）
 */
export function reworkStepOf(
  skill: SkillSteps,
  step: string | undefined,
  ctx: StepContext,
  on: (definition: StepDefinition) => boolean = onChecker(ctx),
): string {
  const steps = skill.steps;
  const first = () => steps.find((definition) => definition.kind === "run" && on(definition))?.id ?? steps[0]?.id ?? "";
  if (step === undefined) return first();

  const index = steps.findIndex((definition) => definition.id === step);
  if (index === -1) return first();
  // PR を作るステップから後ろは、決定が足りないあいだ報告し直せないので、その前の run
  // patch は Draft PR を実装より前に作るので、区切りは publish
  const anchor = skill.skill === "patch" ? "publish" : "pr";
  const gate = steps.findIndex((definition) => definition.id === anchor);
  if (gate !== -1 && index >= gate) return previousRun(steps, gate, on) ?? first();
  const definition = steps[index] as StepDefinition;
  if (definition.kind === "gate") {
    const mapped = definition.reworks === undefined ? undefined : steps.find((entry) => entry.id === definition.reworks);
    if (mapped !== undefined && mapped.kind === "run" && on(mapped)) return mapped.id;
  } else if (on(definition)) {
    return definition.id;
  }
  return previousRun(steps, index, on) ?? first();
}

export interface ConsentRejections {
  /** 退けて、戻り先をまだ done で報告し直していない項目と、その戻り先 */
  rework: { id: string; step: string }[];
  /** 退けて、戻り先を退けの決定より後に done で報告し直した項目（resolved までは未解決の退け） */
  reworked: string[];
}

/** 最新の決定が rejected の項目を、作り直しの経路ごとに分ける */
export function consentRejections(skill: string, items: LedgerItem[], ctx: StepContext): ConsentRejections {
  const result: ConsentRejections = { rework: [], reworked: [] };
  const rejected = items.filter((item) => item.latest?.decision === "rejected");
  const steps = stepsOf(skill);
  if (rejected.length === 0 || steps === undefined) return result;
  const on = onChecker(ctx);
  // step restart の区切りより前の報告し直しは数えない（区切ったあとの回で作り直していない）
  const events = currentEvents({ skill }, ctx.events);
  // 完了の報告（skippable なステップを作り直しで skipped にした回も作り直しに数える）
  const completed = (event: (typeof events)[number]) => event.skill === skill && (event.result === "done" || event.result === "skipped");
  for (const item of rejected) {
    const at = item.latest?.at ?? "";
    // ほかの作業単位で記録した項目（以前の版の記録）は、ステップがこの手順に無いので最初の run に戻る
    const step = reworkStepOf(steps, item.open.unit === ctx.unit ? item.open.step : undefined, ctx, on);
    // 退けの決定より後（同じ時刻は数えない）に、戻り先を報告し直したか
    const redone = events.some((event) => completed(event) && event.step === step && event.at > at);
    if (redone) result.reworked.push(item.open.id);
    else result.rework.push({ id: item.open.id, step });
  }
  return result;
}

/** 戻り先のうち、手順で最も前のもの（そこを報告し直せば、後ろの戻り先もやり直しになる） */
function earliestStep(skill: string, steps: string[]): string | undefined {
  const order = stepsOf(skill)?.steps.map((definition) => definition.id) ?? [];
  return [...steps].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
}

/**
 * pr の accepts。サイクル全体の記録を読み、対象のうち決定の
 * 足りないものがあれば理由を返す。記録を読めなければ受け付けない（安全側）
 */
export function consentProblem(skill: string): (ctx: StepContext) => string | undefined {
  return (ctx) => {
    if (ctx.cycle === undefined) return undefined;
    let pending: LedgerItem[];
    try {
      pending = undecidedConsentItems(consentItemsOf(readLedger(ctx.cycle.directory), ctx.unit));
    } catch (error) {
      return `未決事項の記録を読めず、マージの前の同意の決定を確かめられません: ${error instanceof Error ? error.message : String(error)}（hikyaku ledger list で確かめてください）`;
    }
    if (pending.length === 0) return undefined;
    // 退けて作り直した項目は受け付ける（resolved までは PR 本文と cycle status に未解決の退けとして出る）
    const rejections = consentRejections(skill, pending, ctx);
    const undecided = pending.filter((item) => item.latest?.decision !== "rejected");
    const problems: string[] = [];
    if (undecided.length > 0) {
      const ids = undecided.map((item) => item.open.id).join(", ");
      const guide = `その場で一覧（hikyaku ledger consent-list ${ctx.unit}）をユーザーに示し、項目ごとにユーザーの決定を hikyaku ledger decide ${ctx.unit} <ID> --decision <decision> --by user --input "<ユーザーの答え>" [--accepts "<受け入れる言葉>"] で記録してから報告し直してください（高として扱う異議（害が高か、上限を超える）は、ユーザーが受け入れると自分の言葉で書いたことを --accepts に添える）。`;
      problems.push(`マージの前にユーザーの同意が要る項目に、ユーザーの決定がありません（${ids}）。${guide}`);
    }
    if (rejections.rework.length > 0) {
      const list = rejections.rework.map((entry) => `${entry.id} → ${entry.step}`).join(", ");
      problems.push(
        `退けた項目を作り直していません（${list}）。戻り先のステップ（${earliestStep(skill, rejections.rework.map((entry) => entry.step))}）を作り直して done で報告し直してください（そこから後ろはやり直しになります）。作り直したら、resolved の前でも承認と PR の作成を受け付けます。`,
      );
    }
    return problems.length === 0 ? undefined : problems.join(" ");
  };
}
