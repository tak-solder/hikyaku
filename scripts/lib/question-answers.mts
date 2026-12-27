/**
 * 通し実行の、ユーザーの決定の記録。決定の一覧の正は decisions.jsonl 1つで、書くのはこのモジュール（と hikyaku ledger）だけ。
 * LLM には同じ決定を2か所に書かせない。
 *
 *   planning/questions.md の答え   問いと答えの文面はここに書く（受け入れ基準の出所・作業役への指示が番号で指す）。答えごとに1件写す
 *   同意のゲートの承認             step report の --input を1件写す（G1・G4・G10）
 *
 * 写すのは step report と build input --answer のとき。答えの文面を直したら、新しい決定として書き足す（前の決定は消さない）
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fenceMask, isNone } from "./markdown.mts";
import { decideItem, nextItemId, openItem, readLedger, type DecideRecord, type LedgerItem, type OpenRecord } from "./ledger.mts";

export interface AnsweredQuestion {
  /** Q3 */
  id: string;
  title: string;
  answer: string;
  /** 受け入れたこと（`**失うもの**: …`）。あればリスクの受け入れとして記録する */
  loses?: string;
  /** 問いの節の全文（見出し・問いの本文・答え）。答えに無い値を AI が補っていないかの照合（gate-brief.mts）が読む */
  text: string;
}

const HEADING = /^#{2,4}\s+(Q\d+)\s*[:：.．]?\s*(.*)$/;
const LABEL = /^\*\*(.+?)\*\*\s*[:：]\s*(.*)$/;

/**
 * questions.md の、答えのある問い。答えは次の見出しかラベルまで（箇条書きの続きを含む。`**回答**:` の次の行から書いた答えも読む）。
 * コードブロックの中の `#` の行とラベルは、見出しにもラベルにもしない（答えの途中で問いを切らない）
 */
export function parseQuestions(source: string): AnsweredQuestion[] {
  const found: AnsweredQuestion[] = [];
  let current: { id: string; title: string; fields: Map<string, string[]>; lines: string[] } | undefined;
  let field: string[] | undefined;
  const flush = (): void => {
    if (current === undefined) return;
    const text = (name: string): string => (current?.fields.get(name) ?? []).join("\n").trim();
    const answer = text("回答");
    const loses = text("失うもの");
    if (answer !== "" && !/^（?未回答/.test(answer)) {
      found.push({ id: current.id, title: current.title, answer, ...(loses === "" || isNone(loses) ? {} : { loses }), text: current.lines.join("\n").trim() });
    }
  };
  const lines = source.split(/\r?\n/);
  const mask = fenceMask(lines);
  lines.forEach((line, index) => {
    const fenced = mask[index] === true;
    const heading = fenced ? null : HEADING.exec(line);
    if (heading !== null || (!fenced && /^#{1,4}\s/.test(line))) {
      flush();
      current = heading === null ? undefined : { id: heading[1] as string, title: (heading[2] as string).trim(), fields: new Map(), lines: [line] };
      field = undefined;
      return;
    }
    current?.lines.push(line);
    const label = fenced ? null : LABEL.exec(line.trim());
    if (label !== null && current !== undefined) {
      field = [label[2] as string];
      current.fields.set(label[1] as string, field);
      return;
    }
    field?.push(line);
  });
  flush();
  return found;
}

/** 答えのある問いの番号 */
export function answeredNumbers(cycleDirectory: string): string[] {
  const path = join(cycleDirectory, "planning", "questions.md");
  return existsSync(path) ? parseQuestions(readFileSync(path, "utf8")).map((question) => question.id) : [];
}

export interface RecordMeta {
  step: string;
  session?: string | undefined;
  hikyaku: string;
}

function base(meta: RecordMeta): Pick<OpenRecord, "session" | "hikyaku"> {
  return { ...(meta.session === undefined ? {} : { session: meta.session }), hikyaku: meta.hikyaku };
}

/** 問いに対応する事項。以前の版で手で記録したもの（要約が `Q3 …` で始まる）も同じ問いとみなし、二重に書かない */
function itemOf(items: LedgerItem[], id: string): { item: LedgerItem; linked: boolean } | undefined {
  const linked = items.find((item) => item.open.question === id);
  if (linked !== undefined) return { item: linked, linked: true };
  const manual = items.find((item) => new RegExp(`^${id}(?!\\d)`).test(item.open.summary) && item.latest !== undefined);
  return manual === undefined ? undefined : { item: manual, linked: false };
}

/** 答えのある問いを、サイクル直下の decisions.jsonl に写す。写した問いの番号を返す */
export function syncAnswers(cycleDirectory: string, meta: RecordMeta): string[] {
  const path = join(cycleDirectory, "planning", "questions.md");
  if (!existsSync(path)) return [];
  const written: string[] = [];
  for (const question of parseQuestions(readFileSync(path, "utf8"))) {
    const ledger = readLedger(cycleDirectory);
    const known = itemOf(ledger.items, question.id);
    if (known !== undefined && (!known.linked || known.item.latest?.input === question.answer)) continue;
    const at = new Date().toISOString();
    const id = known?.item.open.id ?? nextItemId(ledger, "through");
    if (known === undefined) {
      openItem(cycleDirectory, {
        record: "open", at, id, unit: "through", step: meta.step, type: question.loses === undefined ? "question" : "risk",
        summary: `${question.id} ${question.title}`, when: "now", who: "user", question: question.id,
        ...(question.loses === undefined ? {} : { loses: question.loses }), source: "questions", ...base(meta),
      }, ledger);
    }
    const decision: DecideRecord = {
      record: "decide", at, id, unit: "through", decision: question.loses === undefined ? "decided" : "consented", by: "user", input: question.answer, ...base(meta),
    };
    decideItem(cycleDirectory, decision, readLedger(cycleDirectory));
    written.push(question.id);
  }
  return written;
}

/** 同意のゲートの承認を、何への同意か（ゲートの理由）と一緒に写す */
export function recordGateConsent(cycleDirectory: string, gate: { id: string; title: string; reason: string; input: string }, meta: RecordMeta): string {
  const ledger = readLedger(cycleDirectory);
  const at = new Date().toISOString();
  const id = nextItemId(ledger, "through");
  openItem(cycleDirectory, {
    record: "open", at, id, unit: "through", step: gate.id, type: "consent", summary: `${gate.title}（${gate.reason}）`, when: "now", who: "user", ask: gate.id, source: "step-report", ...base(meta),
  }, ledger);
  decideItem(cycleDirectory, { record: "decide", at, id, unit: "through", decision: "consented", by: "user", input: gate.input, ...base(meta) }, readLedger(cycleDirectory));
  return id;
}
