/** build — 通し実行と patch のビルドを進める Workflow（workflows/build.js）に渡す入力と、基準ごとに何で確かめたかの記録 */

import { flagBoolean, flagString, type ParsedArgs } from "../lib/args.mts";
import { isPatchPhase, type Phase } from "../lib/branch.mts";
import { CRITERIA_EXCLUDE_LINE, criteriaProblems, isOpen, MAIN_OWNER, parseRecordLines, readCriteria, readNotes, recordCriteria, unmetShapeProblems, unreported } from "../lib/criteria-record.mts";
import { BUILD_RUN_EXCLUDE_LINE, buildRunFile, compactAnswers, findRunId, parseAnswers, readBuildRun, writeBuildRun, type BuildRun } from "../lib/build-run.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { gitSync } from "../lib/git.mts";
import { emit } from "../lib/output.mts";
import { addGitExclude } from "../lib/progress.mts";
import { answeredNumbers, syncAnswers } from "../lib/question-answers.mts";
import { register } from "../lib/registry.mts";
import { CURRENT_SESSION_VARIABLE } from "../lib/session.mts";
import { pluginVersion } from "../lib/paths.mts";
import { splitList } from "../lib/rules.mts";
import { requirePhase, resolvePrBase, scopeFor, type Scope } from "../lib/scope.mts";
import { readStdin } from "../lib/stdin.mts";
import { CLI } from "../lib/steps/directive.mts";
import { buildInput, criteriaUnit, estimateAgents, patchBuildInput, plannedCriteria } from "../lib/through-build.mts";
import type { CycleContext } from "../lib/workspace.mts";

/** 対象の作業単位。通し実行か patch */
function target(args: ParsedArgs, operands: string[]): { phase: Phase; scope: Scope } {
  const phase = requirePhase(operands[0]);
  if (phase !== "through" && !isPatchPhase(phase)) throw new HikyakuError(`through か patch-YYYYMM-slug を指定してください: ${phase}`, "ビルドがあるのは、サイクル（through）と patch だけです。");
  const scope = scopeFor(args, phase, operands[1]);
  if (phase === "through" && scope.context === undefined) throw new HikyakuError("対象のサイクルを決められません");
  return { phase, scope };
}

