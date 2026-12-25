/**
 * 設定の解決。
 *
 * 設定を置ける場所は2箇所だけで、キー単位でマージする:
 *   リポジトリルート/.hikyaku.config                    ← 必須。ベース設定
 *   {HIKYAKU_ROOT}/cycles/{NNN}-{slug}/.hikyaku.config  ← 任意。サイクル固有の上書き
 *
 * サイクル側で上書きできないのは hikyaku_root だけ。ワークスペースの所在が
 * サイクルごとに変わると、そのサイクル設定自体をどこから読むかが決まらない。
 *
 * [branch] もサイクル側で上書きできる。ブランチ名は全サイクル横断で解析するが、
 * 「どの規則で解析するか」はサイクルごとに引ける（cycleBranchNaming）。
 * 解析する側はサイクルを1件ずつ、そのサイクル自身の規則で照合する。
 *
 * profile は cycles.md が唯一の正。サイクル設定に書けるようにすると同じ状態が
 * 2箇所に載り、必ず食い違う。
 *
 * profile は承認ゲートとレビューの既定値をまとめて与える。個別キーで上書きできる。
 *
 * ルート設定の ask に並べたキーは、create-cycle がサイクルごとに尋ねる（→ ASK_KEYS）。
 * 値そのものは既定の提示として残るので、profile と同じ「config は推奨、
 * 作成時に明示的に決める」形になる。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type DiffPatterns,
  DEFAULT_ASSERTION_MARKERS,
  DEFAULT_DIFF_EXCLUDE,
  DEFAULT_DIFF_TESTS,
  DEFAULT_SKIP_MARKERS,
  DEFAULT_TEST_DECLARATIONS,
} from "./diff-stats.mts";
import type { PeakBands } from "./tokens.mts";
import type { BranchNaming } from "./branch.mts";
import {
  CACHE_TTLS,
  checkConductorAsks,
  CONDUCTOR_PHASES,
  DEFAULT_CONDUCTOR,
  MAX_PARALLEL_ENV,
  type CacheTtl,
  type ConductorConfig,
  type ConductorPhase,
} from "./conductor.mts";
import { HikyakuError } from "./errors.mts";
import { repoRoot } from "./paths.mts";
import { parseToml, TomlError, type TomlTable, type TomlValue } from "./toml.mts";

export type ProfileName = "express" | "economy" | "standard" | "thorough";
export type SecurityReviewMode = "off" | "recommended" | "on";
export type RetrospectiveMode = "skip" | "prompt" | "auto";
export type ValidateMode = "manual" | "phase" | "step";
export const EXTERNAL_TARGETS = ["none", "github"] as const;
export type ExternalTarget = (typeof EXTERNAL_TARGETS)[number];

/** [external] target・--external に値が渡されたときの検査。Asana は廃止を伝える */
export function checkExternalTarget(value: string, where: string): ExternalTarget {
  const hint = `使用できる値: ${EXTERNAL_TARGETS.join(" | ")}`;
  if (value === "asana") throw new HikyakuError(`${where}: Asana への投影は v3 で廃止しました`, hint);
  if (!(EXTERNAL_TARGETS as readonly string[]).includes(value)) throw new HikyakuError(`${where} の値が不正です: ${value}`, hint);
  return value as ExternalTarget;
}

export const PROFILE_NAMES: ProfileName[] = ["express", "economy", "standard", "thorough"];

/**
 * 確認ゲートのオン・オフ。ここに無いゲートは profile の管轄外で、常に有効:
 *   G1  user-stories 承認（planner。要件の合意なので常に同意で、設定で外せない）
 *   G6  tasklist / issue 変更承認（build-manager）
 *   G8  plan + test-spec 承認（builder）
 *   G10 永続ドキュメント昇格の承認（close-cycle）
 * profile で外せるのは「確認」であって「同意」ではない。同意の回（差し戻しからの再設計の
 * G3・G4 など）は、ここが false でもステップ定義の consent が手順に残す。
 */
export interface Gates {
  /** G2 architect: codebase-survey 確認 */
  codebaseSurvey: boolean;
  /**
   * G3 architect: 設計案の選択。
   * off にすると AI が推奨案をそのまま採用する。express だけが off で、
   * 要件（G1）をユーザーが握っているなら、その先の trade-off は推奨に委ねても
   * 引き返せる、という判断による。採用理由と退けた案は ADR に残る。
   */
  designChoice: boolean;
  /** G4 architect: 設計ドキュメント承認 */
  architecture: boolean;
  /** G7 builder: plan 単独の承認（thorough のみ。他は G8 に統合） */
  plan: boolean;
  /**
   * G10 close-cycle: 永続ドキュメントへの昇格の承認のうち、確認の回（同意が要る変更が無い回）。
   * express だけ off。decisions・constraints の変更か、ユーザーが決める未決の事項がある回は同意で、ここに関わらず手順に残る
   */
  promotion: boolean;
}

export interface Reviews {
  userStories: boolean;
  architecture: boolean;
  tasklist: boolean;
  plan: boolean;
  code: boolean;
  security: SecurityReviewMode;
  retrospective: RetrospectiveMode;
  validate: ValidateMode;
}

/**
 * レビューを実行するプロバイダ。auto はメインのセッションと同じもの（claude）を使う。
 * メインのセッションは常に Claude Code で、Codex はレビューの実行先としてだけ使う
 */
export type ReviewProvider = "claude" | "codex";
export const MAIN_PROVIDER: ReviewProvider = "claude";
export const REVIEW_PROVIDERS: ReviewProvider[] = ["claude", "codex"];
export type ReviewProviderChoice = "auto" | ReviewProvider;

/** プロバイダを選べるレビューの種類。doc は doc-reviewer エージェント */
export type ReviewKind = "code" | "security" | "doc";
export const REVIEW_KINDS: ReviewKind[] = ["code", "security", "doc"];

/** Claude の effort。ultra はクラウドのレビューになるので受け付けない */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** 空なら各プロバイダの既定に任せる */
/** [user] 承認するユーザーについての宣言 */
export interface UserConfig {
  /**
   * コードや技術の選択を判断できるか（既定 true）。false なら、技術だけの確認ゲート（G2・G3・G7 と、確認の回の G10）を
   * 既定で外し、推奨で進めて報告に回す。同意の回は外れない。個別のキーで明示した値が優先する
   */
  engineer: boolean;
}

/** [agents] サブエージェントのモデル。未指定ならエージェントの定義（agents/*.md）に従う */
export interface AgentsConfig {
  cycleScanner: string | undefined;
}

export interface ReviewModelSettings {
  model?: string;
  effort?: string;
}

/** provider の値がどこから来たか。設定ファイルと違う結果になったときに理由を示すため */
export type ReviewProviderSource = "cloud" | "env" | "kind" | "review" | "default";

/**
 * 設定から決まった provider と、その出所。
 * クラウド環境 → 環境変数 → [review.<kind>] → [review] → 既定（auto）の順に、最初に値があったもの
 */
export type ReviewProviderSetting =
  | { source: "cloud"; provider: ReviewProvider }
  | { source: "env" | "kind" | "review" | "default"; provider: ReviewProviderChoice };

export interface ReviewKindSettings {
  provider: ReviewProviderSetting;
  /** 1 = 1回だけ / n = パスするまで最大 n 回 / 0 = 無制限 */
  maxRounds: number;
  /** 無制限の2ラウンド目以降、指摘への対応を確認せずに直すか */
  autoFix: boolean;
  /** [review.<kind>.<provider>] → [review.<provider>] の順に重ねた値 */
  models: Record<ReviewProvider, ReviewModelSettings>;
}

export interface ReviewSettings {
  /** レビューのプロセス1回あたりの上限（分） */
  timeoutMinutes: number;
  code: ReviewKindSettings;
  security: ReviewKindSettings;
  doc: ReviewKindSettings;
}

export const DEFAULT_REVIEW_TIMEOUT_MINUTES = 30;

/**
 * provider を全種類まとめて上書きする環境変数。設定ファイルより優先する。
 * クラウド環境のように、設定したプロバイダの CLI が使えない場所でリポジトリの設定を変えずに済ませるため
 */
export const REVIEW_PROVIDER_ENV = "HIKYAKU_REVIEW_PROVIDER";

/**
 * クラウド環境を示す環境変数。Claude Code のクラウド環境には codex の CLI が無いので、
 * claude に固定する。HIKYAKU_REVIEW_PROVIDER と設定ファイルより優先する
 */
export const REVIEW_CLOUD_ENVS: { provider: ReviewProvider; variable: string; matches: (value: string) => boolean }[] = [
  { provider: "claude", variable: "CLAUDE_CODE_REMOTE", matches: (value) => value === "true" },
];

/** いま動いているクラウド環境。クラウド環境でなければ undefined */
export function detectCloudEnv(env: NodeJS.ProcessEnv): (typeof REVIEW_CLOUD_ENVS)[number] | undefined {
  return REVIEW_CLOUD_ENVS.find(({ variable, matches }) => {
    const value = env[variable]?.trim();
    return value !== undefined && matches(value);
  });
}

/** クラウド環境の出所の表示名（例: 「クラウド環境（CLAUDE_CODE_REMOTE）」） */
export function cloudEnvLabel(provider: ReviewProvider): string {
  const variable = REVIEW_CLOUD_ENVS.find((entry) => entry.provider === provider)?.variable;
  return `クラウド環境（${variable}）`;
}

interface ProfileDefinition {
  gates: Gates;
  reviews: Reviews;
  /** code / security の max_rounds の既定 */
  reviewRounds: number;
}

