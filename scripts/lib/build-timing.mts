/**
 * ビルドの所要を、Claude Code が残す実行の記録から導く（#196）。保存はしない。
 *
 * 読むのは、時間・回数・量だけ。コマンドの文字列は、テストかどうかを見分けるためにだけ読み、出さない。ファイルの中身・
 * プロンプト・エージェントの返り値の本文も出さない（指摘は、重要度ごとの数だけを数える）。
 *
 * 記録の場所と形（Claude Code 2.1 で確かめたもの。公開された仕様ではない。前提は .hikyaku/constraints.md）:
 *
 *   {projects}/<project>/<session>.jsonl                               メインのセッション。1行1件で timestamp を持つ
 *   {projects}/<project>/<session>/workflows/<runId>.json              最後の起動の結果（args・startTime・durationMs）。再開のたびに上書きされる
 *   {projects}/<project>/<session>/subagents/workflows/<runId>/
 *     journal.jsonl                                                    エージェントを始めた順（started: agentId・label）と、返り値（result）。時刻は無い
 *     agent-<agentId>.jsonl                                            エージェントごとの記録。assistant の行に usage、tool_use と tool_result に時刻
 *     agent-<agentId>.meta.json                                        description（= label）
 *
 * 再開しても Run ID と置き場は変わらず、journal とエージェントの記録は足されていく。起動と再開の時刻は、メインの記録の
 * Workflow ツールの呼び出しから読む（停止ごとの時間は、ここからしか分からない）。
 *
 * 記録を読めない環境では、エージェントに開始と終了の印を記録させる（build input が marks を入力に入れ、build timing --mark が
 * .tmp/ に書く）。印からは所要だけが分かり、内訳は分からない
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { claudeProjectDirectories, currentSessionId } from "./session.mts";

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

export const BUILD_MARKS_EXCLUDE_LINE = "/.tmp/hikyaku-build-marks-*.jsonl";
/** 印のファイル（リポジトリルートから） */
export const buildMarksFile = (unit: string): string => `.tmp/hikyaku-build-marks-${unit}.jsonl`;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const time = (value: unknown): number | undefined => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
};

/** 1行ずつ読む。記録は1ファイルが数百 MB になりうるので、全体を文字列にしない。読めない行は飛ばす */
function eachRecord(path: string, visit: (record: Json) => void): boolean {
  let file: number;
  try {
    file = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const buffer = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    const flush = (line: string): void => {
      if (line.trim() === "") return;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isObject(parsed)) visit(parsed);
      } catch {
        // 書きかけの行・壊れた行は飛ばす
      }
    };
    for (;;) {
      const read = readSync(file, buffer, 0, buffer.length, null);
      if (read === 0) break;
      const lines = (rest + decoder.write(buffer.subarray(0, read))).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) flush(line);
    }
    flush(rest + decoder.end());
    return true;
  } catch {
    // ファイルではない（ディレクトリなど）・途中で読めなくなった
    return false;
  } finally {
    closeSync(file);
  }
}

