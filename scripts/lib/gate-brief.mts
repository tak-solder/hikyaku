/**
 * G1・G4・G8 の提示の中身（US-12。原則12「ユーザーに見せる量は、限られた時間で読める量に合わせる」）。
 *
 *   G1  user-stories.md の受け入れ基準のうち、出所がチケットにも回答にも無いもの（AI が補ったもの）と、答えの一部を AI が補ったもの、出所の確かめられない
 *       もの、受け入れ基準の外の「（推測）」「（解釈）」「（補完）」の行を抜き出す（全文の承認に埋もれないように）
 *   G4  design-delta.md・contracts.md とこのサイクルの ADR が触れるパスを [boundaries] と照合し、外との境界の変更
 *       （同意が要る）と内部の境界の変更（確かめる）を分ける。宣言が無ければ従来どおりの提示（design-delta と指摘への対処）。
 *       contracts.md（外との契約の変更）は、ユーザーが判断する中身そのものなので、あれば全文を添える
 *   G8  test-spec.md の「（解釈）」の行・例外（テストで確かめないこと、既存テストの削除や期待値の変更）・どの行にも無い
 *       受け入れ基準と、plan.md の「このビルドで備えない障害・場面」だけを示す
 *
 * 全文は求められたときに --full で出す。G4 の同意の判定（steps/architect.mts）も boundaryChanges を使う。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { cycleAdrs, effectiveBoundaries, overlaps, repositoryFiles, touchedPaths } from "./risk.mts";
import {
  definedCriteria,
  INTERPRETED_MARK,
  ISSUE_CRITERIA_HEADING,
  markdownSection,
  referencedCriteria,
  parseTestSpec,
  GUESSED_PART,
  sourcedStories,
  SUPPLEMENTED,
  TEST_CHANGES_HEADING,
  UNTESTED_HEADING,
  type SourcedCriterion,
} from "./traceability.mts";
import { sectionItems } from "./promotions.mts";

/** 境界のパスと、それに当たった設計の文書のパス */
export interface BoundaryHit {
  boundary: string;
  touched: string[];
}

export interface BoundaryChanges {
  /** [boundaries] を作業ツリーか基準のどちらかで宣言しているか。false なら従来どおりの提示 */
  declared: boolean;
  /** 外との境界の変更（同意が要る） */
  external: BoundaryHit[];
  /** 内部の境界の変更（確かめる） */
  internal: BoundaryHit[];
  /** 作業ツリーだけが宣言していて、基準を1つも読めない（G4 は同意に倒す） */
  unverified: boolean;
  /** 照合した文書（リポジトリからの相対パス） */
  documents: string[];
  notices: string[];
}

export const DESIGN_DELTA = "design-delta.md";
/** 外との契約（API・DB スキーマ・イベント・保存形式など）の変更。変えるサイクルだけが作る */
export const CONTRACTS = "contracts.md";

/**
 * design-delta.md・contracts.md と、このサイクルの ADR が触れるパスを、境界と照合する。迷う形は overlaps のとおり当たる側に倒す。
 * 宣言が無ければ declared: false で、ADR も読まない。ADR の一覧・文書を読めなければ Error
 */
export function boundaryChanges(config: ResolvedConfig, designDirectory: string): BoundaryChanges | Error {
  // G4 の consent・args・notices と gate brief から同じ1回の実行で何度も呼ばれる（git と ADR を読み直さない）
  let byDirectory = boundaryCache.get(config);
  if (byDirectory === undefined) {
    byDirectory = new Map();
    boundaryCache.set(config, byDirectory);
  }
  const cached = byDirectory.get(designDirectory);
  if (cached !== undefined) return cached;
  const result = computeBoundaryChanges(config, designDirectory);
  byDirectory.set(designDirectory, result);
  return result;
}

const boundaryCache = new WeakMap<ResolvedConfig, Map<string, BoundaryChanges | Error>>();

/** 基準の境界を確かめられないときの notices の先頭（G4 の notices が同意の理由として使う） */
export const UNVERIFIED_NOTICE = "基準の [boundaries] を確かめられないので、G4 を同意にしています";

