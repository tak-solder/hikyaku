/** ledger open / decide / object / list — 未決事項と決定の記録（decisions.jsonl） */

import { flagBoolean, flagString, type ParsedArgs } from "../lib/args.mts";
import { HikyakuError } from "../lib/errors.mts";
import { relative } from "node:path";
import {
  assertDecidable,
  cycleTimeline,
  decideItem,
  DECISIONS,
  formatWhen,
  gateIds,
  HARMS,
  itemJson,
  itemLine,
  ledgerPath,
  nextItemId,
  OBJECTION_DECISIONS,
  openItem,
  parsePremises,
  parseWhen,
  readLedger,
  summarize,
  whoLabel,
  type Decision,
  type DecideRecord,
  type CycleTimeline,
  type Ledger,
  type OpenRecord,
} from "../lib/ledger.mts";
import { emit } from "../lib/output.mts";
import { pluginVersion } from "../lib/paths.mts";
import { register } from "../lib/registry.mts";
import { open, type Opened } from "../lib/steps/directive.mts";
import { evaluate } from "../lib/steps/engine.mts";
import { directiveOf, type FoundUnit } from "../lib/steps/locate.mts";
import { effectiveDeclaration, exceedsCeilingFor, type Harm } from "../lib/risk.mts";
import { openCycle, type CycleContext } from "../lib/workspace.mts";

function required(args: ParsedArgs, name: string): string {
  const value = flagString(args, name);
  if (value === undefined || value.trim() === "") throw new HikyakuError(`--${name} を指定してください`);
  return value;
}

/**
 * 値が1つに決まっているオプション（--type question・--who user・--by user）。省けて、ほかの値は拒む。
 * 手順はこの値しか書かないので、ほかの値を受けると、誰も読まない事項や AI が決めた決定が記録に残る
 */
function fixed(args: ParsedArgs, name: string, only: string, hint: (value: string) => string): void {
  const value = flagString(args, name)?.trim();
  if (value !== undefined && value !== only) throw new HikyakuError(`--${name} に書けるのは ${only} だけです: ${value}`, hint(value));
}

/** 書き込みの結果の1行目 */
function recorded(dryRun: boolean): string {
  return dryRun ? "記録します（--dry-run のため書き込みません）" : "記録しました";
}

function recordPath(opened: Opened & { cycle: CycleContext }): string {
  return relative(opened.ctx.config.repoRoot, ledgerPath(opened.cycle.directory));
}

/** 作業単位を開く。未決事項の記録はサイクルにだけ置くので、patch と init は扱わない */
function openUnit(args: ParsedArgs, phase: string | undefined, cycle: string | undefined): Opened & { cycle: CycleContext } {
  const opened = open(args, phase, cycle);
  if (opened.ctx.cycle === undefined) {
    throw new HikyakuError(
      `${opened.phase} はサイクルに属していません`,
      "未決事項の記録はサイクル（through）の中だけで使えます。patch では、決めることを対応方針の合意（P1）で尋ねます。",
    );
  }
  return { ...opened, cycle: opened.ctx.cycle };
}

/** その単位の現在のステップ（判定は Stop フック・step where と同じ directiveOf に任せる）。外れたゲート（off）も返す */
function currentStep(args: ParsedArgs, opened: Opened & { cycle: CycleContext }): { step: string | undefined; off: Set<string> } {
  // step next と同じ評価（positionOnly を付けない）。off と step を同じ評価から求める
  const evaluation = evaluate(opened.skill, opened.ctx);
  const off = new Set(evaluation.steps.filter((step) => step.status === "off").map((step) => step.definition.id));
  const unit: FoundUnit = {
    phase: opened.phase,
    cycle: opened.cycle.name,
    skill: opened.skill,
    directory: opened.ctx.unitDirectory,
    events: opened.ctx.events,
  };
  const root = flagString(args, "root");
  const { directive } = directiveOf(unit, { ...(root === undefined ? {} : { root }), positionOnly: false });
  return { step: directive.step, off };
}

