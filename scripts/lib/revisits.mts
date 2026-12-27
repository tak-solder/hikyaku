/**
 * 再評価条件の期日 — ADR と constraints の「再評価条件」に書いた `（期日: YYYY-MM-DD）` を集める。
 *
 * 先送りした作業や、いつまでに見直すと決めた前提は、文書に書いただけでは誰も思い出さない。サイクルを始めるとき（start through）と
 * hikyaku revisits が、過ぎたものと近いものを示す。見直すか・いつ扱うかはユーザーが決め、ここでは並べるだけにする。
 * 日付の無い再評価条件（出来事で決まるもの）は対象にしない。
 */

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { fenceMask } from "./markdown.mts";
import { documentFiles, isSuperseded } from "./premises.mts";

/** 期日の何日前から示すか */
export const REVISIT_NOTICE_DAYS = 60;

export interface Revisit {
  /** リポジトリからの相対パスと行 */
  path: string;
  line: number;
  /** 直前の見出し（制約・判断の要約） */
  subject: string;
  text: string;
  /** 書かれた期日 */
  due: string;
  /** 期日までの日数。過ぎていれば負。日付として読めなければ null */
  days: number | null;
}

const MARK = /[（(]\s*期日\s*[:：]\s*([^）)]+?)\s*[）)]/;
const HEADING = /^#{1,6}\s+(.*)$/;

/** 期日を日に直す。月までなら月末 */
function dueDate(raw: string): number | undefined {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(raw);
  if (!match) return undefined;
  const [year, month] = [Number(match[1]), Number(match[2])];
  if (month < 1 || month > 12) return undefined;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = match[3] === undefined ? last : Number(match[3]);
  return day < 1 || day > last ? undefined : Date.UTC(year, month - 1, day);
}

/** 文書1つの期日。コードブロックの中（テンプレートの例など）は読まない */
export function parseRevisits(markdown: string, path: string, today: Date): Revisit[] {
  const now = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const found: Revisit[] = [];
  let subject = "";
  const lines = markdown.split(/\r?\n/);
  const fenced = fenceMask(lines);
  lines.forEach((raw, index) => {
    if (fenced[index] === true) return;
    const heading = HEADING.exec(raw);
    if (heading) subject = (heading[1] as string).trim();
    const mark = MARK.exec(raw);
    if (!mark) return;
    const due = mark[1] as string;
    const at = dueDate(due);
    found.push({
      path, line: index + 1, subject, due,
      text: raw.replace(MARK, "").replace(/^\s*[-*]\s+/, "").replace(/\*\*/g, "").trim(),
      days: at === undefined ? null : Math.round((at - now) / 86_400_000),
    });
  });
  return found;
}

/** 過ぎたものと、within 日以内のもの（期日の順。読めない期日は見落とさないよう先頭に含める） */
export function dueRevisits(config: ResolvedConfig, within = REVISIT_NOTICE_DAYS, today = new Date()): Revisit[] {
  return documentFiles(config, ["decisions", "constraints"])
    .flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return isSuperseded(source) ? [] : parseRevisits(source, relative(config.repoRoot, file), today);
    })
    .filter((revisit) => revisit.days === null || revisit.days <= within)
    .sort((a, b) => (a.days ?? -Infinity) - (b.days ?? -Infinity));
}

export function revisitLine(revisit: Revisit): string {
  const when = revisit.days === null
    ? `期日を読めません: ${revisit.due}`
    : revisit.days < 0 ? `期日 ${revisit.due} を ${-revisit.days} 日過ぎています` : `期日 ${revisit.due} まであと ${revisit.days} 日`;
  return `${revisit.subject}: ${revisit.text}（${when}。${revisit.path}:${revisit.line}）`;
}
