/**
 * 設計に、ユーザーの同意（G4）が要るかの判定。
 *
 * 同意になるのは、外との境界に触れる・ユーザーに尋ねていない残る危険がある・運用する人の行動を変える・
 * ユーザーに尋ねていない ADR に残す判断がある・いつ誰が確かめるかを尋ねていない、ビルドの中では確かめられない基準がある・
 * AI に任せてよい害の上限（[app]）を超える、のどれか。AI の申告（design の done の --harm / --paths）は、
 * ユーザーに上げる向きにだけ効く（ADR approval-kind-in-step-definitions・risk-ceiling-table）。
 * 同意を後へ回す経路は無い。
 */

import { boundaryChanges, designTouchedPaths, operationChanges, unaskedDecisions, unaskedRisks, unaskedVerifications, type BoundaryChanges } from "../gate-brief.mts";
import type { ProgressEvent } from "../progress.mts";
import { ceilingOf, effectiveDeclaration, exceeds, heavyAreasHit, overlaps, repositoryFiles, type Harm } from "../risk.mts";
import type { ResolvedConfig } from "../config.mts";

/** 判定に要るもの。directory は設計の文書（design-delta.md・contracts.md）の置き場 */
export interface DesignContext {
  config: ResolvedConfig;
  directory: string;
  /** その回の最後の design の done。無ければ判定するものが無い */
  design: ProgressEvent | undefined;
}

/** 設計が触れた重い領域のうち、申告（--paths）に当たっていないもの */
interface UndeclaredArea {
  name: string;
  /** その領域に当たった、設計の文書が触れたパス */
  touched: string[];
}

/**
 * design の done の申告。記録の値の形が違えば欠けとして扱う（progress.jsonl の任意欄は読み込みで検査しないので、
 * 読む側で同意に倒す）
 */
function riskDeclaration(event: ProgressEvent): { harm?: Harm; paths?: string[] } {
  const out: { harm?: Harm; paths?: string[] } = {};
  if (event.harm === "高" || event.harm === "中") out.harm = event.harm;
  const paths: unknown = event.paths;
  if (Array.isArray(paths) && paths.length > 0 && paths.every((path) => typeof path === "string" && path.trim() !== "")) {
    out.paths = paths as string[];
  }
  return out;
}

/** 宣言がどこにも無く、厳しさの分からない基準も無い（上限を設けない） */
function undeclared(config: ResolvedConfig): boolean {
  const effective = effectiveDeclaration(config);
  return effective.declaration === undefined && !effective.incomplete;
}

const INCOMPLETE = "基準の宣言を読めず、AI に任せてよい害の上限が分からない";

/** 申告した害とパスが、上限か重い領域に当たる理由 */
function declarationReasons(ctx: DesignContext): string[] {
  if (ctx.design === undefined) return [];
  const declared = riskDeclaration(ctx.design);
  const effective = effectiveDeclaration(ctx.config);
  if (effective.incomplete) return [INCOMPLETE];
  const declaration = effective.declaration;
  if (declaration === undefined) return [];
  if (declared.harm === undefined || declared.paths === undefined) {
    const missing = [declared.harm === undefined ? "--harm" : "", declared.paths === undefined ? "--paths" : ""].filter(Boolean).join(" と ");
    return [`design の申告（${missing}）が欠けている`];
  }
  const reasons: string[] = [];
  const ceiling = ceilingOf(declaration.axes);
  if (exceeds(declared.harm, ceiling)) {
    reasons.push(`害の申告（${declared.harm}）が上限（${ceiling === "なし" ? "何も任せない" : `${ceiling}まで`}）を超える`);
  }
  // 重い領域のパスに触れる受け入れは、害の重さに関わらず上限を超えるとみなす
  const hit = heavyAreasHit(declaration, declared.paths, repositoryFiles(ctx.config));
  if (hit.length > 0) reasons.push(`申告したパスが重い領域（${hit.map((area) => area.name).join(", ")}）に当たる`);
  return reasons;
}

const areasCache = new WeakMap<ProgressEvent, UndeclaredArea[] | Error>();