/** ledger object の --ask（問いの ID）。サイクルのゲートの ID だけを受け付ける */
function askOf(args: ParsedArgs): string | undefined {
  const ask = flagString(args, "ask");
  if (ask !== undefined && !gateIds().includes(ask)) {
    throw new HikyakuError(`--ask の値が不正です: ${ask}`, `ゲートの ID を指定してください（${gateIds().join(" / ")}）。`);
  }
  return ask;
}

function meta(): { session?: string; hikyaku: string } {
  const session = process.env["CLAUDE_CODE_SESSION_ID"];
  return { ...(session === undefined || session === "" ? {} : { session }), hikyaku: pluginVersion() };
}

register({
  name: "ledger open",
  summary: "あとの段でユーザーが決める事項を、いつ決めるかとともに記録する",
  usage: "hikyaku ledger open <phase> [<cycle>] --when <when> --summary <text> [--type question] [--who user] [--dry-run] [--json]",
  details: [
    "<phase> は through です。記録はサイクルの直下の decisions.jsonl に1行追記します。ID は through.{連番}-{4桁の16進}（例: through.1-a3f9）で、",
    "出力の ID をそのまま ledger decide に渡します（末尾の乱数は、別のブランチの採番と重ならないため）。",
    "",
    "記録できるのは、ユーザーが決める未決の事項（--type question・--who user。どちらも省けます）だけです。",
    "リスクの受け入れは、questions.md の問いに「失うもの」を書いて答えてもらうと step report が写します。異議は ledger object で、",
    "決定と対で記録します。AI が決める事項と、AI が暫定で決めたことは記録できません（PR の本文に並べます）。",
    "",
    "「いつ」（--when）はサイクルの中の出来事だけを受け付けます。日付や自由文は受け付けません。",
    "",
    `  now          すぐ（決まるまで示し続ける）`,
    `  gate:<G?>    そのゲートに来たとき（${gateIds().join("・")}）。ゲートが現れない回は、後ろのステップに進むと期限を過ぎる`,
    "  merge        PR のマージの前（PR の本文を書く pr のステップの手前に来たとき）",
    "  close        サイクルを締めるとき（永続化の候補を挙げる段に入ったとき）",
    "",
    "どの時期の事項も、決まっていなければ G10 でユーザーに尋ね、決めるまで cycle close を止めます。",
    "記録したときのサイクルの現在のステップを step に残します。",
  ].join("\n"),
  writes: true,
  options: ["type", "when", "who", "summary"],
  maxOperands: 2,
  run: ({ args, operands }) => {
    const opened = openUnit(args, operands[0], operands[1]);
    fixed(args, "type", "question", (type) =>
      type === "objection"
        ? "異議は、その場でユーザーの決定を聞き、hikyaku ledger object で決定と対で記録します。"
        : type === "risk"
          ? "リスクの受け入れは後へ回せません。questions.md の問いに「失うもの」を書いてその場で答えてもらうと、step report が記録します。"
          : "記録できるのは、ユーザーが決める未決の事項（question）だけです。AI が解釈で決めたことは PR の本文に並べます。",
    );
    fixed(args, "who", "user", () => "AI が決める事項は記録できません。ユーザーが決めることだけを残してください。");
    const summary = required(args, "summary").trim();
    const when = parseWhen(required(args, "when"));

    const ledger = readLedger(opened.cycle.directory);
    const { step, off } = currentStep(args, opened);
    const record: OpenRecord = {
      record: "open",
      at: new Date().toISOString(),
      id: nextItemId(ledger),
      unit: opened.phase,
      ...(step === undefined ? {} : { step }),
      type: "question",
      summary,
      when: formatWhen(when),
      who: "user",
      ...meta(),
    };
    const warnings: string[] = [];
    if (when.kind === "gate" && off.has(when.gate)) {
      warnings.push(`${when.gate} は今の設定では現れないので、後ろのステップに進むと期限を過ぎた事項になります`);
    }
    const dryRun = flagBoolean(args, "dry-run");
    if (!dryRun) openItem(opened.cycle.directory, record, ledger);
    const path = recordPath(opened);
    emit({ record, path, warnings, dryRun }, () =>
      [
        `${recorded(dryRun)}: ${record.id}`,
        `  いつ    ${record.when}`,
        `  誰が    ${whoLabel(record.who)}`,
        `  要約    ${record.summary}`,
        `  記録先  ${path}`,
        ...warnings.map((warning) => `! ${warning}`),
      ].join("\n"),
    );
  },
});

