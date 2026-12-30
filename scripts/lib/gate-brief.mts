/**
 * G1・G4 の提示の中身（US-12。原則12「ユーザーに見せる量は、限られた時間で読める量に合わせる」）。
 *
 *   G1  user-stories.md の受け入れ基準のうち、出所がチケットにも回答にも無いもの（AI が補ったもの）と、答えの一部を AI が補ったもの、出所の確かめられない
 *       もの、受け入れ基準の外の「（推測）」「（解釈）」「（補完）」の行を抜き出す（全文の承認に埋もれないように）
 *   G4  design-delta.md・contracts.md とこのサイクルの ADR が触れるパスを [boundaries] と照合し、外との境界の変更
 *       （同意が要る）と内部の境界の変更（確かめる）を分ける。contracts.md（外との契約の変更）は、ユーザーが判断する
 *       中身そのものなので、契約ごとの要点を添える
 *
 * 全文は求められたときに --full で出す。G4 の同意の判定（steps/design-consent.mts）も boundaryChanges を使う。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { cycleAdrs, effectiveBoundaries, overlaps, repositoryFiles, touchedPaths } from "./risk.mts";
import { GUESSED_PART, sourcedStories, SUPPLEMENTED, type SourcedCriterion } from "./traceability.mts";
import { fenceMask, isNone } from "./markdown.mts";
import { entryText, headingMatches, sectionEntries, type SectionEntry } from "./promotions.mts";
import { parseQuestions } from "./question-answers.mts";

/** 境界のパスと、それに当たった設計の文書のパス */
interface BoundaryHit {
  boundary: string;
  touched: string[];
}

