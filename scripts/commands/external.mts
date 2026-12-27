/** external sync / ref — サイクルの GitHub issue の起票と、PR からの参照 */

import { writeFileSync } from "node:fs";
import { flagBoolean } from "../lib/args.mts";
import { isPhase, type Phase } from "../lib/branch.mts";
import { assertCurrentConfig, checkExternalTarget, EXTERNAL_TARGETS, type ExternalTarget, type ResolvedConfig } from "../lib/config.mts";
import { cyclesPath, loadCycles, renderCyclesFile } from "../lib/cycles.mts";
import { HikyakuError } from "../lib/errors.mts";
import { emit, warn } from "../lib/output.mts";
import { repoRelative } from "../lib/paths.mts";
import { register } from "../lib/registry.mts";
import { cycleRefLine, formatRef, refNumber } from "../lib/refs.mts";
import { openCycle, type CycleContext } from "../lib/workspace.mts";
import { originUrl } from "../lib/git.mts";
import { ghFailure } from "../lib/gh-failure.mts";
import { ghRest, githubRepositoryOf, hasGh, isGraphqlUnavailable, run } from "../lib/github.mts";

const FOOTER = [
  "---",
  "この issue は Hikyaku がリポジトリから生成しました（片方向投影）。サイクルの進捗はここに反映されません。",
  "**正はリポジトリ側です。** `hikyaku external sync` で起票し直すと、ここでの編集は上書きされます。",
];

/** サイクルの issue に載せる内容 */
interface Projection {
  title: string;
  body: string;
  /** 既に記録されている参照（cycles.md の外部列） */
  existing: string;
}

/**
 * サイクルのディレクトリの在り処。origin が GitHub なら tree URL、それ以外はリポジトリ相対パス。
 * github_repo（issue の起票先）からは作らない。サイクルのファイルがあるのは origin で、
 * 起票先は別のリポジトリでありうるため。base_branch が無ければ HEAD（GitHub がデフォルトブランチに解決する）
 */
function cycleLocation(config: ResolvedConfig, cycleName: string, filesRepository: string | undefined): string {
  const relative = `${repoRelative(config.repoRoot, config.hikyakuRoot)}/cycles/${cycleName}`;
  if (filesRepository === undefined) return relative;
  return `https://github.com/${filesRepository}/tree/${config.baseBranch ?? "HEAD"}/${relative}`;
}

/**
 * サイクルの issue の本文。
 *
 * 進捗は載せない。同期しないので、載せると古い表示が残り続ける。
 * 進捗の正はリポジトリの記録（progress.jsonl）で、ここからはサイクルのディレクトリへのリンクだけを張る。
 */
function renderBody(config: ResolvedConfig, ctx: CycleContext, filesRepository: string | undefined): string {
  return [
    ctx.record.summary === "" ? "" : `${ctx.record.summary}\n`,
    ctx.record.ticket === "" ? "" : `**チケット**: ${ctx.record.ticket}`,
    "",
    `**サイクル**: ${cycleLocation(config, ctx.name, filesRepository)}`,
    "",
    "要件は `planning/user-stories.md`、設計は `design/design-delta.md` にあります（サイクルの PR がマージされると開けます）。",
    "サイクルの PR が `Closes` でこの issue を参照し、マージで閉じます。",
    "",
    ...FOOTER,
  ]
    .filter((line, index, all) => !(line === "" && all[index - 1] === ""))
    .join("\n");
}

async function projectionOf(config: ResolvedConfig, ctx: CycleContext): Promise<Projection> {
  const filesRepository = githubRepositoryOf(await originUrl(config.repoRoot));
  return {
    title: `[${ctx.name}] ${ctx.record.summary || ctx.record.slug}`,
    body: renderBody(config, ctx, filesRepository),
    existing: ctx.record.external,
  };
}

function repoArgs(repo: string | undefined): string[] {
  return repo === undefined ? [] : ["--repo", repo];
}

