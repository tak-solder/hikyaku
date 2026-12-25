/**
 * 作業単位の探索 — progress.jsonl のある作業単位を見つけ、そのフェーズとスキルを逆に引く（#50）。
 *
 * step の各コマンドはフェーズとサイクルを引数で受け取るが、Stop フック・step where・
 * conductor parse は「どの作業単位の手順が途中か」「このセッションはどこを進めていたか」を
 * 知りたい側で、フェーズを知らない。記録は作業単位のディレクトリに置かれ、各イベントには
 * 報告したスキルとセッション ID が入っているので、そこから逆に引く。
 *
 * 見る範囲は呼び出し側が決める（Scope）。
 *
 *   explicit  渡したサイクルだけを見る（step where <cycle>・conductor parse）。終えたサイクルも見る。
 *             close-cycle は cycle close で status を closed にしてから pr を行うため。
 *             HIKYAKU_ROOT 直下（init / token-guide）は見ない
 *   all       HIKYAKU_ROOT 直下と、進行中のサイクルのディレクトリとその直下のディレクトリ
 *             （planning/・design/・build-NN/）を見る（Stop フック）。終えたサイクルは、CLOSE の
 *             手順が残っているときだけサイクルのディレクトリ直下を見る
 *
 * patch の作業単位（patches/{YYYYMM}/{slug}/）は2階層下にある。サイクルに属さない patch は
 * マージ後も記録が残って増え続けるので、all では現在のブランチの patch（Scope.patch）だけを見る。
 * explicit では、渡したサイクルの patch をすべて見る（サイクルの中なので数が限られる）。
 *
 * サイクルのディレクトリ直下に記録するのは create-cycle と close-cycle で、どちらも内部スキルを呼ばない。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../args.mts";
import { FIXED_PHASES, isCyclelessPhase, isPatchPhase, isPhase, type Phase } from "../branch.mts";
import { listPatchUnits, patchPhaseOf } from "../patch.mts";
import { cycleDir, cycleDirName, type CycleRecord } from "../cycles.mts";
import { PROGRESS_FILE, readProgress, RESTART, type ProgressEvent } from "../progress.mts";
import { THROUGH_DIRECTORY } from "../through.mts";
import { buildDirective, open, type Directive, type Opened } from "./directive.mts";
import { evaluate, type SkillSteps } from "./engine.mts";
import { stepsOf } from "./index.mts";

/** 記録のある作業単位と、その手順を担うスキル */
export interface FoundUnit {
  phase: Phase;
  /** サイクルのディレクトリ名。サイクルの無いフェーズでは undefined */
  cycle: string | undefined;
  skill: SkillSteps;
  directory: string;
  /** サイクルのディレクトリ直下の作業単位か（create-cycle / close-cycle） */
  cycleRoot: boolean;
  events: ProgressEvent[];
}

interface ProgressFile {
  cycle: CycleRecord | undefined;
  /** サイクルのディレクトリ（サイクルの無いフェーズでは HIKYAKU_ROOT）からの相対パス */
  relative: string;
  directory: string;
  events: ProgressEvent[];
}

/** 探す範囲。explicit なら渡したサイクルだけ（終えたものも）、all なら Stop フックの範囲 */
export interface Scope {
  records: CycleRecord[];
  explicit: boolean;
  /** all のとき、現在のブランチが指す patch の作業単位（patches/{YYYYMM}/{slug}）。無ければ見ない */
  patch?: string | undefined;
}

/** サイクルのディレクトリ直下の記録で、CLOSE の手順が最後（PR のあとの followups）まで終わっていないか */
function closeUnfinished(events: ProgressEvent[]): boolean {
  const started = events.some((event) => event.skill === "close-cycle");
  if (!started) return false;
  const last = [...events].reverse().find((event) => event.skill === "close-cycle" && event.result !== RESTART);
  return !(last?.step === "followups" && (last.result === "done" || last.result === "skipped"));
}

