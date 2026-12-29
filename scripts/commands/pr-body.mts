/** pr body — PR 本文に貼る事実の節をまとめて出す */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flagBoolean, type ParsedArgs } from "../lib/args.mts";
import { isPatchPhase } from "../lib/branch.mts";
import { criteriaTable, isOpen, readCriteria } from "../lib/criteria-record.mts";
import { docReviewSection } from "../lib/doc-review.mts";
import { collectDiffFacts, factsUnit, renderFactsPr } from "../lib/diff-facts.mts";
import { HikyakuError } from "../lib/errors.mts";
import { fenceMask } from "../lib/markdown.mts";
import { headingMatches } from "../lib/promotions.mts";
import { cycleTimeline, prSection, readLedger } from "../lib/ledger.mts";
import { emit } from "../lib/output.mts";
import { declarationArgs, premisesPrSection, premisesReview } from "../lib/premises.mts";
import { cycleRefLine } from "../lib/refs.mts";
import { register } from "../lib/registry.mts";
import { open } from "../lib/steps/directive.mts";
import type { StepContext } from "../lib/steps/engine.mts";
import { criteriaUnit, plannedCriteria } from "../lib/through-build.mts";
import { draftPath } from "../lib/patch-agreement.mts";
import { resolvePrBase, scopeFor } from "../lib/scope.mts";
import { addGitExclude } from "../lib/progress.mts";

/** PR の本文の下書き（pr create が作成後に消す）を git の除外に足す行 */
export const DRAFT_EXCLUDE_LINE = "/.tmp/hikyaku-pr-*.md";

/** PR の本文のうち、hikyaku が作る事実の節の目印。pr update-body --facts がこの間を差し替える */
export const FACTS_BEGIN = "<!-- hikyaku:facts -->";
export const FACTS_END = "<!-- /hikyaku:facts -->";
/** 通し実行の、受け入れ基準ごとの確認の表の目印。記録は .tmp/ にあり、無くなっていることがあるので、事実の節とは別に差し替える */
export const CRITERIA_BEGIN = "<!-- hikyaku:criteria -->";
export const CRITERIA_END = "<!-- /hikyaku:criteria -->";

/** 「Hikyaku への報告」の節のうち、hikyaku が作る枠（起票のリンク・注意・issue の本文になるコードブロック）の目印 */
export const FEEDBACK_BEGIN = "<!-- hikyaku:feedback -->";
export const FEEDBACK_END = "<!-- /hikyaku:feedback -->";
const FEEDBACK_HEADING = "Hikyaku への報告";
const FEEDBACK_ISSUES = "https://github.com/tak-solder/hikyaku/issues/new";
/** 報告の行（`- [ ] [中] 何が起きるか（発生した版: 4.0.0）`）。形は skills/cycle/references/close.md・skills/patch/references/close.md と組 */
const REPORT_LINE = /^\s*[-*]\s+\[[ xX]\]\s*\[(高|中|低)\]\s*\S/;
const SEVERITIES = ["高", "中", "低"];

/**
 * 「Hikyaku への報告」の節の報告の行を、issue にそのまま貼れる形にまとめる。節の先頭に、起票のリンクと、公開リポジトリである注意と、
 * issue（簡易フィードバック）の本文になるコードブロックを置き、報告の行は影響度の高い順にその中へ移す。
 * PR の本文に直に並べると、チェックボックスとして描画され、Markdown のまま写せない。枠はどのリポジトリでも同じなので、
 * 手順書には書かせず、ここで組み立てる（LLM が書くのは報告の行だけ）。送るかどうかはユーザーが決める（原則15）。
 * 何度実行しても同じ結果になる（枠の中の行と、あとから足した行をまとめ直す）。報告の行が無ければ何もしない
 */
