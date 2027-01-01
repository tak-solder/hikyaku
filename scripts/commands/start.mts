/** start — サイクルを進める冒頭の準備（作業サイクルの記録・ブランチ・状態・セッション名）をまとめて行う */

import { flagBoolean, flagString } from "../lib/args.mts";
import { defaultTitleFor, renderSessionTitle } from "../lib/branch.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { gitSync } from "../lib/git.mts";
import { writeLocalState } from "../lib/local.mts";
import { emit } from "../lib/output.mts";
import { deriveState, phaseLabel } from "../lib/phase.mts";
import { addGitExclude, TMP_EXCLUDE_LINE } from "../lib/progress.mts";
import { register } from "../lib/registry.mts";
import { dueRevisits, revisitLine, type Revisit } from "../lib/revisits.mts";
import { requirePhase, verifyBranch, type BranchCheck } from "../lib/scope.mts";
import { cycleFit } from "../lib/through.mts";
import { describeSource, openCycle } from "../lib/workspace.mts";

/** ブランチの扱い。ask はユーザーに尋ねる（切る元ではない作業ブランチに居る）。skipped は止まるので作らなかった */
type BranchStatus = "ok" | "created" | "kept" | "ask" | "skipped";

/** 準備のあとにすること。continue は step next へ、ask はユーザーに尋ねる、stop は止まる */
interface Outcome {
  kind: "continue" | "ask" | "stop";
  ask?: "branch";
  message?: string;
}

/** ブランチを尋ねるときの選択肢。別の作業のブランチかもしれず、外からは区別できないので、スクリプトは決めない */
const BRANCH_CHOICES = "規則どおりのブランチを作って切り替え、実行し直す / いまのブランチで進める（--keep-branch を付けて実行し直す）/ 別のブランチへ切り替えて実行し直す、から選んでもらう。別の作業のブランチかもしれず、外からは区別できない";