const PROFILES: Record<ProfileName, ProfileDefinition> = {
  // ユーザーの時間を節約する。承認は減らすが AI には見させる。
  // ユーザーが握るのは要件（G1）だけで、その先の設計判断は AI の推奨に委ねる。
  // 委ねるぶん、security と retrospective は AI 側で回して担保を戻す
  express: {
    gates: {
      codebaseSurvey: false,
      designChoice: false,
      architecture: false,
      plan: false,
      promotion: false,
    },
    reviews: {
      userStories: true,
      architecture: true,
      tasklist: true,
      plan: true,
      code: true,
      security: "recommended",
      retrospective: "auto",
      validate: "manual",
    },
    reviewRounds: 1,
  },
  // AI 実行コストを節約する。中間成果物のレビューを起動しないがユーザーは見る。
  // code だけは全プロファイルで残す（コードの差分は承認ゲートが拾える粒度を超えるため）。
  // security も落とさない（節約の対象にしてよい観点ではないため、既定は recommended）
  economy: {
    gates: {
      codebaseSurvey: false,
      designChoice: true,
      architecture: true,
      plan: false,
      promotion: true,
    },
    reviews: {
      userStories: false,
      architecture: false,
      tasklist: false,
      plan: false,
      code: true,
      security: "recommended",
      retrospective: "skip",
      validate: "manual",
    },
    reviewRounds: 1,
  },
  // 完成した成果物の単位で、ユーザーも AI も見る
  standard: {
    gates: {
      codebaseSurvey: false,
      designChoice: true,
      architecture: true,
      plan: false,
      promotion: true,
    },
    reviews: {
      userStories: true,
      architecture: true,
      tasklist: true,
      plan: true,
      code: true,
      security: "recommended",
      retrospective: "auto",
      validate: "phase",
    },
    reviewRounds: 2,
  },
  // 判定基準が厳しくなるのではなく、チェックポイントが細かくなる。
  // 完成前の中間状態（codebase-survey だけ / plan だけ / 各ステップ）でも止まり、
  // 条件付きの security も該当判定を挟まず常に実行する
  thorough: {
    gates: {
      codebaseSurvey: true,
      designChoice: true,
      architecture: true,
      plan: true,
      promotion: true,
    },
    reviews: {
      userStories: true,
      architecture: true,
      tasklist: true,
      plan: true,
      code: true,
      security: "on",
      retrospective: "auto",
      validate: "step",
    },
    reviewRounds: 3,
  },
};

/** security_review を推奨する既定の判定基準。config で丸ごと置き換えられる */
export const DEFAULT_SECURITY_TRIGGERS = `- 個人情報・秘密情報を扱う（氏名/住所/連絡先/生年月日、パスワード、トークン、APIキー）
- 認証・認可（ログイン、セッション、権限判定、アクセス制御）
- 決済（支払い、カード情報、請求、返金）`;

export const DEFAULT_PR_TITLE = "[hikyaku] {cycle}: {phase} {title}";

/**
 * レビュアーのアサインをオフにできる単位。PR を作るスキルに対応する。
 * build は build-NN の全て、conductor は監督が作る最後の PR
 */
export const REVIEWER_SKIP_TARGETS = ["init", "token-guide", "create", "plan", "architect", "build", "close", "through", "conductor", "patch"] as const;
export type ReviewerSkipTarget = (typeof REVIEWER_SKIP_TARGETS)[number];
/** セッション名の既定。空文字にするとセッション名を変更しない */
export const DEFAULT_SESSION_TITLE = "{cycle} {phase} {title}";
export const DEFAULT_BRANCH_PREFIX = "hikyaku";
export const DEFAULT_BRANCH_SEPARATOR = "/";

const DEFAULT_NAMING: BranchNaming = {
  prefix: DEFAULT_BRANCH_PREFIX,
  separator: DEFAULT_BRANCH_SEPARATOR,
};

/**
 * create-cycle 時に決められるキー。表示順もこの並び。
 *
 * ルート設定の ask にこの名前を並べると、create-cycle がその値を尋ねる。
 * 値の側を番兵（"ask" など）にしないのは、base_branch = "ask" のように
 * 本物の値と区別できない組み合わせがあるため。宣言を分けたことで、
 * キーの値は「尋ねるときに提示する既定」として使えるようにもなっている。
 */
export type AskKey =
  | "base_branch"
  | "branch.prefix"
  | "branch.separator"
  | "pr.title"
  | "session.title"
  | "external.target";

export const ASK_KEYS: AskKey[] = [
  "base_branch",
  "branch.prefix",
  "branch.separator",
  "pr.title",
  "session.title",
  "external.target",
];

export interface ResolvedConfig {
  repoRoot: string;
  hikyakuRoot: string;
  profile: ProfileName;
  /** 未設定ならリポジトリのデフォルトブランチを自動検出する（スキル側の責務） */
  baseBranch: string | undefined;
  gates: Gates;
  reviews: Reviews;
  branch: BranchNaming;
  pr: { title: string; reviewers: string[]; reviewersSkip: ReviewerSkipTarget[]; autoReady: boolean };
  /** セッション名のテンプレート。空文字なら変更しない */
  session: { title: string };
  security: { triggers: string };
  /** [review] — 各レビューのプロバイダ・モデル・回数 */
  review: ReviewSettings;
  external: { target: ExternalTarget; githubRepo?: string };
  conductor: ConductorConfig;
  /** [data_integrity] — ビルドのマージで本番データを壊さないための宣言 */
  dataIntegrity: DataIntegrityConfig;
  /** [app] と [[app.areas]]（作業ツリーの宣言）。無ければ undefined（上限を設けない）。基準側との比較は risk.mts */
  app: AppDeclaration | undefined;
  /** [boundaries]。照合は gate brief（build-12） */
  boundaries: Boundaries;
  /** [consent]（サイクル設定の素の値）。有効の判定は deferred-consent.mts（git を読むのでここでは計算しない） */
  consent: ConsentConfig;
  /** [diff] — ビルドの差分の集計（tokens history build-NN）が数えない生成物と、テストとして分けるパス */
  diff: DiffPatterns;
  /** [context] — メインセッションのコンテキストの上限と割合 */
  context: ContextLimits;
  /** [context] から求めた予測ピークの判定の帯（見積もりの上限・統合の目安） */
  peakBands: PeakBands;
  /** [rules] — rule を機械の検査やリファクタへ移す候補を出す感度 */
  rules: RulesConfig;
  /** [areas] — 領域が休眠しているとみなす期間 */
  areas: AreasConfig;
  /** [metrics] — 基準を消した PR のマージ前後の指標の比較 */
  metrics: MetricsConfig;
  agents: AgentsConfig;
  user: UserConfig;
  /**
   * ルート設定の ask に並んでいて、まだ答えが記録されていないキー。
   * create-cycle が尋ねる対象。サイクルを重ねた結果ここに残っていれば、
   * そのサイクルは未回答でルート設定の値のまま動いている
   */
  askAtCreate: AskKey[];
  /** 読み込んだ設定ファイルのパス（デバッグ用） */
  sources: string[];
  /**
   * サイクル設定に残っている v3 で廃止したキーと、閉じたサイクルの設定の知らないキー（closedCycle）のエラー。
   * 読むだけの操作では無視し、v3 の作業に使うときに assertCurrentConfig で止める
   */
  retired: HikyakuError[];
}

/**
 * [context] — メインセッションのコンテキストの上限と、そこから求める予測ピークの判定の帯。
 *
 * ユーザーが決めるのは上限（limit）だけで、見積もりの上限（plan と build-manager の予測ピークと比べる）と
 * 統合の目安は上限に対する割合で求める。割合は見積もりの誤差のための余裕なので、ほとんどの人は変えない。
 * ビルドの途中の区切り（G8・実装開始前・レビュー前）は、完了までの見込みを上限と比べる（forecast.mts）。
 * 既定値は 1M のウィンドウを前提にした値
 */
export interface ContextLimits {
  /** 1セッションのピークの上限（トークン） */
  limit: number;
  /** 見積もりの上限 = limit × この割合 */
  estimateRatio: number;
  /** 統合の目安 = limit × この割合 */
  mergeRatio: number;
}

export const DEFAULT_CONTEXT_LIMITS: ContextLimits = { limit: 600_000, estimateRatio: 0.9, mergeRatio: 2 / 3 };

/** 上限と割合から、予測ピークの判定の帯を求める */
export function peakBandsOf(limits: ContextLimits): PeakBands {
  return { mergeHint: Math.round(limits.limit * limits.mergeRatio), estimateLimit: Math.round(limits.limit * limits.estimateRatio) };
}

export interface RulesConfig {
  /** レビューの記録で、同じ rule がこの回数以上引かれたら移す候補にする（サイクルをまたいで数える） */
  hitThreshold: number;
}

export interface AreasConfig {
  /** 最終変更からこの日数を超えた領域を休眠とみなす */
  dormantDays: number;
}

export const DEFAULT_RULES: RulesConfig = { hitThreshold: 3 };
export const DEFAULT_AREAS: AreasConfig = { dormantDays: 180 };

export interface MetricsConfig {
  /** 基準を消した PR のマージ前後で、それぞれ何サイクルを比べるか */
  window: number;
}

export const DEFAULT_METRICS: MetricsConfig = { window: 2 };

export interface DataIntegrityConfig {
  /**
   * リリースされるブランチのパターン（glob）。ルート設定でのみ宣言できる。
   * デフォルトブランチは書かなくても暗黙に含まれる（判定は integrity.mts）
   */
  releaseBranches: string[];
  /** マージ時点で本番データの安全を保てないビルド分割を許すか。既定は false */
  allowUnsafeSplit: boolean;
}

/** アプリケーションの状況の3軸（ADR risk-ceiling-table）。並びは軽い段から重い段 */
export const EXPOSURES = ["personal", "internal", "public"] as const;
export const DATA_WEIGHTS = ["none", "internal", "personal-or-secret"] as const;
export const IMPACTS = ["low", "medium", "high"] as const;
export type Exposure = (typeof EXPOSURES)[number];
export type DataWeight = (typeof DATA_WEIGHTS)[number];
export type Impact = (typeof IMPACTS)[number];

export interface AppAxes {
  exposure: Exposure;
  data: DataWeight;
  impact: Impact;
}

/**
 * 重い領域（[[app.areas]]）。name は前提の参照 `area:<name>` に使う。軸は省略でき、
 * 省略した軸はアプリケーションの値になる（重い領域に触れる受け入れは害の重さに関わらず
 * 上限を超えるので、軸はゲートの判定には効かない）
 */
export interface AppArea {
  name: string;
  paths: string[];
  exposure?: Exposure;
  data?: DataWeight;
  impact?: Impact;
}

/** [app] — AI に任せてよい害の上限を決める宣言。ルート設定でのみ書ける */
export interface AppDeclaration {
  axes: AppAxes;
  /** マージがユーザーの関門である前提（事後同意の前提。"user" だけを受け付ける） */
  mergeGate: "user" | undefined;
  areas: AppArea[];
}

/** [boundaries] — 外との境界・内部の境界のパス（glob）。ルート設定でのみ書ける */
export interface Boundaries {
  external: string[];
  internal: string[];
}

