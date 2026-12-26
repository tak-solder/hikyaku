/** cycle new / list / status / close — サイクルのライフサイクル操作 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { flagBoolean, flagList, flagString, type ParsedArgs } from "../lib/args.mts";
import { branchName } from "../lib/branch.mts";
import {
  checkExternalTarget,
  EXTERNAL_TARGETS,
  loadConfig,
  type AskKey,
  type ExternalTarget,
  type ProfileName,
  type ResolvedConfig,
} from "../lib/config.mts";
import {
  cycleDir,
  cycleDirName,
  cyclesPath,
  dependencyTarget,
  findCycleByKey,
  loadCycles,
  nextCycleId,
  normalizeSlug,
  renderCyclesFile,
  type CycleRecord,
} from "../lib/cycles.mts";
import { HikyakuError } from "../lib/errors.mts";
import { listRemoteBranches } from "../lib/git.mts";
import { localPath, readLocalState, writeLocalState } from "../lib/local.mts";
import { deriveState, phaseLabel, suggestFor } from "../lib/phase.mts";
import { emit, table } from "../lib/output.mts";
import { formatRef } from "../lib/refs.mts";
import { pluginVersion } from "../lib/paths.mts";
import { register } from "../lib/registry.mts";
import { closingUserItems, cycleTimeline, itemJson, itemLine, readLedger, summarize, whoLabel, type LedgerSummary } from "../lib/ledger.mts";
import { openCycle, type CycleContext } from "../lib/workspace.mts";

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function findCycle(records: CycleRecord[], key: string): CycleRecord {
  const found = findCycleByKey(records, key);
  if (!found) {
    throw new HikyakuError(
      `サイクルが見つかりません: ${key}`,
      `hikyaku cycle list で一覧を確認してください。`,
    );
  }
  return found;
}

/** create-cycle 時に決めた値。サイクルの .hikyaku.config に書き出す */
interface Decided {
  baseBranch: string | undefined;
  branchPrefix: string | undefined;
  branchSeparator: string | undefined;
  prTitle: string | undefined;
  sessionTitle: string | undefined;
  externalTarget: ExternalTarget | undefined;
  externalGithubRepo: string | undefined;
}

/** どのキーも渡されていなければ何も書かない */
function hasAnyDecision(decided: Decided): boolean {
  return Object.values(decided).some((value) => value !== undefined);
}

function readDecided(args: ParsedArgs): Decided {
  const separator = flagString(args, "branch-separator");
  if (separator === "") {
    throw new HikyakuError(
      "--branch-separator に空文字は指定できません",
      "空文字にするとブランチ名からサイクルとフェーズを解析できなくなります。",
    );
  }

  const rawTarget = flagString(args, "external");
  if (args.flags.has("external-project")) {
    throw new HikyakuError(
      "--external-project は v3 で廃止しました",
      `Asana への投影は廃止しました。使用できる --external の値: ${EXTERNAL_TARGETS.join(" | ")}`,
    );
  }
  const target = rawTarget === undefined ? undefined : checkExternalTarget(rawTarget, "--external");

  return {
    baseBranch: flagString(args, "base-branch"),
    branchPrefix: flagString(args, "branch-prefix"),
    branchSeparator: separator,
    prTitle: flagString(args, "pr-title"),
    sessionTitle: flagString(args, "session-title"),
    externalTarget: target,
    externalGithubRepo: flagString(args, "external-repo"),
  };
}

/** TOML の基本文字列。テンプレートに引用符が入りうるのでエスケープする */
function tomlString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

