/**
 * 未決事項と決定の記録（decisions.jsonl）— ADR 20261116-pending-items-ledger。
 *
 * サイクルの直下に追記型の decisions.jsonl を置き、CLI だけが書く。レコードは2種類:
 *
 *   open    事項。あとの段でユーザーが決めること（question。ledger open）、異議（objection。ledger object）、
 *           questions.md の答え（question / risk）と同意のゲートの承認（consent）（step report が写す。question-answers.mts）
 *   decide  決定（decided / consented / rejected / resolved）。決めるのはユーザー。ビルドが止まった理由に AI が尋ねずに
 *           答えたもの（questions.md の `**AI の答え**`）だけ、by=ai で写す（失うものの無い decided に限る）
 *
 * 事項と決定は ID で結び、状態（決まったか・期限が来たか）は記録と progress.jsonl から毎回導く。
 * 状態を表す欄は持たない。同じ ID の2回目の open はエラー（決める人を変えるレコードは無い）。
 *
 * 期限の判定（timingOf）がこのサイクルの期限の唯一の正。PR 本文の節（prSection）もこれを呼ぶ。
 *
 * 以前の版が書いた記録（作業単位ごとのファイル、provisional、ai:<フェーズ>・supervisor、phase:…、ほかの単位への
 * @参照）は、「以前の版の記録を読む」の節だけで読む。新しくは書けない。
 */

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Phase } from "./branch.mts";
import { HikyakuError } from "./errors.mts";
import { appendJsonl, readJsonl, type JsonlLabels } from "./jsonl.mts";
import { listPatchUnits } from "./patch.mts";
import { readProgress, RESTART, type ProgressEvent } from "./progress.mts";
import type { Harm } from "./risk.mts";
import type { ResolvedConfig } from "./config.mts";
import { currentEvents, evaluate, type SkillSteps } from "./steps/engine.mts";
import type { CycleContext } from "./workspace.mts";
import { ownerOf, stepsOf } from "./steps/index.mts";

const LEDGER_FILE = "decisions.jsonl";

/** サイクルの作業単位。記録はこの単位（サイクルの直下）にだけ書く */
const UNIT = "through";

/**
 * 事項の種類。ledger open が書くのは question だけ。objection は ledger object、risk（questions.md の「失うもの」の
 * ある答え）と consent（同意のゲートの承認）は step report が書く。provisional は以前の版の記録にだけある
 */
type ItemType = "question" | "provisional" | "objection" | "risk" | "consent";
const READABLE_TYPES: ItemType[] = ["question", "provisional", "objection", "risk", "consent"];
export type Decision = "decided" | "consented" | "rejected" | "resolved";
export const DECISIONS: Decision[] = ["decided", "consented", "rejected", "resolved"];
export const HARMS: Harm[] = ["高", "中"];
/**
 * 異議へのユーザーの決定。consented は異議を聞いたうえで選択どおりに進める（受け入れる）、
 * decided はユーザーが選択を改めた（受け入れるものが無い）
 */
export const OBJECTION_DECISIONS: Decision[] = ["consented", "decided"];

/**
 * 「誰が」。ledger のコマンドが書けるのは user だけ。ai は、ビルドが止まった理由に AI が尋ねずに答えたもの（questions.md の
 * `**AI の答え**`）で、question-answers.mts だけが書く。ユーザーの決定にも同意にも数えない（consentDecided）。
 * 以前の記録には ai:<フェーズ> と supervisor もある（読むだけ）
 */
const AI = "ai";
type Who = "user" | typeof AI | LegacyWho;

export interface OpenRecord {
  record: "open";
  at: string;
  id: string;
  /** 事項を記録した作業単位（through。以前の記録にはほかの単位もある） */
  unit: string;
  /**
   * 記録したときのその単位の現在のステップ。
   * 回は at と progress.jsonl の restart の記録から導く
   */
  step?: string;
  type: ItemType;
  summary: string;
  /** 正規化した「いつ」（gate・merge は @through を補って保存する） */
  when: string;
  who: Who;
  /** 拠り所にした外の前提の参照（ledger object が書く） */
  premises?: string[];
  /** 異議の根拠（食い違う宣言・記録。ledger object が書く） */
  basis?: string;
  /** 失うもの（退けた安全側の案の利点） */
  loses?: string;
  harm?: Harm;
  /** 問いの ID（ゲートの ID） */
  ask?: string;
  /**
   * step report が自動で書いた事項（同意のゲートの承認）。questions は questions.md の答えから写した事項。
   * ledger open / object の事項には付かない
   */
  source?: "step-report" | "questions";
  /** questions.md の問いの番号（その答えから写した事項） */
  question?: string;
  /**
   * 異議の害が上限を超えると ledger object が判定した（US-13.3）。害が中でも高と同じに扱い、
   * 受け入れには言葉と前提が要る（isHighObjection）
   */
  exceedsCeiling?: true;
  session?: string;
  hikyaku?: string;
}