register({
  name: "external sync",
  summary: "サイクルの GitHub issue を作成・更新する（片方向投影）",
  usage: "hikyaku external sync [<target>] [<cycle>] [--root <path>] [--dry-run]",
  options: [],
  maxOperands: 2,
  writes: true,
  details: [
    "**マスターは常にファイル側です。** issue は可視化のためのビューにすぎず、",
    "読み取りにも完了判定にも使いません。投影は片方向・冪等で、何度実行しても収束します。",
    "",
    "起票するのはサイクルに1つの issue だけです。",
    "本文は要約・チケット・サイクルのディレクトリへのリンクで、進捗は載せません（進捗の正はリポジトリの記録）。",
    "サイクルの手順が、サイクルを閉じる前（pr のステップ）に1回呼び、サイクルの PR がこの issue を参照します。",
    "",
    "参照は作成後に cycles.md の外部列へ自動で記録します。既に記録があれば、その issue の",
    "タイトルと本文を更新します。外部列に issue の番号を読めない値（GitHub 以外の URL やメモ）があれば、",
    "上書きしないよう、作らずに知らせます（applied: false、reason が ref-unreadable）。",
    "",
    "target を省略すると .hikyaku.config の [external] target を使います。",
    "",
    "  none    何もしない",
    "  github  gh CLI があれば issue を作成・更新する",
    "",
    "**gh CLI が無い場合も投影内容を出力します。** スキル側が GitHub MCP で起票し、",
    "cycle link で参照を記録してください（出力の applied が false、reason が gh-not-found のとき）。",
    "",
    "**失敗してもワークフローは止めません。** 警告を出して終了コード 0 で終わります。",
    "外部システムに到達できないことが実装や設計を止める理由にはならないためです。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const explicit = operands[0];
    if (explicit === "asana") checkExternalTarget(explicit, "target");
    const isTarget = explicit !== undefined && (EXTERNAL_TARGETS as readonly string[]).includes(explicit);
    const cycleKey = isTarget ? operands[1] : explicit;

    const { config, context: ctx } = openCycle(args, cycleKey);
    // サイクル設定に廃止したキー（target = "asana" など）が残っていれば、ルートの設定に戻って起票しない
    assertCurrentConfig(config);
    const target = (isTarget ? explicit : config.external.target) as ExternalTarget;

    if (target === "none") {
      emit({ target, cycle: ctx.name, applied: false, reason: "target-none", projection: null }, () =>
        "[external] target が none のため、起票する対象はありません。",
      );
      return;
    }

    const projection = await projectionOf(config, ctx);
    const dryRun = flagBoolean(args, "dry-run");

    // 外部列に人が書いた値（GitHub 以外の URL やメモ）を、新しい issue の参照で上書きしない
    if (projection.existing.trim() !== "" && refNumber(projection.existing) === undefined) {
      const message = `cycles.md の外部列の値（${projection.existing}）から issue の番号を読めないので、issue を作りません`;
      warn(message);
      emit({ target, cycle: ctx.name, applied: false, reason: "ref-unreadable", ref: projection.existing, projection }, () =>
        [
          `${ctx.name} → ${target}  skipped  ${message}`,
          "この値を残すなら、何もしなくて構いません。issue を起票するなら、cycles.md の外部列を空にしてから、もう一度実行してください。",
          "既にある issue を使うなら: hikyaku cycle link --external <issueのURL>",
        ].join("\n"),
      );
      return;
    }

    const gh = !dryRun && (await hasGh(config.repoRoot));

    if (!gh) {
      const reason = dryRun ? "dry-run" : "gh-not-found";
      emit({ target, cycle: ctx.name, applied: false, reason, projection }, () => {
        const lines = [
          `${ctx.name} → ${target}${dryRun ? "（--dry-run）" : ""}`,
          "",
          `## ${projection.title}`,
          `参照: ${projection.existing || "（未作成）"}`,
          "",
          projection.body,
          "",
        ];
        if (reason === "gh-not-found") {
          lines.push(
            "gh CLI が見つかりません。GitHub MCP ツールを持つスキル側で適用してください。",
            "",
            "  1. issue を作成する（既存の参照があれば、その issue を更新する）",
            "  2. 参照を記録する: hikyaku cycle link --external <issueのURL>",
          );
        }
        return lines.join("\n");
      });
      return;
    }

    let action: "created" | "updated";
    let ref = projection.existing;
    let stage = "gh issue";
    try {
      const number = refNumber(projection.existing);
      // gh issue は GraphQL を使う。GraphQL が使えない環境（Claude Code のセッションなど）では REST で書く
      const repo = config.external.githubRepo ?? "{owner}/{repo}";
      const fields = { title: projection.title, body: projection.body };
      if (number === undefined) {
        try {
          stage = "gh issue create";
          const { stdout } = await run(
            "gh",
            ["issue", "create", "--title", projection.title, "--body", projection.body, ...repoArgs(config.external.githubRepo)],
            { cwd: config.repoRoot, timeout: 30_000 },
          );
          ref = formatRef(stdout.trim().split("\n").pop() ?? "", "issue");
        } catch (error) {
          if (!isGraphqlUnavailable(error)) throw error;
          stage = "gh api issues";
          const created = await ghRest(config.repoRoot, `repos/${repo}/issues`, { method: "POST", fields });
          ref = formatRef(typeof created?.html_url === "string" ? created.html_url : "", "issue");
        }
        // 参照を読めない応答を「作った」として記録しない（外部列が空になり、次の実行でもう1つ作る）
        if (refNumber(ref) === undefined) {
          throw new HikyakuError("issue を作る呼び出しの応答から、issue の URL を読めません（GitHub の issue の一覧で、作られたかを確かめてください）");
        }
        action = "created";
      } else {
        try {
          stage = "gh issue edit";
          await run(
            "gh",
            ["issue", "edit", number, "--title", projection.title, "--body", projection.body, ...repoArgs(config.external.githubRepo)],
            { cwd: config.repoRoot, timeout: 30_000 },
          );
        } catch (error) {
          if (!isGraphqlUnavailable(error)) throw error;
          stage = "gh api issues";
          await ghRest(config.repoRoot, `repos/${repo}/issues/${number}`, { method: "PATCH", fields });
        }
        action = "updated";
      }
    } catch (error) {
      // 原因は gh の stderr にある。エラーの1行目はコマンド行（issue の本文を含む）なので出さない
      const failure = ghFailure(stage, error);
      const message = failure.error;
      warn(`サイクルの issue の起票に失敗しました（${failure.stage}）: ${message}`);
      emit({ target, cycle: ctx.name, applied: false, reason: "failed", action: "failed", stage: failure.stage, ref: message }, () =>
        `${ctx.name} → github  failed  ${message}`,
      );
      return;
    }

    // 作成した参照をファイルへ記録する。手で書き写す運用は必ず抜ける
    if (ref !== ctx.record.external) {
      const records = loadCycles(config.hikyakuRoot).map((record) =>
        record.id === ctx.record.id ? { ...record, external: ref } : record,
      );
      writeFileSync(cyclesPath(config.hikyakuRoot), renderCyclesFile(records), "utf8");
    }

    emit({ target, cycle: ctx.name, applied: true, action, ref }, () =>
      [`${ctx.name} → github  ${action}  ${ref}`, "", "参照は cycles.md の外部列に記録しました。"].join("\n"),
    );
  },
});

