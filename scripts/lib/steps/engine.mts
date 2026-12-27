/**
 * ステップエンジン — フェーズの中の手順を、設定と状態から決める（#50）。
 *
 * 手順の並び・実行条件・完了を確かめる成果物は、スキルごとの定義（steps/<skill>.mts）が
 * 唯一の正。SKILL.md は「step next を呼び、返った1手を行い、step report で返す」転送ループと、
 * 全体に関わる原則だけを持つ。各ステップで何をするかは skills/<skill>/steps/<id>.md にあり、
 * モデルは実行するステップの指示だけを読む。
 *
 * 現在地は保存しない。progress.jsonl のイベントと成果物から、毎回頭から導出する。
 *
 *   - ステップを順に見て、最初に完了していないものが現在地
 *   - 完了の印は、そのステップの完了イベントが「前のステップの完了より後」にあること。
 *     前のステップをやり直したら、後ろのステップもやり直しになる（設計を作り直したあと、
 *     古い設計への承認を完了と読まないため）
 *   - 成果物が要るステップは、成果物が無ければ完了イベントがあっても未完了
 *   - 完了したステップを報告し直すと（成果物を作り直したとき）、そこから後ろはやり直しになる
 *   - step restart の区切りより前の記録は使わない（同じ作業単位で手順を回し直すとき）
 *   - ゲートの承認は、差し戻すか前のステップを報告し直すまで有効。承認したあとの成果物の
 *     変更は Git の履歴で追い、取り直すかは変更のレビューで決める（成果物のハッシュで自動的に
 *     無効にすると、通常の作業での書き足しでも巻き戻るため）
 *
 * 判定はすべてここで行い、LLM には結果（directive）だけを渡す。条件の分岐を SKILL.md の
 * 文章で書くと、省略や取り違えが起きるため。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Phase } from "../branch.mts";
import type { ResolvedConfig } from "../config.mts";
import { RESTART, type ProgressEvent, type StepResult } from "../progress.mts";
import type { CycleContext } from "../workspace.mts";

type StepKind = "run" | "gate";

/** その回の同意の判定。同意はその場（now）で取り、手順から外さない。false は確認（enabled が false なら手順に入らない） */
type ConsentJudgement = { timing: "now"; reason: string } | false;

/** 定義の条件・成果物を評価するときに渡すもの */
export interface StepContext {
  config: ResolvedConfig;
  /** 対象サイクル。サイクルの無いフェーズ（init / patch）では undefined */
  cycle: CycleContext | undefined;
  /** 作業単位のフェーズ（through / patch-202607-slug など） */
  unit: string;
  unitDirectory: string;
  events: ProgressEvent[];
  /**
   * 手順の位置だけを読む経路（Stop フック・step where）。重い args（git を読む宣言の変更など）は
   * これを見て組み立てを省く
   */
  positionOnly?: boolean;
}