export interface LoadOptions {
  /** --root で明示指定された HIKYAKU_ROOT */
  root?: string | undefined;
  /** cycles.md のサイクル属性など、config より優先する profile */
  profileOverride?: string | undefined;
  /** サイクル固有設定を重ねる場合、そのサイクルのディレクトリ */
  cycleDir?: string | undefined;
  /** 設定ファイルや HIKYAKU_ROOT が無くてもエラーにしない（init / doctor 用） */
  allowMissingRoot?: boolean;
  /**
   * cycleDir が閉じたサイクル（closed / abandoned）のもの。前後の版の互換を壊さないよう、
   * サイクル設定の知らないキーで止めずに取り除き、retired に記録する（読むだけの一覧で使う）
   */
  closedCycle?: boolean;
}

/**
 * サイクル設定で上書きできないキー。
 *
 * hikyaku_root はワークスペースそのものの所在で、サイクル設定を読む前に確定して
 * いなければならない。サイクルごとに動かせるようにすると、そのサイクル設定を
 * どこから読むかが決まらない（自己参照になる）。
 *
 * profile は別メッセージで案内するため含めない。
 */
const CYCLE_LOCKED_KEYS = ["hikyaku_root"];

function readTable(table: TomlTable, key: string): TomlTable | undefined {
  const value = table[key];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value;
}

/**
 * 宣言に照らして検査済みのテーブルから値を引く。型は設定キーの宣言（configSchema）の検査が保証するので、
 * 読み込み関数は型や範囲を確かめ直さない（確かめ直すと、許す値の正が2箇所になる）
 */
function get<T extends TomlValue>(table: TomlTable | undefined, key: string): T | undefined {
  return table?.[key] as T | undefined;
}

// ---------------------------------------------------------------------------
// 設定キーの宣言
//
// 書けるキー・型・値の範囲の唯一の正。loadConfig は読む前にルートとサイクルの設定をそれぞれ
// これに照らして検査し（知らないキー・型の誤り・範囲外で止める）、読み込み関数は検査済みの値を
// 変換するだけにする。hikyaku config validate も同じ宣言で、設定ファイル全体の問題をまとめて示す。
//
// ここに置かないもの: キー同士の関係（merge_ratio < estimate_ratio、[app] の3軸がそろっているか、
// [[app.areas]] の name の重複、[conductor] の escalate と delegate の重なりなど）は読み込み関数に、
// どちらの設定ファイルに書けるかは cycleOverrideErrors / cycleOnlyErrors に、廃止したキーは
// retiredKeyErrors に置く。廃止したキーは移行先を案内するので、知らないキーとしては扱わない
// ---------------------------------------------------------------------------

interface ValueProblem {
  /** キーの表記に続ける文言（「は正の整数で指定してください（現在: 0）」など） */
  message: string;
  hint?: string;
}

interface ValueSpec {
  kind: "value";
  check: (value: TomlValue) => ValueProblem | undefined;
}

interface TableSpec {
  kind: "table";
  keys: Record<string, KeySpec>;
  /** 知らないキーのとき、使用できるキーの一覧に添える注記 */
  unknownNote?: string;
  /** テーブル以外の値で書かれたときの案内 */
  tableHint?: string;
}

interface TableListSpec {
  kind: "tables";
  item: TableSpec;
}

type KeySpec = ValueSpec | TableSpec | TableListSpec;

function valueSpec(check: ValueSpec["check"]): ValueSpec {
  return { kind: "value", check };
}

function tableSpec(keys: Record<string, KeySpec>, options: { unknownNote?: string; tableHint?: string } = {}): TableSpec {
  return { kind: "table", keys, ...options };
}

function typeName(value: TomlValue): string {
  if (Array.isArray(value)) return "配列";
  if (isTable(value)) return "テーブル";
  return typeof value;
}

const STRING = valueSpec((value) =>
  typeof value === "string" ? undefined : { message: `は文字列で指定してください（現在: ${typeName(value)}）` },
);

const BOOLEAN = valueSpec((value) => (typeof value === "boolean" ? undefined : { message: "は true / false で指定してください" }));

function nonEmptyString(hint: string): ValueSpec {
  return valueSpec((value) => {
    if (typeof value !== "string") return STRING.check(value);
    return value.trim() === "" ? { message: "に空文字は指定できません", hint } : undefined;
  });
}

function integerAtLeast(min: number, range: string): ValueSpec {
  return valueSpec((value) => {
    if (typeof value !== "number" || !Number.isInteger(value)) return { message: "は整数で指定してください" };
    return value < min ? { message: `${range}（現在: ${value}）` } : undefined;
  });
}

function numberWhere(accepts: (value: number) => boolean, range: string): ValueSpec {
  return valueSpec((value) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return { message: "は数値で指定してください" };
    return accepts(value) ? undefined : { message: `${range}（現在: ${value}）` };
  });
}

function oneOf(values: readonly string[]): ValueSpec {
  return valueSpec((value) =>
    typeof value === "string" && values.includes(value)
      ? undefined
      : {
          message: `の値が不正です: ${typeof value === "string" ? value : JSON.stringify(value)}`,
          hint: `使用できる値: ${values.join(" | ")}`,
        },
  );
}

function stringList(item?: (value: string) => ValueProblem | undefined): ValueSpec {
  return valueSpec((value) => {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      return { message: "は文字列の配列で指定してください" };
    }
    for (const entry of value as string[]) {
      const problem = item?.(entry);
      if (problem !== undefined) return problem;
    }
    return undefined;
  });
}

function listOf(values: readonly string[]): ValueSpec {
  return stringList((value) =>
    values.includes(value) ? undefined : { message: `に指定できない値があります: ${value}`, hint: `使用できる値: ${values.join(" | ")}` },
  );
}

const PATTERNS = stringList((value) => (value.trim() === "" ? { message: "に空のパターンがあります" } : undefined));
const PATHS = stringList((value) => (value.trim() === "" ? { message: "に空のパスがあります" } : undefined));

/**
 * レビュアーの指定。人（login）、チーム（org/team）、Copilot（@copilot）を並べる。
 * 空白やカンマを含む値は gh に渡すときに別の値として解釈されるので拒否する
 */
const REVIEWERS = stringList((value) =>
  value === "" || /[\s,]/.test(value)
    ? {
        message: `に指定できない値があります: ${JSON.stringify(value)}`,
        hint: "人は login、チームは org/team、Copilot は @copilot で、1要素に1つずつ書いてください。",
      }
    : undefined,
);

const POSITIVE_INTEGER = integerAtLeast(1, "は正の整数で指定してください");

/** [conductor] max_parallel の範囲。上限は設けない（並べるほど重くなるのは、選んだ人が引き受ける） */
const MAX_PARALLEL_RANGE = "1 以上の整数";

const MODEL = nonEmptyString("Claude Code の既定に任せるなら、キーごと消してください。");

const TOKEN_COUNT = valueSpec((value) =>
  parseTokenCount(value) === undefined
    ? {
        message: `はトークン数で指定してください（現在: ${JSON.stringify(value)}）`,
        hint: '正の整数（600000）か、k / m の単位を付けた文字列（"600k"）で書いてください。',
      }
    : undefined,
);

const RATIO = valueSpec((value) =>
  parseRatio(value) === undefined
    ? {
        message: `は 0 より大きく 1 より小さい割合で指定してください（現在: ${JSON.stringify(value)}）`,
        hint: '"90%" か 0.9 のように書いてください。',
      }
    : undefined,
);

/** Claude の effort。空文字はキーが無いのと同じ（既定に戻す） */
const CLAUDE_EFFORT = valueSpec((value) => {
  if (typeof value !== "string") return STRING.check(value);
  return value.trim() === "" || CLAUDE_EFFORTS.includes(value.trim())
    ? undefined
    : { message: `の値が不正です: ${value}`, hint: `使用できる値: ${CLAUDE_EFFORTS.join(" | ")}` };
});

/**
 * ルート設定の ask。知らないキーを捨てると「尋ねるはずのキーが尋ねられない」という、
 * 起きてから気づけない壊れ方になる
 */
const ASK = valueSpec((value) => {
  if (!Array.isArray(value)) {
    return { message: "はキー名の配列で指定してください", hint: 'ask = ["base_branch", "external.target"] のように書きます。' };
  }
  const unknown = value.find((item) => typeof item !== "string" || !(ASK_KEYS as string[]).includes(item));
  return unknown === undefined
    ? undefined
    : { message: `に指定できないキーがあります: ${String(unknown)}`, hint: `使用できるキー: ${ASK_KEYS.join(" | ")}` };
});

/** [review.claude] / [review.codex]。Codex の effort はモデルによって使える値が変わるので検査しない */
const REVIEW_MODEL_SPECS: Record<string, KeySpec> = Object.fromEntries(
  REVIEW_PROVIDERS.map((provider) => [
    provider,
    tableSpec({ model: STRING, effort: provider === "claude" ? CLAUDE_EFFORT : STRING }),
  ]),
);

const REVIEW_PROVIDER = oneOf(["auto", ...REVIEW_PROVIDERS]);
const MAX_ROUNDS = integerAtLeast(0, "は 0 以上の整数で指定してください（0 は無制限）");

const BRANCH_SPEC = tableSpec({
  prefix: STRING,
  separator: valueSpec((value) => {
    if (typeof value !== "string") return STRING.check(value);
    return value === "" ? { message: "に空文字は指定できません", hint: "空文字にするとブランチ名からサイクルとフェーズを解析できなくなります。" } : undefined;
  }),
});

const APP_SPEC = tableSpec({
  exposure: oneOf(EXPOSURES),
  data: oneOf(DATA_WEIGHTS),
  impact: oneOf(IMPACTS),
  merge_gate: oneOf(["user"]),
  areas: {
    kind: "tables",
    item: tableSpec({ name: STRING, paths: PATHS, exposure: oneOf(EXPOSURES), data: oneOf(DATA_WEIGHTS), impact: oneOf(IMPACTS) }),
  },
});

const BOUNDARIES_SPEC = tableSpec({ external: PATHS, internal: PATHS });

const CONSENT_SPEC = tableSpec({ deferred: BOOLEAN });

let schema: TableSpec | undefined;

/**
 * .hikyaku.config に書けるキー（ルート・サイクルの両方。どちらに書けるかは別に検査する）。
 * conductor.mts と互いに import しているので、モジュールの評価時ではなく初めて使うときに組み立てる
 */