function readJson(path: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 記録の中の content の配列（tool_use・tool_result・text） */
function blocks(record: Json): Json[] {
  const message = record["message"];
  const content = isObject(message) ? message["content"] : undefined;
  return Array.isArray(content) ? content.filter(isObject) : [];
}

// ---------------------------------------------------------------------------
// 記録を読めるか

/**
 * いまのセッションの実行の記録を読めない理由。読めるなら undefined。build input が、エージェントに印を記録させるかを
 * これで決める（LLM には選ばせない）
 */
export function recordsUnreadable(env: Env): string | undefined {
  const session = currentSessionId(env);
  if (session === undefined) return "いまのセッションの ID（CLAUDE_CODE_SESSION_ID）が分からない";
  const projects = claudeProjectDirectories(env);
  if (projects.length === 0) return "Claude Code の記録の置き場（projects/）が無い";
  const transcript = projects.map((project) => join(project, `${session}.jsonl`)).find((path) => existsSync(path));
  if (transcript === undefined) return "いまのセッションの記録（<session>.jsonl）が見つからない";
  let stamped = false;
  let seen = 0;
  eachRecord(transcript, (record) => {
    seen += 1;
    if (time(record["timestamp"]) !== undefined) stamped = true;
  });
  return seen > 0 && !stamped ? "セッションの記録に時刻（timestamp）が無い" : undefined;
}

// ---------------------------------------------------------------------------
// メインのセッションの記録

interface Launch {
  at: number;
  runId: string | undefined;
  /** 再開（resumeFromRunId を添えた起動） */
  resumed: boolean;
  unit: string | undefined;
  base: string | undefined;
  tests: string | undefined;
}

/** ユーザーの答えを待っていた区間 */
interface Wait { from: number; to: number }

interface MainRecord {
  launches: Launch[];
  waits: Wait[];
}

/** 人が書いたメッセージか。origin があればそれで、無い版では、ツールの結果・ホストが足した行・通知を除いて見分ける */
function isHuman(record: Json): boolean {
  if (record["type"] !== "user") return false;
  const origin = record["origin"];
  if (isObject(origin)) return origin["kind"] === "human";
  if (record["isMeta"] === true || record["rowSource"] !== undefined || record["sourceToolUseID"] !== undefined || record["toolUseResult"] !== undefined) return false;
  const message = record["message"];
  const content = isObject(message) ? message["content"] : undefined;
  if (Array.isArray(content) && content.some((block) => isObject(block) && block["type"] === "tool_result")) return false;
  const body = typeof content === "string" ? content : Array.isArray(content) ? content.filter(isObject).map((block) => text(block["text"]) ?? "").join("") : "";
  return body.trim() !== "" && !/^\s*[<[]/.test(body);
}

/** Workflow の起動の args（文字列で渡されていれば JSON として読む） */
function launchArgs(input: Json): Json {
  const raw = input["args"];
  if (isObject(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isObject(parsed)) return parsed;
    } catch {
      // 下で空として扱う
    }
  }
  return {};
}

function readMain(path: string): MainRecord | undefined {
  const launches = new Map<string, Launch>();
  const asked = new Map<string, number>();
  const waits: Wait[] = [];
  let lastActivity: number | undefined;
  const ok = eachRecord(path, (record) => {
    const at = time(record["timestamp"]);
    if (at === undefined) return;
    if (record["type"] === "assistant") {
      for (const block of blocks(record)) {
        if (block["type"] !== "tool_use") continue;
        const id = text(block["id"]);
        const input = isObject(block["input"]) ? block["input"] : {};
        if (id === undefined) continue;
        if (block["name"] === "Workflow") {
          const args = launchArgs(input);
          const resumeFrom = text(input["resumeFromRunId"]);
          launches.set(id, { at, runId: resumeFrom, resumed: resumeFrom !== undefined, unit: text(args["unit"]), base: text(args["base"]), tests: text(args["tests"]) });
        }
        // 選択肢で尋ねる問いは、ツールの呼び出しから結果までが待ち時間
        if (block["name"] === "AskUserQuestion") asked.set(id, at);
      }
      lastActivity = at;
      return;
    }
    if (record["type"] !== "user") return;
    if (isHuman(record)) {
      if (lastActivity !== undefined && at > lastActivity) waits.push({ from: lastActivity, to: at });
      lastActivity = at;
      return;
    }
    for (const block of blocks(record)) {
      const id = block["type"] === "tool_result" ? text(block["tool_use_id"]) : undefined;
      if (id === undefined) continue;
      const since = asked.get(id);
      if (since !== undefined) waits.push({ from: since, to: at });
      const launch = launches.get(id);
      if (launch === undefined) continue;
      const result = record["toolUseResult"];
      const body = typeof block["content"] === "string" ? block["content"] : JSON.stringify(block["content"] ?? "");
      launch.runId = (isObject(result) ? text(result["runId"]) : undefined) ?? /Run ID: (wf_[\w-]+)/.exec(body)?.[1] ?? launch.runId;
    }
    lastActivity = at;
  });
  return ok ? { launches: [...launches.values()].sort((a, b) => a.at - b.at), waits } : undefined;
}

// ---------------------------------------------------------------------------
// エージェントの記録

/** ラベルから読む、エージェントの種類（workflows/build.js の label と組） */
const KINDS = ["実装の続き", "実装", "検証", "レビュー", "セキュリティ", "直し", "2回目"] as const;
const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

interface Counted { count: number; ms: number }

export interface AgentTiming {
  run: string;
  /** 実装・検証・レビュー・セキュリティ・直し・2回目・実装の続き。読めないラベルは「その他」 */
  kind: string;
  builds: string[];
  /** 同じ種類・同じビルドで何回目か（始めた順） */
  nth: number;
  /** 終わらずにその場でやり直した回（:やり直し） */
  retry: boolean;
  /** 返り値があるか。journal を読めなければ null */
  finished: boolean | null;
  startedAt: string;
  durationMs: number;
  /** 前のエージェントが終わってから始まるまで（並行しているあいだと、停止をはさんだときは 0） */
  gapBeforeMs: number;
  /** テストのコマンド（全体のテストのコマンドと、ビルドの「確かめる」に当たるもの） */
  tests: Counted;
  /** ほかのコマンド */
  commands: Counted;
  /** 残り（読む・考える・書く時間） */
  restMs: number;
  /** 始めてから、最初にファイルを書くまで。書いていなければ null */
  firstWriteMs: number | null;
  /** モデルの呼び出しの数 */
  turns: number;
  /** 文脈のピーク（入力のトークン数の最大）。使用量の記録が無ければ null */
  contextPeak: number | null;
  /** 文脈の圧縮（圧縮の印か、入力が半分以下に減った回） */
  compactions: number;
}

/** ラベル（`直し B1`・`検証 B1, B2:やり直し`）を、種類とビルドに分ける */
export function parseLabel(label: string): { kind: string; builds: string[]; retry: boolean } {
  const retry = /[:：]やり直し$/.test(label);
  const plain = label.replace(/[:：]やり直し$/, "").trim();
  const kind = KINDS.find((name) => plain === name || plain.startsWith(`${name} `));
  return { kind: kind ?? "その他", builds: plain.match(/B\d+/g) ?? [], retry };
}

/** テストのコマンドの見分け。全体のコマンドと「確かめる」を && で分け、先頭の2語（`npm test`・`npx tsc`）を目印にする */
export function testSignatures(commands: string[]): string[] {
  // 場所を移る・環境を整えるだけの部分（`cd web && npm test` の `cd web`）は、目印にしない（ほかのコマンドまでテストに数えるため）
  const setup = /^(cd|pushd|popd|export|set|source|\.|echo|true)(\s|$)/;
  const parts = commands.flatMap((command) => command.split(/&&|\|\||;/)).map((part) => part.trim().replace(/^\(+\s*|\s*\)+$/g, "")).filter((part) => part !== "" && !setup.test(part));
  return [...new Set(parts.map((part) => part.split(/\s+/).filter((word) => !/^\w+=/.test(word)).slice(0, 2).join(" ")).filter((sign) => sign !== ""))];
}

interface AgentRead {
  start: number;
  end: number;
  tests: Counted;
  commands: Counted;
  firstWrite: number | undefined;
  turns: number;
  contextPeak: number | null;
  compactions: number;
}

/** 文脈が圧縮されたとみなす、入力の減り方。前の呼び出しの半分以下で、前が十分に大きいとき */
const COMPACT_FROM = 50_000;

function readAgent(path: string, signatures: string[]): AgentRead | undefined {
  let prompt: number | undefined;
  let first: number | undefined;
  let last: number | undefined;
  let answered = false;
  const calls = new Map<string, { at: number; test: boolean | undefined }>();
  const tests: Counted = { count: 0, ms: 0 };
  const commands: Counted = { count: 0, ms: 0 };
  let firstWrite: number | undefined;
  const requests = new Set<string>();
  let peak: number | null = null;
  let before: number | undefined;
  // 圧縮の印（区切りの行・要約の行）と、入力の減り。同じ圧縮を重ねて数えないよう、印があればそれを採る
  let boundaries = 0;
  let summaries = 0;
  let drops = 0;
  const ok = eachRecord(path, (record) => {
    const at = time(record["timestamp"]);
    if (at === undefined) return;
    first ??= at;
    last = at;
    if (record["type"] === "system" && record["subtype"] === "compact_boundary") boundaries += 1;
    if (record["isCompactSummary"] === true) summaries += 1;
    // 最初の assistant の手前の user が、渡された指示（その前には、セッションの始まりの行が写されている）
    if (record["type"] === "user" && !answered) prompt = at;
    if (record["type"] === "assistant") {
      answered = true;
      const message = isObject(record["message"]) ? record["message"] : {};
      const usage = isObject(message["usage"]) ? message["usage"] : undefined;
      const request = text(record["requestId"]) ?? text(message["id"]);
      if (usage !== undefined) {
        const size = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].reduce((sum, key) => sum + (typeof usage[key] === "number" ? (usage[key] as number) : 0), 0);
        peak = Math.max(peak ?? 0, size);
        // 同じ呼び出しの行（thinking と tool_use）は、同じ使用量を持つ
        if (request === undefined || !requests.has(request)) {
          if (before !== undefined && before >= COMPACT_FROM && size <= before / 2) drops += 1;
          before = size;
        }
      }
      if (request !== undefined) requests.add(request);
      for (const block of blocks(record)) {
        const id = block["type"] === "tool_use" ? text(block["id"]) : undefined;
        if (id === undefined) continue;
        const name = text(block["name"]) ?? "";
        if (WRITE_TOOLS.includes(name)) firstWrite ??= at;
        const input = isObject(block["input"]) ? block["input"] : {};
        const command = name === "Bash" ? text(input["command"]) : undefined;
        calls.set(id, { at, test: command === undefined ? undefined : signatures.some((sign) => command.includes(sign)) });
      }
      return;
    }
    for (const block of blocks(record)) {
      const call = block["type"] === "tool_result" ? calls.get(text(block["tool_use_id"]) ?? "") : undefined;
      if (call === undefined || call.test === undefined) continue;
      const into = call.test ? tests : commands;
      into.count += 1;
      into.ms += Math.max(0, at - call.at);
    }
  });
  const start = prompt ?? first;
  if (!ok || start === undefined || last === undefined) return undefined;
  return { start, end: last, tests, commands, firstWrite, turns: requests.size, contextPeak: peak, compactions: boundaries || summaries || drops };
}

