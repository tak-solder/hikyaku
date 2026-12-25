/** tasklist read / add / update / done — ビルド一覧の操作 */

import { readFileSync } from "node:fs";
import { flagBoolean, flagList, flagString } from "../lib/args.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { emit, table } from "../lib/output.mts";
import { fromInvocation } from "../lib/paths.mts";
import { register } from "../lib/registry.mts";
import {
  buildDirName,
  isComplete,
  nextBuildId,
  normalizeBuildId,
  readyBuilds,
  RECORDED_WITHOUT_PR,
  renderGraph,
  serialChains,
  validateGraph,
  type BuildRecord,
} from "../lib/tasklist.mts";
import { assertCurrentConfig } from "../lib/config.mts";
import { formatK, parseTokenAmount } from "../lib/tokens.mts";
import { openCycle, writeTasklist, type CycleContext } from "../lib/workspace.mts";

/** --peak（380k・380000）。--bp は廃止 */
function readPeak(args: Parameters<typeof flagString>[0]): number | undefined {
  if (args.flags.has("bp")) {
    throw new HikyakuError("--bp は廃止しました", "architect 段階の予測ピークを --peak <トークン数>（380k など）で渡してください。");
  }
  const raw = flagString(args, "peak");
  if (raw === undefined) return undefined;
  return toPeak(raw, "--peak");
}

function toPeak(raw: string, where: string): number {
  const peak = parseTokenAmount(raw);
  if (peak === undefined || peak === 0) throw new HikyakuError(`${where} はトークン数で指定してください（現在: ${raw}）`, "例: 380k");
  return peak;
}

function context(args: Parameters<typeof flagString>[0], key: string | undefined): CycleContext {
  return openCycle(args, key).context;
}

/** 書き込む操作の対象サイクル。サイクル設定に v3 で廃止したキーが残っていれば止める */
function writableContext(args: Parameters<typeof flagString>[0], key: string | undefined): CycleContext {
  const opened = openCycle(args, key);
  assertCurrentConfig(opened.config);
  return opened.context;
}

/** 変更後のグラフを検証し、問題があれば書き込まずに終了する */
function assertGraphOk(builds: BuildRecord[]): void {
  const problems = validateGraph(builds);
  if (problems.length > 0) {
    throw new ValidationError(problems.map((p) => p.message));
  }
}

/**
 * 見出しに添える予測ピークと依存。表の中だと「指定したつもりが落ちた」ことに気づきにくいため、
 * 追加・更新したビルドの値だけを見出しで明示する
 */
function describeInput(build: BuildRecord): string {
  const peak = build.peak === undefined ? "なし" : formatK(build.peak);
  const deps = build.dependsOn.length > 0 ? build.dependsOn.map(buildDirName).join(", ") : "なし";
  return `予測ピーク: ${peak} / 依存: ${deps}`;
}

function summarize(builds: BuildRecord[]): string {
  const ready = new Set(readyBuilds(builds).map((build) => build.id));
  return table(
    builds.map((build) => [
      buildDirName(build.id),
      build.title,
      formatK(build.peak),
      build.dependsOn.length > 0 ? build.dependsOn.map(buildDirName).join(", ") : "—",
      isComplete(build) ? "完了" : ready.has(build.id) ? "着手可能" : "待機中",
      build.pr || "—",
    ]),
    ["build", "title", "予測ピーク", "依存", "状態", "PR"],
  );
}

register({
  name: "tasklist read",
  summary: "tasklist.md を解析してビルド一覧を返す",
  usage: "hikyaku tasklist read [<cycle>] [--json]",
  options: [],
  maxOperands: 1,
  details: [
    "サイクルを省略した場合、進行中のサイクルが1つだけならそれを対象にします。",
    "完了判定は、PR 列か各ビルドの完了の記録（build-NN/progress.jsonl の pr の done）が在るかの一点です。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const ctx = context(args, operands[0]);
    emit({ cycle: ctx.name, builds: ctx.builds, graph: renderGraph(ctx.builds) }, () =>
      ctx.builds.length === 0
        ? `${ctx.name}: ビルドはまだ登録されていません。`
        : `${ctx.name}\n\n${summarize(ctx.builds)}`,
    );
  },
});

