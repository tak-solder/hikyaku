/** gate brief — G1・G4 で示す中身を組み立てる（読み取り専用。US-12） */

import { join, relative } from "node:path";
import { flagBoolean } from "../lib/args.mts";
import { HikyakuError } from "../lib/errors.mts";
import { boundaryChanges, CONTRACTS, contractsOutline, DESIGN_DELTA, g1Brief, operationChanges, readIfExists, unaskedDecisions, renderG1Brief, renderG4Brief, unaskedRisks, unaskedVerifications, type G4Brief } from "../lib/gate-brief.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { open } from "../lib/steps/directive.mts";
import { designVerification } from "../lib/steps/design-consent.mts";
import { designContext } from "../lib/steps/through.mts";

const GATES = ["G1", "G4"] as const;

register({
  name: "gate brief",
  summary: "G1・G4 でユーザーに示す中身（AI が補った要件・境界の変更・運用する人の行動を変えること・尋ねていない残る危険）を組み立てる",
  usage: "hikyaku gate brief G1|G4 through [<cycle>] [--full] [--root <path>] [--json]",
  options: ["full", "root"],
  maxOperands: 3,
  details: [
    "サイクル（through）の G1・G4 で実行します。",
    "",
    "  G1  user-stories.md の受け入れ基準の行末の `（出所: チケット | Q2 | 補完 | Q2、推測: 補った部分）` を読み、AI が補ったものと、",
    "      答えの一部を補ったもの（推測の申告と、指す問いにも答えにも無い数字）、出所が無い・",
    "      指す質問の回答が questions.md に無いものを抜き出します。受け入れ基準の外の「（推測）」などの行も並べます",
    "  G4  design-delta.md・contracts.md とこのサイクルの ADR が触れるパスを [boundaries] の external / internal と",
    "      照合し、外との境界の変更（同意が要る）と内部の境界の変更（確かめる）を分けて示します。境界は、作業ツリーと",
    "      基準のブランチ（merge-base）の宣言の和です。design の報告の申告（--paths）に無い重い領域も並べます。",
    "      contracts.md（外との契約の変更）があれば、契約ごとの互換性と移行の段階だけを並べ、全文はファイルで渡すよう示します",
    "      （--full なら全文を添えます）。design-delta.md の「運用する人の行動を変えること」と、ユーザーの答え（Q6 など）を",
    "      指していない「残る危険」があれば示します（同意が要る）",
    "",
    "  --full  G1 は user-stories.md、G4 は design-delta.md と contracts.md の全文を添える（ユーザーが求めたとき）",
    "",
    "文書がまだ無くても止めずに、その旨を出します。終了コードは 0 です。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const gate = operands[0] as (typeof GATES)[number];
    if (!(GATES as readonly string[]).includes(gate)) {
      throw new HikyakuError(`ゲートの値が不正です: ${operands[0]}`, `使用できる値: ${GATES.join(" | ")}`);
    }
    const phase = operands[1];
    if (phase !== "through") {
      throw new HikyakuError(
        phase === undefined ? "フェーズを指定してください" : `${gate} はサイクル（through）でだけ実行します: ${phase}`,
        `例: hikyaku gate brief ${gate} through <cycle>`,
      );
    }
    const opened = open(args, phase, operands[2]);
    const full = flagBoolean(args, "full");
    // 作業単位はサイクルの直下なので、文書の置き場を補う
    const directory = join(opened.ctx.unitDirectory, gate === "G1" ? "planning" : "design");

    if (gate === "G1") {
      const brief = g1Brief(directory);
      emit(brief, () => renderG1Brief(brief, full ? readIfExists(join(directory, "user-stories.md")) : undefined));
      return;
    }

    const changes = boundaryChanges(opened.ctx.config, directory);
    // design の申告の裏取りは、G4 の同意の判定と同じ関数で、step next と同じ文脈から求める
    const brief: G4Brief = { operations: operationChanges(directory), risks: unaskedRisks(directory), decisions: unaskedDecisions(directory), verifications: unaskedVerifications(directory), boundaries: changes instanceof Error ? { error: changes.message } : changes, ...designVerification(designContext(opened.ctx)) };
    const delta = readIfExists(join(directory, DESIGN_DELTA));
    const contracts = readIfExists(join(directory, CONTRACTS));
    // 外との契約の変更は、ユーザーが判断する中身そのもの。書いたばかりの全文をメインの文脈にもう一度載せないよう、
    // 要点とパスだけを出し、ユーザーにはファイルで渡す。--full なら全文を添える
    const outlined = !full && contracts !== undefined;
    const outline = outlined ? { path: relative(opened.ctx.config.repoRoot, join(directory, CONTRACTS)), items: contractsOutline(contracts) } : undefined;
    emit({ ...brief, contracts: outlined ? null : (contracts ?? null), ...(outline === undefined ? {} : { contractsOutline: outline }) }, () => {
      const text = renderG4Brief(brief, { contracts: outlined ? undefined : contracts, ...(outline === undefined ? {} : { outline }), delta: full ? (delta ?? `（${DESIGN_DELTA} がありません）`) : undefined });
      return changes instanceof Error || changes.declared || delta !== undefined ? text : `${text}\n\n! ${DESIGN_DELTA} がまだありません`;
    });
  },
});
