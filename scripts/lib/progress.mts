/**
 * 作業単位の進捗ログ（progress.jsonl）。
 *
 * フェーズの中の手順がどこまで進んだかを、イベントの追記で記録する（#50）。
 * 現在地は保存しない。成果物とこのログから毎回導出する（steps/engine.mts）。
 * 追記しかしないので、書き換えの途中で壊れることも、無効になった記録を消すことも無い。
 * 人間が読むことは想定しない（表示は step status が整形する）。
 *
 * ファイルは作業単位のディレクトリ（サイクルの直下・patches/{YYYYMM}/{slug}/・HIKYAKU_ROOT の直下）に置き、成果物と一緒にコミットする。
 * 別のセッション・別のマシンから再開したときも、ここから続きを導出できる。
 *
 * PR を作ったあとの記録（publish）だけは、同じディレクトリのローカルの記録（progress.local.jsonl）に書き、
 * コミットしない。完了の記録（pr の done）は PR を作る前にコミットして1回だけ push し、PR を作ったあとに
 * 記録だけのコミットと push を足さないため。ローカルの記録は git の除外（.git/info/exclude）に入れる。
 * 別のマシンでは読めないが、publish は何度実行しても同じ結果になる操作だけなので、やり直せば足りる
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { appendJsonl, readJsonl } from "./jsonl.mts";

export const PROGRESS_FILE = "progress.jsonl";
/** コミットしない記録（publish）。git の除外に入れる */
const LOCAL_PROGRESS_FILE = "progress.local.jsonl";

/**
 * 作業中の控えの置き場。まるごと git の除外に入れる。Hikyaku が置くファイルの形だけを除外していると、メインのセッションが
 * 自分で置いた下書き（.tmp/g10-draft.md など）が git add -A でコミットに入る（試験走行で起きた）
 */
export const TMP_EXCLUDE_LINE = "/.tmp/";

export type StepResult = "done" | "skipped" | "approved" | "rejected" | "failed";
export const STEP_RESULTS: StepResult[] = ["done", "skipped", "approved", "rejected", "failed"];
/** 以前の版の記録にある結果（セッションの切り替え）。読むだけで、報告はできない。完了にも失敗にも数えない */
type LegacyResult = "handover";
const LEGACY_RESULTS: string[] = ["handover" satisfies LegacyResult];

/**
 * 同じ作業単位で、そのスキルの手順を最初から回し直す区切り（step restart）。
 * これより前の記録は現在地の導出に使わない。init の移行の回（--round migrate）で使う。古い記録は消さずに残る
 */
export const RESTART = "restart";
export const RESTART_STEP = "*";

/**
 * PR を作ったあとに、レビューの指摘などで直したことの記録（step feedback）。手順のステップではないので、
 * 現在地の導出には使わない（engine はステップの定義に無い記録を読まない）。修正と同じコミットに入れる
 */
export const FEEDBACK_STEP = "pr-feedback";

