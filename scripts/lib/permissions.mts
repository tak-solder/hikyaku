/**
 * Claude Code の settings の ask / deny と、conductor の子に許可するツールの重なり（#49）。
 *
 * conductor の子（claude -p）は承認の手段を持たないので、settings の permissions.ask に当たるツールの呼び出しは
 * 自動で拒否される。ask は --allowedTools の allow より優先するので、[conductor] allowed_tools で許可したつもりの
 * コマンドが止まる。deny も allow より優先する。サイクルを始める前（init・doctor・conductor asks）に気づけるよう、
 * 重なる規則を警告として並べる。
 *
 * 比べるのは規則の文字列だけで、Claude Code の判定を完全には再現しない（ワイルドカード・複合コマンドの分割・
 * Read / Edit のパス規則・管理者ポリシーは扱わない）。だから「重なりが無い」とは言い切らず、警告にとどめる。
 *
 *   ask   子に許可する全ツール（既定と [conductor] allowed_tools）と比べる。対話なら尋ねられるものが子では拒まれる
 *   deny  [conductor] allowed_tools と比べる。既定の Read と deny の Read(.env) のような、意図した制限は警告しない
 *   両方  子が許可の規則を持たずに auto の安全判定で実行する git の操作（AUTO_JUDGED_COMMANDS）と比べる。
 *         ask と deny は auto の判定より優先するので、git push を ask に入れていると子は push できずに止まる
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type RuleKind = "ask" | "deny";

export interface SettingsRule {
  /** どの settings か（ユーザー・プロジェクト・ローカル） */
  source: string;
  path: string;
  kind: RuleKind;
  rule: string;
}

export interface SettingsFile {
  source: string;
  path: string;
}

/**
 * 子が許可の規則を持たずに実行する（--permission-mode auto の安全判定にかける）git の操作。成果物のコミット・push、
 * 統合の回の取り込み、ブランチの確認に使う。--allowedTools には入れない（git・gh は判定を通すため既定では許可しない）
 */
export const AUTO_JUDGED_COMMANDS = [
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git push:*)",
  "Bash(git fetch:*)",
  "Bash(git merge:*)",
  "Bash(git switch:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git rev-parse:*)",
];

export interface PermissionConflict {
  /** 子に許可するツールの規則（via が auto なら、子が auto の判定で実行する操作） */
  allowed: string;
  /** allow … 子に許可するツール / auto … 子が許可の規則を持たずに auto の判定で実行する操作 */
  via: "allow" | "auto";
  /** 重なる settings の規則 */
  rule: string;
  kind: RuleKind;
  source: string;
  /** overlap … 文字列から重なると分かる / unknown … 同じツールで、重なるかを判定できない */
  certainty: "overlap" | "unknown";
}

/** 読む settings（ユーザー・プロジェクト・ローカル）。管理者ポリシーは読まない */
export function settingsFiles(repoRoot: string, env: NodeJS.ProcessEnv = process.env): SettingsFile[] {
  const configDir = env["CLAUDE_CONFIG_DIR"] !== undefined && env["CLAUDE_CONFIG_DIR"] !== "" ? env["CLAUDE_CONFIG_DIR"] : join(homedir(), ".claude");
  return [
    { source: "ユーザー", path: join(configDir, "settings.json") },
    { source: "プロジェクト", path: join(repoRoot, ".claude", "settings.json") },
    { source: "ローカル", path: join(repoRoot, ".claude", "settings.local.json") },
  ];
}