// ---------------------------------------------------------------------------
// 実行をまとめる

interface RunFound {
  runId: string;
  session: string;
  /** subagents/workflows/<runId>/ */
  directory: string;
  main: MainRecord | undefined;
  base: string | undefined;
  tests: string | undefined;
}

interface TimingOptions {
  unit: string;
  env: Env;
  /** そのコミットがこのリポジトリにあるか（同じ名前の作業単位を持つ、別のリポジトリの実行を除く） */
  hasCommit: (commit: string) => boolean;
  /** ビルドごとの「確かめる」のコマンド（テストの見分けに足す） */
  buildTests?: string[];
  session?: string | undefined;
  run?: string | undefined;
}

/** この作業単位のビルドの実行を、全プロジェクトの記録から探す */
function findRuns(options: TimingOptions): RunFound[] {
  const found: RunFound[] = [];
  for (const project of claudeProjectDirectories(options.env)) {
    let sessions: string[];
    try {
      sessions = readdirSync(project, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const session of sessions.filter((name) => options.session === undefined || name === options.session)) {
      const root = join(project, session, "subagents", "workflows");
      if (!existsSync(root)) continue;
      let ids: string[];
      try {
        ids = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^wf_/.test(entry.name)).map((entry) => entry.name);
      } catch {
        continue;
      }
      ids = ids.filter((id) => options.run === undefined || id === options.run);
      // 最後の起動の結果から、作業単位が分かる。違う作業単位の実行しか無いセッションは、メインの記録を読まない
      const saved = new Map(ids.map((id) => [id, launchArgs(readJson(join(project, session, "workflows", `${id}.json`)) ?? {})]));
      const candidates = ids.filter((id) => { const unit = text(saved.get(id)?.["unit"]); return unit === undefined || unit === options.unit; });
      if (candidates.length === 0) continue;
      const main = readMain(join(project, `${session}.jsonl`));
      for (const id of candidates) {
        const args = saved.get(id) ?? {};
        const launches = (main?.launches ?? []).filter((launch) => launch.runId === id);
        const unit = text(args["unit"]) ?? launches.find((launch) => launch.unit !== undefined)?.unit;
        const base = text(args["base"]) ?? launches.find((launch) => launch.base !== undefined)?.base;
        if (unit !== options.unit || base === undefined || !options.hasCommit(base)) continue;
        found.push({ runId: id, session, directory: join(root, id), main, base, tests: text(args["tests"]) ?? launches.find((launch) => launch.tests !== undefined)?.tests });
      }
    }
  }
  return found;
}

