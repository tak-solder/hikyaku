/** revisits — 期日の過ぎた・近い再評価条件を並べる（読み取り専用） */

import { flagString } from "../lib/args.mts";
import { loadConfig } from "../lib/config.mts";
import { HikyakuError } from "../lib/errors.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { dueRevisits, REVISIT_NOTICE_DAYS, revisitLine } from "../lib/revisits.mts";

register({
  name: "revisits",
  summary: "ADR と constraints の再評価条件のうち、期日が過ぎたもの・近いものを並べる",
  usage: "hikyaku revisits [--within <日数>] [--root <path>] [--json]",
  options: ["within"],
  maxOperands: 0,
  details: [
    "再評価条件に `（期日: YYYY-MM-DD）` か `（期日: YYYY-MM）`（月末とみなす）と書いた行を読みます。",
    `--within を省くと、${REVISIT_NOTICE_DAYS} 日以内のものと過ぎたものを示します。superseded の ADR は読みません。`,
    "見直すかどうかは決めません。start through も、同じ一覧をサイクルを始めるときに示します。",
  ].join("\n"),
  run: ({ args }) => {
    const raw = flagString(args, "within");
    const within = raw === undefined ? REVISIT_NOTICE_DAYS : Number(raw);
    if (!Number.isInteger(within) || within < 0) throw new HikyakuError(`--within は 0 以上の整数で指定してください（現在: ${raw}）`);
    const revisits = dueRevisits(loadConfig({ root: flagString(args, "root") }), within);
    emit({ within, revisits }, () =>
      revisits.length === 0 ? `${within} 日以内に期日の来る再評価条件はありません。` : ["期日の過ぎた・近い再評価条件:", ...revisits.map((revisit) => `  - ${revisitLine(revisit)}`)].join("\n"),
    );
  },
});
