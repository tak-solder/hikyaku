import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function sources(directory: string): { path: string; text: string }[] {
  return readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(mts|mjs)$/.test(entry.name))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return { path: relative(root, path).split("\\").join("/"), text: readFileSync(path, "utf8") };
    });
}

/**
 * 消すかどうかの判断を待っている export。ここに足すのは、消すかを決めている途中のものだけ。
 * 使わなくなった export は、ここに足さずに export を外すか、定義ごと消す
 */
const KNOWN: string[] = [
  "scripts/lib/risk.mts: ceilingAxes",
];

test("scripts: export した名前は、定義したファイルのほかに scripts/ か tests/ のどこかで使われている", () => {
  const scripts = sources("scripts");
  // このファイルの KNOWN に書いた名前を、使われていると数えない
  const all = [...scripts, ...sources("tests").filter((file) => file.path !== "tests/exports.test.mts")];
  const unused: string[] = [];
  for (const file of scripts) {
    const names = [...file.text.matchAll(/^export (?:async )?(?:const|let|function\*?|class|type|interface) ([A-Za-z_$][\w$]*)/gm)].map((match) => match[1] as string);
    for (const match of file.text.matchAll(/^export \{([^}]*)\}/gm)) {
      names.push(...(match[1] as string).split(",").map((name) => name.trim().split(/\s+as\s+/).pop() as string).filter((name) => name !== ""));
    }
    for (const name of names) {
      const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`);
      if (!all.some((other) => other.path !== file.path && word.test(other.text))) unused.push(`${file.path}: ${name}`);
    }
  }
  assert.deepEqual(unused.sort(), [...KNOWN].sort(), "ほかのファイルから使わない名前は export を外す（使わない定義なら消す）");
});
