/**
 * コマンドライン引数の解析。
 *
 * --key value / --key=value / --flag（真偽値）に対応する。
 * 値を取らないフラグは BOOLEAN_FLAGS に列挙する（次のトークンを誤って値として
 * 食べてしまわないため）。
 */

import { HikyakuError } from "./errors.mts";

/** 値を取らないフラグ。足し忘れと消し忘れは tests/args.test.mts が、コマンドの読み方と突き合わせて確かめる */
export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "json",
  "dry-run",
  "help",
  "version",
  "active",
  "all",
  "require-cycle",
  "no-cycle",
  "ref",
  "full",
  "record",
  "check",
  "draft",
  "resume",
  "notes",
  "security",
  "continuing",
  "keep-branch",
  "facts",
]);

/** すべてのコマンドが受け付けるグローバルオプション */
export const GLOBAL_FLAGS: ReadonlySet<string> = new Set(["json", "root", "help", "version", "dry-run"]);

export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
  /** 同じオプションを2回以上渡したときの、値の並び（flags には最後の値だけが入る） */
  repeated?: Map<string, string[]>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const repeated = new Map<string, string[]>();
  const set = (name: string, value: string): void => {
    flags.set(name, value);
    repeated.set(name, [...(repeated.get(name) ?? []), value]);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;

    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (!token.startsWith("-")) {
      positional.push(token);
      continue;
    }

    const body = token.replace(/^--?/, "");
    const eq = body.indexOf("=");
    if (eq !== -1) {
      set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }

    if (BOOLEAN_FLAGS.has(body)) {
      flags.set(body, true);
      continue;
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) {
      flags.set(body, true);
      continue;
    }
    set(body, next);
    i += 1;
  }

  return { positional, flags, repeated };
}

export function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  if (value === undefined) return undefined;
  if (typeof value === "boolean") {
    throw new HikyakuError(`--${name} には値が必要です`);
  }
  return value;
}

/** 何回でも渡せるオプションの値（渡した順）。渡していなければ空 */
export function flagStrings(args: ParsedArgs, name: string): string[] {
  const value = flagString(args, name);
  return value === undefined ? [] : (args.repeated?.get(name) ?? [value]);
}

export function flagBoolean(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

/** カンマ区切りのリストを読む（--deps 1,2,3） */
export function flagList(args: ParsedArgs, name: string): string[] | undefined {
  const value = flagString(args, name);
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}
