/**
 * 通し実行（PLAN から CLOSE までを1つのセッションで進め、ビルドはサブエージェントに任せる経路）の判定。
 *
 * できるかを決めるのはここだけ（start through と、through の fit）。
 * 状態は保存せず、記録（サイクル直下の progress.jsonl）と作業ツリーから導く。
 *
 *   始める前  フェーズごとの経路でまだ始めておらず、1つのセッションと1本の PR で終えられるサイクルか
 *   設計の後  ビルドの予測ピークが見積もりの上限に収まり、並行サイクルの設計と触れるパスが重ならないか
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { draftPath } from "./patch-agreement.mts";
import { parseBranch } from "./branch.mts";
import type { ResolvedConfig } from "./config.mts";
import { cycleDir, cycleDirName, loadCycles } from "./cycles.mts";
import { definedCriteria } from "./traceability.mts";
import { gitSync } from "./git.mts";
import { consentDecided, readLedger } from "./ledger.mts";
import { RETURN_FILE } from "./phase.mts";
import { readProgress, RESTART, type ProgressEvent } from "./progress.mts";
import { overlaps, repositoryFiles, touchedPaths } from "./risk.mts";
import { measureCurrent } from "./session.mts";
import { isSpikeCycle } from "./spike.mts";
import { loadTasklist } from "./tasklist.mts";
import { formatK } from "./tokens.mts";
import type { CycleContext } from "./workspace.mts";

/** 通し実行の始めから PR までに、メインの文脈が増える見込み（ビルドはサブエージェントなので入らない） */
export const MAIN_GROWTH = 80_000;

const DESIGN_DOCUMENTS = ["design-delta.md", "contracts.md"];

/** 今回の回の記録（step restart より後） */
function eventsOf(directory: string, skill: string): ProgressEvent[] {
  if (!existsSync(directory)) return [];
  const own = readProgress(directory).filter((event) => event.skill === skill);
  return own.slice(own.findLastIndex((event) => event.result === RESTART) + 1);
}

function lastResult(events: ProgressEvent[], step: string): string | undefined {
  return events.findLast((event) => event.step === step)?.result;
}

const throughEvents = (cycleDirectory: string): ProgressEvent[] => eventsOf(cycleDirectory, "through");

/** 通し実行の途中か終えたか。フェーズごとの経路に切り替えた（fit を skipped）サイクルは含めない */
export function throughActive(cycleDirectory: string): boolean {
  const events = throughEvents(cycleDirectory);
  return events.length > 0 && lastResult(events, "fit") !== "skipped";
}

/** フェーズごとの経路に切り替えたか */
export function throughAbandoned(cycleDirectory: string): boolean {
  return lastResult(throughEvents(cycleDirectory), "fit") === "skipped";
}

/** 通し実行の記録があり、PR の公開まで終えていないか */
export function throughUnpublished(events: ProgressEvent[]): boolean {
  const own = events.filter((event) => event.skill === "through");
  return own.length > 0 && lastResult(own, "publish") !== "done" && lastResult(own, "fit") !== "skipped";
}

/** 企画をフェーズごとの経路（planner）で終え、要件に合意しているか。通し実行は設計から始める */
export function plannedBefore(cycleDirectory: string): boolean {
  return lastResult(eventsOf(join(cycleDirectory, "planning"), "planner"), "G1") === "approved";
}

/**
 * 通し実行から切り替えたサイクルの、planner の記録。通し実行で終えた企画（要件の作成と G1）を planner の手順として読み、
 * 残り（振り返り・PR）から続けられるようにする
 */
export function inheritPlanning(cycleDirectory: string, events: ProgressEvent[]): ProgressEvent[] {
  if (!throughAbandoned(cycleDirectory) || events.some((event) => event.skill === "planner" && event.step === "G1")) return events;
  const through = throughEvents(cycleDirectory);
  const stories = through.findLast((event) => event.step === "stories" && event.result === "done");
  const agreed = through.findLast((event) => event.step === "G1" && event.result === "approved");
  if (stories === undefined || agreed === undefined) return events;
  const done = (["inputs", "scope", "user-stories"] as const).map((step): ProgressEvent => ({ at: stories.at, skill: "planner", step, result: "done" }));
  const review: ProgressEvent = { at: stories.at, skill: "planner", step: "review", result: "skipped", reason: "通し実行で企画を終えた" };
  return [...done, review, { ...agreed, skill: "planner" }, ...events];
}

export interface ThroughFit {
  fit: boolean;
  /** できない理由。空なら通し実行にできる */
  reasons: string[];
  /** 通し実行で扱いが変わる、ユーザーに伝えること */
  notices: string[];
}

