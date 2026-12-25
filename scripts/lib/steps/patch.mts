/**
 * patch（サイクルを要しない小さな変更）のステップ（#93）。
 *
 * 依頼の受け取りから PR までを1セッションで進める。Step 0（対象の決定・ブランチ・セッション名）は
 * セッションごとにやり直す準備なので SKILL.md に置く。進捗は patch のブランチ上の progress.jsonl に
 * あるので、ブランチを決めるまでは現在地を導出できない。
 *
 * 作業単位は patches/{YYYYMM}/{slug}/。サイクルに属さなければ HIKYAKU_ROOT の下、進行中のサイクルに
 * 属せばそのサイクルのディレクトリの下に置く（どちらに属すかは lib/patch.mts が導く）。
 *
 *   - fit を理由付きで skipped にしたら、依頼をすべて通常のサイクルへ引き継いだということ。
 *     以後は手順に入らずに止まる（ブランチは PR にしない）
 *   - pr は合意の直後に置く。依頼と合意した挙動の置き場を PR の本文にするので、セッションが
 *     途中で落ちても合意が失われない。検証結果とドキュメントの更新は publish で本文に足す
 *   - 永続化の扱いは、サイクルに属すかで分かれる。属さなければこの PR で
 *     永続ドキュメントを直す（コードと一緒にマージされるので as-is が保たれる）。書いた差分に decisions・constraints の
 *     変更があるときだけ、P2 で同意を取る。属せば書かずに
 *     handoff.md の「永続化すること」に残し、そのサイクルの close-cycle が昇格させる
 *   - persist を skipped にしたら、永続化するものが無い。P2 と write は手順に入らない
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { patchUnitDirectory } from "../patch.mts";
import { patchConsent, type PromotionConsent } from "../promotions.mts";
import { formatK } from "../tokens.mts";
import { publicationStep } from "./publication.mts";
import { consentProblem, consentStep } from "./consent.mts";
import { declarationArgs } from "../premises.mts";
import { currentEvents, latestPeak, type SkillSteps, type StepContext } from "./engine.mts";

export const PATCH_HANDOFF = "handoff.md";

function latestResult(ctx: StepContext, step: string): string | undefined {
  const events = currentEvents(PATCH_STEPS, ctx.events).filter((event) => event.skill === "patch" && event.step === step);
  return events[events.length - 1]?.result;
}

/** 依頼をすべて通常のサイクルへ引き継いだか（fit を skipped で報告した） */
function handedOver(ctx: StepContext): boolean {
  return latestResult(ctx, "fit") === "skipped";
}

/** サイクルに属さず、永続化するものがある（persist を done で報告した） */
function writesDocs(ctx: StepContext): boolean {
  return ctx.cycle === undefined && latestResult(ctx, "persist") === "done";
}

const docConsentCache = new WeakMap<object, PromotionConsent>();

function docConsent(ctx: StepContext): PromotionConsent {
  const cached = docConsentCache.get(ctx.events);
  if (cached !== undefined) return cached;
  const state = patchConsent(ctx.config, ctx.unitDirectory);
  docConsentCache.set(ctx.events, state);
  return state;
}

/** 書き込みを終えた差分に、同意の要る変更があるか。確かめられなければ同意の側に倒す */
function needsDocConsent(ctx: StepContext): boolean {
  if (!writesDocs(ctx) || latestResult(ctx, "write") !== "done") return false;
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

export const PATCH_STEPS: SkillSteps = {
  skill: "patch",
  unit: (phase) => patchUnitDirectory(phase),
  stop: (ctx) =>
    handedOver(ctx)
      ? "この patch の依頼は、すべて通常のサイクルへ引き継ぎました。このブランチは PR にしません（不要なら削除してください）。"
      : undefined,
  steps: [
    // ブランチを決めた直後に記録を始める。サイクルに属す patch は、記録のディレクトリがあることで
    // 再開したときにサイクルを導けるので、最初の調査の前に作っておく
    { id: "start", kind: "run", title: "記録の開始" },
    { id: "survey", kind: "run", title: "依頼の整理と現状の確認" },
    { id: "scope", kind: "run", title: "対応方針の案と予測ピークの見積もり", peak: "required" },
    {
      id: "fit",
      kind: "run",
      title: "patch で進めるかの判定（通常のサイクルへの引き継ぎ）",
      skippable: true,
      args: (ctx) => {
        const peak = latestPeak(ctx.events.filter((event) => event.skill === "patch"));
        const estimateLimit = ctx.config.peakBands.estimateLimit;
        return {
          peak: formatK(peak),
          estimateLimit: formatK(estimateLimit),
          overEstimate: peak !== undefined && peak > estimateLimit,
        };
      },
    },
    {
      id: "P1",
      kind: "gate",
      title: "対応方針の合意",
      consent: () => ({ timing: "now", reason: "対応方針の合意（意図を決める判断）" }),
      reworks: "scope",
    },
    { id: "pr", kind: "run", title: "Draft PR の作成（依頼と合意した挙動を本文に）", recordsPr: true },
    // builder と同じ retry-policy に従うので、failed --reason に行き詰まりの報告を添える
    { id: "implement", kind: "run", title: "実装とテスト", escalates: true },
    { id: "verify", kind: "run", title: "ローカル検証", escalates: true },
    {
      id: "review",
      kind: "run",
      title: "コードレビュー",
      args: (ctx) => ({ codeReview: ctx.config.reviews.code, securityReview: ctx.config.reviews.security }),
    },
    {
      id: "persist",
      kind: "run",
      title: "知見と永続ドキュメントの仕分け",
      skippable: true,
      accepts: handoffWritten,
      args: (ctx) => ({ cycle: ctx.cycle?.name ?? null }),
    },
    { id: "write", kind: "run", title: "永続ドキュメントの書き込みと検証", when: writesDocs },
    {
      // 書いた差分に decisions・constraints の変更があるときだけ。overview などの as-is の修正は承認を取らず、PR の本文で示す
      id: "P2",
      kind: "gate",
      title: "decisions・constraints の変更の承認",
      when: needsDocConsent,
      consent: () => ({ timing: "now", reason: "decisions・constraints の変更" }),
      reworks: "write",
      args: (ctx) => {
        const state = docConsent(ctx);
        return { consentChanges: state.changes.map((change) => `${change.doc}: ${change.text}`), consentProblem: state.problem ?? false };
      },
    },
    // patch は pr を実装の前に作るので、宣言の変更は実装を終えた publish で見る
    // サイクルに属す patch だけに現れる（consentStep の when がサイクルを要する）
    consentStep("patch"),
    { ...publicationStep("patch", undefined, declarationArgs), accepts: consentProblem("patch") },
  ],
};
