/** build — 通し実行と patch のビルドを進める Workflow（workflows/build.js）に渡す入力と、基準ごとに何で確かめたかの記録 */

import { flagBoolean, flagString, type ParsedArgs } from "../lib/args.mts";
import { isPatchPhase, type Phase } from "../lib/branch.mts";
import { CRITERIA_EXCLUDE_LINE, criteriaProblems, isOpen, MAIN_OWNER, parseCriteriaLines, readCriteria, recordCriteria } from "../lib/criteria-record.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { gitSync } from "../lib/git.mts";
import { emit } from "../lib/output.mts";
import { addGitExclude } from "../lib/progress.mts";
import { register } from "../lib/registry.mts";
import { splitList } from "../lib/rules.mts";
import { requirePhase, resolvePrBase, scopeFor, type Scope } from "../lib/stack.mts";
import { readStdin } from "../lib/stdin.mts";
import { CLI } from "../lib/steps/directive.mts";
import { buildInput, criteriaUnit, estimateAgents, patchBuildInput, plannedCriteria } from "../lib/through-build.mts";
import type { CycleContext } from "../lib/workspace.mts";

/** 対象の作業単位。通し実行か patch */
function target(args: ParsedArgs, operands: string[]): { phase: Phase; scope: Scope } {
  const phase = requirePhase(operands[0]);
  if (phase !== "through" && !isPatchPhase(phase)) throw new HikyakuError(`through か patch-YYYYMM-slug を指定してください: ${phase}`, "フェーズごとの経路のビルドは builder が進めます。");
  const scope = scopeFor(args, phase, operands[1]);
  if (phase === "through" && scope.context === undefined) throw new HikyakuError("対象のサイクルを決められません");
  return { phase, scope };
}

register({
  name: "build input",
  summary: "通し実行と patch のビルドを進める Workflow（hikyaku:build）の入力と、起動するエージェントの数の見込みを出す",
  usage: "hikyaku build input <through|patch-YYYYMM-slug> [<cycle>] --tests <コマンド> [--rules <パス,...>] [--security] [--continuing] [--no-fetch] [--root <path>] [--json]",
  options: ["tests", "rules", "security", "continuing", "no-fetch"],
  maxOperands: 2,
  details: [
    "design-delta.md の「ビルド」の節（無ければ全基準を1つのビルドにする）から、ビルドと段を決めます。",
    "",
    "  - B1: 目的（基準: US-1.1, US-1.2 / 依存: なし / 触る: src/a/**, tests/a/**）",
    "",
    "並行にするのは、依存が無く、触るファイルも重ならないビルドだけです。重なりうる組は書いた順に直列にし、注意に出します。",
    "patch では、合意の下書き（.tmp/hikyaku-pr-<phase>.md）の `- [ ] P-1.1: …` の行を受け入れ基準として、1つのビルドにします。",
    "",
    "どのビルドにも割り当てられていない基準、無い依存、循環はエラーになります。",
    "",
    "  --tests       全体のテスト・型検査・lint のコマンド（&& でつなぐ）。実装と検証のエージェントが実行する",
    "  --rules       読ませる規約・constraints の節（パス、または パス#節）",
    "  --security    差分の判定に関わらず、セキュリティ専任のレビューを起動する",
    "  --continuing  前の実行を再開できないとき（別のセッションなど）。作業ツリーにある変更の続きから始める",
    "",
    "エージェントの数の見込みは、ユーザーに示すだけで止まりません。多いほうの見込みが [agents] build_limit を超えるときだけ、",
    "confirm: true を返し、始める前に尋ねます（既定では上限なし）。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const { phase, scope } = target(args, operands);
    const tests = flagString(args, "tests")?.trim();
    if (tests === undefined || tests === "") throw new HikyakuError("--tests に、全体のテスト・型検査・lint のコマンドを指定してください", '例: --tests "npm test && npx tsc --noEmit"');
    const continuing = flagBoolean(args, "continuing");
    // 始めの基準は今のコミット（企画と設計の文書を、レビューする差分に入れない）。続きからなら、前の実行のコミットも見る
    const head = gitSync(scope.config.repoRoot, ["rev-parse", "HEAD"])?.trim();
    const prBase = continuing ? (await resolvePrBase(scope, phase, { fetch: !flagBoolean(args, "no-fetch") })).ref : undefined;
    const base = prBase === undefined ? head : gitSync(scope.config.repoRoot, ["merge-base", "HEAD", prBase])?.trim();
    if (base === undefined || base === "") throw new HikyakuError("差分の基準のコミットを決められません", "企画と設計をコミットしてから実行してください。");
    const security = flagBoolean(args, "security") || scope.config.reviews.security === "on";
    if (flagBoolean(args, "security") && scope.config.reviews.security === "off") throw new HikyakuError("security_review = off のサイクルでは --security を使えません", "ユーザーの設定なので、専任のレビューが要ると思えばユーザーに尋ねてください。");
    const options = { cli: CLI, base, tests, rules: splitList(flagString(args, "rules") ?? ""), security, continuing };
    const { input, notices } = phase === "through"
      ? buildInput(scope.config, scope.context as CycleContext, options)
      : patchBuildInput(scope.config, phase, scope.context, "合意した変更を作る", options);
    if (scope.config.review.code.provider.provider === "codex") notices.push("コードレビューは [review] の codex ではなく、サブエージェントが行います");
    const agents = estimateAgents(input.waves, security);
    const limit = scope.config.agents.buildLimit;
    const confirm = limit !== undefined && agents.most > limit;
    emit({ workflow: "hikyaku:build", args: input, agents, confirm, notices }, () =>
      [
        `段: ${input.waves.map((wave) => wave.join(" + ")).join(" → ")}`,
        `エージェント: 指摘が無ければ ${agents.usual} 体、多くて ${agents.most} 体ほど`,
        confirm
          ? `[agents] build_limit（${limit} 体）を超えうるので、始める前にユーザーに尋ねる`
          : "起動するときに、段とこの見込みをユーザーに1行で示す（確認なので、答えを待たない）",
        ...notices.map((notice) => `注意: ${notice}`),
        "",
        'Workflow の name: "hikyaku:build"。args:',
        JSON.stringify(input),
      ].join("\n"),
    );
  },
});