export interface DecideRecord {
  record: "decide";
  at: string;
  id: string;
  /** 決めた作業単位（このレコードを置くファイル） */
  unit: string;
  decision: Decision;
  by: Who;
  /** ユーザーの答え（新しい決定には必ずある） */
  input?: string;
  /** ユーザーが受け入れると書いた言葉 */
  accepts?: string;
  /** AI の決定の理由。以前の版の記録にだけある */
  reason?: string;
  session?: string;
  hikyaku?: string;
}

type LedgerRecord = OpenRecord | DecideRecord;

const LABELS: JsonlLabels = {
  writer: "decisions.jsonl は hikyaku ledger だけが追記します。",
  shape: "未決事項の記録",
};

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isRecord(value: unknown): value is LedgerRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  if (!isString(r["at"]) || !isString(r["id"]) || !isString(r["unit"])) return false;
  if (r["record"] === "open") {
    return (
      READABLE_TYPES.includes(r["type"] as ItemType) && isString(r["summary"]) && isString(r["when"]) && isString(r["who"]) &&
      (r["premises"] === undefined || (Array.isArray(r["premises"]) && r["premises"].every(isString)))
    );
  }
  if (r["record"] === "decide") {
    return DECISIONS.includes(r["decision"] as Decision) && isString(r["by"]);
  }
  return false;
}

// ---------------------------------------------------------------------------
// 誰が

export function whoLabel(who: string): string {
  return who === "user" ? "ユーザー" : who === AI ? "AI" : legacyWhoLabel(who) ?? who;
}

/** 決めるのはユーザーだけで、ユーザーの答え（input）が要る */
function assertUserInput(input: string | undefined): void {
  if (input === undefined || input.trim() === "") {
    throw new HikyakuError("--input でユーザーの答えを添えてください", "決定はユーザーの答えと一緒に記録します（AI が代わりに決める手順はありません）。");
  }
}

// ---------------------------------------------------------------------------
// 前提の参照

/**
 * 前提の参照 `app.<key>` に使える [app] のキー（premises.mts の宣言の差分も同じものを使う）。
 * merge_gate は廃止した設定。以前の記録の参照を読めるように残す
 */
export const APP_KEYS = ["exposure", "data", "impact", "merge_gate"];

type Premise =
  | { kind: "app"; key: string }
  | { kind: "area"; name: string }
  | { kind: "constraints"; anchor: string }
  | { kind: "adr"; file: string }
  | { kind: "assumption"; text: string };

const PREMISE_HINT =
  "書式: app.exposure | app.data | app.impact | area:<name> | constraints#<anchor> | adr:<file> | assumption:<短い文>";

export function parsePremise(raw: string): Premise {
  const value = raw.trim();
  const rest = (prefix: string): string | undefined => (value.startsWith(prefix) ? value.slice(prefix.length).trim() : undefined);
  const app = rest("app.");
  if (app !== undefined && APP_KEYS.includes(app)) return { kind: "app", key: app };
  const area = rest("area:");
  if (area !== undefined && area !== "") return { kind: "area", name: area };
  const anchor = rest("constraints#");
  if (anchor !== undefined && anchor !== "") return { kind: "constraints", anchor };
  const adr = rest("adr:");
  if (adr !== undefined && adr !== "") return { kind: "adr", file: adr };
  const assumption = rest("assumption:");
  if (assumption !== undefined && assumption !== "") return { kind: "assumption", text: assumption };
  throw new HikyakuError(`前提の参照の書式が不正です: ${raw}`, PREMISE_HINT);
}