function computeBoundaryChanges(config: ResolvedConfig, designDirectory: string): BoundaryChanges | Error {
  const boundaries = effectiveBoundaries(config);
  const declared = boundaries.external.length > 0 || boundaries.internal.length > 0 || boundaries.unverified;
  if (!declared) return { declared, external: [], internal: [], unverified: false, documents: [], notices: [] };

  const read = designTouchedPaths(config, designDirectory);
  if (read instanceof Error) return read;
  const notices: string[] = [];
  const delta = join(designDirectory, DESIGN_DELTA);
  if (!existsSync(delta)) notices.push(`${DESIGN_DELTA} がまだありません（${relative(config.repoRoot, delta)}）`);
  if (boundaries.unverified) notices.push(`${UNVERIFIED_NOTICE}: ${boundaries.reasons.join(" / ")}`);

  const files = repositoryFiles(config);
  const hits = (paths: string[]): BoundaryHit[] =>
    paths
      .map((boundary) => ({ boundary, touched: read.touched.filter((path) => overlaps(boundary, path, files)) }))
      .filter((hit) => hit.touched.length > 0);
  return {
    declared,
    external: hits(boundaries.external),
    internal: hits(boundaries.internal),
    unverified: boundaries.unverified,
    documents: read.documents.map((path) => relative(config.repoRoot, path)),
    notices,
  };
}

/**
 * design-delta.md・contracts.md とこのサイクルの ADR が触れるパス（touchedPaths）。G4 の境界の照合と、G3 の申告の
 * 裏取り（steps/architect.mts）が同じ文書の集合で判定するよう、ここだけで集める。contracts.md を外すと、外との契約の
 * 変更が境界の照合から漏れ、G4 が同意にならない。ADR の一覧・文書を読めなければ Error
 */
export function designTouchedPaths(config: ResolvedConfig, designDirectory: string): { documents: string[]; touched: string[] } | Error {
  let adrs: string[];
  try {
    adrs = cycleAdrs(config);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const documents: string[] = [];
  const touched: string[] = [];
  const designDocuments = [DESIGN_DELTA, CONTRACTS].map((name) => join(designDirectory, name));
  for (const path of [...designDocuments, ...adrs.map((adr) => join(config.repoRoot, adr))]) {
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      return new Error(`${path} を読めません: ${error instanceof Error ? error.message : String(error)}`);
    }
    documents.push(path);
    for (const entry of touchedPaths(text)) if (!touched.includes(entry)) touched.push(entry);
  }
  return { documents, touched };
}

/** G4 の提示。境界の変更と、G3 の申告の裏取り（G4 の args の undeclaredAreas / verified） */
export interface G4Brief {
  /** 運用する人の行動を変えること（あれば G4 は同意） */
  operations: string[];
  /** ユーザーに尋ねていない、残る危険（あれば G4 は同意） */
  risks?: string[];
  boundaries: BoundaryChanges | { error: string };
  undeclaredAreas: { name: string; touched: string[] }[];
  /** 裏取りできなかった（ADR を読めない）とき false */
  verified: boolean;
}

/** G4 に添える全文。contracts は --full が無くても添える（外との契約の変更はユーザーが判断する中身そのもの） */
export interface G4Texts {
  /** contracts.md の本文。無ければ undefined */
  contracts: string | undefined;
  /** 契約ごとの要点（通し実行。書いた本人が提示するので、全文の代わりに添える） */
  outline?: { path: string; items: string[] };
  /** --full のときの design-delta.md の本文 */
  delta: string | undefined;
}

/** design-delta.md の、運用する人の行動を変えることの節（テンプレートは skills/architect/references/templates.md） */
export const OPERATIONS_HEADING = "運用する人の行動を変えること";

/** 設計が運用する人の行動を変えること（定期の再起動・更新の手順・戻せなくなる点など）。無ければ空 */
export function operationChanges(designDirectory: string): string[] {
  return sectionItems(readIfExists(join(designDirectory, DESIGN_DELTA)) ?? "", OPERATIONS_HEADING)
    .filter((item) => !/^(なし|無し|該当なし)[。.]?$/.test(item) && !/^（[^（）]*）$/.test(item));
}

/** design-delta.md の、受け入れる危険の節（形は通し実行の手順書の雛形と組） */
export const ACCEPTED_RISKS_HEADING = "受け入れる危険";
const RESIDUAL_RISK = /残る(危険|リスク)|受け入れる(危険|リスク)/;

/**
 * 設計に書いた残る危険のうち、ユーザーの答え（`Q6` など）を指していないもの。設計に書いただけの危険は、あとの段のレビューと実装に
 * 「合意済み」と読まれて、誰にも尋ねられないまま残る。節の項目と、ほかの節で「残る危険」と書いた行を拾う
 */