register({
  name: "build input",
  summary: "通し実行と patch のビルドを進める Workflow（hikyaku:build）の入力と、起動するエージェントの数の見込みを出す",
  usage: "hikyaku build input <through|patch-YYYYMM-slug> [<cycle>] --tests <コマンド> [--rules <パス,...>] [--places <場所>] [--security] [--continuing] | --resume | --answer <キー=fix|accept:答え> [--dry-run] [--root <path>] [--json]",
  options: ["tests", "rules", "places", "security", "continuing", "resume", "answer"],
  maxOperands: 2,
  writes: true,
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
    "  --places      patch だけ。調べてある、変える場所（ファイル:関数）・倣う先例・直すテスト。作業役がここから読む",
    "  --security    差分の判定に関わらず、セキュリティ専任のレビューを起動する",
    "  --continuing  前の実行を再開できないとき（別のセッションなど）。作業ツリーにある変更の続きから始める",
    "",
    "  --answer      止まった理由への答えを控えに足し、再開で渡す answers（動きと番号だけ。本文は控えを作業役が読む）と Run ID を出す（\"B1:レビュー=fix:Q13 の答えに沿う\"）",
    "  --resume      起動したときの args と、ここまでの答えと、Run ID を出す（文脈の圧縮や中断のあとに、同じ入力で再開するため）",
    "",
    "起動の入力は .tmp/ に控えます。始めたビルドの控えがあるとき（実行が見つかる・基準のコミットから進んでいてビルドの記録がある・答えがある）に作り直そうとすると、",
    "最初からやり直しになるので止めます。--resume で再開するか、--continuing で作業ツリーの続きから始めます。",
    "",
    "エージェントの数の見込みは、ユーザーに示すだけで止まりません。多いほうの見込みが [agents] build_limit を超えるときだけ、",
    "confirm: true を返し、始める前に尋ねます（既定では上限なし）。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const { phase, scope } = target(args, operands);
    const { repoRoot } = scope.config;
    const unit = criteriaUnit(phase, scope.context);
    const saved = readBuildRun(repoRoot, unit);
    const dryRun = flagBoolean(args, "dry-run");
    const answer = flagString(args, "answer");
    if (flagBoolean(args, "resume") || answer !== undefined) {
      if (saved === undefined) throw new HikyakuError("起動したビルドの入力の控えがありません", "build input --tests … --continuing で、作業ツリーの続きから始めてください。");
      const run: BuildRun = { args: saved.args, answers: { ...saved.answers, ...(answer === undefined ? {} : parseAnswers(answer)) } };
      if (answer !== undefined && phase === "through" && scope.context !== undefined) {
        const known = answeredNumbers(scope.context.directory);
        const missing = [...new Set(Object.values(parseAnswers(answer)).flatMap(({ text }) => text.match(/Q\d+/g) ?? []))].filter((number) => !known.includes(number));
        if (missing.length > 0) throw new HikyakuError(`questions.md に答えがありません: ${missing.join(", ")}`, "ユーザーの答えを questions.md に書いてから、その番号で指してください。");
      }
      if (answer !== undefined && !dryRun) {
        writeBuildRun(repoRoot, unit, run);
        if (phase === "through" && scope.context !== undefined) syncAnswers(scope.context.directory, { step: "build", session: process.env[CURRENT_SESSION_VARIABLE], hikyaku: pluginVersion() });
      }
      const runId = findRunId(run);
      const input = { ...run.args, ...(Object.keys(run.answers).length === 0 ? {} : { answers: compactAnswers(run.answers) }) };
      emit({ workflow: "hikyaku:build", resumeFromRunId: runId ?? null, args: input, dryRun }, () => [
        `resumeFromRunId: ${runId ?? "（見つかりません。起動の結果か完了の通知にある Run ID を使う）"}`,
        ...(answer === undefined
          ? ['Workflow の name: "hikyaku:build"。args:', JSON.stringify(input)]
          : [`answers: ${JSON.stringify(input.answers)}`, "args のほかの値は、起動のときと同じ（手元に無ければ --resume で全体を出す）"]),
      ].join("\n"));
      return;
    }
    const tests = flagString(args, "tests")?.trim();
    if (tests === undefined || tests === "") throw new HikyakuError("--tests に、全体のテスト・型検査・lint のコマンドを指定してください", '例: --tests "npm test && npx tsc --noEmit"');
    const continuing = flagBoolean(args, "continuing");
    const running = saved === undefined || continuing ? undefined : findRunId(saved);
    if (running !== undefined) throw new HikyakuError(`このビルドは始めています（${running}）`, "続けるなら --resume の args と Run ID で再開してください。ビルドの分け方を変えて作業ツリーの続きから始めるなら --continuing を付けます。");
    // 始めの基準は今のコミット（企画と設計の文書を、レビューする差分に入れない）。続きからなら、前の実行のコミットも見る
    const head = gitSync(scope.config.repoRoot, ["rev-parse", "HEAD"])?.trim();
    // 実行の記録を読めなくても（別のセッション・記録の形が変わった）、答えがあるか、ビルドの作業役が基準ごとの確認を記録していれば、
    // 始めたビルドがある。作り直すと、答えが消えて基準のコミットが変わり、再開できなくなる。
    // 控えを作っただけで起動しなかったとき（起動を断った・設計を直してコミットした）は、記録も答えも無いので、今のコミットから作り直せる
    const worked = readCriteria(repoRoot, unit).size + readNotes(repoRoot, unit).length > 0;
    const begun = saved === undefined || continuing ? [] : [
      ...(saved.args.base === head || !worked ? [] : [`基準のコミット ${saved.args.base.slice(0, 7)} から進んでいて、ビルドの記録がある`]),
      ...(Object.keys(saved.answers).length === 0 ? [] : ["答えがある"]),
    ];
    if (begun.length > 0) {
      throw new HikyakuError(
        `始めたビルドの入力の控えがあります（${begun.join("、")}）: ${buildRunFile(unit)}`,
        "同じセッションで続けるなら、--resume の args と、起動の結果か完了の通知にある Run ID で再開してください。別のセッションで再開できないときと、ビルドの分け方を変えるときは、--continuing を付けて作業ツリーの続きから始めます（控えの答えは消えます）。",
      );
    }
    const prBase = continuing ? (await resolvePrBase(scope)).ref : undefined;
    const base = prBase === undefined ? head : gitSync(scope.config.repoRoot, ["merge-base", "HEAD", prBase])?.trim();
    if (base === undefined || base === "") throw new HikyakuError("差分の基準のコミットを決められません", "企画と設計をコミットしてから実行してください。");
    const security = flagBoolean(args, "security") || scope.config.securityReview === "on";
    if (flagBoolean(args, "security") && scope.config.securityReview === "off") throw new HikyakuError("security_review = off のサイクルでは --security を使えません", "ユーザーの設定なので、専任のレビューが要ると思えばユーザーに尋ねてください。");
    const options = { cli: CLI, base, tests, rules: splitList(flagString(args, "rules") ?? ""), security, continuing };
    const { input, notices } = phase === "through"
      ? buildInput(scope.config, scope.context as CycleContext, options)
      : { input: patchBuildInput(scope.config, phase, "合意した変更を作る", { ...options, places: flagString(args, "places") }), notices: [] };
    if (!dryRun) {
      addGitExclude(repoRoot, BUILD_RUN_EXCLUDE_LINE);
      writeBuildRun(repoRoot, unit, { args: input, answers: {} });
    }
    const agents = estimateAgents(input.waves, security);
    const limit = scope.config.agents.buildLimit;
    const confirm = limit !== undefined && agents.most > limit;
    emit({ workflow: "hikyaku:build", args: input, agents, confirm, notices }, () =>
      [
        `段: ${input.waves.map((wave) => wave.join(" + ")).join(" → ")}`,
        `エージェント: 指摘が無ければ ${agents.usual} 体、多くて ${agents.most} 体ほど`,
        confirm
          ? `[agents] build_limit（${limit} 体）を超えうるので、始める前にユーザーに尋ねる`
          : "起動するときに、段とこの見込みをユーザーに1行で示す（確認なので、答えを待たない）。起動の結果のあとは「ビルドを進めています」とだけ書いて待ち、次に書くのは問いか完了（途中経過・時間・見込みは書かない）",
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
  summary: "通し実行と patch で、受け入れ基準ごとに何で確かめたかと、設計と違えた点を記録し、漏れを確かめる（PR の表は pr body が作る）",
  usage: "hikyaku build criteria <through|patch-YYYYMM-slug> [<cycle>] [--build <B1,...>] [--record | --check | --notes] [--dry-run] [--root <path>] [--json]",
  options: ["build", "record", "check", "notes"],
  maxOperands: 2,
  writes: true,
  details: [
    "  --record   標準入力の `US-1.1: 何で確かめたか` の行を記録する（1基準1行。同じ基準は書き換え）。テストはパスをバッククォートで囲み、",
    "             確かめていなければ「未確認: 理由」、満たさないまま出すなら「未達。<決定の ID>: 理由」と書く（「未達」は先頭に。テストの名前に含まれるだけなら、バッククォートで囲む）。",
    "             --build B1 でそのビルドの記録、省くとメインのセッションの記録になり、ビルドの記録より優先する",
    "             `違えた点: …`（無ければ「なし」）と `直さなかった指摘: …` の行も受け付ける。書き足すだけで、前の行は消えない",
    "  --check    担当の基準（--build を省けば全基準）に記録があり、指しているファイルが在り、違えた点（なしを含む）が",
    "             報告されているかを確かめる。足りなければ終了コード 2",
    "  --notes    違えた点と直さなかった指摘だけを並べる（PR の「見てほしいところ」を書く前に1回読む）",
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
      const entries = parseRecordLines(await readStdin(), defined);
      const shapes = unmetShapeProblems(entries);
      if (shapes.length > 0) throw new HikyakuError("未達の書き方を読めない記録があります", shapes.join("\n"));
      const recorded = [...Object.keys(entries.criteria), ...entries.notes];
      const dryRun = flagBoolean(args, "dry-run");
      if (!dryRun) {
        addGitExclude(repoRoot, CRITERIA_EXCLUDE_LINE);
        recordCriteria(repoRoot, unit, ids[0] ?? MAIN_OWNER, entries);
      }
      emit({ recorded, dryRun }, () => `${dryRun ? "記録します（--dry-run）" : "記録しました"}: ${recorded.length} 行`);
      return;
    }
    const notes = readNotes(repoRoot, unit, ids.length === 0 ? undefined : ids);
    if (flagBoolean(args, "notes")) {
      emit(notes, () => (notes.length === 0 ? "違えた点・直さなかった指摘はありません" : notes.map((note) => `- ${note}`).join("\n")));
      return;
    }
    const records = readCriteria(repoRoot, unit, ids.length === 0 ? undefined : ids);
    const expected = ids.length === 0 ? defined : defined.filter((id) => ids.some((build) => planned.get(build)?.includes(id)));
    if (!flagBoolean(args, "check")) {
      emit({ criteria: Object.fromEntries(records), notes }, () => (records.size + notes.length === 0 ? "記録はありません" : [...[...records].map(([id, text]) => `${id}: ${text}`), ...notes].join("\n")));
      return;
    }
    const silent = unreported(repoRoot, unit, ids.length === 0 ? [...planned.keys()] : ids);
    const problems = [...criteriaProblems(repoRoot, expected, records), ...(silent.length === 0 ? [] : [`違えた点の報告がありません（無ければ「違えた点: なし」）: ${silent.join(", ")}`])];
    const open = expected.filter((id) => isOpen(records.get(id) ?? ""));
    emit({ ok: problems.length === 0, problems, open }, () =>
      [...problems, `記録: ${expected.filter((id) => records.has(id)).length} / ${expected.length} 件${notes.length === 0 ? "" : `。違えた点・直さなかった指摘 ${notes.length} 件（--notes）`}`, ...open.map((id) => `確かめていない: ${id}: ${records.get(id)}`)].join("\n"),
    );
    if (problems.length > 0) throw new ValidationError(problems);
  },
});