/** カンマ区切りの前提の参照。区切りにカンマを使うので、assumption の文中にカンマは書けない */
export function parsePremises(raw: string): string[] {
  const parts = raw.split(",").map((part) => part.trim());
  for (const part of parts) parsePremise(part);
  return parts;
}

// ---------------------------------------------------------------------------
// いつ

type When = { kind: "now" } | { kind: "gate"; gate: string; unit: string } | { kind: "merge"; unit: string } | { kind: "close" };

const WHEN_HINT = "使用できる値: now | gate:<ゲート> | merge | close";

/** 「いつ」に書けるゲート: サイクルの手順のゲート（patch のゲートは、patch がサイクルに属さないので書けない） */
export function gateIds(): string[] {
  return (stepsOf(UNIT)?.steps ?? []).filter((step) => step.kind === "gate").map((step) => step.id);
}

/** ledger open の --when。サイクルの中の出来事だけ。ほかの作業単位（@…）とフェーズ（phase:…）は書けない */
export function parseWhen(raw: string): When {
  const value = raw.trim();
  if (value === "now") return { kind: "now" };
  if (value === "close") return { kind: "close" };
  if (value === "merge") return { kind: "merge", unit: UNIT };
  if (value.startsWith("gate:")) {
    const gate = value.slice("gate:".length);
    if (!gateIds().includes(gate)) {
      throw new HikyakuError(`「いつ」のゲートがありません: ${gate}`, `使用できるゲート: ${gateIds().join(" / ")}（@<作業単位> は付けません）`);
    }
    return { kind: "gate", gate, unit: UNIT };
  }
  throw new HikyakuError(`「いつ」の値が不正です: ${raw}`, WHEN_HINT);
}

export function formatWhen(when: When): string {
  if (when.kind === "gate") return `gate:${when.gate}@${when.unit}`;
  if (when.kind === "merge") return `merge@${when.unit}`;
  return when.kind;
}

/** 保存済みの「いつ」を読む（参照先は検査しない。記録した時点で検査済み） */
function readWhen(stored: string): When | LegacyWhen | undefined {
  if (stored === "now") return { kind: "now" };
  if (stored === "close") return { kind: "close" };
  if (stored.startsWith("merge@")) return { kind: "merge", unit: stored.slice(6) };
  if (stored.startsWith("gate:")) {
    const [gate = "", unit = ""] = stored.slice(5).split("@");
    return { kind: "gate", gate, unit };
  }
  return readLegacyWhen(stored);
}

// ---------------------------------------------------------------------------
// 読み書き

export interface LedgerItem {
  open: OpenRecord;
  /** 読み順（at の後の並び） */
  decisions: DecideRecord[];
  latest: DecideRecord | undefined;
}

export interface Ledger {
  items: LedgerItem[];
  /** 事項がこのツリーに無い決定（事項が別のブランチにあるなど） */
  orphans: DecideRecord[];
}

/** 記録を書くファイル（サイクルの直下） */
export function ledgerPath(cycleDirectory: string): string {
  return join(cycleDirectory, LEDGER_FILE);
}

/** 記録のあるディレクトリ（サイクルのディレクトリからの相対パス）。読み順。いまの記録はサイクルの直下だけ */
function ledgerDirectories(cycleDirectory: string): string[] {
  return ["", ...legacyDirectories(cycleDirectory)];
}

export function readLedger(cycleDirectory: string): Ledger {
  const opens: OpenRecord[] = [];
  const decides: DecideRecord[] = [];
  for (const relative of ledgerDirectories(cycleDirectory)) {
    for (const record of readJsonl(join(cycleDirectory, relative, LEDGER_FILE), isRecord, LABELS)) {
      if (record.record === "open") opens.push(record);
      else decides.push(record);
    }
  }
  const items = new Map<string, LedgerItem>();
  for (const open of opens) {
    if (items.has(open.id)) {
      throw new HikyakuError(`未決事項 ${open.id} の記録（open）が2つあります`, LABELS.writer);
    }
    items.set(open.id, { open, decisions: [], latest: undefined });
  }
  const orphans: DecideRecord[] = [];
  // at の順。同時刻は読み順（Array.prototype.sort は安定）
  const ordered = [...decides].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const decide of ordered) {
    const item = items.get(decide.id);
    if (item === undefined) {
      orphans.push(decide);
      continue;
    }
    item.decisions.push(decide);
    item.latest = decide;
  }
  return { items: [...items.values()], orphans };
}

