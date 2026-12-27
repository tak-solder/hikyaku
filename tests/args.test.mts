import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BOOLEAN_FLAGS, flagBoolean, flagList, flagString, parseArgs } from "../scripts/lib/args.mts";
import "../scripts/lib/ledger.mts";
import { allCommands } from "../scripts/lib/registry.mts";
import { HikyakuError } from "../scripts/lib/errors.mts";

test("引数: 値付きオプションと真偽値フラグを混在できる", () => {
  const args = parseArgs(["cycle", "new", "--json", "001", "--title=認証", "--ticket", "3", "--dry-run"]);
  assert.deepEqual(args.positional, ["cycle", "new", "001"]);
  assert.equal(flagString(args, "title"), "認証");
  assert.equal(flagString(args, "ticket"), "3");
  assert.equal(flagBoolean(args, "json"), true);
  assert.equal(flagBoolean(args, "dry-run"), true);
  assert.equal(flagBoolean(args, "all"), false);
  assert.equal(flagString(args, "root"), undefined);
});

test("引数: -- 以降をオプションとして解釈しない", () => {
  const args = parseArgs(["--root=docs/hikyaku", "--", "--json", "-1"]);
  assert.deepEqual(args.positional, ["--json", "-1"]);
  assert.equal(flagBoolean(args, "json"), false);
});

test("引数: 必須値が無ければ次のフラグを消費せずエラーにする", () => {
  const args = parseArgs(["--root", "--json"]);
  assert.throws(() => flagString(args, "root"), HikyakuError);
  assert.equal(flagBoolean(args, "json"), true);
});

test("引数: --keep-branch と --facts は後ろの位置引数を値として食べない", () => {
  const start = parseArgs(["start", "through", "--keep-branch", "001-auth"]);
  assert.deepEqual(start.positional, ["start", "through", "001-auth"]);
  assert.equal(flagBoolean(start, "keep-branch"), true);
  const update = parseArgs(["pr", "update-body", "--facts", "through", "--pr", "12"]);
  assert.deepEqual(update.positional, ["pr", "update-body", "through"]);
  assert.equal(flagBoolean(update, "facts"), true);
});

const scriptsDirectory = fileURLToPath(new URL("../scripts/", import.meta.url));

function scriptSources(): string[] {
  return readdirSync(scriptsDirectory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mts"))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
}

test("引数: 真偽値として読むフラグと BOOLEAN_FLAGS が一致する（足し忘れは位置引数を食べ、消し忘れは死んだフラグを残す）", () => {
  const read = new Set<string>();
  for (const source of scriptSources()) {
    for (const match of source.matchAll(/flagBoolean\(\w+, "([a-z-]+)"\)|flags\.get\("([a-z-]+)"\) === true/g)) {
      read.add((match[1] ?? match[2]) as string);
    }
  }
  assert.deepEqual([...read].sort(), [...BOOLEAN_FLAGS].sort());
});

test("引数: options を宣言していないコマンドは、ほかの担当が直すまでの2つだけ（宣言が無いと、知らないオプションを黙って無視する）", async () => {
  for (const entry of readdirSync(join(scriptsDirectory, "commands"))) await import(`../scripts/commands/${entry}`);
  const undeclared = allCommands().filter((command) => command.options === undefined).map((command) => command.name);
  assert.deepEqual(undeclared.sort(), ["external ref", "external sync"]);
});

test("引数: リストの空要素と前後の空白を除去する", () => {
  assert.deepEqual(flagList(parseArgs(["--deps=1, 2,,3, "]), "deps"), ["1", "2", "3"]);
  assert.deepEqual(flagList(parseArgs(["--deps="]), "deps"), []);
  assert.equal(flagList(parseArgs([]), "deps"), undefined);
});