export interface StepDefinition {
  id: string;
  kind: StepKind;
  /** step status に出す短い説明 */
  title: string;
  /**
   * 構造の条件（移行の回、企画を終えているサイクル、など）。false なら手順に含めない。
   * 確認の回のゲートのオン・オフは enabled に書く（同意の回に外さないため）
   */
  when?: (ctx: StepContext) => boolean;
  /**
   * gate の承認の種類（原則11）。gate は必ず持つ（step lint が検査する）。false は常に確認。
   * 関数なら回ごとに判定する（サイクルの G4 は、同意が要る設計の回だけ同意になる）
   */
  consent?: false | ((ctx: StepContext) => ConsentJudgement);
  /**
   * gate を確認の回にも手順に入れるか。省略は入れる。同意（now）の回には効かない。サイクルの G4 は false を返し、
   * 確認だけの回では止まらない（確認の中身は PR に並べる）
   */
  enabled?: (ctx: StepContext) => boolean;
  /** 完了に要る成果物（作業単位のディレクトリからの相対パス） */
  produces?: string[];
  /**
   * 完了に要る条件のうち、記録の欠けの判定には使わないもの。前から存在しうるファイルの
   * 検査（document-guide.md が検証を通るか、など）に使う。produces は、後ろの
   * ステップにあれば記録の欠けとみなすので、前からあるファイルには使えない。
   * 満たさないなら、何が足りないかを返す
   */
  requires?: (ctx: StepContext) => string | undefined;
  /**
   * done（gate は approved）を報告するときだけ確かめる条件。完了したあとは見直さない（後の作業で崩れてよい
   * 条件に使う）。満たさないなら理由を返す
   */
  accepts?: (ctx: StepContext) => string | undefined;
  /**
   * ゲートで記録した事項を同意ゲートで退けたときの戻り先（そのゲートが承認した成果物を作る run ステップ）。
   * ゲートは done で報告し直せないため。省略したゲートは、それより前で最も近い run へ戻す（steps/consent.mts）。
   * gate だけが持てる
   */
  reworks?: string;
  /**
   * このステップで使うコマンドの形。手順書だけでは値が決まらず、--help や config を引くことになるものに限る
   * （手順書にあるコマンドを写さない）。HK はスキルが決めた CLI の略記
   */
  commands?: (ctx: StepContext) => string[];
  /** ゲートの問いの ID */
  ask?: string;
  /** 理由を添えればスキップできるか。省略を記録に残すため、既定ではできない */
  skippable?: boolean;
  /** 完了したあとでも skipped を報告し直せるか（patch の scope。合意を尋ねた答えで、通常のサイクルへ引き継ぐと決まる） */
  abandons?: boolean;
  /** 承認の記録に、スクリプトが読み取って添える値（gate だけ。LLM の引数では受け取らない） */
  records?: (ctx: StepContext) => Partial<ProgressEvent>;
  /**
   * 行き詰まりでユーザーに上げるステップ（build）。failed の --reason が
   * 行き詰まりの報告の形式（escalation.mts）を満たさなければ受け付けない。gate は持てない
   */
  escalates?: boolean;
  /** 報告で予測ピークを添えるか。required なら done に --peak が必須 */
  peak?: "required";
  /**
   * done に --pr（作った PR の URL か番号）が必須か。記録に PR が無い done は完了とみなさない。
   * optional は --pr を受け付けるが必須にしない（作ったときだけ記録する PR）
   */
  recordsPr?: boolean | "optional";
  /**
   * 報告をコミットしないローカルの記録（progress.local.jsonl）に書く。PR を作ったあとの公開（publish）のように、
   * 記録だけのコミットと push を足したくないステップに使う。別のマシンでは記録が無いので、何度実行しても
   * 同じ結果になる操作だけにする
   */
  localRecord?: boolean;
  /** recordsPr が optional のとき、報告の案内に出す --pr の説明（どの PR を添えるか） */
  prHint?: string;
  /**
   * done の報告で害の重さとパスの申告（--harm / --paths）を受け付けるか（サイクルの design）。
   * 欠けていても報告は受け付け、判定する側（G4 の consent）が同意に倒す。gate は持てない
   */
  declaresRisk?: boolean;
  /** 設定から解決して指示に添える値 */
  args?: (ctx: StepContext) => Record<string, unknown>;
}

export interface SkillSteps {
  skill: string;
  /**
   * そのフェーズを担うときの、作業単位のディレクトリ（progress.jsonl を置く場所）。
   * サイクルのあるフェーズはサイクルのディレクトリから、サイクルの無いフェーズ（init / patch）は
   * HIKYAKU_ROOT からの相対パス。担わないフェーズなら undefined
   */
  unit?: (phase: Phase) => string | undefined;
  /**
   * 手順に入る前に止まる理由（初期化済みの init など）。止まらないなら undefined。
   * スキルごとに意味が違うので、エンジンでは一律に判定しない
   */
  stop?: (ctx: StepContext) => string | undefined;
  /**
   * 段階ごとにまとめた手順書（ステップの id → skills/ からのパス）。1つのファイルに、ステップごとの節（`## <id>`）を持つ。
   * 省略したスキルは skills/<skill>/steps/<id>.md を読む
   */
  manual?: Record<string, string>;