function findItem(ledger: Ledger, id: string): LedgerItem {
  const item = ledger.items.find((entry) => entry.open.id === id);
  if (item === undefined) {
    throw new HikyakuError(`未決事項 ${id} がありません`, "hikyaku ledger list で ID を確かめてください（別のブランチの事項は、マージまで見えません）。");
  }
  return item;
}

/**
 * 次の ID（through.{n}-{4桁の16進}）。連番はこのツリーに見える事項から数えるので、
 * 2つのブランチが同じサイクルに事項を足すと連番が重なる。末尾の乱数で、マージしても同じ ID にならない
 */
export function nextItemId(ledger: Ledger): string {
  const prefix = `${UNIT}.`;
  const used = ledger.items
    .map((item) => item.open.id)
    .filter((id) => id.startsWith(prefix))
    .map((id) => Number.parseInt(id.slice(prefix.length), 10))
    .filter((n) => Number.isInteger(n));
  return `${prefix}${Math.max(0, ...used) + 1}-${randomBytes(2).toString("hex")}`;
}

export function openItem(cycleDirectory: string, record: OpenRecord, ledger: Ledger): void {
  if (ledger.items.some((item) => item.open.id === record.id)) {
    throw new HikyakuError(`未決事項 ${record.id} はすでに記録されています`, "同じ ID の事項は記録し直せません（決める人を変える手順はありません）。");
  }
  appendJsonl(ledgerPath(cycleDirectory), record);
}

/** 決定を書けるか（事項があり、ユーザーの答えがある）。--dry-run でも同じ検査をするために分けている */
export function assertDecidable(ledger: Ledger, record: Pick<DecideRecord, "id" | "input">): void {
  findItem(ledger, record.id);
  assertUserInput(record.input);
}

export function decideItem(cycleDirectory: string, record: DecideRecord, ledger: Ledger): void {
  assertDecidable(ledger, record);
  appendJsonl(ledgerPath(cycleDirectory), record);
}

// ---------------------------------------------------------------------------
// 異議

/** 高として扱う異議か: 害が高か、上限を超える（exceedsCeiling）。受け入れには言葉と前提が要る */
function isHighObjection(item: Pick<LedgerItem, "open">): boolean {
  return item.open.type === "objection" && (item.open.harm === "高" || item.open.exceedsCeiling === true);
}

/**
 * 高の異議が片づいたか: ユーザーが選択を改めた（decided）か、受け入れると書いて進めた（accepts 付きの
 * consented）。拠り所の前提は、記録するとき（ledger object）に求める。決定では前提を足せないので、
 * ここで求めると前提の無い事項を受け入れで片づける手段が無くなる
 */
function objectionSettled(item: LedgerItem): boolean {
  const latest = item.latest;
  if (latest === undefined || latest.by !== "user") return false;
  if (latest.decision === "decided") return true;
  return latest.decision === "consented" && latest.accepts !== undefined && latest.accepts.trim() !== "";
}

/**
 * そのゲートの承認を止める異議。その作業単位・そのステップで記録した高として扱う objection（害が高か、
 * 上限を超える）のうち、片づいていないもの。中の異議は記録だけで進むので数えない（US-1.3・US-1.4）
 */
export function unacceptedObjections(ledger: Ledger, unit: string, step: string): LedgerItem[] {
  return ledger.items.filter(
    (item) => isHighObjection(item) && item.open.unit === unit && item.open.step === step && !objectionSettled(item),
  );
}

// ---------------------------------------------------------------------------
// ユーザーの決定

/**
 * サイクルを閉じる前にユーザーが決める、決定の無い事項（who=user）。記録順。
 * 永続化の段は最後なので、この時点で「いつ」が来ていない事項は無い。
 * サイクルの G10 の when（同意で手順に入れる）と cycle close（安全網）が使う（#162）
 *
 * 以前の記録にある、監督が決めることになっていた事項も含める。決める人がもういないので、ユーザーに上げる
 */
export function closingUserItems(ledger: Ledger): LedgerItem[] {
  return ledger.items.filter((item) => item.latest === undefined && (item.open.who === "user" || item.open.who === SUPERVISOR));
}

