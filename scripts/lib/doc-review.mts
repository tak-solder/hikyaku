/**
 * 今回の変更で古くなりうる、既存の ADR と constraints（hikyaku docs review）。
 *
 * 仕組みを変えたサイクルは、置き換えた ADR には気づいても、それを前提にしていたほかの ADR を直し残しやすい。機械で拾える
 * 手がかりに当たるものを並べ、1件ずつ「直す・置き換える・そのまま（理由）」を決めさせる。文面が今も正しいかは判定しない。
 *
 *   ファイル      文書が指すパスが、今回変わったファイルに当たる
 *   再評価条件    条件の語が、今回の設計（design-delta.md・questions.md・下書き）に2つ以上出てくる
 *   前提の種類    外の前提・再評価条件が、使う人・使う場所・量に触れていて、今回のユーザーの答えも同じ種類に触れている
 *                 （言い方が違っても拾う。「他のパソコンから使うとき」と「端末は VPN で入る」）
 *   指す ADR      文書が指す ADR を、今回の設計も指している（置き換えた・見直した判断に乗っている）
 *
 * 「そのまま」には、文書が名指ししているファイルそのものが今回変わっていれば、決定の1文ごとに確かめた場所を付けさせる
 * （本文を読んで照らさないと、実装だけが変わった文面に気づけないため）。場所が実在するかだけを確かめ、合っているかは判定しない。
 * ディレクトリや glob で広く指しているだけの文書は、理由だけで「そのまま」にできる（決まりの多いリポジトリで、毎回ほぼ全件に
 * 文ごとの照合が要り、見直しが形だけになった）
 *
 * 決めたことは .tmp/ に置き、PR の本文に並べる。直す・置き換えると決めたのに文書が変わっていなければ、完了にしない
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { HikyakuError } from "./errors.mts";
import { gitSync } from "./git.mts";
import { fenceMask } from "./markdown.mts";
import { documentFiles, isSuperseded } from "./premises.mts";
import { overlaps, touchedPaths } from "./risk.mts";
import { markdownSection } from "./traceability.mts";

export const DOC_REVIEW_EXCLUDE_LINE = "/.tmp/hikyaku-docs-review-*.json";
const DOC_ACTIONS = ["直す", "置き換える", "そのまま"] as const;
type DocAction = (typeof DOC_ACTIONS)[number];

interface DocCandidate {
  /** 文書のパスと、constraints なら項目の見出し（`docs/constraints.md#保存`。同じ見出しの2つ目からは `#2` を付ける）。記録と照合の鍵 */
  key: string;
  path: string;
  /** constraints の項目の見出し。ADR は文書1つで1件なので undefined */
  heading?: string;
  /** 同じ見出しの項目が2つ以上あるときの、何番目か（0 始まり。1つ目と、以前の記録には無い） */
  occurrence?: number;
  title: string;
  /** 決定・制約の文面（ADR は「決定」の節） */
  statement: string;
  premises: string;
  condition: string;
  /** 当たった手がかり */
  hits: string[];
  /** 再評価条件の語か、前提の種類に当たったか（理由で再評価条件に触れさせる） */
  conditionHit: boolean;
  /** 「そのまま」と決めるときに、いまのコードと照らす決定の文。文書が名指ししているファイルが今回変わっていなければ空 */
  sentences?: string[];
  /** 今回の変更の前の文面 */
  before: string;
}

interface DocDecision { action: DocAction; reason: string }

export interface DocReview {
  candidates: DocCandidate[];
  decisions: Record<string, DocDecision>;
}

const pathOf = (repoRoot: string, unit: string): string => join(repoRoot, ".tmp", `hikyaku-docs-review-${unit}.json`);

export function readDocReview(repoRoot: string, unit: string): DocReview | undefined {
  const path = pathOf(repoRoot, unit);
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<DocReview> | null;
    if (Array.isArray(value?.candidates) && typeof value.decisions === "object") return value as DocReview;
  } catch {
    // 下で同じ案内を出す
  }
  throw new HikyakuError(`決まりの見直しの記録を読めません: ${path}`, "消して、docs review をやり直してください。");
}

