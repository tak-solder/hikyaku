/**
 * 作業単位の探索 — progress.jsonl のある作業単位を見つけ、そのフェーズとスキルを逆に引く（#50）。
 *
 * step の各コマンドはフェーズとサイクルを引数で受け取るが、Stop フックと step where は「どの作業単位の手順が途中か」「このセッションはどこを進めていたか」を
 * 知りたい側で、フェーズを知らない。記録は作業単位のディレクトリに置かれ、各イベントには
 * 報告したスキルとセッション ID が入っているので、そこから逆に引く。
 *
 * 見る範囲は呼び出し側が決める（Scope）。
 *
 *   explicit  渡したサイクルのディレクトリ直下だけを見る（step where <cycle>）。終えたサイクルも見る。
 *             HIKYAKU_ROOT 直下（init）と patch は見ない
 *   all       HIKYAKU_ROOT 直下（init）、現在のブランチの patch、進行中のサイクルのディレクトリ直下を見る（Stop フック）。
 *             終えたサイクルは、サイクルを閉じたあとの手順（PR の本文・公開）が残っているときだけ見る
 *
 * patch の作業単位（HIKYAKU_ROOT の patches/{YYYYMM}/{slug}/）は、マージ後も記録が残って増え続けるので、
 * 現在のブランチの patch（Scope.patch）だけを見る。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../args.mts";
import { FIXED_PHASES, isCyclelessPhase, isPhase, type Phase } from "../branch.mts";
import { patchPhaseOf } from "../patch.mts";
import { cycleDir, cycleDirName, type CycleRecord } from "../cycles.mts";
import { PROGRESS_FILE, readProgress, type ProgressEvent } from "../progress.mts";
import { throughUnpublished } from "../through.mts";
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

function progressFiles(hikyakuRoot: string, scope: Scope): ProgressFile[] {
  const files: ProgressFile[] = [];
  const read = (base: string, relative: string, cycle: CycleRecord | undefined): ProgressFile | undefined => {
    const directory = join(base, relative);
    if (!existsSync(join(directory, PROGRESS_FILE))) return undefined;
    return { cycle, relative, directory, events: readProgress(directory) };
  };
  const add = (file: ProgressFile | undefined): void => {
    if (file !== undefined) files.push(file);
  };
  if (scope.explicit) {
    for (const record of scope.records) add(read(cycleDir(hikyakuRoot, record), "", record));
    return files;
  }
  add(read(hikyakuRoot, "", undefined));
  if (scope.patch !== undefined) add(read(hikyakuRoot, scope.patch, undefined));
  for (const record of scope.records) {
    const root = read(cycleDir(hikyakuRoot, record), "", record);
    // サイクルは、手順の途中（PR の本文を書く前）で閉じる。終えたサイクルは、閉じたあとの手順が残っているときだけ見る
    if (root !== undefined && (record.status === "active" || throughUnpublished(root.events))) files.push(root);
  }
  return files;
}

/** そのスキルが、そのディレクトリを作業単位にするフェーズ。サイクルの有無も合わせる */
function phaseOf(skill: SkillSteps, file: ProgressFile): Phase | undefined {
  const patch = patchPhaseOf(file.relative);
  const candidates = [...FIXED_PHASES, file.relative, ...(patch === undefined ? [] : [patch])].filter(
    (value): value is Phase => isPhase(value),
  );
  // patch はサイクルに属さない（サイクルのディレクトリの下に残った以前の patch の記録は、手順として読まない）
  return candidates.find(
    (phase) => (phase === patch || isCyclelessPhase(phase)) === (file.cycle === undefined) && skill.unit?.(phase) === file.relative,
  );
}

function unitOf(file: ProgressFile, skillName: string): FoundUnit | undefined {
  const skill = stepsOf(skillName);
  if (skill === undefined) return undefined;
  const phase = phaseOf(skill, file);
  if (phase === undefined) return undefined;
  return {
    phase,
    cycle: file.cycle === undefined ? undefined : cycleDirName(file.cycle),
    skill,
    directory: file.directory,
    events: file.events,
  };
}

/** 記録のある作業単位を一覧する */
export function findUnits(hikyakuRoot: string, scope: Scope): FoundUnit[] {
  const units: FoundUnit[] = [];
  for (const file of progressFiles(hikyakuRoot, scope)) {
    for (const skill of new Set(file.events.map((event) => event.skill))) {
      const unit = unitOf(file, skill);
      if (unit !== undefined) units.push(unit);
    }
  }
  return units;
}

export interface SessionPosition {
  unit: FoundUnit;
  /** セッションの最後の記録 */
  event: ProgressEvent;
}

/** セッションが最後に記録した作業単位。記録が無ければ undefined（そのセッションは手順を進めていない） */
export function locateSession(
  hikyakuRoot: string,
  scope: Scope,
  sessionId: string,
): SessionPosition | undefined {
  let found: { file: ProgressFile; event: ProgressEvent } | undefined;
  for (const file of progressFiles(hikyakuRoot, scope)) {
    for (const event of file.events) {
      if (event.session !== sessionId) continue;
      if (found === undefined || event.at >= found.event.at) found = { file, event };
    }
  }
  if (found === undefined) return undefined;
  const unit = unitOf(found.file, found.event.skill);
  return unit === undefined ? undefined : { unit, event: found.event };
}

/** 見つけた作業単位を、step の各コマンドと同じ形で開く */
export function openUnit(unit: FoundUnit, options: { root?: string } = {}): Opened {
  const argv: string[] = [];
  if (options.root !== undefined) argv.push("--root", options.root);
  return open(parseArgs(argv), unit.phase, unit.cycle);
}

/** 作業単位の次の1手（区切りでのコンテキストは測らない） */
export function directiveOf(
  unit: FoundUnit,
  options: { root?: string; positionOnly?: boolean } = {},
): { opened: Opened; directive: Directive } {
  const opened = openUnit(unit, options);
  return { opened, directive: positioned(opened, options.positionOnly !== false) };
}

/**
 * 既定は手順の位置だけを読む評価（positionOnly）。評価と directive の組み立ての両方に同じ ctx を渡す。
 * positionOnly で変わるのは重い args だけで、位置はずらさない。返す opened の ctx には付けない（呼び手は nextCommand に使う）。
 * 記録を書くコマンド（ledger open / object の currentStep）は positionOnly を外し、step next と同じ現在地を記録する
 */
function positioned(opened: Opened, positionOnly: boolean): Directive {
  const view: Opened = positionOnly ? { ...opened, ctx: { ...opened.ctx, positionOnly: true } } : opened;
  return buildDirective(view, evaluate(view.skill, view.ctx), { measure: false, notices: false });
}
