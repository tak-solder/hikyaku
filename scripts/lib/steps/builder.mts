/**
 * builder（BUILD フェーズ）のステップ。
 *
 * 並びは SKILL.md の Step 3〜9 と同じ。Step 0〜2（設定の解決・対象ビルドの決定・
 * コンテキスト復元・ブランチ）はセッションごとにやり直す準備なので、ここには含めず
 * SKILL.md に置く。進捗はビルドのブランチ上の progress.jsonl にあるので、
 * ブランチを決めるまでは現在地を導出できない。
 */

import { latestOpenAt, unitLedgerProblem } from "../ledger.mts";
import { publicationStep } from "./publication.mts";
import { consentProblem, consentStep } from "./consent.mts";
import { declarationArgs } from "../premises.mts";
import { describeEscalationProblems } from "../escalation.mts";
import { readReturn, RETURN_FILE } from "../phase.mts";
import { buildDirName, normalizeBuildId } from "../tasklist.mts";
import { acceptedPeakOf, ACCEPTANCE_LABELS } from "../peak-acceptance.mts";
import { formatK } from "../tokens.mts";
import { isSpikeCycle } from "../spike.mts";
import { currentEvents, currentRound, latestPeak, type SkillSteps, type StepContext } from "./engine.mts";

/**
 * step restart builder --round で指定できる回の種類（#163）。
 *
 * integrate は、完了したビルドの PR を conductor ブランチ（スタック元）へ取り込もうとして衝突したとき・取り込み後の
 * テストが落ちたときに、そのビルド自身に統合させる回。並列に走らせたビルドが同じ箇所を変えると、後に取り込むビルドの
 * 子はもう終わっていて解く役がいないため、監督が同じビルドの子をこの回で起動し直す。合意（plan.md・test-spec.md・
 * issue.md）はそのままで、取り込み → 検証 → 合意との突き合わせ → レビュー → 完了の記録 → PR の更新だけを回す。
 * 期待値を変えるテストの書き換えは、agreement-review の diff facts が事実として並べ、PR に載る（原則3）
 */
const ROUNDS = ["integrate"];

function integrating(ctx: StepContext): boolean {
  return currentRound(BUILDER_STEPS, ctx.events) === "integrate";
}

/** 統合の回では回さないステップ（合意を作る・実装する・申し送る段） */
const notIntegrating = (ctx: StepContext): boolean => !integrating(ctx);

/** スパイクのサイクルか（サイクルのディレクトリの spike.md。#151） */
function isSpike(ctx: StepContext): boolean {
  return ctx.cycle !== undefined && isSpikeCycle(ctx.cycle.directory);
}

function testSpecSkipped(ctx: StepContext): boolean {
  const events = currentEvents(BUILDER_STEPS, ctx.events).filter((event) => event.skill === "builder" && event.step === "test-spec");
  return events[events.length - 1]?.result === "skipped";
}

/** builder が最後に報告した予測ピーク（plan / plan-review） */
function reportedPeak(ctx: StepContext): number | undefined {
  return latestPeak(ctx.events.filter((event) => event.skill === "builder"));
}

/**
 * 見積もり直した予測ピークが上限（[context] limit。バッファなし）を超えたら、分割を検討するかを尋ねる（build-manager）。
 * architect の分割は見積もりの上限（limit × estimate_ratio）で判定するが、builder の段階では plan.md まで具体化しており、
 * 区切り（G8・実装開始前）が実測のコンテキストに誤差を足して limit と比べ直すので、ここでバッファを重ねない。
 * ユーザーが上限を超えたまま進めると合意したピーク（split の見送り・ユーザー自身の G6 の承認）以下なら、尋ね直さない。
 * 合意より大きく見積もり直したときだけ、前提が変わったとして尋ね直す
 */
function needsSplit(ctx: StepContext): boolean {
  const peak = reportedPeak(ctx);
  if (peak === undefined || peak <= ctx.config.context.limit) return false;
  const accepted = acceptedPeakOf(ctx);
  return accepted === undefined || peak > accepted.peak;
}

function splitReason(ctx: StepContext): string {
  const base = `見積もり直した予測ピークが ${formatK(reportedPeak(ctx))} で、上限（[context] limit: ${formatK(ctx.config.context.limit)}）を超えています`;
  const accepted = acceptedPeakOf(ctx);
  return accepted === undefined ? base : `${base}。${ACCEPTANCE_LABELS[accepted.source]}に合意した ${formatK(accepted.peak)} より大きくなりました`;
}

/** このビルドで最後に記録した設計と要件の衝突（ask: design-conflict）の時刻 */
function designConflictAt(ctx: StepContext): string | undefined {
  // 衝突そのもの（question）だけを数える。監督の答えや異議の記録が同じ ask を持っても、新しい出来事ではない
  return latestOpenAt(ctx.unitDirectory, (record) => record.type === "question" && record.ask === "design-conflict" && record.unit === ctx.unit);
}

