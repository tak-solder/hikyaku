/** through input — 通し実行のビルドを進める Workflow（workflows/build.js）に渡す入力を作る（読み取り専用） */

import { flagBoolean, flagString } from "../lib/args.mts";
import { HikyakuError } from "../lib/errors.mts";
import { gitSync } from "../lib/git.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { splitList } from "../lib/rules.mts";
import { resolvePrBase, scopeFor } from "../lib/stack.mts";
import { CLI } from "../lib/steps/directive.mts";
import { AGENT_GUIDELINE, buildInput, estimateAgents } from "../lib/through-build.mts";

register({
  name: "through input",
  summary: "通し実行のビルドを進める Workflow（hikyaku:build）の入力と、起動するエージェントの数の見込みを出す",
  usage: "hikyaku through input [<cycle>] --tests <コマンド> [--rules <パス,...>] [--security] [--continuing] [--no-fetch] [--root <path>] [--json]",
  options: ["tests", "rules", "security", "continuing", "no-fetch"],
  maxOperands: 1,
  details: [
    "design-delta.md の「ビルド」の節（無ければ全基準を1つのビルドにする）から、ビルドと段を決めます。",
    "",
    "  - B1: 目的（基準: US-1.1, US-1.2 / 依存: なし / 触る: src/a/**, tests/a/**）",
    "",
    "並行にするのは、依存が無く、触るファイルも重ならないビルドだけです。重なりうる組は書いた順に直列にし、注意に出します。",
    "どのビルドにも割り当てられていない基準、無い依存、循環はエラーになります。",
    "",
    "  --tests       全体のテスト・型検査・lint のコマンド（&& でつなぐ）。実装と検証のエージェントが実行する",
    "  --rules       読ませる規約・constraints の節（パス、または パス#節）",
    "  --security    差分の判定に関わらず、セキュリティ専任のレビューを起動する",
    "  --continuing  前の実行を再開できないとき（別のセッションなど）。作業ツリーにある変更の続きから始める",
    "",
    `エージェントの数の見込みが Workflow の既定の目安（${AGENT_GUIDELINE} 体未満）を超えうるときは、始める前にユーザーに示します。`,
  ].join("\n"),
  run: async ({ args, operands }) => {
    const scope = scopeFor(args, "through", operands[0]);
    if (scope.context === undefined) throw new HikyakuError("対象のサイクルを決められません");
    const tests = flagString(args, "tests")?.trim();
    if (tests === undefined || tests === "") throw new HikyakuError("--tests に、全体のテスト・型検査・lint のコマンドを指定してください", '例: --tests "npm test && npx tsc --noEmit"');
    const continuing = flagBoolean(args, "continuing");
    // 始めの基準は今のコミット（企画と設計の文書を、レビューする差分に入れない）。続きからなら、前の実行のコミットも見る
    const head = gitSync(scope.config.repoRoot, ["rev-parse", "HEAD"])?.trim();
    const target = continuing ? (await resolvePrBase(scope, "through", { fetch: !flagBoolean(args, "no-fetch") })).ref : undefined;
    const base = target === undefined ? head : gitSync(scope.config.repoRoot, ["merge-base", "HEAD", target])?.trim();
    if (base === undefined || base === "") throw new HikyakuError("差分の基準のコミットを決められません", "企画と設計をコミットしてから実行してください。");
    const security = flagBoolean(args, "security") || scope.config.reviews.security === "on";
    if (flagBoolean(args, "security") && scope.config.reviews.security === "off") throw new HikyakuError("security_review = off のサイクルでは --security を使えません", "ユーザーの設定なので、専任のレビューが要ると思えばユーザーに尋ねてください。");
    const { input, notices } = buildInput(scope.config, scope.context, { cli: CLI, base, tests, rules: splitList(flagString(args, "rules") ?? ""), security, continuing });
    const agents = estimateAgents(input.waves, security);
    const confirm = agents.most >= AGENT_GUIDELINE;
    emit({ workflow: "hikyaku:build", args: input, agents, confirm, notices }, () =>
      [
        `段: ${input.waves.map((wave) => wave.join(" + ")).join(" → ")}`,
        `エージェント: 指摘が無ければ ${agents.usual} 体、多くて ${agents.most} 体ほど${confirm ? `（目安の ${AGENT_GUIDELINE} 体未満を超えうる。始める前にユーザーに示す）` : ""}`,
        ...notices.map((notice) => `注意: ${notice}`),
        "",
        'Workflow の name: "hikyaku:build"。args:',
        JSON.stringify(input),
      ].join("\n"),
    );
  },
});