/**
 * ユーザーの決定があるか。最新の決定が by=user の consented / decided / resolved なら決定とする。
 * rejected は数えない（作り直しのあとユーザーが resolved を記録するまで止める）。高として扱う異議（害が高か、
 * 上限を超える）は受け入れの言葉の無い consented を数えない（objectionSettled と同じ基準。resolved は片づきとして数える）。
 * 未達の受け入れ基準を受け入れた決定の検査（through.mts の acceptanceProblem）が使う
 */
export function consentDecided(item: LedgerItem): boolean {
  const latest = item.latest;
  if (latest === undefined || latest.by !== "user") return false;
  if (latest.decision === "rejected") return false;
  if (latest.decision === "resolved") return true;
  if (isHighObjection(item)) return objectionSettled(item);
  return true;
}

// ---------------------------------------------------------------------------
// 期限

type Timing = "pending" | "due" | "overdue";

export interface CycleTimeline {
  /** cycles.md の status が active か */
  active: boolean;
  /** 作業単位ごとの progress.jsonl の記録 */
  events: Map<string, ProgressEvent[]>;
  /** engine で評価した現在のステップ（null は完了）。無い単位は記録から近似する */
  current: Map<string, string | null>;
}

/**
 * サイクルの作業単位の記録を集め、記録のある単位を engine で評価して現在のステップを入れる。
 * 記録から近似すると、when で外れたステップに現在地が落ちて期限を誤るため。
 * 評価に失敗した単位は近似に戻す（status や notices を止めない）
 */
export function cycleTimeline(config: ResolvedConfig, cycle: CycleContext): CycleTimeline {
  const events = new Map<string, ProgressEvent[]>();
  const current = new Map<string, string | null>();
  for (const { unit, relative } of [{ unit: UNIT, relative: "" }, ...LEGACY_PROGRESS]) {
    const unitDirectory = join(cycle.directory, relative);
    const read = readProgress(unitDirectory);
    events.set(unit, read);
    const skill = ownerOf(unit as Phase)?.skill;
    if (skill === undefined || !read.some((event) => event.skill === skill.skill)) continue;
    try {
      current.set(unit, evaluate(skill, { config, cycle, unit, unitDirectory, events: read }).current?.definition.id ?? null);
    } catch {
      // 近似に戻す
    }
  }
  return { active: cycle.record.status === "active", events, current };
}

const COMPLETED = new Set(["done", "skipped", "approved"]);

function stepIndex(skill: SkillSteps, step: string): number {
  return skill.steps.findIndex((definition) => definition.id === step);
}

/**
 * その単位の現在のステップの位置（定義の並びの添字。完了なら steps.length）。
 * engine の評価があればそれを使い、無ければ今回の回で完了したステップのうち最も後ろのものの次とする
 */
function currentIndex(unit: string, skill: SkillSteps, timeline: CycleTimeline): number {
  const evaluated = timeline.current.get(unit);
  if (evaluated === null) return skill.steps.length;
  if (evaluated !== undefined) {
    const index = stepIndex(skill, evaluated);
    if (index !== -1) return index;
  }
  const events = currentEvents(skill, timeline.events.get(unit) ?? []);
  let last = -1;
  for (const event of events) {
    if (event.skill !== skill.skill || !COMPLETED.has(event.result)) continue;
    last = Math.max(last, stepIndex(skill, event.step));
  }
  return last + 1;
}

function eventsAfter(unit: string, at: string, timeline: CycleTimeline): ProgressEvent[] {
  return (timeline.events.get(unit) ?? []).filter((event) => event.at > at && event.result !== RESTART);
}

/** マージの前の区切り: patch は publish（Draft PR を実装より前に作るため）、ほかは pr */
function mergeAnchor(skill: SkillSteps): string {
  return skill.skill === "patch" ? "publish" : "pr";
}

function closeTiming(at: string, timeline: CycleTimeline): Timing {
  if (!timeline.active) return "overdue";
  // サイクルの永続化の段（candidates から後ろ）に入ったら来たとする。閉じる前に示せるのはここが最後
  const closing = ["candidates", "G10", "pr", "publish"];
  if (eventsAfter(UNIT, at, timeline).some((event) => closing.includes(event.step))) return "due";
  const current = timeline.current.get(UNIT);
  return typeof current === "string" && closing.includes(current) ? "due" : "pending";
}

