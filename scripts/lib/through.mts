/**
 * サイクル（PLAN から CLOSE までを1つのセッションで進め、ビルドはサブエージェントに任せる）を進められるかの判定。
 *
 * 決めるのはここだけ（start through と、through の fit）。
 * 状態は保存せず、記録（サイクル直下の progress.jsonl）と作業ツリーから導く。
 *
 *   始める前  終えていないサイクルで、v3 の経路で設計かビルドを始めておらず、依存しているサイクルが終わっているか
 *   設計の後  ビルドの予測ピークが上限に収まり、並行サイクルの設計と触れるパスが重ならないか
 */

import { trackedCycleDesigns } from "./remote.mts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { draftPath } from "./patch-agreement.mts";
import type { ResolvedConfig } from "./config.mts";
import { cycleDir, cycleDirName, dependencyTarget, loadCycles } from "./cycles.mts";
import { isUnmet } from "./criteria-record.mts";
import { definedCriteria, unreadCriteria } from "./traceability.mts";
import { consentDecided, readLedger } from "./ledger.mts";
import { legacyCycleMessage } from "./phase.mts";
import { readProgress, RESTART, type ProgressEvent } from "./progress.mts";
import { overlaps, repositoryFiles, touchedPaths } from "./risk.mts";
import { formatK } from "./tokens.mts";
import type { CycleContext } from "./workspace.mts";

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

/** サイクルの記録があり、PR の公開まで終えていないか */
export function throughUnpublished(events: ProgressEvent[]): boolean {
  const own = events.filter((event) => event.skill === "through");
  return own.length > 0 && lastResult(own, "publish") !== "done";
}

/** v3 の planner で企画を終え、要件に合意しているか。その場合は設計から始める */
export function plannedBefore(cycleDirectory: string): boolean {
  return lastResult(eventsOf(join(cycleDirectory, "planning"), "planner"), "G1") === "approved";
}

interface CycleFit {
  fit: boolean;
  /** 進められない理由。空なら進められる */
  reasons: string[];
}

/** 始める前の判定。もう始めている（再開）なら、始められるかは問い直さない */
export function cycleFit(config: ResolvedConfig, cycle: CycleContext): CycleFit {
  const reasons: string[] = [];
  const events = throughEvents(cycle.directory);
  if (cycle.record.status !== "active" && !(cycle.record.status === "closed" && throughUnpublished(events))) {
    return { fit: false, reasons: [`サイクルは ${cycle.record.status} です`] };
  }
  const legacy = legacyCycleMessage(cycle);
  if (legacy !== undefined) return { fit: false, reasons: [legacy] };
  if (events.length > 0) return { fit: true, reasons };

  // 依存列は ID のほか、ディレクトリ名や slug でも書かれうる（cycle status と同じく、解決した ID で比べる）
  const records = loadCycles(config.hikyakuRoot);
  const depends = new Set(cycle.record.dependsOn.map((value) => dependencyTarget(records, value)?.id ?? value));
  const waits = records.filter((record) => record.status === "active" && depends.has(record.id));
  if (waits.length > 0) reasons.push(`依存しているサイクルが終わっていません（${waits.map(cycleDirName).join(", ")}）`);
  // メインの文脈の大きさは見ない。[context] limit はビルド1つを受け持つサブエージェントの上限で、メインの上限ではない。
  // メインが足りなくなっても、新しいセッションで続きから再開できる
  return { fit: reasons.length === 0, reasons };
}

/** 設計のあとの判定 */
export interface DesignFit {
  /** 予測ピークが上限を超えている（分け直すか、切り替えるしかない） */
  overPeak?: string;
  /** 並行サイクルの設計と重なるパス（サイクルごとに1行） */
  overlapping: string[];
}

