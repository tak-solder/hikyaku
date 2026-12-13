/** config — 解決済みの設定を出力する */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { flagBoolean, flagString } from "../lib/args.mts";
import { migrateConductor } from "../lib/config-migrate.mts";
import { repoRoot } from "../lib/paths.mts";
import {
  describeProvider,
  inspectConfigFile,
  loadConfig,
  type AppDeclaration,
  type ConfigFileProblem,
  type ResolvedConfig,
} from "../lib/config.mts";
import { cycleDir, cycleDirName, cyclesPath, loadCycles, type CycleStatus } from "../lib/cycles.mts";
import { ceilingOf, effectiveDeclaration } from "../lib/risk.mts";
import { deferredConsent } from "../lib/deferred-consent.mts";
import { DEFAULT_BRANCH_MARK, resolveUnsafeSplit } from "../lib/integrity.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { emit, warn } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { describeSource, openCycle, openCycleIfAny } from "../lib/workspace.mts";

register({
  name: "config",
  summary: "設定をマージし、対象サイクルの profile を展開して表示する",
  usage: "hikyaku config [<cycle>] [--root <path>] [--profile <name>] [--require-cycle | --no-cycle] [--json]",
  details: [
    "設定は次の順にキー単位でマージされます:",
    "  1. リポジトリルート/.hikyaku.config（必須）",
    "  2. {HIKYAKU_ROOT}/cycles/{NNN}-{slug}/.hikyaku.config（任意）",
    "",
    "サイクル側で上書きできないのは hikyaku_root・profile・ask・data_integrity.release_branches・[app]・[boundaries] です",
    "（理由は docs/configuration/config-file.md の「サイクル側で上書きできないキー」）。",
    "",
    "サイクルを省略した場合は、現在のブランチ → .hikyaku.local の順で選択済みのサイクルを使い、",
    "未選択ならリポジトリルートの設定を返します。進行中サイクルの件数からは選びません。",
    "サイクルを省略して --profile を指定すると、選択済みのサイクルも参照せず、",
    "ルート設定に profile を当てた結果を返します（新しいサイクルの profile 確認用）。",
    "既存サイクルでの what-if は config <cycle> --profile <name> と明示してください。",
    "--require-cycle は作業開始用です。引数 → ブランチ → 栞 → 唯一の active の順で対象を必須解決し、",
    "未作成や未選択で複数候補があればエラーにします。--profile は解決したサイクルに適用します。",
    "--no-cycle はサイクルに属さない patch 用です。選択済みのサイクルも参照せず、ルート設定を返します。",
    "",
    "profile は承認ゲートとレビューの既定値をまとめて与えます。",
    "個別キー（architecture_gate, plan_review, test_spec_review など）で上書きできます。",
    "--profile は what-if の確認用で、cycles.md の値より優先されます。",
    "",
    "ルート設定の ask に並べたキーは create-cycle が尋ねます。答えはそのサイクルの",
    ".hikyaku.config に記録されるので、答えていなければルート設定の値のままです。",
    "",
    "unsafeSplit は、マージ時点で本番データの安全を保てないビルド分割を許すかの判定です。",
    "[data_integrity] allow_unsafe_split が true で、base_branch がリリースされるブランチ",
    "（release_branches とデフォルトブランチ）に一致しないときだけ allowed: true になります。",
    "デフォルトブランチ（origin/HEAD）が分からなければ allowed: false に倒します。",
    "",
    "[app]・[[app.areas]]・[boundaries] はアプリケーションの状況と境界の宣言で、ルート設定でのみ書けます。",
    "上限は、作業ツリーの宣言からのものと、base_branch・デフォルトブランチとの merge-base にある宣言",
    "（ユーザーがマージした宣言）と比べた最も厳しいものを並べます。この版では宣言は検査と表示だけで、",
    "ゲートの判定にはまだ使いません。",
  ].join("\n"),
  run: ({ args, operands }) => {
    if (flagBoolean(args, "require-cycle") && flagBoolean(args, "no-cycle")) {
      throw new HikyakuError("--require-cycle と --no-cycle は同時に指定できません");
    }
    const opened = flagBoolean(args, "require-cycle")
      ? openCycle(args, operands[0])
      : openCycleIfAny(args, operands[0]);
    const config = opened
      ? opened.config
      : loadConfig({
          root: flagString(args, "root"),
          profileOverride: flagString(args, "profile"),
        });

    const unsafeSplit = resolveUnsafeSplit(config);
    // 事後同意の有効の判定（git を読むので loadConfig では計算しない）。サイクルが決まらなければ有効にならない
    const deferred = deferredConsent(config, opened?.context.directory);

    const retired = config.retired.map((error) => error.message);
    for (const error of config.retired) warn(`${error.message}（v3 の作業では止まります）`);

    emit({ ...config, retired, cycle: opened?.context.name, cycleSource: opened?.context.source, unsafeSplit, deferredConsent: deferred }, () => {
      const lines: string[] = [];
      if (opened) {
        lines.push(
          `cycle        ${opened.context.name}（${describeSource(opened.context.source)}）`,
        );
      }
      lines.push(
        `repoRoot     ${config.repoRoot}`,
        `hikyakuRoot  ${config.hikyakuRoot}`,
        `profile      ${config.profile}`,
        `baseBranch   ${config.baseBranch ?? "(自動検出)"}`,
        "",
        "承認ゲート（profile 管轄）:",
        "  G1 user-stories      常に有効（同意）",
        `  G2 codebase-survey   ${onOff(config.gates.codebaseSurvey)}`,
        `  G3 設計案の選択      ${onOff(config.gates.designChoice)}（差し戻しからの再設計の回と、options の申告が上限を超える・重い領域に当たる・欠けている回は同意で常に有効）`,
        `  G4 architecture      ${onOff(config.gates.architecture)}（差し戻しからの再設計の回と、設計が G3 の申告に無い重い領域・外との境界に触れる回は同意で常に有効）`,
        `  G7 plan（単独）      ${onOff(config.gates.plan)}`,
        `  G10 昇格             ${onOff(config.gates.promotion)}（decisions・constraints の変更か、ユーザーが決める未決の事項がある回は同意で常に有効）`,
        "  ※ G6 tasklist・issue 変更 / G8 plan+test-spec は profile の管轄外で常に有効",
        "",
        "レビュー:",
        `  user_stories_review  ${onOff(config.reviews.userStories)}`,
        `  architecture_review  ${onOff(config.reviews.architecture)}`,
        `  tasklist_review      ${onOff(config.reviews.tasklist)}`,
        `  plan_review          ${onOff(config.reviews.plan)}`,
        `  test_spec_review     ${onOff(config.reviews.testSpec)}`,
        `  code_review          ${onOff(config.reviews.code)}`,
        `  security_review      ${config.reviews.security}`,
        `  retrospective        ${config.reviews.retrospective}`,
        `  validate             ${config.reviews.validate}`,
        "",
        `[review]（timeout ${config.review.timeoutMinutes} 分）:`,
        ...(["code", "security", "doc"] as const).map((kind) => {
          const settings = config.review[kind];
          const rounds = kind === "doc" ? "" : `  回数 ${settings.maxRounds === 0 ? "無制限" : settings.maxRounds}${settings.autoFix ? "（auto_fix）" : ""}`;
          const models = (["claude", "codex"] as const)
            .map((provider) => {
              const { model, effort } = settings.models[provider];
              return model === undefined && effort === undefined ? "" : `  ${provider}: ${[model, effort].filter(Boolean).join(" / ")}`;
            })
            .join("");
          return `  ${kind.padEnd(9)}${describeProvider(settings.provider)}${rounds}${models}`;
        }),
        "",
        `branch       ${config.branch.prefix}${config.branch.separator}{cycle}${config.branch.separator}{phase}`,
        `pr.title     ${config.pr.title}`,
        `pr.reviewers ${config.pr.reviewers.length === 0 ? "(アサインしない)" : config.pr.reviewers.join(", ")}`,
        `session      ${config.session.title === "" ? "(変更しない)" : config.session.title}`,
        `external     ${config.external.target}`,
        "",
        "[data_integrity]:",
        `  release_branches    ${[unsafeSplit.defaultBranch === null ? `${DEFAULT_BRANCH_MARK}不明` : `${unsafeSplit.defaultBranch}${DEFAULT_BRANCH_MARK}`, ...config.dataIntegrity.releaseBranches].join(", ")}`,
        `  allow_unsafe_split  ${config.dataIntegrity.allowUnsafeSplit}`,
        `  安全でない分割      ${unsafeSplit.allowed ? "許す" : "許さない"}（${unsafeSplit.message}）`,
        "",
        `[consent] deferred    ${deferred.requested ? (deferred.effective ? "有効" : "選んでいるが有効でない") : "選んでいない"}（${deferred.reason}）`,
        "",
        ...describeDeclaration(config),
        "",
        "[diff]（tokens history build-NN の差分の集計）:",
        `  exclude  ${config.diff.exclude.join(", ")}`,
        `  tests    ${config.diff.tests.join(", ")}`,
        "",
        "[context]（メインセッションのコンテキストの上限）:",
        `  limit           ${config.context.limit.toLocaleString("en-US")}`,
        `  estimate_ratio  ${percent(config.context.estimateRatio)}（見積もりの上限 ${config.peakBands.estimateLimit.toLocaleString("en-US")}）`,
        `  merge_ratio     ${percent(config.context.mergeRatio)}（統合の目安 ${config.peakBands.mergeHint.toLocaleString("en-US")}）`,
      );
      if (config.external.githubRepo) lines.push(`  github_repo  ${config.external.githubRepo}`);
      if (config.askAtCreate.length > 0) {
        lines.push(
          "",
          opened
            ? `作成時に決めるキー（このサイクルは未回答・上の値のまま）: ${config.askAtCreate.join(", ")}`
            : `作成時に決めるキー: ${config.askAtCreate.join(", ")}`,
        );
      }
      lines.push(
        "",
        "security_review の判定基準:",
        ...config.security.triggers.split("\n").map((line) => `  ${line}`),
        "",
        `読み込んだ設定: ${config.sources.length > 0 ? config.sources.join(", ") : "(なし・既定値のみ)"}`,
      );
      return lines.join("\n");
    });
  },
});