function progressFiles(hikyakuRoot: string, scope: Scope): ProgressFile[] {
  const files: ProgressFile[] = [];
  const read = (base: string, relative: string, cycle: CycleRecord | undefined): ProgressFile | undefined => {
    const directory = join(base, relative);
    if (!existsSync(join(directory, PROGRESS_FILE))) return undefined;
    return { cycle, relative, directory, events: readProgress(directory) };
  };
  const visit = (base: string, cycle: CycleRecord | undefined, patches: string[]): void => {
    const relatives = [""];
    if (existsSync(base)) {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory()) relatives.push(entry.name);
      }
    }
    relatives.push(...patches);
    for (const relative of relatives) {
      const file = read(base, relative, cycle);
      if (file !== undefined) files.push(file);
    }
  };
  if (scope.explicit) {
    for (const record of scope.records) {
      const directory = cycleDir(hikyakuRoot, record);
      visit(directory, record, listPatchUnits(directory));
    }
    return files;
  }
  const patches = scope.patch === undefined ? [] : [scope.patch];
  visit(hikyakuRoot, undefined, patches);
  for (const record of scope.records) {
    if (record.status === "active") {
      visit(cycleDir(hikyakuRoot, record), record, patches);
      continue;
    }
    // 終えたサイクルは、CLOSE の手順（cycle close のあとの pr・followups）が残っているときだけ見る
    const root = read(cycleDir(hikyakuRoot, record), "", record);
    if (root !== undefined && closeUnfinished(root.events)) files.push(root);
    // 通し実行は、手順の途中（PR の本文を書く前）でサイクルを閉じる
    const through = read(cycleDir(hikyakuRoot, record), THROUGH_DIRECTORY, record);
    if (through !== undefined && !through.events.some((event) => event.step === "publish" && event.result === "done")) files.push(through);
  }
  return files;
}

/** index の記録を書いた内部スキルを呼んだスキル。サイクルのディレクトリ直下なら close-cycle */
function callerOf(events: ProgressEvent[], index: number, cycleRoot: boolean): string | undefined {
  if (cycleRoot) return "close-cycle";
  return events
    .slice(0, index)
    .reverse()
    .find((entry) => entry.result !== RESTART && stepsOf(entry.skill)?.internal !== true)?.skill;
}

function isCycleRoot(file: ProgressFile): boolean {
  return file.cycle !== undefined && file.relative === "";
}

/** そのスキルが、そのディレクトリを作業単位にするフェーズ。サイクルの有無も合わせる */
function phaseOf(skill: SkillSteps, file: ProgressFile): Phase | undefined {
  const patch = patchPhaseOf(file.relative);
  const candidates = [...FIXED_PHASES, file.relative, ...(patch === undefined ? [] : [patch])].filter(
    (value): value is Phase => isPhase(value),
  );
  // patch はサイクルに属すことも属さないこともある
  return candidates.find(
    (phase) =>
      (isPatchPhase(phase) || isCyclelessPhase(phase) === (file.cycle === undefined)) && skill.unit?.(phase) === file.relative,
  );
}

function unitOf(file: ProgressFile, skillName: string): FoundUnit | undefined {
  const skill = stepsOf(skillName);
  if (skill === undefined || skill.internal === true) return undefined;
  const phase = phaseOf(skill, file);
  if (phase === undefined) return undefined;
  return {
    phase,
    cycle: file.cycle === undefined ? undefined : cycleDirName(file.cycle),
    skill,
    directory: file.directory,
    cycleRoot: isCycleRoot(file),
    events: file.events,
  };
}

/**
 * 記録のある作業単位を一覧する。1つのファイルに複数のスキルの記録があれば
 * （サイクルのディレクトリ直下の create-cycle と close-cycle）、スキルごとに分ける。
 * 内部スキルの記録は、呼び出し元の作業単位に含まれる
 */
export function findUnits(hikyakuRoot: string, scope: Scope): FoundUnit[] {
  const units: FoundUnit[] = [];
  for (const file of progressFiles(hikyakuRoot, scope)) {
    const skills = [
      ...new Set(
        file.events.flatMap((event, index) =>
          stepsOf(event.skill)?.internal === true ? (callerOf(file.events, index, isCycleRoot(file)) ?? []) : event.skill,
        ),
      ),
    ];
    for (const skill of skills) {
      const unit = unitOf(file, skill);
      if (unit !== undefined) units.push(unit);
    }
  }
  return units;
}

export interface SessionPosition {
  unit: FoundUnit;
  /** セッションが最後に報告したのが内部スキルなら、そのスキル */
  internal: SkillSteps | undefined;
  /** セッションの最後の記録 */
  event: ProgressEvent;
}

/**
 * セッションが最後に記録した作業単位。内部スキルの記録なら、その前にある呼び出し元の
 * 記録から作業単位を決める。記録が無ければ undefined（そのセッションは手順を進めていない）
 */