function configSchema(): TableSpec {
  schema ??= buildConfigSchema();
  return schema;
}

function buildConfigSchema(): TableSpec {
  return tableSpec({
    hikyaku_root: STRING,
    /** v1 の名前。hikyaku_root として読み替える */
    doc_root: STRING,
    profile: oneOf(PROFILE_NAMES),
    base_branch: STRING,
    ask: ASK,
    codebase_survey_gate: BOOLEAN,
    design_choice_gate: BOOLEAN,
    architecture_gate: BOOLEAN,
    plan_gate: BOOLEAN,
    promotion_gate: BOOLEAN,
    user_stories_review: BOOLEAN,
    architecture_review: BOOLEAN,
    tasklist_review: BOOLEAN,
    plan_review: BOOLEAN,
    code_review: BOOLEAN,
    security_review: oneOf(["off", "recommended", "on"]),
    retrospective: oneOf(["skip", "prompt", "auto"]),
    validate: oneOf(["manual", "phase", "step"]),
    branch: BRANCH_SPEC,
    pr: tableSpec({ title: STRING, reviewers: REVIEWERS, reviewers_skip: listOf(REVIEWER_SKIP_TARGETS), auto_ready: BOOLEAN }),
    session: tableSpec({ title: STRING }),
    review: tableSpec({
      provider: REVIEW_PROVIDER,
      max_rounds: MAX_ROUNDS,
      auto_fix: BOOLEAN,
      timeout: numberWhere((value) => value > 0, "は 0 より大きい分数で指定してください"),
      ...REVIEW_MODEL_SPECS,
      code: tableSpec({ provider: REVIEW_PROVIDER, max_rounds: MAX_ROUNDS, auto_fix: BOOLEAN, ...REVIEW_MODEL_SPECS }),
      security: tableSpec({ provider: REVIEW_PROVIDER, max_rounds: MAX_ROUNDS, auto_fix: BOOLEAN, triggers: STRING, ...REVIEW_MODEL_SPECS }),
      // doc は1回だけのレビューで、回数の設定は持たない（指摘への対応は各フェーズの承認で決める）
      doc: tableSpec({ provider: REVIEW_PROVIDER, ...REVIEW_MODEL_SPECS }, { unknownNote: "（ドキュメントのレビューは1回だけで、回数は設定できません）" }),
    }),
    external: tableSpec({ target: oneOf(EXTERNAL_TARGETS), github_repo: STRING }),
    conductor: tableSpec({
      escalate: stringList(),
      delegate: stringList(),
      allowed_tools: stringList(),
      budget_per_run: numberWhere((value) => value >= 0, "は 0 以上で指定してください（0 は上限なし）"),
      require_approval: BOOLEAN,
      phase_reviewers: REVIEWERS,
      cache_ttl: oneOf(CACHE_TTLS),
      review_timeout: numberWhere((value) => value >= 0, "は 0 以上で指定してください（0 は待たない）"),
      model: MODEL,
      max_parallel: integerAtLeast(1, `は${MAX_PARALLEL_RANGE}で指定してください（1 は逐次）`),
      // 空文字は「書いたのに何もしない」と区別できないので止める
      worktree_setup: nonEmptyString("準備が要らなければ、キーごと消してください。"),
      // フェーズ名のタイプミスを捨てると、指定したつもりのモデルが効かないまま既定のモデルで動く
      models: tableSpec(Object.fromEntries(CONDUCTOR_PHASES.map((phase) => [phase, MODEL])), {
        tableHint: "全フェーズの既定は [conductor] の model に、フェーズごとの上書きは [conductor.models] の下に build = \"opus\" の形で書きます。",
      }),
    }),
    data_integrity: tableSpec({ release_branches: PATTERNS, allow_unsafe_split: BOOLEAN }),
    app: APP_SPEC,
    boundaries: BOUNDARIES_SPEC,
    consent: CONSENT_SPEC,
    diff: tableSpec({
      exclude: PATTERNS,
      tests: PATTERNS,
      test_declarations: PATTERNS,
      skip_markers: PATTERNS,
      assertion_markers: PATTERNS,
    }),
    context: tableSpec({ limit: TOKEN_COUNT, estimate_ratio: RATIO, merge_ratio: RATIO }),
    rules: tableSpec({ hit_threshold: POSITIVE_INTEGER }),
    areas: tableSpec({ dormant_days: POSITIVE_INTEGER }),
    metrics: tableSpec({ window: POSITIVE_INTEGER }),
    user: tableSpec({ engineer: BOOLEAN }),
    agents: tableSpec({ cycle_scanner: nonEmptyString("エージェントの定義のモデルを使うなら、キーごと消してください。") }),
  });
}

/** 宣言に照らした問題1件 */
export interface SchemaProblem {
  /** 問題のキーの位置。トップレベルからのキー名の並びで、テーブル配列の中は添字 */
  path: (string | number)[];
  /** unknown = 宣言に無いキー / invalid = 型の誤り・範囲外 */
  kind: "unknown" | "invalid";
  message: string;
  hint: string | undefined;
}

/** テーブルを宣言に照らして、問題をすべて返す。知らないキーの下は辿らない */
function schemaProblems(table: TomlTable, spec: TableSpec, where: string, path: (string | number)[]): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  for (const [key, value] of Object.entries(table)) {
    const at = [...path, key];
    const keySpec = spec.keys[key];
    if (keySpec === undefined) {
      problems.push({
        path: at,
        kind: "unknown",
        message: `${where === "" ? "トップレベルに" : `${where} に`}指定できないキーです: ${key}`,
        hint: unknownKeyHint(key, spec),
      });
      continue;
    }
    problems.push(...specProblems(value, keySpec, where, at));
  }
  return problems;
}

function specProblems(value: TomlValue, spec: KeySpec, where: string, at: (string | number)[]): SchemaProblem[] {
  const key = String(at[at.length - 1]);
  const label = where === "" ? key : `${where}.${key}`;
  const tablePath = at.filter((part) => typeof part === "string").join(".");
  const invalid = (message: string, hint?: string): SchemaProblem[] => [{ path: at, kind: "invalid", message, hint }];
  if (spec.kind === "value") {
    const problem = spec.check(value);
    return problem === undefined ? [] : invalid(`${label} ${problem.message}`, problem.hint);
  }
  if (spec.kind === "table") {
    if (!isTable(value)) return invalid(`${label} はテーブル（[${tablePath}]）で指定してください`, spec.tableHint);
    return schemaProblems(value, spec, `[${tablePath}]`, at);
  }
  if (!Array.isArray(value) || value.some((item) => !isTable(item))) {
    return invalid(`${label} は [[${tablePath}]] のテーブル配列で書いてください`);
  }
  return value.flatMap((item, index) =>
    schemaProblems(item as TomlTable, spec.item, `[[${tablePath}]] の ${index + 1} 件目`, [...at, index]),
  );
}

/** 知らないキーの案内。近い名前があれば候補を添える */
function unknownKeyHint(key: string, spec: TableSpec): string {
  const names = Object.keys(spec.keys);
  const near = nearestKey(key, names);
  return [
    ...(near === undefined ? [] : [`もしかして: ${near}`]),
    `使用できるキー: ${names.join(" | ")}${spec.unknownNote ?? ""}`,
  ].join("\n");
}

/** 綴りの近いキー名。大文字小文字とハイフン・アンダースコアの違いは同じとみなす */
export function nearestKey(key: string, names: string[]): string | undefined {
  const normalize = (name: string): string => name.toLowerCase().replaceAll("-", "_");
  const limit = key.length >= 6 ? 2 : 1;
  let best: { name: string; distance: number } | undefined;
  for (const name of names) {
    const distance = editDistance(normalize(key), normalize(name));
    if (distance <= limit && (best === undefined || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

/** 編集距離（隣り合う2文字の入れ替えも1回と数える。titel → title） */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  const at = (i: number, j: number): number => rows[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let distance = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) distance = Math.min(distance, at(i - 2, j - 2) + 1);
      (rows[i] as number[])[j] = distance;
    }
  }
  return at(a.length, b.length);
}

function problemError(problem: SchemaProblem, file?: string): HikyakuError {
  return new HikyakuError(file === undefined ? problem.message : `${file}: ${problem.message}`, problem.hint);
}

/** 宣言の一部（[app] など）に照らして、最初の問題で止める。基準（merge-base）の設定を読むときにも使う */
function assertSpec(table: TomlTable, spec: TableSpec, where: string, path: string[]): void {
  const [first] = schemaProblems(table, spec, where, path);
  if (first !== undefined) throw problemError(first);
}

/** 読み込みで止めたときに添える、設定ファイル全体を確かめる入口 */
const VALIDATE_NOTE = "設定ファイル全体の問題は hikyaku config validate でまとめて確認できます。";

/** 設定ファイル1つを宣言に照らして、最初の問題で止める */
function assertConfigFile(problems: SchemaProblem[], file: string): void {
  const [first] = problems;
  if (first === undefined) return;
  throw new HikyakuError(`${file}: ${first.message}`, [first.hint, VALIDATE_NOTE].filter(Boolean).join("\n"));
}

/** テーブルから、宣言の位置（path）にある値を取り除く */
function deleteAt(table: TomlTable, path: (string | number)[]): void {
  let current: TomlValue = table;
  for (const part of path.slice(0, -1)) {
    const next: TomlValue | undefined = Array.isArray(current) ? current[part as number] : (current as TomlTable)[String(part)];
    if (next === undefined) return;
    current = next;
  }
  const last = path[path.length - 1];
  if (last === undefined) return;
  if (Array.isArray(current)) current.splice(last as number, 1);
  else delete (current as TomlTable)[String(last)];
}

/**
 * v2 の [conductor] にあって、v3 で廃止したキー。プロバイダごとに分けていたモデルの設定
 * （[conductor.claude] / [conductor.codex]）と、プロバイダの指定。メインのセッションが常に Claude Code
 * になったので、claude の設定は [conductor] の model / [conductor.models] に統合し、codex の分は使い道が無い
 */
export const RETIRED_CONDUCTOR_KEYS = ["provider", "claude", "codex"] as const;

/** table に残っている、v2 の [conductor] の廃止キー */
export function retiredConductorKeys(table: TomlTable): string[] {
  const conductor = table["conductor"];
  if (!isTable(conductor)) return [];
  return RETIRED_CONDUCTOR_KEYS.filter((key) => conductor[key] !== undefined);
}

/**
 * [conductor] を読む。配列はキー単位のマージなので、サイクル設定に書くと
 * ルート設定の配列を置き換える（足し合わせない）
 */
function readConductor(table: TomlTable | undefined, env: NodeJS.ProcessEnv = process.env): ConductorConfig {
  const models: Partial<Record<ConductorPhase, string>> = {};
  for (const [phase, model] of Object.entries(readTable(table ?? {}, "models") ?? {})) {
    models[phase as ConductorPhase] = model as string;
  }
  const conductor: ConductorConfig = {
    escalate: get<string[]>(table, "escalate") ?? DEFAULT_CONDUCTOR.escalate,
    delegate: get<string[]>(table, "delegate") ?? DEFAULT_CONDUCTOR.delegate,
    allowedTools: get<string[]>(table, "allowed_tools") ?? DEFAULT_CONDUCTOR.allowedTools,
    budgetPerRun: get<number>(table, "budget_per_run") ?? DEFAULT_CONDUCTOR.budgetPerRun,
    requireApproval: get<boolean>(table, "require_approval") ?? DEFAULT_CONDUCTOR.requireApproval,
    phaseReviewers: get<string[]>(table, "phase_reviewers") ?? [],
    cacheTtl: get<CacheTtl>(table, "cache_ttl"),
    reviewTimeoutMinutes: get<number>(table, "review_timeout") ?? DEFAULT_CONDUCTOR.reviewTimeoutMinutes,
    model: get<string>(table, "model"),
    models,
    ...readMaxParallel(table, env),
    worktreeSetup: get<string>(table, "worktree_setup"),
  };
  checkConductorAsks(conductor, "[conductor]");
  return conductor;
}

/**
 * 同時に走らせるビルドの子の数。環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL が設定ファイルより優先する。
 * 環境変数は設定ファイルの宣言を通らないので、ここで検査する（設定ファイルの値は MAX_PARALLEL が検査済み）。
 * 範囲外や整数でない値を黙って丸めると、設定したつもりの並列数で動かないので、エラーにする
 */
function readMaxParallel(
  table: TomlTable | undefined,
  env: NodeJS.ProcessEnv,
): Pick<ConductorConfig, "maxParallel" | "maxParallelSource"> {
  const raw = env[MAX_PARALLEL_ENV]?.trim();
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1) {
      throw new HikyakuError(`環境変数 ${MAX_PARALLEL_ENV} の値が不正です: ${raw}`, `${MAX_PARALLEL_RANGE}で指定してください（1 は逐次）。`);
    }
    return { maxParallel: value, maxParallelSource: "env" };
  }
  const value = get<number>(table, "max_parallel");
  if (value === undefined) return { maxParallel: DEFAULT_CONDUCTOR.maxParallel, maxParallelSource: "default" };
  return { maxParallel: value, maxParallelSource: "config" };
}