register({
  name: "config migrate",
  summary: "リポジトリルートの .hikyaku.config にある v2 の conductor の設定を、v3 の形に移す",
  usage: "hikyaku config migrate [--drop] [--dry-run] [--json]",
  writes: true,
  options: ["drop"],
  details: [
    "v2 の [conductor] はプロバイダごとにモデルを分けていました。v3 は [conductor] model と [conductor.models] だけです。",
    "  [conductor.claude] model          → [conductor] model",
    "  [conductor.claude.models]         → [conductor.models]",
    "  [conductor] provider・[conductor.codex]（model / models）→ 削除（移し先が無い）",
    "",
    "--drop は、変換せずに旧キーを消すだけにします（claude の値も取り込まない）。取り込まないと決めたときに使います。",
    "旧キーが残っていると、ルートの設定を読む全てのコマンドが止まります。",
    "",
    "移し先（[conductor] model、[conductor.models] のキー）に別の値が既にあるときは、上書きせずに止めて衝突を示します。",
    "何も書き込みません。どちらを残すか決めて片方を手で消すか、--drop を使ってください。",
    "書き換えは行単位の最小限で、旧キーの行・テーブルを消し、移す値を足すだけです（コメントや他のテーブルは変えません）。",
    "書き換えたあとの内容を解析し直し、旧キーが残っていないことと、移した値が合っていることを確かめてから書きます。",
    "",
    "対象はリポジトリルートの .hikyaku.config だけです。サイクルの .hikyaku.config に残った旧キーは、",
    "閉じたサイクルなら読み飛ばされます。進行中のサイクルに残っていれば、同じ形に手で書き換えてください。",
    "--dry-run は書かずに、変換の前後（どのキーをどうするか）だけを表示します。",
  ].join("\n"),
  run: ({ args }) => {
    const path = join(repoRoot(), ".hikyaku.config");
    if (!existsSync(path)) {
      throw new HikyakuError(`リポジトリルートに .hikyaku.config がありません: ${path}`, "/hikyaku:init を実行して生成してください。");
    }
    const drop = flagBoolean(args, "drop");
    const dryRun = flagBoolean(args, "dry-run");
    const result = migrateConductor(readFileSync(path, "utf8"), { drop });
    if (result.changed && !dryRun) writeFileSync(path, result.content, "utf8");
    for (const note of result.notes) warn(note);
    emit({ path, drop, changed: result.changed, written: result.changed && !dryRun, changes: result.changes, notes: result.notes }, () => {
      if (!result.changed) return `${path} に、v2 の [conductor] の設定（provider / [conductor.claude] / [conductor.codex]）はありません。`;
      const lines = [path, drop ? "旧キーを消します（取り込まない）:" : "v2 の [conductor] の設定を移します:"];
      for (const change of result.changes) {
        const value = change.value === undefined ? "" : ` = ${change.value}`;
        lines.push(change.action === "move" ? `  ${change.from}${value} → ${change.to}` : `  ${change.from}${value} → 削除`);
      }
      lines.push(dryRun ? "(--dry-run のため書き込んでいません)" : "書き換えました。差分を確認してコミットしてください。");
      return lines.join("\n");
    });
  },
});