export function designFit(config: ResolvedConfig, cycle: CycleContext, peak: number | undefined, declared: string[]): DesignFit {
  const limit = config.context.limit;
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
  // 別のブランチで進行中のサイクル（マージされるまで、手元の一覧に無い）。手元にあるリモート追跡ブランチの設計を読む（fetch はしない）
  const known = new Set(loadCycles(config.hikyakuRoot).map((record) => cycleDirName(record)));
  for (const { cycle: theirs, branch, texts } of trackedCycleDesigns(config, known, DESIGN_DOCUMENTS)) {
    files ??= repositoryFiles(config);
    const listed = files;
    const hits = texts.flatMap((text) => touchedPaths(text)).filter((path) => own.some((mine) => overlaps(mine, path, listed)));
    if (hits.length > 0) overlapping.push(`${theirs}（origin/${branch} の、最後に fetch した時点の設計）: ${[...new Set(hits)].join(", ")}`);
  }
  return {
    ...(peak !== undefined && peak > limit ? { overPeak: `ビルドの予測ピーク（${formatK(peak)}）が、上限（${formatK(limit)}）を超えています。ビルドを分け直してください` } : {}),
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
  if (!existsSync(path)) return undefined;
  const stories = readFileSync(path, "utf8");
  const shape = "`- [ ] US-1.1: …（出所: …）`";
  if (definedCriteria(stories).length === 0) return `planning/user-stories.md に受け入れ基準の行（${shape}）がありません`;
  const unread = unreadCriteria(stories);
  if (unread.length === 0) return undefined;
  return `planning/user-stories.md に、受け入れ基準として読めない行があります（${shape} の形に直す。基準でなければチェックボックスを外す）:\n${unread.map((line) => `  ${line}`).join("\n")}`;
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
 * v3 の planner で企画を終えたサイクルの planning/ と、以前の版がサイクルの下に置いた patch の記録（patches/）は、
 * サイクルの手順が書いたものではないので見ない
 */
export function extraDocumentsProblem(cycle: CycleContext): string | undefined {
  const planned = plannedBefore(cycle.directory);
  const extra = readdirSync(cycle.directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(cycle.directory, join(entry.parentPath, entry.name)).split("\\").join("/"))
    .filter((path) => !KEPT_DOCUMENTS.has(path) && !path.startsWith("patches/") && !(planned && path.startsWith("planning/")));
  if (extra.length === 0) return undefined;
  return `サイクルに残さない文書があります: ${extra.sort().join(", ")}。要る中身を PR の本文か design-delta.md に移して消してください`;
}

/** PR の本文の下書き（リポジトリルートからの相対パス） */
const THROUGH_DRAFT = draftPath("through");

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
 * （patch は合意を取り直す）。unit は、案内のコマンドに出すフェーズ名。未達の行の形は criteria-record.mts の isUnmet と組
 */
export function draftTableProblem(draft: string, criteria: string[], decided: string[] | undefined, unit = "through"): string | undefined {
  if (!/^ビルドの実行: (Workflow|Agent ツール)/m.test(draft)) return "下書きに「ビルドの実行: Workflow（…）」か「ビルドの実行: Agent ツール（…）」の行がありません";
  const rows = draft.split("\n").filter((line) => line.trim().startsWith("|"));
  // 1列目（基準の番号）の後ろが、確認の欄。欄の中の縦棒は pr body が `\|` にしている
  const checkedBy = (row: string): string => row.trim().replace(/^\|[^|]*\|/, "").replace(/\|\s*$/, "");
  const rowsOf = (id: string): string[] => rows.filter((row) => (row.split("|")[1] ?? "").split(/[^A-Za-z0-9.-]+/).includes(id));
  if (rows.length < 3) return `下書きに「受け入れ基準ごとの確認」の表がありません。build criteria ${unit} --check で記録を確かめ、pr body ${unit} --draft で入れてください`;
  const missing = criteria.filter((id) => rowsOf(id).length === 0);
  if (missing.length > 0) return `下書きの「受け入れ基準ごとの確認」の表に行の無い基準があります: ${missing.join(", ")}`;
  const unmet = criteria.filter((id) => rowsOf(id).some((row) => isUnmet(checkedBy(row)) && !(decided ?? []).some((item) => new RegExp(`(?<![\\w-])${item.replaceAll(".", "\\.")}(?![\\w-])`).test(row))));
  if (unmet.length === 0) return undefined;
  return decided === undefined
    ? `合意した挙動を満たしていません: ${unmet.join(", ")}。直すか、下書きの合意を変えて scope を done で報告し直し、P1 で合意を取り直してください`
    : `未達の基準に、ユーザーの決定がありません: ${unmet.join(", ")}。ユーザーに尋ねて questions.md に答えと「失うもの」を書き、build criteria through --record でその番号（Q14 など）を書いてから、pr body through --draft をやり直してください`;
}
