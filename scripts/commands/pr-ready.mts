/** pr ready — 設定・GitHub の状態から Ready への切り替えを決める。 */
import { flagBoolean, flagString } from "../lib/args.mts";
import { HikyakuError } from "../lib/errors.mts";
import { ghFailure, type GhFailure } from "../lib/gh-failure.mts";
import { ghRest, isGraphqlUnavailable, markReadyRest, parseRestPull, prRef, run } from "../lib/github.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { shellQuote } from "../lib/shell.mts";
import { requirePhase, scopeFor } from "../lib/stack.mts";

register({
  name: "pr ready",
  summary: "設定（[pr] auto_ready）に従って Draft PR を Ready for Review にする",
  usage: "hikyaku pr ready <phase> [<cycle>] --pr <number|url> [--dry-run] [--json]",
  options: ["pr"],
  maxOperands: 2,
  writes: true,
  details: [
    "[pr] auto_ready が false なら Draft のまま残します。GitHub の現在の状態を毎回読み、既に Ready なら何もしません。",
    "--dry-run は書き込みません。",
    "",
    "**gh が使えなくても手順を止めません。** gh pr view か gh pr ready が失敗したら、applied が false、",
    "reason（gh-unavailable / gh-failed）、stage、manual（ユーザーが代わりに行うこと）を返し、終了コード 0 で終わります。",
    "応答の形が想定外のときだけは、推測せずに終了コード 1 で止めます。",
    "",
    "gh の GraphQL が「GraphQL is not available」で拒まれる環境（Claude Code のクラウドのセッションなど）では、",
    "PR の状態を REST（pulls/{n}）で読み、Ready への切り替えを CCR のルート（pulls/{n}/ccr/ready_for_review）で行います。",
    "出力の via が rest になります。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    const pr = flagString(args, "pr");
    if (pr === undefined) throw new HikyakuError("--pr に PR の番号か URL を指定してください");
    const { config } = scopeFor(args, phase, operands[1]);
    const dryRun = flagBoolean(args, "dry-run");
    // GitHub を読まない経路でも、pr は他の経路と同じく番号で返す（読めなければ渡された値のまま）
    const number = /^#?(\d+)$|\/pull\/(\d+)/.exec(pr.trim());
    const prNumber = number === null ? pr : Number(number[1] ?? number[2]);
    /**
     * gh が使えないときは止めずに、できなかったことと代わりに行うことを返す（US-18）。Draft のまま残るだけなので
    * 安全側
     */
    const unavailable = (failure: GhFailure): void => {
      const manual = `PR ${pr} は Draft のままです。gh pr ready ${shellQuote(pr)} を実行するか、GitHub の PR の画面で Ready for review にしてください。`;
      emit(
        { pr: prNumber, ready: false, applied: false, reason: failure.reason, stage: failure.stage, error: failure.error, manual, dryRun },
        () => [`Ready への切り替えをできませんでした（${failure.stage}: ${failure.error}）。`, manual].join("\n"),
      );
    };
    // GraphQL が使えない環境（Claude Code のセッションなど）では、REST と CCR のルートで読み書きする
    let rest = false;
    let view: unknown;
    try {
      const { stdout } = await run("gh", ["pr", "view", pr, "--json", "number,state,isDraft,baseRefName"], { cwd: config.repoRoot, timeout: 30_000 });
      try {
        view = JSON.parse(stdout);
      } catch {
        view = undefined;
      }
    } catch (error) {
      if (!isGraphqlUnavailable(error)) {
        unavailable(ghFailure("gh pr view", error));
        return;
      }
      rest = true;
      let pull: Record<string, any>;
      try {
        const ref = prRef(pr);
        pull = parseRestPull(await ghRest(config.repoRoot, `repos/${ref.repo}/pulls/${ref.number}`));
      } catch (restError) {
        if (restError instanceof HikyakuError) throw restError;
        unavailable(ghFailure("gh api pulls", restError));
        return;
      }
      view = { number: pull["number"], state: pull["normalizedState"], isDraft: pull["draft"], baseRefName: pull["base"]["ref"] };
    }
    if (typeof view !== "object" || view === null || !Number.isInteger((view as any).number) ||
        (view as any).state !== "OPEN" || typeof (view as any).isDraft !== "boolean" || typeof (view as any).baseRefName !== "string") {
      throw new HikyakuError("開いている PR の状態を確認できません", "Draft / Ready を推測せず、gh pr view の応答を確かめてください。");
    }
    const state = view as { number: number; state: string; isDraft: boolean; baseRefName: string };
    const reason = !state.isDraft ? "already-ready" : !config.pr.autoReady ? "auto-ready-off" : "ready";
    const ready = reason === "ready";
    if (ready && !dryRun) {
      try {
        if (rest) await markReadyRest(config.repoRoot, pr);
        else await run("gh", ["pr", "ready", pr], { cwd: config.repoRoot, timeout: 30_000 });
      } catch (error) {
        if (rest || !isGraphqlUnavailable(error)) {
          unavailable(ghFailure(rest ? "gh api ccr/ready_for_review" : "gh pr ready", error));
          return;
        }
        try {
          rest = true;
          await markReadyRest(config.repoRoot, pr);
        } catch (restError) {
          unavailable(ghFailure("gh api ccr/ready_for_review", restError));
          return;
        }
      }
    }
    emit({ pr: state.number, ready, applied: true, reason, via: rest ? "rest" : "graphql", dryRun }, () => {
      if (reason === "auto-ready-off") return `Draft のまま残します。確認後に gh pr ready ${shellQuote(pr)} を実行してください`;
      if (reason === "already-ready") return "既に Ready for Review です";
      return dryRun ? `PR #${state.number} を Ready にします（--dry-run）` : `PR #${state.number} を Ready にしました`;
    });
  },
});