interface Journaled { agentId: string; label: string; finished: boolean | null; findings: Severity | undefined }
type Severity = { 高: number; 中: number; 低: number; 未達: number };

/** journal.jsonl の、始めた順のエージェント。無ければ meta.json の description をラベルにする（順は開始の時刻で並べ直す） */
function journaled(directory: string): Journaled[] {
  const agents = new Map<string, Journaled>();
  const read = eachRecord(join(directory, "journal.jsonl"), (record) => {
    const id = text(record["agentId"]);
    if (id === undefined) return;
    if (record["type"] === "started") agents.set(id, { agentId: id, label: text(record["label"]) ?? "", finished: false, findings: undefined });
    if (record["type"] === "result") {
      const agent = agents.get(id);
      if (agent === undefined) return;
      const result = record["result"];
      agent.finished = result !== null && result !== undefined;
      // 指摘は、重要度ごとの数だけを数える（本文は読まない）
      if (isObject(result) && Array.isArray(result["findings"])) {
        const count = (level: string): number => (result["findings"] as unknown[]).filter((finding) => isObject(finding) && finding["severity"] === level).length;
        agent.findings = { 高: count("高"), 中: count("中"), 低: count("低"), 未達: Array.isArray(result["unmet"]) ? result["unmet"].length : 0 };
      }
    }
  });
  if (read && agents.size > 0) return [...agents.values()];
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => /^agent-.+\.jsonl$/.test(name));
  } catch {
    return [];
  }
  return names.map((name) => {
    const id = name.slice("agent-".length, -".jsonl".length);
    return { agentId: id, label: text(readJson(join(directory, `agent-${id}.meta.json`))?.["description"]) ?? "", finished: null, findings: undefined };
  });
}

