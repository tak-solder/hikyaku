/**
 * PR の作成と公開（publish）。Ready とレビュアーの処理を終えるまで手順を完了にしない。
 *
 * 完了の記録（pr の done）は PR を作る前に報告してコミットし、1回だけ push する。publish はそのあとで PR を作り
 * （planner・architect・builder・close-cycle。patch は実装の前に作った PR を使う）、Ready にしてレビュアーを依頼する。
 * publish の記録はコミットしないローカルの記録（progress.local.jsonl）に書き、記録だけのコミットと push を足さない。
 * pr create・pr ready・pr request-reviewers はどれも何度実行しても同じ結果になるので、記録の無いマシンで
 * やり直しても PR は増えない
 */
import { currentEvents, type StepContext, type StepDefinition } from "./engine.mts";

export function publicationStep(
  skill: string,
  when?: (ctx: StepContext) => boolean,
  extra?: (ctx: StepContext) => Record<string, unknown>,
): StepDefinition {
  return {
    id: "publish",
    kind: "run",
    title: "PR の作成・公開とレビュアーの依頼",
    ...(when === undefined ? {} : { when }),
    localRecord: true,
    recordsPr: "optional",
    prHint: "作った（開いていた）PR の URL。このマシンの表示にだけ使い、コミットしない",
    args: (ctx) => {
      // 以前の版の記録（pr の done に PR がある）なら、その PR を使う
      const pr = currentEvents({ skill }, ctx.events).findLast((e) => e.skill === skill && e.step === "pr" && e.result === "done")?.pr;
      return { phase: ctx.unit, cycle: ctx.cycle?.name, ...(pr === undefined ? {} : { pr }), ...(extra === undefined ? {} : extra(ctx)) };
    },
  };
}
