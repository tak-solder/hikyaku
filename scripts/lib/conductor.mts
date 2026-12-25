/**
 * conductor — 非対話の子セッションが出す問いの分類と、子の起動コマンドの組み立て。
 *
 * 監督（LLM）は子の問いに答えるかユーザーに上げるかを決める。そのうち ID だけで
 * 機械的に決まる部分（既定の振り分けと、設定による上書き）をここに置く。
 * 「スコープを広げる回答か」のように成果物を読まないと決まらない判断は監督が行う。
 *
 * 問いの ID は SKILL.md の「（G8）」「（ask: branch）」と1対1で対応する。
 * スキル側に ID を足したら、ここにも足すこと。
 */

import { createHash } from "node:crypto";
import type { Gates, Reviews } from "./config.mts";
import { HikyakuError } from "./errors.mts";
import { checkEscalation, describeEscalationProblems } from "./escalation.mts";
import { reviewerLogin } from "./github.mts";
import { buildDirName } from "./tasklist.mts";

export type AskCategory = "route" | "confirm" | "consent" | "spec" | "failure" | "abandon" | "unknown";
export type Handler = "supervisor" | "user";

/** 子の手順のゲートが、その回に確認か同意か（directive の approval） */
export type Approval = "confirm" | "consent";

export const CATEGORY_LABELS: Record<AskCategory, string> = {
  route: "経路の判断",
  confirm: "確認ゲート",
  consent: "同意ゲート",
  spec: "仕様の確認",
  failure: "障害",
  abandon: "サイクルの中止",
  unknown: "分類できない問い",
};

const DEFAULT_HANDLERS: Record<AskCategory, Handler> = {
  route: "supervisor",
  confirm: "supervisor",
  consent: "user",
  spec: "supervisor",
  failure: "user",
  abandon: "user",
  unknown: "user",
};

/**
 * 設定で振り分けを変えられない種別。同意（原則11）・中止・分類できない問いは常にユーザーが判断する
 */
const FIXED_CATEGORIES: AskCategory[] = ["consent", "abandon", "unknown"];

export interface AskDefinition {
  id: string;
  category: AskCategory;
  /** どこで出る問いか */
  where: string;
  /** profile や設定によって出ない問いなら、出る条件 */
  enabledWhen?: (settings: AskSettings) => boolean;
}

/** 問いが出るかどうかを決める設定（ResolvedConfig の一部） */
export interface AskSettings {
  gates: Gates;
  reviews: Reviews;
}

/**
 * conductor が起動するフェーズ（architect / builder / close-cycle と、そこから
 * 呼ばれる build-manager / retrospective）の問い。PLAN はユーザーが対話で行うので含めない
 */
export const ASKS: AskDefinition[] = [
  { id: "cycle", category: "route", where: "対象サイクルを決められない" },
  { id: "branch", category: "route", where: "ブランチが命名規則と一致しない" },
  { id: "build-select", category: "route", where: "builder: 着手中のビルドを選ぶ" },
  { id: "handover", category: "route", where: "builder: 推奨が「切り替え」のとき、セッションを切り替えるか（対話のセッション）" },
  { id: "overlap", category: "route", where: "architect: 並行サイクルとの重複" },
  { id: "G2", category: "confirm", where: "architect: codebase-survey の確認", enabledWhen: (s) => s.gates.codebaseSurvey },
  { id: "G3", category: "confirm", where: "architect: 設計案の選択", enabledWhen: (s) => s.gates.designChoice },
  { id: "G4", category: "confirm", where: "architect: 設計ドキュメントの承認", enabledWhen: (s) => s.gates.architecture },
  { id: "G7", category: "confirm", where: "builder: plan 単独の承認", enabledWhen: (s) => s.gates.plan },
  {
    id: "retrospective",
    category: "confirm",
    where: "retrospective: 振り返りを実施するか",
    enabledWhen: (s) => s.reviews.retrospective === "prompt",
  },
  {
    id: "security-review",
    category: "confirm",
    where: "builder: セキュリティレビューを起動するか（recommended で判定基準に該当したとき）",
    enabledWhen: (s) => s.reviews.security === "recommended",
  },
  { id: "split-check", category: "confirm", where: "builder: 予測ピークが上限（[context] limit）を超えたとき、分割の検討に進むか" },
  { id: "docs-link", category: "confirm", where: "close-cycle: AGENTS.md の索引の更新" },
  { id: "G6", category: "confirm", where: "build-manager: tasklist / issue の変更" },
  { id: "G8", category: "confirm", where: "builder: plan + test-spec の承認" },
  { id: "G10", category: "confirm", where: "close-cycle: 永続ドキュメントへの昇格", enabledWhen: (s) => s.gates.promotion },
  { id: "delegation", category: "consent", where: "architect / builder: 委任の前提が崩れたあと（差し戻し・設計と要件の衝突）、委任を続けるか" },
  { id: "spike", category: "consent", where: "architect: 方式を実測で比べないと決められず、スパイクのサイクルを分けるか（問題を変える判断）" },
  { id: "deferred-consent", category: "consent", where: "architect / builder / patch: PR を作る直前の事後同意の一覧（planner / close-cycle は pr で決定が無いと拒まれたとき）" },
  { id: "questions", category: "spec", where: "architect / builder: 質問ループ" },
  { id: "adr-status", category: "spec", where: "architect / close-cycle: ADR に status 欄が無い" },
  { id: "design-conflict", category: "spec", where: "builder: 設計どおりでは要件を満たせない" },
  { id: "unsafe-split", category: "spec", where: "build-manager: データ安全を保つ分割が見つからない" },
  { id: "review-findings", category: "spec", where: "builder: コードレビュー指摘への対応" },
  { id: "retry-limit", category: "failure", where: "builder: リトライの上限に達した" },
  { id: "abandon", category: "abandon", where: "close-cycle: 未完了のまま締める" },
  { id: "other", category: "unknown", where: "ID の付いていない箇所での問い" },
];

export const ASK_IDS: string[] = ASKS.map((ask) => ask.id);

/**
 * 静的には確認だが、回によって同意になるゲートと、その条件（conductor asks の表示用）。
 * 判定の正はステップ定義の consent で、ここは説明だけを持つ
 */