export function unaskedRisks(designDirectory: string): string[] {
  const text = readIfExists(join(designDirectory, DESIGN_DELTA)) ?? "";
  const listed = sectionItems(text, ACCEPTED_RISKS_HEADING).filter((item) => !/^(なし|無し|該当なし)[。.]?$/.test(item) && !/^（[^（）]*）$/.test(item));
  const inline = text.split("\n").filter((line) => RESIDUAL_RISK.test(line) && !/^#/.test(line)).map((line) => line.trim().replace(/^[-*]\s+/, ""));
  return [...new Set([...listed, ...inline])].filter((item) => !/Q\d+/.test(item));
}

export interface G1Brief {
  /** user-stories.md があるか */
  stories: boolean;
  /** AI が補った受け入れ基準 */
  supplemented: SourcedCriterion[];
  /** 答えのある基準のうち、AI が補った部分（part）。guessed は書いた本人の申告、unanswered は答えに無い数字をスクリプトが拾ったもの */
  partial: (SourcedCriterion & { part: string })[];
  /** 出所が書かれていない、または指す質問が questions.md に無い・未回答の受け入れ基準 */
  unsourced: (SourcedCriterion & { problem: string })[];
  /** 受け入れ基準の外で、補ったと印を付けた行 */
  marked: string[];
}

/** questions.md の、回答のある質問の番号（Q1 など）と、その問いと答えの全文 */
function answeredQuestions(source: string): Map<string, string> {
  const sections = new Map<string, string[]>();
  const answered = new Set<string>();
  let current: string | undefined;
  for (const line of source.split("\n")) {
    const heading = /^#{2,4}\s+(Q\d+)\b/.exec(line);
    if (heading) current = heading[1] as string;
    if (current === undefined) continue;
    sections.set(current, [...(sections.get(current) ?? []), line]);
    const answer = /^\*\*回答\*\*\s*[:：]\s*(.*)$/.exec(line.trim());
    if (answer && (answer[1] as string).trim() !== "" && !/^（?未回答/.test((answer[1] as string).trim())) answered.add(current);
  }
  return new Map([...sections].filter(([id]) => answered.has(id)).map(([id, lines]) => [id, lines.join("\n")]));
}

/** 文の中の数字（値として読めるもの）。番号・識別子と、「1つ」「1件」のような数え方は除く */
function valuesIn(text: string): string[] {
  const plain = text.normalize("NFKC")
    .replace(/`[^`]*[A-Za-z][^`]*`/g, " ")
    .replace(/US-\d+\.\d+|\bQ\d+\b/g, " ")
    .replace(/(?<=\d),(?=\d{3})/g, "");
  return [...plain.matchAll(/\d+(?:\.\d+)?(?!\d|\.\d|つ)/g)]
    .filter((match) => !(match[0] === "1" && /^[件回個人行語度]/.test(plain.slice((match.index ?? 0) + 1))))
    .map((match) => match[0]);
}

/**
 * 出所が問いの番号だけの基準にあって、その問いにも答えにも無い数字。上限・下限のような値を AI が決めたのに、ユーザーの答えのように
 * 読める基準を拾う。ユーザーが基準の文面ごと認めた問い（基準の番号を挙げ、直しの内容を書いていないもの）を指すなら、確かめない
 */
function unansweredValues(criterion: SourcedCriterion, cited: string[], answered: Map<string, string>): string[] {
  const texts = cited.map((id) => answered.get(id) ?? "");
  const id = criterion.id.replace(".", "\\.");
  if (texts.some((text) => new RegExp(`${id}(?!\\d|\\s*[:：])`).test(text))) return [];
  const known = new Set(texts.flatMap((text) => valuesIn(text)));
  return [...new Set(valuesIn(criterion.text))].filter((value) => !known.has(value));
}

export function g1Brief(planningDirectory: string): G1Brief {
  const source = readIfExists(join(planningDirectory, "user-stories.md"));
  const answered = answeredQuestions(readIfExists(join(planningDirectory, "questions.md")) ?? "");
  const { criteria, marked } = sourcedStories(source ?? "");
  const brief: G1Brief = { stories: source !== undefined, supplemented: [], partial: [], unsourced: [], marked };
  for (const criterion of criteria) {
    if (criterion.source === undefined) {
      brief.unsourced.push({ ...criterion, problem: "出所が書かれていない" });
      continue;
    }
    const guessed = GUESSED_PART.exec(criterion.source)?.[1];
    const cited = [...new Set(criterion.source.match(/Q\d+/g) ?? [])];
    if (guessed === undefined && (criterion.source.includes(SUPPLEMENTED) || /推測|解釈/.test(criterion.source))) {
      brief.supplemented.push(criterion);
      continue;
    }
    const missing = cited.filter((id) => !answered.has(id));
    if (missing.length > 0) brief.unsourced.push({ ...criterion, problem: `${missing.join(", ")} の回答が questions.md に無い` });
    if (guessed !== undefined) {
      brief.partial.push({ ...criterion, part: `推測: ${guessed}` });
      continue;
    }
    // チケットの本文は手元に無いので、問いの番号だけを出所にした基準に限る
    if (missing.length > 0 || cited.length === 0 || criterion.source.replace(/Q\d+|[\s,、・/]/g, "") !== "") continue;
    const values = unansweredValues(criterion, cited, answered);
    if (values.length > 0) brief.partial.push({ ...criterion, part: `${values.join(", ")} が ${cited.join(", ")} の問いにも答えにも無い` });
  }
  return brief;
}

export function renderG1Brief(brief: G1Brief, full: string | undefined): string {
  const lines: string[] = ["# G1 の提示", ""];
  if (!brief.stories) return [...lines, "user-stories.md がまだありません"].join("\n");
  const list = (title: string, items: string[]) => lines.push(`## ${title}`, "", items.length === 0 ? "なし" : items.map((item) => `- ${item}`).join("\n"), "");
  list("AI が補った受け入れ基準（チケットにも回答にも無い）", brief.supplemented.map((item) => `${item.id}: ${item.text}`));
  list("答えに含まれない部分を AI が補った受け入れ基準（その部分を確かめる）", brief.partial.map((item) => `${item.id}: ${item.text}（${item.part}）`));
  list("出所を確かめられない受け入れ基準（補ったものとして確かめる）", brief.unsourced.map((item) => `${item.id}: ${item.text}（${item.problem}）`));
  list("受け入れ基準の外で補ったこと", brief.marked);
  if (full !== undefined) lines.push("---", "", "# user-stories.md（全文）", "", full);
  return lines.join("\n").trimEnd();
}

/** contracts.md の、契約（## の見出し）ごとの互換性と移行の段階。形は通し実行の手順書の雛形と組。読めない契約は名前だけを出す */
export function contractsOutline(contracts: string): string[] {
  const items: string[] = [];
  for (const line of contracts.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) items.push(heading[1] as string);
    const detail = /^\s*[-*]\s+\*\*(互換性|移行の段階)\*\*\s*[:：]\s*(.+)$/.exec(line);
    if (detail !== null && items.length > 0) items[items.length - 1] += ` / ${detail[1]}: ${(detail[2] as string).trim()}`;
  }
  return items;
}

