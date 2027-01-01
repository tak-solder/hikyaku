/**
 * through（サイクル）のステップ。企画から PR までを、1つのセッションが進める。
 *
 * ステップは、次に判断が要る点（ユーザーへの問い・ゲート）までのまとまりで分ける。まとまりの中では報告しない
 * （報告のたびに全文脈を読み直すため）。手順書は段階ごとに1ファイル（manual）で、
 * その段階に入るときにだけ読む。
 *
 *   - 確認だけの回では止まらない。G4・G10 は同意が要る回だけ手順に入り、確認の中身は PR に並べる
 *   - 記録（progress.jsonl・decisions.jsonl）はサイクルの直下に1つずつ置く。段階ごとに分けない
 *   - 企画を v3 の planner で終えたサイクルでは、設計から始める
 *   - 永続ドキュメントは pr のステップで、コードと同じ PR に書く。decisions・constraints に触れる差分は、
 *     G10 の同意が無ければ G10 が現れて pr を報告できない
 */

import { cycleDirName, loadCycles } from "../cycles.mts";
import { advancedBaseCommand, remoteHeads, staleCycleBranches } from "../remote.mts";
import { closingUserItems, readLedger } from "../ledger.mts";
import { join } from "node:path";
import { declarationArgs } from "../premises.mts";
import type { ProgressEvent } from "../progress.mts";
import { docChanges } from "../promotions.mts";
import { acceptanceProblem, designFit, extraDocumentsProblem, plannedBefore, storiesProblem, type DesignFit } from "../through.mts";
import { planBuilds, wavesLine, type BuildPlan } from "../through-build.mts";
import { HikyakuError } from "../errors.mts";
import { docReviewProblem } from "../doc-review.mts";
import { designConsent, type DesignContext } from "./design-consent.mts";
import { currentEvents, type SkillSteps, type StepContext } from "./engine.mts";
import { publicationStep } from "./publication.mts";

function own(ctx: StepContext, step: string): ProgressEvent[] {
  return currentEvents({ skill: "through" }, ctx.events).filter((event) => event.skill === "through" && event.step === step);
}

function latest(ctx: StepContext, step: string): ProgressEvent | undefined {
  return own(ctx, step).at(-1);
}