export const CONSENT_WHEN: Record<string, string> = {
  G3: "差し戻しからの再設計の回と、[app] の宣言があって options の申告が上限を超える・重い領域に当たる・欠けている回、基準の宣言を読めない回は同意（ユーザーに上げる）",
  G4: "差し戻しからの再設計の回と、設計が G3 の申告に無い重い領域に触れる回（申告の裏取り）、外との境界（[boundaries] external）に触れる回、運用する人の行動を変える回、基準の宣言や境界を確かめられない回は同意（ユーザーに上げる）",
  G10: "decisions・constraints の変更を含む回と、ユーザーが決める未決の事項がある回は同意（ユーザーに上げる）",
};

/** 子として動くスキル。conductor lint はこれらの SKILL.md と references/・steps/ からタグを集める */
export const CONDUCTED_SKILLS = ["architect", "builder", "build-manager", "close-cycle", "retrospective"];

/** タグとして扱う書式。（G8）と（ask: branch） */
const TAG_PATTERN = /（(?:ask: ([a-z][a-z-]*)|(G\d+))）/g;

export function collectTags(text: string): string[] {
  return [...text.matchAll(TAG_PATTERN)].map((m) => (m[1] ?? m[2]) as string);
}

/**
 * スキルのタグと ASKS の突き合わせ。食い違うと子は表に無い ID で gate を出し、
 * 監督は「分類できない問い」としてユーザーに上げ続ける。動作は止まらず静かにずれるので、
 * CI で検出する
 */
export function lintTags(tagsByFile: Map<string, string[]>): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [file, tags] of tagsByFile) {
    for (const id of tags) {
      seen.add(id);
      if (!ASK_IDS.includes(id)) {
        problems.push(`${file}: ${id} が scripts/lib/conductor.mts の ASKS にありません`);
      }
    }
  }
  for (const id of ASK_IDS) {
    if (id !== "other" && !seen.has(id)) {
      problems.push(`ASKS の ${id} に対応するタグが ${CONDUCTED_SKILLS.join(" / ")} のどこにもありません`);
    }
  }
  return problems;
}

/** conductor が子として起動するフェーズ（スキル名） */
export const CONDUCTOR_PHASES = ["architect", "builder", "close-cycle"] as const;
export type ConductorPhase = (typeof CONDUCTOR_PHASES)[number];

export interface ConductorConfig {
  /** 既定では監督が答える問いのうち、ユーザーに上げるもの */
  escalate: string[];
  /** 既定ではユーザーに上げる問いのうち、監督に任せるもの */
  delegate: string[];
  /** 子に許可するツール（既定に追加される） */
  allowedTools: string[];
  /** 呼び出し1回ごとの費用の上限（USD）。0 なら上限を渡さない */
  budgetPerRun: number;
  /** フェーズの PR を取り込む条件に、レビュアーの承認（Approve）を加える */
  requireApproval: boolean;
  /** conductor ブランチ向けのフェーズの PR にアサインするレビュアー。人間を入れると取り込みが止まる */
  phaseReviewers: string[];
  /** 子（claude -p）のメインの会話のプロンプトキャッシュの保持時間。未指定なら渡さず、Claude Code の既定に任せる */
  cacheTtl: CacheTtl | undefined;
  /** レビューの依頼や CI を待つ上限（分）。0 なら待たずにその場で判定する */
  reviewTimeoutMinutes: number;
  /** 子のモデル（全フェーズの既定）。未指定なら Claude Code の既定に任せる */
  model: string | undefined;
  /** フェーズごとのモデル。model より優先する */
  models: Partial<Record<ConductorPhase, string>>;
  /** 同時に走らせるビルドの子の数（1 は逐次）。上限は設けない */
  maxParallel: number;
  /** maxParallel がどこから来たか。env は環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL */
  maxParallelSource: "default" | "config" | "env";
  /** 子の worktree を作った直後に、その中で実行するコマンド（依存関係のインストールなど）。未指定なら何もしない */
  worktreeSetup: string | undefined;
}

/**
 * [conductor] max_parallel を上書きする環境変数。クラウドのセッションのように、マシンの資源や
 * 利用上限がリポジトリの設定と合わない場所で、設定ファイルを変えずに並列数を決めるため
 */
export const MAX_PARALLEL_ENV = "HIKYAKU_CONDUCTOR_MAX_PARALLEL";

/** Claude Code の promptCacheTtl が受け付ける値 */
export const CACHE_TTLS = ["5m", "1h"] as const;
export type CacheTtl = (typeof CACHE_TTLS)[number];

export const DEFAULT_CONDUCTOR: ConductorConfig = {
  escalate: [],
  delegate: [],
  allowedTools: [],
  budgetPerRun: 0,
  requireApproval: false,
  phaseReviewers: [],
  cacheTtl: undefined,
  reviewTimeoutMinutes: 15,
  model: undefined,
  models: {},
  maxParallel: 1,
  maxParallelSource: "default",
  worktreeSetup: undefined,
};

/** このプロセスが conductor の子（launch が HIKYAKU_CONDUCTOR_CHILD=1 を置く）の中で動いているか */
export function isConductorChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["HIKYAKU_CONDUCTOR_CHILD"] === "1";
}

/** そのフェーズの子に渡すモデル。undefined なら --model を渡さない */
export function modelFor(conductor: ConductorConfig, phase: ConductorPhase): string | undefined {
  return conductor.models[phase] ?? conductor.model;
}

/**
 * escalate / delegate の検査。
 *
 * タイプミスを黙って捨てると、ユーザーに上げるつもりの問いを監督が答えてしまう。
 * 起きてから気づけない壊れ方なので、未知の ID はエラーにする
 */
