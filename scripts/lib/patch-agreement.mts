/**
 * patch の合意。依頼・合意した挙動・文書の文面は PR の本文の下書き（.tmp/hikyaku-pr-<phase>.md）に1回だけ書き、
 * ユーザーへの提示・Draft PR・実装とレビューの受け入れ基準が同じものを指す。ほかの文書は作らない。
 *
 * 形は skills/patch/references/agree.md の雛形と組:
 *   - `- [ ] P-1.1: …`        項目ごとの、確かめられる挙動。build input / build criteria が受け入れ基準として読む
 *   - 「同意する文面」の diff   P1 で一緒に同意を取る decisions・constraints の変更。書いた差分がこの範囲なら P2 で尋ね直さない
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocChange } from "./promotions.mts";
import { markdownSection } from "./traceability.mts";

/** そのフェーズの PR の本文の下書き（リポジトリルートからの相対パス） */
export const draftPath = (phase: string): string => `.tmp/hikyaku-pr-${phase}.md`;

const ITEM = /^\s*[-*]\s+\[[ xX]\]\s+(P-\d+\.\d+)\s*[:：]/;
export const AGREED_TEXT_HEADING = "同意する文面";

export function readDraft(repoRoot: string, phase: string): string | undefined {
  const path = join(repoRoot, draftPath(phase));
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function agreedItems(draft: string): string[] {
  return draft.split("\n").flatMap((line) => ITEM.exec(line)?.[1] ?? []);
}

export function agreementProblem(repoRoot: string, phase: string): string | undefined {
  const draft = readDraft(repoRoot, phase);
  if (draft === undefined) return `合意の下書き（${draftPath(phase)}）がありません。PR を作ったあとなら、PR の本文をこのファイルに戻してください`;
  const items = agreedItems(draft);
  if (items.length === 0) return `${draftPath(phase)} に、変更後の挙動の行（\`- [ ] P-1.1: …\`）がありません`;
  const duplicated = items.filter((id, index) => items.indexOf(id) !== index);
  return duplicated.length === 0 ? undefined : `${draftPath(phase)} の番号が重複しています: ${[...new Set(duplicated)].join(", ")}`;
}

/** 「同意する文面」の節の diff の行（+ と -）。無ければ空 */
export function agreedText(draft: string): string {
  return (markdownSection(draft, AGREED_TEXT_HEADING) ?? "").split("\n").filter((line) => /^[+-]/.test(line)).join("\n");
}

const counted = (lines: string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of lines.map((raw) => raw.trim()).filter((raw) => raw !== "")) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
};

/** 片方にだけある行（空行と字下げの違いは見ない） */
function onlyIn(source: string, other: string): string[] {
  const rest = counted(other.split("\n"));
  return [...counted(source.split("\n"))].filter(([line, count]) => count > (rest.get(line) ?? 0)).map(([line]) => line);
}

/** 書いた変更のうち、足した行か消した行が1つでも、P1 で同意を得た文面に無いもの */
export function outsideAgreement(changes: DocChange[], agreed: string): DocChange[] {
  const lines = agreed.split("\n");
  const added = new Set(lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1).trim()));
  const removed = new Set(lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1).trim()));
  return changes.filter((change) =>
    onlyIn(change.after ?? "", change.before ?? "").some((line) => !added.has(line)) ||
    onlyIn(change.before ?? "", change.after ?? "").some((line) => !removed.has(line)));
}