/** settings の permissions.ask / deny を集める。読めない・形の違うファイルは problems に入れて飛ばす */
export function readSettingsRules(files: SettingsFile[]): { rules: SettingsRule[]; problems: string[] } {
  const rules: SettingsRule[] = [];
  const problems: string[] = [];
  for (const file of files) {
    if (!existsSync(file.path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file.path, "utf8"));
    } catch (error) {
      problems.push(`${file.path} を読めません: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const permissions = isObject(parsed) ? parsed["permissions"] : undefined;
    if (!isObject(permissions)) continue;
    for (const kind of ["ask", "deny"] as const) {
      const list = permissions[kind];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        problems.push(`${file.path} の permissions.${kind} が配列ではありません`);
        continue;
      }
      for (const rule of list) {
        if (typeof rule === "string" && rule.trim() !== "") rules.push({ source: file.source, path: file.path, kind, rule: rule.trim() });
      }
    }
  }
  return { rules, problems };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `Tool` か `Tool(spec)` を分ける */
export function parseRule(rule: string): { tool: string; spec: string | undefined } {
  const match = /^([^()]+?)\s*\((.*)\)\s*$/s.exec(rule);
  if (match === null) return { tool: rule.trim(), spec: undefined };
  return { tool: (match[1] as string).trim(), spec: (match[2] as string).trim() };
}

type BashPattern = { kind: "all" } | { kind: "exact"; text: string } | { kind: "prefix"; text: string } | { kind: "unknown" };

/**
 * Bash の規則の中身。`cmd:*`（前方一致）と、末尾の ` *`（前方一致）、`*` を含まない完全一致だけを読み、
 * それ以外のワイルドカードは判定できないとする
 */
export function bashPattern(spec: string | undefined): BashPattern {
  if (spec === undefined || spec === "" || spec === "*") return { kind: "all" };
  if (spec.endsWith(":*") && !spec.slice(0, -2).includes("*")) return { kind: "prefix", text: spec.slice(0, -2).trim() };
  if (spec.endsWith(" *") && !spec.slice(0, -2).includes("*")) return { kind: "prefix", text: spec.slice(0, -2).trim() };
  if (!spec.includes("*")) return { kind: "exact", text: spec };
  return { kind: "unknown" };
}

/** 2つの規則が同じ呼び出しに当たりうるか */
export function overlapOf(allowed: string, rule: string): "overlap" | "none" | "unknown" {
  const a = parseRule(allowed);
  const b = parseRule(rule);
  if (a.tool !== b.tool) return "none";
  if (a.tool !== "Bash") {
    if (a.spec === undefined || b.spec === undefined || a.spec === b.spec) return "overlap";
    return "unknown";
  }
  const x = bashPattern(a.spec);
  const y = bashPattern(b.spec);
  if (x.kind === "all" || y.kind === "all") return "overlap";
  if (x.kind === "unknown" || y.kind === "unknown") return "unknown";
  if (x.kind === "exact" && y.kind === "exact") return x.text === y.text ? "overlap" : "none";
  if (x.kind === "exact") return x.text.startsWith(y.text) ? "overlap" : "none";
  if (y.kind === "exact") return y.text.startsWith(x.text) ? "overlap" : "none";
  return x.text.startsWith(y.text) || y.text.startsWith(x.text) ? "overlap" : "none";
}

/**
 * 重なる規則。ask は allowedAll（子に許可する全ツール）と、deny は configured（[conductor] allowed_tools）と比べる。
 * 判定できない組（unknown）は、Bash の規則どうしのときだけ並べる（Read / Edit のパス規則は数が多く、警告が埋もれる）
 */
export function permissionConflicts(allowedAll: string[], configured: string[], rules: SettingsRule[]): PermissionConflict[] {
  const conflicts: PermissionConflict[] = [];
  for (const rule of rules) {
    const targets: Array<{ allowed: string; via: "allow" | "auto" }> = [
      ...(rule.kind === "ask" ? allowedAll : configured).map((allowed) => ({ allowed, via: "allow" as const })),
      ...AUTO_JUDGED_COMMANDS.map((allowed) => ({ allowed, via: "auto" as const })),
    ];
    for (const { allowed, via } of targets) {
      const overlap = overlapOf(allowed, rule.rule);
      if (overlap === "none") continue;
      if (overlap === "unknown" && parseRule(rule.rule).tool !== "Bash") continue;
      conflicts.push({ allowed, via, rule: rule.rule, kind: rule.kind, source: rule.source, certainty: overlap });
    }
  }
  return conflicts;
}

/** 1件1行の説明 */
export function conflictLine(conflict: PermissionConflict): string {
  const effect = conflict.via === "auto"
    ? conflict.kind === "ask"
      ? "auto の判定より ask が優先するので、conductor の子では尋ねられずに拒否されます"
      : "auto の判定より deny が優先するので拒否されます"
    : conflict.kind === "ask" ? "conductor の子では尋ねられずに拒否されます" : "allow より deny が優先するので拒否されます";
  const certainty = conflict.certainty === "overlap" ? "" : "（重なるかを判定できません。ワイルドカードを含む規則）";
  const target = conflict.via === "auto" ? `子が auto の判定で実行する ${conflict.allowed}` : `子に許可する ${conflict.allowed}`;
  return `${conflict.source}の settings の ${conflict.kind} の ${conflict.rule} が、${target} と重なります。${effect}${certainty}`;
}