export function frameFeedback(current: string): string {
  const lines = current.split("\n");
  const mask = fenceMask(lines);
  const headingAt = (index: number): { depth: number; text: string } | undefined => {
    const match = mask[index] === true ? null : /^ {0,3}(#{1,6})\s+(.*)$/.exec(lines[index] ?? "");
    return match === null ? undefined : { depth: (match[1] as string).length, text: match[2] as string };
  };
  const start = lines.findIndex((_, index) => { const heading = headingAt(index); return heading !== undefined && headingMatches(heading.text, FEEDBACK_HEADING); });
  if (start === -1) return current;
  const depth = headingAt(start)?.depth ?? 2;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = headingAt(index);
    // 事実の節と表の目印は、次の節の始まり（見出しの前の行に置かれる）
    if ((heading !== undefined && heading.depth <= depth) || [FACTS_BEGIN, CRITERIA_BEGIN].includes((lines[index] ?? "").trim())) { end = index; break; }
  }
  const section = lines.slice(start + 1, end);
  const begin = section.findIndex((line) => line.trim() === FEEDBACK_BEGIN);
  const finish = section.findIndex((line) => line.trim() === FEEDBACK_END);
  if ((begin === -1) !== (finish === -1) || finish < begin) {
    throw new HikyakuError(`本文の「${FEEDBACK_HEADING}」に、目印の片方（${begin === -1 ? FEEDBACK_END : FEEDBACK_BEGIN}）だけが残っているので、まとめ直しません`, "目印の行を消すか、対に直してから、もう一度実行してください。");
  }
  const framed = begin === -1 ? [] : section.slice(begin + 1, finish);
  const rest = begin === -1 ? section : [...section.slice(0, begin), ...section.slice(finish + 1)];
  const reports = [...new Set([...framed, ...rest].filter((line) => REPORT_LINE.test(line)).map((line) => line.trim()))];
  if (reports.length === 0) return current;
  const severity = (line: string): number => SEVERITIES.indexOf(REPORT_LINE.exec(line)?.[1] ?? "低");
  const sorted = SEVERITIES.flatMap((_, level) => reports.filter((line) => severity(line) === level));
  const others = rest.filter((line) => !REPORT_LINE.test(line));
  while (others.length > 0 && (others[0] as string).trim() === "") others.shift();
  while (others.length > 0 && (others[others.length - 1] as string).trim() === "") others.pop();
  const block = [
    FEEDBACK_BEGIN,
    `[Hikyaku に起票する（簡易フィードバック）](${FEEDBACK_ISSUES}?template=feedback-quick.md)。開いた issue の本文を、下のコードブロックの中身で置き換えてください。`,
    "",
    `Hikyaku のリポジトリは公開されています。起票する前に全文を読み、プロジェクトの固有名が残っていないか確かめてください。詳しく伝えたい項目は、[詳しいフィードバック](${FEEDBACK_ISSUES}?template=feedback-detail.yml)の issue を別に立ててください。`,
    "",
    "```markdown",
    "## 報告",
    "",
    ...sorted,
    "```",
    FEEDBACK_END,
  ];
  return [...lines.slice(0, start + 1), "", ...block, ...(others.length === 0 ? [] : ["", ...others]), ...(end === lines.length ? [""] : ["", ...lines.slice(end)])].join("\n");
}

register({
  name: "pr body",
  summary: "PR 本文に貼る事実の節（差分の事実・宣言の変更・未決事項・issue への参照）をまとめて出す",
  usage: "hikyaku pr body <phase> [<cycle>] [--draft [--dry-run]] [--root <path>] [--json]",
  options: ["draft"],
  maxOperands: 2,
  writes: true,
  details: [
    "PR の本文を組み立てる手順（サイクルの pr、patch の publish）が、本文にそのまま貼る",
    "部分を1回で出します。中身は次のコマンドの出力と同じで、中身の無い節は出しません。",
    "",
    "  基準ごとの確認   build criteria の記録から作る表（サイクルと patch）",
    "  差分の事実       diff facts --format pr（サイクルと patch）",
    "  宣言の変更       [app]・[[app.areas]] の変更と、それを拠り所にした受け入れ（変わったときだけ）",
    "  未決事項         未解決の退け・マージの前に決める事項・期限を過ぎた事項（サイクルに属す作業単位だけ）",
    "  見直した決まり   docs review で決めたこと（サイクルと patch）",
    "  issue への参照   サイクルの issue を閉じる行（本文の末尾。patch には付けない）",
    "",
    `出力は目印（${FACTS_BEGIN} と ${FACTS_END}）で囲みます。PR を作ったあとにレビューの指摘で直したら、`,
    "pr update-body <phase> [<cycle>] --pr <PR> --facts が、本文のうちこの目印の間だけを今の差分で作り直します。",
    "",
    `--draft は通し実行と patch だけ。書いておいた下書き（.tmp/hikyaku-pr-<phase>.md）の目印の間を差し替え（無ければ末尾に足す）、入れた節の名前と、`,
    "確かめていない基準だけを出します。中身を読まずに済むので、基準の多いサイクルでも出力が増えません。何度実行しても同じ結果です。",
    "下書きに「Hikyaku への報告」の節があれば、報告の行（`- [ ] [高|中|低] …`）を、issue にそのまま貼れるコードブロックにまとめ、",
    "起票のリンクと、公開リポジトリである注意を添えます（影響度の高い順。送るかどうかはユーザーが決める）。",
    "",
    "--draft のほかは、作業ツリーに書き込みません。本文の下書きの置き場（.tmp/hikyaku-pr-*.md）を git の除外（.git/info/exclude）に",
    "足します（下書きが git add -A などでコミットされないように）。--dry-run では、除外にも足しません。",
    "",
    "目印の片方だけが本文に残っているとき（始まりだけ、終わりだけ）は、差し替えずに終了コード 1 で止まります",
    "（末尾に足すと、次の差し替えが、残っていた目印との間に人が書いた文章を消すため）。目印の行を消すか、対に直してください。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    // 各フェーズの手順は、この出力を貼った下書きを .tmp/ に書く。未追跡のまま残ると git add -A でコミットされ、
    // デフォルトブランチに入る（sandbox の動作確認で起きた）。下書きを書く直前のこのコマンドで除外に足す
    if (!flagBoolean(args, "dry-run")) addGitExclude(process.cwd(), DRAFT_EXCLUDE_LINE);
    const composed = await composePrBody(args, operands[0], operands[1]);
    const body = [composed.criteria, composed.body].filter((part) => part !== undefined).join("\n\n");
    if (flagBoolean(args, "draft")) {
      writeDraft(args, composed, operands[1]);
      return;
    }
    emit({ phase: composed.phase, ok: true, sections: composed.sections, body }, () => body);
  },
});