export interface BoundaryChanges {
  /** [boundaries] を作業ツリーか基準のどちらかで宣言しているか */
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
const UNVERIFIED_NOTICE = "基準の [boundaries] を確かめられないので、G4 を同意にしています";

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
 * design-delta.md・contracts.md とこのサイクルの ADR が触れるパス（touchedPaths）。G4 の境界の照合と、design の申告の
 * 裏取り（steps/design-consent.mts）が同じ文書の集合で判定するよう、ここだけで集める。contracts.md を外すと、外との契約の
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

/** G4 の提示。境界の変更と、design の申告（--harm / --paths）の裏取り（undeclaredAreas / verified） */
export interface G4Brief {
  /** 運用する人の行動を変えること（あれば G4 は同意） */
  operations: string[];
  /** ユーザーに尋ねていない、残る危険（あれば G4 は同意） */
  risks?: string[];
  /** ユーザーに尋ねていない、ADR に残す判断（あれば G4 は同意） */
  decisions?: string[];
  /** いつ・誰が確かめるかをユーザーに尋ねていない、ビルドの中では確かめられない基準（あれば G4 は同意） */
  verifications?: string[];
  boundaries: BoundaryChanges | { error: string };
  undeclaredAreas: { name: string; touched: string[] }[];
  /** 裏取りできなかった（ADR を読めない）とき false */
  verified: boolean;
}

/** G4 に添える全文。contracts は --full が無くても添える（外との契約の変更はユーザーが判断する中身そのもの） */
interface G4Texts {
  /** contracts.md の本文。無ければ undefined */
  contracts: string | undefined;
  /** 契約ごとの要点（書いた本人が提示するので、全文の代わりに添える） */
  outline?: { path: string; items: string[] };
  /** --full のときの design-delta.md の本文 */
  delta: string | undefined;
}

/** design-delta.md の、運用する人の行動を変えることの節（形は skills/cycle/references/design.md の雛形と組） */
const OPERATIONS_HEADING = "運用する人の行動を変えること";

/** 節の項目に数えないもの。「なし」とだけ書いた項目と、雛形の説明の括弧書きだけの行 */
function isBlankItem(entry: SectionEntry): boolean {
  return entry.children.length === 0 && (isNone(entry.text) || /^（[^（）]*）$/.test(entry.text));
}

/** design-delta.md の節の項目（「なし」と括弧書きだけの行を除く）と、節の中の行 */
function designEntries(text: string, heading: string): { entries: SectionEntry[]; lines: Set<number> } {
  const { entries, lines } = sectionEntries(text, heading);
  return { entries: entries.filter((entry) => !isBlankItem(entry)), lines };
}

/** 設計が運用する人の行動を変えること（定期の再起動・更新の手順・戻せなくなる点など）。無ければ空 */
export function operationChanges(designDirectory: string): string[] {
  return designEntries(readIfExists(join(designDirectory, DESIGN_DELTA)) ?? "", OPERATIONS_HEADING).entries.map(entryText);
}

/** 問いの番号（`Q6`）。前後が英数字のもの（`2026Q4`・`FAQ3`）は番号ではない */
const QUESTION_REFERENCE = /(?<![A-Za-z0-9])Q\d+(?![A-Za-z0-9])/g;

/** 設計の文書があるサイクルの、答えのある問いの番号（設計の文書は `<cycle>/design/`、問いは `<cycle>/planning/questions.md`） */
function answeredIn(designDirectory: string): Set<string> {
  return new Set(parseQuestions(readIfExists(join(dirname(designDirectory), "planning", "questions.md")) ?? "").map((question) => question.id));
}

/**
 * 文がユーザーの答えを指しているか。問いの番号を1つ以上挙げ、そのすべてに questions.md の答えがあるときだけ指しているとする
 * （番号を書いただけで、尋ねたことにしない）。missing は、答えの無い番号
 */
function cites(text: string, answered: Set<string>): { asked: boolean; missing: string[] } {
  const cited = [...new Set(text.match(QUESTION_REFERENCE) ?? [])];
  const missing = cited.filter((id) => !answered.has(id));
  return { asked: cited.length > 0 && missing.length === 0, missing };
}

/** 尋ねていない項目の表示。答えの無い番号を挙げていれば、その旨を添える */
function unaskedLabel(text: string, answered: Set<string>): string {
  const { missing } = cites(text, answered);
  return missing.length === 0 ? text : `${text}（${missing.join(", ")} の回答が questions.md に無い）`;
}

/** 項目の木の、根から葉までのどの道にも、答えを指す項目があるか（親が指していれば子も、子がすべて指していれば親も尋ねた扱い） */
function askedThroughout(entry: SectionEntry, answered: Set<string>): boolean {
  if (cites(entry.text, answered).asked) return true;
  return entry.children.length > 0 && entry.children.every((child) => askedThroughout(child, answered));
}

/** design-delta.md の、受け入れる危険の節（形は skills/cycle/references/design.md の雛形と組） */
const ACCEPTED_RISKS_HEADING = "受け入れる危険";
const RESIDUAL_RISK = /残る(危険|リスク)|受け入れる(危険|リスク)/;

/**
 * 設計に書いた残る危険のうち、ユーザーの答え（`Q6` など）を指していないもの。設計に書いただけの危険は、あとの段のレビューと実装に
 * 「合意済み」と読まれて、誰にも尋ねられないまま残る。節の項目と、ほかの節で「残る危険」と書いた行を拾う
 */
export function unaskedRisks(designDirectory: string): string[] {
  const text = readIfExists(join(designDirectory, DESIGN_DELTA)) ?? "";
  const answered = answeredIn(designDirectory);
  const { entries, lines } = designEntries(text, ACCEPTED_RISKS_HEADING);
  const listed = entries.filter((entry) => !askedThroughout(entry, answered)).map(entryText);
  // 節の中の行は、項目として読んでいる（入れ子の子が答えを指す項目を、行だけを見て尋ねていない扱いにしない）
  const inline = text.split(/\r?\n/)
    .filter((line, index) => !lines.has(index) && RESIDUAL_RISK.test(line) && !/^#/.test(line))
    .map((line) => line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, ""))
    .filter((line) => !cites(line, answered).asked);
  return [...new Set([...listed, ...inline])].map((item) => unaskedLabel(item, answered));
}

/** design-delta.md の、ビルドの中では確かめられない基準の節（形は skills/cycle/references/design.md の雛形と組） */
export const UNVERIFIABLE_HEADING = "ビルドの中では確かめられない基準";
/** design-delta.md の、ビルドのあいだのインターフェースの節。基準を持たないビルドの突き合わせ先（同じ雛形と、through-build.mts の planBuilds と組） */
export const INTERFACE_HEADING = "インターフェース";
const CRITERION_ID = /(?:US|P)-\d+\.\d+/g;

/**
 * design-delta.md の節に、中身（「なし」と括弧書きだけの行・小見出しを除く。コードブロックは中身に数える）があるか。
 * 型やスキーマをコードブロックだけで書いた節を、空と読まない
 */
export function hasSectionBody(design: string, heading: string): boolean {
  const lines = design.split(/\r?\n/);
  const mask = fenceMask(lines);
  let level: number | undefined;
  return lines.some((raw, index) => {
    if (mask[index] === true) return level !== undefined && raw.trim() !== "" && !/^\s*(`{3,}|~{3,})/.test(raw);
    const head = /^ {0,3}(#{1,6})\s+(.*)$/.exec(raw.trimEnd());
    if (head) {
      const depth = (head[1] as string).length;
      if (headingMatches(head[2] as string, heading)) level = depth;
      else if (level !== undefined && depth <= level) level = undefined;
      return false;
    }
    const text = raw.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "");
    return level !== undefined && text !== "" && !isNone(text) && !/^（[^（）]*）$/.test(text);
  });
}

/**
 * 設計が「ビルドの中では確かめられない」と挙げた基準（外部のサービスの実際の出力でしか確かめられないものなど）の番号。
 * 作業役は未確認と記録し、レビューは未達に数えない（ビルドの中で止まっても、確かめる手段が無いため。#196）
 */
export function unverifiableIds(design: string): string[] {
  // 項目の先頭に並べた番号だけ（`US-3.2, US-3.3: …`）。説明の中で触れただけの基準を、未達から外さない
  const leading = (text: string): string[] => (/^\**((?:US|P)-\d+\.\d+(?:\s*[,、・]\s*(?:US|P)-\d+\.\d+)*)/.exec(text)?.[1] ?? "").match(CRITERION_ID) ?? [];
  return [...new Set(designEntries(design, UNVERIFIABLE_HEADING).entries.flatMap((entry) => leading(entry.text)))];
}

/**
 * 挙げた基準のうち、いつ・誰が確かめるかを、ユーザーの答え（`Q7` など）が指していないもの。ビルドの中で確かめないと決めるのは
 * 要件の確かめ方を変えることなので、G4 までにユーザーが決める
 */
export function unaskedVerifications(designDirectory: string): string[] {
  const answered = answeredIn(designDirectory);
  return designEntries(readIfExists(join(designDirectory, DESIGN_DELTA)) ?? "", UNVERIFIABLE_HEADING).entries
    .filter((entry) => !askedThroughout(entry, answered))
    .map((entry) => unaskedLabel(entryText(entry), answered));
}

/** design-delta.md の、決めたことの節（形は skills/cycle/references/design.md の雛形と組） */
const DECISIONS_HEADING = "決めたこと";

/** 行頭の印。箇条書きの記号と太字は読み飛ばす（`- ADR: …`・`  - **ADR**: …`・`1. ADR: …`） */
const LIST_MARK = /^(?:[-*+]|\d+[.)])\s+/;
const ADR_MARK = /^(?:(?:[-*+]|\d+[.)])\s+)?\**ADR\**\s*[:：]\s*/;

/**
 * 設計で行頭に `ADR:` と付けた判断のうち、ユーザーの答え（`Q3` など）を指していないもの。ADR に残す判断は、実装のあとの G10 で
 * 初めて示すと、退けたときに実装からやり直しになるので、実装の前に示す。
 * 「決めたこと」の節の中は、小見出しの下も入れ子の箇条書きも読む（書き方の違いで、止まるべき回を通さない）。
 * 行頭の印だけを見る（「ADR にはしない」「ADR … に従う」のような、ADR に触れただけの行で止めない）
 */
export function unaskedDecisions(designDirectory: string): string[] {
  const items: string[] = [];
  const answered = answeredIn(designDirectory);
  const lines = (readIfExists(join(designDirectory, DESIGN_DELTA)) ?? "").split(/\r?\n/);
  const mask = fenceMask(lines);
  let level: number | undefined;
  lines.forEach((raw, index) => {
    if (mask[index] === true) return;
    const head = /^(#{1,6})\s+(.*)$/.exec(raw.trimEnd());
    if (head) {
      const depth = (head[1] as string).length;
      if (headingMatches(head[2] as string, DECISIONS_HEADING)) level = depth;
      else if (level !== undefined && depth <= level) level = undefined;
      return;
    }
    if (level === undefined) return;
    const line = raw.trim();
    if (ADR_MARK.test(line) && !cites(line, answered).asked) items.push(unaskedLabel(line.replace(LIST_MARK, ""), answered));
  });
  return items;
}

interface G1Brief {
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

/** questions.md の、回答のある質問の番号（Q1 など）と、その問いと答えの全文。読み方は parseQuestions が正 */
function answeredQuestions(source: string): Map<string, string> {
  return new Map(parseQuestions(source).map((question) => [question.id, question.text]));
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
    const cited = [...new Set(criterion.source.match(QUESTION_REFERENCE) ?? [])];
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

/** contracts.md の、契約（## の見出し）ごとの互換性と移行の段階。形は skills/cycle/references/design.md の雛形と組。読めない契約は名前だけを出す */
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
    lines.push("[boundaries] の宣言が無いので、境界は照合していません。", "");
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
    lines.push("## 設計の申告（--paths）に無い重い領域（同意が要る）", "");
    for (const area of brief.undeclaredAreas) lines.push(`- ${area.name}: ${area.touched.join(", ")}`);
    lines.push("");
  }
  if (brief.operations.length > 0) lines.push(`## ${OPERATIONS_HEADING}（同意が要る）`, "", ...brief.operations.map((item) => `- ${item}`), "");
  if (brief.risks !== undefined && brief.risks.length > 0) lines.push("## 残る危険（受け入れるかをユーザーが決める。同意が要る）", "", ...brief.risks.map((item) => `- ${item}`), "");
  if (brief.decisions !== undefined && brief.decisions.length > 0) lines.push("## ADR に残す判断（採るかをユーザーが決める。同意が要る）", "", ...brief.decisions.map((item) => `- ${item}`), "");
  if (brief.verifications !== undefined && brief.verifications.length > 0) lines.push(`## ${UNVERIFIABLE_HEADING}（いつ・誰が確かめるかをユーザーが決める。同意が要る）`, "", ...brief.verifications.map((item) => `- ${item}`), "");
  if (!brief.verified) lines.push("! 設計の申告を裏取りできませんでした（このサイクルの ADR を読めない）。G4 は同意です", "");
  if (texts.outline !== undefined) {
    lines.push(`## 外との契約の変更（全文: ${texts.outline.path}。ユーザーにファイルで渡す）`, "", ...texts.outline.items.map((item) => `- ${item}`), "");
  }
  if (texts.contracts !== undefined) lines.push("---", "", `# ${CONTRACTS}（外との契約の変更。全文）`, "", texts.contracts.trimEnd(), "");
  if (texts.delta !== undefined) lines.push("---", "", `# ${DESIGN_DELTA}（全文）`, "", texts.delta);
  return lines.join("\n").trimEnd();
}

export function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}