interface StopTiming {
  /** 止まった時刻（最後のエージェントが終わった時刻） */
  at: string;
  totalMs: number;
  /** ユーザーの答えを待っていた時間 */
  userWaitMs: number;
  /** メインのセッションが処理していた時間（止まった理由を読む・答えを決める・尋ねる・記録して再開する） */
  mainMs: number;
  /** ユーザーに尋ねた停止か */
  asked: boolean;
}

interface FindingCount { kind: string; builds: string[]; 高: number; 中: number; 低: number; 未達: number }

export interface BuildTiming {
  readable: true;
  source: "records";
  unit: string;
  runs: { runId: string; session: string; launches: number | null }[];
  agents: AgentTiming[];
  /** 停止ごとの時間。メインの記録を読めなければ null（そのときは、あいだの時間に含まれる） */
  stops: StopTiming[] | null;
  findings: FindingCount[];
  totals: { wallMs: number; agentsMs: number; stopsMs: number; betweenMs: number; testsMs: number; testRuns: number; unfinished: number; retries: number; compactions: number; contextMax: number | null };
  notices: string[];
}

interface Unreadable {
  readable: false;
  reason: string;
}

const overlap = (wait: Wait, from: number, to: number): number => Math.max(0, Math.min(wait.to, to) - Math.max(wait.from, from));