export function renderG4Brief(brief: G4Brief, texts: G4Texts): string {
  const lines: string[] = ["# G4 の提示", ""];
  const boundaries = brief.boundaries;
  if ("error" in boundaries) {
    lines.push(`! 境界を照合できませんでした（承認の種類は directive の approval に従ってください）: ${boundaries.error}`, "");
  } else if (!boundaries.declared) {
    lines.push("[boundaries] の宣言が無いので、従来どおり design-delta.md と doc-reviewer の指摘への対処を提示してください。", "");
  } else {
    lines.push("## 外との境界の変更（同意が要る）", "");
    if (boundaries.external.length === 0) lines.push("なし");
    for (const hit of boundaries.external) lines.push(`- ${hit.boundary}: ${hit.touched.join(", ")}`);
    lines.push("", "## 内部の境界の変更（確かめる）", "");
    if (boundaries.internal.length === 0) lines.push("なし");
    for (const hit of boundaries.internal) lines.push(`- ${hit.boundary}: ${hit.touched.join(", ")}`);
    lines.push("");
    if (boundaries.documents.length > 0) lines.push(`照合した文書: ${boundaries.documents.join(", ")}`, "");
    // unverified のときは、notices に同意にした理由が入っている
    for (const notice of boundaries.notices) lines.push(`! ${notice}`);
    if (boundaries.notices.length > 0) lines.push("");
  }
  if (brief.undeclaredAreas.length > 0) {
    lines.push("## G3 の申告に無い重い領域（同意が要る）", "");
    for (const area of brief.undeclaredAreas) lines.push(`- ${area.name}: ${area.touched.join(", ")}`);
    lines.push("");
  }
  if (brief.operations.length > 0) lines.push(`## ${OPERATIONS_HEADING}（同意が要る）`, "", ...brief.operations.map((item) => `- ${item}`), "");
  if (brief.risks !== undefined && brief.risks.length > 0) lines.push("## 残る危険（受け入れるかをユーザーが決める。同意が要る）", "", ...brief.risks.map((item) => `- ${item}`), "");
  if (!brief.verified) lines.push("! G3 の申告を裏取りできませんでした（このサイクルの ADR を読めない）。G4 は同意です", "");
  if (texts.outline !== undefined) {
    lines.push(`## 外との契約の変更（全文: ${texts.outline.path}。ユーザーにファイルで渡す）`, "", ...texts.outline.items.map((item) => `- ${item}`), "");
  }
  if (texts.contracts !== undefined) lines.push("---", "", `# ${CONTRACTS}（外との契約の変更。全文）`, "", texts.contracts.trimEnd(), "");
  if (texts.delta !== undefined) lines.push("---", "", `# ${DESIGN_DELTA}（全文）`, "", texts.delta);
  return lines.join("\n").trimEnd();
}

