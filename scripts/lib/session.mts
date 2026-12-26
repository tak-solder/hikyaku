/**
 * セッションのコンテキスト実測。
 *
 * 予測ピーク（メインセッションのコンテキストのピーク）と突き合わせる実測を、
 * Claude Code が残すトランスクリプトから読む（#68）。読むのはメインセッションだけで、
 * サブエージェントはウィンドウが別なのでコンパクションの判断に関わらない。
 *
 *   {CLAUDE_CONFIG_DIR|~/.claude}/projects/<cwd を変換した名前>/<session>.jsonl
 *   現在のセッションは CLAUDE_CODE_SESSION_ID がファイル名と一致する
 *
 * 形式は公開された仕様ではない。読めない・見つからないときは推測で
 * 埋めず、「計測不可」とその理由を返す。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** 記録のホスト。v3 で Codex の計測を外したので Claude Code だけ */
export type SessionHost = "claude-code";

/** 現在のセッションを特定する環境変数 */
export const CURRENT_SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID";

export interface SessionMeasure {
  host: SessionHost;
  /** Claude Code の version */
  hostVersion: string | undefined;
  /** Claude Code の entrypoint */
  client: string | undefined;
  path: string;
  sessionId: string | undefined;
  /** 呼び出しが最も多かったモデル */
  model: string | undefined;
  models: string[];
  /** 呼び出しごとのコンテキストの最大値 */
  peak: number;
  /** 最初の呼び出しのコンテキスト（開始時の固定分） */
  first: number;
  /** 最後の呼び出しのコンテキスト */
  latest: number;
  calls: number;
  outputTokens: number;
  compactions: number;
  /** ブランチごとの呼び出し回数 */
  callsByBranch: Record<string, number>;
  cwd: string | undefined;
  startedAt: string | undefined;
  endedAt: string | undefined;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function* jsonLines(text: string): Generator<Json> {
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = asObject(JSON.parse(line));
      if (parsed !== undefined) yield parsed;
    } catch {
      // 書き込み途中の末尾行などは読み飛ばす
    }
  }
}

function mostFrequent(counts: Map<string, number>): string | undefined {
  let best: string | undefined;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

interface CallSample {
  context: number;
  output: number;
}

function summarize(samples: CallSample[]): Pick<SessionMeasure, "peak" | "first" | "latest" | "calls" | "outputTokens"> {
  return {
    peak: samples.reduce((max, s) => Math.max(max, s.context), 0),
    first: samples[0]?.context ?? 0,
    latest: samples[samples.length - 1]?.context ?? 0,
    calls: samples.length,
    outputTokens: samples.reduce((sum, s) => sum + s.output, 0),
  };
}

/**
 * Claude Code のトランスクリプトを読む。
 *
 * type=="assistant" で isSidechain でない行を message.id で重複除去し（1回の応答が
 * 内容ブロックごとに複数行になる）、input + cache_creation + cache_read を
 * その呼び出しのコンテキストとする。コンパクションは compact_boundary の行だけを
 * 数える（直後の isCompactSummary の行も数えると二重になる）。
 * 呼び出しが1件も無ければ undefined。
 */
export function parseClaudeTranscript(text: string, path: string): SessionMeasure | undefined {
  const calls = new Map<string, CallSample & { model: string; branch: string | undefined }>();
  let compactions = 0;
  let version: string | undefined;
  let entrypoint: string | undefined;
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;

  for (const line of jsonLines(text)) {
    if (line["isSidechain"] === true) continue;
    const timestamp = asString(line["timestamp"]);
    if (timestamp !== undefined) {
      startedAt ??= timestamp;
      endedAt = timestamp;
    }
    sessionId ??= asString(line["sessionId"]);
    cwd ??= asString(line["cwd"]);
    version = asString(line["version"]) ?? version;
    entrypoint = asString(line["entrypoint"]) ?? entrypoint;

    if (line["type"] === "system" && line["subtype"] === "compact_boundary") {
      compactions += 1;
      continue;
    }
    if (line["type"] !== "assistant") continue;
    const message = asObject(line["message"]);
    const usage = asObject(message?.["usage"]);
    if (message === undefined || usage === undefined) continue;
    const model = asString(message["model"]) ?? "unknown";
    // API エラーなどの合成メッセージは呼び出しではない
    if (model === "<synthetic>") continue;
    const context =
      asNumber(usage["input_tokens"]) +
      asNumber(usage["cache_creation_input_tokens"]) +
      asNumber(usage["cache_read_input_tokens"]);
    if (context <= 0) continue;
    const id = asString(message["id"]) ?? asString(line["uuid"]) ?? `line-${calls.size}`;
    const output = asNumber(usage["output_tokens"]);
    const existing = calls.get(id);
    if (existing === undefined) {
      calls.set(id, { context, output, model, branch: asString(line["gitBranch"]) });
    } else {
      // 同じ応答の後の行ほど output_tokens が確定に近い
      existing.output = Math.max(existing.output, output);
    }
  }

  if (calls.size === 0) return undefined;

  const samples = [...calls.values()];
  const modelCounts = new Map<string, number>();
  const callsByBranch: Record<string, number> = {};
  for (const call of samples) {
    modelCounts.set(call.model, (modelCounts.get(call.model) ?? 0) + 1);
    if (call.branch !== undefined) callsByBranch[call.branch] = (callsByBranch[call.branch] ?? 0) + 1;
  }

  return {
    host: "claude-code",
    hostVersion: version,
    client: entrypoint,
    path,
    sessionId: sessionId ?? basename(path, ".jsonl"),
    model: mostFrequent(modelCounts),
    models: [...modelCounts.keys()],
    ...summarize(samples),
    compactions,
    callsByBranch,
    cwd,
    startedAt,
    endedAt,
  };
}

// ---------------------------------------------------------------------------
// 記録の所在

export type Env = Record<string, string | undefined>;

export function claudeConfigDir(env: Env): string {
  return asString(env["CLAUDE_CONFIG_DIR"]) ?? join(homedir(), ".claude");
}

function listDirectories(directory: string): string[] {
  if (!existsSync(directory)) return [];
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(directory, entry.name));
  } catch {
    return [];
  }
}