  /** step restart --round で指定できる回の種類。定義は currentRound で読む */
  rounds?: string[];
  steps: StepDefinition[];
}

type StepStatus = "complete" | "skipped" | "pending" | "off";

export interface EvaluatedStep {
  definition: StepDefinition;
  status: StepStatus;
  /** 完了とみなしたイベント */
  event: ProgressEvent | undefined;
  /** 未完了の理由の補足（差し戻し・承認後の変更・失敗など） */
  note: string | undefined;
  /** 差し戻されたゲートの、ユーザーの答え */
  revise: string | undefined;
}

export interface Evaluation {
  steps: EvaluatedStep[];
  current: EvaluatedStep | undefined;
  /**
   * 現在地より後ろなのに成果物があるステップ。ログが欠けている（手で進めた）ので、
   * 推測で補わずに止まる
   */
  orphans: EvaluatedStep[];
}

const COMPLETING: Record<StepKind, ProgressEvent["result"][]> = {
  run: ["done", "skipped"],
  gate: ["approved"],
};

/** ステップに報告できる結果 */
export function allowedResults(definition: StepDefinition): StepResult[] {
  if (definition.kind === "gate") return ["approved", "rejected"];
  return definition.skippable === true ? ["done", "skipped", "failed"] : ["done", "failed"];
}

/** その回の同意の判定。consent が無い・false なら確認（false） */
export function consentOf(definition: StepDefinition, ctx: StepContext): ConsentJudgement {
  return typeof definition.consent === "function" ? definition.consent(ctx) : false;
}

/**
 * 手順に含めるか。when（構造）を満たし、その場の同意の回か、確認として有効なとき。
 * 同意（now）の回は enabled で外さない（原則11）
 */
export function isOn(definition: StepDefinition, ctx: StepContext): boolean {
  if (definition.when !== undefined && !definition.when(ctx)) return false;
  if (consentOf(definition, ctx) !== false) return true;
  return definition.enabled === undefined || definition.enabled(ctx);
}

/**
 * 承認の種類の検査（step lint）。gate は consent を必ず持ち（確認なら false を明示する）、
 * gate でないステップは consent / enabled を持たない。書き忘れた gate が黙って確認になり、
 * 同意の回に enabled で外れるのを防ぐ
 */
export function lintApproval(skill: Pick<SkillSteps, "skill" | "steps">): string[] {
  const problems: string[] = [];
  for (const definition of skill.steps) {
    if (definition.kind === "gate") {
      if (definition.consent === undefined) {
        problems.push(`${skill.skill}: ゲート ${definition.id} が承認の種類（consent）を持っていません。確認なら consent: false を明示してください`);
      }
      // ゲートは failed を報告できないので、行き詰まりの報告の検査が働かない
      if (definition.escalates !== undefined) {
        problems.push(`${skill.skill}: ゲート ${definition.id} は escalates を持てません（failed を報告しないため）`);
      }
      // ゲートは done を報告しないので、申告を受け付けても記録されない
      if (definition.declaresRisk !== undefined) {
        problems.push(`${skill.skill}: ゲート ${definition.id} は declaresRisk を持てません（done を報告しないため）`);
      }
      // 戻り先は、そのゲートより前の run（名前を変えたときに黙って古くならないように）
      if (definition.reworks !== undefined) {
        const index = skill.steps.indexOf(definition);
        const target = skill.steps.findIndex((step) => step.id === definition.reworks);
        if (target === -1 || target >= index || skill.steps[target]?.kind !== "run") {
          problems.push(`${skill.skill}: ゲート ${definition.id} の reworks（${definition.reworks}）が、それより前の run ステップではありません`);
        }
      }
      continue;
    }
    for (const key of ["consent", "enabled", "reworks"] as const) {
      if (definition[key] !== undefined) {
        problems.push(`${skill.skill}: ${definition.id} は gate でないのに ${key} を持っています（条件は when に書きます）`);
      }
    }
  }
  return problems;
}

