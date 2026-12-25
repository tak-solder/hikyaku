import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { BuildRecord } from "../scripts/lib/tasklist.mts";
import type { CycleRecord } from "../scripts/lib/cycles.mts";

const cliPath = fileURLToPath(new URL("../scripts/hikyaku.mts", import.meta.url));
const scriptsDirectory = fileURLToPath(new URL("../scripts/", import.meta.url));
const loaderUrl = new URL("./cli-loader.mjs", import.meta.url).href;

/** テストの実行が終わったら消す一時ディレクトリ（テストをまたいで使い回すもの） */
function processDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

let stripped: string | undefined;

/**
 * scripts/ の .mts を型剥がしした結果を、中身のハッシュを名前にして一時ディレクトリへ書く。
 * CLI の子プロセスは cli-loader.mjs がこれを読み、起動のたびの型剥がしを省く（テストを速くするためだけのもの）
 */
function strippedScripts(): string {
  if (stripped !== undefined) return stripped;
  const directory = processDirectory("hikyaku-stripped-");
  // stripTypeScriptTypes は試験的な機能の警告を出す。テストの出力を汚さないよう、この間だけ黙らせる
  const emitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try {
    for (const entry of readdirSync(scriptsDirectory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".mts")) continue;
      const source = readFileSync(join(entry.parentPath, entry.name), "utf8");
      const hash = createHash("sha1").update(source).digest("hex");
      writeFileSync(join(directory, `${hash}.mjs`), stripTypeScriptTypes(source), "utf8");
    }
  } finally {
    process.emitWarning = emitWarning;
  }
  stripped = directory;
  return directory;
}