/** Claude Code が、プロジェクトごとの記録を置くディレクトリ */
export function claudeProjectDirectories(env: Env): string[] {
  return listDirectories(join(claudeConfigDir(env), "projects"));
}

export function findClaudeTranscript(env: Env, sessionId: string): string | undefined {
  for (const directory of listDirectories(join(claudeConfigDir(env), "projects"))) {
    const candidate = join(directory, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function readMeasure(path: string): SessionMeasure | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  return parseClaudeTranscript(text, path);
}

// ---------------------------------------------------------------------------
// 現在のセッション

export interface CurrentLookup {
  id: string;
  /** トランスクリプトのパス。見つからなければ undefined */
  path: string | undefined;
}

/** 環境変数から現在のセッションの記録を探す。変数が無ければ undefined */
export function lookupCurrent(env: Env): CurrentLookup | undefined {
  const id = asString(env[CURRENT_SESSION_VARIABLE]);
  return id === undefined ? undefined : { id, path: findClaudeTranscript(env, id) };
}

/** 現在のセッションの記録が見つからないときの理由。推測で埋めないために文で返す */
export function describeMissingCurrent(env: Env, lookup: CurrentLookup | undefined): string {
  if (lookup === undefined) {
    return `現在のセッションを特定できません（${CURRENT_SESSION_VARIABLE} が設定されていません）`;
  }
  return `Claude Code のトランスクリプトが見つかりません: ${join(claudeConfigDir(env), "projects", "*", `${lookup.id}.jsonl`)}`;
}

// ---------------------------------------------------------------------------
// 報告した時点の実測（step report）

export interface CurrentContext {
  /** 現在のセッションの ID。環境変数が無ければ undefined */
  sessionId: string | undefined;
  /** 最後の呼び出しのコンテキスト。計測できなければ undefined */
  tokens: number | undefined;
  model: string | undefined;
  /** 計測できなかった理由 */
  reason: string | undefined;
}

/** 現在のセッションのコンテキストを測る。読めなければ推測せず理由を返す */
export function measureCurrent(env: Env): CurrentContext {
  const lookup = lookupCurrent(env);
  const sessionId = lookup?.id;
  if (lookup?.path === undefined) {
    return { sessionId, tokens: undefined, model: undefined, reason: describeMissingCurrent(env, lookup) };
  }
  const measure = readMeasure(lookup.path);
  if (measure === undefined) {
    return {
      sessionId, tokens: undefined, model: undefined,
      reason: `API 呼び出しの記録がまだありません: ${lookup.path}`,
    };
  }
  return { sessionId, tokens: measure.latest, model: measure.model, reason: undefined };
}
