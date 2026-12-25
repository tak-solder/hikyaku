#!/usr/bin/env node
/**
 * Hikyaku CLI — ワークフローの決定的な処理を担う。
 *
 *   スクリプト = 計算・解析・整形・検証
 *   LLM        = 判断・生成・対話
 *
 * 承認はこのスクリプトでは扱わない。書き込みコマンドは --dry-run で
 * 「何が起きるか」を返し、承認を取るのは常に呼び出し元のスキル。
 *
 * スキルからの呼び出しは Windows と古い Node を考慮して node 経由で統一する:
 *   node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" <command>
 */

import { existsSync, statSync } from "node:fs";
import { flagBoolean, flagString, parseArgs } from "./lib/args.mts";
import { EXIT_ERROR, EXIT_OK, EXIT_VALIDATION, HikyakuError, ValidationError } from "./lib/errors.mts";
import { isJsonMode, setJsonMode } from "./lib/output.mts";
import { fromInvocation, pluginVersion, setInvocationCwd } from "./lib/paths.mts";

/** ファイルを指すフラグ。--cwd で作業ディレクトリを移しても、起動した場所から解決する */
const PATH_FLAGS = ["message", "out", "body-file", "transcript"];
import { assertArguments, renderCommandHelp, renderOverview, resolveCommand } from "./lib/registry.mts";

// コマンドの登録（import の副作用で register される）
import "./commands/meta.mts";
import "./commands/config.mts";
import "./commands/doctor.mts";
import "./commands/docs.mts";
import "./commands/init.mts";
import "./commands/cycle.mts";
import "./commands/tasklist.mts";
import "./commands/next.mts";
import "./commands/context.mts";
import "./commands/promotions.mts";
import "./commands/feedback.mts";
import "./commands/rules.mts";
import "./commands/areas.mts";
import "./commands/validate.mts";
import "./commands/external.mts";
import "./commands/naming.mts";
import "./commands/start.mts";
import "./commands/tokens.mts";
import "./commands/conductor.mts";
import "./commands/conductor-parallel.mts";
import "./commands/reviewers.mts";
import "./commands/pr-ready.mts";
import "./commands/pr-body.mts";
import "./commands/pr-create.mts";
import "./commands/review.mts";
import "./commands/step.mts";
import "./commands/patch.mts";
import "./commands/ledger.mts";
import "./commands/diff.mts";
import "./commands/through.mts";
import "./commands/gate.mts";
import "./commands/spike.mts";
import "./commands/revisits.mts";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  setJsonMode(flagBoolean(args, "json"));

  // そのディレクトリで実行したものとして扱う。conductor の監督が、自分の作業ディレクトリを動かさずに
  // ビルドの worktree を読むため（リポジトリ・ブランチ・サイクルはすべて作業ディレクトリから導く）
  // ファイルを指すフラグは、移る前の場所から解決する（監督がスクラッチパッドに書いた回答などを指すため）
  setInvocationCwd(process.cwd());
  const cwd = flagString(args, "cwd");
  if (cwd !== undefined) {
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new HikyakuError(`--cwd のディレクトリがありません: ${cwd}`);
    for (const name of PATH_FLAGS) {
      const value = args.flags.get(name);
      if (typeof value === "string" && value !== "") args.flags.set(name, fromInvocation(value));
    }
    process.chdir(cwd);
  }

  if (flagBoolean(args, "version")) {
    process.stdout.write(`${pluginVersion()}\n`);
    return EXIT_OK;
  }

  if (args.positional.length === 0) {
    // --help は明示的な要求なので stdout・終了コード 0。
    // 引数なしは usage を出して 1（git と同じ挙動）
    if (flagBoolean(args, "help")) {
      process.stdout.write(`${renderOverview(pluginVersion())}\n`);
      return EXIT_OK;
    }
    process.stderr.write(`${renderOverview(pluginVersion())}\n`);
    return EXIT_ERROR;
  }

  const { command, operands } = resolveCommand(args.positional);

  if (flagBoolean(args, "help")) {
    process.stdout.write(`${renderCommandHelp(command)}\n`);
    return EXIT_OK;
  }

  assertArguments(command, args, operands);
  await command.run({ args, operands });
  return EXIT_OK;
}

function report(error: unknown): number {
  if (error instanceof ValidationError) {
    if (isJsonMode()) {
      process.stderr.write(`${JSON.stringify({ ok: false, problems: error.problems }, null, 2)}\n`);
    } else {
      process.stderr.write(`\n検証に失敗しました:\n`);
      for (const problem of error.problems) process.stderr.write(`  - ${problem}\n`);
    }
    return EXIT_VALIDATION;
  }

  if (error instanceof HikyakuError) {
    process.stderr.write(`error: ${error.message}\n`);
    if (error.hint) process.stderr.write(`${error.hint}\n`);
    return EXIT_ERROR;
  }

  process.stderr.write(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  return EXIT_ERROR;
}

try {
  process.exitCode = await main();
} catch (error) {
  process.exitCode = report(error);
}