/** config validate が検査した設定ファイル1つ */
interface InspectedFile {
  path: string;
  scope: "root" | "cycle";
  /** サイクルの設定ならそのサイクル（ディレクトリ名）と status */
  cycle?: string;
  status?: CycleStatus;
  problems: InspectedProblem[];
}

/** error = 作業が止まる / warning = 閉じたサイクルの設定の知らないキー・廃止キーで、読み込みが読み飛ばすので知らせるだけ */
type InspectedProblem = Omit<ConfigFileProblem, "kind"> & { kind: ConfigFileProblem["kind"] | "load"; severity: "error" | "warning" };

register({
  name: "config validate",
  summary: "リポジトリルートと各サイクルの .hikyaku.config を検査し、存在しないキー・不正な値・廃止キーをまとめて示す",
  usage: "hikyaku config validate [--root <path>] [--json]",
  options: [],
  details: [
    "読み込みは最初の問題で止まりますが、これは設定ファイルごとにすべての問題を並べます。読み取り専用です。",
    "",
    "検査する設定ファイル:",
    "  - リポジトリルートの .hikyaku.config",
    "  - cycles.md にある各サイクルの .hikyaku.config（あれば）",
    "",
    "示す問題:",
    "  - 存在しないキー（綴りの近いキーがあれば「もしかして」で候補を添える）",
    "  - 型の誤り・値の範囲外（使用できる値を添える）",
    "  - 廃止したキー（移行先を案内する）",
    "  - その設定ファイルには書けないキー（サイクル設定の profile、ルート設定の [consent] など）",
    "  - キー同士の関係（[context] の merge_ratio < estimate_ratio など）。ほかの問題が無いときだけ、",
    "    実際に読み込んで確かめる。サイクルの設定はルートの設定に重ねた結果で確かめる",
    "",
    "問題があれば終了コード 2 で終了します。閉じたサイクル（closed / abandoned）の設定の知らないキーと v3 で廃止したキーは、",
    "前後の版の互換を壊さないよう警告にとどめます（終了コードは変えない）。読むだけの操作（cycle list・cycle status・",
    "validate）も、閉じたサイクルの設定のそれらのキーは読み飛ばします。型や範囲の誤り・書けない場所のキー・",
    "キー同士の関係の問題は、閉じたサイクルの設定でもそれらの操作を止めるので、エラーにします。",
  ].join("\n"),
  run: ({ args }) => {
    const rootFlag = flagString(args, "root");
    const repoConfigPath = join(repoRoot(), ".hikyaku.config");
    if (!existsSync(repoConfigPath)) {
      throw new HikyakuError(`リポジトリルートに .hikyaku.config がありません: ${repoConfigPath}`, "/hikyaku:init を実行して生成してください。");
    }

    const files: InspectedFile[] = [];
    const rootInspection = inspectConfigFile(repoConfigPath, "root");
    const rootFile: InspectedFile = { path: repoConfigPath, scope: "root", problems: rootInspection.problems.map((problem) => ({ ...problem, severity: "error" })) };
    files.push(rootFile);
    if (rootFile.problems.length === 0) rootFile.problems.push(...loadProblems(() => loadConfig({ root: rootFlag, allowMissingRoot: true })));

    // HIKYAKU_ROOT はルートの設定に問題があっても引けるかぎり引き、サイクルの設定も検査する
    const declared = rootInspection.table?.["hikyaku_root"] ?? rootInspection.table?.["doc_root"];
    const configured = rootFlag ?? (typeof declared === "string" ? declared : undefined);
    const hikyakuRoot = configured === undefined ? undefined : resolve(repoRoot(), configured);
    const records = hikyakuRoot !== undefined && existsSync(cyclesPath(hikyakuRoot)) ? loadCycles(hikyakuRoot) : [];
    for (const record of records) {
      const directory = cycleDir(hikyakuRoot as string, record);
      const path = join(directory, ".hikyaku.config");
      if (!existsSync(path)) continue;
      const closed = record.status !== "active";
      const file: InspectedFile = {
        path,
        scope: "cycle",
        cycle: cycleDirName(record),
        status: record.status,
        problems: inspectConfigFile(path, "cycle").problems.map((problem) => ({
          ...problem,
          // 閉じたサイクルの読み込みが読み飛ばすもの（知らないキーと v3 で廃止したキー）だけを警告にする
          severity: closed && (problem.kind === "unknown" || problem.kind === "retired") ? "warning" : "error",
        })),
      };
      // ルートの設定に問題があると、重ねた結果の問題がどちらのものか分からないので確かめない。
      // 閉じたサイクルの知らないキーは読み込みも読み飛ばすので、それだけなら確かめる
      if (file.problems.every((problem) => problem.severity === "warning") && rootFile.problems.length === 0) {
        file.problems.push(...loadProblems(() => loadConfig({ root: rootFlag, cycleDir: directory, closedCycle: closed })));
      }
      files.push(file);
    }

    const count = (severity: InspectedProblem["severity"]): number =>
      files.reduce((sum, file) => sum + file.problems.filter((problem) => problem.severity === severity).length, 0);
    const errors = count("error");
    const warnings = count("warning");
    emit({ ok: errors === 0, errors, warnings, files }, () => {
      const lines: string[] = [];
      for (const file of files) {
        const label = file.cycle === undefined ? file.path : `${file.path}（${file.cycle}・${file.status}）`;
        const mark = file.problems.length === 0 ? "✓" : file.problems.some((problem) => problem.severity === "error") ? "✗" : "!";
        lines.push(`${mark} ${label}`);
        for (const problem of file.problems) {
          const note = problem.severity === "warning" ? "（閉じたサイクルの設定なので警告にとどめます）" : "";
          lines.push(`    - ${problem.message}${note}`);
          for (const line of problem.hint?.split("\n") ?? []) lines.push(`      ${line}`);
        }
      }
      if (hikyakuRoot === undefined) lines.push("", "HIKYAKU_ROOT を引けないので、サイクルの設定は検査していません。");
      lines.push("", errors === 0 && warnings === 0 ? "問題はありません。" : `エラー ${errors} 件・警告 ${warnings} 件`);
      return lines.join("\n");
    });
    if (errors > 0) {
      throw new ValidationError(
        files.flatMap((file) => file.problems.filter((problem) => problem.severity === "error").map((problem) => `${file.path}: ${problem.message}`)),
      );
    }
  },
});