export function checkConductorAsks(config: ConductorConfig, where: string): void {
  for (const key of ["escalate", "delegate"] as const) {
    for (const id of config[key]) {
      const ask = findAsk(id);
      if (ask === undefined) {
        throw new HikyakuError(
          `${where}.${key} に不明な問いの ID があります: ${id}`,
          `使用できる ID: ${ASK_IDS.filter((x) => !isFixed(x)).join(" | ")}`,
        );
      }
      // 同意ゲートを escalate に書くのは、すでにユーザーに上がるものを上げるだけなので害が無い
      // （v2 では G10 を手元に残す書き方だった）。監督に任せる delegate だけを拒む
      if (isFixed(id) && !(key === "escalate" && ask.category === "consent")) {
        throw new HikyakuError(
          `${where}.${key} に ${id} は指定できません`,
          `${CATEGORY_LABELS[ask.category]}は常にユーザーが判断します。`,
        );
      }
    }
  }

  const both = config.escalate.filter((id) => config.delegate.includes(id));
  if (both.length > 0) {
    throw new HikyakuError(
      `${where}: escalate と delegate の両方に指定されています: ${both.join(", ")}`,
      "どちらか一方にしてください。",
    );
  }
}

function findAsk(id: string): AskDefinition | undefined {
  return ASKS.find((ask) => ask.id === id);
}

function isFixed(id: string): boolean {
  const ask = findAsk(id);
  return ask !== undefined && FIXED_CATEGORIES.includes(ask.category);
}

// ---------------------------------------------------------------------------
// 監督が答えてよい値（安全側の既定）— US-15.1・US-15.2

/** 監督が答えてよい問いの、答えの値の表。safe に無い値を監督が渡すと conductor launch が拒む */
export interface SafeAnswer {
  /** 答えの値と、その意味（監督とユーザーに示す） */
  choices: Record<string, string>;
  /** 監督が選んでよい値（安全側） */
  safe: string[];
  /** スクリプトが決めた既定（推奨案・安全な分割・差し戻し）。監督が判断に迷ったときに選ぶ値 */
  default: string;
}

/**
 * 確認ゲートは承認と差し戻しの両方が安全側。承認は確認として監督に委ねた範囲で（同意の回は handler が
 * user になり、監督は答えない）、差し戻しは受け入れを増やさない。既定は差し戻し
 */
const CONFIRM_ANSWER: SafeAnswer = {
  choices: { approved: "承認する", rejected: "差し戻す（フィードバックを返す）" },
  safe: ["approved", "rejected"],
  default: "rejected",
};

export const SAFE_ANSWERS: Record<string, SafeAnswer> = {
  ...Object.fromEntries(["G2", "G4", "G6", "G7", "G8", "G10", "docs-link"].map((id) => [id, CONFIRM_ANSWER])),
  G3: {
    choices: { recommended: "推奨案を選ぶ", other: "推奨以外の案を選ぶ", rejected: "差し戻す（案を作り直させる）" },
    safe: ["recommended", "rejected"],
    default: "recommended",
  },
  retrospective: {
    choices: { run: "振り返りを実施する", skip: "振り返りを省く" },
    safe: ["run"],
    default: "run",
  },
  "security-review": {
    choices: { run: "起動する", skip: "起動しない" },
    safe: ["run"],
    default: "run",
  },
  "split-check": {
    choices: { split: "分割を検討する", keep: "分割せずにこのビルドで進める" },
    safe: ["split"],
    default: "split",
  },
  "design-conflict": {
    choices: { return: "architect に差し戻す", conform: "設計に合わせて要件を改める", adjust: "ビルドの中で設計を改める" },
    safe: ["return"],
    default: "return",
  },
  "unsafe-split": {
    choices: { merge: "上限を超えたまま1ビルドにまとめる", redesign: "設計に戻る", unsafe: "安全でない分割を選ぶ" },
    safe: ["merge"],
    default: "merge",
  },
  "review-findings": {
    choices: { fix: "今修正する", "new-build": "新ビルド化して後で対応する", proceed: "そのまま進める（リスクの申告が要る）" },
    safe: ["fix", "new-build", "proceed"],
    default: "fix",
  },
};

export function safeAnswerOf(id: string): SafeAnswer | undefined {
  return SAFE_ANSWERS[id];
}

/** リスクの申告（--harm か --no-risk）が要りうる問い。questions は常に、review-findings は proceed のとき */
const RISK_DECLARING_ASKS = ["questions", "review-findings"];

/**
 * 監督の答えにリスクの申告が要るか。conductor launch と ledger decide が同じ関数を使い、監督と子の判定を割らない。
 * 付け忘れで上げる向きと逆に倒れないため、受け入れうる答えには申告を必須にする
 */
export function needsRiskDeclaration(ask: string | undefined, choice: string | undefined): boolean {
  if (ask === "questions") return true;
  return ask === "review-findings" && choice === "proceed";
}

/** 子に渡す答えの環境変数（conductor launch だけが組み立て、ledger decide / object が読む） */
export const ANSWER_ENV = {
  from: "HIKYAKU_ANSWER_FROM",
  items: "HIKYAKU_ANSWER_ITEMS",
  ask: "HIKYAKU_ANSWER_ASK",
  choice: "HIKYAKU_ANSWER_CHOICE",
  risk: "HIKYAKU_ANSWER_RISK",
  token: "HIKYAKU_ANSWER_TOKEN",
  /** 監督の上限を超える受け入れを事後同意へ回す（1 のときだけ。checkSupervisorAnswer が受け付けたとき） */
  defer: "HIKYAKU_ANSWER_DEFER",
} as const;

/** ユーザーに上げる問いを記録させる固定文の作業単位（builder は build-NN、architect は architect、close-cycle は close） */
export function escalateUnit(phase: ConductorPhase, buildId: string | undefined): string {
  if (phase === "close-cycle") return "close";
  if (phase === "architect") return "architect";
  if (buildId === undefined) throw new HikyakuError("builder にはビルドを指定してください");
  return buildDirName(buildId);
}

/**
 * ユーザーに上げる問いを、子に記録させる固定文（conductor launch --escalate）。子は答えを待たずに記録して
 * blocked で終え、監督は依存しないビルドを先に進める（ADR conductor-runs-to-end）
 */
