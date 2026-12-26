/** config — 解決済みの設定を出力する */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { flagBoolean, flagString } from "../lib/args.mts";
import { removeRetired } from "../lib/config-migrate.mts";
import { repoRoot } from "../lib/paths.mts";
import {
  IGNORED_HINT,
  inspectConfigFile,
  loadConfig,
  type AppDeclaration,
  type ConfigFileProblem,
  type ResolvedConfig,
} from "../lib/config.mts";
import { cycleDir, cycleDirName, cyclesPath, loadCycles, type CycleStatus } from "../lib/cycles.mts";
import { ceilingOf, effectiveDeclaration } from "../lib/risk.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { emit, warn } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { describeSource, openCycle, openCycleIfAny } from "../lib/workspace.mts";

register({
  name: "config",
  summary: "ルートとサイクルの設定をマージして表示する",
  usage: "hikyaku config [<cycle>] [--root <path>] [--require-cycle | --no-cycle] [--json]",
  options: ["require-cycle", "no-cycle"],
  maxOperands: 1,
  details: [
    "設定は次の順にキー単位でマージされます:",
    "  1. リポジトリルート/.hikyaku.config（必須）",
    "  2. {HIKYAKU_ROOT}/cycles/{NNN}-{slug}/.hikyaku.config（任意）",
    "",
    "サイクル側で上書きできないのは hikyaku_root・ask・[app]・[boundaries] です",
    "（理由は docs/configuration/config-file.md の「サイクル側で上書きできないキー」）。",
    "",
    "サイクルを省略した場合は、現在のブランチ → .hikyaku.local の順で選択済みのサイクルを使い、",
    "未選択ならリポジトリルートの設定を返します。進行中サイクルの件数からは選びません。",
    "--require-cycle は作業開始用です。引数 → ブランチ → 栞 → 唯一の active の順で対象を必須解決し、",
    "未作成や未選択で複数候補があればエラーにします。",
    "--no-cycle はサイクルに属さない patch 用です。選択済みのサイクルも参照せず、ルート設定を返します。",
    "",
    "ルート設定の ask に並べたキーは、サイクルを作るときに尋ねます。答えはそのサイクルの",
    ".hikyaku.config に記録されるので、答えていなければルート設定の値のままです。",
    "",
    "[app]・[[app.areas]]・[boundaries] はアプリケーションの状況と境界の宣言で、ルート設定でのみ書けます。",
    "上限は、作業ツリーの宣言からのものと、base_branch・デフォルトブランチとの merge-base にある宣言",
    "（ユーザーがマージした宣言）と比べた最も厳しいものを並べます。設計の同意（G4）の判定に使います。",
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
      : loadConfig({ root: flagString(args, "root") });

    const retired = config.retired.map((error) => error.message);
    for (const error of config.retired) warn(`${error.message}（作業では止まります）`);
    for (const name of config.ignored) warn(`${name} は廃止したので効きません。${IGNORED_HINT}`);

    emit({ ...config, retired, cycle: opened?.context.name, cycleSource: opened?.context.source }, () => {
      const lines: string[] = [];
      if (opened) {
        lines.push(
          `cycle        ${opened.context.name}（${describeSource(opened.context.source)}）`,
        );
      }
      lines.push(
        `repoRoot     ${config.repoRoot}`,
        `hikyakuRoot  ${config.hikyakuRoot}`,
        `baseBranch   ${config.baseBranch ?? "(自動検出)"}`,
        "",
        "ユーザーの同意で止まるゲート（設定では外せません）:",
        "  G1  要件の合意        必ず",
        "  G4  設計の同意        外との境界・運用する人の行動・尋ねていない残る危険・[app] の上限を超える害に当たる回",
        "  G10 永続化の同意      decisions・constraints の変更か、ユーザーが決める未決の事項がある回",
        "",
        `security_review  ${config.securityReview}（セキュリティ専任のレビュー。recommended は差分の判定に当たったとき）`,
        "",
        `branch       ${config.branch.prefix}${config.branch.separator}{cycle}${config.branch.separator}{phase}`,
        `pr.title     ${config.pr.title}`,
        `pr.reviewers ${config.pr.reviewers.length === 0 ? "(アサインしない)" : config.pr.reviewers.join(", ")}`,
        `session      ${config.session.title === "" ? "(変更しない)" : config.session.title}`,
        `external     ${config.external.target}`,
        "",
        ...describeDeclaration(config),
        "",
        "[diff]（差分の事実の分類）:",
        `  exclude  ${config.diff.exclude.join(", ")}`,
        `  tests    ${config.diff.tests.join(", ")}`,
        "",
        "[context]（ビルド1つを受け持つサブエージェントの文脈の上限）:",
        `  limit           ${config.context.limit.toLocaleString("en-US")}`,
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
        "セキュリティ専任のレビューを足すかを AI が見るときの基準（[review.security] triggers）:",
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
  summary: "リポジトリルートの .hikyaku.config から、v4 で廃止した設定を消す",
  usage: "hikyaku config migrate [--dry-run] [--json]",
  writes: true,
  options: [],
  details: [
    "4.0.0 で廃止した設定を消します。残っていても効きません。対象は、profile、確認のゲート（*_gate）と中間レビュー（*_review。",
    "security_review は残る）・retrospective・validate のキー、[review]（[review.security] triggers は残る）、[data_integrity]、",
    "[consent]、[metrics]、[rules]、[conductor]、[context] の estimate_ratio / merge_ratio、[agents] cycle_scanner、",
    "[pr] reviewers_skip の無くなった作業の種類です。",
    "書き換えは行単位の最小限で、ほかのテーブルとコメントは変えません。書き換えたあとの内容を解析し直し、ほかの値が",
    "変わっていないことを確かめてから書きます。",
    "",
    "対象はリポジトリルートの .hikyaku.config だけです。サイクルの .hikyaku.config に残っていれば、手で消してください。",
    "--dry-run は書かずに、何を消すかだけを表示します。",
  ].join("\n"),
  run: ({ args }) => {
    const path = join(repoRoot(), ".hikyaku.config");
    if (!existsSync(path)) {
      throw new HikyakuError(`リポジトリルートに .hikyaku.config がありません: ${path}`, "/hikyaku:init を実行して生成してください。");
    }
    const dryRun = flagBoolean(args, "dry-run");
    const result = removeRetired(readFileSync(path, "utf8"));
    if (result.changed && !dryRun) writeFileSync(path, result.content, "utf8");
    emit({ path, changed: result.changed, written: result.changed && !dryRun, removed: result.removed }, () => {
      if (!result.changed) return `${path} に、廃止した設定はありません。`;
      return [
        path,
        "廃止した設定を消します:",
        ...result.removed.map((name) => `  ${name}`),
        dryRun ? "(--dry-run のため書き込んでいません)" : "書き換えました。差分を確認してコミットしてください。",
      ].join("\n");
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
    "  - 廃止したキー（移行先を案内する）。v4 で廃止した設定（プロファイル・[review]・[conductor] など）は読み飛ばすので、警告だけを出す",
    "  - その設定ファイルには書けないキー（サイクル設定の ask・[app] など）",
    "  - キー同士の関係（[app] の3軸がそろっているか など）。ほかの問題が無いときだけ、",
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
    const rootFile: InspectedFile = { path: repoConfigPath, scope: "root", problems: rootInspection.problems.map((problem) => ({ ...problem, severity: problem.kind === "ignored" ? "warning" : "error" })) };
    files.push(rootFile);
    const rootFailed = (): boolean => rootFile.problems.some((problem) => problem.severity === "error");
    if (!rootFailed()) rootFile.problems.push(...loadProblems(() => loadConfig({ root: rootFlag, allowMissingRoot: true })));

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
          severity: problem.kind === "ignored" || (closed && (problem.kind === "unknown" || problem.kind === "retired")) ? "warning" : "error",
        })),
      };
      // ルートの設定に問題があると、重ねた結果の問題がどちらのものか分からないので確かめない。
      // 閉じたサイクルの知らないキーは読み込みも読み飛ばすので、それだけなら確かめる
      if (file.problems.every((problem) => problem.severity === "warning") && !rootFailed()) {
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
          const note = problem.severity !== "warning" ? "" : problem.kind === "ignored" ? "（効かない設定です。警告にとどめます）" : "（閉じたサイクルの設定なので警告にとどめます）";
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