/** 読み込みで止まる問題（キー同士の関係など）。読み込めれば無し */
function loadProblems(load: () => unknown): InspectedFile["problems"] {
  try {
    load();
    return [];
  } catch (error) {
    if (!(error instanceof HikyakuError)) throw error;
    return [{ kind: "load", message: error.message, hint: error.hint, severity: "error" }];
  }
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function describeCeiling(declaration: AppDeclaration | undefined): string {
  if (declaration === undefined) return "上限を設けない（宣言なし）";
  const ceiling = ceilingOf(declaration.axes);
  return ceiling === "なし" ? "なし（何も任せない）" : `害「${ceiling}」まで`;
}

/**
 * [app]・[[app.areas]]・[boundaries] の表示。宣言は作業ツリーのもの。上限は、作業ツリーの宣言からのものと、
 * 基準（ユーザーがマージした宣言）と比べた最も厳しい宣言からのものを並べる
 */
function describeDeclaration(config: ResolvedConfig): string[] {
  const { app, boundaries } = config;
  const effective = effectiveDeclaration(config);
  const lines = ["[app]（アプリケーションの状況。この版では検査と表示だけで、ゲートの判定にはまだ使わない）:"];
  if (app === undefined) {
    lines.push(effective.declaration === undefined ? "  宣言なし（上限を設けない）" : "  作業ツリーには宣言なし（基準の宣言で上限が決まる）");
  } else {
    lines.push(
      `  exposure / data / impact  ${app.axes.exposure} / ${app.axes.data} / ${app.axes.impact}`,
      `  merge_gate                ${app.mergeGate ?? "(未宣言)"}`,
      `  上限（作業ツリーの宣言）  ${describeCeiling(app)}`,
    );
    for (const area of app.areas) {
      const axes = (["exposure", "data", "impact"] as const).flatMap((axis) => (area[axis] === undefined ? [] : [`${axis}=${area[axis]}`]));
      lines.push(`  重い領域 ${area.name}  ${area.paths.join(", ")}${axes.length > 0 ? `（${axes.join(" ")}）` : ""}`);
    }
  }
  if (app !== undefined || effective.declaration !== undefined) {
    lines.push(`  上限（基準と比べた最も厳しい宣言）  ${describeCeiling(effective.declaration)}${effective.incomplete ? "（読めない基準があるので、判定では同意に倒す）" : ""}`);
  }
  for (const notice of effective.notices) lines.push(`  注意: ${notice}`);
  lines.push(
    "[boundaries]:",
    `  external  ${boundaries.external.length === 0 ? "(なし)" : boundaries.external.join(", ")}`,
    `  internal  ${boundaries.internal.length === 0 ? "(なし)" : boundaries.internal.join(", ")}`,
  );
  return lines;
}

/** 割合を小数第1位までの百分率で表す（2/3 → 66.7%） */
function percent(ratio: number): string {
  return `${Math.round(ratio * 1000) / 10}%`;
}