/** 始める前の判定。もう始めている（再開）なら、始められるかは問い直さない */
export function throughFit(config: ResolvedConfig, cycle: CycleContext): ThroughFit {
  const reasons: string[] = [];
  const notices: string[] = [];
  const stop = (reason: string): ThroughFit => ({ fit: false, reasons: [reason], notices });
  if (throughAbandoned(cycle.directory)) return stop("フェーズごとの経路に切り替えています");
  const events = throughEvents(cycle.directory);
  if (cycle.record.status !== "active" && !(cycle.record.status === "closed" && throughUnpublished(events))) return stop(`サイクルは ${cycle.record.status} です`);
  if (events.length > 0) return { fit: true, reasons, notices };

  if (eventsOf(join(cycle.directory, "planning"), "planner").length > 0 && !plannedBefore(cycle.directory)) reasons.push("企画をフェーズごとの経路で進めています");
  if (existsSync(join(cycle.directory, RETURN_FILE))) reasons.push("差し戻し中です");
  if (isSpikeCycle(cycle.directory)) reasons.push("スパイクのサイクルです");
  if (loadTasklist(cycle.directory).length > 0 || eventsOf(join(cycle.directory, "design"), "architect").length > 0) {
    reasons.push("設計をフェーズごとの経路で始めています");
  } else {
    const started = startedBranches(config, cycle.name);
    if (started.length > 0) reasons.push(`フェーズごとの経路のブランチがあります（${started.join(", ")}）`);
  }
  if (cycle.record.profile === "thorough") reasons.push("profile が thorough です（途中の確認をすべてユーザーが行う）");
  const waits = loadCycles(config.hikyakuRoot).filter((record) => record.status === "active" && cycle.record.dependsOn.includes(record.id));
  if (waits.length > 0) reasons.push(`依存しているサイクルが終わっていません（${waits.map(cycleDirName).join(", ")}）`);
  const tokens = measureCurrent(process.env).tokens;
  if (tokens !== undefined && tokens + MAIN_GROWTH > config.context.limit) {
    reasons.push(`このセッションの文脈（${formatK(tokens)}）に通し実行の見込み（${formatK(MAIN_GROWTH)}）を足すと、上限（${formatK(config.context.limit)}）を超えます。新しいセッションでなら始められます`);
  }
  if (config.review.code.provider.provider === "codex") notices.push("コードレビューは [review] の codex ではなく、サブエージェントが1回行います");
  return { fit: reasons.length === 0, reasons, notices };
}

/** そのサイクルの、フェーズごとの経路のブランチ（ローカルと追跡参照） */
function startedBranches(config: ResolvedConfig, cycle: string): string[] {
  const refs = gitSync(config.repoRoot, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"]) ?? "";
  const names = refs.split("\n").map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, ""));
  return [...new Set(names)].filter((name) => {
    const parsed = parseBranch(config.branch, name);
    return parsed?.cycle === cycle && (parsed.phase === "architect" || parsed.phase.startsWith("build-"));
  });
}

/** 設計のあとの判定 */
export interface DesignFit {
  /** 予測ピークが上限を超えている（分け直すか、切り替えるしかない） */
  overPeak?: string;
  /** 並行サイクルの設計と重なるパス（サイクルごとに1行） */
  overlapping: string[];
}

export function designFit(config: ResolvedConfig, cycle: CycleContext, peak: number | undefined, declared: string[]): DesignFit {
  const limit = config.peakBands.estimateLimit;
  const own = [...declared, ...documentPaths(join(cycle.directory, "design"))];
  const overlapping: string[] = [];
  let files: string[] | undefined;
  for (const record of loadCycles(config.hikyakuRoot)) {
    if (record.status !== "active" || record.id === cycle.record.id) continue;
    const directory = cycleDir(config.hikyakuRoot, record);
    const theirs = documentPaths(join(directory, "design"));
    if (theirs.length === 0) continue;
    files ??= repositoryFiles(config);
    const known = files;
    const hits = theirs.filter((path) => own.some((mine) => overlaps(mine, path, known)));
    if (hits.length > 0) overlapping.push(`${cycleDirName(record)}: ${[...new Set(hits)].join(", ")}`);
  }
  return {
    ...(peak !== undefined && peak > limit ? { overPeak: `ビルドの予測ピーク（${formatK(peak)}）が、見積もりの上限（${formatK(limit)}）を超えています` } : {}),
    overlapping,
  };
}

function documentPaths(directory: string): string[] {
  return DESIGN_DOCUMENTS.map((name) => join(directory, name))
    .filter((path) => existsSync(path))
    .flatMap((path) => touchedPaths(readFileSync(path, "utf8")));
}