export function escalateMessage(unit: string, cycle: string, ask: string): string {
  return [
    `この問い（${ask}）はユーザーに上げます。答えは後で、このセッションの再開か新しい起動で届きます。`,
    "次の順に行って終えてください。承認の後のステップ（実装など）は先に進めないでください。",
    "",
    `1. 問いを記録する: hikyaku ledger open ${unit} ${cycle} --type question --who user --when now --ask ${ask} --summary "<問いの本文の要約>"`,
    "   問いの本文・選択肢・推奨（スキルが推奨を示す問いなら）は、記録先のファイル（builder なら build-NN/questions.md、",
    "   architect なら design/design-questions.md）に「未回答（ユーザーが決める）」として書く",
    "2. 成果物と記録をコミットして push する",
    "3. 本文の行頭に `waiting: <記録した ID>` の行を置いた blocked ブロックで終える（行き詰まりの報告の節は要らない）",
  ].join("\n");
}

/**
 * 統合の回で起動する固定文（#163）。完了したビルドの PR を conductor ブランチへ取り込もうとして衝突した・取り込んだ
 * あとのテストが落ちたときに、監督がそのビルドの子を新しく起動して渡す。回の区切りは子が記録する（監督は記録を書かない）
 */
export function integrateMessage(unit: string, cycle: string): string {
  return [
    "このビルドの PR を conductor ブランチへ取り込もうとしましたが、先に取り込んだほかのビルドと衝突したか、取り込んだあとのテストが落ちました。",
    "統合の回として、次の順に進めてください。",
    "",
    `1. 回の区切りを記録する: hikyaku step restart ${unit} ${cycle} --round integrate --reason "conductor ブランチへの取り込みで衝突・テストの失敗"`,
    `2. hikyaku step next ${unit} ${cycle} が返す1手から進める（最初は integrate。スタック元を取り込んで衝突とテストの失敗を解く）`,
    "3. 合意（issue.md・plan.md・test-spec.md）を変えないと解けないなら、解かずに行き詰まりとして報告する",
  ].join("\n");
}

/**
 * --closes の事項をユーザーの答えで閉じる固定文。子が ID を知らない新しい起動でも閉じられるよう、回答の先頭に置く。
 * items は答えを待つ事項（decided で閉じる）、consentItems は同意ゲートの項目（事後同意。項目ごとに決定を選ぶ）
 */
export function closesMessage(
  unit: string,
  cycle: string,
  items: string[],
  answer: string,
  consentItems: { open: { id: string } }[] = [],
  userItems: { open: { id: string } }[] = [],
): string {
  // 答えは単一引用符でくくる（$ やバッククォートを子のシェルに展開させない）。`--input=` の形にするのは、
  // 答えが - で始まってもフラグと読まれないため（args.mts は次のトークンが - で始まると値にしない）
  const input = `'${answer.replace(/'/g, `'\\''`)}'`;
  const lines: string[] = [];
  if (items.length > 0) {
    lines.push(
      "次の事項はユーザーの答えで閉じます。続きに進む前に、それぞれを記録してください（答えは書き換えずにそのまま渡す）。",
      ...items.map((id) => `- hikyaku ledger decide ${unit} ${id} ${cycle} --decision decided --by user --input=${input}`),
      "",
    );
  }
  if (consentItems.length > 0) {
    lines.push(
      "次の項目は、マージの前にユーザーが同意する項目（事後同意）です。ユーザーの答えに従って項目ごとに consented / decided / rejected / resolved を選び、" +
        "高として扱う異議（害が高か、上限を超える）はユーザーが受け入れると書いた言葉を --accepts に添えて記録してください" +
        "（答えから決められない項目は記録せず、gate でもう一度尋ねる）。",
      ...consentItems.map(
        ({ open }) => `- hikyaku ledger decide ${unit} ${open.id} ${cycle} --decision <consented|decided|rejected|resolved> --by user --input=${input} [--accepts=<ユーザーの言葉>]`,
      ),
      "",
    );
  }
  if (userItems.length > 0) {
    lines.push(
      "次の事項は、同じ答えの中でユーザーが決めた未決の事項です（close では G10 の userItems）。ユーザーの答えに従って事項ごとに decided / consented / rejected を選び、" +
        "高として扱う異議はユーザーが受け入れると書いた言葉を --accepts に添えて記録してください（答えから決められない事項は記録せず、gate でもう一度尋ねる）。",
      ...userItems.map(({ open }) => `- hikyaku ledger decide ${unit} ${open.id} ${cycle} --decision <decided|consented|rejected> --by user --input=${input} [--accepts=<ユーザーの言葉>]`),
      "",
    );
  }
  return [...lines, "ユーザーの答え:", answer].join("\n");
}

/**
 * 監督の答え（conductor launch --from supervisor）を記録させる固定文。子が ledger の引数を組み立てずに済むよう、
 * 完成したコマンドを回答の先頭に置く（closesMessage と同じ型）。defer は、監督の上限を超える受け入れを事後同意へ回す
 * 答え（HIKYAKU_ANSWER_DEFER=1）で、risk の事項は ledger conductor-answer が決定と同時に書くので、子に求めるのは --loses だけ
 */
export function supervisorMessage(unit: string, cycle: string, answer: string, defer: boolean): string {
  // 答えは単一引用符でくくる（closesMessage と同じ理由）
  const input = `'${answer.replace(/'/g, `'\\''`)}'`;
  const lines = [
    "続きに進む前に、この監督の答えを記録してください（答えは書き換えずにそのまま渡す）。",
    `- hikyaku ledger conductor-answer ${unit} ${cycle} --input=${input}${defer ? ' --loses "<退けた安全側の案で失う利点>"' : ""}`,
  ];
  if (defer) {
    lines.push(
      "",
      "この監督の答えは、AI に任せてよい上限を超える受け入れを、最後のビルドの同意ゲート（事後同意）へ回します。",
      "--loses には、退けた安全側の案で失う利点を書いてください。決定と同時に、受け入れたリスクが risk の事項",
      "（ユーザーがマージの前に決める）として記録されます。",
    );
  }
  return [...lines, "", "監督の答え:", answer].join("\n");
}

export interface ResolvedAsk {
  id: string;
  category: AskCategory;
  categoryLabel: string;
  where: string;
  handler: Handler;
  /** 振り分けの根拠。fixed は設定で変えられない種別 */
  source: "default" | "escalate" | "delegate" | "fixed";
  /** profile や設定で無効なら false（その問いは出ない） */
  enabled: boolean;
  /** 監督が答えてよい値の表（自由文で答える問いは null） */
  safe: SafeAnswer | null;
  /** 監督の答えにリスクの申告（--harm か --no-risk）が要りうる問いか */
  declaresRisk: boolean;
}

