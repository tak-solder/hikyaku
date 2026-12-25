/**
 * PR にアサインするレビュアーの決定。
 *
 * どの PR に誰をアサインするかは、設定と PR の状態だけで決まる。判断ではなく計算なので
 * CLI が担い、スキルは結果に従って依頼するだけにする。
 */

import { isPatchPhase } from "./branch.mts";
import { REVIEWER_SKIP_TARGETS, type ReviewerSkipTarget } from "./config.mts";

/** フェーズ名を、アサインをオフにできる単位に直す。build-NN は build */
export function skipTargetOf(phase: string): ReviewerSkipTarget | undefined {
  if (/^build-\d+$/.test(phase)) return "build";
  if (isPatchPhase(phase)) return "patch";
  return phase !== "build" && phase !== "patch" && (REVIEWER_SKIP_TARGETS as readonly string[]).includes(phase)
    ? (phase as ReviewerSkipTarget)
    : undefined;
}

export type ReviewerSource = "pr" | "none";

export interface ReviewerInput {
  phase: string;
  /** [pr] reviewers */
  reviewers: string[];
  /** [pr] reviewers_skip */
  skip: readonly string[];
  /** PR の作成者の login */
  author: string;
  /** 依頼済みのレビュアー（login か team の slug） */
  requested: string[];
  /** レビュー済みのレビュアーの login */
  reviewed: string[];
}

export interface ReviewerPlan {
  /** どの設定から選んだか。none は設定が空か、このフェーズがオフ */
  source: ReviewerSource;
  /** このフェーズのアサインがオフにされている */
  skipped: boolean;
  /** これから依頼する */
  request: string[];
  /** 依頼しなかったレビュアーと理由 */
  excluded: { reviewer: string; reason: string }[];
}

/** @copilot は Copilot の login（copilot-pull-request-reviewer など）として現れる */
export function sameReviewer(reviewer: string, login: string): boolean {
  const a = reviewer.toLowerCase();
  const b = login.toLowerCase();
  if (a === "@copilot") return b.includes("copilot");
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * PR の状態（gh）を読む前に決まる結果。このフェーズがオフか、一覧が空なら決まる。
 * 決まらなければ undefined。gh が使えない環境でも、依頼するものが無いなら何も失敗させないため
 */
export function planWithoutPr(
  input: Pick<ReviewerInput, "phase" | "reviewers" | "skip">,
): ReviewerPlan | undefined {
  const target = skipTargetOf(input.phase);
  if (target !== undefined && input.skip.includes(target)) {
    return { source: "none", skipped: true, request: [], excluded: [] };
  }
  if (input.reviewers.length === 0) {
    return { source: "none", skipped: false, request: [], excluded: [] };
  }
  return undefined;
}

export function planReviewers(input: ReviewerInput): ReviewerPlan {
  const decided = planWithoutPr(input);
  if (decided !== undefined) return decided;
  const request: string[] = [];
  const excluded: { reviewer: string; reason: string }[] = [];
  for (const reviewer of input.reviewers) {
    if (request.includes(reviewer)) continue;
    // GitHub は PR の作成者本人をレビュアーにできない。依頼が失敗すると PR の作成後の
    // 手順が止まるので、先に外す
    if (sameReviewer(reviewer, input.author)) {
      excluded.push({ reviewer, reason: "PR の作成者本人" });
    } else if (input.requested.some((login) => sameReviewer(reviewer, login))) {
      excluded.push({ reviewer, reason: "依頼済み" });
    } else if (input.reviewed.some((login) => sameReviewer(reviewer, login))) {
      // gh pr edit --add-reviewer はレビュー済みの人にも再依頼してしまう
      excluded.push({ reviewer, reason: "レビュー済み" });
    } else {
      request.push(reviewer);
    }
  }
  return { source: "pr", skipped: false, request, excluded };
}