register({
  name: "ledger decide",
  summary: "未決事項へのユーザーの決定を記録する",
  usage: "hikyaku ledger decide <phase> <id>[,<id>...] [<cycle>] --decision <decision> --input <ユーザーの答え> [--by user] [--accepts <text>] [--dry-run] [--json]",
  details: [
    "<phase> は through です。決定はサイクルの直下の decisions.jsonl に追記し、決まったかは最新の決定で導きます。",
    "以前の版のサイクルで記録した事項（plan.1-… など。AI や監督が決めることになっていた事項も）も、ID を渡せば決められます。",
    "1つの答えで同じ決定になる事項は、ID をカンマで並べて1回で記録できます（1件でも決められなければ、どれも書きません）。",
    `--decision: ${DECISIONS.join(" / ")}（rejected は「未解決の退け」として、resolved を記録するまで示し続けます）`,
    "",
    "決めるのはユーザーだけです（--by user。省けます）。--input（ユーザーの答え）が必須です。",
    "--accepts は、高として扱う異議（害が高か、上限を超える）を受け入れるときの、ユーザーが受け入れると書いた言葉です。",
  ].join("\n"),
  writes: true,
  options: ["decision", "by", "input", "accepts"],
  maxOperands: 3,
  run: ({ args, operands }) => {
    const ids = [...new Set((operands[1] ?? "").split(",").map((id) => id.trim()).filter((id) => id !== ""))];
    if (ids.length === 0) throw new HikyakuError("事項の ID を指定してください", "hikyaku ledger list で確かめられます。");
    const opened = openUnit(args, operands[0], operands[2]);
    const decision = required(args, "decision") as Decision;
    if (!DECISIONS.includes(decision)) {
      throw new HikyakuError(`--decision の値が不正です: ${decision}`, `使用できる値: ${DECISIONS.join(" / ")}`);
    }
    fixed(args, "by", "user", () => "決めるのはユーザーだけです。ユーザーに尋ね、答えを --input に添えてください（AI が決める手順はありません）。");
    const input = flagString(args, "input");
    const accepts = flagString(args, "accepts");
    const ledger = readLedger(opened.cycle.directory);
    const at = new Date().toISOString();
    const records = ids.map((id): DecideRecord => ({
      record: "decide",
      at,
      id,
      unit: opened.phase,
      decision,
      by: "user",
      ...(input === undefined ? {} : { input }),
      ...(accepts === undefined ? {} : { accepts }),
      ...meta(),
    }));
    const dryRun = flagBoolean(args, "dry-run");
    // 1件でも決められなければ、どれも書かない（--dry-run でも同じ検査）
    for (const record of records) assertDecidable(ledger, record);
    if (!dryRun) {
      for (const record of records) decideItem(opened.cycle.directory, record, ledger);
    }
    const path = recordPath(opened);
    emit({ record: records[0], records, path, dryRun }, () =>
      [`${recorded(dryRun)}: ${ids.join(", ")} ${decision}`, `  決めた人  ${whoLabel("user")}`, `  記録先    ${path}`].join("\n"),
    );
  },
});

