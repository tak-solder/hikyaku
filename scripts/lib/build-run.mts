/**
 * 起動したビルドの入力の控え。Workflow の再開には、起動のときと同じ args（基準のコミットを含む）と、ここまでの答えと、Run ID が要る。
 * どれも会話にしか無いと、文脈の圧縮のあとに作り直した args が前と食い違い、終わったエージェントまでやり直しになる。
 * 途中のものなので、サイクルには残さず .tmp/ に置く
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HikyakuError } from "./errors.mts";
import { claudeProjectDirectories, CURRENT_SESSION_VARIABLE } from "./session.mts";
import type { BuildInput } from "./through-build.mts";

export const BUILD_RUN_EXCLUDE_LINE = "/.tmp/hikyaku-build-*.json";

interface BuildAnswer { action: "fix" | "accept"; text: string }

export interface BuildRun {
  args: BuildInput;
  answers: Record<string, BuildAnswer>;
  /** 段の終わりの検証が、テストの前に流す整形のコマンド（build input --format）。Workflow は使わないので、args には載せない */
  format?: string;
}

/** 控えのパス（リポジトリルートから）。作業役も、答えの本文をここで読む */
export const buildRunFile = (unit: string): string => `.tmp/hikyaku-build-${unit}.json`;
const pathOf = (repoRoot: string, unit: string): string => join(repoRoot, buildRunFile(unit));

/**
 * 同意の在処と読む語（questions.md の答えの番号・合意の下書きの「同意する文面」・constraints の「受け入れたこと」）。
 * workflows/build.js の consentedAt は import できないので同じ式を写している（tests/through-build.test.mts が同じかを確かめる）
 */
export const CONSENT_PLACES = /Q\d+|同意する文面|受け入れたこと/;

/** answers に載せる、AI が尋ねずに決めた答えの番号のキー（答えのキーではない）。workflows/build.js の AI_KEY と同じ値 */
export const AI_ANSWERS_KEY = "AI の答え";

/** サイクルの questions.md の答え。consented はユーザーの答え（`**回答**`）のある番号、ai は AI が尋ねずに決めた答えの番号 */
interface AnsweredBy { consented: Set<string>; ai: string[] }

/**
 * Workflow の args に載せる答え。動き（fix か accept）と、本文にある同意の在処だけ。
 * サイクル（questions を渡したとき）では、在処になるのはユーザーの答えのある問いの番号だけ。AI が尋ねずに決めた答えの番号と、
 * 答えの文に書いただけの「受け入れたこと」「同意する文面」は載せない（AI の書いた文で、同意があったことにしない）。
 * AI の答えの番号は別のキーで渡し、レビューがそれを同意の在処として挙げても、Workflow が同意に数えないようにする
 */
export function compactAnswers(answers: Record<string, BuildAnswer>, questions?: AnsweredBy): Record<string, string> {
  const place = (ref: string): boolean => questions === undefined || questions.consented.has(ref);
  const compact = Object.fromEntries(Object.entries(answers).map(([key, { action, text }]) =>
    [key, [action, ...[...new Set(text.match(new RegExp(CONSENT_PLACES.source, "g")) ?? [])].filter(place)].join(" ")]));
  return questions === undefined || questions.ai.length === 0 ? compact : { ...compact, [AI_ANSWERS_KEY]: questions.ai.join(" ") };
}

export function readBuildRun(repoRoot: string, unit: string): BuildRun | undefined {
  const path = pathOf(repoRoot, unit);
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<BuildRun> | null;
    if (typeof value?.args === "object" && typeof value.answers === "object") return value as BuildRun;
  } catch {
    // 下で同じ案内を出す
  }
  throw new HikyakuError(`ビルドの入力の控えを読めません: ${path}`, "消して、build input --continuing で始め直してください。");
}

export function writeBuildRun(repoRoot: string, unit: string, run: BuildRun): void {
  const path = pathOf(repoRoot, unit);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(run, null, 2)}\n`, "utf8");
}

/** `B1:レビュー=fix:Q13 の答えに沿って直す`（1行1件） */
export function parseAnswers(source: string): Record<string, BuildAnswer> {
  const answers: Record<string, BuildAnswer> = {};
  for (const line of source.split("\n").map((raw) => raw.trim()).filter((raw) => raw !== "")) {
    const match = /^([^=]+)=(fix|accept)\s*[:：]\s*(.+)$/.exec(line);
    if (match?.[1]?.trim() === AI_ANSWERS_KEY) throw new HikyakuError(`答えのキーに使えません: ${AI_ANSWERS_KEY}`);
    if (match === null) throw new HikyakuError(`答えを読めません: ${line}`, '形: --answer "B1:レビュー=fix:Q13 の答えに沿って直す"（キーは stops の answerKey。複数は改行で区切る）');
    answers[(match[1] as string).trim()] = { action: match[2] as BuildAnswer["action"], text: match[3] as string };
  }
  return answers;
}

/**
 * いまのセッションで、この入力から始めた Workflow の Run ID（最後のもの）。Claude Code が残す実行の記録から探す。
 * 記録の形は公開された仕様ではないので、読めなければ undefined（呼び出し側が、起動の結果の Run ID を使うよう案内する）
 */
export function findRunId(run: BuildRun, env: Record<string, string | undefined> = process.env): string | undefined {
  const session = env[CURRENT_SESSION_VARIABLE];
  if (session === undefined || session === "") return undefined;
  const found: { id: string; at: string }[] = [];
  for (const project of claudeProjectDirectories(env)) {
    const directory = join(project, session, "workflows");
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory).filter((entry) => /^wf_.*\.json$/.test(entry))) {
      try {
        const record = JSON.parse(readFileSync(join(directory, name), "utf8")) as { runId?: unknown; timestamp?: unknown; args?: unknown };
        const args = (typeof record.args === "string" ? JSON.parse(record.args) : record.args) as Partial<BuildInput> | null;
        if (typeof record.runId === "string" && args?.unit === run.args.unit && args.base === run.args.base) {
          found.push({ id: record.runId, at: String(record.timestamp ?? "") });
        }
      } catch {
        // 読めない記録は飛ばす
      }
    }
  }
  return found.sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.id;
}