register({
  name: "tasklist add",
  summary: "ビルドを追加し、依存グラフを再生成する",
  usage:
    "hikyaku tasklist add [<cycle>] --title <text> [--peak <トークン数>] [--deps 1,2] [--dry-run]\n  hikyaku tasklist add [<cycle>] --from <builds.json> [--dry-run]",
  writes: true,
  options: ["title", "peak", "bp", "deps", "from"], // bp は廃止の案内を返すため受け付ける
  maxOperands: 1,
  details: [
    "buildID は max(既存) + 1 を自動採番します。既存 ID のリナンバリングは行いません。",
    "",
    "--from は、複数のビルドを1回で書き込みます（id を書いた件は既存のビルドの更新で、書いた項目だけを変えます）。新しいビルド同士の依存を含む一覧とグラフを、書き込む前に --dry-run で",
    "確かめられます。JSON の配列で、deps には既存の buildID か、同じファイルの n 件目を指す new:n を書きます。",
    '  [{"title":"API","peak":"320k","deps":[]},{"title":"画面","peak":"280k","deps":["new:1"]}]',
    "",
    "一覧の後ろに、直列だけの鎖（まとめても並行して進められるビルドが減らないもの）を示します。",
    "",
    "issue.md の本文は LLM が書き、この コマンドは tasklist.md の行だけを更新します。",
    "長い Markdown をスクリプトへ渡す必要をなくすための分担です。",
    "",
    "追加後に依存グラフを再生成し、循環依存と存在しない依存を検証します。",
    "問題があれば書き込まずに終了コード 2 で終了します。",
    "",
    "不明なオプションと余分な引数は、書き込まずに終了コード 1 で終了します。",
    "`--deps 1,2` が空白を含む1つの引数で渡った場合も不明なオプションとして扱います",
    "（黙って依存なしで登録すると、依存グラフが壊れたことに気づけないため）。",
    "",
    "承認は呼び出し元のスキルが取ります。--dry-run で差分だけを提示してください。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const ctx = writableContext(args, operands[0]);
    const from = flagString(args, "from");
    if (from !== undefined) {
      addAll(ctx, args, from);
      return;
    }
    const title = flagString(args, "title");
    if (title === undefined) throw new HikyakuError("--title を指定してください");

    const id = nextBuildId(ctx.builds);
    const record: BuildRecord = {
      id,
      title,
      peak: readPeak(args),
      dependsOn: (flagList(args, "deps") ?? []).map(normalizeBuildId),
      pr: "",
    };

    const next = [...ctx.builds, record];
    assertGraphOk(next);
    finish(ctx, next, args, (written) => `${buildDirName(id)} を追加${written ? "しました" : "します"}（${describeInput(record)}）`, record);
  },
});

register({
  name: "tasklist update",
  summary: "既存ビルドのタイトル・予測ピーク・依存を更新する",
  usage:
    "hikyaku tasklist update [<cycle>] --id <n> [--title <text>] [--peak <トークン数>] [--deps 1,2] [--dry-run]",
  writes: true,
  options: ["id", "title", "peak", "bp", "deps"], // bp は廃止の案内を返すため受け付ける
  maxOperands: 1,
  details: [
    "ビルドの分割は「元ビルドの update + 新ビルドの add」で表現します。",
    "専用の split コマンドは持ちません（既存コマンドの組み合わせで足りるため）。",
    "",
    "完了済み（PR 列か完了の記録が在る）のビルドは更新できません。依存グラフの整合性が崩れるためです。",
    "",
    "不明なオプションと余分な引数は、書き込まずに終了コード 1 で終了します。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const ctx = writableContext(args, operands[0]);
    const rawId = flagString(args, "id");
    const id = rawId === undefined ? undefined : normalizeBuildId(rawId);
    if (id === undefined) throw new HikyakuError("--id を指定してください");

    const target = updatable(ctx.builds, id);

    const deps = flagList(args, "deps");
    const updated: BuildRecord = {
      ...target,
      title: flagString(args, "title") ?? target.title,
      peak: readPeak(args) ?? target.peak,
      dependsOn: deps ? deps.map(normalizeBuildId) : target.dependsOn,
    };

    const next = ctx.builds.map((build) => (build.id === id ? updated : build));
    assertGraphOk(next);
    finish(ctx, next, args, (written) => `${buildDirName(id)} を更新${written ? "しました" : "します"}（${describeInput(updated)}）`, updated);
  },
});