register({
  name: "ledger object",
  summary: "ゲートや問いでの異議と、それへのユーザーの決定を対で記録する",
  usage:
    "hikyaku ledger object <phase> [<cycle>] --summary <text> --basis <text> --loses <text> --harm 高|中 --decision consented|decided --input <ユーザーの答え> [--accepts <text>] [--premises <ref,...>] [--ask <id>] [--dry-run] [--json]",
  details: [
    "ユーザーの選択が、その人自身の宣言・記録・前提と食い違うときに唱えた異議（objection）と、ユーザーの決定を",
    "サイクルの decisions.jsonl に対で書きます（<phase> は through）。好みの違いには異を唱えません。",
    "",
    "  --basis     食い違う宣言・記録（例: [app] data = \"personal\"、constraints の基準）",
    "  --loses     その選択で失うもの",
    "  --harm      害の重さ。高は害が成果物に残る、中はセッションのコスト（persistence.md の重要度）",
    "  --decision  consented（異議を聞いたうえで選択どおりに進める）/ decided（ユーザーが選択を改めた）",
    "  --input     ユーザーの答え（必須）",
    "  --accepts   ユーザーが受け入れると自分の言葉で書いたこと",
    "  --premises  拠り所にした外の前提の参照。カンマ区切り:",
    "              app.exposure | app.data | app.impact | area:<name> | constraints#<anchor> | adr:<file> | assumption:<短い文>",
    "  --ask       問いの ID（ゲートの ID）",
    "",
    "害が高で consented なら --accepts と --premises が必須です。害が中でも、AI に任せてよい上限（[app] の宣言）を",
    "超える異議は高と同じに扱い、consented には --accepts と --premises が要ります。",
    "上限は宣言の軸と、--premises に挙げた area:<name> の重い領域で決まり、基準の宣言を読めない回は超えるとみなします。",
    "高として扱う異議が片づいていない（決定が無い、または受け入れの言葉の無い決定）ゲートは、step report で承認を",
    "受け付けません。中の異議は記録だけで進みます。",
    "",
    "記録したときのサイクルの現在のステップを step に残すので、ゲートを提示している間に呼んでください。",
  ].join("\n"),
  writes: true,
  options: ["summary", "basis", "loses", "harm", "decision", "input", "accepts", "premises", "ask"],
  maxOperands: 2,
  run: ({ args, operands }) => {
    const opened = openUnit(args, operands[0], operands[1]);
    const summary = required(args, "summary").trim();
    const basis = required(args, "basis").trim();
    const loses = required(args, "loses").trim();
    const harm = required(args, "harm") as Harm;
    if (!HARMS.includes(harm)) throw new HikyakuError(`--harm の値が不正です: ${harm}`, `使用できる値: ${HARMS.join(" / ")}`);
    const premisesRaw = flagString(args, "premises");
    const premises = premisesRaw === undefined || premisesRaw.trim() === "" ? [] : parsePremises(premisesRaw);
    const ask = askOf(args);
    const exceedsCeiling = exceedsCeilingFor(effectiveDeclaration(opened.ctx.config), harm, premises);

    const decision = required(args, "decision") as Decision;
    if (!OBJECTION_DECISIONS.includes(decision)) {
      throw new HikyakuError(`--decision の値が不正です: ${decision}`, `使用できる値: ${OBJECTION_DECISIONS.join(" / ")}`);
    }
    const input = required(args, "input");
    const accepts = flagString(args, "accepts");
    if ((harm === "高" || exceedsCeiling) && decision === "consented") {
      const what = harm === "高" ? "害が高" : "AI に任せてよい上限を超える";
      if (accepts === undefined || accepts.trim() === "") {
        throw new HikyakuError(
          `${what}異議を受け入れて進めるには、--accepts にユーザーが受け入れると書いた言葉を添えてください`,
          "ユーザーが何を受け入れるかを自分の言葉で書くまで、先へ進みません（AI が代わりに書かない）。",
        );
      }
      if (premises.length === 0) {
        throw new HikyakuError(`${what}異議を受け入れて進めるには、--premises に拠り所にした前提の参照を添えてください`);
      }
    }

    const ledger = readLedger(opened.cycle.directory);
    const { step } = currentStep(args, opened);
    const at = new Date().toISOString();
    const open: OpenRecord = {
      record: "open",
      at,
      id: nextItemId(ledger),
      unit: opened.phase,
      ...(step === undefined ? {} : { step }),
      type: "objection",
      summary,
      when: "now",
      who: "user",
      ...(premises.length === 0 ? {} : { premises }),
      basis,
      loses,
      harm,
      ...(ask === undefined ? {} : { ask }),
      ...(exceedsCeiling ? { exceedsCeiling: true as const } : {}),
      ...meta(),
    };
    const decide: DecideRecord = {
      record: "decide",
      at,
      id: open.id,
      unit: opened.phase,
      decision,
      by: "user",
      input,
      ...(accepts === undefined ? {} : { accepts }),
      ...meta(),
    };
    const dryRun = flagBoolean(args, "dry-run");
    if (!dryRun) {
      openItem(opened.cycle.directory, open, ledger);
      decideItem(opened.cycle.directory, decide, { items: [...ledger.items, { open, decisions: [], latest: undefined }], orphans: ledger.orphans });
    }
    const path = recordPath(opened);
    emit({ record: open, decision: decide, path, dryRun }, () =>
      [
        `${recorded(dryRun)}: ${open.id}（異議・害 ${harm}）${decision}`,
        `  要約      ${summary}`,
        `  根拠      ${basis}`,
        `  失うもの  ${loses}`,
        ...(accepts === undefined ? [] : [`  受け入れ  ${accepts}`]),
        ...(exceedsCeiling ? ["  上限      AI に任せてよい上限を超える（受け入れには言葉と前提が要る）"] : []),
        `  ステップ  ${step ?? "（なし）"}`,
        `  記録先    ${path}`,
      ].join("\n"),
    );
  },
});

