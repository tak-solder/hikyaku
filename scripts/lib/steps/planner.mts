/**
 * planner（PLAN フェーズ）のステップ。
 *
 * 並びは SKILL.md の Step 2〜6 と同じ。Step 0〜1（設定の解決・init / create-cycle の代行・
 * ブランチ・セッション名）はセッションごとにやり直す準備なので、ここには含めず SKILL.md に置く。
 * サイクルが無い時点（create-cycle を代行する前）は、作業単位のディレクトリも無いため。
 *
 * 作業単位はサイクルの planning/。成果物（user-stories.md）と同じ場所に progress.jsonl を置く。
 */

import { publicationStep } from "./publication.mts";
import { consentProblem } from "./consent.mts";
import { declarationArgs } from "../premises.mts";
import { routedThrough, throughAbandoned, throughFit } from "../through.mts";
import { currentEvents, type SkillSteps, type StepContext } from "./engine.mts";

/**
 * 通し実行へ進むと決めたか。企画の PR は作らず、設計から PR までを through の手順が続ける。
 * 設計のあとでフェーズごとの経路に切り替えたら false に戻り、企画の残りの手順（振り返り・PR）が現れる
 */
function goesThrough(ctx: StepContext): boolean {
  return ctx.cycle !== undefined && routedThrough(ctx.cycle.directory) && !throughAbandoned(ctx.cycle.directory);
}

/** 経路を決めるステップの無い版で、G1 の先へ進んだ記録か（終えた企画に、決めていない経路を尋ねない） */
function passedWithoutRoute(ctx: StepContext): boolean {
  const steps = currentEvents({ skill: "planner" }, ctx.events).filter((event) => event.skill === "planner").map((event) => event.step);
  return !steps.includes("route") && ["retrospective", "pr"].some((step) => steps.includes(step));
}

export const PLANNER_STEPS: SkillSteps = {
  skill: "planner",
  unit: (phase) => (phase === "plan" ? "planning" : undefined),
  steps: [
    { id: "inputs", kind: "run", title: "インプットの読み込み" },
    { id: "scope", kind: "run", title: "目的とスコープのすり合わせ" },
    {
      id: "user-stories",
      kind: "run",
      title: "質問ループと user-stories.md の作成",
      produces: ["user-stories.md"],
    },
    {
      id: "review",
      kind: "run",
      title: "doc-reviewer による user-stories.md のレビュー",
      when: (ctx) => ctx.config.reviews.userStories,
      countsFindings: true,
    },
    {
      id: "G1",
      kind: "gate",
      title: "user-stories.md の承認",
      // 要件の合意は意図を決める判断なので、どのプロファイル・設定でも外さない
      consent: () => ({ timing: "now", reason: "要件の合意（意図を決める判断）" }),
      ask: "G1",
      // 事後同意を選ぶかを、要件と一緒に確かめる（US-20）。プロファイルは create-cycle で選んでいるので尋ね直さない。
      // 事後同意の値は step report が承認の記録に残し、有効の判定（deferred-consent.mts）に使う
      args: (ctx) => ({ deferredConsent: ctx.config.consent.deferred === true }),
    },
    {
      id: "route",
      kind: "run",
      title: "通し実行で続けるかの判定",
      when: (ctx) => !passedWithoutRoute(ctx),
      skippable: true,
      accepts: (ctx) => {
        const fit = ctx.cycle === undefined ? undefined : throughFit(ctx.config, ctx.cycle);
        return fit === undefined || fit.fit ? undefined : `通し実行にできません（${fit.reasons.join(" / ")}）。skipped で報告してください`;
      },
      args: (ctx) => {
        if (ctx.positionOnly === true || ctx.cycle === undefined) return {};
        return { ...throughFit(ctx.config, ctx.cycle) };
      },
    },
    {
      id: "retrospective",
      kind: "call",
      title: "振り返り",
      call: "retrospective",
      when: (ctx) => ctx.config.reviews.retrospective !== "skip" && !goesThrough(ctx),
      reason: () => "企画フェーズの最後の振り返り",
    },
    // merge@plan の who=user の事項が決定なしで PR になるのを防ぐ（同意ゲートは置かない）
    {
      id: "pr",
      kind: "run",
      when: (ctx) => !goesThrough(ctx),
      title: "サイクルの issue と完了の記録（PR は publish で作る）",
      recordsPr: "optional",
      prHint: "通常は添えない。PR はこのあとの publish で作る",
      accepts: consentProblem("planner"),
      args: declarationArgs,
    },
    publicationStep("planner", (ctx) => !goesThrough(ctx)),
  ],
};