/** [...claude] / [...codex] を fallback に重ねる。空文字はキーが無いのと同じ（各プロバイダの既定に任せる） */
function readReviewModel(table: TomlTable | undefined, fallback: ReviewModelSettings): ReviewModelSettings {
  const out: ReviewModelSettings = { ...fallback };
  for (const key of ["model", "effort"] as const) {
    const value = get<string>(table, key)?.trim();
    if (value === undefined) continue;
    if (value === "") delete out[key];
    else out[key] = value;
  }
  return out;
}

/**
 * [review] を読む。
 *
 * 値は「[review.<kind>.<provider>] → [review.<kind>] → [review.<provider>] / [review] → profile」
 * の順に重ねる。モデルとエフォートをプロバイダごとに分けるのは、provider だけを切り替えたときに
 * 互換性のないモデル名やエフォートが渡らないようにするため。
 */
function readReview(
  table: TomlTable | undefined,
  reviewRounds: number,
  env: NodeJS.ProcessEnv = process.env,
): ReviewSettings {
  const providers: ReviewProviderChoice[] = ["auto", ...REVIEW_PROVIDERS];
  const rawEnv = env[REVIEW_PROVIDER_ENV]?.trim();
  // 不正な値を黙って捨てると、設定ファイルのプロバイダに戻って同じように失敗する
  const envProvider =
    rawEnv === undefined || rawEnv === "" ? undefined : checkEnum(rawEnv, providers, `環境変数 ${REVIEW_PROVIDER_ENV}`);
  const cloud = detectCloudEnv(env);
  const baseRounds = get<number>(table, "max_rounds") ?? reviewRounds;
  const baseAutoFix = get<boolean>(table, "auto_fix") ?? false;
  const baseModels = Object.fromEntries(
    REVIEW_PROVIDERS.map((provider) => [provider, readReviewModel(readTable(table ?? {}, provider), {})]),
  ) as Record<ReviewProvider, ReviewModelSettings>;

  const kind = (name: ReviewKind): ReviewKindSettings => {
    const kindTable = readTable(table ?? {}, name);
    return {
      provider: firstProvider([
        cloud === undefined ? undefined : { source: "cloud", provider: cloud.provider },
        envProvider === undefined ? undefined : { source: "env", provider: envProvider },
        settingOf("kind", get<ReviewProviderChoice>(kindTable, "provider")),
        settingOf("review", get<ReviewProviderChoice>(table, "provider")),
      ]),
      // doc は1回だけのレビューで、回数の設定は持たない（宣言にも無い）
      maxRounds: name === "doc" ? 1 : (get<number>(kindTable, "max_rounds") ?? baseRounds),
      autoFix: name === "doc" ? false : (get<boolean>(kindTable, "auto_fix") ?? baseAutoFix),
      models: Object.fromEntries(
        REVIEW_PROVIDERS.map((provider) => [
          provider,
          readReviewModel(readTable(kindTable ?? {}, provider), baseModels[provider]),
        ]),
      ) as Record<ReviewProvider, ReviewModelSettings>,
    };
  };

  return {
    timeoutMinutes: get<number>(table, "timeout") ?? DEFAULT_REVIEW_TIMEOUT_MINUTES,
    code: kind("code"),
    security: kind("security"),
    doc: kind("doc"),
  };
}

function settingOf(source: "kind" | "review", provider: ReviewProviderChoice | undefined): ReviewProviderSetting | undefined {
  return provider === undefined ? undefined : { source, provider };
}

/** 優先順に並べた候補のうち、最初に値があったもの。どれも無ければ既定の auto */
function firstProvider(candidates: (ReviewProviderSetting | undefined)[]): ReviewProviderSetting {
  return candidates.find((candidate) => candidate !== undefined) ?? { source: "default", provider: "auto" };
}

/** provider を1行で表す（config の表示用）。設定ファイル以外から来たときは出所を添える */
export function describeProvider(setting: ReviewProviderSetting): string {
  if (setting.source === "cloud") return `${setting.provider}（${cloudEnvLabel(setting.provider)}）`;
  return setting.source === "env" ? `${setting.provider}（環境変数 ${REVIEW_PROVIDER_ENV}）` : setting.provider;
}

export interface ResolvedReviewProvider {
  provider: ReviewProvider;
  source: ReviewProviderSource;
}

/** auto をメインのセッションのプロバイダ（claude）に解決する */
export function resolveReviewProvider(settings: ReviewKindSettings): ResolvedReviewProvider {
  const { provider, source } = settings.provider;
  return { provider: provider === "auto" ? MAIN_PROVIDER : provider, source };
}

function checkEnum<T extends string>(
  value: string | undefined,
  allowed: T[],
  where: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as string[]).includes(value)) {
    throw new HikyakuError(
      `${where} の値が不正です: ${value}`,
      `使用できる値: ${allowed.join(" | ")}`,
    );
  }
  return value as T;
}

/** ルート設定の ask を、ASK_KEYS の並びで読む（値は宣言の ASK が検査済み） */
function readAskKeys(table: TomlTable | undefined): AskKey[] {
  const keys = get<string[]>(table, "ask") ?? [];
  return ASK_KEYS.filter((key) => keys.includes(key));
}

/** ドット記法（branch.prefix）で値を引く。ask の検査にだけ使う */
function readDotted(table: TomlTable, key: AskKey): TomlValue | undefined {
  let current: TomlValue | undefined = table;
  for (const part of key.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as TomlTable)[part];
  }
  return current;
}

/** [branch] を fallback に重ねる。サイクル設定でも同じ規則で読むため関数に切り出す */
function readBranchNaming(table: TomlTable | undefined, fallback: BranchNaming): BranchNaming {
  return { prefix: get<string>(table, "prefix") ?? fallback.prefix, separator: get<string>(table, "separator") ?? fallback.separator };
}

function loadFile(path: string): TomlTable | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return parseToml(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof TomlError) {
      throw new HikyakuError(`${path} の解析に失敗しました: ${error.message}`);
    }
    throw error;
  }
}

/** v1 で廃止したキー（issue_backend）の、移行を促すエラー */
function legacyKeyErrors(table: TomlTable, path: string): HikyakuError[] {
  if (table["issue_backend"] === undefined) return [];
  return [
    new HikyakuError(
      `${path}: issue_backend は v2.0.0 で廃止されました`,
      [
        "[external] target = \"github\" などへ移行してください。",
        "完了判定が GitHub のライブ照会から tasklist.md の PR 列に変わるため、",
        "挙動が変わります。黙って読み替えることはしません。",
      ].join("\n"),
    ),
  ];
}

/** マージ済みテーブルから profile を決める。override は cycles.md の値で、設定ファイルの宣言を通っていない */
function resolveProfile(merged: TomlTable, override: string | undefined): ProfileName {
  const raw = override ?? get<string>(merged, "profile");
  if (raw === undefined) return "standard";
  if (!(PROFILE_NAMES as string[]).includes(raw)) {
    throw new HikyakuError(
      `profile の値が不正です: ${raw}`,
      `使用できる値: ${PROFILE_NAMES.join(" | ")}`,
    );
  }
  return raw as ProfileName;
}

/** 2つのテーブルをキー単位でマージする（ネストしたテーブルは再帰的に） */
function mergeTables(base: TomlTable, override: TomlTable): TomlTable {
  const out: TomlTable = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = out[key];
    const bothTables =
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      typeof existing === "object" &&
      existing !== null &&
      !Array.isArray(existing);
    out[key] = bothTables ? mergeTables(existing as TomlTable, value as TomlTable) : (value as TomlValue);
  }
  return out;
}