register({
  name: "start",
  summary: "サイクルを進める冒頭の準備（作業サイクルの記録・ブランチ・状態・セッション名）をまとめて行う",
  usage: "hikyaku start through [<cycle>] [--keep-branch] [--build-title <text>] [--dry-run] [--root <path>] [--json]",
  options: ["keep-branch", "build-title"],
  maxOperands: 2,
  writes: true,
  details: [
    "/hikyaku:cycle の冒頭で、次を順に行います。",
    "",
    "  1. 対象サイクルを解決し、.hikyaku.local に記録する（cycle use）",
    "  2. ブランチを命名規則と突き合わせる（branch verify）。切る元のブランチ（デフォルトブランチ）に",
    "     居れば、期待する名前のブランチを作って切り替える",
    "  3. サイクルを進められるかを判定する",
    "  4. セッション名を作る（[session] title のテンプレート。空なら変更しない）",
    "",
    "結果の outcome が、次にすることです。",
    "",
    "  continue  そのまま step next へ進む",
    "  ask       ユーザーに尋ねる（branch: 切る元ではない作業ブランチに居る）",
    "  stop      止まる（終了したサイクル・v3 の経路で進行中のサイクル・依存しているサイクルが終わっていない）。message を伝える",
    "",
    "ask: branch は終了コード 2 で、ブランチの切り替えも状態の読み込みもしません。ユーザーが",
    "「いまのブランチで作業する」を選んだら --keep-branch を付けて、別のブランチへ切り替えたら",
    "付けずに実行し直してください。実行環境が割り当てたブランチと、別の作業のブランチに紛れ込んだ",
    "状態は外から区別できないので、スクリプトは決めません。",
    "",
    "企画の段階では、ADR と constraints の再評価条件のうち、期日（`（期日: YYYY-MM-DD）` か `（期日: YYYY-MM）`）の過ぎたもの・近いものも示します。",
    "",
    "サイクルを決められないとき（候補が複数・未初期化・サイクルが未作成）は、config と同じエラーで終わります。",
    "--dry-run では、記録とブランチの作成をせずに、何をするかだけを返します。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    if (phase !== "through") throw new HikyakuError(`start が扱うのは through です（指定: ${phase}）`);
    const { config, context } = openCycle(args, operands[1]);
    const cycle = context.name;
    const dryRun = flagBoolean(args, "dry-run");

    if (!dryRun) {
      writeLocalState(config.hikyakuRoot, cycle);
      // どのセッションも最初にここを通る。作業中の控え（.tmp/）を、下書きを書く前に除外しておく
      addGitExclude(config.repoRoot, TMP_EXCLUDE_LINE);
    }

    const check = await verifyBranch(config, phase, cycle);
    let branch = settleBranch(check, flagBoolean(args, "keep-branch"));

    const describe = () => ({
      phase,
      cycle,
      cycleSource: context.source,
      dryRun,
      branch: {
        status: branch,
        expected: check.expected,
        actual: check.actual ?? null,
        startPoint: check.base ?? null,
      },
    });
    const header = () => [`サイクル: ${cycle}（${describeSource(context.source)}）`, branchLine(check, branch, dryRun)];

    if (branch === "ask") {
      const outcome: Outcome = {
        kind: "ask",
        ask: "branch",
        message: `切る元ではない作業ブランチに居ます。どのブランチで作業するかをユーザーに尋ねてください（${BRANCH_CHOICES}）`,
      };
      emit({ ...describe(), outcome }, () => [...header(), "", `次: ${outcome.message}`].join("\n"));
      throw new ValidationError([`ブランチが一致しません（期待: ${check.expected} / 現在: ${check.actual ?? "detached HEAD"}）`]);
    }

    // 止まるときはブランチを作らない（残ったブランチが着手中の印に見えるため）
    const state = deriveState(context.directory, context.record);
    const fit = cycleFit(config, context);
    const outcome: Outcome = fit.fit ? { kind: "continue" } : { kind: "stop", message: `このサイクルは進められません（${fit.reasons.join(" / ")}）` };
    if (branch === "created" && outcome.kind === "stop") branch = "skipped";
    if (branch === "created" && !dryRun && gitSync(config.repoRoot, ["switch", "-c", check.expected]) === undefined) {
      throw new HikyakuError(
        `ブランチ ${check.expected} を作れませんでした`,
        `同じ名前のブランチが既にあるなら切り替えてください: git switch ${check.expected}`,
      );
    }

    const sessionTitle = renderSessionTitle(config.session.title, phase, cycle, defaultTitleFor(phase, context.record.summary, flagString(args, "build-title")));
    // 期日の過ぎた・近い再評価条件（企画の始めに、このサイクルで扱うかをユーザーに決めてもらう）。読めなくても企画は止めない
    let revisits: Revisit[] = [];
    let revisitProblem: string | undefined;
    if (state.phase === "planning" && outcome.kind === "continue") {
      try {
        revisits = dueRevisits(config);
      } catch (error) {
        revisitProblem = error instanceof Error ? error.message : String(error);
      }
    }

    emit(
      {
        ...describe(),
        state: { phase: state.phase, resumeAt: state.resumeAt ?? null },
        sessionTitle: sessionTitle ?? null,
        fit,
        revisits,
        revisitProblem: revisitProblem ?? null,
        outcome,
        next: outcome.kind === "continue" ? `step next ${phase} ${cycle}` : null,
      },
      () => {
        const lines = [...header(), `状態: ${phaseLabel(state)}`];
        if (revisits.length > 0) lines.push("期日の過ぎた・近い再評価条件（このサイクルで扱うかをユーザーに尋ねる）:", ...revisits.map((revisit) => `  - ${revisitLine(revisit)}`));
        if (revisitProblem !== undefined) lines.push(`! 再評価条件の期日を読めませんでした: ${revisitProblem}`);
        lines.push(
          sessionTitle === undefined ? "セッション名: 変更しない（[session] title が空）" : `セッション名: ${sessionTitle}`,
          "",
          outcome.kind === "continue" ? `次: 「止まるのは問いと同意だけです」と、上の注意の行（あれば）をユーザーに伝えてから、step next ${phase} ${cycle}` : `次: ${outcome.message}。ユーザーに理由を伝えて終える`,
        );
        return lines.join("\n");
      },
    );
  },
});

export function settleBranch(check: BranchCheck, keep: boolean): BranchStatus {
  if (check.ok) return "ok";
  if (check.onBaseBranch === true) return "created";
  return keep ? "kept" : "ask";
}

export function branchLine(check: BranchCheck, status: BranchStatus, dryRun: boolean): string {
  switch (status) {
    case "ok":
      return `ブランチ: ${check.expected}`;
    case "created":
      return dryRun
        ? `ブランチ: ${check.expected} を作って切り替える（--dry-run のため作っていません）`
        : `ブランチ: ${check.expected} を作って切り替えました。早めに push する（ブランチの存在が着手中の印になる）`;
    case "kept":
      return `ブランチ: ${check.actual ?? "(detached HEAD)"} で作業する（期待: ${check.expected}）`;
    case "skipped":
      return `ブランチ: ${check.expected} は作らなかった（止まるため）`;
    case "ask":
      return `ブランチ: 期待 ${check.expected} / 現在 ${check.actual ?? "(detached HEAD)"}`;
  }
}
