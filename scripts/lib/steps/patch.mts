/**
 * patch（サイクルを要しない小さな変更）のステップ（#93）。
 *
 * 依頼の受け取りから PR までを1セッションで進める。ビルドは通し実行と同じ Workflow（workflows/build.js）と手順書を使う。
 * ステップは、次に判断が要る点までのまとまりで分ける。対象の決定とブランチは patch start が行う（ブランチを決めるまでは、
 * 進捗の場所を導けないため）。
 *
 * 作業単位は patches/{YYYYMM}/{slug}/。サイクルに属さなければ HIKYAKU_ROOT の下、進行中のサイクルに
 * 属せばそのサイクルのディレクトリの下に置く（どちらに属すかは lib/patch.mts が導く）。
 *
 *   - P1 は1回で済むようにまとめる。内容の問い・進め方（patch かサイクルか）・decisions と constraints の文面を、同じ提示で尋ねる
 *   - scope は、合意のあとでも skipped にできる（依頼をすべて通常のサイクルへ引き継いだ）。以後は手順に入らずに止まる
 *   - pr は合意の直後に置く。合意の置き場を PR の本文にするので、セッションが途中で落ちても合意が失われない
 *   - 永続化の扱いは、サイクルに属すかで分かれる。属さなければこの PR で永続ドキュメントを直す（コードと一緒にマージされるので
 *     as-is が保たれる）。decisions・constraints の差分が P1 で同意を得た文面の外に出たときだけ、P2 で同意を取る。属せば書かずに
 *     handoff.md の「永続化すること」に残し、そのサイクルの close-cycle が昇格させる
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { agreedItems, agreedText, agreementProblem, draftPath, readDraft } from "../patch-agreement.mts";
import { patchUnitDirectory } from "../patch.mts";
import { patchConsent, type PromotionConsent } from "../promotions.mts";
import { formatK } from "../tokens.mts";
import { draftTableProblem } from "../through.mts";
import { publicationStep } from "./publication.mts";
import { consentProblem, consentStep } from "./consent.mts";
import { declarationArgs } from "../premises.mts";
import { currentEvents, latestPeak, type SkillSteps, type StepContext } from "./engine.mts";
import type { ProgressEvent } from "../progress.mts";

export const PATCH_HANDOFF = "handoff.md";

function latest(ctx: StepContext, step: string): ProgressEvent | undefined {
  return currentEvents(PATCH_STEPS, ctx.events).findLast((event) => event.skill === "patch" && event.step === step);
}

/** 依頼をすべて通常のサイクルへ引き継いだか。以前の版は fit のステップで記録した（patch prune が読む） */
function handedOver(ctx: StepContext): boolean {
  return latest(ctx, "scope")?.result === "skipped" || latest(ctx, "fit")?.result === "skipped";
}

const docConsentCache = new WeakMap<object, PromotionConsent>();

function docConsent(ctx: StepContext): PromotionConsent {
  const cached = docConsentCache.get(ctx.events);
  if (cached !== undefined) return cached;
  const approval = latest(ctx, "P1");
  const state = patchConsent(ctx.config, ctx.unitDirectory, approval?.result === "approved" ? (approval.agreedText ?? "") : "");
  docConsentCache.set(ctx.events, state);
  return state;
}

/** P1 で同意を得た文面の外に出た、同意の要る差分があるか。確かめられなければ同意の側に倒す */
function needsDocConsent(ctx: StepContext): boolean {
  if (ctx.cycle !== undefined || latest(ctx, "docs") === undefined) return false;
  const state = docConsent(ctx);
  return state.changes.length > 0 || state.problem !== undefined;
}

/** サイクルに属す patch は、永続化するものを handoff.md に残す */
function handoffWritten(ctx: StepContext): string | undefined {
  if (ctx.cycle === undefined) return undefined;
  return existsSync(join(ctx.unitDirectory, PATCH_HANDOFF))
    ? undefined
    : `${PATCH_HANDOFF} がありません（サイクルに属す patch は「永続化すること」を ${PATCH_HANDOFF} に書きます。無ければ skipped で報告してください）`;
}

const consented = consentProblem("patch");

/** PR の本文の下書きに、合意した挙動ごとの確認の表がそろっているか。満たさないまま出すなら、合意（scope）から取り直す */
function publishProblem(ctx: StepContext): string | undefined {
  const problem = consented(ctx) ?? agreementProblem(ctx.config.repoRoot, ctx.unit);
  if (problem !== undefined) return problem;
  const draft = readDraft(ctx.config.repoRoot, ctx.unit) ?? "";
  return draftTableProblem(draft, agreedItems(draft), undefined);
}