/**
 * [diff] を読む。exclude / tests は既定値を置き換える（足し合わせない）。
 * 既定値に足したいときは、既定値（hikyaku config --json の diff）を写してから足す。
 * 差分の事実の印（test_declarations / skip_markers / assertion_markers）は既定に追加される。
 * 既定を消せると、テストの後退を設定で見えなくできてしまう
 */
function readDiffPatterns(table: TomlTable | undefined): DiffPatterns {
  const read = (key: string, fallback: string[]): string[] => get<string[]>(table, key) ?? fallback;
  const extend = (key: string, defaults: string[]): string[] => [...new Set([...defaults, ...read(key, [])])];
  return {
    exclude: read("exclude", DEFAULT_DIFF_EXCLUDE),
    tests: read("tests", DEFAULT_DIFF_TESTS),
    testDeclarations: extend("test_declarations", DEFAULT_TEST_DECLARATIONS),
    skipMarkers: extend("skip_markers", DEFAULT_SKIP_MARKERS),
    assertionMarkers: extend("assertion_markers", DEFAULT_ASSERTION_MARKERS),
  };
}

/**
 * トークン数の指定。整数（250000）か、k / m の単位を付けた文字列（"250k"・"1.2m"）で書ける。
 * 引用符の無い 250k は TOML として不正なので、単位を付けるときは文字列にする
 */
export function parseTokenCount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(value);
  if (match === null) return undefined;
  const unit = (match[2] ?? "").toLowerCase();
  const scale = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1;
  const tokens = Number(match[1]) * scale;
  return Number.isInteger(tokens) && tokens > 0 ? tokens : undefined;
}

/** 割合の指定。"90%" か 0〜1 の小数（0.9）で書ける */
export function parseRatio(value: unknown): number | undefined {
  let ratio: number | undefined;
  if (typeof value === "number") ratio = value;
  else if (typeof value === "string") {
    const match = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(value);
    if (match !== null) ratio = Number(match[1]) / 100;
  }
  return ratio !== undefined && ratio > 0 && ratio < 1 ? ratio : undefined;
}

function readContextLimits(table: TomlTable | undefined): ContextLimits {
  const where = "[context]";
  const limits = {
    limit: parseTokenCount(table?.["limit"]) ?? DEFAULT_CONTEXT_LIMITS.limit,
    estimateRatio: parseRatio(table?.["estimate_ratio"]) ?? DEFAULT_CONTEXT_LIMITS.estimateRatio,
    mergeRatio: parseRatio(table?.["merge_ratio"]) ?? DEFAULT_CONTEXT_LIMITS.mergeRatio,
  };
  if (limits.mergeRatio >= limits.estimateRatio) {
    throw new HikyakuError(
      `${where}.merge_ratio（${limits.mergeRatio}）は estimate_ratio（${limits.estimateRatio}）より小さくしてください`,
      "予測ピークが limit × merge_ratio 未満なら統合を検討、limit × estimate_ratio（見積もりの上限）超なら分割を検討します。",
    );
  }
  return limits;
}

function readRulesConfig(table: TomlTable | undefined): RulesConfig {
  return { hitThreshold: get<number>(table, "hit_threshold") ?? DEFAULT_RULES.hitThreshold };
}

function readAreasConfig(table: TomlTable | undefined): AreasConfig {
  return { dormantDays: get<number>(table, "dormant_days") ?? DEFAULT_AREAS.dormantDays };
}

function readMetricsConfig(table: TomlTable | undefined): MetricsConfig {
  return { window: get<number>(table, "window") ?? DEFAULT_METRICS.window };
}

/** v3 以降で廃止したキー */
const RETIRED_KEYS = ["bp_max", "bp_actual", "user_stories_gate", "test_spec_review"] as const;

/** v3 で廃止した [context] のキー（limit と割合に置き換えた） */
const RETIRED_CONTEXT_KEYS = ["merge_below", "split_above", "approval", "implement", "review"] as const;

/**
 * v3 で廃止したキーの、移行先を示すエラー。黙って無視すると「設定したのに効かない」になるので、
 * v3 の作業に使う設定からは必ず止める（ルート設定は読んだ時点、サイクル設定は assertCurrentConfig で）
 */
function retiredKeyErrors(table: TomlTable, where: string): HikyakuError[] {
  const errors: HikyakuError[] = [];
  if (table["bp_max"] !== undefined) {
    errors.push(new HikyakuError(
      `${where}: bp_max は v3 で廃止しました`,
      [
        "ビルドの大きさは BP ではなく、メインセッションのコンテキストの予測ピーク（トークン）で判定します。",
        '上限は [context] limit（既定 "600k"）で、予測ピークが見積もりの上限（limit の 90%）を超えたら分割を検討します。',
        "bp_max を削除してください（docs/migration/v2-to-v3.md）。",
      ].join("\n"),
    ));
  }
  if (table["bp_actual"] !== undefined) {
    errors.push(new HikyakuError(
      `${where}: [bp_actual] は [diff] に改名しました`,
      "exclude / tests の書き方は同じです。テーブル名を [diff] に変えてください。",
    ));
  }
  if (table["user_stories_gate"] !== undefined) {
    errors.push(new HikyakuError(
      `${where}: user_stories_gate は v3 で廃止しました`,
      [
        "G1（user-stories の承認）は要件の合意なので同意として扱い、どのプロファイル・設定でも外せません。",
        "user_stories_gate を削除してください（docs/configuration/profiles.md）。",
      ].join("\n"),
    ));
  }
  if (table["test_spec_review"] !== undefined) {
    errors.push(new HikyakuError(
      `${where}: test_spec_review は v4 で廃止しました`,
      [
        "test-spec.md は plan.md と一緒に、1回のレビュー（plan_review）で見ます。",
        "test_spec_review を削除し、レビューを外すなら plan_review = false を書いてください（docs/configuration/config-file.md）。",
      ].join("\n"),
    ));
  }
  const context = table["context"];
  const retiredContext = isTable(context) ? RETIRED_CONTEXT_KEYS.filter((key) => context[key] !== undefined) : [];
  if (retiredContext.length > 0) {
    errors.push(new HikyakuError(
      `${where}: [context] ${retiredContext.join(" / ")} は v3 で廃止しました`,
      [
        "[context] は上限（limit、既定 \"600k\"）だけを決める形になりました。",
        "見積もりの上限（分割を検討する境目）は limit × estimate_ratio（既定 90%）、統合の目安は limit × merge_ratio（既定 2/3）で求めます。",
        "区切り（G8・実装開始前・レビュー前）の目安は、完了までの見込みを limit と比べる判定に置き換わりました。",
        "split_above を変えていたなら limit = split_above ÷ 0.9 を目安に書き換え、ほかのキーは削除してください（docs/migration/v2-to-v3.md）。",
      ].join("\n"),
    ));
  }
  const review = table["review"];
  if (isTable(review) && hasProviderFor(review)) {
    errors.push(new HikyakuError(
      `${where}: [review] provider_for は v3 で廃止しました`,
      [
        "メインのセッションは常に Claude Code になったので、メインのプロバイダごとに実行先を分ける必要がなくなりました。",
        'claude = "codex" と書いていたなら、[review] provider = "codex"（種類ごとなら [review.<種類>] provider）に書き換えてください。',
        "codex の行だけなら削除してください（docs/migration/v2-to-v3.md）。",
      ].join("\n"),
    ));
  }
  const external = table["external"];
  if (isTable(external) && (external["target"] === "asana" || external["asana_project_gid"] !== undefined)) {
    errors.push(new HikyakuError(
      `${where}: Asana への投影は v3 で廃止しました`,
      [
        "外部システムへの投影は、サイクルごとの GitHub issue の作成とクローズだけになりました。",
        `[external] target を ${EXTERNAL_TARGETS.map((target) => `"${target}"`).join(" か ")} にし、asana_project_gid を削除してください（docs/migration/v2-to-v3.md）。`,
      ].join("\n"),
    ));
  }
  const retiredConductor = retiredConductorKeys(table);
  if (retiredConductor.length > 0) {
    errors.push(new HikyakuError(
      `${where}: [conductor] ${retiredConductor.join(" / ")} は v3 で廃止しました`,
      [
        "メインのセッションは常に Claude Code になったので、conductor のモデルの設定はプロバイダごとに分けません。",
        "[conductor.claude] model は [conductor] model に、[conductor.claude.models] は [conductor.models] に移します。",
        "provider と [conductor.codex]（model / models）は削除してください（Codex はレビューの実行先としてだけ使います）。",
        "ルートの .hikyaku.config なら、hikyaku config migrate --dry-run で変換案を確かめ、hikyaku config migrate で移せます",
        "（取り込まずに旧キーを消すだけなら hikyaku config migrate --drop）。/hikyaku:init の移行の回でも案内します（docs/migration/v2-to-v3.md）。",
      ].join("\n"),
    ));
  }
  return errors;
}

function isTable(value: unknown): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** [review] と [review.<種類>] のどこかに provider_for があるか */
function hasProviderFor(review: TomlTable): boolean {
  return review["provider_for"] !== undefined || REVIEW_KINDS.some((kind) => {
    const table = review[kind];
    return isTable(table) && table["provider_for"] !== undefined;
  });
}

/** 廃止したキーを取り除く。閉じたサイクルの設定に残っていても、読むだけの操作は止めない */
function stripRetiredKeys(table: TomlTable): void {
  for (const key of RETIRED_KEYS) delete table[key];
  const context = table["context"];
  if (isTable(context)) for (const key of RETIRED_CONTEXT_KEYS) delete context[key];
  const review = table["review"];
  if (isTable(review)) {
    delete review["provider_for"];
    for (const kind of REVIEW_KINDS) {
      const kindTable = review[kind];
      if (isTable(kindTable)) delete kindTable["provider_for"];
    }
  }
  const conductor = table["conductor"];
  if (isTable(conductor)) for (const key of RETIRED_CONDUCTOR_KEYS) delete conductor[key];
  const external = table["external"];
  if (isTable(external)) {
    if (external["target"] === "asana") delete external["target"];
    delete external["asana_project_gid"];
  }
}

/**
 * サイクル設定に残った廃止キーを、v3 の作業（step の手順・予測ピークの見積もり・tasklist の書き込み）に
 * 使う前に止める。読むだけの操作（cycle list / status、validate の閉じたサイクル）では止めない。
 * 閉じた v2 のサイクルの設定には bp_max が残っていてよく、それで全体の操作が止まらないようにするため
 */