register({
  name: "external ref",
  summary: "PR 本文に入れるサイクルの issue への参照行を生成する",
  usage: "hikyaku external ref <phase> [<cycle>] [--root <path>]",
  options: [],
  maxOperands: 2,
  details: [
    "サイクルの issue が記録されているとき、PR から issue へリンクするための1行を返します。",
    "",
    "  through（サイクル）  Closes #{サイクルの issue}（サイクルの PR は1本で、マージでサイクルも issue も閉じる）",
    "  その他               Refs #{サイクルの issue}（閉じない）",
    "",
    "GitHub のクローズキーワードは `#12` か URL しか解釈しないため、Markdown リンク",
    "ではなく素の番号で出します（リンクだけ張られて issue が閉じない事故を防ぐため）。",
    "",
    "参照がまだ記録されていない、または target が none の場合は空を返します。",
    "PR 本文にリンクが無いこと自体は問題ではないので、エラーにはしません。",
    "",
    "**issue が閉じても完了判定には使いません。** 判定は常にリポジトリの記録（cycles.md の status と progress.jsonl）です。",
  ].join("\n"),
  run: ({ args, operands }) => {
    const phaseRaw = operands[0];
    if (phaseRaw === undefined || !isPhase(phaseRaw)) {
      throw new HikyakuError(
        "フェーズを指定してください",
        "使用できる値: through | patch-YYYYMM-slug",
      );
    }
    const phase: Phase = phaseRaw;
    const { config, context: ctx } = openCycle(args, operands[1]);
    assertCurrentConfig(config);

    // ファイルへのローカルリンクのような、外部への参照でない値は出さない
    const line = cycleRefLine(config.external.target, ctx.record.external, phase);
    if (line === "") {
      emit({ line: "", target: config.external.target }, () => "");
      return;
    }

    emit({ line, target: config.external.target, phase, cycle: ctx.name }, () => line);
  },
});
