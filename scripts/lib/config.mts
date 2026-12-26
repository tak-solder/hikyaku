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
 * ルート設定の ask に並べたキーは、サイクルを作るときに尋ねる（→ ASK_KEYS）。
 * 値そのものは既定の提示として残るので、「config は推奨、作成時に明示的に決める」形になる。
 *
 * 廃止した設定（プロファイル・[review] など）は、読む前に config-migrate.mts の withoutRetired が取り除き、
 * 止めずに警告する（ignored）。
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
import type { BranchNaming } from "./branch.mts";
import { withoutRetired } from "./config-migrate.mts";
import { HikyakuError } from "./errors.mts";
import { repoRoot } from "./paths.mts";
import { parseToml, TomlError, type TomlTable, type TomlValue } from "./toml.mts";

export type SecurityReviewMode = "off" | "recommended" | "on";
export const EXTERNAL_TARGETS = ["none", "github"] as const;
export type ExternalTarget = (typeof EXTERNAL_TARGETS)[number];

/** [external] target・--external に値が渡されたときの検査。Asana は廃止を伝える */
export function checkExternalTarget(value: string, where: string): ExternalTarget {
  const hint = `使用できる値: ${EXTERNAL_TARGETS.join(" | ")}`;
  if (value === "asana") throw new HikyakuError(`${where}: Asana への投影は v3 で廃止しました`, hint);
  if (!(EXTERNAL_TARGETS as readonly string[]).includes(value)) throw new HikyakuError(`${where} の値が不正です: ${value}`, hint);
  return value as ExternalTarget;
}

/** [user] 承認するユーザーについての宣言 */
export interface UserConfig {
  /** コードや技術の選択を判断できるか（既定 true）。false なら、問いとゲートの提示を平易な言葉で行うよう案内する */
  engineer: boolean;
}

/** [agents] */
export interface AgentsConfig {
  /** サイクルと patch のビルドで、使いうるエージェントがこの数を超えるなら始める前に尋ねる。undefined は上限なし */
  buildLimit: number | undefined;
}

/** セキュリティ専任のレビューを足すかを AI が見るときの、既定の判定基準。config で丸ごと置き換えられる */
export const DEFAULT_SECURITY_TRIGGERS = `- 個人情報・秘密情報を扱う（氏名/住所/連絡先/生年月日、パスワード、トークン、APIキー）
- 認証・認可（ログイン、セッション、権限判定、アクセス制御）
- 決済（支払い、カード情報、請求、返金）`;

export const DEFAULT_PR_TITLE = "[hikyaku] {cycle}: {phase} {title}";

/** レビュアーのアサインをオフにできる単位。PR を作るスキルに対応する（through はサイクル） */
export const REVIEWER_SKIP_TARGETS = ["init", "through", "patch"] as const;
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
 * サイクルを作るときに決められるキー。表示順もこの並び。
 *
 * ルート設定の ask にこの名前を並べると、サイクルを作るときにその値を尋ねる。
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
  /** 未設定ならリポジトリのデフォルトブランチを自動検出する（スキル側の責務） */
  baseBranch: string | undefined;
  /** セキュリティ専任のレビュー（off / recommended / on） */
  securityReview: SecurityReviewMode;
  branch: BranchNaming;
  pr: { title: string; reviewers: string[]; reviewersSkip: ReviewerSkipTarget[]; autoReady: boolean };
  /** セッション名のテンプレート。空文字なら変更しない */
  session: { title: string };
  security: { triggers: string };
  external: { target: ExternalTarget; githubRepo?: string };
  /** [app] と [[app.areas]]（作業ツリーの宣言）。無ければ undefined（上限を設けない）。基準側との比較は risk.mts */
  app: AppDeclaration | undefined;
  /** [boundaries]。照合は gate brief（build-12） */
  boundaries: Boundaries;
  /** [diff] — 差分の事実が数えない生成物と、テストとして分けるパス・印 */
  diff: DiffPatterns;
  /** [context] — ビルド1つを受け持つサブエージェントの文脈の上限 */
  context: ContextLimits;
  /** [areas] — 領域が休眠しているとみなす期間 */
  areas: AreasConfig;
  agents: AgentsConfig;
  user: UserConfig;
  /**
   * ルート設定の ask に並んでいて、まだ答えが記録されていないキー。
   * サイクルを作るときに尋ねる対象。サイクルを重ねた結果ここに残っていれば、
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
  /** 読み飛ばした、効かない設定（config-migrate.mts の廃止した設定）。止めずに警告する */
  ignored: string[];
}