export function assertCurrentConfig(config: ResolvedConfig): void {
  const [first] = config.retired;
  if (first !== undefined) throw first;
}

function readDataIntegrity(table: TomlTable | undefined): DataIntegrityConfig {
  return {
    releaseBranches: get<string[]>(table, "release_branches") ?? [],
    allowUnsafeSplit: get<boolean>(table, "allow_unsafe_split") ?? false,
  };
}

/**
 * [app] を読む。作業ツリーのルート設定と、基準（merge-base）のルート設定の両方で使う。
 * 宣言は上限を決めるので、不正な値・知らないキーは黙って捨てずにエラーにする
 */
export function readAppDeclaration(table: TomlTable | undefined, where = "[app]"): AppDeclaration | undefined {
  if (table === undefined) return undefined;
  assertSpec(table, APP_SPEC, where, ["app"]);
  const exposure = get<Exposure>(table, "exposure");
  const data = get<DataWeight>(table, "data");
  const impact = get<Impact>(table, "impact");
  if (exposure === undefined || data === undefined || impact === undefined) {
    throw new HikyakuError(
      `${where} には exposure・data・impact の3つが必要です`,
      "どれかを省くと上限を決められません。3軸すべてを書いてください（docs/configuration/config-file.md）。",
    );
  }

  const areas: AppArea[] = [];
  (get<TomlTable[]>(table, "areas") ?? []).forEach((area, index) => {
    const at = `[[app.areas]] の ${index + 1} 件目`;
    const name = get<string>(area, "name");
    if (name === undefined || name.trim() === "") throw new HikyakuError(`${at} に name がありません`, "前提の参照 area:<name> に使う名前を書いてください。");
    if (areas.some((entry) => entry.name === name)) throw new HikyakuError(`[[app.areas]] の name が重複しています: ${name}`);
    const paths = get<string[]>(area, "paths");
    if (paths === undefined) throw new HikyakuError(`${at}.paths がありません`, "パス（glob）の配列で書いてください。");
    if (paths.length === 0) throw new HikyakuError(`${at}.paths が空です`);
    const entry: AppArea = { name, paths };
    for (const axis of ["exposure", "data", "impact"] as const) {
      const value = get<string>(area, axis);
      if (value !== undefined) (entry as unknown as Record<string, string>)[axis] = value;
    }
    areas.push(entry);
  });
  return { axes: { exposure, data, impact }, mergeGate: get<"user">(table, "merge_gate"), areas };
}

/** [consent]（サイクル設定でだけ書ける）。deferred は書いた素の値で、有効かは deferred-consent.mts が判定する */
export interface ConsentConfig {
  deferred: boolean | undefined;
}

/**
 * [consent] を読む。作業ツリーのサイクル設定と、基準（merge-base）のサイクル設定の両方で使う。
 * 事後同意は緩める向きの設定なので、知らないキー・真偽値でない値は黙って捨てずにエラーにする
 */
export function readConsent(table: TomlTable | undefined, where = "[consent]"): ConsentConfig {
  if (table === undefined) return { deferred: undefined };
  assertSpec(table, CONSENT_SPEC, where, ["consent"]);
  return { deferred: get<boolean>(table, "deferred") };
}

/** サイクル設定でだけ書けるテーブル（ルートに書くと全サイクルに効き、G1 の合意を経ずに緩められる） */
const CYCLE_ONLY_TABLES = ["consent"] as const;

/** ルート設定に、サイクル設定でだけ書けるテーブルがあればエラーを返す */
function cycleOnlyErrors(table: TomlTable, path: string): HikyakuError[] {
  const found = CYCLE_ONLY_TABLES.filter((key) => table[key] !== undefined);
  if (found.length === 0) return [];
  return [
    new HikyakuError(
      `${path}: ${found.map((key) => `[${key}]`).join("・")} はリポジトリルートの設定では指定できません`,
      [
        "事後同意（[consent] deferred）はサイクルごとに G1 でユーザーが合意して選ぶ設定なので、",
        "サイクルの .hikyaku.config にだけ書けます（docs/configuration/config-file.md）。",
      ].join("\n"),
    ),
  ];
}

/** [boundaries] を読む。作業ツリーのルート設定と、基準（merge-base）のルート設定の両方で使う */
export function readBoundaries(table: TomlTable | undefined): Boundaries {
  if (table === undefined) return { external: [], internal: [] };
  assertSpec(table, BOUNDARIES_SPEC, "[boundaries]", ["boundaries"]);
  return { external: get<string[]>(table, "external") ?? [], internal: get<string[]>(table, "internal") ?? [] };
}

/**
 * サイクル設定にある、サイクル側では決められないキーのエラー。
 *
 * 黙って無視すると「設定したのに効かない」という最も気づきにくい壊れ方をするので、
 * 読み込みでは最初の1件で止める。
 */
function cycleOverrideErrors(table: TomlTable, path: string): HikyakuError[] {
  const errors: HikyakuError[] = [];
  if (table["profile"] !== undefined) {
    errors.push(new HikyakuError(
      `${path}: profile はサイクル設定では指定できません`,
      [
        "profile はサイクルの属性で、cycles.md が唯一の正です。",
        "同じ状態を2箇所に持つと必ず食い違うため、cycles.md 側で変更してください。",
      ].join("\n"),
    ));
  }

  // ask は「作成時に決める」の宣言。サイクルが存在する時点で尋ねる相手も
  // タイミングも無いので、書いても効かない
  if (table["ask"] !== undefined) {
    errors.push(new HikyakuError(
      `${path}: ask はサイクル設定では指定できません`,
      [
        "ask は「create-cycle 時に決める」という宣言なので、リポジトリルートの",
        ".hikyaku.config でのみ意味を持ちます。サイクル設定には決まった値を書いてください。",
      ].join("\n"),
    ));
  }

  // リリースされるブランチはリポジトリの運用で決まる。サイクルが自分の base_branch を
  // 外せると、緩和を許すかどうかの判断をサイクル自身が下せてしまう
  const integrity = readTable(table, "data_integrity");
  if (integrity?.["release_branches"] !== undefined) {
    errors.push(new HikyakuError(
      `${path}: data_integrity.release_branches はサイクル設定では指定できません`,
      [
        "リリースされるブランチはリポジトリのブランチ運用で決まるので、リポジトリルートの",
        ".hikyaku.config でのみ宣言できます。サイクルで決められるのは allow_unsafe_split だけです。",
      ].join("\n"),
    ));
  }

  // アプリケーションの状況と境界はリポジトリの宣言。サイクルが自分の上限を緩められると、
  // 害の受け入れを AI に任せてよいかの判断をサイクル自身が下せてしまう
  const declared = ["app", "boundaries"].filter((key) => table[key] !== undefined);
  if (declared.length > 0) {
    errors.push(new HikyakuError(
      `${path}: ${declared.map((key) => `[${key}]`).join("・")} はサイクル設定では指定できません`,
      [
        "アプリケーションの状況（[app]・[[app.areas]]）と境界（[boundaries]）はリポジトリの宣言なので、",
        "リポジトリルートの .hikyaku.config でのみ書けます。",
      ].join("\n"),
    ));
  }

  const locked = CYCLE_LOCKED_KEYS.filter((key) => table[key] !== undefined);
  if (locked.length > 0) {
    errors.push(new HikyakuError(
      `${path}: サイクル設定では上書きできないキーがあります: ${locked.join(", ")}`,
      [
        "hikyaku_root はワークスペースの所在そのものなので、リポジトリルートの",
        ".hikyaku.config でのみ宣言できます。サイクルごとに動かせるようにすると、",
        "そのサイクル設定をどこから読むかが決まりません。",
      ].join("\n"),
    ));
  }
  return errors;
}

