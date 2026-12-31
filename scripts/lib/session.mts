/**
 * 現在のセッションと、Claude Code が残す記録の所在。
 *
 *   {CLAUDE_CONFIG_DIR|~/.claude}/projects/<cwd を変換した名前>/
 *   現在のセッションは CLAUDE_CODE_SESSION_ID で分かる
 *
 * 記録の形式は公開された仕様ではないので、ここでは場所だけを扱う。
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 現在のセッションを特定する環境変数 */
export const CURRENT_SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID";

type Env = Record<string, string | undefined>;

/** 現在のセッションの ID。環境変数が無ければ undefined */
export function currentSessionId(env: Env): string | undefined {
  const id = env[CURRENT_SESSION_VARIABLE];
  return id === undefined || id === "" ? undefined : id;
}

/** Claude Code が、プロジェクトごとの記録を置くディレクトリ */
export function claudeProjectDirectories(env: Env): string[] {
  const configDir = env["CLAUDE_CONFIG_DIR"];
  const directory = join(configDir === undefined || configDir === "" ? join(homedir(), ".claude") : configDir, "projects");
  if (!existsSync(directory)) return [];
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(directory, entry.name));
  } catch {
    return [];
  }
}
