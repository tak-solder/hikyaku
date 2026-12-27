/**
 * context — サイクルか patch で読むべきドキュメントの候補を返す。
 *
 * 「何を読むか」が手順書へ散らばると、同じ表が載って必ず食い違う。作業単位→論理名の対応はここが唯一の正。
 *
 * **絞り込みはしない。** どれが今回のスコープに関係するかは概要欄を読んで
 * 判断することで、それはスキル（LLM）の仕事。ここは候補と、なぜ候補なのかだけを
 * 返す。必要度を機械が言い切ると、概要欄で絞る判断を放棄して全部読む方向に倒れる。
 *
 * 返すのは**実在して読めるもの**だけ。ただし未作成の永続ドキュメントは1行にまとめて添える
 * （overview が無いことは調査の方針を変えるため、消してしまうと判断材料が落ちる）。
 */

import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { isPatchPhase, isPhase, type Phase } from "../lib/branch.mts";
import type { ResolvedConfig } from "../lib/config.mts";
import { scopeFor } from "../lib/scope.mts";
import { docRef, loadGuide, type DocEntry } from "../lib/docs.mts";
import { HikyakuError } from "../lib/errors.mts";
import { emit, table } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { openCycle } from "../lib/workspace.mts";

interface Suggestion {
  /** 論理名（永続ドキュメント）またはファイル名 */
  ref: string;
  /** どこから来た候補か */
  origin: "doc" | "cycle" | "workflow";
  /** リポジトリルートからの相対パス。節を指して登録した永続ドキュメントはアンカー付き（`docs/concepts.md#用語`） */
  path: string;
  /** document-guide の管理列。永続ドキュメント以外は undefined */
  ownership?: string;
  /** なぜ読むのか。概要欄と違い、Hikyaku 側の理由 */
  reason: string;
  /** document-guide の概要欄。絞り込みの判断材料 */
  summary?: string;
}

/**
 * 指示の優先順。サイクルも patch も始めに context を呼ぶので、ここで届ける（#51）
 */
const PRECEDENCE =
  "指示の優先順: リポジトリ全体の指示（AGENTS.md・CLAUDE.md など）→ instructions.md → スキルの指示（SKILL.md と step が返す指示ファイル）。上位と食い違えば上位に従う";

/** 作業単位ごとに読む永続ドキュメントの論理名と、その理由 */
const DOC_REASONS: Record<"through" | "patch", Record<string, string>> = {
  through: {
    overview: "実装済みの現実。既存コード調査の差分の基準になる",
    constraints: "要件と設計を縛る条件。再度質問しないため",
    decisions: "過去の設計判断。採用理由とトレードオフを把握し、覆さないため",
    conventions: "リポジトリ全体に効く取り決め",
    glossary: "ドメイン用語",
  },
  patch: {
    overview: "実装済みの現実。変更が触れる責務・境界の節だけを読む",
    constraints: "変更を縛る条件。触れる節だけを読む",
    decisions: "過去の設計判断。覆さないため、触れる節だけを読む",
    conventions: "リポジトリ全体に効く取り決め。AGENTS.md / CLAUDE.md に無く、自動では読み込まれない",
    glossary: "依頼の語を既存の定義に揃えるため",
  },
};

function docReasons(phase: Phase): Record<string, string> {
  return DOC_REASONS[isPatchPhase(phase) ? "patch" : "through"];
}

/** ホストがセッションの開始時に自動で読み込むファイル（リポジトリルートからの相対パス） */
const AUTO_LOADED = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"];