/**
 * 申告の裏取り。design-delta.md とこのサイクルの ADR が触れるパスを重い領域と照合し、申告が当たっている領域を除く。
 * ADR の一覧を読めなければ Error を返す
 */
function undeclaredAreas(ctx: DesignContext): UndeclaredArea[] | Error {
  const declaration = effectiveDeclaration(ctx.config).declaration;
  if (declaration === undefined || ctx.design === undefined) return [];
  // 1回の評価で consent・args・notices から何度も呼ばれる（git と ADR の読み込みを繰り返さない）
  const cached = areasCache.get(ctx.design);
  if (cached !== undefined) return cached;
  const read = designTouchedPaths(ctx.config, ctx.directory);
  let result: UndeclaredArea[] | Error;
  if (read instanceof Error) {
    result = read;
  } else {
    const files = repositoryFiles(ctx.config);
    const covered = new Set(heavyAreasHit(declaration, riskDeclaration(ctx.design).paths ?? [], files).map((area) => area.name));
    result = declaration.areas
      .filter((area) => !covered.has(area.name))
      .map((area) => ({ name: area.name, touched: read.touched.filter((path) => area.paths.some((own) => overlaps(own, path, files))) }))
      .filter((area) => area.touched.length > 0);
  }
  areasCache.set(ctx.design, result);
  return result;
}

/** 外との境界による同意。[app] の宣言の有無に関わらず判定する（[boundaries] だけを宣言したワークスペースでも効かせる） */
function boundaryReason(changes: BoundaryChanges | Error): string | undefined {
  if (changes instanceof Error) return "外との境界を照合できない（このサイクルの ADR を読めない）";
  if (changes.unverified) return "基準の [boundaries] を確かめられず、作業ツリーの境界が狭められていないかが分からない";
  if (changes.external.length > 0) return `設計が外との境界（${changes.external.map((hit) => hit.boundary).join(", ")}）に触れている`;
  return undefined;
}

/** 文書から分かる同意の理由（順序は、外との境界 → 残る危険 → 運用 → ADR に残す判断 → 確かめられない基準 → 基準を読めない → 申告の裏取り） */
function documentReason(ctx: DesignContext): string | undefined {
  if (ctx.design === undefined) return undefined;
  const boundary = boundaryReason(boundaryChanges(ctx.config, ctx.directory));
  if (boundary !== undefined) return boundary;
  if (unaskedRisks(ctx.directory).length > 0) return "設計に、ユーザーに尋ねていない残る危険がある";
  if (operationChanges(ctx.directory).length > 0) return "設計が運用する人の行動を変える";
  if (unaskedDecisions(ctx.directory).length > 0) return "設計に、ユーザーに尋ねていない、ADR に残す判断がある";
  if (unaskedVerifications(ctx.directory).length > 0) return "設計に、いつ・誰が確かめるかをユーザーに尋ねていない、ビルドの中では確かめられない基準がある";
  if (effectiveDeclaration(ctx.config).incomplete) return INCOMPLETE;
  if (undeclared(ctx.config)) return undefined;
  const areas = undeclaredAreas(ctx);
  if (areas instanceof Error) return "申告を裏取りできない（このサイクルの ADR を読めない）";
  if (areas.length > 0) return `設計が申告に無い重い領域（${areas.map((area) => area.name).join(", ")}）に触れている`;
  return undefined;
}

/** 申告の裏取りの結果（gate brief G4 が使う）。[app] の宣言が無ければ空で verified */
export function designVerification(ctx: DesignContext): { undeclaredAreas: UndeclaredArea[]; verified: boolean } {
  if (undeclared(ctx.config)) return { undeclaredAreas: [], verified: true };
  const areas = undeclaredAreas(ctx);
  return areas instanceof Error ? { undeclaredAreas: [], verified: false } : { undeclaredAreas: areas, verified: true };
}

/** 設計に、ユーザーの同意が要る理由。要らなければ undefined */
export function designConsent(ctx: DesignContext): string | undefined {
  const document = documentReason(ctx);
  const reasons = [...declarationReasons(ctx), ...(document === undefined ? [] : [document])];
  return reasons.length === 0 ? undefined : [...new Set(reasons)].join("。");
}