export const BUILDER_STEPS: SkillSteps = {
  skill: "builder",
  unit: (phase) => (phase.startsWith("build-") ? buildDirName(normalizeBuildId(phase)) : undefined),
  rounds: ROUNDS,
  // 差し戻し中のブランチでは builder は進まない（再設計は architect がこのブランチで行う）
  stop: (ctx) => {
    // delegation のきっかけを記録から読めなければ、尋ねるべきゲートを見落とさないように止まる
    const problem = unitLedgerProblem(ctx.unitDirectory);
    if (problem !== undefined) {
      return [
        `このビルドの未決事項の記録を読めません: ${problem}`,
        "設計と要件の衝突のあとに委任を続けるかを尋ねるゲートを見落とさないよう、記録を直すまで止まります（hikyaku ledger list で確かめてください）。",
      ].join("\n");
    }
    const record = ctx.cycle === undefined ? undefined : readReturn(ctx.cycle.directory);
    if (ctx.cycle === undefined || record === undefined) return undefined;
    if (record.problems.length > 0) {
      // 欠けたままでは architect が再設計の回を始められない（step restart が受け付けない）
      return [
        `このブランチは architect に差し戻されていますが、差し戻しの記録が欠けています（${RETURN_FILE}）。`,
        describeEscalationProblems(record.problems),
        `${RETURN_FILE} を直してコミット & push してから、/hikyaku:architect ${ctx.cycle.name} ${ctx.unit} を案内してください。`,
      ].join("\n");
    }
    return [
      `このブランチは architect に差し戻されています（${RETURN_FILE}）。設計を見直している最中なので、作業を始めずに止まります。`,
      `再開のコマンド: /hikyaku:architect ${ctx.cycle.name} ${ctx.unit}`,
    ].join("\n");
  },
  steps: [
    {
      // 設計と要件の衝突（ask: design-conflict）を記録したら、どのステップの最中でも委任を続けるかを尋ねる（US-14.2）
      id: "delegation",
      kind: "gate",
      title: "委任を続けるかの確認（設計と要件の衝突のあと）",
      interrupt: designConflictAt,
      consent: () => ({ timing: "now", reason: "委任の前提が崩れた出来事（設計と要件の衝突）のあと" }),
      ask: "delegation",
    },
    { id: "plan", kind: "run", title: "plan.md の作成と予測ピークの見積もり直し", produces: ["plan.md"], peak: "required", when: notIntegrating },
    {
      id: "plan-review",
      kind: "run",
      title: "doc-reviewer による plan.md のレビュー",
      when: (ctx) => notIntegrating(ctx) && ctx.config.reviews.plan,
      peak: "optional",
      countsFindings: true,
    },
    {
      id: "split",
      kind: "call",
      title: "分割の検討（build-manager）",
      call: "build-manager",
      when: (ctx) => notIntegrating(ctx) && needsSplit(ctx),
      // 分割の検討に進むかは、上限を超えたことを伝えてユーザーが決める。見送ったら skipped
      skippable: true,
      reason: splitReason,
    },
    {
      id: "G7",
      kind: "gate",
      title: "plan.md 単独の承認",
      when: notIntegrating,
      enabled: (ctx) => ctx.config.gates.plan,
      consent: false,
      reworks: "plan",
      ask: "G7",
    },
    {
      id: "test-spec",
      kind: "run",
      title: "test-spec.md の生成（Agent に委任）",
      produces: ["test-spec.md"],
      when: notIntegrating,
      skippable: true,
    },
    {
      id: "test-spec-review",
      kind: "run",
      title: "doc-reviewer による test-spec.md のレビュー",
      when: (ctx) => notIntegrating(ctx) && ctx.config.reviews.testSpec && !testSpecSkipped(ctx),
      countsFindings: true,
    },
    {
      id: "G8",
      kind: "gate",
      title: "plan.md と test-spec.md の承認",
      when: notIntegrating,
      consent: false,
      reworks: "plan",
      ask: "G8",
      checkpoint: "approval",
    },
    // リトライの上限で止まるときは、failed --reason に行き詰まりの報告を添える（retry-policy.md）
    { id: "implement", kind: "run", title: "実装とテストコードの生成", checkpoint: "implement", escalates: true, handover: true, when: notIntegrating },
    // 統合の回だけ。スタック元（conductor ブランチ）を取り込み、衝突とテストの失敗を解く。合意の変更が要れば行き詰まりで上げる
    { id: "integrate", kind: "run", title: "スタック元の取り込みと衝突の解消（統合の回）", escalates: true, when: integrating },
    { id: "verify", kind: "run", title: "ローカル検証", escalates: true },
    {
      // 全プロファイル必須（when 無し）。builder 自身のスコープとデータ安全の確認はここへ移した（US-2.5）
      id: "agreement-review",
      kind: "run",
      title: "差分の事実と合意の突き合わせ（doc-reviewer の agreement）",
      produces: ["agreement.md"],
    },
    {
      id: "review",
      kind: "run",
      title: "コードレビュー",
      checkpoint: "review",
      // スパイク（#151）では実験のコードを pr の spike record で外すので、レビューの「実験のコードが PR に入る」指摘は採らない
      args: (ctx) => ({ codeReview: ctx.config.reviews.code, securityReview: ctx.config.reviews.security, spike: isSpike(ctx) }),
    },
    // スパイクのサイクル（#151）では、結果の要約（results.md）も書く。実験のコードはマージしないので、結果はここにしか残らない
    { id: "handoff", kind: "run", title: "handoff.md の作成", produces: ["handoff.md"], when: notIntegrating, args: (ctx) => ({ spike: isSpike(ctx) }) },
    {
      id: "retrospective",
      kind: "call",
      title: "振り返り",
      call: "retrospective",
      when: (ctx) => notIntegrating(ctx) && ctx.config.reviews.retrospective !== "skip",
      reason: () => "PR 作成前の振り返り",
    },
    consentStep("builder"),
    {
      id: "pr",
      kind: "run",
      title: "完了の記録（PR は publish で作る）",
      // 完了の記録は PR を作る前に報告する（PR は publish で作る）。--pr は以前の版との互換のために受け付ける
      recordsPr: "optional",
      prHint: "通常は添えない。PR はこのあとの publish で作る",
      accepts: consentProblem("builder"),
      // スパイクのサイクルでは、完了の記録のあと spike record で実験のコードを外してから push する（#151）
      args: (ctx) => ({ ...declarationArgs(ctx), spike: isSpike(ctx) }),
    },
    publicationStep("builder"),
  ],
};