interface ComposedBody { phase: string; sections: { name: string; markdown: string }[]; body: string; criteria?: string }

/** 本文に貼る事実の節を、目印で囲んで組み立てる。下書きの表とサイクルの終了は、PR を作る手順（pr・publish の報告）が確かめる */
export async function composePrBody(args: ParsedArgs, phaseOperand: string | undefined, cycleOperand: string | undefined): Promise<ComposedBody> {
  const { phase, ctx } = open(args, phaseOperand, cycleOperand);
  if (phase !== "through" && !isPatchPhase(phase)) throw new HikyakuError(`${phase} には PR を作る手順がありません`);

  const sections: { name: string; markdown: string }[] = [];
  sections.push({ name: "facts", markdown: await factsSection(args, phase, cycleOperand) });
  if (declarationArgs(ctx)["declarationChanged"] !== false) {
    sections.push({ name: "premises", markdown: premisesPrSection(premisesReview(ctx.config)) });
  }
  if (ctx.cycle !== undefined) {
    const ledger = readLedger(ctx.cycle.directory);
    const section = prSection(ledger, cycleTimeline(ctx.config, ctx.cycle), phase);
    sections.push({ name: "ledger", markdown: section.markdown });
    // patch はサイクルの issue を参照しない（サイクルの PR の流れの外で作るため）
    if (!isPatchPhase(phase)) sections.push({ name: "ref", markdown: cycleRefLine(ctx.config.external.target, ctx.cycle.record.external) });
  }
  sections.push({ name: "reviewed", markdown: docReviewSection(ctx.config.repoRoot, criteriaUnit(phase, ctx.cycle)) });
  const filled = sections.filter((section) => section.markdown.trim() !== "");
  const inner = filled.map((section) => section.markdown.trim()).join("\n\n");
  // 中身が無くても目印は出す（あとで差し替えるとき、置き場所が分かるように）
  const body = inner === "" ? `${FACTS_BEGIN}\n${FACTS_END}` : `${FACTS_BEGIN}\n${inner}\n${FACTS_END}`;
  const criteria = criteriaSection(ctx);
  return { phase, sections: criteria === undefined ? filled : [{ name: "criteria", markdown: criteria }, ...filled], body, ...(criteria === undefined ? {} : { criteria }) };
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
function writeDraft(args: ParsedArgs, composed: ComposedBody, cycleOperand: string | undefined): void {
  if (composed.phase !== "through" && !isPatchPhase(composed.phase)) throw new HikyakuError("--draft は through と patch でだけ使えます");
  const draft = draftPath(composed.phase);
  const { ctx } = open(args, composed.phase, cycleOperand);
  const path = join(ctx.config.repoRoot, draft);
  if (!existsSync(path)) throw new HikyakuError(`PR の本文の下書き（${draft}）がありません`, "人が読む部分を書いてから実行してください。");
  const dryRun = flagBoolean(args, "dry-run");
  if (!dryRun) writeFileSync(path, replaceGenerated(frameFeedback(readFileSync(path, "utf8")), composed), "utf8");
  const records = readCriteria(ctx.config.repoRoot, criteriaUnit(ctx.unit, ctx.cycle));
  const open_ = [...records].filter(([, text]) => isOpen(text)).map(([id, text]) => `${id}: ${text}`);
  const sections = composed.sections.map((section) => SECTION_TITLES[section.name] ?? section.name);
  emit({ phase: composed.phase, ok: true, draft, sections, open: open_, dryRun }, () =>
    [`${draft} に${dryRun ? "入れます（--dry-run）" : "入れました"}: ${sections.join("、")}`, ...open_.map((line) => `確かめていない基準: ${line}`)].join("\n"),
  );
}

/**
 * 本文の目印の間を差し替える。目印が無ければ末尾に足す。
 * 片方だけが残っていれば（始まりだけ、終わりだけ、終わりが始まりより前だけ）止める。末尾に足すと目印が増え、
 * 次の差し替えが、残っていた目印との間に人が書いた文章を消す
 */
function replaceBlock(current: string, [beginMark, endMark]: [string, string], block: string): string {
  const begin = current.indexOf(beginMark);
  const end = current.indexOf(endMark, begin === -1 ? 0 : begin);
  if (begin === -1 && end === -1) return `${current.trimEnd()}${current.trim() === "" ? "" : "\n\n"}${block}\n`;
  if (begin === -1 || end === -1) {
    throw new HikyakuError(
      `本文に、目印の片方（${begin === -1 ? endMark : beginMark}）だけが残っているので、差し替えません`,
      `対になる目印（${begin === -1 ? beginMark : `${endMark}。始まりより後ろ`}）を足すか、残っている目印の行を消してから（節は末尾に足します）、もう一度実行してください。`,
    );
  }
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
    const prBase = await resolvePrBase(scope);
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
  return renderFactsPr(facts);
}