/** plan.md の、備えないと決めた障害・場面の節（テンプレートは skills/builder/references/templates.md） */
export const NOT_COVERED_HEADING = "このビルドで備えない障害・場面";

export interface G8Brief {
  /** test-spec.md があるか（スキップしたビルドでは false。そのときは plan.md を提示する） */
  testSpec: boolean;
  /** 「（解釈）」の印が付いた行 */
  interpreted: string[];
  /** テストで確かめないこと */
  untested: string[];
  /** 既存テストの削除・スキップ・期待値の変更 */
  testChanges: string[];
  /** plan.md の「このビルドで備えない障害・場面」の節。無ければ undefined */
  notCovered: string | undefined;
  /**
   * issue.md の「対応する受け入れ基準」のうち、test-spec.md のどの行（確かめないことを含む）にも無いもの。
   * 追跡できない（番号付きの基準が無い・節が無い・test-spec が無い）ときは undefined
   */
  uncovered: string[] | undefined;
  /** 追跡できないときの issue.md の受け入れ基準の節（網羅性を確かめる材料を消さない） */
  criteriaSection: string | undefined;
}

export function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function g8Brief(cycleDirectory: string, buildDirectory: string): G8Brief {
  const source = readIfExists(join(buildDirectory, "test-spec.md"));
  const plan = readIfExists(join(buildDirectory, "plan.md")) ?? "";
  const issue = readIfExists(join(buildDirectory, "issue.md")) ?? "";
  const stories = readIfExists(join(cycleDirectory, "planning", "user-stories.md")) ?? "";
  const spec = parseTestSpec(source ?? "");
  const defined = definedCriteria(stories);
  const referenced = referencedCriteria(issue);
  // 節があっても番号が1つも無ければ追跡できない（「未対応なし」と示して基準を隠さない）
  const trackable = source !== undefined && defined.length > 0 && referenced !== undefined && referenced.length > 0;
  const covered = new Set([...spec.checks, ...spec.untested].flatMap((check) => check.criteria));
  return {
    testSpec: source !== undefined,
    interpreted: spec.checks.filter((check) => check.interpreted).map((check) => check.text),
    untested: spec.untested.map((check) => check.text),
    testChanges: spec.testChanges,
    notCovered: markdownSection(plan, NOT_COVERED_HEADING),
    uncovered: trackable ? [...new Set(referenced)].filter((id) => !covered.has(id)) : undefined,
    criteriaSection: trackable ? undefined : (markdownSection(issue, "受け入れ基準") ?? markdownSection(issue, ISSUE_CRITERIA_HEADING)),
  };
}

export function renderG8Brief(brief: G8Brief, full: { plan: string | undefined; testSpec: string | undefined } | undefined): string {
  const lines: string[] = ["# G8 の提示", ""];
  const list = (title: string, items: string[]) => {
    lines.push(`## ${title}`, "", items.length === 0 ? "なし" : items.map((item) => `- ${item}`).join("\n"), "");
  };
  if (!brief.testSpec) {
    lines.push("test-spec.md がありません（スキップ）。plan.md を提示してください。", "");
  } else {
    list(`解釈で決めた振る舞い（${INTERPRETED_MARK}の印）`, brief.interpreted);
    list(UNTESTED_HEADING, brief.untested);
    list(TEST_CHANGES_HEADING, brief.testChanges);
    if (brief.uncovered !== undefined) list("test-spec.md のどの行にも無い受け入れ基準", brief.uncovered);
  }
  lines.push(`## ${NOT_COVERED_HEADING}`, "", brief.notCovered ?? "（plan.md に節がありません）", "");
  if (brief.uncovered === undefined && brief.criteriaSection !== undefined) {
    lines.push("## 受け入れ基準（番号で追跡できないので、そのまま示します）", "", brief.criteriaSection, "");
  }
  if (full !== undefined) {
    lines.push("---", "", "# plan.md（全文）", "", full.plan ?? "（plan.md がありません）", "");
    lines.push("# test-spec.md（全文）", "", full.testSpec ?? "（test-spec.md がありません）");
  }
  return lines.join("\n").trimEnd();
}