register({
  name: "tasklist done",
  summary: "完了したビルドの依存グラフを、完了の記録から描き直す",
  usage: "hikyaku tasklist done [<cycle>] --id <n> [--dry-run]",
  writes: true,
  options: ["id", "pr"], // pr は廃止の案内を返すため受け付ける
  maxOperands: 1,
  details: [
    "ビルドの完了の記録は、builder の pr の done（step report。--pr は添えない）です。このコマンドは",
    "その記録を読み、tasklist.md の依存グラフを描き直します。PR 列には書きません。",
    "",
    "表は行のあいだに空行を挟めないため、並行するビルドの PR が隣り合う行の PR 列を埋めると、",
    "Git は必ずコンフリクトにします。依存グラフはビルドごとのブロックに分かれているので、",
    "このコマンドで変わるのは完了したビルドのブロックだけです。PR 列は cycle close がまとめて埋めます。",
    "",
    "完了の記録が無ければ、書き込まずに終了コード 1 で終了します。",
    "結果は当該ビルドの PR に同梱してください（記録と同じく、デフォルトブランチへ先に入れない）。",
  ].join("\n"),
  run: ({ args, operands }) => {
    if (args.flags.has("pr")) {
      throw new HikyakuError(
        "tasklist done の --pr は廃止しました",
        "完了は step report の pr の done で記録します。記録してから --id だけで実行し直してください。",
      );
    }
    const ctx = writableContext(args, operands[0]);
    const rawId = flagString(args, "id");
    const id = rawId === undefined ? undefined : normalizeBuildId(rawId);
    if (id === undefined) throw new HikyakuError("--id を指定してください");

    const target = ctx.builds.find((build) => build.id === id);
    if (!target) throw new HikyakuError(`${buildDirName(id)} が見つかりません`);
    if (!isComplete(target)) {
      throw new HikyakuError(
        `${buildDirName(id)} の完了の記録がありません`,
        `先に step report ${buildDirName(id)} pr --result done で完了を記録してください（PR はそのあとの publish で作ります）。`,
      );
    }
    const pr = target.pr === RECORDED_WITHOUT_PR ? "" : `（PR: ${target.pr}）`;
    finish(ctx, ctx.builds, args, (written) => `${buildDirName(id)} の完了を依存グラフに描き${written ? "ました" : "ます"}${pr}`, target);
  },
});

/** --from の1件。id があれば既存のビルドの更新で、書いた項目だけを変える */
interface BuildInput {
  id: string | undefined;
  title: string | undefined;
  peak: string | undefined;
  deps: string[] | undefined;
}

function readBuildInputs(path: string): BuildInput[] {
  const hint = '例: [{"title":"API","peak":"320k","deps":[]},{"title":"画面","peak":"280k","deps":["new:1"]}]';
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fromInvocation(path), "utf8"));
  } catch (error) {
    throw new HikyakuError(`--from のファイルを読めません: ${path}（${(error as Error).message}）`, hint);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new HikyakuError("--from には1件以上の配列を書いてください", hint);
  return parsed.map((entry: unknown, index) => {
    const at = `--from の ${index + 1} 件目`;
    if (typeof entry !== "object" || entry === null) throw new HikyakuError(`${at} がオブジェクトではありません`, hint);
    const { id, title, peak, deps, ...rest } = entry as Record<string, unknown>;
    if (id !== undefined && typeof id !== "string" && typeof id !== "number") throw new HikyakuError(`${at} の id は既存の buildID で書いてください`, hint);
    if (title === undefined && id !== undefined) {
      // 更新では、書いていない項目は変えない
    } else if (typeof title !== "string" || title.trim() === "") {
      throw new HikyakuError(`${at} に title がありません`, hint);
    }
    if (peak !== undefined && typeof peak !== "string") throw new HikyakuError(`${at} の peak は "320k" の形で書いてください`, hint);
    if (deps !== undefined && !Array.isArray(deps)) throw new HikyakuError(`${at} の deps は配列で書いてください`, hint);
    // 書いたつもりの項目が黙って落ちないように、知らないキーは止める
    if (Object.keys(rest).length > 0) throw new HikyakuError(`${at} に知らないキーがあります: ${Object.keys(rest).join(", ")}`, hint);
    return { id: id === undefined ? undefined : normalizeBuildId(String(id)), title: title as string | undefined, peak, deps: deps?.map(String) };
  });
}