const MANUAL = { agree: "patch/references/agree.md", build: "planner/references/through/build.md", close: "patch/references/close.md" };
const unitOf = (ctx: StepContext): string => `${ctx.unit}${ctx.cycle === undefined ? "" : ` ${ctx.cycle.name}`}`;

export const PATCH_STEPS: SkillSteps = {
  skill: "patch",
  manual: {
    scope: MANUAL.agree, P1: MANUAL.agree, pr: MANUAL.agree,
    build: MANUAL.build,
    docs: MANUAL.close, P2: MANUAL.close, consent: MANUAL.close, publish: MANUAL.close,
  },
  unit: (phase) => patchUnitDirectory(phase),
  stop: (ctx) =>
    handedOver(ctx)
      ? "この patch の依頼は、すべて通常のサイクルへ引き継ぎました。このブランチは PR にしません（不要なら削除してください）。"
      : undefined,
  steps: [
    {
      id: "scope",
      kind: "run",
      title: "現状の確認と対応方針の案",
      peak: "required",
      skippable: true,
      abandons: true,
      accepts: (ctx) => agreementProblem(ctx.config.repoRoot, ctx.unit),
      args: (ctx) => ({
        draft: draftPath(ctx.unit),
        estimateLimit: formatK(ctx.config.peakBands.estimateLimit),
        cycle: ctx.cycle?.name ?? "なし",
        app: ctx.config.app === undefined ? "なし" : { ...ctx.config.app.axes, areas: ctx.config.app.areas },
        boundaries: ctx.config.boundaries.external.length + ctx.config.boundaries.internal.length === 0 ? "なし" : ctx.config.boundaries,
      }),
    },
    {
      id: "P1",
      kind: "gate",
      title: "対応方針の合意",
      consent: () => ({ timing: "now", reason: "対応方針の合意（意図を決める判断）" }),
      accepts: (ctx) => agreementProblem(ctx.config.repoRoot, ctx.unit),
      records: (ctx) => {
        const text = agreedText(readDraft(ctx.config.repoRoot, ctx.unit) ?? "");
        return text === "" ? {} : { agreedText: text };
      },
      reworks: "scope",
      args: (ctx) => {
        const peak = latestPeak(ctx.events.filter((event) => event.skill === "patch"));
        const estimateLimit = ctx.config.peakBands.estimateLimit;
        return { peak: formatK(peak), estimateLimit: formatK(estimateLimit), overEstimate: peak !== undefined && peak > estimateLimit };
      },
    },
    { id: "pr", kind: "run", title: "Draft PR の作成（依頼と合意した挙動を本文に）", recordsPr: true },
    {
      id: "build",
      kind: "run",
      title: "ビルド・レビュー・検証（サブエージェント）",
      escalates: true,
      commands: (ctx) => [
        `手順書の U は ${unitOf(ctx)}`,
        `HK build input ${unitOf(ctx)} --tests "<全体のテスト>" --rules <constraints など> --places "<scope で調べた、変える場所（ファイル:関数）・倣う先例・直すテスト>"`,
        'failed の --reason の形: "試したこと: … ⏎ 問題を変える選択肢: ⏎ - A: … 失うもの: … ⏎ - B: … 失うもの: … ⏎ 推奨: …"（⏎ は改行）',
      ],
    },
    {
      id: "docs",
      kind: "run",
      title: "知見と永続ドキュメント（無ければ skipped）",
      skippable: true,
      accepts: handoffWritten,
      args: (ctx) => ({ cycle: ctx.cycle?.name ?? "なし" }),
    },
    {
      id: "P2",
      kind: "gate",
      title: "decisions・constraints の変更の同意（P1 で同意を得た文面の外に出たとき）",
      when: needsDocConsent,
      consent: () => ({ timing: "now", reason: "decisions・constraints の変更" }),
      reworks: "docs",
      args: (ctx) => {
        const state = docConsent(ctx);
        return { consentChanges: state.changes.map((change) => `${change.doc}: ${change.text}`), consentProblem: state.problem ?? false };
      },
    },
    // サイクルに属す patch だけに現れる（consentStep の when がサイクルを要する）
    consentStep("patch"),
    // patch は pr を実装の前に作るので、宣言の変更は実装を終えた publish で見る
    { ...publicationStep("patch", undefined, declarationArgs), title: "PR の本文の仕上げと公開", accepts: publishProblem },
  ],
};