function gateTiming(gate: string, unit: string, at: string, timeline: CycleTimeline): Timing {
  const after = eventsAfter(unit, at, timeline);
  const recorded = after.filter((event) => event.step === gate);
  if (recorded.some((event) => event.result === "approved")) return "overdue";
  if (recorded.length > 0 || timeline.current.get(unit) === gate) return "due";
  const skill = ownerOf(unit as Phase)?.skill;
  if (skill === undefined) return "pending";
  const index = stepIndex(skill, gate);
  if (index === -1) return "pending";
  // 外れたゲート: 記録が無いまま、事項より後に G より後ろのステップが完了した
  const passed = after.some((event) => event.skill === skill.skill && COMPLETED.has(event.result) && stepIndex(skill, event.step) > index);
  if (passed) return "overdue";
  // 今回の回の現在地が G より後ろ（記録した時点でもう過ぎていた・外れていた）なら過ぎた
  const position = currentIndex(unit, skill, timeline);
  return position > index ? "overdue" : position === index ? "due" : "pending";
}

function mergeTiming(unit: string, timeline: CycleTimeline): Timing {
  const skill = ownerOf(unit as Phase)?.skill;
  if (skill === undefined) return "pending";
  const anchor = stepIndex(skill, mergeAnchor(skill));
  if (anchor === -1) return "pending";
  return currentIndex(unit, skill, timeline) >= anchor ? "due" : "pending";
}

/** 未決の事項の期限。期限の判定の唯一の正 */
export function timingOf(item: LedgerItem, timeline: CycleTimeline): Timing {
  const when = readWhen(item.open.when);
  if (when === undefined) return "pending";
  if (when.kind === "now") return "due";
  if (when.kind === "close") return closeTiming(item.open.at, timeline);
  if (when.kind === "phase") return legacyPhaseTiming(when.phase, item.open, timeline);
  if (when.kind === "gate") return gateTiming(when.gate, when.unit, item.open.at, timeline);
  return mergeTiming(when.unit, timeline);
}

interface TimedItem extends LedgerItem {
  timing: Timing;
}

export interface LedgerSummary {
  /** 期限が来た・過ぎた未決の事項 */
  due: TimedItem[];
  /** 未決の事項すべて（due も含む） */
  open: TimedItem[];
  /** 最新の決定が rejected の事項（未解決の退け） */
  rejected: LedgerItem[];
}

export function summarize(ledger: Ledger, timeline: CycleTimeline): LedgerSummary {
  const open = ledger.items
    .filter((item) => item.latest === undefined)
    .map((item) => ({ ...item, timing: timingOf(item, timeline) }));
  return {
    due: open.filter((item) => item.timing !== "pending"),
    open,
    rejected: ledger.items.filter((item) => item.latest?.decision === "rejected"),
  };
}

export function itemLine(item: TimedItem): string {
  const label = item.timing === "overdue" ? "期限を過ぎた未決事項" : item.timing === "due" ? "期限が来た未決事項" : "未決事項";
  return `${label} ${item.open.id}（いつ: ${item.open.when}・決める人: ${whoLabel(item.open.who)}）: ${item.open.summary}`;
}

/**
 * directive の notices に載せる行（1事項1行）。ユーザーが決める事項には、推奨を決まったものとして
 * 成果物に書かせず、すでに出ている決定は記録させるための案内を添える
 */
export function noticeLines(summary: LedgerSummary): string[] {
  return summary.due.map((item) =>
    item.open.who === "user"
      ? `${itemLine(item)} — 推奨を決まったものとして成果物に書かず、ユーザーに尋ねる。答えは（すでに出ていればそれを）ledger decide で記録する`
      : itemLine(item),
  );
}