/** 複数のビルドを1回で追加する */
function addAll(ctx: CycleContext, args: Parameters<typeof flagString>[0], path: string): void {
  const single = ["title", "peak", "bp", "deps"].filter((name) => args.flags.has(name));
  if (single.length > 0) throw new HikyakuError(`--from と ${single.map((name) => `--${name}`).join("・")} は一緒に使えません`);
  const inputs = readBuildInputs(path);
  // 新しいビルドの ID は、更新の件を飛ばして、書いた順に振る。new:n の n はファイルの n 件目
  let nextId = Number.parseInt(nextBuildId(ctx.builds), 10);
  const ids = inputs.map((input) => input.id ?? String(nextId++));
  const updating = inputs.flatMap((input) => (input.id === undefined ? [] : [input.id]));
  if (new Set(updating).size !== updating.length) throw new HikyakuError("--from に同じ id が2回あります");
  const changed = inputs.map((input, index): BuildRecord => {
    const at = `--from の ${index + 1} 件目`;
    const target = input.id === undefined ? undefined : updatable(ctx.builds, input.id);
    const dependsOn = input.deps?.map((dep) => {
      const position = /^new:(\d+)$/.exec(dep)?.[1];
      if (position === undefined) return normalizeBuildId(dep);
      const id = ids[Number.parseInt(position, 10) - 1];
      if (id === undefined) throw new HikyakuError(`${at}の依存 ${dep} が範囲の外です`);
      return id;
    });
    return {
      id: ids[index] as string,
      title: input.title ?? target?.title ?? "",
      peak: input.peak === undefined ? target?.peak : toPeak(input.peak, `${at}の peak`),
      dependsOn: dependsOn ?? target?.dependsOn ?? [],
      pr: target?.pr ?? "",
    };
  });
  const updated = new Map(changed.filter((build) => updating.includes(build.id)).map((build) => [build.id, build]));
  const next = [...ctx.builds.map((build) => updated.get(build.id) ?? build), ...changed.filter((build) => !updated.has(build.id))];
  assertGraphOk(next);
  finish(
    ctx,
    next,
    args,
    (written) => [
      `${changed.length} 件のビルドを${written ? "書き込みました" : "書き込みます"}`,
      ...changed.map((build) => `  ${buildDirName(build.id)}（${updated.has(build.id) ? "更新・" : ""}${describeInput(build)}）`),
    ].join("\n"),
    changed,
  );
}

/** 更新してよいビルド。無い・完了済みなら止める */
function updatable(builds: BuildRecord[], id: string): BuildRecord {
  const target = builds.find((build) => build.id === id);
  if (!target) throw new HikyakuError(`${buildDirName(id)} が見つかりません`);
  if (isComplete(target)) {
    throw new HikyakuError(
      `${buildDirName(id)} は完了済みのため更新できません`,
      "完了済みビルドのスコープや依存を変えると、依存グラフの整合性が崩れます。",
    );
  }
  return target;
}

/** 直列だけの鎖を示す。まとめられるかは、まとめた形の見積もりで決める */
function chainLines(chains: string[][]): string[] {
  if (chains.length === 0) return [];
  return [
    "",
    "直列だけの鎖（分けても並行して進められるビルドは増えません）:",
    ...chains.map((chain) => `  ${chain.map(buildDirName).join(" → ")}`),
    "1ビルドにまとめた形で tokens estimate を実行し、判定が「分割を検討」でなければまとめてください。",
  ];
}

function finish(
  ctx: CycleContext,
  builds: BuildRecord[],
  args: Parameters<typeof flagBoolean>[0],
  headline: (written: boolean) => string,
  changed: BuildRecord | BuildRecord[],
): void {
  const dryRun = flagBoolean(args, "dry-run");
  const chains = serialChains(builds);
  emit({ cycle: ctx.name, changed, builds, dryRun, serialChains: chains, graph: renderGraph(builds) }, () => {
    const lines = [`${ctx.name}: ${headline(!dryRun)}`, "", summarize(builds), "", "依存グラフ:", renderGraph(builds)];
    lines.push(...chainLines(chains));
    if (dryRun) {
      lines.push(
        "",
        "(--dry-run のため書き込んでいません。一覧と依存グラフは、いまの tasklist.md にこの操作だけを反映したものです。",
        " 同じ回のほかの操作は反映されず、add の ID は書き込む順で決まります)",
      );
    }
    return lines.join("\n");
  });
  if (!dryRun) writeTasklist(ctx, builds);
}
