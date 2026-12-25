/** pr body — PR 本文に貼る事実の節をまとめて出す。同意の決定が足りなければ止める */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flagBoolean, type ParsedArgs } from "../lib/args.mts";
import { isPatchPhase } from "../lib/branch.mts";
import { criteriaTable, isOpen, readCriteria } from "../lib/criteria-record.mts";
import { docReviewSection } from "../lib/doc-review.mts";
import { AGREEMENT_FILE, collectDiffFacts, factsUnit, renderFactsPr } from "../lib/diff-facts.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { cycleTimeline, readLedger } from "../lib/ledger.mts";
import { emit } from "../lib/output.mts";
import { declarationArgs, premisesPrSection, premisesReview } from "../lib/premises.mts";
import { skippedFindingsPr } from "../lib/review-records.mts";
import { cycleRefLine } from "../lib/refs.mts";
import { register } from "../lib/registry.mts";
import { consentProblem } from "../lib/steps/consent.mts";
import { open } from "../lib/steps/directive.mts";
import type { StepContext } from "../lib/steps/engine.mts";
import { criteriaUnit, plannedCriteria } from "../lib/through-build.mts";
import { draftPath } from "../lib/patch-agreement.mts";
import { resolvePrBase, scopeFor } from "../lib/stack.mts";
import { prSection } from "./ledger.mts";
import { addGitExclude } from "../lib/progress.mts";

/** PR の本文の下書き（pr create が作成後に消す）を git の除外に足す行 */
export const DRAFT_EXCLUDE_LINE = "/.tmp/hikyaku-pr-*.md";

/** PR の本文のうち、hikyaku が作る事実の節の目印。pr update-body --facts がこの間を差し替える */
export const FACTS_BEGIN = "<!-- hikyaku:facts -->";
export const FACTS_END = "<!-- /hikyaku:facts -->";
/** 通し実行の、受け入れ基準ごとの確認の表の目印。記録は .tmp/ にあり、無くなっていることがあるので、事実の節とは別に差し替える */
export const CRITERIA_BEGIN = "<!-- hikyaku:criteria -->";
export const CRITERIA_END = "<!-- /hikyaku:criteria -->";

register({
  name: "pr body",
  summary: "PR 本文に貼る事実の節（差分の事実・宣言の変更・未決事項・issue への参照）をまとめて出す",
  usage: "hikyaku pr body <phase> [<cycle>] [--draft [--dry-run]] [--no-fetch] [--root <path>] [--json]",
  options: ["draft", "no-fetch"],
  maxOperands: 2,
  writes: true,
  details: [
    "各フェーズの PR の本文を組み立てる手順（planner・architect・builder・close-cycle の pr、patch の publish）が、本文にそのまま貼る",
    "部分を1回で出します。中身は次のコマンドの出力と同じで、中身の無い節は出しません。",
    "",
    "  基準ごとの確認   build criteria の記録から作る表（通し実行と patch）",
    "  差分の事実       diff facts <build-NN> --format pr（ビルド・通し実行・patch）",
    "  直さなかった指摘 handoff.md の「レビューの記録」のうち 見送り の行（ビルドだけ）",
    "  宣言の変更       ledger premises --format pr（[app]・[[app.areas]] が変わったときだけ）",
    "  未決事項         ledger pr-section <phase>（サイクルに属す作業単位だけ）",
    "  見直した決まり   docs review で決めたこと（通し実行・patch・close）",
    "  issue への参照   external ref <phase>（本文の末尾。patch には付けない）",
    "",
    "**マージの前にユーザーが同意する項目に決定が足りなければ、本文を出さずに終了コード 2 で止まります。**",
    "判定は完了を記録するステップ（pr。patch は publish）が done を受け付けるかと同じで、直し方も同じ文面で返します。",
    "PR を作ってから決定の不足に気づかないよう、本文を作る前に確かめるためです。",
    "",
    `出力は目印（${FACTS_BEGIN} と ${FACTS_END}）で囲みます。PR を作ったあとにレビューの指摘で直したら、`,
    "pr update-body <phase> [<cycle>] --pr <PR> --facts が、本文のうちこの目印の間だけを今の差分で作り直します。",
    "",
    `--draft は通し実行と patch だけ。書いておいた下書き（.tmp/hikyaku-pr-<phase>.md）の目印の間を差し替え（無ければ末尾に足す）、入れた節の名前と、`,
    "確かめていない基準だけを出します。中身を読まずに済むので、基準の多いサイクルでも出力が増えません。何度実行しても同じ結果です。",
    "",
    "--draft のほかは、作業ツリーに書き込みません。本文の下書きの置き場（.tmp/hikyaku-pr-*.md）を git の除外（.git/info/exclude）に",
    "足します（下書きが git add -A などでコミットされないように）。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    // 各フェーズの手順は、この出力を貼った下書きを .tmp/ に書く。未追跡のまま残ると git add -A でコミットされ、
    // デフォルトブランチに入る（sandbox の動作確認で起きた）。下書きを書く直前のこのコマンドで除外に足す
    addGitExclude(process.cwd(), DRAFT_EXCLUDE_LINE);
    const composed = await composePrBody(args, operands[0], operands[1]);
    if (!composed.ok) {
      emit({ phase: composed.phase, ok: false, problem: composed.problem }, () => composed.problem);
      throw new ValidationError(["マージの前にユーザーが同意する項目の決定が足りないので、本文を出しません"]);
    }
    const body = [composed.criteria, composed.body].filter((part) => part !== undefined).join("\n\n");
    if (flagBoolean(args, "draft")) {
      writeDraft(args, composed, operands[1]);
      return;
    }
    emit({ phase: composed.phase, ok: true, sections: composed.sections, body }, () => body);
  },
});