/** PR 本文に貼る節。中身のある節だけを出し、どれも無ければ空 */
export function prSection(ledger: Ledger, timeline: CycleTimeline, unit: string) {
  const summary = summarize(ledger, timeline);
  const beforeMerge = summary.open.filter((item) => item.open.type === "question" && item.open.when === `merge@${unit}`);
  const overdue = summary.open.filter((item) => item.timing === "overdue");
  const line = (item: LedgerItem): string => `- ${item.open.id}: ${item.open.summary}`;
  const sections: string[] = [];
  if (summary.rejected.length > 0) {
    sections.push(["## 未解決の退け", "", ...summary.rejected.map((item) => `${line(item)}（${item.open.unit}。作り直したらユーザーが resolved を記録します）`)].join("\n"));
  }
  if (beforeMerge.length > 0) {
    sections.push(["## マージの前に決める事項", "", ...beforeMerge.map((item) => `${line(item)}（決める人: ${whoLabel(item.open.who)}）`)].join("\n"));
  }
  if (overdue.length > 0) {
    sections.push(["## 期限を過ぎた事項", "", ...overdue.map((item) => `${line(item)}（いつ: ${item.open.when}・決める人: ${whoLabel(item.open.who)}）`)].join("\n"));
  }
  return {
    markdown: sections.join("\n\n"),
    rejected: summary.rejected.map((item) => item.open.id),
    beforeMerge: beforeMerge.map((item) => item.open.id),
    overdue: overdue.map((item) => item.open.id),
  };
}

/** JSON に出す形 */
export function itemJson(item: LedgerItem & { timing?: Timing }): Record<string, unknown> {
  return {
    id: item.open.id,
    unit: item.open.unit,
    type: item.open.type,
    summary: item.open.summary,
    when: item.open.when,
    who: item.open.who,
    ...(item.timing === undefined ? {} : { timing: item.timing }),
    latest: item.latest ?? null,
  };
}

// ---------------------------------------------------------------------------
// 以前の版の記録を読む
//
// 4.0.0 より前の版は、作業単位ごとのディレクトリに記録を分け、AI や監督（廃止）が決める事項と、フェーズを期限にした
// 事項を書けた。閉じたサイクルと、v3 で企画を終えたサイクルの記録を読めるように、読む処理だけをここに置く。
// どの値も新しくは書けない（ledger open / decide が拒む）。

/** 廃止した監督。以前の記録の who・by に残る */
const SUPERVISOR = "supervisor";

type LegacyWho = typeof SUPERVISOR | `ai:${string}`;

function legacyWhoLabel(who: string): string | undefined {
  if (who === SUPERVISOR) return "監督（廃止）";
  return who.startsWith("ai:") ? `AI（${who.slice(3)}）` : undefined;
}

/** 以前の版が記録を置いた、作業単位ごとのディレクトリ（planning/・design/・build-NN/・patches/{YYYYMM}/{slug}/） */
function legacyDirectories(cycleDirectory: string): string[] {
  const builds = existsSync(cycleDirectory)
    ? readdirSync(cycleDirectory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^build-\d+$/.test(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
    : [];
  return ["planning", "design", ...builds, ...listPatchUnits(cycleDirectory)];
}

/**
 * 期限の判定に progress.jsonl を読む、以前の作業単位。planning/ は、v3 の planner で企画を終えたサイクルの plan
 * （そのとき記録した phase:plan の事項の期限に使う）。ほかの以前の単位の手順は読まない
 */
const LEGACY_PROGRESS = [{ unit: "plan", relative: "planning" }];

/** フェーズを期限にした事項（phase:<フェーズ>） */
type LegacyWhen = { kind: "phase"; phase: string };

function readLegacyWhen(stored: string): LegacyWhen | undefined {
  return stored.startsWith("phase:") ? { kind: "phase", phase: stored.slice(6) } : undefined;
}

/**
 * phase の期限。記録した時点でそのフェーズがもう終わっていたら（engine の評価で完了、その後の記録なし）、過ぎたとする。
 * phase:close と phase:architect（v3 の planner で企画を終えたサイクルの事項）は、サイクルの段階に読み替える
 */
function legacyPhaseTiming(phase: string, item: OpenRecord, timeline: CycleTimeline): Timing {
  if (phase === "close") return closeTiming(item.at, timeline);
  // 設計は through の作業単位で行う
  if (phase === "architect" && typeof timeline.current.get(UNIT) === "string") return "due";
  if (eventsAfter(phase, item.at, timeline).length > 0) return "due";
  // 進行中のフェーズ（step next の評価で現在地がある）は、そのフェーズの最初の手から来たとする。
  // 記録の後の報告を待つと、前のフェーズが記録した事項が回の始めに示されない
  const current = timeline.current.get(phase);
  if (current === null) return "overdue";
  return current === undefined ? "pending" : "due";
}