export function buildTiming(options: TimingOptions): BuildTiming | Unreadable {
  if (claudeProjectDirectories(options.env).length === 0) return { readable: false, reason: "Claude Code の記録の置き場（projects/）がありません" };
  const runs = findRuns(options);
  if (runs.length === 0) {
    return { readable: false, reason: `この作業単位（${options.unit}）のビルドの実行の記録が見つかりません（別の機械で実行した・記録の保存期間を過ぎた・記録の形が変わった、のどれか）` };
  }
  const notices: string[] = [];
  const agents: (AgentTiming & { start: number; end: number })[] = [];
  const findings: FindingCount[] = [];
  const launches: { at: number; main: MainRecord }[] = [];
  let stoppable = true;
  let unread = 0;
  for (const run of runs) {
    const signatures = testSignatures([...(run.tests === undefined ? [] : [run.tests]), ...(options.buildTests ?? [])]);
    const counts = new Map<string, number>();
    const rows: (AgentTiming & { start: number; end: number })[] = [];
    for (const entry of journaled(run.directory)) {
      const read = readAgent(join(run.directory, `agent-${entry.agentId}.jsonl`), signatures);
      if (read === undefined) { unread += 1; continue; }
      const label = parseLabel(entry.label);
      const duration = read.end - read.start;
      rows.push({
        run: run.runId, kind: label.kind, builds: label.builds, nth: 0, retry: label.retry, finished: entry.finished,
        startedAt: new Date(read.start).toISOString(), durationMs: duration, gapBeforeMs: 0,
        tests: read.tests, commands: read.commands, restMs: Math.max(0, duration - read.tests.ms - read.commands.ms),
        firstWriteMs: read.firstWrite === undefined ? null : Math.max(0, read.firstWrite - read.start),
        turns: read.turns, contextPeak: read.contextPeak, compactions: read.compactions,
        start: read.start, end: read.end,
      });
      if (entry.findings !== undefined) findings.push({ kind: label.kind, builds: label.builds, ...entry.findings });
    }
    // 何回目かは、始めた順に数える（journal が無いときに備えて、開始の時刻で並べてから）
    for (const row of rows.sort((a, b) => a.start - b.start)) {
      const key = `${row.kind} ${row.builds.join(",")}`;
      if (!row.retry) counts.set(key, (counts.get(key) ?? 0) + 1);
      row.nth = counts.get(key) ?? 1;
    }
    agents.push(...rows);
    if (run.main === undefined) stoppable = false;
    // 再開のほか、作業ツリーの続きから始め直した起動（--continuing）も、前のエージェントとのあいだは停止
    else launches.push(...run.main.launches.filter((launch) => launch.runId === run.runId).map((launch) => ({ at: launch.at, main: run.main as MainRecord })));
  }
  if (agents.length === 0) return { readable: false, reason: "ビルドの実行は見つかりましたが、エージェントの記録を読めません（記録の形が変わった可能性があります）" };
  if (unread > 0) notices.push(`記録を読めなかったエージェントが ${unread} 体あります（数に入っていません）`);
  if (!stoppable) notices.push("メインのセッションの記録を読めないので、停止の時間を分けられません（エージェントのあいだの時間に含まれます）");
  if (agents.some((agent) => agent.kind === "その他")) notices.push("種類を読めないラベルのエージェントがあります（その他）");

  agents.sort((a, b) => a.start - b.start);
  const stops: StopTiming[] = [];
  let busyUntil = agents[0]?.start ?? 0;
  let between = 0;
  for (const agent of agents) {
    if (agent.start > busyUntil) {
      const resumed = stoppable ? launches.find((launch) => launch.at >= busyUntil && launch.at <= agent.start) : undefined;
      if (resumed === undefined) {
        agent.gapBeforeMs = agent.start - busyUntil;
        between += agent.gapBeforeMs;
      } else {
        const total = agent.start - busyUntil;
        const wait = Math.min(total, resumed.main.waits.reduce((sum, item) => sum + overlap(item, busyUntil, agent.start), 0));
        stops.push({ at: new Date(busyUntil).toISOString(), totalMs: total, userWaitMs: wait, mainMs: total - wait, asked: wait > 0 });
      }
    }
    busyUntil = Math.max(busyUntil, agent.end);
  }
  const first = agents[0]?.start ?? 0;
  const sum = (pick: (agent: AgentTiming) => number): number => agents.reduce((total, agent) => total + pick(agent), 0);
  const peaks = agents.map((agent) => agent.contextPeak).filter((peak): peak is number => peak !== null);
  if (peaks.length === 0) notices.push("使用量の記録が無いので、文脈の実績は分かりません");
  const stopsMs = stops.reduce((total, stop) => total + stop.totalMs, 0);
  const wall = busyUntil - first;
  return {
    readable: true,
    source: "records",
    unit: options.unit,
    runs: runs.map((run) => ({ runId: run.runId, session: run.session, launches: run.main === undefined ? null : run.main.launches.filter((launch) => launch.runId === run.runId).length })),
    agents: agents.map(({ start: _start, end: _end, ...agent }) => agent),
    stops: stoppable ? stops : null,
    findings,
    totals: {
      wallMs: wall, agentsMs: Math.max(0, wall - stopsMs - between), stopsMs, betweenMs: between,
      testsMs: sum((agent) => agent.tests.ms), testRuns: sum((agent) => agent.tests.count),
      unfinished: agents.filter((agent) => agent.finished === false).length, retries: agents.filter((agent) => agent.retry).length,
      compactions: sum((agent) => agent.compactions), contextMax: peaks.length === 0 ? null : Math.max(...peaks),
    },
    notices,
  };
}