/** そのパスの文書を、ホストが自動で読み込むか */
export function isAutoLoaded(path: string | undefined): boolean {
  return path !== undefined && AUTO_LOADED.includes(path.replace(/^\.\//, ""));
}

/** サイクルで読むサイクルの文書。[サイクルディレクトリからの相対パス, 理由] */
const CYCLE_ARTIFACTS: [string, string][] = [
  ["planning/intake.md", "patch から引き継いだ依頼・合意・調査。チケットと同じく企画の入力にする"],
  ["planning/user-stories.md", "このサイクルの要件。設計の入力"],
  ["planning/questions.md", "これまでの問いと答え"],
];

register({
  name: "context",
  summary: "サイクルか patch で読むべきドキュメントの候補を返す",
  usage: "hikyaku context <through|patch-YYYYMM-slug> [<cycle>] [--root <path>] [--json]",
  options: [],
  maxOperands: 2,
  details: [
    "返すのは候補と、なぜ候補なのかだけです。どれが今回のスコープに関係するかは",
    "概要欄を見て判断してください。全部読む必要はありません。",
    "",
    "実在して読めるものだけを返します。ただし未作成の永続ドキュメントは末尾に1行だけ添えます",
    "（overview が無いことは調査の方針を変えるため）。",
    "",
    "指示の優先順（リポジトリ全体の指示 → instructions.md → スキルの指示）も添えます（JSON は precedence）。",
    "",
    "永続ドキュメントの所在は document-guide.md が正です。管理が「対象外」の",
    "ものは候補にも未作成にも出しません（意図的に持たないため）。",
    "patch では、conventions は AGENTS.md / CLAUDE.md 以外のファイルに登録されているときだけ候補に出します",
    "（自動では読み込まれないため）。",
    "",
    "パスはすべてリポジトリルートからの相対です。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const phase = operands[0];
    const usable = "使用できる値: through | patch-YYYYMM-slug";
    if (phase === undefined) throw new HikyakuError("phase を指定してください", usable);
    if (!isPhase(phase) || (phase !== "through" && !isPatchPhase(phase))) {
      throw new HikyakuError(`読むべきドキュメントを持たないフェーズです: ${phase}`, usable);
    }

    // patch はサイクルに属さない（ctx が undefined）。サイクルは必ず開く
    const { config, context: ctx } = isPatchPhase(phase) ? scopeFor(args, phase, operands[1]) : openCycle(args, operands[1]);
    const { suggestions, missing } = collectDocSuggestions(config, phase);
    const pushIfPresent = (origin: Suggestion["origin"], rel: string, reason: string): void => {
      if (ctx === undefined || !existsSync(join(ctx.directory, rel))) return;
      suggestions.push({ ref: rel, origin, path: join(relative(config.repoRoot, ctx.directory), rel), reason });
    };

    if (phase === "through") for (const [rel, reason] of CYCLE_ARTIFACTS) pushIfPresent("cycle", rel, reason);

    pushInstructions(config, suggestions);

    emit({ cycle: ctx?.name ?? null, phase, suggestions, missingDocs: missing, precedence: PRECEDENCE }, () =>
      render(ctx?.name ?? "（サイクルに属さない）", phase, suggestions, missing),
    );
  },
});

function pushInstructions(config: ResolvedConfig, suggestions: Suggestion[]): void {
  const instructions = join(config.hikyakuRoot, "instructions.md");
  if (existsSync(instructions)) {
    suggestions.push({
      ref: "instructions.md",
      origin: "workflow",
      path: relative(config.repoRoot, instructions),
      reason: "このリポジトリで Hikyaku を回すときの指示。スキルより優先する",
    });
  }
}

/** そのフェーズで読む永続ドキュメントの候補と、未作成の論理名 */
function collectDocSuggestions(config: ResolvedConfig, phase: Phase): { suggestions: Suggestion[]; missing: string[] } {
  const suggestions: Suggestion[] = [];
  const missing: string[] = [];
  for (const entry of docEntriesFor(loadGuide(config.hikyakuRoot), phase)) {
    const path = entry.path;
    if (path === undefined || !existsSync(join(config.repoRoot, path))) {
      missing.push(entry.name);
      continue;
    }
    suggestions.push({
      ref: entry.name,
      origin: "doc",
      // 存在の検査はアンカーを除いたパスで行い、返すのは節まで指したポインタ
      path: docRef(entry) ?? path,
      ownership: entry.ownership,
      reason: docReasons(phase)[entry.name] as string,
      summary: entry.summary,
    });
  }
  return { suggestions, missing };
}

/** そのフェーズが読む論理名のうち、「対象外」でないものを guide の並びで返す */
function docEntriesFor(entries: DocEntry[], phase: Phase): DocEntry[] {
  const reasons = docReasons(phase);
  const candidates = entries.filter((e) => reasons[e.name] !== undefined && e.ownership !== "対象外");
  // patch: conventions は、ホストが自動で読み込むなら候補に出さない
  return isPatchPhase(phase) ? candidates.filter((e) => e.name !== "conventions" || !isAutoLoaded(e.path)) : candidates;
}

function render(
  name: string,
  phase: Phase,
  suggestions: Suggestion[],
  missing: string[],
): string {
  const lines = [`${name} / ${phase} で読む候補`, ""];

  const docs = suggestions.filter((s) => s.origin === "doc");
  if (docs.length > 0) {
    lines.push("永続ドキュメント（document-guide.md より）");
    lines.push(
      table(docs.map((s) => [s.ref, s.path, s.ownership ?? "", s.summary || s.reason])),
      "",
    );
  }

  const cycleRows = suggestions.filter((s) => s.origin === "cycle");
  if (cycleRows.length > 0) {
    lines.push("サイクル");
    lines.push(table(cycleRows.map((s) => [s.path, s.reason])), "");
  }

  const workflow = suggestions.filter((s) => s.origin === "workflow");
  if (workflow.length > 0) {
    lines.push("ワークフロー");
    lines.push(table(workflow.map((s) => [s.path, s.reason])), "");
  }

  if (missing.length > 0) {
    lines.push(`未作成: ${missing.join(", ")}`, "");
  }

  lines.push(`${PRECEDENCE}。`, "");

  lines.push(
    isPatchPhase(phase)
      ? "全文は読まず、変更が触れる節だけを読んでください（所在の確認と節の特定は調査のサブエージェントに任せられます）。"
      : "概要欄を見て、今回のスコープに関係するものだけを読んでください。",
  );
  return lines.join("\n");
}
