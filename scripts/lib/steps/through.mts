/**
 * through（通し実行）のステップ。企画から PR までを、1つのセッションが進める。
 *
 * ステップは、次に判断が要る点（ユーザーへの問い・ゲート）までのまとまりで分ける。まとまりの中では報告しない
 * （報告のたびに全文脈を読み直すため）。手順書は段階ごとに1ファイル（manual）で、
 * その段階に入るときにだけ読む。
 *
 *   - 確認だけの回では止まらない。G4・G10 は同意が要る回だけ手順に入り、確認の中身は PR に並べる
 *   - 記録（progress.jsonl・decisions.jsonl）はサイクルの直下に1つずつ置く。段階ごとに分けない
 *   - 企画を planner で終えたサイクルでは、設計から始める
 *   - 永続ドキュメントは pr のステップで、コードと同じ PR に書く。decisions・constraints に触れる差分は、
 *     G10 の同意が無ければ G10 が現れて pr を報告できない
 */

import { closingUserItems, readLedger } from "../ledger.mts";
import { join } from "node:path";
import { declarationArgs } from "../premises.mts";
import type { ProgressEvent } from "../progress.mts";
import { docChanges } from "../promotions.mts";
import { acceptanceProblem, designFit, extraDocumentsProblem, plannedBefore, storiesProblem, type DesignFit } from "../through.mts";
import { docReviewProblem } from "../doc-review.mts";
import { designConsent } from "./architect.mts";
import { consentProblem } from "./consent.mts";
import { currentEvents, type SkillSteps, type StepContext } from "./engine.mts";
import { publicationStep } from "./publication.mts";

function own(ctx: StepContext, step: string): ProgressEvent[] {
  return currentEvents({ skill: "through" }, ctx.events).filter((event) => event.skill === "through" && event.step === step);
}

function latest(ctx: StepContext, step: string): ProgressEvent | undefined {
  return own(ctx, step).at(-1);
}

const designViews = new WeakMap<object, StepContext>();

/**
 * 設計の報告を、architect の options と design-delta の報告として読む文脈。G3・G4 の同意の条件を
 * architect と同じ関数で判定するため（events ごとに1つ。architect 側の結果の使い回しが events で引くため）
 */
export function designView(ctx: StepContext): StepContext {
  const cached = designViews.get(ctx.events);
  if (cached !== undefined) return cached;
  const design = own(ctx, "design").findLast((event) => event.result === "done");
  const events = design === undefined ? [] : ["options", "design-delta"].map((step) => ({ ...design, skill: "architect", step }));
  const view = { ...ctx, unitDirectory: join(ctx.unitDirectory, "design"), events };
  designViews.set(ctx.events, view);
  return view;
}

const fitCache = new WeakMap<object, DesignFit>();

function fitOf(ctx: StepContext): DesignFit {
  const design = own(ctx, "design").findLast((event) => event.result === "done");
  if (design === undefined || ctx.cycle === undefined) return { overlapping: [] };
  const cached = fitCache.get(ctx.events);
  if (cached !== undefined) return cached;
  const result = designFit(ctx.config, ctx.cycle, design.peak, design.paths ?? []);
  fitCache.set(ctx.events, result);
  return result;
}

/** 設計の続きに進んだか。並行サイクルの設計があとから変わっても、進んだ手順をやり直しにしない */
function movedOn(ctx: StepContext): boolean {
  return own(ctx, "G4").length > 0 || own(ctx, "build").length > 0;
}

/** 同意が要る永続化。pr を終えたあとは見ない（マージ後のほかの変更で、終えた手順を戻さない） */
interface Pending {
  changes: string[];
  items: string[];
  problem?: string;
}

const pendingCache = new WeakMap<object, Pending>();