/** 段階ごとの手順書1ファイルと、スキルの SKILL.md の上限（バイト）。圧縮のあとに付け直されるのは、スキルの先頭の約 5,000 トークンだけ */
export const MANUAL_LIMIT = 8_000;
/** SKILL.md と、段階ごとの手順書を合わせた上限（バイト）。通し実行でメインが読む量 */
export const MANUAL_TOTAL_LIMIT = 32_000;

/**
 * 段階ごとに手順書をまとめたスキルの検査（step lint）。ステップごとの節があるか、1ファイルの大きさ、SKILL.md と合わせた大きさ。
 * 大きさはファイルごとに1回だけ報告する。read は skills/ からのパスを受け、無ければ undefined を返す
 */
export function lintManual(skill: Pick<SkillSteps, "manual" | "steps">, read: (path: string) => string | undefined): string[] {
  const manual = skill.manual;
  if (manual === undefined) return [];
  const problems: string[] = [];
  const texts = new Map<string, string>();
  for (const { id } of skill.steps) {
    const file = manual[id];
    if (file !== undefined && !texts.has(file)) texts.set(file, read(file) ?? "");
    const text = file === undefined ? "" : (texts.get(file) as string);
    if (!text.split("\n").some((line) => line.trim() === `## ${id}`)) problems.push(`skills/${file ?? "?"} に ${id} の節（## ${id}）がありません`);
  }
  // SKILL.md は、最初のステップの手順書と同じスキルのもの（patch はビルドの手順書をサイクルと共用する）
  const first = manual[skill.steps[0]?.id ?? ""];
  const main = first === undefined ? undefined : `${first.split("/")[0]}/SKILL.md`;
  const sizes = new Map([...texts].map(([file, text]) => [file, Buffer.byteLength(text, "utf8")]));
  if (main !== undefined) sizes.set(main, Buffer.byteLength(read(main) ?? "", "utf8"));
  for (const [file, size] of sizes) {
    if (size > MANUAL_LIMIT) problems.push(`skills/${file} が ${size} バイトです（1ファイルの上限は ${MANUAL_LIMIT}）`);
  }
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  if (total > MANUAL_TOTAL_LIMIT) {
    problems.push(`skills/${main ?? "?"} と段階ごとの手順書の合計が ${total} バイトです（上限は ${MANUAL_TOTAL_LIMIT}）`);
  }
  return problems;
}

export function hasEvidence(definition: StepDefinition, ctx: StepContext): boolean {
  if (definition.produces !== undefined) {
    if (!definition.produces.every((path) => existsSync(join(ctx.unitDirectory, path)))) return false;
  }
  return missingRequirement(definition, ctx) === undefined;
}

/** requires を満たさないときの理由 */
export function missingRequirement(definition: StepDefinition, ctx: StepContext): string | undefined {
  return definition.requires?.(ctx);
}

function hasAnyArtifact(definition: StepDefinition, ctx: StepContext): boolean {
  return (definition.produces ?? []).some((path) => existsSync(join(ctx.unitDirectory, path)));
}

