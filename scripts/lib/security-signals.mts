/**
 * 通し実行と patch で、セキュリティ専任のレビューが要るかの判定。
 *
 * 設計の宣言（外との境界）と、差分のパス・増減した行の語から、当たった区分を並べる。データの流れは追わないので、
 * 広めに拾う粗い判定になる。LLM は足す向きにだけ判断し、当たったものを省かない。差分を読めなければ要る側に倒す。
 * 消した行も見る（認可の検査を消す変更を見落とさないため）。
 * 行の中身は出さない（秘密情報がレビューの入力やログに写らないように）。示すのは場所と当たった語だけ
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ResolvedConfig, SecurityReviewMode } from "./config.mts";
import { parseUnifiedDiff, untrackedHunks, type DiffFacts, type FactFile, type FileHunks } from "./diff-facts.mts";
import { boundaryChanges, CONTRACTS } from "./gate-brief.mts";
import { unifiedDiff } from "./git.mts";
import { effectiveBoundaries, overlaps, repositoryFiles } from "./risk.mts";

interface Category {
  title: string;
  /** 変わったファイルのパスだけで当たるもの */
  path?: RegExp;
  /** 増減した行で当たるもの */
  line?: RegExp;
  /** 同じファイルの増減した行に、外から来た値を受ける語もあるときだけ当たるもの（どこにでもある操作） */
  lineWithInput?: RegExp;
}

const EXTERNAL_INPUT = /\breq(uest)?\b|\bparams?\b|searchParams|\bargv\b|formData|\bupload|\bbody\b|user_?input|file_?name|\bstdin\b/i;