function pendingConsent(ctx: StepContext): Pending {
  if (ctx.cycle === undefined || latest(ctx, "candidates") === undefined || own(ctx, "pr").some((event) => event.result === "done")) {
    return { changes: [], items: [] };
  }
  const cached = pendingCache.get(ctx.events);
  if (cached !== undefined) return cached;
  const problems: string[] = [];
  const changes = docChanges(ctx.config, ctx.unitDirectory, false, "through");
  if (typeof changes === "string") problems.push(changes);
  let items: string[] = [];
  if (ctx.cycle.record.status === "active") {
    try {
      items = closingUserItems(readLedger(ctx.cycle.directory))
        .map((item) => `${item.open.id}（いつ: ${item.open.when}）: ${item.open.summary}`);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  const result: Pending = {
    changes: typeof changes === "string" ? [] : changes.map((change) => `${change.doc}: ${change.path}`),
    items,
    ...(problems.length === 0 ? {} : { problem: problems.join(" / ") }),
  };
  pendingCache.set(ctx.events, result);
  return result;
}

const merged = consentProblem("through");

/** 段階ごとの手順書（skills/ からのパス） */
function manualOf(stage: string, steps: string[]): Record<string, string> {
  return Object.fromEntries(steps.map((step) => [step, `planner/references/through/${stage}.md`]));
}

const cycleOf = (ctx: StepContext): string => ctx.cycle?.name ?? "C";

const plansHere = (ctx: StepContext): boolean => ctx.cycle === undefined || !plannedBefore(ctx.cycle.directory);

export const THROUGH_STEPS: SkillSteps = {
  skill: "through",
  manual: {
    ...manualOf("plan", ["stories", "G1"]),
    ...manualOf("design", ["design", "fit", "G4"]),
    ...manualOf("build", ["build"]),
    ...manualOf("close", ["candidates", "G10", "pr", "publish"]),
  },
  unit: (phase) => (phase === "through" ? "" : undefined),
  stop: (ctx) =>
    latest(ctx, "fit")?.result === "skipped"
      ? [
          `フェーズごとの経路に切り替えました（${latest(ctx, "fit")?.reason ?? "理由なし"}）。`,
          "企画の PR をまだ作っていなければ、コミットしてから start plan と step next plan で企画の残りの手順（PR まで）を行ってください。",
          "そのあとは、フェーズごとに新しいセッションを開き、/hikyaku:architect → /hikyaku:builder → /hikyaku:close-cycle の順に進めます。design/design-delta.md は設計の下書きとして読めます。",
        ].join("\n")
      : undefined,
  steps: [
    {
      id: "stories",
      kind: "run",
      title: "企画（要件のすり合わせと user-stories.md）",
      when: plansHere,
      produces: ["planning/user-stories.md"],
      accepts: (ctx) => (ctx.cycle === undefined ? undefined : storiesProblem(ctx.cycle)),
      commands: (ctx) => [
        `HK ledger open through ${cycleOf(ctx)} … --when gate:G4 | gate:G10 | merge | close   いま決まらない事項だけ。決める時が来たら示される`,
      ],
    },
    {
      id: "G1",
      kind: "gate",
      title: "要件の合意",
      when: plansHere,
      consent: () => ({ timing: "now", reason: "要件の合意（意図を決める判断）" }),
      reworks: "stories",
      ask: "G1",
    },
    {
      id: "design",
      kind: "run",
      title: "設計（調査・ユーザーへの問い・design-delta.md）",
      produces: ["design/design-delta.md"],
      // 設計が照らす宣言。無ければ「なし」（G4 が要るかは、報告のあとにスクリプトが判定する）
      args: (ctx) => ({
        app: ctx.config.app === undefined ? "なし" : { ...ctx.config.app.axes, areas: ctx.config.app.areas },
        boundaries: ctx.config.boundaries.external.length + ctx.config.boundaries.internal.length === 0 ? "なし" : ctx.config.boundaries,
        code: "いまのコードについて足りないことは、企画の code-explorer に SendMessage で尋ねる（調べたことが残っている）。ソースと差分の全文をここで読むと、PR まで毎回読み直される（実測では、ビルド前の文脈の伸びの3分の1がこれだった）",
      }),
      peak: "required",
      declaresRisk: true,
    },
    {
      // 設計して初めて分かる「通し実行にできない」条件。当たった回だけ手順に入る
      id: "fit",
      kind: "run",
      title: "通し実行を続けられるかの判定",
      when: (ctx) => {
        if (own(ctx, "fit").length > 0) return true;
        if (movedOn(ctx)) return false;
        const fit = fitOf(ctx);
        return fit.overPeak !== undefined || fit.overlapping.length > 0;
      },
      skippable: true,
      accepts: (ctx) => fitOf(ctx).overPeak,
      args: (ctx) => ({ overPeak: fitOf(ctx).overPeak ?? false, overlapping: fitOf(ctx).overlapping }),
    },
    {
      id: "G4",
      kind: "gate",
      title: "設計の同意",
      // 同意の条件は architect の G3・G4 と同じ。ビルドを終えたら見直さない（宣言や文書の変更で戻さない）
      consent: (ctx) => {
        if (own(ctx, "design").every((event) => event.result !== "done") || own(ctx, "build").some((event) => event.result === "done")) return false;
        const reason = designConsent(designView(ctx));
        return reason === undefined ? false : { timing: "now", reason };
      },
      enabled: () => false,
      reworks: "design",
      ask: "G4",
    },
    {
      id: "build",
      kind: "run",
      title: "ビルド・レビュー・検証（サブエージェント）",
      escalates: true,
      commands: () => ['failed の --reason の形: "試したこと: … ⏎ 問題を変える選択肢: ⏎ - A: … 失うもの: … ⏎ - B: … 失うもの: … ⏎ 推奨: …"（⏎ は改行。答えを待つだけのときも同じ）'],
    },
    {
      id: "candidates",
      kind: "run",
      title: "永続化の候補（同意が要るものがあれば done、無ければ skipped）",
      skippable: true,
    },
    {
      id: "G10",
      kind: "gate",
      title: "decisions・constraints の変更と、未決の事項の同意",
      when: (ctx) => {
        if (latest(ctx, "candidates")?.result === "done" || own(ctx, "G10").length > 0) return true;
        const pending = pendingConsent(ctx);
        return pending.changes.length > 0 || pending.items.length > 0 || pending.problem !== undefined;
      },
      consent: () => ({ timing: "now", reason: "decisions・constraints の変更か、ユーザーが決める未決の事項がある" }),
      reworks: "candidates",
      ask: "G10",
      args: (ctx) => {
        if (ctx.positionOnly === true) return {};
        const pending = pendingConsent(ctx);
        return { written: pending.changes, userItems: pending.items, problem: pending.problem ?? false };
      },
    },
    {
      id: "pr",
      kind: "run",
      title: "永続ドキュメント・サイクルの終了・PR の本文",
      recordsPr: "optional",
      prHint: "通常は添えない。PR はこのあとの publish で作る",
      accepts: (ctx) => {
        if (ctx.cycle === undefined) return undefined;
        if (ctx.cycle.record.status !== "closed") return "サイクルを閉じていません（cycle close）";
        return merged(ctx) ?? extraDocumentsProblem(ctx.cycle) ?? docReviewProblem(ctx.config, ctx.cycle.name, `docs review through ${ctx.cycle.name}`, true) ?? acceptanceProblem(ctx.config, ctx.cycle);
      },
      args: declarationArgs,
      commands: (ctx) => [
        ...(ctx.config.external.target === "none" ? [] : [`HK external sync ${cycleOf(ctx)}   cycle close の前に`]),
        "HK docs link   新しい永続ドキュメントを document-guide.md に載せたとき（--dry-run で差分だけ）",
      ],
    },
    publicationStep("through"),
  ],
};