/**
 * 問いの ID を振り分ける。表に無い ID は「分類できない問い」としてユーザーに上げる
 * （子が規約にない ID を出したとき、監督が推測で答えないようにするため）。
 *
 * approval は、子の手順がそのゲートで止まっているときの、その回の承認の種類（directive の approval）。
 * 渡されたら ASKS の静的な分類より優先する。同意なら escalate / delegate に関わらずユーザーに固定する。
 * そのゲートで止まっているので、profile で無効な問いでも enabled にする
 */
export function resolveAsk(
  id: string,
  conductor: ConductorConfig,
  settings: AskSettings,
  approval?: Approval,
): ResolvedAsk {
  const ask = findAsk(id) ?? { id, category: "unknown" as const, where: "表に無い ID" };
  // 中止と分類できない問いは、子の手順が何を返しても変えない
  const category: AskCategory = approval === undefined || ask.category === "abandon" || ask.category === "unknown" ? ask.category : approval;
  const base = {
    id,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    where: ask.where,
    enabled: approval !== undefined || ask.enabledWhen === undefined ? true : ask.enabledWhen(settings),
    safe: safeAnswerOf(id) ?? null,
    declaresRisk: RISK_DECLARING_ASKS.includes(id),
  };

  if (FIXED_CATEGORIES.includes(category)) {
    return { ...base, handler: "user", source: "fixed" };
  }
  if (conductor.escalate.includes(id)) return { ...base, handler: "user", source: "escalate" };
  if (conductor.delegate.includes(id)) return { ...base, handler: "supervisor", source: "delegate" };
  return { ...base, handler: DEFAULT_HANDLERS[category], source: "default" };
}

export function resolveAllAsks(conductor: ConductorConfig, settings: AskSettings): ResolvedAsk[] {
  return ASK_IDS.map((id) => resolveAsk(id, conductor, settings));
}

// ---------------------------------------------------------------------------
// 子の出力の解析

export type Outcome = "gate" | "done" | "blocked" | "violation" | "error";

export interface ParsedResult {
  outcome: Outcome;
  /** gate の問いの ID */
  id?: string;
  /** done の next */
  next?: string;
  /** ブロックの本文（violation / error では最終出力の末尾） */
  body: string;
  sessionId: string | null;
  costUsd: number | null;
  /** violation / error の理由 */
  reason?: string;
  /** 答えを待つ blocked が指す、ユーザーの答えを待つ事項の ID（本文の行頭の waiting: <id>） */
  waiting?: string[];
  /** セッションを切り替えた blocked が指すステップ（本文の行頭の handover: <step>）。新しいセッションで起動し直す */
  handover?: string;
}

export interface ParseOptions {
  /**
   * 本文の waiting: <id> が、実在する未決のユーザーの事項（question・who=user・when=now）か。
   * 渡さなければ waiting を信じず、従来どおり行き詰まりの報告を検査する
   */
  isWaitingItem?: (id: string) => boolean;
  /**
   * 本文の handover: <step> が、子のセッションが記録した切り替え（step report --result handover）か。
   * 渡さなければ handover を信じず、従来どおり行き詰まりの報告を検査する
   */
  isHandover?: (sessionId: string | null, step: string) => boolean;
  /** 子のセッション ID（parseResultJson が結果から渡す） */
  sessionId?: string | null;
}

/** 行頭の handover: の行 */
const HANDOVER_LINE = /^handover:[ \t]*(\S+)[ \t]*$/m;

/** 行頭の waiting: の行。同じ行の ID だけを読み（改行をまたがない）、カンマか空白で区切った複数の ID を受け付ける */
const WAITING_LINE = /^waiting:[ \t]*([^\n]*?)[ \t]*$/gm;

const BLOCK_PATTERN =
  /^<hikyaku-(gate|done|blocked)((?:\s+[a-z]+="[^"]*")*)\s*>\n?([\s\S]*?)\n?^<\/hikyaku-\1>\s*$/gm;
const ATTRIBUTE_PATTERN = /([a-z]+)="([^"]*)"/g;