export function locateSession(
  hikyakuRoot: string,
  scope: Scope,
  sessionId: string,
): SessionPosition | undefined {
  let found: { file: ProgressFile; index: number; event: ProgressEvent } | undefined;
  for (const file of progressFiles(hikyakuRoot, scope)) {
    file.events.forEach((event, index) => {
      if (event.session !== sessionId) return;
      if (found === undefined || event.at >= found.event.at) found = { file, index, event };
    });
  }
  if (found === undefined) return undefined;

  const { file, index, event } = found;
  const skill = stepsOf(event.skill);
  if (skill === undefined) return undefined;
  if (skill.internal !== true) {
    const unit = unitOf(file, event.skill);
    return unit === undefined ? undefined : { unit, internal: undefined, event };
  }
  const caller = callerOf(file.events, index, isCycleRoot(file));
  const unit = caller === undefined ? undefined : unitOf(file, caller);
  return unit === undefined ? undefined : { unit, internal: skill, event };
}

/** 見つけた作業単位を、step の各コマンドと同じ形で開く */
export function openUnit(unit: FoundUnit, options: { root?: string; skill?: SkillSteps } = {}): Opened {
  const argv: string[] = [];
  if (options.skill !== undefined) argv.push("--skill", options.skill.skill);
  if (options.root !== undefined) argv.push("--root", options.root);
  return open(parseArgs(argv), unit.phase, unit.cycle);
}

/**
 * 呼び出し元が最後に報告したあとに記録のある内部スキル（呼び直しの区切りを含む）。複数あれば最後のもの。
 * call ではなく run のステップの中から呼んだ内部スキル（implement からの build-manager、
 * validate での呼び直し、PR レビュー対応の振り返りなど）を見つけるため
 */
function runningInternal(unit: FoundUnit, events: ProgressEvent[]): SkillSteps | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const skill = stepsOf((events[i] as ProgressEvent).skill);
    if (skill === undefined) continue;
    if (skill.internal !== true) return undefined;
    // 同じファイルに別のスキルの作業単位がある（サイクルのディレクトリ直下の create-cycle）なら、その呼び出しではない
    return callerOf(events, i, unit.cycleRoot) === unit.skill.skill ? skill : undefined;
  }
  return undefined;
}

/**
 * 作業単位の次の1手（区切りでのコンテキストは測らない）。内部スキルを呼んでいる最中なら、
 * 呼ばれたスキルの1手を返す。build-manager の G6 のように、手順は呼ばれた側のゲートで止まっているため。
 * 呼んでいる最中とは、呼び出し元の1手が call のとき、または呼び出し元が最後に報告したあとに
 * 内部スキルの記録があるとき（run のステップの中から呼んだとき）。
 * 呼ばれた側が終わっていれば、呼び出し元が報告する番なので、呼び出し元の1手のまま
 */
export function directiveOf(
  unit: FoundUnit,
  options: { root?: string; positionOnly?: boolean } = {},
): { opened: Opened; directive: Directive } {
  const view = options.positionOnly !== false;
  const opened = openUnit(unit, options);
  const directive = positioned(opened, view);
  if (directive.kind === "stop") return { opened, directive };
  const called = directive.kind === "call" && directive.call !== undefined ? stepsOf(directive.call) : undefined;
  const callee = called?.internal === true ? called : runningInternal(unit, opened.ctx.events);
  if (callee === undefined) return { opened, directive };

  const inner = openUnit(unit, { ...options, skill: callee });
  const innerDirective = positioned(inner, view);
  return innerDirective.kind === "done" ? { opened, directive } : { opened: inner, directive: innerDirective };
}

/**
 * 既定は手順の位置だけを読む評価（positionOnly）。評価と directive の組み立ての両方に同じ ctx を渡す。
 * positionOnly で変わるのは同意ゲートの when（事後同意を選んだサイクルで記録を読まずに手順に入れる）と重い args だけで、
 * G3・G4 の consent は見ない（位置をずらさない）。返す opened の ctx には付けない（呼び手は nextCommand に使う）。
 * 記録を書くコマンド（ledger open / object の currentStep）は positionOnly を外し、step next と同じ現在地を記録する
 * （位置だけの評価が安全側に入れた同意ゲートを、事項を記録したステップとして残さないため）
 */
function positioned(opened: Opened, positionOnly: boolean): Directive {
  const view: Opened = positionOnly ? { ...opened, ctx: { ...opened.ctx, positionOnly: true } } : opened;
  return buildDirective(view, evaluate(view.skill, view.ctx), { measure: false, notices: false });
}
