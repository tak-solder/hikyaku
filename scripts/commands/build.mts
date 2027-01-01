/** build — 通し実行と patch のビルドを進める Workflow（workflows/build.js）に渡す入力と、基準ごとに何で確かめたかの記録 */

import { flagBoolean, flagString, flagStrings, type ParsedArgs } from "../lib/args.mts";
import { isPatchPhase, type Phase } from "../lib/branch.mts";
import { CRITERIA_EXCLUDE_LINE, criteriaProblems, isOpen, MAIN_OWNER, parseRecordLines, readCriteria, readNotes, recordCriteria, unmetShapeProblems, unreported } from "../lib/criteria-record.mts";
import { BUILD_CHECK_EXCLUDE_LINE, buildCheckLog, commitFiles, failureExcerpt, formatFiles, gitLiteral, runTests, type BuildCheck } from "../lib/build-check.mts";
import { fallbackSteps } from "../lib/build-fallback.mts";
import { BUILD_RUN_EXCLUDE_LINE, buildRunFile, compactAnswers, findRunId, parseAnswers, readBuildRun, writeBuildRun, type BuildRun } from "../lib/build-run.mts";
import { appendMark, BUILD_MARKS_EXCLUDE_LINE, buildTiming, formatDuration, markTiming, recordsUnreadable, type AgentTiming, type BuildTiming, type MarkTiming } from "../lib/build-timing.mts";
import { collectDiffFacts, factsUnit } from "../lib/diff-facts.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { gitSync } from "../lib/git.mts";
import { emit } from "../lib/output.mts";
import { patchUnitDirectory } from "../lib/patch.mts";
import { addGitExclude, readProgress } from "../lib/progress.mts";
import { aiLosses, cycleQuestions, syncAnswers } from "../lib/question-answers.mts";
import { register } from "../lib/registry.mts";
import { judgeSecurity } from "../lib/security-signals.mts";
import { CURRENT_SESSION_VARIABLE } from "../lib/session.mts";
import { pluginVersion } from "../lib/paths.mts";
import { splitList } from "../lib/rules.mts";
import { requirePhase, resolvePrBase, scopeFor, type Scope } from "../lib/scope.mts";
import { readStdin } from "../lib/stdin.mts";
import { CLI } from "../lib/steps/directive.mts";
import { buildInput, criteriaUnit, estimateAgents, patchBuildInput, planBuilds, plannedCriteria, wavesLine, wholeInParallel } from "../lib/through-build.mts";
import { formatK } from "../lib/tokens.mts";
import { join } from "node:path";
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
  usage: "hikyaku build input <through|patch-YYYYMM-slug> [<cycle>] --tests <コマンド> [--format <整形のコマンド>] [--rules <パス,...>] [--places <場所>] [--security] [--continuing] | --resume | --answer <キー=fix|accept:答え> [--dry-run] [--root <path>] [--json]",
  options: ["tests", "format", "rules", "places", "security", "continuing", "resume", "answer"],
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
    "  --format      整形のコマンド（あれば。パッケージごとに違うなら && でつなぐ）。段の終わりの検証（build check）が、テストの前に流して、",
    "                この段で変えたファイルの整形をコミットに含める（整形だけで直る lint の指摘で、検証をやり直さないため）",
    "  --rules       読ませる規約・constraints の節（パス、または パス#節）",
    "  --places      patch だけ。調べてある、変える場所（ファイル:関数）・倣う先例・直すテスト。作業役がここから読む",
    "  --security    差分の判定に関わらず、セキュリティ専任のレビューを起動する",
    "  --continuing  前の実行を再開できないとき（別のセッションなど）。作業ツリーにある変更の続きから始める",
    "",
    "  --answer      止まった理由への答えを控えに足し、再開で渡す answers（動きと番号だけ。本文は控えを作業役が読む）と Run ID を出す（\"B1:レビュー=fix:Q13 の答えに沿う\"。答えが複数あれば、--answer を並べるか、改行で区切る）",
    "                サイクルでは、番号は questions.md に答えのあるものに限る。`**AI の答え**`（尋ねずに決めた答え）の番号は同意の在処にならず、",
    "                「失うもの」のある AI の答えがあれば受け付けない（ユーザーに尋ねて `**回答**` に書き直す）。accept は、ユーザーの答えの番号を指していなければ受け付けない",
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
    // --answer は何回でも渡せる（1回に2つ並べると、後ろの1つだけが記録されて警告も出なかった）
    const answers = flagStrings(args, "answer");
    const answer = answers.length === 0 ? undefined : answers.join("\n");
    if (flagBoolean(args, "resume") || answer !== undefined) {
      if (saved === undefined) throw new HikyakuError("起動したビルドの入力の控えがありません", "build input --tests … --continuing で、作業ツリーの続きから始めてください。");
      const run: BuildRun = { ...saved, answers: { ...saved.answers, ...(answer === undefined ? {} : parseAnswers(answer)) } };
      // サイクルでは、同意の在処になる問いの番号は、ユーザーの答え（`**回答**`）のあるものだけ。AI の答えの番号は載せない
      const questions = phase === "through" && scope.context !== undefined ? cycleQuestions(scope.context.directory) : undefined;
      if (answer !== undefined && questions !== undefined) {
        const known = questions.map((question) => question.id);
        const missing = [...new Set(Object.values(parseAnswers(answer)).flatMap(({ text }) => text.match(/Q\d+/g) ?? []))].filter((number) => !known.includes(number));
        if (missing.length > 0) throw new HikyakuError(`questions.md に答えがありません: ${missing.join(", ")}`, "ユーザーの答えは `**回答**`、尋ねずに決めた答えは `**AI の答え**` で questions.md に書いてから、その番号で指してください。");
        // 失うものがある選択は、ユーザーしか決められない。AI の答えのまま再開させない
        const losing = aiLosses(questions);
        if (losing.length > 0) {
          throw new HikyakuError(
            `AI の答えに「失うもの」があります: ${losing.map((question) => question.id).join(", ")}`,
            "失うものがある選択（推奨と違う選択・リスクの受け入れ・未達）は、AI が決めずにユーザーに尋ねてください。答えを得たら `**AI の答え**` を `**回答**` に書き直します。",
          );
        }
        // accept は、止まった理由（満たせない基準・通らない検証・残った高の指摘・残る危険）をそのまま受け入れる答えで、どれもユーザーが決める。
        // 「失うもの」と書いたかという AI の申告に頼らず、ユーザーの答えを指していなければ受け付けない
        const user = new Set(questions.filter((question) => question.by === "user").map((question) => question.id));
        const unasked = Object.entries(parseAnswers(answer)).filter(([, { action, text }]) => action === "accept" && !(text.match(/Q\d+/g) ?? []).some((number) => user.has(number))).map(([key]) => key);
        if (unasked.length > 0) {
          throw new HikyakuError(
            `accept（このまま受け入れる）に、ユーザーの答えがありません: ${unasked.join(", ")}`,
            "受け入れるかはユーザーが決めます。尋ねて、答えを questions.md の `**回答**` に（受け入れたことになる中身は `**失うもの**` に）書き、その番号で指してください。すでに同じことに同意した答えがあれば、その番号を指します。",
          );
        }
      }
      if (answer !== undefined && !dryRun) {
        writeBuildRun(repoRoot, unit, run);
        if (phase === "through" && scope.context !== undefined) syncAnswers(scope.context.directory, { step: "build", session: process.env[CURRENT_SESSION_VARIABLE], hikyaku: pluginVersion() });
      }
      const runId = findRunId(run);
      const answeredBy = questions === undefined ? undefined : {
        consented: new Set(questions.filter((question) => question.by === "user").map((question) => question.id)),
        ai: questions.filter((question) => question.by === "ai").map((question) => question.id),
      };
      const input = { ...run.args, ...(Object.keys(run.answers).length === 0 ? {} : { answers: compactAnswers(run.answers, answeredBy) }) };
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
    // 実行の記録を読めない環境でだけ、エージェントに開始と終了の印を記録させる（所要を導く代わりの手。条件はここで決め、LLM には選ばせない）
    const unreadable = recordsUnreadable(process.env);
    const options = { cli: CLI, base, tests, rules: splitList(flagString(args, "rules") ?? ""), security, continuing, marks: unreadable !== undefined };
    const { input, notices } = phase === "through"
      ? buildInput(scope.config, scope.context as CycleContext, options)
      : { input: patchBuildInput(scope.config, phase, "合意した変更を作る", { ...options, places: flagString(args, "places") }), notices: [] };
    const wide = wholeInParallel(input, tests);
    if (wide.length > 0) {
      throw new HikyakuError(
        `並行するビルドの「確かめる」に、全体のコマンドが入っています: ${wide.join("、")}`,
        "並行する相手の書きかけで落ちます。design-delta.md の「ビルド」の行の「確かめる」を、そのビルドの範囲のテストだけに直してください（全体のテスト・型検査・lint は、段の終わりに検証役が流します）。",
      );
    }
    if (!dryRun) {
      addGitExclude(repoRoot, BUILD_RUN_EXCLUDE_LINE);
      if (unreadable !== undefined) addGitExclude(repoRoot, BUILD_MARKS_EXCLUDE_LINE);
      const format = flagString(args, "format")?.trim();
      writeBuildRun(repoRoot, unit, { args: input, answers: {}, ...(format === undefined || format === "" ? {} : { format }) });
    }
    if (unreadable !== undefined) notices.push(`実行の記録を読めないので（${unreadable}）、エージェントに開始と終了の印を記録させる（build timing が読む）`);
    const agents = estimateAgents(input.waves, security);
    const limit = scope.config.agents.buildLimit;
    const confirm = limit !== undefined && agents.most > limit;
    emit({ workflow: "hikyaku:build", args: input, agents, confirm, notices }, () =>
      [
        `段: ${wavesLine(input.waves)}`,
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
  name: "build fallback",
  summary: "Workflow（hikyaku:build）を使えないときに、同じ順序を Agent ツールで進める手順を出す",
  usage: "hikyaku build fallback <through|patch-YYYYMM-slug> [<cycle>] [--root <path>] [--json]",
  options: [],
  maxOperands: 2,
  details: [
    "Workflow ツールが無い・起動を拒まれたときにだけ使います。実装 → 検証 → レビュー → 直し → 必要なら2回目のレビューの順序は、",
    "workflows/build.js と同じです。入力（ビルドと段）は build input の args を使います。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const { phase, scope } = target(args, operands);
    const unit = scope.context === undefined ? phase : `${phase} ${scope.context.name}`;
    const steps = fallbackSteps("HK", unit);
    emit({ unit, steps }, () => steps.join("\n"));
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
    const { problems, open } = criteriaCheck(repoRoot, unit, planned, ids, expected, records);
    emit({ ok: problems.length === 0, problems, open }, () =>
      [...problems, `記録: ${expected.filter((id) => records.has(id)).length} / ${expected.length} 件${notes.length === 0 ? "" : `。違えた点・直さなかった指摘 ${notes.length} 件（--notes）`}`, ...open.map((id) => `確かめていない: ${id}: ${records.get(id)}`)].join("\n"),
    );
    if (problems.length > 0) throw new ValidationError(problems);
  },
});

/** 担当の基準に記録があり、指しているファイルが在り、違えた点が報告されているか（build criteria --check と build check が使う） */
function criteriaCheck(repoRoot: string, unit: string, planned: Map<string, string[]>, ids: string[], expected: string[], records: Map<string, string>): { problems: string[]; open: string[] } {
  const silent = unreported(repoRoot, unit, ids.length === 0 ? [...planned.keys()] : ids);
  const problems = [...criteriaProblems(repoRoot, expected, records), ...(silent.length === 0 ? [] : [`違えた点の報告がありません（無ければ「違えた点: なし」）: ${silent.join(", ")}`])];
  return { problems, open: expected.filter((id) => isOpen(records.get(id) ?? "")) };
}

register({
  name: "build check",
  summary: "ビルドの段の終わりの検証を1回で行う: 渡されたファイルのコミット・全体のテスト・基準の記録の検査・セキュリティ専任が要るかの判定",
  usage: "hikyaku build check <through|patch-YYYYMM-slug> [<cycle>] --build <B1,...> --since <コミット> [--message <コミットの要約>] [--tests <コマンド>] [--dry-run] [--root <path>]",
  options: ["build", "since", "message", "tests"],
  maxOperands: 2,
  writes: true,
  details: [
    "Workflow（hikyaku:build）の検証役（build-checker）が実行します。次を順に行い、結果を1行の JSON で返します。",
    "",
    "  0. 整形のコマンドがあれば（build input --format）実行する。整形で変わったファイルのうち、--since からこの段で変えたものを、1 のコミットに含める",
    "  1. 標準入力のファイル（1行に1つ。リポジトリルートから）だけをコミットする。無ければ何もコミットしない（作業ツリーの全部はステージしない）",
    "  2. 全体のテストのコマンドを実行する（build input --tests に渡したもの。--tests で上書きできる）",
    "  3. --build のビルドの、基準ごとの確認の記録を検査する（build criteria --check と同じ）",
    "  4. --since からの差分で、セキュリティ専任のレビューが要るかを判定する（diff facts --format security と同じ）",
    "",
    "  commit            いまの HEAD",
    "  passed            2 と 3 がどちらも通ったか（1 のコミットに失敗したときも false）",
    "  failure           落ちたときの、失敗が分かる部分（失敗の印のある行からの数行と、出力の末尾）。全文は .tmp/hikyaku-check-<作業単位>.log",
    "  securityRequired  専任のレビューが要るか。判定できなければ true",
    "  securityEvidence  当たった区分と場所",
    "",
    "テストが落ちても終了コードは 0 です（成否は passed で返す）。引数や控えが足りないときだけ、エラーで終わります。",
    "--dry-run は、コミットするファイルと実行するコマンドを示すだけで、何も実行しません。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const { phase, scope } = target(args, operands);
    const { repoRoot } = scope.config;
    const unit = criteriaUnit(phase, scope.context);
    const planned = plannedCriteria(repoRoot, phase, scope.context);
    const ids = splitList(flagString(args, "build") ?? "").map((id) => id.trim()).filter((id) => id !== "");
    if (ids.length === 0) throw new HikyakuError("--build に、検証する段のビルドを指定してください", "例: --build B2,B3");
    const unknown = ids.filter((id) => !planned.has(id));
    if (unknown.length > 0) throw new HikyakuError(`設計に無いビルドです: ${unknown.join(", ")}`, `使用できる値: ${[...planned.keys()].join(" | ")}`);
    const since = flagString(args, "since");
    if (since === undefined || !/^[0-9a-f]{7,64}$/.test(since)) throw new HikyakuError("--since に、段の前のコミット ID を指定してください");
    const saved = readBuildRun(repoRoot, unit);
    const tests = flagString(args, "tests")?.trim() || saved?.args.tests;
    const format = saved?.format;
    if (tests === undefined || tests === "") throw new HikyakuError("全体のテストのコマンドが分かりません", "build input --tests … でビルドの入力を作るか、--tests で渡してください。");
    const message = flagString(args, "message")?.trim() || `${unit} のビルド（${ids.join(", ")}）`;
    const files = [...new Set((await readStdin()).split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ""))];
    const log = buildCheckLog(unit);
    if (flagBoolean(args, "dry-run")) {
      emit({ dryRun: true, commit: files, message, ...(format === undefined ? {} : { format }), tests, builds: ids, since, log }, () =>
        [...(format === undefined ? [] : [`整形します（--dry-run）: ${format}`]), `コミットします（--dry-run）: ${files.length === 0 ? "なし" : files.join(", ")}`, `実行します: ${tests}`, `検査します: ${ids.join(", ")} の基準の記録、${since} からの差分のセキュリティの判定`].join("\n"));
      return;
    }
    addGitExclude(repoRoot, BUILD_CHECK_EXCLUDE_LINE);
    // 整形はテストの前に流す。変わったファイルのうち、この段で変えたもの（--since からの差分にあるもの）だけをコミットに足す
    // （整形のコマンドがリポジトリ全体に効いても、ユーザーの手元の変更や、段の外のファイルをコミットしない）
    const formatted = format === undefined ? undefined : formatFiles(repoRoot, format, since);
    const commit = commitFiles(repoRoot, [...files, ...(formatted?.files ?? [])], message);
    const ran = runTests(repoRoot, tests, log);
    const defined = [...new Set([...planned.values()].flat())];
    const expected = defined.filter((id) => ids.some((build) => planned.get(build)?.includes(id)));
    // 短いもの（コミットと基準の記録の問題）を先に置く。Workflow は長い failure の後ろを残して切るので、テストの抜き出しを残りの長さに収める
    const failures = [...(formatted?.problem === undefined ? [] : [formatted.problem]), ...(commit.problem === undefined ? [] : [commit.problem]), ...criteriaCheck(repoRoot, unit, planned, ids, expected, readCriteria(repoRoot, unit, ids)).problems];
    if (ran.status !== 0) {
      const room = Math.max(1200, 3600 - failures.join("\n").length);
      failures.push(`全体のテストが落ちた（終了コード ${ran.status ?? "なし（打ち切り）"}。全文: ${log}）\n${failureExcerpt(ran.output, room)}`);
    }
    // 判定できなければ、要る側に倒す（専任のレビューを黙って省かない）。security_review = off はユーザーの設定なので、倒さない
    let security: { required: boolean; evidence: string };
    try {
      const { unit: factUnit, directory } = factsUnit(scope, phase);
      const facts = await collectDiffFacts({ config: scope.config, phase: factUnit, buildDirectory: directory, cycleDirectory: scope.context?.directory ?? directory, base: { name: since, ref: since }, notices: [] });
      const judged = await judgeSecurity(scope.config, phase === "through" ? directory : undefined, facts);
      security = { required: judged.required, evidence: JSON.stringify(judged.signals) };
    } catch (error) {
      security = { required: scope.config.securityReview !== "off", evidence: `判定できなかった: ${error instanceof Error ? error.message : String(error)}` };
    }
    const result: BuildCheck = {
      commit: gitLiteral(repoRoot, ["rev-parse", "HEAD"]).output,
      passed: failures.length === 0,
      failure: failures.join("\n"),
      securityRequired: security.required,
      securityEvidence: security.evidence,
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
  },
});

/** その作業単位の、設計（patch は scope）の報告に添えた見込み（--peak）のうち最後のもの */
function estimatedPeak(phase: Phase, scope: Scope): number | undefined {
  const directory = phase === "through" ? scope.context?.directory : join(scope.config.hikyakuRoot, patchUnitDirectory(phase) as string);
  if (directory === undefined) return undefined;
  try {
    return readProgress(directory).findLast((event) => event.peak !== undefined && event.result === "done")?.peak;
  } catch {
    return undefined;
  }
}

const who = (agent: Pick<AgentTiming, "kind" | "builds" | "nth" | "retry">): string =>
  `${agent.kind}${agent.builds.length === 0 ? "" : ` ${agent.builds.join(", ")}`}${agent.nth > 1 ? `（${agent.nth}回目）` : ""}${agent.retry ? "（やり直し）" : ""}`;

function renderTiming(timing: BuildTiming, context: { estimate: number | undefined; limit: number }): string {
  const { totals } = timing;
  const peakOf = timing.agents.find((agent) => agent.contextPeak !== null && agent.contextPeak === totals.contextMax);
  const lines = [
    `作業単位: ${timing.unit}（実行 ${timing.runs.map((run) => `${run.runId}${run.launches === null ? "" : `・起動 ${run.launches} 回`}`).join(" / ")}）`,
    `全体: ${formatDuration(totals.wallMs)}（エージェントが動いていた ${formatDuration(totals.agentsMs)} / 停止 ${formatDuration(totals.stopsMs)} / エージェントのあいだ ${formatDuration(totals.betweenMs)}）`,
    `テストのコマンド: ${totals.testRuns} 回・計 ${formatDuration(totals.testsMs)}　終わらなかった ${totals.unfinished} 体　やり直し ${totals.retries} 回　文脈の圧縮 ${totals.compactions} 回`,
    `文脈: 設計の見込み ${formatK(context.estimate)} / 上限 ${formatK(context.limit)} / 実績の最大 ${totals.contextMax === null ? "—" : `${formatK(totals.contextMax)}${peakOf === undefined ? "" : `（${who(peakOf)}）`}`}`,
    "",
    "エージェント（始めた順。所要 = テストのコマンド + ほかのコマンド + 残り（読む・考える・書く））",
    ...timing.agents.map((agent) => [
      `- ${who(agent)}: ${formatDuration(agent.durationMs)}`,
      `テスト ${agent.tests.count} 回 ${formatDuration(agent.tests.ms)}`,
      `ほかのコマンド ${agent.commands.count} 回 ${formatDuration(agent.commands.ms)}`,
      `残り ${formatDuration(agent.restMs)}`,
      ...(agent.firstWriteMs === null ? [] : [`最初の書き込みまで ${formatDuration(agent.firstWriteMs)}`]),
      `文脈 ${agent.contextPeak === null ? "—" : formatK(agent.contextPeak)}`,
      ...(agent.compactions === 0 ? [] : [`圧縮 ${agent.compactions} 回`]),
      ...(agent.gapBeforeMs < 1000 ? [] : [`前のエージェントから ${formatDuration(agent.gapBeforeMs)}`]),
      ...(agent.finished === false ? ["終わらなかった"] : []),
    ].join(" / ")),
  ];
  if (timing.stops !== null && timing.stops.length > 0) {
    lines.push("", "停止（止まってから、次のエージェントが始まるまで）");
    timing.stops.forEach((stop, index) => lines.push(`- ${index + 1}: ${formatDuration(stop.totalMs)}（ユーザーの答えを待った ${formatDuration(stop.userWaitMs)} / メインが処理した ${formatDuration(stop.mainMs)}）`));
  }
  if (timing.findings.length > 0) {
    lines.push("", "指摘の数（重要度ごと）");
    for (const finding of timing.findings) lines.push(`- ${finding.kind} ${finding.builds.join(", ")}: 高 ${finding.高} / 中 ${finding.中} / 低 ${finding.低}${finding.未達 === 0 ? "" : ` / 未達の基準 ${finding.未達}`}`);
  }
  for (const notice of timing.notices) lines.push("", `注意: ${notice}`);
  return lines.join("\n");
}

function renderMarks(timing: MarkTiming): string {
  return [
    `作業単位: ${timing.unit}（印から）`,
    `全体: ${formatDuration(timing.totals.wallMs)}（エージェントが動いていた ${formatDuration(timing.totals.agentsMs)}）　終わりの印が無い ${timing.totals.unfinished} 体`,
    "",
    ...timing.agents.map((agent) => `- ${who(agent)}: ${agent.durationMs === null ? "終わりの印が無い" : formatDuration(agent.durationMs)}${agent.gapBeforeMs < 1000 ? "" : ` / 前のエージェントから ${formatDuration(agent.gapBeforeMs)}`}`),
    ...timing.notices.flatMap((notice) => ["", `注意: ${notice}`]),
  ].join("\n");
}

register({
  name: "build timing",
  summary: "ビルドの所要（エージェントごとの時間・テストのコマンドの時間・停止の時間・文脈の実績）を、Claude Code が残す実行の記録から導く",
  usage: "hikyaku build timing <through|patch-YYYYMM-slug> [<cycle>] [--session <ID>] [--run <Run ID>] | --mark <ラベル> --edge start|end [--dry-run] [--root <path>] [--json]",
  options: ["session", "run", "mark", "edge"],
  maxOperands: 2,
  writes: true,
  details: [
    "Workflow（hikyaku:build）の実行の記録と、エージェントごとの記録を読み、次を出します。出すのは時間・回数・量だけで、",
    "コマンドの文字列やファイルの中身は出しません。結果は保存しません（状態は記録から導く）。",
    "",
    "  エージェントごと   種類・ビルド・何回目か・やり直し・終わらなかったか、所要、テストのコマンドの回数と時間、ほかのコマンドの時間、",
    "                     残り（読む・考える・書く時間）、最初の書き込みまでの時間、文脈のピーク、文脈の圧縮の回数",
    "  あいだの時間       前のエージェントが終わってから、次が始まるまで",
    "  停止               止まってから次のエージェントが始まるまで。ユーザーの答えを待った時間と、メインのセッションが処理した時間",
    "  指摘の数           レビューごとの、重要度ごとの数",
    "  文脈               設計の報告の見込み（--peak）と上限（[context] limit）と、実績の最大",
    "",
    "テストのコマンドは、全体のテストのコマンド（build input --tests）と、ビルドの「確かめる」の、&& で分けた各部分の先頭の2語",
    "（`npm test`・`npx tsc` など）を含むものです。",
    "",
    "  --session   そのセッションの記録だけを読む（省くと、この作業単位の実行を全部のセッションから探す）",
    "  --run       その Run ID の実行だけを読む",
    "",
    "記録の形は Claude Code の公開された仕様ではありません。読めないときは readable: false と理由を返し、終了コード 2 で終わります。",
    "記録は Claude Code の保存期間（既定では 30 日）を過ぎると消えます。",
    "",
    "いまのセッションの記録を読めない環境では、build input が入力に marks を入れ、エージェントが開始と終了の印を記録します。",
    "",
    "  --mark <ラベル> --edge start|end   印を .tmp/ に1行足す（エージェントが実行する。時刻はこのコマンドが付ける）",
    "",
    "実行の記録が見つからず、印があるときは、印から所要だけを出します（内訳・文脈・停止の内訳は分かりません）。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const { phase, scope } = target(args, operands);
    const { repoRoot } = scope.config;
    const unit = criteriaUnit(phase, scope.context);
    const mark = flagString(args, "mark");
    if (mark !== undefined) {
      const edge = flagString(args, "edge");
      if (edge !== "start" && edge !== "end") throw new HikyakuError("--edge は start か end で指定してください");
      const dryRun = flagBoolean(args, "dry-run");
      if (!dryRun) {
        addGitExclude(repoRoot, BUILD_MARKS_EXCLUDE_LINE);
        appendMark(repoRoot, unit, mark, edge);
      }
      emit({ marked: { label: mark, edge }, dryRun }, () => `${dryRun ? "記録します（--dry-run）" : "記録しました"}: ${mark} ${edge}`);
      return;
    }
    const tests = [...new Set((phase === "through" && scope.context !== undefined ? safePlan(() => planBuilds(scope.config, scope.context as CycleContext).builds) : []).flatMap((build) => (build.tests === undefined ? [] : [build.tests])))];
    const timing = buildTiming({
      unit, env: process.env, buildTests: tests, session: flagString(args, "session"), run: flagString(args, "run"),
      hasCommit: (commit) => /^[0-9a-f]{7,64}$/.test(commit) && gitSync(repoRoot, ["cat-file", "-e", `${commit}^{commit}`]) !== undefined,
    });
    const context = { estimate: estimatedPeak(phase, scope), limit: scope.config.context.limit };
    if (timing.readable) {
      emit({ ...timing, context: { ...context, estimate: context.estimate ?? null, max: timing.totals.contextMax } }, () => renderTiming(timing, context));
      return;
    }
    const marks = markTiming(repoRoot, unit);
    if (marks !== undefined) {
      emit({ ...marks, recordsUnreadable: timing.reason }, () => renderMarks(marks));
      return;
    }
    emit({ ...timing, context: { ...context, estimate: context.estimate ?? null } }, () =>
      [`実行の記録を読めません: ${timing.reason}`, "記録を読めない環境では、次のビルドから、build input がエージェントに開始と終了の印を記録させます（--session / --run で場所を絞ると読めることがあります）。"].join("\n"));
    throw new ValidationError([timing.reason]);
  },
});

/** 設計を読めなくても（閉じたあと・書きかけ）、所要は出す */
function safePlan<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return [];
  }
}
