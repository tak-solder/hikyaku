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
 * ほかの担当が消す予定の export（統合のときに空にする）。ここに足すのは、消すと決まっていて、まだ消せないものだけ。
 * 使わなくなった export は、ここに足さずに export を外すか、定義ごと消す
 */
const KNOWN: string[] = [
  "scripts/lib/gate-brief.mts: ACCEPTED_RISKS_HEADING",
  "scripts/lib/gate-brief.mts: BoundaryHit",
  "scripts/lib/gate-brief.mts: DECISIONS_HEADING",
  "scripts/lib/gate-brief.mts: G1Brief",
  "scripts/lib/gate-brief.mts: G4Texts",
  "scripts/lib/gate-brief.mts: OPERATIONS_HEADING",
  "scripts/lib/gate-brief.mts: UNVERIFIED_NOTICE",
  "scripts/lib/git.mts: BaseFreshness",
  "scripts/lib/git.mts: CommitSummary",
  "scripts/lib/git.mts: DiffFile",
  "scripts/lib/git.mts: DiffStats",
  "scripts/lib/git.mts: FileAtRef",
  "scripts/lib/git.mts: FileAtRefState",
  "scripts/lib/git.mts: KnownBranch",
  "scripts/lib/git.mts: NameStatusCode",
  "scripts/lib/git.mts: NameStatusEntry",
  "scripts/lib/git.mts: RemoteBranches",
  "scripts/lib/git.mts: baseFreshness",
  "scripts/lib/git.mts: diffStats",
  "scripts/lib/git.mts: fetchBaseRef",
  "scripts/lib/git.mts: gitPath",
  "scripts/lib/git.mts: mainWorktreeRoot",
  "scripts/lib/git.mts: nearestAncestorBranch",
  "scripts/lib/git.mts: originHeadRef",
  "scripts/lib/git.mts: readFileAtDefaultBranch",
  "scripts/lib/git.mts: readFilesAtRef",
  "scripts/lib/git.mts: worktreePaths",
  "scripts/lib/markdown.mts: MarkdownTable",
  "scripts/lib/markdown.mts: escapeCell",
  "scripts/lib/promotions.mts: CONSENT_TARGETS",
  "scripts/lib/promotions.mts: ConsentChange",
  "scripts/lib/promotions.mts: ConsentTarget",
  "scripts/lib/promotions.mts: UnitSkill",
  "scripts/lib/risk.mts: Baseline",
  "scripts/lib/risk.mts: Ceiling",
  "scripts/lib/risk.mts: EffectiveBoundaries",
  "scripts/lib/risk.mts: EffectiveDeclaration",
  "scripts/lib/risk.mts: ceilingAxes",
  "scripts/lib/steps/consent.mts: ConsentRejections",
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