/**
 * [context] — ビルド1つを受け持つサブエージェントの文脈の上限。設計の報告に添える見込み（--peak）がこれを超えたら、
 * ビルドを分け直すまで先へ進めない。どこまでを1体に任せるかは品質と費用の方針なので、ユーザーが決める
 */
export interface ContextLimits {
  limit: number;
}

export const DEFAULT_CONTEXT_LIMITS: ContextLimits = { limit: 600_000 };

export interface AreasConfig {
  /** 最終変更からこの日数を超えた領域を休眠とみなす */
  dormantDays: number;
}

export const DEFAULT_AREAS: AreasConfig = { dormantDays: 180 };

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
// ここに置かないもの: キー同士の関係（[app] の3軸がそろっているか、
// [[app.areas]] の name の重複など）は読み込み関数に、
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

function integerAtLeast(min: number, range: string): ValueSpec {
  return valueSpec((value) => {
    if (typeof value !== "number" || !Number.isInteger(value)) return { message: "は整数で指定してください" };
    return value < min ? { message: `${range}（現在: ${value}）` } : undefined;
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

const TOKEN_COUNT = valueSpec((value) =>
  parseTokenCount(value) === undefined
    ? {
        message: `はトークン数で指定してください（現在: ${JSON.stringify(value)}）`,
        hint: '正の整数（600000）か、k / m の単位を付けた文字列（"600k"）で書いてください。',
      }
    : undefined,
);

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

let schema: TableSpec | undefined;

/**
 * .hikyaku.config に書けるキー（ルート・サイクルの両方。どちらに書けるかは別に検査する）。
 * 初めて使うときに組み立てる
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
    base_branch: STRING,
    ask: ASK,
    security_review: oneOf(["off", "recommended", "on"]),
    branch: BRANCH_SPEC,
    pr: tableSpec({ title: STRING, reviewers: REVIEWERS, reviewers_skip: listOf(REVIEWER_SKIP_TARGETS), auto_ready: BOOLEAN }),
    session: tableSpec({ title: STRING }),
    // 残っているのは、セキュリティ専任のレビューを足すかを AI が見るときの基準だけ
    review: tableSpec({ security: tableSpec({ triggers: STRING }) }),
    external: tableSpec({ target: oneOf(EXTERNAL_TARGETS), github_repo: STRING }),
    app: APP_SPEC,
    boundaries: BOUNDARIES_SPEC,
    diff: tableSpec({
      exclude: PATTERNS,
      tests: PATTERNS,
      test_declarations: PATTERNS,
      skip_markers: PATTERNS,
      assertion_markers: PATTERNS,
    }),
    context: tableSpec({ limit: TOKEN_COUNT }),
    areas: tableSpec({ dormant_days: POSITIVE_INTEGER }),
    user: tableSpec({ engineer: BOOLEAN }),
    agents: tableSpec({
      build_limit: integerAtLeast(1, "は 1 以上で指定してください。上限を設けないなら、キーごと消してください"),
    }),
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

function readContextLimits(table: TomlTable | undefined): ContextLimits {
  return { limit: parseTokenCount(table?.["limit"]) ?? DEFAULT_CONTEXT_LIMITS.limit };
}

function readAreasConfig(table: TomlTable | undefined): AreasConfig {
  return { dormantDays: get<number>(table, "dormant_days") ?? DEFAULT_AREAS.dormantDays };
}

/** v3 以降で廃止したキー */
const RETIRED_KEYS = ["bp_max", "bp_actual"] as const;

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
        "ビルドの大きさは BP ではなく、ビルド1つを受け持つサブエージェントの文脈の見込み（トークン）で判定します。",
        '上限は [context] limit（既定 "600k"）で、見込みが超えたらビルドを分け直します。',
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
  const context = table["context"];
  const retiredContext = isTable(context) ? RETIRED_CONTEXT_KEYS.filter((key) => context[key] !== undefined) : [];
  if (retiredContext.length > 0) {
    errors.push(new HikyakuError(
      `${where}: [context] ${retiredContext.join(" / ")} は v3 で廃止しました`,
      [
        "[context] は上限（limit、既定 \"600k\"）だけを決める形になりました。",
        "split_above を変えていたなら limit に書き換え、ほかのキーは削除してください（docs/migration/v2-to-v3.md）。",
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
  return errors;
}

function isTable(value: unknown): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 廃止したキーを取り除く。閉じたサイクルの設定に残っていても、読むだけの操作は止めない */
function stripRetiredKeys(table: TomlTable): void {
  for (const key of RETIRED_KEYS) delete table[key];
  const context = table["context"];
  if (isTable(context)) for (const key of RETIRED_CONTEXT_KEYS) delete context[key];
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
  // ask は「作成時に決める」の宣言。サイクルが存在する時点で尋ねる相手も
  // タイミングも無いので、書いても効かない
  if (table["ask"] !== undefined) {
    errors.push(new HikyakuError(
      `${path}: ask はサイクル設定では指定できません`,
      [
        "ask は「サイクルを作るときに決める」という宣言なので、リポジトリルートの",
        ".hikyaku.config でのみ意味を持ちます。サイクル設定には決まった値を書いてください。",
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
  const loaded = loadFile(repoConfigPath);
  const current = loaded === undefined ? undefined : withoutRetired(loaded);
  const repoConfig = current?.table;
  const ignored = (current?.removed ?? []).map((name) => `${repoConfigPath}: ${name}`);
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
      return { ...finalize(repoConfig ?? {}, root, "", sources, askDeclared), ignored };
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
    const cycleLoaded = loadFile(cycleConfigPath);
    if (cycleLoaded) {
      const { table: cycleConfig, removed } = withoutRetired(cycleLoaded);
      ignored.push(...removed.map((name) => `${cycleConfigPath}: ${name}`));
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

  return { ...finalize(merged, root, hikyakuRoot, sources, askAtCreate), retired, ignored };
}

/** 効かない設定の消し方 */
export const IGNORED_HINT = "hikyaku config migrate で消せます（ルートの .hikyaku.config。--dry-run で差分を確かめられます）。サイクルの設定なら手で消してください。";

/** 設定ファイル1つの問題 */
export interface ConfigFileProblem {
  /**
   * parse = TOML として読めない / retired = 廃止したキー / placement = その設定ファイルには書けないキー /
   * ignored = 読み飛ばす、効かない設定（廃止した [conductor]） / unknown = 宣言に無いキー / invalid = 型の誤り・範囲外
   */
  /** legacy は v1 で廃止したキー（読み込みは閉じたサイクルでも止まる）。retired は v3 で廃止したキー（閉じたサイクルでは読み飛ばす） */
  kind: "parse" | "legacy" | "retired" | "ignored" | "placement" | "unknown" | "invalid";
  /** 設定ファイルのパスを除いた文言 */
  message: string;
  hint: string | undefined;
}

/**
 * 設定ファイル1つを、読み込みと同じ検査に照らして、問題をすべて返す（loadConfig は最初の1件で止まる）。
 * scope は置き場所（root = リポジトリルート / cycle = サイクルのディレクトリ）。キー同士の関係
 * （[app] の3軸など）は読み込み関数が見るので、呼び出し側が loadConfig で確かめる。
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
    ...(scope === "root" ? [] : cycleOverrideErrors(table, path)).map(of("placement")),
  ];
  // 廃止したキーは移行先の案内で示したので、知らないキーとしては重ねない
  const { table: current, removed } = withoutRetired(structuredClone(table));
  problems.push(...removed.map((name): ConfigFileProblem => ({ kind: "ignored", message: `${name} は廃止したので効きません`, hint: IGNORED_HINT })));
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
  askAtCreate: AskKey[],
): ResolvedConfig {
  const engineer = get<boolean>(readTable(merged, "user"), "engineer") ?? true;
  const reviewTable = readTable(merged, "review");
  const contextLimits = readContextLimits(readTable(merged, "context"));
  const prTable = readTable(merged, "pr");
  const externalTable = readTable(merged, "external");

  return {
    repoRoot: root,
    hikyakuRoot,
    baseBranch: get<string>(merged, "base_branch"),
    securityReview: get<SecurityReviewMode>(merged, "security_review") ?? "recommended",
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
    external: {
      target: get<ExternalTarget>(externalTable, "target") ?? "none",
      githubRepo: get<string>(externalTable, "github_repo"),
    },

    app: readAppDeclaration(readTable(merged, "app")),
    boundaries: readBoundaries(readTable(merged, "boundaries")),
    diff: readDiffPatterns(readTable(merged, "diff")),
    context: contextLimits,
    areas: readAreasConfig(readTable(merged, "areas")),
    user: { engineer },
    agents: { buildLimit: get<number>(readTable(merged, "agents"), "build_limit") },
    askAtCreate,
    sources,
    retired: [],
    ignored: [],
  };
}