export type ComposedBody =
  | { phase: string; ok: true; sections: { name: string; markdown: string }[]; body: string; criteria?: string }
  | { phase: string; ok: false; problem: string };

/** 本文に貼る事実の節を、目印で囲んで組み立てる。同意の決定が足りなければ ok: false */
export async function composePrBody(args: ParsedArgs, phaseOperand: string | undefined, cycleOperand: string | undefined): Promise<ComposedBody> {
  const { phase, skill, ctx } = open(args, phaseOperand, cycleOperand);
  const gate = skill.steps.find((step) => (step.id === "pr" || step.id === "publish") && step.accepts !== undefined);
  if (gate === undefined) throw new HikyakuError(`${phase} には PR を作る手順がありません`);

  // 通し実行の pr と patch の publish は、下書きの表とサイクルの終了も確かめる。本文を組み立てる時点ではどちらもまだなので、同意だけを見る
  const assembled = phase === "through" || isPatchPhase(phase);
  const problem = assembled ? consentProblem(skill.skill)(ctx) : gate.accepts?.(ctx);
  if (problem !== undefined) return { phase, ok: false, problem };

  const sections: { name: string; markdown: string }[] = [];
  if (/^build-\d+$/.test(phase) || assembled) sections.push({ name: "facts", markdown: await factsSection(args, phase, cycleOperand) });
  const handoff = join(ctx.unitDirectory, "handoff.md");
  if (/^build-\d+$/.test(phase) && existsSync(handoff)) {
    sections.push({ name: "skipped", markdown: skippedFindingsPr(readFileSync(handoff, "utf8")) });
  }
  if (declarationArgs(ctx)["declarationChanged"] !== false) {
    sections.push({ name: "premises", markdown: premisesPrSection(premisesReview(ctx.config)) });
  }
  if (ctx.cycle !== undefined) {
    const ledger = readLedger(ctx.cycle.directory);
    const section = prSection(ledger, cycleTimeline(ctx.config, ctx.cycle), phase);
    sections.push({ name: "ledger", markdown: section.markdown });
    // patch はサイクルの issue を参照しない（サイクルの PR の流れの外で作るため）
    if (!isPatchPhase(phase)) sections.push({ name: "ref", markdown: cycleRefLine(ctx.config.external.target, ctx.cycle.record.external, phase) });
  }
  if (assembled || phase === "close") sections.push({ name: "reviewed", markdown: docReviewSection(ctx.config.repoRoot, criteriaUnit(assembled ? phase : "through", ctx.cycle)) });
  const filled = sections.filter((section) => section.markdown.trim() !== "");
  const inner = filled.map((section) => section.markdown.trim()).join("\n\n");
  // 中身が無くても目印は出す（あとで差し替えるとき、置き場所が分かるように）
  const body = inner === "" ? `${FACTS_BEGIN}\n${FACTS_END}` : `${FACTS_BEGIN}\n${inner}\n${FACTS_END}`;
  const criteria = assembled ? criteriaSection(ctx) : undefined;
  return { phase, ok: true, sections: criteria === undefined ? filled : [{ name: "criteria", markdown: criteria }, ...filled], body, ...(criteria === undefined ? {} : { criteria }) };
}