export function writeDocReview(repoRoot: string, unit: string, review: DocReview): void {
  const path = pathOf(repoRoot, unit);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(review, null, 2)}\n`, "utf8");
}

/** どの設計にも出てくる語。再評価条件との一致に数えない */
const COMMON = new Set(["必要", "場合", "変更", "更新", "追加", "利用", "使用", "対象", "時間", "以上", "以下", "今回", "見直", "条件", "判断", "期日", "確認"]);

/** 条件の語: 漢字2字以上・カタカナ3字以上・英字3字以上の並び（助詞と活用で切れるので、語尾の違いは見ない） */
export function conditionTerms(condition: string): string[] {
  const found = condition.replace(/[（(]\s*期日[^）)]*[）)]/g, " ").match(/[一-龠々]{2,}|[ァ-ヶー]{3,}|[A-Za-z][A-Za-z.-]{2,}/g) ?? [];
  return [...new Set(found)].filter((term) => !COMMON.has(term));
}

/** 前提の種類。文書と答えの言い方が違っても、同じ種類に触れていれば並べる */
const PREMISE_KINDS: readonly [string, RegExp][] = [
  ["使う人", /使う人|利用者|社内の人|社員|担当者|取引先|人数|[\d０-９]+\s*人|\busers?\b/i],
  ["使う場所と経路", /パソコン|\bPC\b|端末|スマホ|スマートフォン|ネットワーク|VPN|\bLAN\b|インターネット|社内|社外|拠点|外から|公開|つなが|つなぐ|接続|プロキシ|ログイン|認証|\b(?:network|remote|public|login)\b/i],
  ["量", /[\d０-９][\d,.０-９]*\s*[万億]?\s*(?:件|点|行|台|年分|品目)|件数|台数|同時|容量|メモリ|規模|[\d０-９]+\s*[KMGT]B|\brows?\b/i],
];

/** 今回のユーザーの答え。id は問いの番号 */
interface PremiseAnswer { id: string; text: string }

/** 文書の前提と、今回の答えが両方触れている種類。答えの出どころの書き添え（ユーザーの回答、日付）は前提の中身ではないので除く */
export function premiseHits(premise: string, answers: PremiseAnswer[]): string[] {
  const text = premise.replace(/[（(][^（）()]*(?:回答|確認)[^（）()]*[）)]/g, " ");
  return PREMISE_KINDS.flatMap(([kind, pattern]) => {
    const word = pattern.exec(text)?.[0];
    const ids = word === undefined ? [] : answers.filter((answer) => pattern.test(answer.text)).map((answer) => answer.id);
    return ids.length === 0 ? [] : [`外の前提・再評価条件が「${kind}」に触れていて（${word}）、今回の答えも触れている: ${ids.slice(0, 5).join("、")}`];
  });
}

/** 決定の文面を1文ずつに分ける */
export function statementSentences(statement: string): string[] {
  return statement.split(/(?<=。)(?![」』）)])|\n+/).map((line) => line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim()).filter((line) => line !== "");
}

/** 文書の欄。`## 欄` の節と、`- **欄**: …`（字下げの続きを含む）のどちらの形も読む */
function field(text: string, name: string): string {
  const section = markdownSection(text, name);
  if (section !== undefined) return section.trim();
  const lines = text.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s*[-*]\\s+\\*\\*${name}\\*\\*\\s*[:：]`).test(line));
  if (start === -1) return "";
  const indent = /^\s*/.exec(lines[start] as string)?.[0].length ?? 0;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim() !== "" && (/^\s*/.exec(line)?.[0].length ?? 0) <= indent);
  return [(lines[start] as string).replace(/^.*?[:：]\s*/, ""), ...(end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim())].join("\n").trim();
}

interface Entry { path: string; heading?: string; occurrence?: number; title: string; text: string }

/** 文書の `##` の項目（見出しと、次の `#`・`##` の手前までの本文）。コードブロックの中の `##` は見出しにしない */
function items(source: string): { heading: string; text: string }[] {
  const lines = source.split("\n");
  const fenced = fenceMask(lines);
  const heads = lines.flatMap((line, index) => {
    const match = fenced[index] === true ? null : /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    return match === null ? [] : [{ index, level: (match[1] as string).length, heading: match[2] as string }];
  });
  return heads.flatMap((head, at) => (head.level !== 2 ? [] : [{ heading: head.heading, text: lines.slice(head.index + 1, heads[at + 1]?.index ?? lines.length).join("\n").trim() }]));
}

/** 同じ見出しの項目のうちの何番目か（0 始まり）で引いた本文。無ければ undefined */
function itemText(source: string, heading: string, occurrence: number): string | undefined {
  return items(source).filter((item) => item.heading === heading)[occurrence]?.text;
}

/**
 * 見直す単位。ADR は文書1つ、constraints は ## の項目1つ（見出しの無い文書は1つにまとめる）。
 * 同じ見出しの項目が2つ以上あれば、2つ目からは何番目か（occurrence）を持たせ、それぞれの本文を読む
 */
export function docEntries(path: string, source: string, name: "decisions" | "constraints"): Entry[] {
  const lines = source.split("\n");
  const fenced = fenceMask(lines);
  const title = lines.flatMap((line, index) => (fenced[index] === true ? [] : [/^#\s+(.+)$/.exec(line)?.[1]?.trim() ?? ""])).find((text) => text !== "") ?? path;
  const found = items(source);
  if (name === "decisions" || found.length === 0) return [{ path, title, text: source }];
  const seen = new Map<string, number>();
  return found.map(({ heading, text }) => {
    const occurrence = seen.get(heading) ?? 0;
    seen.set(heading, occurrence + 1);
    return { path, heading, ...(occurrence === 0 ? {} : { occurrence }), title: heading, text };
  });
}

/** 決定の key。1つ目の項目は以前の記録と同じ `path#見出し`、同じ見出しの2つ目からは `path#見出し#2` */
function entryKey(entry: Entry): string {
  if (entry.heading === undefined) return entry.path;
  return entry.occurrence === undefined ? `${entry.path}#${entry.heading}` : `${entry.path}#${entry.heading}#${entry.occurrence + 1}`;
}

interface ReviewInput {
  /** 今回変わったファイル（文書と Hikyaku の記録を除く） */
  changed: string[];
  /** 今回の設計の文章 */
  design: string;
  /** 今回のユーザーの答え */
  answers: PremiseAnswer[];
  /** 文書の変更前を読むコミット */
  base: string;
}

/** 手がかりに当たる、既存の ADR と constraints。今回足した文書と、前から superseded のものは入れない */
export function docCandidates(config: ResolvedConfig, input: ReviewInput): DocCandidate[] {
  const found: DocCandidate[] = [];
  for (const name of ["constraints", "decisions"] as const) {
    for (const file of documentFiles(config, [name])) {
      const path = relative(config.repoRoot, file).split("\\").join("/");
      const source = gitSync(config.repoRoot, ["show", `${input.base}:${path}`]);
      if (source === undefined || isSuperseded(source)) continue;
      for (const entry of docEntries(path, source, name)) {
        const condition = field(entry.text, "再評価条件");
        const paths = touchedPaths(entry.text);
        const files = input.changed.filter((changed) => paths.some((touched) => !touched.endsWith(".md") && overlaps(touched, changed, input.changed)));
        const terms = conditionTerms(condition).filter((term) => input.design.includes(term));
        const premises = field(entry.text, "外の前提");
        const statement = field(entry.text, name === "decisions" ? "決定" : "制約");
        // 文書が名指ししているファイルそのもの（ディレクトリと glob は含めない）が変わったか
        const named = new Set(paths.map((touched) => touched.replace(/^\.\//, "")));
        const code = files.some((changed) => named.has(changed));
        const adrs = [...new Set(entry.text.match(/\d{8}-[\w-]+(?=\.md)/g) ?? [])].filter((adr) => input.design.includes(adr) && !path.includes(adr));
        const kinds = premiseHits(`${premises}\n${condition}`, input.answers);
        const hits = [
          ...(files.length === 0 ? [] : [`変わったファイルを指している: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` ほか ${files.length - 4} 件` : ""}`]),
          ...(terms.length < 2 ? [] : [`再評価条件の語が今回の設計にある: ${terms.slice(0, 6).join("、")}`]),
          ...kinds,
          ...(adrs.length === 0 ? [] : [`今回の設計が触れた ADR を指している: ${adrs.join(", ")}`]),
        ];
        if (hits.length === 0) continue;
        found.push({
          key: entryKey(entry), path, ...(entry.heading === undefined ? {} : { heading: entry.heading }), ...(entry.occurrence === undefined ? {} : { occurrence: entry.occurrence }),
          title: entry.title, statement, premises, condition,
          hits, conditionHit: terms.length >= 2 || kinds.length > 0, sentences: code ? statementSentences(statement) : [], before: entry.text,
        });
      }
    }
  }
  return found;
}

/** `照合: src/a.ts:12、src/b.ts:30` の場所。決定の文の順 */
function checkedPlaces(reason: string): { path: string; line: number }[] {
  const listed = /照合\s*[:：]\s*(.+)$/.exec(reason)?.[1] ?? "";
  return [...listed.matchAll(/`?([\w@./-]+):(\d+)(?:-\d+)?`?/g)].map((match) => ({ path: match[1] as string, line: Number(match[2]) }));
}

/** 「そのまま」の照合が足りなければ、その理由 */
function checkProblem(repoRoot: string, candidate: DocCandidate, reason: string): string | undefined {
  const sentences = candidate.sentences ?? [];
  if (sentences.length === 0) return undefined;
  const places = checkedPlaces(reason);
  if (places.length < sentences.length) return `決定の文 ${sentences.length} 件のうち、いまのコードと照らした場所が ${places.length} 件です`;
  const missing = places.filter(({ path, line }) => {
    const file = join(repoRoot, path);
    return relative(repoRoot, file).startsWith("..") || !existsSync(file) || !statSync(file).isFile() || line < 1 || line > readFileSync(file, "utf8").split("\n").length;
  });
  return missing.length === 0 ? undefined : `無い場所です: ${missing.map(({ path, line }) => `${path}:${line}`).join(", ")}`;
}

/** `1: そのまま — 理由`（番号は一覧の順）。知らない番号・理由の無い行はエラー */
export function parseDocDecisions(repoRoot: string, source: string, candidates: DocCandidate[]): Record<string, DocDecision> {
  const decisions: Record<string, DocDecision> = {};
  for (const line of source.split("\n").map((raw) => raw.trim()).filter((raw) => raw !== "")) {
    const match = /^(\d+)\s*[:：.]\s*(直す|置き換える|そのまま)\s*(?:—|–|--?|[:：])\s*(.+)$/.exec(line);
    if (match === null) throw new HikyakuError(`行を読めません: ${line}`, `形: 1: ${DOC_ACTIONS.join(" | ")} — 理由（1件1行）`);
    const candidate = candidates[Number(match[1]) - 1];
    if (candidate === undefined) throw new HikyakuError(`一覧に無い番号です: ${match[1]}`);
    const reason = match[3] as string;
    if (candidate.conditionHit && !reason.includes("再評価条件")) {
      throw new HikyakuError(`${match[1]}（${candidate.title}）は、再評価条件か外の前提に、今回の設計か答えが触れています`, "条件に当たったかと、当たったなら見直した結論を、「再評価条件: …」として理由に書いてください。");
    }
    const unchecked = match[2] === "そのまま" ? checkProblem(repoRoot, candidate, reason) : undefined;
    if (unchecked !== undefined) {
      throw new HikyakuError(`${match[1]}（${candidate.title}）は、${unchecked}`, [
        "決定の1文ごとに、それを実現しているいまのコードを読み、行の終わりに「照合: src/a.ts:12、src/b.ts:30」と文の順に書いてください。",
        "コードと違う文があれば、そのままにせず「直す」か「置き換える」にします。", ...(candidate.sentences ?? []).map((sentence, index) => `  文${index + 1}: ${sentence}`),
      ].join("\n"));
    }
    decisions[candidate.key] = { action: match[2] as DocAction, reason };
  }
  return decisions;
}

/** いまの文面。項目や文書が無くなっていれば undefined */
function currentText(config: ResolvedConfig, candidate: DocCandidate): string | undefined {
  const file = join(config.repoRoot, candidate.path);
  if (!existsSync(file)) return undefined;
  const source = readFileSync(file, "utf8");
  return candidate.heading === undefined ? source : itemText(source, candidate.heading, candidate.occurrence ?? 0);
}

/**
 * 見直しが終わっているか。applied なら、直す・置き換えると決めた文書が実際に変わっているかも見る（文書を書いたあとの確認）。
 * ADR と constraints を持たないリポジトリでは何も求めない
 */
export function docReviewProblem(config: ResolvedConfig, unit: string, command: string, applied: boolean): string | undefined {
  if (documentFiles(config, ["decisions", "constraints"]).length === 0) return undefined;
  const review = readDocReview(config.repoRoot, unit);
  if (review === undefined) return `今回の変更で古くなりうる ADR と constraints を見直していません。${command} で並べ、1件ずつ決めてください`;
  const left = review.candidates.filter((candidate) => review.decisions[candidate.key] === undefined);
  if (left.length > 0) return `見直しを決めていない ADR・constraints があります: ${left.map((candidate) => candidate.key).join(", ")}（${command} --record）`;
  if (!applied) return undefined;
  const undone = review.candidates.filter((candidate) => {
    const { action } = review.decisions[candidate.key] as DocDecision;
    if (action === "そのまま") return false;
    const text = currentText(config, candidate);
    if (action === "直す") return text !== undefined && text.trim() === candidate.before.trim();
    // ADR は superseded にして残す。constraints の項目は、消すか書き換える
    return candidate.heading === undefined ? text !== undefined && !isSuperseded(text) : text !== undefined && text.trim() === candidate.before.trim();
  });
  return undone.length === 0 ? undefined : `直す・置き換えると決めたのに変わっていません: ${undone.map((candidate) => `${candidate.key}（${review.decisions[candidate.key]?.action}）`).join(", ")}`;
}

const brief = (text: string): string => {
  const line = text.replace(/\s*\n\s*(?:[-*]\s+)?/g, " / ");
  return line === "" ? "（なし）" : line.length > 220 ? `${line.slice(0, 220)}…` : line;
};

export function renderDocReview(review: DocReview): string {
  if (review.candidates.length === 0) return "今回の変更の手がかりに当たる、既存の ADR と constraints はありません";
  const open = review.candidates.filter((candidate) => review.decisions[candidate.key] === undefined);
  const listed = review.candidates.flatMap((candidate, index) => {
    const decision = review.decisions[candidate.key];
    return [
      `${index + 1}. ${candidate.title}（${candidate.key}）${decision === undefined ? "" : ` → ${decision.action} — ${decision.reason}`}`,
      ...(decision === undefined ? [
        ...candidate.hits.map((hit) => `   手がかり: ${hit}`),
        ...((candidate.sentences ?? []).length === 0 ? [`   文面: ${brief(candidate.statement)}`] : (candidate.sentences ?? []).map((sentence, at) => `   文${at + 1}: ${brief(sentence)}`)),
        `   外の前提: ${brief(candidate.premises)}`, `   再評価条件: ${brief(candidate.condition)}`,
        ...((candidate.sentences ?? []).length === 0 ? [] : [`   「そのまま」にするなら、照合の場所が ${(candidate.sentences ?? []).length} か所要る（文1 から順に、文の数だけ）`]),
      ] : []),
    ];
  });
  if (open.length === 0) return listed.join("\n");
  return [
    ...listed, "",
    "1件ずつ決め、--record の標準入力に「番号: 直す | 置き換える | そのまま — 理由」の行で渡す。",
    "前のサイクルから古いままのものもあるので、今回変えたかではなく、いま合っているかで決める。前提は今回の答えと、文1・文2… はいまのコードと照らす。",
    ...(open.some((candidate) => (candidate.sentences ?? []).length > 0) ? ["文1… のある項目（名指ししているファイルが今回変わったもの）の「そのまま」は、文の数だけ、文の順に、確かめた場所を行の終わりに書く（照合: src/a.ts:12、src/b.ts:30）。1文でも違えば「直す」か「置き換える」。"] : []),
    ...(open.some((candidate) => candidate.conditionHit) ? ["再評価条件か外の前提の手がかりがある項目は、条件に当たったかと見直した結論を「再評価条件: …」として理由に書く。"] : []),
  ].join("\n");
}

/** 理由の終わりの「照合: …」。コードから引き直せる場所の並びなので、PR には写さない（原則7） */
const withoutPlaces = (reason: string): string => reason.replace(/\s*[（(]?\s*照合\s*[:：].*$/, "").trim();

/**
 * PR の本文に並べる節。見直したものが無ければ空。
 * 開いて見せるのは、文書を変えたもの（直す・置き換える）だけ。「そのまま」は件数にまとめ、一覧は折りたたむ（文書ごとに、項目の名前だけ。
 * 再評価条件か外の前提に当たったものには、当たったかの結論を添える）。既存の決まりの多いリポジトリでは「そのまま」が大半を占め、
 * 1件ずつ理由と照合の場所を並べると、この節だけで本文の上限に迫って、変えたものが埋もれた
 */
export function docReviewSection(repoRoot: string, unit: string): string {
  const review = readDocReview(repoRoot, unit);
  if (review === undefined || review.candidates.length === 0) return "";
  const decided = review.candidates.flatMap((candidate) => {
    const decision = review.decisions[candidate.key];
    return decision === undefined ? [] : [{ candidate, decision }];
  });
  if (decided.length === 0) return "";
  const changed = decided.filter(({ decision }) => decision.action !== "そのまま");
  const kept = decided.filter(({ decision }) => decision.action === "そのまま");
  const count = (action: DocAction): number => decided.filter(({ decision }) => decision.action === action).length;
  const counts = DOC_ACTIONS.filter((action) => count(action) > 0).map((action) => `${action} ${count(action)} 件`).join("、");
  const keptPaths = [...new Set(kept.map(({ candidate }) => candidate.path))];
  const keptLines = keptPaths.flatMap((path) => [
    `- \`${path}\``,
    ...kept.filter(({ candidate }) => candidate.path === path).map(({ candidate, decision }) => {
      const note = candidate.conditionHit ? withoutPlaces(decision.reason) : "";
      return `  - ${candidate.title}${note === "" ? "" : `: ${note}`}`;
    }),
  ]);
  return [
    "## 見直した既存の決まり", "",
    `今回の変更で古くなりうるものとして、スクリプトが手がかり（指すファイル・再評価条件の語・前提の種類）から並べた ADR と制約 ${decided.length} 件（${counts}）。`,
    ...(changed.length === 0 ? [] : ["", ...changed.map(({ candidate, decision }) => `- **${decision.action}** ${candidate.title}（\`${candidate.path}\`）: ${withoutPlaces(decision.reason)}`)]),
    ...(kept.length === 0 ? [] : ["", "<details>", `<summary>そのままにしたもの（${kept.length} 件）</summary>`, "", ...keptLines, "", "</details>"]),
  ].join("\n");
}