function renderCycleConfig(cycleName: string, decided: Decided): string {
  const lines = [
    `# ${cycleName} の設定（作成時に決めた分）`,
    "#",
    "# リポジトリルートの .hikyaku.config にキー単位で重なります。",
    "# ここに書かなかったキーはルートの値のままです。",
    "",
  ];
  if (decided.baseBranch !== undefined) {
    lines.push(`base_branch = ${tomlString(decided.baseBranch)}`, "");
  }
  if (decided.branchPrefix !== undefined || decided.branchSeparator !== undefined) {
    lines.push("[branch]");
    if (decided.branchPrefix !== undefined) {
      lines.push(`prefix = ${tomlString(decided.branchPrefix)}`);
    }
    if (decided.branchSeparator !== undefined) {
      lines.push(`separator = ${tomlString(decided.branchSeparator)}`);
    }
    lines.push("");
  }
  if (decided.prTitle !== undefined) {
    lines.push("[pr]", `title = ${tomlString(decided.prTitle)}`, "");
  }
  if (decided.sessionTitle !== undefined) {
    lines.push("[session]", `title = ${tomlString(decided.sessionTitle)}`, "");
  }
  if (decided.externalTarget !== undefined || decided.externalGithubRepo !== undefined) {
    lines.push("[external]");
    if (decided.externalTarget !== undefined) {
      lines.push(`target = ${tomlString(decided.externalTarget)}`);
    }
    if (decided.externalGithubRepo !== undefined) {
      lines.push(`github_repo = ${tomlString(decided.externalGithubRepo)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** まだ答えていないキーを、スキルが尋ねられる形で並べる */
function describeAsk(keys: AskKey[], config: ResolvedConfig): string[] {
  if (keys.length === 0) return [];
  const lines = ["", "作成時に決めるキー（ルート設定の ask）:"];
  for (const key of keys) {
    lines.push(`  ${key.padEnd(17)} ${ASK_FLAGS[key]}`, `${" ".repeat(19)} 既定: ${ASK_DEFAULT[key](config)}`);
  }
  lines.push(
    "",
    "ユーザーに尋ねてから、上のオプションを付けて実行し直してください。",
    "既定のままで良ければ渡さなくて構いません（既定値で作成されます）。",
  );
  return lines;
}

/** 尋ねるときに提示する既定。ルート設定の値、無ければ組み込みの既定 */
const ASK_DEFAULT: Record<AskKey, (config: ResolvedConfig) => string> = {
  base_branch: (c) => c.baseBranch ?? "(自動検出)",
  "branch.prefix": (c) => c.branch.prefix,
  "branch.separator": (c) => c.branch.separator,
  "pr.title": (c) => c.pr.title,
  "session.title": (c) => (c.session.title === "" ? "(セッション名を変更しない)" : c.session.title),
  "external.target": (c) => c.external.target,
};

/** ask のキーごとに「もう決まったか」を見る */
const ANSWERED: Record<AskKey, (decided: Decided) => boolean> = {
  base_branch: (d) => d.baseBranch !== undefined,
  "branch.prefix": (d) => d.branchPrefix !== undefined,
  "branch.separator": (d) => d.branchSeparator !== undefined,
  "pr.title": (d) => d.prTitle !== undefined,
  "session.title": (d) => d.sessionTitle !== undefined,
  "external.target": (d) => d.externalTarget !== undefined,
};

const ASK_FLAGS: Record<AskKey, string> = {
  base_branch: "--base-branch <name>",
  "branch.prefix": "--branch-prefix <text>",
  "branch.separator": "--branch-separator <text>",
  "pr.title": "--pr-title <template>",
  "session.title": "--session-title <template>",
  "external.target": `--external <${EXTERNAL_TARGETS.join("|")}> [--external-repo <owner/repo>]`,
};

register({
  name: "cycle new",
  summary: "サイクルを採番してディレクトリを作り、cycles.md に追記する",
  usage:
    "hikyaku cycle new <slug> [--ticket <ref>] [--depends 001,002]\n" +
    "                           [--base-branch <name>] [--branch-prefix <text>] [--branch-separator <text>]\n" +
    "                           [--pr-title <template>] [--session-title <template>]\n" +
    `                           [--external <${EXTERNAL_TARGETS.join("|")}>] [--external-repo <owner/repo>] [--dry-run]`,
  options: ["ticket", "depends", "summary", "base-branch", "branch-prefix", "branch-separator", "pr-title", "session-title", "external", "external-repo"],
  maxOperands: 1,
  writes: true,
  details: [
    "ルート設定の ask に並べたキーは「作成時に決める」という宣言です。--dry-run の",
    "出力に対象キー・既定値・対応するオプションが並ぶので、ユーザーに尋ねてから",
    "渡し直してください。渡された値は {サイクル}/.hikyaku.config に書き出します。",
    "",
    "渡さなくてもエラーにはしません。ルート設定の値（無ければ組み込みの既定）が",
    "そのまま使われます。スキルを通さず直接叩いた場合に壊れないためです。",
    "",
    "slug は英数字とハイフンに正規化されます。ブランチ名の解析を壊さないためです。",
    "",
    "cycles.md には作成時の Hikyaku バージョンも記録します。ディレクトリ構造や",
    "ファイル形式は作成時に決まるため、後からそれを解釈するのに必要です。",
    "",
    "--depends はサイクルの依存です。依存先が終わるまで、このサイクルは始められません。",
  ].join("\n"),
  run: ({ args, operands }) => {
    // サイクルディレクトリはこのコマンドが作る。まだサイクル設定は存在しえないので
    // 表示するブランチ名はベースの規則で組み立てる
    const config = loadConfig({ root: flagString(args, "root") });
    const rawSlug = operands[0];
    if (rawSlug === undefined) {
      throw new HikyakuError("slug を指定してください", "例: hikyaku cycle new billing");
    }

    // profile は廃止した。以前の版の呼び出しが渡しても読まない（cycles.md の列は、以前のサイクルを読むために残す）
    const profile: ProfileName = "standard";

    const decided = readDecided(args);
    const slug = normalizeSlug(rawSlug);
    const records = loadCycles(config.hikyakuRoot);
    if (records.some((record) => record.slug === slug && record.status === "active")) {
      throw new HikyakuError(`同じ slug の進行中サイクルが既にあります: ${slug}`);
    }

    const dependsOn = flagList(args, "depends") ?? [];
    for (const dep of dependsOn) {
      const target = records.find((record) => record.id === dep);
      if (!target) throw new HikyakuError(`依存先のサイクルが存在しません: ${dep}`);
    }

    const record: CycleRecord = {
      id: nextCycleId(records),
      slug,
      status: "active",
      profile,
      hikyaku: pluginVersion(),
      ticket: flagString(args, "ticket") ?? "",
      external: "",
      dependsOn,
      started: today(),
      finished: "",
      summary: flagString(args, "summary") ?? "",
    };

    const name = cycleDirName(record);
    const directory = cycleDir(config.hikyakuRoot, record);
    const dryRun = flagBoolean(args, "dry-run");
    const active = records.filter((r) => r.status === "active");

    // 決めた値はまだファイルに無いので、表示するブランチ名にはここで重ねる
    const naming = {
      prefix: decided.branchPrefix ?? config.branch.prefix,
      separator: decided.branchSeparator ?? config.branch.separator,
    };
    const remaining = config.askAtCreate.filter((key) => !ANSWERED[key](decided));
    const cycleConfig = hasAnyDecision(decided) ? renderCycleConfig(name, decided) : undefined;
    const cycleConfigPath = join(directory, ".hikyaku.config");

    emit(
      {
        cycle: record,
        directory,
        dryRun,
        activeCycles: active.map((r) => cycleDirName(r)),
        askAtCreate: remaining,
        cycleConfig:
          cycleConfig === undefined
            ? null
            : { path: relative(config.repoRoot, cycleConfigPath), content: cycleConfig },
      },
      () => {
        const lines = [
          `サイクル ${name} を作成します`,
          "",
          `  hikyaku   ${record.hikyaku}`,
          `  チケット  ${record.ticket || "—"}`,
          `  依存      ${dependsOn.length > 0 ? dependsOn.join(", ") : "—"}`,
          `  ディレクトリ  ${relative(config.repoRoot, directory)}`,
          `  ブランチ  ${branchName(naming, "through", name)}`,
        ];
        if (cycleConfig !== undefined) {
          lines.push(
            "",
            `${relative(config.repoRoot, cycleConfigPath)} に書き出します:`,
            ...cycleConfig.split("\n").map((line) => `  ${line}`),
          );
        }
        lines.push(...describeAsk(remaining, config));
        if (active.length > 0) {
          lines.push(
            "",
            "他に進行中のサイクルがあります。設計の重複に注意してください:",
            ...active.map((r) => `  - ${cycleDirName(r)}（${r.summary || "要約なし"}）`),
          );
        }
        if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
        return lines.join("\n");
      },
    );

    if (dryRun) return;

    mkdirSync(join(directory, "planning"), { recursive: true });
    mkdirSync(join(directory, "design"), { recursive: true });
    if (cycleConfig !== undefined) writeFileSync(cycleConfigPath, cycleConfig, "utf8");
    writeFileSync(cyclesPath(config.hikyakuRoot), renderCyclesFile([...records, record]), "utf8");
  },
});

register({
  name: "cycle use",
  summary: "このチェックアウトで作業するサイクルを記録する",
  usage: "hikyaku cycle use <id|slug> [--root <path>] [--dry-run]",
  writes: true,
  details: [
    "{HIKYAKU_ROOT}/.hikyaku.local に記録します。git 管理対象外なので、",
    "他のメンバーには影響しません。",
    "",
    "サイクル省略時の対象決定は 現在のブランチ → この記録 → 唯一の進行中サイクル",
    "の順です。チーム開発では「最後にコミットされたサイクル」が他メンバーのもので",
    "あることが普通なので、リポジトリ側からは導出せずここに記録します。",
    "",
    "これはワークフローの状態ではなく作業の栞です。読むのは対象サイクルの決定だけで、",
    "next / validate / cycle status など判断に使う処理は参照しません。消しても支障は",
    "ありません（次にどのサイクルで作業するかを尋ねられるだけです）。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const key = operands[0];
    if (key === undefined) {
      throw new HikyakuError(
        "サイクルを指定してください",
        "例: hikyaku cycle use 002-billing",
      );
    }

    const record = findCycle(loadCycles(config.hikyakuRoot), key);
    // サイクルを作った直後に呼ばれるので、サイクル設定の誤りをここで止める（次のフェーズのコマンドまで持ち越さない）
    loadConfig({ root: flagString(args, "root"), cycleDir: cycleDir(config.hikyakuRoot, record), closedCycle: record.status !== "active" });
    const name = cycleDirName(record);
    const path = localPath(config.hikyakuRoot);
    // 壊れた栞に上書きできないと、復旧手段が無くなる。読めなければ無視して上書きする
    let previous: string | undefined;
    try {
      previous = readLocalState(config.hikyakuRoot).cycle;
    } catch {
      previous = undefined;
    }
    const dryRun = flagBoolean(args, "dry-run");

    emit({ cycle: name, previous, path, dryRun }, () => {
      const lines = [
        `作業サイクルを ${name} に設定します${previous ? `（前回: ${previous}）` : ""}`,
        `記録先: ${relative(config.repoRoot, path)}`,
      ];
      if (record.status !== "active") {
        lines.push(
          `⚠ このサイクルは ${record.status} です。省略時の対象には選ばれません（active のみ）。`,
        );
      }
      if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
      return lines.join("\n");
    });

    if (!dryRun) writeLocalState(config.hikyakuRoot, name);
  },
});

register({
  name: "cycle link",
  summary: "GitHub に起票したサイクルの issue の参照を記録する",
  usage: "hikyaku cycle link [<cycle>] --external <url> [--dry-run]",
  writes: true,
  details: [
    "cycles.md の外部列を埋めます。gh CLI が使える場合は external sync が自動で",
    "記録するので、このコマンドを直接使うのは GitHub MCP でスキル側が起票した場合です。",
    "",
    "参照は `[#12](URL)` に整えて記録します。表記が揃っていないと表が横に伸びて",
    "読めなくなるためで、判定に使う値ではありません（完了判定は常に各ビルドの完了の記録）。",
    "",
    "外部システムはあくまで可視化のためのビューです。ここに記録された参照を",
    "読み取りや完了判定に使うことはありません。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const { config, context: ctx } = openCycle(args, operands[0]);
    const external = flagString(args, "external");
    if (external === undefined) {
      throw new HikyakuError("--external にサイクルの issue の URL を指定してください");
    }

    const records = loadCycles(config.hikyakuRoot);
    const formatted = formatRef(external, "issue");
    const next = records.map((record) =>
      record.id === ctx.record.id ? { ...record, external: formatted } : record,
    );
    const dryRun = flagBoolean(args, "dry-run");

    emit({ cycle: ctx.name, external: formatted, previous: ctx.record.external, dryRun }, () => {
      const lines = [`${ctx.name} の外部列を ${formatted} にします`];
      if (ctx.record.external !== "") lines.push(`（前の値: ${ctx.record.external}）`);
      if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
      return lines.join("\n");
    });

    if (!dryRun) writeFileSync(cyclesPath(config.hikyakuRoot), renderCyclesFile(next), "utf8");
  },
});

register({
  name: "cycle list",
  summary: "サイクルの一覧と導出した状態を表示する",
  usage: "hikyaku cycle list [--active] [--root <path>] [--json]",
  details: [
    "--active を付けると進行中のサイクルだけを表示します。",
    "並行サイクルの検出はここを起点に行います。",
    "",
    "状態は保存せず導出します:",
    "  planning   user-stories.md が無い",
    "  designing  user-stories.md はあるが design-delta.md が無い",
    "  building   設計を終えた（ビルド・永続化・PR の途中。手順の現在地は step where）",
    "  legacy     v3 までの経路で設計かビルドを始めた（v4 では進められない）",
    "  closed     cycles.md に記録された status",
  ].join("\n"),
  run: ({ args }) => {
    const root = flagString(args, "root");
    const config = loadConfig({ root });
    const records = loadCycles(config.hikyakuRoot);
    const onlyActive = flagBoolean(args, "active");

    const rows = records
      .filter((record) => !onlyActive || record.status === "active")
      .map((record) => {
        const state = deriveState(cycleDir(config.hikyakuRoot, record), record);
        return { record, phase: state.phase, label: phaseLabel(state) };
      });

    emit(
      {
        cycles: rows.map((row) => ({
          ...row.record,
          phase: row.phase,
        })),
      },
      () =>
        rows.length === 0
          ? onlyActive && records.length > 0
            ? "進行中のサイクルはありません。新しく始めるなら /hikyaku:cycle にチケットを渡してください。"
            : "サイクルはまだありません。/hikyaku:cycle にチケットを渡して始めてください。"
          : table(
              rows.map((row) => [
                cycleDirName(row.record),
                row.label,
                row.record.ticket || "—",
                row.record.summary || "—",
              ]),
              ["サイクル", "状態", "チケット", "要約"],
            ),
    );
  },
});

register({
  name: "cycle status",
  summary: "1つのサイクルの状態と、中断していればその再開点を表示する",
  usage: "hikyaku cycle status <id|slug> [--root <path>] [--json]",
  details: [
    "段階（planning / designing / building）は文書の有無から導きます。手順の中の現在地は step where が返します。",
    "",
    "着手中のブランチは origin から取得します。到達できない場合は表示が落ちるだけです。",
    "",
    "依存しているサイクル（cycles.md の依存列）のうち、終わっていないものを JSON の cycleDependencies に返します。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const root = flagString(args, "root");
    const base = loadConfig({ root });
    const key = operands[0];
    if (key === undefined) throw new HikyakuError("サイクルを指定してください");

    const records = loadCycles(base.hikyakuRoot);
    const record = findCycle(records, key);
    const name = cycleDirName(record);
    const directory = cycleDir(base.hikyakuRoot, record);
    // [branch] はサイクル側で上書きできるので、着手中ブランチの絞り込みには
    // そのサイクルの設定を使う。ベースの規則で絞ると1件も当たらない
    const config = loadConfig({ root, cycleDir: directory, closedCycle: record.status !== "active" });

    const remote = await listRemoteBranches(config.repoRoot);
    const ctx: CycleContext = { record, name, directory, source: "explicit" };
    const state = deriveState(directory, record);

    // 依存しているサイクルのうち、終わっていないもの。閉じたサイクルでは読まない
    const cycleWaits = record.status !== "active" ? [] : records.filter((other) => other.status === "active" && record.dependsOn.some((value) => dependencyTarget(records, value)?.id === other.id));

    const prefix = branchName(config.branch, "through", name).replace(/through$/, "");
    const inProgress = remote.names.filter((branchRef) => branchRef.startsWith(prefix));

    // 未決事項。記録を読めなくても status は止めない（直し方は ledger list が示す）
    let ledger: LedgerSummary = { due: [], open: [], rejected: [] };
    let ledgerError: string | null = null;
    try {
      ledger = summarize(readLedger(directory), cycleTimeline(config, ctx));
    } catch (error) {
      ledgerError = error instanceof Error ? error.message : String(error);
    }

    emit(
      {
        cycle: record,
        phase: state.phase,
        resumeAt: state.resumeAt ?? null,
        branches: inProgress,
        remoteUnavailable: remote.unavailable,
        cycleDependencies: cycleWaits.map((other) => ({ cycle: other.id, name: cycleDirName(other) })),
        ledger: {
          due: ledger.due.map(itemJson),
          open: ledger.open.map(itemJson),
          rejected: ledger.rejected.map(itemJson),
          ...(ledgerError === null ? {} : { error: ledgerError }),
        },
        suggestion: suggestFor(state, name),
      },
      () => {
        const lines = [
          `cycle ${name}: ${phaseLabel(state)}${versionNote(record.hikyaku)}`,
        ];
        if (state.resumeAt !== undefined) lines.push("", `  次に作る文書: ${state.resumeAt}`);

        if (cycleWaits.length > 0) {
          lines.push("", "  依存しているサイクルを待っています:");
          for (const other of cycleWaits) lines.push(`    ${cycleDirName(other)}`);
        }

        if (ledgerError !== null) {
          lines.push("", `  ! 未決事項の記録を読めません: ${ledgerError}`);
        } else if (ledger.open.length > 0 || ledger.rejected.length > 0) {
          lines.push("", `  未決事項: ${ledger.open.length} 件（期限が来た・過ぎた ${ledger.due.length} 件）`);
          for (const item of ledger.due) lines.push(`    ${itemLine(item)}`);
          for (const item of ledger.rejected) lines.push(`    未解決の退け ${item.open.id}: ${item.open.summary}`);
        }

        if (remote.unavailable !== undefined) {
          lines.push("", `  ! origin に到達できないため、着手中ブランチは不明です`);
        } else if (inProgress.length > 0) {
          lines.push("", "  着手中のブランチ:", ...inProgress.map((b) => `    ${b}`));
        }

        lines.push(
          "",
          `  再開: ${suggestFor(state, name)}`,
        );
        return lines.join("\n");
      },
    );
  },
});

function versionNote(version: string): string {
  const current = pluginVersion();
  if (version === "" || version === current) return "";
  const [major] = version.split(".");
  const [currentMajor] = current.split(".");
  if (major !== currentMajor) {
    return `\n  ⚠ このサイクルは ${version} で作成されています（現在: ${current}）。構造が異なる可能性があります`;
  }
  return `（作成時: ${version}）`;
}

register({
  name: "cycle close",
  summary: "サイクルを closed にし、完了日を記録する",
  usage: "hikyaku cycle close <id|slug> [--summary <text>] [--dry-run]",
  writes: true,
  details: [
    "永続ドキュメントを書き終えたサイクルを closed にします。cycles.md の status と完了日を更新するだけです。",
    "コードと同じ PR に入るので、PR のマージでサイクルが閉じます。--status abandoned で中止として記録できます。",
    "",
    "closed にするときは、ユーザーが決める事項（未決事項の記録の who=user）に決定の無いものがあれば止めます",
    "（--dry-run も止めます）。G10 で事項ごとにユーザーの決定を hikyaku ledger decide で記録してから実行し直します。",
    "次のサイクルへ持ち越すことも、ユーザーの決定として記録すれば通ります。--status abandoned では止めません。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const key = operands[0];
    if (key === undefined) throw new HikyakuError("サイクルを指定してください");

    const records = loadCycles(config.hikyakuRoot);
    const record = findCycle(records, key);
    const status = flagString(args, "status") ?? "closed";
    if (status !== "closed" && status !== "abandoned") {
      throw new HikyakuError(`--status は closed か abandoned を指定してください`);
    }

    const directory = cycleDir(config.hikyakuRoot, record);
    // ユーザーが決める事項を決めないまま閉じない（#162。原則11）。中止は、事項の前提ごと無くなるので止めない
    if (status === "closed") {
      const undecided = closingUserItems(readLedger(directory));
      if (undecided.length > 0) {
        throw new HikyakuError(
          [
            `${whoLabel("user")}が決める事項に決定がありません（${undecided.length} 件）。決めないまま閉じると、決める場が無くなります`,
            ...undecided.map((item) => `  ${item.open.id}（いつ: ${item.open.when}・記録: ${item.open.unit}）: ${item.open.summary}`),
          ].join("\n"),
          `事項ごとにユーザーの答えを hikyaku ledger decide through <ID> ${cycleDirName(record)} --decision <decided|consented|rejected> --by user --input "<ユーザーの答え>" で記録してから実行し直してください。次のサイクルへ持ち越すなら、そう決めたことを --input に書いて decided で記録します`,
        );
      }
    }
    const updated: CycleRecord = {
      ...record,
      status,
      finished: today(),
      summary: flagString(args, "summary") ?? record.summary,
    };
    const dryRun = flagBoolean(args, "dry-run");

    emit({ cycle: updated, dryRun }, () => {
      const lines = [`サイクル ${cycleDirName(record)} を ${status} にします`, `  完了日  ${updated.finished}`];
      if (updated.summary !== "") lines.push(`  要約    ${updated.summary}`);
      if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
      return lines.join("\n");
    });

    if (dryRun) return;

    const next = records.map((r) => (r.id === record.id ? updated : r));
    writeFileSync(cyclesPath(config.hikyakuRoot), renderCyclesFile(next), "utf8");
  },
});

register({
  name: "cycle depends",
  summary: "サイクルの依存（cycles.md の依存列）を足す・外す",
  usage: "hikyaku cycle depends <id|slug> [--on <cycle,...>] [--remove <cycle,...>] [--dry-run] [--json]",
  writes: true,
  details: [
    "サイクルをまたぐ依存を cycles.md の「依存」列に記録します。依存先は ID・slug・ディレクトリ名で指定できます。",
    "並行するサイクルと触れるパスが重なり、相手のマージを待つと決めたときに使います。",
    "",
    "依存を足したサイクルは、依存先が終わるまで始められません（start が理由を添えて返します）。",
    "",
    "自分自身・存在しないサイクル・循環になる依存は拒みます。依存先が中止（abandoned）されたときは",
    "--remove で外すか、設計を見直すかをユーザーが決めます。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const key = operands[0];
    if (key === undefined) throw new HikyakuError("サイクルを指定してください");
    const records = loadCycles(config.hikyakuRoot);
    const record = findCycle(records, key);
    const add = (flagList(args, "on") ?? []).map((dep) => findCycle(records, dep).id);
    const remove = (flagList(args, "remove") ?? []).map((dep) => findCycle(records, dep).id);
    if (add.length === 0 && remove.length === 0) {
      throw new HikyakuError("--on か --remove を指定してください", "例: hikyaku cycle depends 002 --on 001");
    }
    if (add.includes(record.id)) throw new HikyakuError("自分自身には依存できません");
    const both = add.filter((id) => remove.includes(id));
    if (both.length > 0) throw new HikyakuError(`--on と --remove の両方に同じサイクルがあります: ${both.join(", ")}`);

    // 依存列は ID 以外（ディレクトリ名・slug）で書かれていることがある（3.2 までは表示だけだった）。解決した ID で比べる
    const resolvedId = (value: string): string => dependencyTarget(records, value)?.id ?? value;
    const dependsOn = [...record.dependsOn.filter((value) => !remove.includes(resolvedId(value)))];
    for (const id of add) if (!dependsOn.some((value) => resolvedId(value) === id)) dependsOn.push(id);
    const loop = dependencyLoop(records.map((r) => (r.id === record.id ? { ...r, dependsOn } : r)), record.id);
    if (loop !== undefined) {
      throw new HikyakuError(`依存が循環します: ${loop.join(" → ")}`);
    }

    const updated: CycleRecord = { ...record, dependsOn };
    const dryRun = flagBoolean(args, "dry-run");
    const label = (id: string): string => {
      const target = records.find((r) => r.id === id);
      return target === undefined ? id : cycleDirName(target);
    };
    emit({ cycle: cycleDirName(record), dependsOn, before: record.dependsOn, dryRun }, () => {
      const lines = [
        `サイクル ${cycleDirName(record)} の依存: ${record.dependsOn.length === 0 ? "なし" : record.dependsOn.map(label).join(", ")} → ${dependsOn.length === 0 ? "なし" : dependsOn.map(label).join(", ")}`,
      ];
      if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
      return lines.join("\n");
    });
    if (dryRun) return;
    writeFileSync(cyclesPath(config.hikyakuRoot), renderCyclesFile(records.map((r) => (r.id === record.id ? updated : r))), "utf8");
  },
});

/** start から依存を辿って start に戻る経路（循環）。無ければ undefined */
function dependencyLoop(records: CycleRecord[], start: string): string[] | undefined {
  // 依存列の値は ID 以外でも書かれうるので、解決した ID で辿る
  const byId = new Map(records.map((record) => [record.id, record.dependsOn.map((value) => dependencyTarget(records, value)?.id ?? value)]));
  const visit = (id: string, path: string[], seen: Set<string>): string[] | undefined => {
    for (const next of byId.get(id) ?? []) {
      if (next === start) return [...path, next];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = visit(next, [...path, next], seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(start, [start], new Set());
}

/** 他コマンドから使う: 進行中サイクルの一覧 */
export function activeCycles(hikyakuRoot: string): CycleRecord[] {
  return loadCycles(hikyakuRoot).filter((record) => record.status === "active");
}