function spawnCli(directory: string, extraEnv: NodeJS.ProcessEnv, args: string[], input?: string) {
  const result = spawnSync(process.execPath, ["--import", loaderUrl, cliPath, ...args], {
    cwd: directory,
    encoding: "utf8",
    env: { ...testEnvironment(), HIKYAKU_TEST_STRIPPED: strippedScripts(), ...extraEnv },
    timeout: 10_000,
    ...(input === undefined ? {} : { input }),
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

export function temporaryDirectory(t: TestContext): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "hikyaku-test-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// 呼び出し元の Git 設定・リポジトリ指定を一時リポジトリへ持ち込まない。
export function testEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL" && key !== "GIT_CONFIG_NOSYSTEM") delete env[key];
  }
  // 開発者のシェルのレビュー設定をテストに持ち込まない
  delete env["HIKYAKU_REVIEW_PROVIDER"];
  delete env["HIKYAKU_CONDUCTOR_CHILD"];
  delete env["HIKYAKU_CONDUCTOR_MAX_PARALLEL"];
  delete env["CLAUDE_CODE_REMOTE"];
  // 実行中のセッションの記録を tokens session に読ませない
  for (const key of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_CONFIG_DIR"]) {
    delete env[key];
  }
  return env;
}

export function repository(t: TestContext): string {
  return initRepository(temporaryDirectory(t));
}

function initRepository(directory: string): string {
  const result = spawnSync("git", ["init", "--quiet", "--initial-branch=main", directory], {
    encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return directory;
}

export function cli(directory: string, ...args: string[]) {
  return cliWith(directory, {}, ...args);
}

/** 環境変数を足して CLI を実行する（tokens session の記録の場所を一時ディレクトリへ向ける等） */
export function cliWith(directory: string, extraEnv: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnCli(directory, extraEnv, args);
}

/** 標準入力を渡して CLI を実行する（フックの入力など） */
export function cliInput(directory: string, input: string, extraEnv: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnCli(directory, extraEnv, args, input);
}

export function succeeds(directory: string, ...args: string[]): string {
  const result = cli(directory, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const workspaceTemplates = new Map<boolean, string>();

/** init 済みの一時リポジトリ。init と cycle new は1回だけ実行し、以降はその結果を写す */
export function workspace(t: TestContext, withCycle = false): string {
  let template = workspaceTemplates.get(withCycle);
  if (template === undefined) {
    template = initRepository(processDirectory("hikyaku-template-"));
    succeeds(template, "init", "--root", "docs/hikyaku");
    if (withCycle) succeeds(template, "cycle", "new", "test", "--profile", "standard");
    workspaceTemplates.set(withCycle, template);
  }
  const directory = temporaryDirectory(t);
  cpSync(template, directory, { recursive: true });
  return directory;
}

/**
 * ルートの .hikyaku.config にテーブルを足す。init の雛形には空の見出し（[conductor] など）があり、同じ見出しを2回書くと
 * エラーになるので、足すテーブルと同じ見出しの行を雛形から除く
 */
export function addTables(directory: string, tables: string): void {
  const path = join(directory, ".hikyaku.config");
  const headers = tables.split("\n").filter((line) => /^\[[^[]/.test(line));
  const kept = readFileSync(path, "utf8").split("\n").filter((line) => !headers.includes(line));
  writeFileSync(path, `${kept.join("\n")}\n${tables}`, "utf8");
}

export function write(directory: string, path: string, content = "# テスト成果物\n"): void {
  const target = join(directory, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

/**
 * gh が無い環境で CLI を実行する。開発環境には本物の gh があるので、PATH を git だけのディレクトリに差し替える
 * （CLI は process.execPath で起動するので node は PATH に要らない）
 */
export function withoutGh(t: TestContext, directory: string, ...args: string[]) {
  const bin = mkdtempSync(join(tmpdir(), "hikyaku-nogh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const git = (process.env["PATH"] ?? "").split(":").map((entry) => join(entry, "git")).find((path) => existsSync(path));
  if (git !== undefined) symlinkSync(git, join(bin, "git"));
  return cliWith(directory, { PATH: bin }, ...args);
}

/** 行き詰まりの報告の3つの節（試したこと / 問題を変える選択肢と失うもの / 推奨）がそろった本文 */
export const ESCALATION_BODY = [
  "## 試したこと",
  "",
  "- タイムアウトを 30s に延ばした",
  "",
  "## 問題を変える選択肢",
  "",
  "- スコープから CSV 出力を外す 失うもの: CSV での取り込み",
  "",
  "## 推奨",
  "",
  "CSV 出力を外す",
  "",
].join("\n");

/** 3つの節がそろった return.md（見出しの差し戻し元だけを変える） */
export function returnRecord(heading = "# 差し戻し: build-01"): string {
  return `${heading}\n\n## 何が崩れたか\n\n- 設計と要件が両立しない\n\n${ESCALATION_BODY}`;
}

/** Git 管理情報以外のファイルを比較し、予期しない書き込みも検出する。 */
export function snapshot(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
      if (relative === "" && entry.name === ".git") continue;
      // conductor の子の worktree（テストでは launchIn が写す）は、メインの作業ツリーの内容に数えない
      if (relative === ".claude" && entry.name === "worktrees") continue;
      const path = join(relative, entry.name);
      if (entry.isDirectory()) visit(path);
      else files[path] = readFileSync(join(directory, path), "utf8");
    }
  };
  visit("");
  return files;
}

export function build(id: string, overrides: Partial<BuildRecord> = {}): BuildRecord {
  return { id, title: `ビルド ${id}`, peak: 350_000, dependsOn: [], pr: "", ...overrides };
}

export function cycle(id = "001", overrides: Partial<CycleRecord> = {}): CycleRecord {
  return {
    id, slug: "test", status: "active", profile: "standard", hikyaku: "2.1.0",
    ticket: "", external: "", dependsOn: [], started: "2026-10-03", finished: "", summary: "", ...overrides,
  };
}

/** 中間レビュー（countsFindings）の done に添える件数。planner の review は呼び出し側で添える（builder の review と同じ ID のため） */
export function findingCounts(step: string | undefined): string[] {
  return step !== undefined && ["architecture-review", "tasklist-review", "plan-review"].includes(step)
    ? ["--findings", "0", "--adopted", "0"]
    : [];
}

/**
 * ビルドの完了の記録（builder の pr の done）を、そのビルドの progress.jsonl に書く（作業ツリー）。
 * ほかのビルドを完了にしておく準備に使う。PR 列は close-cycle まで書かれない
 */
export function recordBuildPr(directory: string, id: number | string, pr: string, cycleDirectory = "docs/hikyaku/cycles/001-test"): void {
  const path = join(directory, cycleDirectory, `build-${String(id).padStart(2, "0")}`, "progress.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  const previous = existsSync(path) ? readFileSync(path, "utf8") : "";
  const event = { at: new Date().toISOString(), skill: "builder", step: "pr", result: "done", pr };
  writeFileSync(path, `${previous}${JSON.stringify(event)}\n`, "utf8");
}

function gitIn(directory: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory, encoding: "utf8", env: testEnvironment(), timeout: 10_000,
  });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

/** conductor launch の引数から、子が動く作業単位（launch が求める worktree）を導く */
function launchUnit(args: string[]): string {
  const at = args.indexOf("launch");
  const phase = args[at + 1];
  const operand = args[at + 3];
  const given = operand !== undefined && !operand.startsWith("--") ? operand : undefined;
  if (phase === "close-cycle") return "close";
  if (phase === "architect" && (given === undefined || given === "add")) return "architect";
  return `build-${(given ?? "").replace(/^build-/, "").padStart(2, "0")}`;
}

/**
 * conductor の子は作業単位の worktree でしか launch できないので、テストではメインの作業ツリーを写した worktree を作る。
 * メインの履歴には触らない（同じブランチを -f で checkout し、作業ツリーのファイルをそのまま写す）。
 * 一度もコミットの無いリポジトリだけは、ファイルを含まない空のコミットを1つ作る（worktree はコミットが要る）
 */
export function launchIn(directory: string, unit: string, cycle = "001-test"): string {
  const exclude = join(directory, ".git", "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  if (!existsSync(exclude) || !readFileSync(exclude, "utf8").split("\n").includes("/.claude/worktrees/")) {
    appendFileSync(exclude, "\n/.claude/worktrees/\n");
  }
  const born = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: directory, env: testEnvironment() }).status === 0;
  if (!born) {
    const empty = gitIn(directory, "mktree");
    const commit = gitIn(directory, "commit-tree", empty, "-m", "empty");
    gitIn(directory, "update-ref", "HEAD", commit);
    gitIn(directory, "reset", "-q");
  }
  const path = join(directory, ".claude", "worktrees", `hikyaku-${cycle}-${unit}`);
  if (existsSync(path)) gitIn(directory, "worktree", "remove", "--force", path);
  const branch = gitIn(directory, "branch", "--show-current");
  gitIn(directory, "worktree", "add", "-q", "-f", ...(branch === "" ? ["--detach", path, "HEAD"] : [path, branch]));
  for (const entry of readdirSync(path)) if (entry !== ".git") rmSync(join(path, entry), { recursive: true, force: true });
  // .claude は worktree の置き場を含むので、中身を1つずつ写す（自分の中へは cpSync で写せない）
  for (const entry of readdirSync(directory)) {
    if (entry === ".git") continue;
    if (entry !== ".claude") {
      cpSync(join(directory, entry), join(path, entry), { recursive: true });
      continue;
    }
    for (const inner of readdirSync(join(directory, entry))) {
      if (inner !== "worktrees") cpSync(join(directory, entry, inner), join(path, entry, inner), { recursive: true });
    }
  }
  return path;
}

/** conductor launch を、その作業単位の worktree（launchIn）で実行する */
export function cliLaunch(directory: string, ...args: string[]) {
  return cli(launchIn(directory, launchUnit(args)), ...args);
}

export function succeedsLaunch(directory: string, ...args: string[]): string {
  const result = cliLaunch(directory, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/**
 * conductor launch の出力（argv）から、子の --settings の env を `KEY=値` を空白でつないだ1行にする
 * （値はシェルの単一引用符でくくる。以前の、コマンドの前に置いていた形と同じ見え方でテストする）
 */
export function launchedEnv(output: { argv: string[] }): string {
  const index = output.argv.indexOf("--settings");
  if (index < 0) return "";
  const env = (JSON.parse(output.argv[index + 1] as string) as { env?: Record<string, string> }).env ?? {};
  return Object.entries(env).map(([key, value]) => `${key}=${shellQuoteValue(value)}`).join(" ");
}

function shellQuoteValue(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