/** 受け入れ基準ごとの確認の表。記録が無ければ undefined（別の環境で PR を直しているときに、本文の表を消さない） */
function criteriaSection(ctx: StepContext): string | undefined {
  const records = readCriteria(ctx.config.repoRoot, criteriaUnit(ctx.unit, ctx.cycle));
  if (records.size === 0) return undefined;
  const defined = [...new Set([...plannedCriteria(ctx.config.repoRoot, ctx.unit, ctx.cycle).values()].flat())];
  return `${CRITERIA_BEGIN}\n${criteriaTable(defined, records)}\n${CRITERIA_END}`;
}

const SECTION_TITLES: Record<string, string> = { criteria: "受け入れ基準ごとの確認", facts: "差分の事実", premises: "宣言の変更", ledger: "未決事項", reviewed: "見直した既存の決まり", ref: "issue への参照" };

/** 通し実行の下書きに、hikyaku が作る節を入れる */
function writeDraft(args: ParsedArgs, composed: ComposedBody & { ok: true }, cycleOperand: string | undefined): void {
  if (composed.phase !== "through" && !isPatchPhase(composed.phase)) throw new HikyakuError("--draft は through と patch でだけ使えます");
  const draft = draftPath(composed.phase);
  const { ctx } = open(args, composed.phase, cycleOperand);
  const path = join(ctx.config.repoRoot, draft);
  if (!existsSync(path)) throw new HikyakuError(`PR の本文の下書き（${draft}）がありません`, "人が読む部分を書いてから実行してください。");
  const dryRun = flagBoolean(args, "dry-run");
  if (!dryRun) writeFileSync(path, replaceGenerated(readFileSync(path, "utf8"), composed), "utf8");
  const records = readCriteria(ctx.config.repoRoot, criteriaUnit(ctx.unit, ctx.cycle));
  const open_ = [...records].filter(([, text]) => isOpen(text)).map(([id, text]) => `${id}: ${text}`);
  const sections = composed.sections.map((section) => SECTION_TITLES[section.name] ?? section.name);
  emit({ phase: composed.phase, ok: true, draft, sections, open: open_, dryRun }, () =>
    [`${draft} に${dryRun ? "入れます（--dry-run）" : "入れました"}: ${sections.join("、")}`, ...open_.map((line) => `確かめていない基準: ${line}`)].join("\n"),
  );
}

/** 本文の目印の間を差し替える。目印が無ければ末尾に足す */
function replaceBlock(current: string, [beginMark, endMark]: [string, string], block: string): string {
  const begin = current.indexOf(beginMark);
  const end = current.indexOf(endMark, begin === -1 ? 0 : begin);
  if (begin === -1 || end === -1) return `${current.trimEnd()}${current.trim() === "" ? "" : "\n\n"}${block}\n`;
  return `${current.slice(0, begin)}${block}${current.slice(end + endMark.length)}`;
}

export const replaceFacts = (current: string, facts: string): string => replaceBlock(current, [FACTS_BEGIN, FACTS_END], facts);

/** hikyaku が作る節をすべて差し替える。表の記録が無ければ、本文にある表を残す */
export function replaceGenerated(current: string, composed: { body: string; criteria?: string }): string {
  const withCriteria = composed.criteria === undefined ? current : replaceBlock(current, [CRITERIA_BEGIN, CRITERIA_END], composed.criteria);
  return replaceFacts(withCriteria, composed.body);
}

async function factsSection(args: Parameters<typeof scopeFor>[0], phase: string, cycle: string | undefined): Promise<string> {
  const scope = scopeFor(args, phase as Parameters<typeof scopeFor>[1], cycle);
  const notices: string[] = [];
  let base: { name: string; ref: string | undefined };
  try {
    const prBase = await resolvePrBase(scope, phase as Parameters<typeof resolvePrBase>[1], { fetch: !flagBoolean(args, "no-fetch") });
    base = { name: prBase.base, ref: prBase.ref };
  } catch (error) {
    if (!(error instanceof HikyakuError)) throw error;
    base = { name: "(決められない)", ref: undefined };
    notices.push(`PR のマージ先を決められないので、差分を調べていません: ${error.message}`);
  }
  const { unit, directory: buildDirectory } = factsUnit(scope, phase);
  const facts = await collectDiffFacts({
    config: scope.config,
    phase: unit,
    buildDirectory,
    cycleDirectory: scope.context?.directory ?? buildDirectory,
    base,
    notices,
  });
  const agreementPath = join(buildDirectory, AGREEMENT_FILE);
  return renderFactsPr(facts, existsSync(agreementPath) ? readFileSync(agreementPath, "utf8") : undefined);
}