register({
  name: "build criteria",
  summary: "通し実行と patch で、受け入れ基準ごとに何で確かめたかを記録し、漏れを確かめる（PR の表は pr body が作る）",
  usage: "hikyaku build criteria <through|patch-YYYYMM-slug> [<cycle>] [--build <B1,...>] [--record | --check] [--dry-run] [--root <path>] [--json]",
  options: ["build", "record", "check"],
  maxOperands: 2,
  writes: true,
  details: [
    "  --record   標準入力の `US-1.1: 何で確かめたか` の行を記録する（1基準1行。同じ基準は書き換え）。テストはパスをバッククォートで囲み、",
    "             確かめていなければ「未確認: 理由」、満たさないまま出すなら「未達。<決定の ID>: 理由」と書く。",
    "             --build B1 でそのビルドの記録、省くとメインのセッションの記録になり、ビルドの記録より優先する",
    "  --check    担当の基準（--build を省けば全基準）に記録があり、指しているファイルが在るかを確かめる。足りなければ終了コード 2",
    "  指定なし   記録を並べる",
    "",
    "記録は .tmp/ に置き、git の除外に足します。PR の本文になる途中のもので、サイクルには残しません。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const { phase, scope } = target(args, operands);
    const { repoRoot } = scope.config;
    const unit = criteriaUnit(phase, scope.context);
    const planned = plannedCriteria(repoRoot, phase, scope.context);
    const ids = splitList(flagString(args, "build") ?? "").map((id) => id.trim()).filter((id) => id !== "");
    const unknown = ids.filter((id) => !planned.has(id));
    if (unknown.length > 0) throw new HikyakuError(`設計に無いビルドです: ${unknown.join(", ")}`, `使用できる値: ${[...planned.keys()].join(" | ")}`);
    const defined = [...new Set([...planned.values()].flat())];

    if (flagBoolean(args, "record")) {
      if (ids.length > 1) throw new HikyakuError("--record の --build は1つだけです");
      const entries = parseCriteriaLines(await readStdin(), defined);
      const dryRun = flagBoolean(args, "dry-run");
      if (!dryRun) {
        addGitExclude(repoRoot, CRITERIA_EXCLUDE_LINE);
        recordCriteria(repoRoot, unit, ids[0] ?? MAIN_OWNER, entries);
      }
      emit({ recorded: Object.keys(entries), dryRun }, () => `${dryRun ? "記録します（--dry-run）" : "記録しました"}: ${Object.keys(entries).join(", ")}`);
      return;
    }
    const records = readCriteria(repoRoot, unit, ids.length === 0 ? undefined : ids);
    const expected = ids.length === 0 ? defined : defined.filter((id) => ids.some((build) => planned.get(build)?.includes(id)));
    if (!flagBoolean(args, "check")) {
      emit(Object.fromEntries(records), () => (records.size === 0 ? "記録はありません" : [...records].map(([id, text]) => `${id}: ${text}`).join("\n")));
      return;
    }
    const problems = criteriaProblems(repoRoot, expected, records);
    const open = expected.filter((id) => isOpen(records.get(id) ?? ""));
    emit({ ok: problems.length === 0, problems, open }, () =>
      [...problems, `記録: ${expected.filter((id) => records.has(id)).length} / ${expected.length} 件`, ...open.map((id) => `確かめていない: ${id}: ${records.get(id)}`)].join("\n"),
    );
    if (problems.length > 0) throw new ValidationError(problems);
  },
});
