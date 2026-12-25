/**
 * 通し実行（PLAN から CLOSE までを1つのセッションで進め、ビルドはサブエージェントに任せる経路）の判定。
 *
 * できるかを決めるのはここだけ。planner の route・start through・through の fit が同じ判定を使う。
 * 状態は保存せず、記録（planning/ と through/ の progress.jsonl）と作業ツリーから導く。
 *
 *   始める前  設計がまだ始まっておらず、1つのセッションと1本の PR で終えられるサイクルか
 *   設計の後  ビルドの予測ピークが見積もりの上限に収まり、並行サイクルの設計と触れるパスが重ならないか
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { branchName, parseBranch, type Phase } from "./branch.mts";
import type { ResolvedConfig } from "./config.mts";
import { cycleDir, cycleDirName, loadCycles } from "./cycles.mts";
import { definedCriteria } from "./traceability.mts";
import { currentBranch, gitSync } from "./git.mts";
import { consentDecided, readLedger } from "./ledger.mts";
import { RETURN_FILE } from "./phase.mts";
import { readProgress, RESTART, type ProgressEvent } from "./progress.mts";
import { overlaps, repositoryFiles, touchedPaths } from "./risk.mts";
import { measureCurrent } from "./session.mts";
import { isSpikeCycle } from "./spike.mts";
import { loadTasklist } from "./tasklist.mts";
import { formatK } from "./tokens.mts";
import type { CycleContext } from "./workspace.mts";

/** 通し実行の作業単位のディレクトリ（サイクルのディレクトリからの相対パス） */
export const THROUGH_DIRECTORY = "through";

/** 通し実行の設計から PR までに、メインの文脈が増える見込み（ビルドはサブエージェントなので入らない） */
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

/** 通し実行の途中か終えたか。フェーズごとの経路に切り替えた（fit を skipped）サイクルは含めない */
export function throughActive(cycleDirectory: string): boolean {
  const events = eventsOf(join(cycleDirectory, THROUGH_DIRECTORY), "through");
  return events.length > 0 && lastResult(events, "fit") !== "skipped";
}

/** フェーズごとの経路に切り替えたか */
export function throughAbandoned(cycleDirectory: string): boolean {
  return lastResult(eventsOf(join(cycleDirectory, THROUGH_DIRECTORY), "through"), "fit") === "skipped";
}

/** planner が通し実行へ進むと決めたか（route を done） */
export function routedThrough(cycleDirectory: string): boolean {
  return lastResult(eventsOf(join(cycleDirectory, "planning"), "planner"), "route") === "done";
}

/**
 * そのフェーズで居るべきブランチ。通し実行を planner から続けて始めたサイクルでは、企画のブランチのまま進める
 * （PR は1本で、企画のコミットもそこに入る。別のブランチを切ると、切り替えたときに企画の PR を作る場所が分かれる）
 */
export function expectedBranch(config: ResolvedConfig, phase: Phase, cycle: string | undefined, context: CycleContext | undefined): string {
  if (phase === "through" && context !== undefined) {
    const plan = branchName(config.branch, "plan", cycle);
    if (currentBranch(config.repoRoot) === plan && routedThrough(context.directory)) return plan;
  }
  return branchName(config.branch, phase, cycle);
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
  if (cycle.record.status !== "active") return { fit: false, reasons: [`サイクルは ${cycle.record.status} です`], notices };
  if (throughAbandoned(cycle.directory)) return { fit: false, reasons: ["フェーズごとの経路に切り替えています"], notices };
  if (throughActive(cycle.directory)) return { fit: true, reasons, notices };

  if (!existsSync(join(cycle.directory, "planning", "user-stories.md"))) reasons.push("planning/user-stories.md がありません（企画がまだ）");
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
    reasons.push(`このセッションの文脈（${formatK(tokens)}）に通し実行の見込み（${formatK(MAIN_GROWTH)}）を足すと、上限（${formatK(config.context.limit)}）を超えます。新しいセッションの /hikyaku:conductor からなら始められます`);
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
    return parsed?.cycle === cycle && (parsed.phase === "architect" || parsed.phase === "conductor" || parsed.phase.startsWith("build-"));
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
  const own = [...declared, ...documentPaths(join(cycle.directory, THROUGH_DIRECTORY))];
  const overlapping: string[] = [];
  let files: string[] | undefined;
  for (const record of loadCycles(config.hikyakuRoot)) {
    if (record.status !== "active" || record.id === cycle.record.id) continue;
    const directory = cycleDir(config.hikyakuRoot, record);
    const theirs = [THROUGH_DIRECTORY, "design"].flatMap((name) => documentPaths(join(directory, name)));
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

/** PR の本文の下書き（リポジトリルートからの相対パス） */
export const THROUGH_DRAFT = ".tmp/hikyaku-pr-through.md";

/**
 * PR の本文の「受け入れ基準ごとの確認」の表の検査。user-stories.md のどの基準にも行があり、`未達` の行には
 * ユーザーが決めた事項の ID があること。要件の未達を、ユーザーの決定なしに PR まで通さないための検査
 */
export function acceptanceProblem(config: ResolvedConfig, cycle: CycleContext): string | undefined {
  const path = join(config.repoRoot, THROUGH_DRAFT);
  if (!existsSync(path)) return `PR の本文の下書き（${THROUGH_DRAFT}）がありません`;
  const rows = readFileSync(path, "utf8").split("\n").filter((line) => line.trim().startsWith("|"));
  const criteria = definedCriteria(readFileSync(join(cycle.directory, "planning", "user-stories.md"), "utf8"));
  const rowsOf = (id: string): string[] => rows.filter((row) => (row.split("|")[1] ?? "").split(/[^A-Za-z0-9.-]+/).includes(id));
  if (rows.length < 3) return "下書きに「受け入れ基準ごとの確認」の表がありません";
  const missing = criteria.filter((id) => rowsOf(id).length === 0);
  if (missing.length > 0) return `下書きの「受け入れ基準ごとの確認」の表に行の無い基準があります: ${missing.join(", ")}`;
  const decided = readLedger(cycle.directory).items.filter(consentDecided).map((item) => item.open.id);
  const unmet = criteria.filter((id) => rowsOf(id).some((row) => row.includes("未達") && !decided.some((item) => row.includes(item))));
  if (unmet.length > 0) {
    return `未達の基準に、ユーザーの決定がありません: ${unmet.join(", ")}。ユーザーに尋ねて ledger open / ledger decide で記録し、その ID を行に書いてください`;
  }
  return undefined;
}