/** 最終出力の末尾に置かれたブロックを1つ取り出す */
export function parseFinalText(text: string, options: ParseOptions = {}): Omit<ParsedResult, "sessionId" | "costUsd"> {
  const blocks = [...text.matchAll(BLOCK_PATTERN)];
  const tail = text.trimEnd().slice(-2000);

  if (blocks.length === 0) {
    return { outcome: "violation", body: tail, reason: "gate / done / blocked のブロックがありません" };
  }
  if (blocks.length > 1) {
    return {
      outcome: "violation",
      body: tail,
      reason: `ブロックが ${blocks.length} 個あります（最後に1つだけ置く規約です）`,
    };
  }

  const block = blocks[0] as RegExpMatchArray;
  const end = (block.index ?? 0) + block[0].length;
  if (text.slice(end).trim() !== "") {
    return { outcome: "violation", body: tail, reason: "ブロックの後に出力が続いています" };
  }

  const kind = block[1] as "gate" | "done" | "blocked";
  const attributes = new Map([...(block[2] ?? "").matchAll(ATTRIBUTE_PATTERN)].map((m) => [m[1], m[2]]));
  const body = (block[3] ?? "").trim();

  if (kind === "gate") {
    const id = attributes.get("id");
    if (id === undefined || id === "") {
      return { outcome: "violation", body, reason: "gate に id がありません" };
    }
    return { outcome: "gate", id, body };
  }
  if (kind === "done") return { outcome: "done", next: attributes.get("next") ?? "", body };
  // 答えを待つ blocked（ユーザーに上げる問いを記録して終えた）は行き詰まりではないので検査から外す。
  // 外すのは、指す ID がすべて記録に裏取りできたときだけ（1つでも指す先が無ければ従来どおり検査する）
  const waiting = [...body.matchAll(WAITING_LINE)].flatMap((m) => (m[1] ?? "").split(/[,\s]+/).filter((id) => id !== ""));
  const isWaitingItem = options.isWaitingItem;
  if (waiting.length > 0 && isWaitingItem !== undefined && waiting.every((id) => isWaitingItem(id))) {
    return { outcome: "blocked", body, waiting };
  }
  // セッションの切り替え（G8 の後で、新しいセッションから implement を続ける）も行き詰まりではない。
  // 子のセッションの記録で裏取りできたときだけ検査から外す
  const handover = HANDOVER_LINE.exec(body)?.[1];
  if (handover !== undefined && options.isHandover?.(options.sessionId ?? null, handover) === true) {
    return { outcome: "blocked", body, handover };
  }
  // blocked はユーザーに上げる行き詰まりの報告。欠けていれば violation にして、書き直させるかユーザーに上げる（US-3.4）
  const check = checkEscalation(body);
  if (!check.ok) return { outcome: "violation", body, reason: describeEscalationProblems(check.problems) };
  return { outcome: "blocked", body };
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * claude -p --output-format json の結果を読む。
 *
 * 予算超過やターン上限で終わった場合は result が無いか、途中の出力になる。
 * それを規約違反と混同しないよう、is_error / subtype を先に見る
 */
export function parseResultJson(raw: string, options: ParseOptions = {}): ParsedResult {
  let parsed: unknown = tryJson(raw);
  // 監督は run_in_background の出力ファイルを渡す。標準エラーの警告などが前後に混ざっていれば、
  // 結果の JSON（--output-format json は1行で書く）を末尾の行から探す
  if (parsed === undefined) {
    const line = raw.split("\n").map((entry) => entry.trim()).reverse().find((entry) => entry.startsWith("{") && tryJson(entry) !== undefined);
    parsed = line === undefined ? undefined : tryJson(line);
  }
  // null や配列も JSON としては読めるが、結果オブジェクトではない
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      outcome: "error",
      body: raw.trimEnd().slice(-2000),
      sessionId: null,
      costUsd: null,
      reason: "結果を JSON のオブジェクトとして読めません（--output-format json で起動されていないか、途中で終了しました）",
    };
  }
  const json = parsed as Record<string, unknown>;

  const sessionId = typeof json["session_id"] === "string" ? json["session_id"] : null;
  const costUsd = typeof json["total_cost_usd"] === "number" ? json["total_cost_usd"] : null;
  const result = typeof json["result"] === "string" ? json["result"] : "";
  const subtype = typeof json["subtype"] === "string" ? json["subtype"] : "";

  if (json["is_error"] === true || (subtype !== "" && subtype !== "success")) {
    return {
      outcome: "error",
      body: result.trimEnd().slice(-2000),
      sessionId,
      costUsd,
      // 利用上限への到達などは subtype が success のまま is_error だけが立ち、
      // 理由は result の本文にしか無い。subtype だけでは原因が分からないので本文を添える
      reason: [
        `子セッションがエラーで終了しました（${subtype !== "" && subtype !== "success" ? subtype : "is_error"}）`,
        result.trim().split("\n")[0] ?? "",
      ]
        .filter((part) => part !== "")
        .join(": "),
    };
  }

  return { ...parseFinalText(result, { ...options, sessionId }), sessionId, costUsd };
}

// ---------------------------------------------------------------------------
// 起動コマンドの組み立て

/**
 * 子の権限モード。設定では変えない。
 *
 * auto は、許可ルールに当たらない操作を Claude Code の安全判定にかける。bypassPermissions は
 * 監督の目が届かないところで何でもできる状態を作り、acceptEdits は許可ルールに当たる操作を
 * 判定なしで通す。auto を使えない環境では Claude Code が Manual で起動し、許可ルールに
 * 当たらない操作（git・gh を含む）は拒否されるので、子はコミットも push もできずに止まる
 */
export const CHILD_PERMISSION_MODE = "auto";

/**
 * 子に既定で許可するツール。
 *
 * 許可ルールは安全判定より先に解決され、当たった操作は判定を通らない。そのため、外へ
 * 持ち出せる git（push・fetch）と gh（pr create）は許可せず、すべて判定にかける。
 * 判定は既定で作業ディレクトリと設定済みのリモートだけを信頼するので、origin への push や
 * PR の作成は通り、ほかの宛先への送信は止まりやすい。
 *
 * node は Hikyaku CLI の実行だけを許す。Bash(node:*) にすると node -e で
 * 任意のコマンドを実行でき、他の許可をすべて迂回できる。スキルはパスを
 * 二重引用符でくくって呼ぶので、くくった形とくくらない形の両方を許可する。
 * Hikyaku CLI が内部で呼ぶ git・gh は判定にかからない。
 *
 * 子は .git/hooks を書けて git commit で実行されるので、ツールの許可と判定だけでは
 * 完全には隔離できない
 */
export function defaultAllowedTools(pluginRootPath: string): string[] {
  const cli = `${pluginRootPath}/scripts/hikyaku.mts`;
  return [
    "Read",
    "Write",
    "Edit",
    "Glob",
    "Grep",
    "Agent",
    "Skill",
    `Bash(node ${cli}:*)`,
    `Bash(node "${cli}":*)`,
    "Bash(ls:*)",
    "Bash(cat:*)",
  ];
}

/** POSIX シェルの単一引用符でくくる */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 委任の範囲を決める設定のダイジェスト。
 *
 * 子は Write / Edit を持つので、.hikyaku.config の allowed_tools や delegate を
 * 書き換えられる。launch / parse は起動のたびに設定を読み直すため、書き換えが
 * 次の起動で効くと、ユーザーが合意していない権限や振り分けになる。監督は起動時に
 * ユーザーと合意したときのダイジェストを全呼び出しに渡し、変わっていれば止める。
 *
 * 設定ファイルの内容そのもの（configFiles）も含める。base_branch や [branch] が
 * 変わると、PR の向き先や completed の判定まで変わるため。キーを選んで含めると
 * 追加漏れが起きる。conductor が実行するフェーズは .hikyaku.config を書き換えない
 * ので、正常な流れで止まることはない。profile は cycles.md が正なので別に含める
 */