export function loadConfig(options: LoadOptions = {}): ResolvedConfig {
  const root = repoRoot();
  const sources: string[] = [];

  const repoConfigPath = join(root, ".hikyaku.config");
  const repoConfig = loadFile(repoConfigPath);
  if (repoConfig) {
    sources.push(repoConfigPath);
  } else if (options.root === undefined && !options.allowMissingRoot) {
    // --root で明示された場合は CI やテストからの直接実行とみなして許容する
    throw new HikyakuError(
      `リポジトリルートに .hikyaku.config がありません: ${repoConfigPath}`,
      [
        "/hikyaku:init を実行して生成してください。",
        "hikyaku_root はこのファイルでのみ宣言できます。",
      ].join("\n"),
    );
  }
  if (repoConfig) {
    // ルート設定は全サイクルに効くので、読んだ時点で止める
    const [misplaced] = [
      ...cycleOnlyErrors(repoConfig, repoConfigPath),
      ...legacyKeyErrors(repoConfig, repoConfigPath),
      ...retiredKeyErrors(repoConfig, repoConfigPath),
    ];
    if (misplaced !== undefined) throw misplaced;
    assertConfigFile(schemaProblems(repoConfig, configSchema(), "", []), repoConfigPath);
  }
  const askDeclared = readAskKeys(repoConfig);

  // HIKYAKU_ROOT: --root → config の hikyaku_root（旧 doc_root）
  const configured = get<string>(repoConfig, "hikyaku_root") ?? get<string>(repoConfig, "doc_root");
  const candidate = options.root ?? configured;

  if (candidate === undefined) {
    if (options.allowMissingRoot) {
      return finalize(repoConfig ?? {}, root, "", sources, options.profileOverride, askDeclared);
    }
    throw new HikyakuError("HIKYAKU_ROOT を解決できませんでした", [
      "次のいずれかを指定してください:",
      "  リポジトリルートの .hikyaku.config に hikyaku_root を設定する（/hikyaku:init が生成します）",
      "  --root <path> で明示する",
    ].join("\n"));
  }

  // 絶対パスも正規化する。末尾の `.` や `..` を残すと、同じディレクトリでも
  // 文字列比較をすり抜けてリポジトリルートを HIKYAKU_ROOT にできてしまう。
  const hikyakuRoot = resolve(root, candidate);

  // リポジトリルート自身は HIKYAKU_ROOT にできない。ルートの .hikyaku.config と
  // ワークスペースの .hikyaku.config が同じファイルになり、以下の古い設定の検出が
  // 自分自身を弾く。cycles/ や document-guide.md をルート直下に散らかす形にもなる
  if (hikyakuRoot === root) {
    throw new HikyakuError(
      "hikyaku_root にリポジトリルート自身は指定できません",
      "docs/hikyaku のようなサブディレクトリを指定してください。",
    );
  }

  // v2.0 の初期実装が生成していた中間層。読まなくなったので、置いたままだと
  // 「設定したつもりの値が効かない」状態になる。黙って無視せず対処を促す
  const staleWorkspaceConfig = join(hikyakuRoot, ".hikyaku.config");
  if (existsSync(staleWorkspaceConfig)) {
    throw new HikyakuError(
      `${staleWorkspaceConfig} は読み込まれません`,
      [
        "設定を置ける場所はリポジトリルートとサイクルディレクトリの2箇所です。",
        "内容をリポジトリルートの .hikyaku.config へ移してから、このファイルを削除してください。",
      ].join("\n"),
    );
  }

  let merged: TomlTable = repoConfig ?? {};
  // 宣言されたキーのうち、そのサイクルがまだ答えていないもの。
  // サイクルが決まっていない（create-cycle 前）なら宣言そのまま
  let askAtCreate = askDeclared;
  let retired: HikyakuError[] = [];
  if (options.cycleDir !== undefined) {
    const cycleConfigPath = join(options.cycleDir, ".hikyaku.config");
    const cycleConfig = loadFile(cycleConfigPath);
    if (cycleConfig) {
      sources.push(cycleConfigPath);
      const [legacyError] = legacyKeyErrors(cycleConfig, cycleConfigPath);
      if (legacyError !== undefined) throw legacyError;
      // 閉じた v2 のサイクルにも残りうるので、ここでは止めずに記録し、v3 の作業に使うときに止める
      retired = retiredKeyErrors(cycleConfig, cycleConfigPath);
      stripRetiredKeys(cycleConfig);
      const [overrideError] = cycleOverrideErrors(cycleConfig, cycleConfigPath);
      if (overrideError !== undefined) throw overrideError;
      const problems = schemaProblems(cycleConfig, configSchema(), "", []);
      if (options.closedCycle) {
        // 閉じたサイクルの設定は前後の版の互換を壊さないよう、知らないキーでは止めない
        const unknown = problems.filter((problem) => problem.kind === "unknown");
        for (const problem of [...unknown].reverse()) deleteAt(cycleConfig, problem.path);
        retired.push(...unknown.map((problem) => problemError(problem, cycleConfigPath)));
      }
      assertConfigFile(problems.filter((problem) => !(options.closedCycle && problem.kind === "unknown")), cycleConfigPath);
      askAtCreate = askDeclared.filter((key) => readDotted(cycleConfig, key) === undefined);
      merged = mergeTables(merged, cycleConfig);
    }
  }

  return { ...finalize(merged, root, hikyakuRoot, sources, options.profileOverride, askAtCreate), retired };
}

/** 設定ファイル1つの問題 */
export interface ConfigFileProblem {
  /**
   * parse = TOML として読めない / retired = 廃止したキー / placement = その設定ファイルには書けないキー /
   * unknown = 宣言に無いキー / invalid = 型の誤り・範囲外
   */
  /** legacy は v1 で廃止したキー（読み込みは閉じたサイクルでも止まる）。retired は v3 で廃止したキー（閉じたサイクルでは読み飛ばす） */
  kind: "parse" | "legacy" | "retired" | "placement" | "unknown" | "invalid";
  /** 設定ファイルのパスを除いた文言 */
  message: string;
  hint: string | undefined;
}

/**
 * 設定ファイル1つを、読み込みと同じ検査に照らして、問題をすべて返す（loadConfig は最初の1件で止まる）。
 * scope は置き場所（root = リポジトリルート / cycle = サイクルのディレクトリ）。キー同士の関係
 * （merge_ratio < estimate_ratio など）は読み込み関数が見るので、呼び出し側が loadConfig で確かめる。
 * table は読めたときの中身（HIKYAKU_ROOT を引くため）
 */
export function inspectConfigFile(path: string, scope: "root" | "cycle"): { table: TomlTable | undefined; problems: ConfigFileProblem[] } {
  const withoutPath = (message: string): string => (message.startsWith(`${path}: `) ? message.slice(path.length + 2) : message);
  let table: TomlTable | undefined;
  try {
    table = loadFile(path);
  } catch (error) {
    if (!(error instanceof HikyakuError)) throw error;
    return { table: undefined, problems: [{ kind: "parse", message: withoutPath(error.message), hint: error.hint }] };
  }
  if (table === undefined) return { table, problems: [] };
  const of = (kind: ConfigFileProblem["kind"]) => (error: HikyakuError): ConfigFileProblem => ({
    kind,
    message: withoutPath(error.message),
    hint: error.hint,
  });
  const problems: ConfigFileProblem[] = [
    ...legacyKeyErrors(table, path).map(of("legacy")),
    ...retiredKeyErrors(table, path).map(of("retired")),
    ...(scope === "root" ? cycleOnlyErrors(table, path) : cycleOverrideErrors(table, path)).map(of("placement")),
  ];
  // 廃止したキーは移行先の案内で示したので、知らないキーとしては重ねない
  const current = structuredClone(table);
  stripRetiredKeys(current);
  delete current["issue_backend"];
  for (const problem of schemaProblems(current, configSchema(), "", [])) {
    problems.push({ kind: problem.kind, message: problem.message, hint: problem.hint });
  }
  return { table, problems };
}

/**
 * そのサイクルのブランチ命名規則だけを引く。
 *
 * サイクルの解決にはブランチ名の解析が要り、ブランチ名の解析には命名規則が要る。
 * その命名規則をサイクル側で上書きできるので、loadConfig（サイクルが決まっている
 * 前提）では循環する。ここは [branch] だけをサイクル設定から読んで先に決める。
 *
 * 設定ファイルが無ければベースの規則をそのまま返すので、既定では全サイクルが
 * 同じ規則になる。
 */
export function cycleBranchNaming(base: ResolvedConfig, cycleDirectory: string): BranchNaming {
  const path = join(cycleDirectory, ".hikyaku.config");
  const table = loadFile(path);
  if (table === undefined) return base.branch;
  const branch = readTable(table, "branch");
  // 全サイクルを横断して読むので、閉じたサイクルの知らないキーでは止めない（型と範囲だけを見る）
  const invalid = branch === undefined ? undefined : schemaProblems(branch, BRANCH_SPEC, "[branch]", ["branch"]).find((problem) => problem.kind === "invalid");
  if (invalid !== undefined) throw problemError(invalid, path);
  return readBranchNaming(branch, base.branch);
}

function finalize(
  merged: TomlTable,
  root: string,
  hikyakuRoot: string,
  sources: string[],
  profileOverride: string | undefined,
  askAtCreate: AskKey[],
): ResolvedConfig {
  const profile = resolveProfile(merged, profileOverride);
  const preset = PROFILES[profile];

  const flag = (key: string): boolean | undefined => get<boolean>(merged, key);
  const engineer = get<boolean>(readTable(merged, "user"), "engineer") ?? true;
  const gates: Gates = {
    codebaseSurvey: flag("codebase_survey_gate") ?? (engineer && preset.gates.codebaseSurvey),
    designChoice: flag("design_choice_gate") ?? (engineer && preset.gates.designChoice),
    architecture: flag("architecture_gate") ?? preset.gates.architecture,
    plan: flag("plan_gate") ?? (engineer && preset.gates.plan),
    promotion: flag("promotion_gate") ?? (engineer && preset.gates.promotion),
  };

  const reviews: Reviews = {
    userStories: flag("user_stories_review") ?? preset.reviews.userStories,
    architecture: flag("architecture_review") ?? preset.reviews.architecture,
    tasklist: flag("tasklist_review") ?? preset.reviews.tasklist,
    plan: flag("plan_review") ?? preset.reviews.plan,
    code: flag("code_review") ?? preset.reviews.code,
    security: get<SecurityReviewMode>(merged, "security_review") ?? preset.reviews.security,
    retrospective: get<RetrospectiveMode>(merged, "retrospective") ?? preset.reviews.retrospective,
    validate: get<ValidateMode>(merged, "validate") ?? preset.reviews.validate,
  };

  const reviewTable = readTable(merged, "review");
  const contextLimits = readContextLimits(readTable(merged, "context"));
  const prTable = readTable(merged, "pr");
  const externalTable = readTable(merged, "external");

  return {
    repoRoot: root,
    hikyakuRoot,
    profile,
    baseBranch: get<string>(merged, "base_branch"),
    gates,
    reviews,
    branch: readBranchNaming(readTable(merged, "branch"), DEFAULT_NAMING),
    pr: {
      title: get<string>(prTable, "title") ?? DEFAULT_PR_TITLE,
      reviewers: get<string[]>(prTable, "reviewers") ?? [],
      reviewersSkip: get<ReviewerSkipTarget[]>(prTable, "reviewers_skip") ?? [],
      autoReady: get<boolean>(prTable, "auto_ready") ?? true,
    },
    session: {
      title: get<string>(readTable(merged, "session"), "title") ?? DEFAULT_SESSION_TITLE,
    },
    security: {
      triggers: get<string>(readTable(reviewTable ?? {}, "security"), "triggers") ?? DEFAULT_SECURITY_TRIGGERS,
    },
    review: readReview(reviewTable, preset.reviewRounds),
    external: {
      target: get<ExternalTarget>(externalTable, "target") ?? "none",
      githubRepo: get<string>(externalTable, "github_repo"),
    },
    conductor: readConductor(readTable(merged, "conductor")),
    dataIntegrity: readDataIntegrity(readTable(merged, "data_integrity")),
    app: readAppDeclaration(readTable(merged, "app")),
    boundaries: readBoundaries(readTable(merged, "boundaries")),
    consent: readConsent(readTable(merged, "consent")),
    diff: readDiffPatterns(readTable(merged, "diff")),
    context: contextLimits,
    peakBands: peakBandsOf(contextLimits),
    rules: readRulesConfig(readTable(merged, "rules")),
    areas: readAreasConfig(readTable(merged, "areas")),
    metrics: readMetricsConfig(readTable(merged, "metrics")),
    user: { engineer },
    agents: { cycleScanner: get<string>(readTable(merged, "agents"), "cycle_scanner")?.trim() },
    askAtCreate,
    sources,
    retired: [],
  };
}