/** 設計の同意の判定に渡す文脈（gate brief G4 も同じものを使う） */
export function designContext(ctx: StepContext): DesignContext {
  return { config: ctx.config, directory: join(ctx.unitDirectory, "design"), design: own(ctx, "design").findLast((event) => event.result === "done") };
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
  const changes = docChanges(ctx.config, ctx.unitDirectory, "through");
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

/** 設計から決まるビルドと段。読めない・割り当てが足りないなら、理由（design の done を受け付けない） */
function buildPlan(ctx: StepContext): BuildPlan | string {
  if (ctx.cycle === undefined) return "サイクルを決められません";
  try {
    return planBuilds(ctx.config, ctx.cycle);
  } catch (error) {
    if (!(error instanceof HikyakuError)) throw error;
    return [error.message, ...(error.hint === undefined ? [] : [error.hint])].join("。");
  }
}

/** 切る元のブランチが origin で進んでいれば知らせる。まだ報告していない入口でだけ聞く */
function baseCommand(ctx: StepContext): string[] {
  return own(ctx, "pr").length > 0 ? [] : advancedBaseCommand(ctx.config);
}

/**
 * design の done に添える、origin にあって手元が古い（か、無い）並行サイクルのブランチ。重なりの判定は手元にある設計しか読めないので、
 * 古いことを知らせる（fetch するかは、受け取った側が決める）。origin に届かなければ何も出さない
 */
function staleReport(ctx: StepContext): string[] {
  const heads = remoteHeads(ctx.config.repoRoot);
  if (heads === undefined) return [];
  const known = new Set(loadCycles(ctx.config.hikyakuRoot).map((record) => cycleDirName(record)));
  const stale = staleCycleBranches(ctx.config.repoRoot, known, heads);
  if (stale.length === 0) return [];
  return [
    `origin に、手元に無いか手元が古い、並行サイクルのブランチがある: ${stale.join(", ")}`,
    `  触るファイルの重なりは、手元にある設計しか見ていない。確かめるなら git fetch origin ${stale.join(" ")} のあと、design を done で報告し直す`,
  ];
}

/**
 * design の done に添える、ビルドの段の並び。段と直列にした組が build input で初めて見えると、G4 のあとで、組み直す機会が無い（#196）。
 * 組み直すかは設計した側（LLM）が決める
 */
function waveReport(ctx: StepContext): string[] {
  const plan = buildPlan(ctx);
  if (typeof plan === "string" || plan.builds.length < 2) return [];
  const serial = plan.waves.every((wave) => wave.length === 1);
  return [
    `ビルドの段: ${wavesLine(plan.waves)}（${plan.builds.length} ビルド・${plan.waves.length} 段。段の中は並行）`,
    ...plan.notices.map((notice) => `  ${notice}`),
    ...heavyTail(plan),
    serial
      ? "並行に進むビルドがありません。「触る」を狭める・共有物を骨組みのビルドに寄せる・要らない「依存」を外すと並べられるなら、「ビルド」の節を組み直して design を done で報告し直す（組み直すかは決めてよい）"
      : "段を減らせるなら、「ビルド」の節を組み直して design を done で報告し直す（組み直すかは決めてよい）",
  ];
}

/**
 * 最後の段の1体が、基準の半分より多くを受け持つとき。並行になるのが下のレイヤーだけで、いちばん重い層が直列の1ビルドに集まっている
 * （試験走行では、5ビルドのうち最後の1つが基準 41 件中 40 件を持ち、稼働の半分を超えた）。分け直すかは設計した側が決める
 */
function heavyTail(plan: BuildPlan): string[] {
  const last = plan.waves.at(-1) ?? [];
  const tail = last.length === 1 ? plan.builds.find((build) => build.id === last[0]) : undefined;
  const total = new Set(plan.builds.flatMap((build) => build.criteria)).size;
  if (tail === undefined || plan.builds.length < 3 || tail.criteria.length * 2 <= total) return [];
  return [
    `  最後の ${tail.id} が、基準 ${total} 件のうち ${tail.criteria.length} 件を1体で受け持つ。全機能が書き足すファイル（経路の表・入力の検査など）を骨組みが機能ごとのファイルに分ければ、機能ごとのビルドが最上位のレイヤーまで作り、基準を持って並べられる（最後に残すのは、つなぐ仕事と計測だけ）`,
  ];
}

/** 段階ごとの手順書（skills/ からのパス） */
function manualOf(stage: string, steps: string[]): Record<string, string> {
  return Object.fromEntries(steps.map((step) => [step, `cycle/references/${stage}.md`]));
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
  steps: [
    {
      id: "stories",
      kind: "run",
      title: "企画（要件のすり合わせと user-stories.md）",
      when: plansHere,
      produces: ["planning/user-stories.md"],
      accepts: (ctx) => (ctx.cycle === undefined ? undefined : storiesProblem(ctx.cycle)),
      commands: (ctx) => [
        `HK ledger open through ${cycleOf(ctx)} --summary "<何を決めるか>" --when gate:G4|gate:G10|merge|close   いま決まらない事項だけ。決める時が来たら示される`,
      ],
    },
    {
      id: "G1",
      kind: "gate",
      title: "要件の合意",
      when: plansHere,
      consent: () => ({ reason: "要件の合意（意図を決める判断）" }),
      ask: "G1",
    },
    {
      id: "design",
      kind: "run",
      title: "設計（調査・ユーザーへの問い・design-delta.md）",
      produces: ["design/design-delta.md"],
      // 「ビルド」の節を読めない・基準の割り当てが足りない設計を、G4 の前に止める（build input で初めて分かると、同意を取り直すことになる）
      accepts: (ctx) => {
        const plan = buildPlan(ctx);
        return typeof plan === "string" ? plan : undefined;
      },
      reports: (ctx) => [...waveReport(ctx), ...staleReport(ctx)],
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
      // 設計して初めて分かる、このまま進められない条件。当たった回だけ手順に入る
      id: "fit",
      kind: "run",
      title: "ビルドの大きさと、並行するサイクルとの重なり",
      when: (ctx) => {
        if (own(ctx, "fit").length > 0) return true;
        if (movedOn(ctx)) return false;
        const fit = fitOf(ctx);
        return fit.overPeak !== undefined || fit.overlapping.length > 0;
      },
      accepts: (ctx) => fitOf(ctx).overPeak,
      args: (ctx) => ({ overPeak: fitOf(ctx).overPeak ?? false, overlapping: fitOf(ctx).overlapping }),
      // 当たった条件にだけ、することを出す（手順書に置くと、当たらない回にもメインの文脈に載る）
      commands: (ctx) => {
        const fit = fitOf(ctx);
        return [
          ...(fit.overPeak === undefined ? [] : ["overPeak: 1体に収まるビルドに分け、設計を直して design を done で報告し直す。分けても収まらなければ、サイクルを分ける案をユーザーに示す"]),
          ...(fit.overlapping.length === 0 ? [] : [`overlapping: 重なりを示し、このまま進める（done）か、相手のマージを待つかを尋ねる。待つなら HK cycle depends ${cycleOf(ctx)} --on <相手> をコミットし、報告せずに終える`]),
        ];
      },
    },
    {
      id: "G4",
      kind: "gate",
      title: "設計の同意",
      // 同意の条件は designConsent が決める。ビルドを終えたら見直さない（宣言や文書の変更で戻さない）
      consent: (ctx) => {
        if (own(ctx, "design").every((event) => event.result !== "done") || own(ctx, "build").some((event) => event.result === "done")) return false;
        const reason = designConsent(designContext(ctx));
        return reason === undefined ? false : { reason };
      },
      // 確認だけの回では止まらない
      enabled: () => false,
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
      consent: () => ({ reason: "decisions・constraints の変更か、ユーザーが決める未決の事項がある" }),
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
        return extraDocumentsProblem(ctx.cycle) ?? docReviewProblem(ctx.config, ctx.cycle.name, `docs review through ${ctx.cycle.name}`, true) ?? acceptanceProblem(ctx.config, ctx.cycle);
      },
      args: declarationArgs,
      commands: (ctx) => [
        ...baseCommand(ctx),
        ...(ctx.config.external.target === "none" ? [] : [`HK external sync ${cycleOf(ctx)}   cycle close の前に`]),
        "HK docs link   新しい永続ドキュメントを document-guide.md に載せたとき（--dry-run で差分だけ）",
      ],
    },
    publicationStep("through"),
  ],
};