// ---------------------------------------------------------------------------
// 印（記録を読めないときの代わり）

interface Mark { at: string; label: string; edge: "start" | "end" }

export function appendMark(repoRoot: string, unit: string, label: string, edge: "start" | "end", now: Date = new Date()): Mark {
  const mark: Mark = { at: now.toISOString(), label, edge };
  const path = join(repoRoot, buildMarksFile(unit));
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(mark)}\n`, "utf8");
  return mark;
}

export interface MarkTiming {
  readable: true;
  source: "marks";
  unit: string;
  agents: { kind: string; builds: string[]; nth: number; retry: boolean; finished: boolean; startedAt: string; durationMs: number | null; gapBeforeMs: number }[];
  totals: { wallMs: number; agentsMs: number; unfinished: number };
  notices: string[];
}

/** 印から導く所要。start と end を、同じラベルの順に組にする。分かるのは所要だけで、内訳・文脈・停止の内訳は分からない */
export function markTiming(repoRoot: string, unit: string): MarkTiming | undefined {
  const path = join(repoRoot, buildMarksFile(unit));
  if (!existsSync(path)) return undefined;
  const open = new Map<string, number[]>();
  const rows: { label: string; start: number; end: number | undefined }[] = [];
  eachRecord(path, (record) => {
    const at = time(record["at"]);
    const label = text(record["label"]);
    if (at === undefined || label === undefined) return;
    if (record["edge"] === "start") {
      open.set(label, [...(open.get(label) ?? []), rows.length]);
      rows.push({ label, start: at, end: undefined });
    } else if (record["edge"] === "end") {
      // 直近の start と組にする（終わらなかったエージェントをやり直すと、同じラベルの start が続く。終わったのは後のほう）
      const index = open.get(label)?.pop();
      const row = index === undefined ? undefined : rows[index];
      if (row !== undefined) row.end = at;
    }
  });
  if (rows.length === 0) return undefined;
  rows.sort((a, b) => a.start - b.start);
  const counts = new Map<string, number>();
  let busyUntil = rows[0]?.start ?? 0;
  const agents = rows.map((row) => {
    const label = parseLabel(row.label);
    const key = `${label.kind} ${label.builds.join(",")}`;
    if (!label.retry) counts.set(key, (counts.get(key) ?? 0) + 1);
    const gap = Math.max(0, row.start - busyUntil);
    busyUntil = Math.max(busyUntil, row.end ?? row.start);
    return { kind: label.kind, builds: label.builds, nth: counts.get(key) ?? 1, retry: label.retry, finished: row.end !== undefined, startedAt: new Date(row.start).toISOString(), durationMs: row.end === undefined ? null : row.end - row.start, gapBeforeMs: gap };
  });
  const wall = busyUntil - (rows[0]?.start ?? 0);
  return {
    readable: true,
    source: "marks",
    unit,
    agents,
    totals: { wallMs: wall, agentsMs: Math.max(0, wall - agents.reduce((total, agent) => total + agent.gapBeforeMs, 0)), unfinished: agents.filter((agent) => !agent.finished).length },
    notices: ["実行の記録を読めないので、エージェントが記録した開始と終了の印から導いています。テストの時間・文脈の実績・停止の内訳は分かりません（あいだの時間に、停止が含まれます）"],
  };
}

// ---------------------------------------------------------------------------
// 表示

/** 所要の表示（`1時間05分`・`4分10秒`・`12秒`） */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}時間${String(minutes).padStart(2, "0")}分`;
  if (minutes > 0) return `${minutes}分${String(seconds % 60).padStart(2, "0")}秒`;
  return `${seconds}秒`;
}
