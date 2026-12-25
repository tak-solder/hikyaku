/**
 * G4・G8 の提示の中身（US-12。原則12「ユーザーに見せる量は、限られた時間で読める量に合わせる」）。
 *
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
  TEST_CHANGES_HEADING,
  UNTESTED_HEADING,
} from "./traceability.mts";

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
  boundaries: BoundaryChanges | { error: string };
  undeclaredAreas: { name: string; touched: string[] }[];
  /** 裏取りできなかった（ADR を読めない）とき false */
  verified: boolean;
}

/** G4 に添える全文。contracts は --full が無くても添える（外との契約の変更はユーザーが判断する中身そのもの） */
export interface G4Texts {
  /** contracts.md の本文。無ければ undefined */
  contracts: string | undefined;
  /** --full のときの design-delta.md の本文 */
  delta: string | undefined;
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
  if (!brief.verified) lines.push("! G3 の申告を裏取りできませんでした（このサイクルの ADR を読めない）。G4 は同意です", "");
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
