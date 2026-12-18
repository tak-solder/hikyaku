/**
 * settings の ask / deny と、conductor の子に許可するツールの重なり（#49）
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bashPattern, conflictLine, overlapOf, parseRule, permissionConflicts, readSettingsRules, type PermissionConflict, type SettingsRule } from "../scripts/lib/permissions.mts";
import { cliWith, temporaryDirectory, workspace, write } from "./helpers.mts";

test("parseRule / bashPattern: ツール名と中身を分け、前方一致・完全一致・判定できない形を読む", () => {
  assert.deepEqual(parseRule("Bash(npm test:*)"), { tool: "Bash", spec: "npm test:*" });
  assert.deepEqual(parseRule("Read"), { tool: "Read", spec: undefined });
  assert.deepEqual(bashPattern("npm test:*"), { kind: "prefix", text: "npm test" });
  assert.deepEqual(bashPattern("npm run test *"), { kind: "prefix", text: "npm run test" });
  assert.deepEqual(bashPattern("git push"), { kind: "exact", text: "git push" });
  assert.deepEqual(bashPattern(undefined), { kind: "all" });
  assert.deepEqual(bashPattern("git * --force"), { kind: "unknown" });
});

test("overlapOf: Bash の完全一致・前方一致の組み合わせで重なりを判定し、ほかのツールは名前と中身で比べる", () => {
  // #49 の事例: allowed_tools の前方一致が、ask の完全一致を含む
  assert.equal(overlapOf("Bash(mise run backend:migrate:*)", "Bash(mise run backend:migrate)"), "overlap");
  assert.equal(overlapOf("Bash(git push)", "Bash(git push)"), "overlap");
  assert.equal(overlapOf("Bash(git push)", "Bash(git pull)"), "none");
  assert.equal(overlapOf("Bash(git push origin main)", "Bash(git push:*)"), "overlap");
  assert.equal(overlapOf("Bash(npm test:*)", "Bash(npm run lint:*)"), "none");
  assert.equal(overlapOf("Bash(npm:*)", "Bash(npm test:*)"), "overlap");
  assert.equal(overlapOf("Bash(npm test:*)", "Bash"), "overlap", "中身の無い Bash はすべてに当たる");
  assert.equal(overlapOf("Bash(npm test:*)", "Bash(npm * --force)"), "unknown");
  assert.equal(overlapOf("Read", "Read(.env)"), "overlap");
  assert.equal(overlapOf("Edit(src/**)", "Edit(docs/**)"), "unknown");
  assert.equal(overlapOf("Read", "Bash(cat:*)"), "none");
});

test("permissionConflicts: ask は子に許可する全ツール、deny は allowed_tools とだけ比べる", () => {
  const rules: SettingsRule[] = [
    { source: "ローカル", path: "x", kind: "ask", rule: "Bash(mise run backend:migrate)" },
    { source: "プロジェクト", path: "y", kind: "deny", rule: "Read(.env)" },
    { source: "プロジェクト", path: "y", kind: "deny", rule: "Bash(npm publish:*)" },
    { source: "ユーザー", path: "z", kind: "ask", rule: "Edit(docs/**)" },
  ];
  const configured = ["Bash(mise run backend:migrate:*)", "Bash(npm:*)"];
  const conflicts = permissionConflicts(["Read", "Edit", ...configured], configured, rules);
  assert.deepEqual(
    conflicts.map((c) => [c.kind, c.rule, c.allowed, c.certainty]),
    [
      ["ask", "Bash(mise run backend:migrate)", "Bash(mise run backend:migrate:*)", "overlap"],
      ["deny", "Bash(npm publish:*)", "Bash(npm:*)", "overlap"],
      ["ask", "Edit(docs/**)", "Edit", "overlap"],
    ],
    "既定の Read と deny の Read(.env) は意図した制限なので並べない",
  );
});

test("permissionConflicts: 子が auto の判定で実行する git の操作も、ask と deny の両方と比べる", () => {
  const rules: SettingsRule[] = [
    { source: "ユーザー", path: "z", kind: "ask", rule: "Bash(git push:*)" },
    { source: "プロジェクト", path: "y", kind: "deny", rule: "Bash(git commit -m *)" },
    { source: "プロジェクト", path: "y", kind: "ask", rule: "Bash(git branch -D:*)" },
  ];
  const conflicts = permissionConflicts(["Read"], [], rules);
  assert.deepEqual(
    conflicts.map((c) => [c.kind, c.rule, c.allowed, c.via]),
    [
      ["ask", "Bash(git push:*)", "Bash(git push:*)", "auto"],
      ["deny", "Bash(git commit -m *)", "Bash(git commit:*)", "auto"],
    ],
    "子が使わない git branch -D は並べない",
  );
  assert.match(conflictLine(conflicts[0] as PermissionConflict), /子が auto の判定で実行する Bash\(git push:\*\) と重なります。auto の判定より ask が優先する/);
});

test("readSettingsRules: 無いファイルは飛ばし、壊れたファイルと形の違う値は problems に入れる", (t) => {
  const directory = temporaryDirectory(t);
  const good = join(directory, "good.json");
  const broken = join(directory, "broken.json");
  const wrong = join(directory, "wrong.json");
  writeFileSync(good, JSON.stringify({ permissions: { ask: ["Bash(git push)"], deny: ["Read(.env)"], allow: ["Bash(ls)"] } }));
  writeFileSync(broken, "{");
  writeFileSync(wrong, JSON.stringify({ permissions: { ask: "Bash(git push)" } }));
  const read = readSettingsRules([
    { source: "a", path: good },
    { source: "b", path: broken },
    { source: "c", path: wrong },
    { source: "d", path: join(directory, "missing.json") },
  ]);
  assert.deepEqual(read.rules.map((r) => [r.source, r.kind, r.rule]), [["a", "ask", "Bash(git push)"], ["a", "deny", "Read(.env)"]]);
  assert.equal(read.problems.length, 2);
  assert.match(read.problems[0] ?? "", /broken\.json を読めません/);
  assert.match(read.problems[1] ?? "", /permissions\.ask が配列ではありません/);
});

test("CLI: doctor と conductor asks が、settings の ask と allowed_tools の重なりを警告する", (t) => {
  const directory = workspace(t, true);
  const configDir = temporaryDirectory(t);
  const env = { CLAUDE_CONFIG_DIR: configDir };
  const path = join(directory, ".hikyaku.config");
  writeFileSync(path, `${readFileSync(path, "utf8")}\n[conductor]\nallowed_tools = ["Bash(mise run backend:migrate:*)"]\n`);

  const clean = JSON.parse(cliWith(directory, env, "doctor", "--json").stdout) as { checks: { name: string; status: string; detail: string }[] };
  assert.equal(clean.checks.find((c) => c.name === "settings の ask / deny")?.status, "ok");

  write(directory, ".claude/settings.local.json", JSON.stringify({ permissions: { ask: ["Bash(mise run backend:migrate)"] } }));
  const doctor = JSON.parse(cliWith(directory, env, "doctor", "--json").stdout) as { checks: { name: string; status: string; detail: string }[] };
  const check = doctor.checks.find((c) => c.name === "settings の ask / deny");
  assert.equal(check?.status, "warn");
  assert.match(check?.detail ?? "", /ローカルの settings の ask の Bash\(mise run backend:migrate\) が、子に許可する Bash\(mise run backend:migrate:\*\) と重なります。conductor の子では尋ねられずに拒否されます/);

  const asks = JSON.parse(cliWith(directory, env, "conductor", "asks", "001", "--json").stdout) as { permissionConflicts: { rule: string }[]; digest: string };
  assert.deepEqual(asks.permissionConflicts.map((c) => c.rule), ["Bash(mise run backend:migrate)"]);
  assert.match(cliWith(directory, env, "conductor", "asks", "001").stdout, /settings の ask \/ deny と重なる許可:\n {2}! ローカルの settings/);

  // ユーザーの settings（CLAUDE_CONFIG_DIR）も読む。ダイジェストは settings で変わらない
  write(configDir, "settings.json", JSON.stringify({ permissions: { deny: ["Bash(mise run:*)"] } }));
  const withUser = JSON.parse(cliWith(directory, env, "conductor", "asks", "001", "--json").stdout) as { permissionConflicts: { rule: string; source: string }[]; digest: string };
  assert.deepEqual(withUser.permissionConflicts.map((c) => [c.source, c.rule]), [["ユーザー", "Bash(mise run:*)"], ["ローカル", "Bash(mise run backend:migrate)"]]);
  assert.equal(withUser.digest, asks.digest);
});