export function settingsDigest(
  profile: string,
  settings: AskSettings,
  conductor: ConductorConfig,
  configFiles: string[] = [],
): string {
  const canonical = JSON.stringify({
    profile,
    gates: settings.gates,
    reviews: settings.reviews,
    conductor,
    configFiles,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------
// フェーズの PR を conductor ブランチに取り込めるかの検証

export type ChecksStatus = "pass" | "fail" | "pending" | "none";

export interface PrView {
  number: number;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  /** PR の head のコミット。検証したコミットと取り込むコミットを一致させるために返す */
  headRefOid: string;
  statusCheckRollup: unknown[];
  /** まだレビューしていないレビュアー（人・チーム・Copilot などの Bot）への依頼 */
  reviewRequests: unknown[];
  /** PR の全てのレビュー（古い順） */
  reviews: unknown[];
  /**
   * ベースブランチへそのままマージできるか（GitHub の mergeable）。並列のビルドを先に取り込むと、後のビルドの PR は
   * conductor ブランチと衝突しうる。取得していなければ undefined（確かめない）
   */
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** 未解決のレビュースレッド。取得していなければ undefined（確かめない） */
  reviewThreads?: { unresolved: ReviewThread[]; truncated: boolean };
  /**
   * 依頼が残っているかを確かめられない依頼先（GraphQL が使えず REST で読んだとき、設定で依頼する Bot のうち、
   * まだ Bot のレビューが付いていないもの）。レビューが付くまで待つ
   */
  unverifiedRequests?: string[];
}

export interface ReviewThread {
  path: string;
  line: number | null;
  author: string;
  url: string;
}

export interface PrOptions {
  /** 1人以上の承認が必要で、変更の要求が残っていないこと */
  requireApproval: boolean;
  /**
   * CI のチェックが1つも無いとき、失敗にも合格にもせず待つ。PR を作った直後は
   * チェックがまだ登録されていないことがあるため、--wait の最初の猶予のあいだだけ立てる
   */
  awaitChecks?: boolean;
}

export interface PrVerdict {
  /** 取り込んでよいか。base が conductor ブランチで、PR が開いていて、CI が失敗も待機もしていない */
  ok: boolean;
  baseOk: boolean;
  stateOk: boolean;
  /** Draft でないこと */
  readyOk: boolean;
  /** conductor ブランチと衝突している */
  conflicting: boolean;
  /** 不合格の理由が conductor ブランチとの衝突だけ（監督は統合の回に進める） */
  conflictOnly: boolean;
  /** レビューの依頼が残っていないこと */
  requestsOk: boolean;
  /** まだレビューしていないレビュアー */
  requested: string[];
  approval: { required: boolean; ok: boolean; approvedBy: string[]; changesRequestedBy: string[] };
  checks: { status: ChecksStatus; failing: string[]; pending: string[]; total: number };
  /** 未解決のレビュースレッド（レビューの指摘が残っている） */
  threads: { ok: boolean; unresolved: ReviewThread[]; truncated: boolean };
  /** ok でない理由（ユーザーと監督に示す） */
  problems: string[];
  /**
   * 待てば解消しうる問題（CI の実行中、レビューの依頼が残っている）だけで止まっているか。
   * Draft・未解決の指摘・CI の失敗・マージ先の食い違いは、待っても解消しないので含まない
   */
  waiting: boolean;
}

type CheckVerdict = "pass" | "fail" | "pending";

/**
 * gh pr view --json statusCheckRollup の1要素を判定する。
 * CheckRun（Actions など）と StatusContext（外部の CI）で形が違う
 */
function judgeCheck(entry: unknown): { name: string; verdict: CheckVerdict } {
  const item = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
  const text = (key: string): string => (typeof item[key] === "string" ? (item[key] as string).toUpperCase() : "");
  const name = String(item["name"] ?? item["context"] ?? "（名前なし）");

  // 形は __typename で見分ける。無いときだけ、CheckRun に無い state の有無で見分ける
  const typename = item["__typename"];
  if (typename === "StatusContext" || (typename === undefined && "state" in item && !("status" in item))) {
    const state = text("state");
    if (state === "SUCCESS") return { name, verdict: "pass" };
    if (state === "PENDING" || state === "EXPECTED") return { name, verdict: "pending" };
    return { name, verdict: "fail" };
  }
  const status = text("status");
  if (status === "COMPLETED") {
    // 完了していても、成功・中立・スキップ以外（失敗・取り消し・タイムアウトなど）は通っていない
    return { name, verdict: ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(text("conclusion")) ? "pass" : "fail" };
  }
  if (PENDING_CHECK_STATUSES.includes(status)) return { name, verdict: "pending" };
  // 知らない状態を実行中として扱うと、--wait が上限まで待ち続けて本当の原因が見えなくなる
  return { name: `${name}（状態を判定できません: ${status === "" ? "なし" : status}）`, verdict: "fail" };
}

/** CheckRun の status のうち、待てば完了しうるもの */
const PENDING_CHECK_STATUSES = ["QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "PENDING"];

/**
 * PR が conductor ブランチに取り込める状態かを判定する。
 *
 * 取り込みは監督がローカルで git merge して push するので、GitHub のブランチ保護や
 * 必須チェックは通らない。その代わりにここで、PR の向き先と CI を確かめる。
 * CI が1つも無い（paths フィルタで走らない、CI が無いリポジトリなど）ときは、
 * 確かめるものが無いので失敗にしない。ただし none として区別して返す。
 *
 * 承認は既定では不問。requireApproval のときは、1人以上の承認があり、変更の要求が
 * 残っていないことを求める。reviewDecision はブランチ保護で承認が必須のときしか
 * 値が入らないので使わず、レビュアーごとの最新の意見（latestOpinions）から判定する
 */
function reviewerName(entry: unknown): string {
  return reviewerLogin(entry) ?? "（名前なし）";
}

function reviewState(entry: unknown): string {
  const state = (entry as Record<string, unknown> | null)?.["state"];
  return typeof state === "string" ? state.toUpperCase() : "";
}

/**
 * レビュアーごとに、意見（承認・変更の要求・取り下げ）を示した最新のレビューの状態を返す。
 * latestReviews はコメントだけのレビューも最新として数えるので、変更を要求したあとに
 * コメントを返すと要求が消えて見える。GraphQL の latestOpinionatedReviews と同じ考え方で、
 * コメントだけのレビューは意見を上書きしない。取り下げ（DISMISSED）は意見なしに戻す
 */
export function latestOpinions(reviews: unknown[]): Map<string, "APPROVED" | "CHANGES_REQUESTED"> {
  const submittedAt = (entry: unknown): string => {
    const value = (entry as Record<string, unknown> | null)?.["submittedAt"];
    return typeof value === "string" ? value : "";
  };
  // gh は古い順に返すが、念のため提出日時で並べ直す（日時が無いものは元の順のまま）
  const ordered = reviews
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => submittedAt(a.entry).localeCompare(submittedAt(b.entry)) || a.index - b.index)
    .map(({ entry }) => entry);
  const opinions = new Map<string, "APPROVED" | "CHANGES_REQUESTED">();
  for (const entry of ordered) {
    const state = reviewState(entry);
    if (state === "APPROVED" || state === "CHANGES_REQUESTED") opinions.set(reviewerName(entry), state);
    else if (state === "DISMISSED") opinions.delete(reviewerName(entry));
  }
  return opinions;
}

export function judgePr(
  view: PrView,
  conductorBranch: string,
  options: PrOptions = { requireApproval: false },
): PrVerdict {
  const judged = view.statusCheckRollup.map(judgeCheck);
  const failing = judged.filter((check) => check.verdict === "fail").map((check) => check.name);
  const pending = judged.filter((check) => check.verdict === "pending").map((check) => check.name);
  const status: ChecksStatus =
    failing.length > 0 ? "fail" : pending.length > 0 ? "pending" : judged.length === 0 ? "none" : "pass";
  const awaitingChecks = status === "none" && options.awaitChecks === true;

  const baseOk = view.baseRefName === conductorBranch;
  const stateOk = view.state === "OPEN";
  // isDraft が欠けた応答を Ready と読まない（false を明示的に要求する）
  const readyOk = view.isDraft === false;
  const requested = view.reviewRequests.map(reviewerName);
  const requestsOk = requested.length === 0;
  const unverified = view.unverifiedRequests ?? [];
  const opinions = [...latestOpinions(view.reviews)];
  const approvedBy = opinions.filter(([, state]) => state === "APPROVED").map(([name]) => name);
  const changesRequestedBy = opinions.filter(([, state]) => state === "CHANGES_REQUESTED").map(([name]) => name);
  const approvalOk = !options.requireApproval || (approvedBy.length > 0 && changesRequestedBy.length === 0);

  const unresolved = view.reviewThreads?.unresolved ?? [];
  const truncated = view.reviewThreads?.truncated ?? false;
  const threadsOk = unresolved.length === 0 && !truncated;

  // 待てば解消しうるもの（waits）と、ユーザーの対応が要るもの（blocks）に分ける
  const blocks: string[] = [];
  const waits: string[] = [];
  if (!readyOk) blocks.push("PR が Draft です（Ready for Review になっていません）");
  if (!baseOk) {
    blocks.push(`PR のマージ先が conductor ブランチではありません（期待: ${conductorBranch} / 実際: ${view.baseRefName}）`);
  }
  if (!stateOk) blocks.push(`PR が開いていません（${view.state}）`);
  // 衝突は待っても解消しない。監督は成果物を書き換えないので取り込まず、ほかに不合格の理由が無ければ（conflictOnly）
  // そのビルドの子に統合の回で解かせる（#163。統合の回のあとも衝突すればユーザーに上げる）
  const conflicting = view.mergeable === "CONFLICTING";
  if (conflicting) {
    blocks.push("PR が conductor ブランチと衝突しています（先に取り込んだフェーズとの衝突）。取り込みません");
  }
  if (status === "fail") blocks.push(`CI が失敗しています: ${failing.join(", ")}`);
  if (!threadsOk) {
    const where = unresolved.slice(0, 5).map((t) => `${t.path}${t.line === null ? "" : `:${t.line}`}（${t.author}）`);
    blocks.push(
      truncated
        ? "レビュースレッドが多すぎて、未解決かどうかを全て確かめられません"
        : `未解決のレビュースレッドが ${unresolved.length} 件あります: ${where.join(", ")}${unresolved.length > 5 ? " ほか" : ""}`,
    );
  }
  if (options.requireApproval && changesRequestedBy.length > 0) {
    blocks.push(`変更が要求されています: ${changesRequestedBy.join(", ")}`);
  } else if (!approvalOk) {
    // 依頼が残っているあいだは、レビューが付けば承認されうるので待てる。依頼が無いなら待っても付かない
    (requestsOk && unverified.length === 0 ? blocks : waits).push("承認（Approve）がありません");
  }
  if (!requestsOk) waits.push(`レビューの依頼が残っています: ${requested.join(", ")}`);
  if (unverified.length > 0) {
    waits.push(`Bot への依頼が残っているかを REST では確かめられないので、レビューが付くまで待ちます: ${unverified.join(", ")}`);
  }
  if (status === "pending") waits.push(`CI がまだ終わっていません: ${pending.join(", ")}`);
  if (view.mergeable === "UNKNOWN") waits.push("GitHub が衝突の有無をまだ計算しています");
  // 待ち始めの猶予のあいだだけの印なので、待たずに返る（blocks がある）ときは並べない。衝突だけの PR を
  // 「衝突と CI の未登録」の2つの理由に見せ、統合の回に進む判断を誤らせていた
  if (awaitingChecks && blocks.length === 0) waits.push("CI のチェックがまだ登録されていません");
  const problems = [...blocks, ...waits];

  return {
    ok: problems.length === 0,
    waiting: blocks.length === 0 && waits.length > 0,
    conflicting,
    // 不合格の理由が conductor ブランチとの衝突だけ（統合の回に進める）
    conflictOnly: conflicting && problems.length === 1,
    threads: { ok: threadsOk, unresolved, truncated },
    baseOk,
    stateOk,
    readyOk,
    requestsOk,
    requested,
    approval: { required: options.requireApproval, ok: approvalOk, approvedBy, changesRequestedBy },
    checks: { status, failing, pending, total: judged.length },
    problems,
  };
}