const CATEGORIES: Category[] = [
  {
    title: "認証・権限・秘密情報",
    line: /auth(?!or)|log_?in\b|sign_?in\b|passw(or)?d|secret|credential|permission|privilege|\brole\b(?!\s*=\s*["'{])|is_?admin|session|cookie|\bjwt\b|(access|refresh|bearer|csrf|xsrf|api|id)[_-]?token|api[_-]?key|private[_-]?key|crypto|encrypt|decrypt|\bhmac\b|認証|認可|権限|秘密|パスワード/i,
  },
  {
    title: "外から呼べる口",
    path: /(^|\/)(routes?|controllers?|endpoints?|pages\/api|app\/api)\/|(^|\/)(routes?|urls|middleware|openapi|swagger)\.[a-z]+$/i,
    line: /\.listen\(|createServer|\b(app|router|server|api|fastify)\.(get|post|put|patch|delete|all|use|route|ws)\(|@(app|router|api)\.|@(Get|Post|Put|Patch|Delete|Request)(Mapping)?\(|export\s+(async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b|HandleFunc|\bcors\b|Access-Control-|0\.0\.0\.0|headers?\W{1,6}(get\W{1,4})?(host|origin)\b|websocket/i,
  },
  {
    title: "個人情報・金額・帳票",
    line: /e-?mail|phone|postal|birth_?(day|date)|(first|last|full)_?name|personal|\bpii\b|price|amount|payment|invoice|salary|billing|\bcsv\b|個人情報|氏名|住所|電話|メール|生年月日|金額|給与|請求|支払|帳票/i,
  },
  {
    title: "パス・コマンド・クエリ・HTML を組み立てる処理",
    line: /child_process|(?<!\.)\bexec(File)?(Sync)?\(|\bspawn(Sync)?\(|subprocess|os\.system|shell\s*[:=]\s*true|\beval\(|new Function\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write|v-html|\|\s*safe\b|\bSELECT\b.+\bFROM\b|\bINSERT INTO\b|\bUPDATE\b.+\bSET\b|\bDELETE FROM\b|\.(query|raw|execute|prepare)\(/,
    lineWithInput: /read_?file|write_?file|append_?file|create(Read|Write)Stream|sendFile|unlink|\brm(Sync)?\(|path\.(join|resolve)|os\.path|\bopen\(|extract|unzip/i,
  },
  {
    title: "依存パッケージ・CI・ビルドスクリプト",
    path: /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(lock|workspace)\.yaml|bun\.lockb?|\.npmrc|\.yarnrc(\.yml)?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|setup\.(py|cfg)|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?|Dockerfile[^/]*|(docker-)?compose[^/]*\.ya?ml|Makefile|Jenkinsfile|\.gitlab-ci\.yml|action\.ya?ml|(vite|webpack|rollup|esbuild)\.config\.[a-z]+)$|(^|\/)\.(github\/workflows|circleci|husky)\/|\.(sh|bash|ps1)$/i,
  },
];

export interface SecuritySignal {
  title: string;
  /** 場所と当たった語（区分ごとに数件） */
  evidence: string[];
}

export interface SecurityJudgement {
  /** 専任のレビューを起動するか */
  required: boolean;
  signals: SecuritySignal[];
  mode: SecurityReviewMode;
  /** LLM が足すかを決めるときの、このリポジトリの基準（[review.security] triggers） */
  triggers: string;
}

const EVIDENCE_LIMIT = 3;
const PROSE = /\.(md|mdx|rst|adoc)$/i;

/**
 * 一致の最初の語。一致の全体は出さない: `SELECT … FROM` のように間を任意の文字で埋める語は、
 * 行の中身（秘密情報を含みうる）ごと一致する。最初の語は、どの語でも判定の語そのものになる
 */
function matchedWord(matched: string): string {
  return (/[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/u.exec(matched)?.[0] ?? "").slice(0, 20);
}

/** 差分だけから当たる区分 */
export function diffSignals(files: Pick<FactFile, "path" | "from" | "kind">[], hunks: FileHunks[]): SecuritySignal[] {
  const kinds = new Map(files.map((file) => [file.path, file.kind]));
  const scanned = hunks.filter((hunk) => kinds.get(hunk.path) === "implementation" && !PROSE.test(hunk.path));
  return CATEGORIES.flatMap((category) => {
    const evidence: string[] = [];
    for (const file of files) {
      if (file.kind === "test" || category.path === undefined) continue;
      if ([file.path, file.from ?? ""].some((path) => category.path?.test(path))) evidence.push(file.path);
    }
    for (const hunk of scanned) {
      const takesInput = category.lineWithInput !== undefined && hunk.lines.some((line) => EXTERNAL_INPUT.test(line.text));
      for (const line of hunk.lines) {
        const match = category.line?.exec(line.text) ?? (takesInput ? category.lineWithInput?.exec(line.text) : null);
        if (match === null || match === undefined) continue;
        evidence.push(`${hunk.path}:${line.line}${line.side === "-" ? "（削除）" : ""} ${matchedWord(match[0])}`.trimEnd());
        break; // 1ファイル1件で足りる
      }
    }
    if (evidence.length === 0) return [];
    const rest = evidence.length - EVIDENCE_LIMIT;
    return [{ title: category.title, evidence: rest > 0 ? [...evidence.slice(0, EVIDENCE_LIMIT), `ほか ${rest} 件`] : evidence }];
  });
}

/** 設計の宣言から当たるもの。照合できなければ当たったとみなす */
function designSignals(config: ResolvedConfig, designDirectory: string): SecuritySignal[] {
  const evidence: string[] = [];
  const changes = boundaryChanges(config, designDirectory);
  if (changes instanceof Error) evidence.push(`境界を照合できない（${changes.message}）`);
  else {
    if (changes.unverified) evidence.push("基準の [boundaries] を確かめられない");
    evidence.push(...changes.external.map((hit) => `[boundaries] external: ${hit.boundary}`));
  }
  if (existsSync(join(designDirectory, CONTRACTS))) evidence.push(`design/${CONTRACTS} がある`);
  return evidence.length === 0 ? [] : [{ title: "設計が外との境界に触れる", evidence }];
}

/** 設計の文書が無い patch では、変えたファイルが外との境界に当たるかを見る */
function boundarySignals(config: ResolvedConfig, paths: string[]): SecuritySignal[] {
  const boundaries = effectiveBoundaries(config);
  const files = repositoryFiles(config);
  const evidence = boundaries.external.filter((boundary) => paths.some((path) => overlaps(boundary, path, files))).map((boundary) => `[boundaries] external: ${boundary}`);
  if (boundaries.unverified) evidence.unshift("基準の [boundaries] を確かめられない");
  return evidence.length === 0 ? [] : [{ title: "外との境界に触れる", evidence }];
}

/** cycleDirectory は、設計の文書があるサイクル（通し実行）。patch では undefined */
export async function judgeSecurity(config: ResolvedConfig, cycleDirectory: string | undefined, facts: DiffFacts): Promise<SecurityJudgement> {
  const signals = cycleDirectory === undefined ? boundarySignals(config, facts.files.flatMap((file) => [file.path, ...(file.from === undefined ? [] : [file.from])])) : designSignals(config, join(cycleDirectory, "design"));
  const targets = facts.files.filter((file) => file.kind === "implementation" && !PROSE.test(file.path));
  const tracked = targets.filter((file) => file.untracked !== true).flatMap((file) => (file.from === undefined ? [file.path] : [file.from, file.path]));
  const diff = facts.complete && facts.base.mergeBase !== undefined ? await unifiedDiff(config.repoRoot, facts.base.mergeBase, tracked) : undefined;
  if (diff === undefined) signals.push({ title: "差分を最後まで調べられない", evidence: ["当たるかを確かめられないので、要る側に倒す"] });
  const untracked = targets.filter((file) => file.untracked === true).map((file) => untrackedHunks(config.repoRoot, file.path));
  signals.push(...diffSignals(facts.files, [...parseUnifiedDiff(diff ?? ""), ...untracked]));
  const mode = config.securityReview;
  return { required: mode === "on" || (mode === "recommended" && signals.length > 0), signals, mode, triggers: config.security.triggers };
}

/** diff facts（through と patch）の末尾に足す節 */
export function renderSecurity(judgement: SecurityJudgement): string {
  const out = ["## セキュリティ専任のレビュー", ""];
  if (judgement.required) out.push(`起動する（省かない）${judgement.mode === "on" ? "。security_review = on" : ""}`);
  else if (judgement.mode === "off") out.push(`起動しない（ユーザーが security_review = off と設定している）${judgement.signals.length > 0 ? "。下に当たることを PR の「見てほしいところ」に書く" : ""}`);
  else out.push("当たる区分なし。語とパスだけの粗い判定なので、次の基準か、設計から知っていることに当たると思えば足す:", ...judgement.triggers.split("\n").map((line) => `  ${line}`));
  for (const signal of judgement.signals) out.push(`- ${signal.title}: ${signal.evidence.join(" / ")}`);
  return out.join("\n");
}