/** user-stories.md に、基準ごとの確認の表と突き合わせられる番号があるか */
export function storiesProblem(cycle: CycleContext): string | undefined {
  const path = join(cycle.directory, "planning", "user-stories.md");
  if (!existsSync(path) || definedCriteria(readFileSync(path, "utf8")).length > 0) return undefined;
  return "planning/user-stories.md に受け入れ基準の行（`- [ ] US-1.1: …（出所: …）`）がありません";
}

/** 通し実行がサイクルに残す文書（サイクルのディレクトリからの相対パス）。ほかは PR の本文か、永続化の候補に入れる */
const KEPT_DOCUMENTS = new Set([
  ".hikyaku.config",
  "planning/intake.md",
  "planning/user-stories.md",
  "planning/questions.md",
  "design/design-delta.md",
  "design/contracts.md",
  "decisions.jsonl",
  "progress.jsonl",
  "progress.local.jsonl",
]);

/**
 * 残すと決めたもの以外の文書がサイクルに無いか。読む人の決まっていない文書は、書く費用と、後の手順が読み直す費用だけが残る。
 * 企画をフェーズごとの経路で終えたサイクルの planning/ と、サイクルに属す patch の記録は、通し実行が書いたものではないので見ない
 */
export function extraDocumentsProblem(cycle: CycleContext): string | undefined {
  const planned = plannedBefore(cycle.directory);
  const extra = readdirSync(cycle.directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(cycle.directory, join(entry.parentPath, entry.name)).split("\\").join("/"))
    .filter((path) => !KEPT_DOCUMENTS.has(path) && !path.startsWith("patches/") && !(planned && path.startsWith("planning/")));
  if (extra.length === 0) return undefined;
  return `通し実行で残さない文書がサイクルにあります: ${extra.sort().join(", ")}。要る中身を PR の本文か design-delta.md に移して消してください`;
}

/** PR の本文の下書き（リポジトリルートからの相対パス） */
export const THROUGH_DRAFT = draftPath("through");

/**
 * PR の本文の「受け入れ基準ごとの確認」の表の検査。user-stories.md のどの基準にも行があり、`未達` の行には
 * ユーザーが決めた事項の ID があること。要件の未達を、ユーザーの決定なしに PR まで通さないための検査
 */
export function acceptanceProblem(config: ResolvedConfig, cycle: CycleContext): string | undefined {
  const path = join(config.repoRoot, THROUGH_DRAFT);
  if (!existsSync(path)) return `PR の本文の下書き（${THROUGH_DRAFT}）がありません`;
  const criteria = definedCriteria(readFileSync(join(cycle.directory, "planning", "user-stories.md"), "utf8"));
  return draftTableProblem(readFileSync(path, "utf8"), criteria, readLedger(cycle.directory).items.filter(consentDecided).flatMap((item) => [item.open.id, ...(item.open.question === undefined ? [] : [item.open.question])]));
}

/**
 * 下書きの表の検査の本体（patch も使う）。decided は、未達の受け入れとして書ける決定の ID と問いの番号。undefined なら未達のまま出せない
 * （patch は合意を取り直す）
 */
export function draftTableProblem(draft: string, criteria: string[], decided: string[] | undefined): string | undefined {
  if (!/^ビルドの実行: (Workflow|Agent ツール)/m.test(draft)) return "下書きに「ビルドの実行: Workflow（…）」か「ビルドの実行: Agent ツール（…）」の行がありません";
  const unit = decided === undefined ? "<phase>" : "through";
  const rows = draft.split("\n").filter((line) => line.trim().startsWith("|"));
  const rowsOf = (id: string): string[] => rows.filter((row) => (row.split("|")[1] ?? "").split(/[^A-Za-z0-9.-]+/).includes(id));
  if (rows.length < 3) return `下書きに「受け入れ基準ごとの確認」の表がありません。build criteria ${unit} --check で記録を確かめ、pr body ${unit} --draft で入れてください`;
  const missing = criteria.filter((id) => rowsOf(id).length === 0);
  if (missing.length > 0) return `下書きの「受け入れ基準ごとの確認」の表に行の無い基準があります: ${missing.join(", ")}`;
  const unmet = criteria.filter((id) => rowsOf(id).some((row) => row.includes("未達") && !(decided ?? []).some((item) => new RegExp(`(?<![\\w-])${item.replaceAll(".", "\\.")}(?![\\w-])`).test(row))));
  if (unmet.length === 0) return undefined;
  return decided === undefined
    ? `合意した挙動を満たしていません: ${unmet.join(", ")}。直すか、下書きの合意を変えて scope を done で報告し直し、P1 で合意を取り直してください`
    : `未達の基準に、ユーザーの決定がありません: ${unmet.join(", ")}。ユーザーに尋ねて questions.md に答えと「失うもの」を書き、build criteria through --record でその番号（Q14 など）を書いてから、pr body through --draft をやり直してください`;
}