export function evaluate(skill: SkillSteps, ctx: StepContext): Evaluation {
  const steps: EvaluatedStep[] = [];
  // 前のステップを完了とみなしたイベントの位置。これより後のイベントだけが有効。
  // step restart より前の記録も使わない
  const start = startOf(skill, ctx.events);
  let floor = start;
  let current: EvaluatedStep | undefined;

  const indexed = ctx.events.map((event, index) => ({ event, index }));

  for (const definition of skill.steps) {
    if (!isOn(definition, ctx)) {
      steps.push({ definition, status: "off", event: undefined, note: undefined, revise: undefined });
      continue;
    }
    if (current !== undefined) {
      steps.push({ definition, status: "pending", event: undefined, note: undefined, revise: undefined });
      continue;
    }

    const own = indexed.filter(
      ({ event, index }) => index > floor && event.skill === skill.skill && event.step === definition.id,
    );
    const latest = own[own.length - 1];
    let evaluated: EvaluatedStep;

    if (latest === undefined) {
      evaluated = { definition, status: "pending", event: undefined, note: undefined, revise: undefined };
    } else if (definition.kind === "gate") {
      if (latest.event.result === "rejected") {
        evaluated = {
          definition, status: "pending", event: latest.event,
          note: "差し戻されています。答えに沿って直してから、提示し直してください", revise: latest.event.input ?? "",
        };
      } else if (latest.event.result === "approved") {
        evaluated = { definition, status: "complete", event: latest.event, note: undefined, revise: undefined };
        floor = latest.index;
      } else {
        evaluated = { definition, status: "pending", event: latest.event, note: undefined, revise: undefined };
      }
    } else if (COMPLETING[definition.kind].includes(latest.event.result)) {
      if (latest.event.result === "skipped") {
        evaluated = { definition, status: "skipped", event: latest.event, note: undefined, revise: undefined };
        floor = latest.index;
      } else if (definition.recordsPr === true && latest.event.pr === undefined) {
        evaluated = {
          definition, status: "pending", event: latest.event,
          note: "完了の記録に PR がありません。--pr に PR の URL を添えて報告し直してください", revise: undefined,
        };
      } else if (!hasEvidence(definition, ctx)) {
        evaluated = {
          definition, status: "pending", event: latest.event,
          note: "完了の記録はありますが、成果物がありません。作り直してください", revise: undefined,
        };
      } else {
        evaluated = { definition, status: "complete", event: latest.event, note: undefined, revise: undefined };
        floor = latest.index;
      }
    } else {
      evaluated = {
        definition, status: "pending", event: latest.event,
        note: latest.event.result === "failed" ? `前回は失敗しました: ${latest.event.reason ?? "理由なし"}` : undefined,
        revise: undefined,
      };
    }

    steps.push(evaluated);
    if (evaluated.status === "pending") current = evaluated;
  }

  const currentIndex = current === undefined ? steps.length : steps.indexOf(current);
  // 後ろのステップに成果物があっても、一度でも記録があれば「やり直しで前に戻った」のであって
  // 記録の欠けではない（G4 の差し戻しで design から報告し直したときなど）
  const recorded = new Set(ctx.events.filter((event) => event.skill === skill.skill).map((event) => event.step));
  const orphans = steps
    .slice(currentIndex + 1)
    .filter((step) => step.status !== "off" && !recorded.has(step.definition.id) && hasAnyArtifact(step.definition, ctx));

  return { steps, current, orphans };
}

/**
 * そのスキルの今回の手順が始まる位置（この位置より後の記録が有効）。
 * step restart の区切りがあればそこから
 */
function startOf(skill: Pick<SkillSteps, "skill">, events: ProgressEvent[]): number {
  return lastIndexOf(events, (event) => event.skill === skill.skill && event.result === RESTART);
}

function lastIndexOf(events: ProgressEvent[], matches: (event: ProgressEvent) => boolean): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (matches(events[i] as ProgressEvent)) return i;
  }
  return -1;
}

/** 今回の回で有効な記録（そのスキルの手順が始まった位置より後） */
export function currentEvents(skill: Pick<SkillSteps, "skill">, events: ProgressEvent[]): ProgressEvent[] {
  return events.slice(startOf(skill, events) + 1);
}

/** 今回の回の種類。step restart --round で始めた回ならその値、それ以外は undefined */
export function currentRound(skill: SkillSteps, events: ProgressEvent[]): string | undefined {
  const index = lastIndexOf(events, (event) => event.skill === skill.skill && event.result === RESTART);
  return index === -1 ? undefined : events[index]?.round;
}

/** 報告で添えた予測ピークのうち、最後のもの */
export function latestPeak(events: ProgressEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.result === RESTART) return undefined;
    const peak = events[i]?.peak;
    if (peak !== undefined) return peak;
  }
  return undefined;
}