export interface ProgressEvent {
  at: string;
  /** 報告したスキル（init / through / patch。以前の版の記録には planner などもある） */
  skill: string;
  step: string;
  result: StepResult | typeof RESTART | LegacyResult;
  /** スキップ・失敗の理由 */
  reason?: string;
  /** ゲートでのユーザーの答え */
  input?: string;
  /**
   * ゲートの承認の種類（その回の consent が now なら consent）。その承認が同意だったか確認だったかを残す。
   * 無い記録は種類が分からない
   */
  approval?: "consent" | "confirm";
  /** step restart で始めた回の種類（init の migrate）。スキルが定義で読む */
  round?: string;
  /** 報告で添えた予測ピーク（トークン。サイクルの design・patch の scope） */
  peak?: number;
  /**
   * 害の重さの申告（サイクルの design の done。設計のうち最も重い害）。
   * 読む側（steps/design-consent.mts）は、高・中以外の値を欠けとして扱う
   */
  harm?: "高" | "中";
  /** 触れるパスの申告（design の done。設計が触れるパスの glob） */
  paths?: string[];
  /** patch の P1 の承認で提示した、decisions・constraints の文面（diff の行）。書いた差分がこの範囲なら、P2 で尋ね直さない */
  agreedText?: string;
  /** 報告で添えた PR（URL か番号。pr ステップ） */
  pr?: string;
  /** PR を作ったあとの修正の記録（step feedback）が拾った指摘の出どころ（レビューコメントの URL など） */
  sources?: string[];
  /** 以前の版が書いた、報告した時点のメインセッションのコンテキスト。読めるように残すだけで、新しくは書かない */
  context?: number;
  /** 以前の版が書いた、計測できなかった理由。新しくは書かない */
  contextUnavailable?: string;
  /** CLAUDE_CODE_SESSION_ID */
  session?: string;
  /** 報告した Hikyaku の版 */
  hikyaku?: string;
}

export function progressPath(unitDirectory: string): string {
  return join(unitDirectory, PROGRESS_FILE);
}

/**
 * ログを読む。壊れた行は推測で読み飛ばさずエラーにする。
 * 1行の欠けが「そのステップは未実施」と読まれ、手順が巻き戻るため
 */
export function readProgress(unitDirectory: string): ProgressEvent[] {
  const committed = readJsonl(progressPath(unitDirectory), isEvent, PROGRESS_LABELS);
  const local = readJsonl(join(unitDirectory, LOCAL_PROGRESS_FILE), isEvent, PROGRESS_LABELS);
  if (local.length === 0) return committed;
  // ローカルの記録は時刻の順に重ねる（同じ時刻ならコミットした記録を先に置く）
  return [...committed.map((event, index) => ({ event, key: 0, index })), ...local.map((event, index) => ({ event, key: 1, index }))]
    .sort((a, b) => a.event.at.localeCompare(b.event.at) || a.key - b.key || a.index - b.index)
    .map(({ event }) => event);
}

const PROGRESS_LABELS = {
  writer: "progress.jsonl は hikyaku step report だけが追記します。",
  shape: "進捗のイベント",
};

function isEvent(value: unknown): value is ProgressEvent {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["at"] === "string" &&
    typeof record["skill"] === "string" &&
    typeof record["step"] === "string" &&
    (STEP_RESULTS.includes(record["result"] as StepResult) || record["result"] === RESTART || LEGACY_RESULTS.includes(record["result"] as string))
  );
}

export function appendProgress(unitDirectory: string, event: ProgressEvent, options: { local?: boolean } = {}): void {
  if (options.local === true) {
    excludeLocalProgress(unitDirectory);
    appendJsonl(join(unitDirectory, LOCAL_PROGRESS_FILE), event);
    return;
  }
  appendJsonl(progressPath(unitDirectory), event);
}

/**
 * ローカルの記録を git の除外（共通の .git/info/exclude。worktree にも効く）に入れる。
 * 未追跡のファイルとして残ると、コミットを促される。
 * git を実行できなければ何もしない（記録は書く）
 */
function excludeLocalProgress(unitDirectory: string): void {
  mkdirSync(unitDirectory, { recursive: true });
  addGitExclude(unitDirectory, LOCAL_PROGRESS_FILE);
}

/**
 * 共通の .git/info/exclude（worktree にも効く）に1行を足す。既にあれば何もしない。git の外（テストの一時ディレクトリなど）や
 * git を実行できないときは何もしない
 */
export function addGitExclude(cwd: string, line: string): void {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const path = join(isAbsolute(common) ? common : join(cwd, common), "info", "exclude");
    const current = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (current.split("\n").some((existing) => existing.trim() === line)) return;
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${current === "" || current.endsWith("\n") ? "" : "\n"}${line}\n`, "utf8");
  } catch {
    // git の外では除外を足せない
  }
}