function loadCycleLedger(args: ParsedArgs, key: string | undefined): { context: CycleContext; ledger: Ledger; timeline: CycleTimeline } {
  const opened = openCycle(args, key);
  return {
    context: opened.context,
    ledger: readLedger(opened.context.directory),
    timeline: cycleTimeline(opened.config, opened.context),
  };
}

register({
  name: "ledger list",
  summary: "サイクルの未決事項（期限が来た・過ぎたもの）と未解決の退けを一覧する",
  usage: "hikyaku ledger list [<cycle>] [--all] [--json]",
  details: [
    "サイクルの decisions.jsonl を読み、事項と決定を ID で結びます（以前の版のサイクルが planning/・design/・build-NN/ に",
    "分けて置いた記録も読みます）。",
    "期限は progress.jsonl の記録から導きます。merge の事項は、PR の本文を書くステップの手前に来たら「期限が来た」になり、",
    "決まるまで「期限が来た」のままです。別のブランチの事項は、マージまで見えません。",
    "",
    "--all は、決まった事項も、ユーザーの答えと一緒に並べます（何に同意したかを1か所で確かめるとき）。",
  ].join("\n"),
  options: ["all"],
  maxOperands: 1,
  run: ({ args, operands }) => {
    const { context, ledger, timeline } = loadCycleLedger(args, operands[0]);
    const summary = summarize(ledger, timeline);
    const all = flagBoolean(args, "all");
    const decided = ledger.items.filter((item) => item.latest !== undefined && item.latest.decision !== "rejected");
    emit(
      {
        cycle: context.name,
        due: summary.due.map(itemJson),
        open: summary.open.map(itemJson),
        rejected: summary.rejected.map(itemJson),
        orphans: ledger.orphans,
        ...(all ? { decided: decided.map(itemJson) } : {}),
      },
      () => {
        if (ledger.items.length === 0) return `サイクル ${context.name} に未決事項の記録はありません。`;
        const lines = [`サイクル ${context.name}: 未決 ${summary.open.length} 件（期限が来た・過ぎた ${summary.due.length} 件）`];
        for (const item of summary.open) lines.push(`  ${itemLine(item)}`);
        for (const item of summary.rejected) lines.push(`  未解決の退け ${item.open.id}: ${item.open.summary}`);
        if (all) lines.push("", `決まったこと ${decided.length} 件`, ...decided.map((item) => `  ${item.open.ask ?? item.open.id} ${item.open.summary}: ${(item.latest?.input ?? item.latest?.reason ?? "").replace(/\s*\n\s*/g, " ")}${item.latest === undefined || item.latest.by === "user" ? "" : `（決めた人: ${whoLabel(item.latest.by)}）`}`));
        if (ledger.orphans.length > 0) {
          lines.push(`  ! 事項がこのツリーに無い決定: ${ledger.orphans.map((record) => record.id).join(", ")}`);
        }
        return lines.join("\n");
      },
    );
  },
});
