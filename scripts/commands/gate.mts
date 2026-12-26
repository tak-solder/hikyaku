/** gate brief — G4・G8 で示す中身を組み立てる（読み取り専用。US-12） */

import { join, relative } from "node:path";
import { flagBoolean } from "../lib/args.mts";
import { HikyakuError } from "../lib/errors.mts";
import { boundaryChanges, CONTRACTS, contractsOutline, DESIGN_DELTA, g1Brief, g8Brief, operationChanges, readIfExists, renderG1Brief, renderG4Brief, renderG8Brief, unaskedRisks, type G4Brief } from "../lib/gate-brief.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { open } from "../lib/steps/directive.mts";
// directive.mts（steps/index.mts）より後に読む（architect.mts を先に読むと、risk.mts 経由の循環で初期化前に参照される）
import { g4Verification } from "../lib/steps/architect.mts";
import { designView } from "../lib/steps/through.mts";

const GATES = ["G1", "G4", "G8"] as const;

register({
  name: "gate brief",
  summary: "G1・G4・G8 でユーザーに示す中身（AI が補った要件・境界の変更・解釈で決めた振る舞い・未対応の受け入れ基準）を組み立てる",
  usage: "hikyaku gate brief G1|G4|G8 <phase> [<cycle>] [--full] [--root <path>] [--json]",
  options: ["full", "root"],
  maxOperands: 3,
  details: [
    "G1 は plan、G4 は architect（通し実行ではどちらも through）、G8 は build-NN のフェーズでだけ実行します。",
    "",
    "  G1  user-stories.md の受け入れ基準の行末の `（出所: チケット | Q2 | 補完 | Q2、推測: 補った部分）` を読み、AI が補ったものと、",
    "      答えの一部を補ったもの（推測の申告と、指す問いにも答えにも無い数字）、出所が無い・",
    "      指す質問の回答が questions.md に無いものを抜き出します。受け入れ基準の外の「（推測）」などの行も並べます",
    "  G4  design-delta.md・contracts.md とこのサイクルの ADR が触れるパスを [boundaries] の external / internal と",
    "      照合し、外との境界の変更（同意が要る）と内部の境界の変更（確かめる）を分けて示します。境界は、作業ツリーと",
    "      基準のブランチ（merge-base）の宣言の和です。G3 の申告に無い重い領域（G4 の args と同じ）も並べます。",
    "      [boundaries] を宣言していなければ、従来どおりの提示（design-delta と指摘への対処）を案内します。",
    "      contracts.md（外との契約の変更）があれば、--full が無くても全文を添えます（通し実行では、契約ごとの互換性と",
    "      移行の段階だけを並べ、全文はファイルで渡すよう示します）。design-delta.md の",
    "      「運用する人の行動を変えること」と、ユーザーの答え（Q6 など）を指していない「残る危険」があれば示します（同意が要る）",
    "  G8  test-spec.md の「（解釈）」の印が付いた行・テストで確かめないこと・既存テストの削除や期待値の変更・どの行にも",
    "      無い受け入れ基準と、plan.md の「このビルドで備えない障害・場面」だけを示します。番号で追跡できないときは issue.md の受け入れ基準の節を、test-spec が無いときは plan.md の",
    "      提示を案内します",
    "",
    "  --full  G1 は user-stories.md、G4 は design-delta.md、G8 は plan.md と test-spec.md の全文を添える（ユーザーが求めたとき）",
    "",
    "文書がまだ無くても止めずに、その旨を出します。終了コードは 0 です。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const gate = operands[0] as (typeof GATES)[number];
    if (!(GATES as readonly string[]).includes(gate)) {
      throw new HikyakuError(`ゲートの値が不正です: ${operands[0]}`, `使用できる値: ${GATES.join(" | ")}`);
    }
    const phase = operands[1];
    if (phase === undefined) throw new HikyakuError("フェーズを指定してください", "G1 は plan、G4 は architect、G8 は build-NN です。");
    if (gate === "G1" && phase !== "plan" && phase !== "through") {
      throw new HikyakuError(`G1 は plan・through のフェーズでだけ実行します: ${phase}`);
    }
    if (gate === "G4" && phase !== "architect" && phase !== "through") {
      throw new HikyakuError(`G4 は architect・through のフェーズでだけ実行します: ${phase}`);
    }
    if (gate === "G8" && !phase?.startsWith("build-")) {
      throw new HikyakuError(`G8 はビルド（build-NN）のフェーズでだけ実行します: ${phase}`);
    }
    const opened = open(args, phase, operands[2]);
    const full = flagBoolean(args, "full");
    const unit = opened.ctx.unitDirectory;
    // 通し実行の作業単位はサイクルの直下なので、文書の置き場を補う
    const directory = phase !== "through" ? unit : join(unit, gate === "G1" ? "planning" : "design");

    if (gate === "G1") {
      const brief = g1Brief(directory);
      emit(brief, () => renderG1Brief(brief, full ? readIfExists(join(directory, "user-stories.md")) : undefined));
      return;
    }

    if (gate === "G4") {
      const changes = boundaryChanges(opened.ctx.config, directory);
      // G3 の申告の裏取りは、G4 の args と同じ関数で、step next と同じ文脈から求める
      const brief: G4Brief = { operations: operationChanges(directory), risks: unaskedRisks(directory), boundaries: changes instanceof Error ? { error: changes.message } : changes, ...g4Verification(phase === "through" ? designView(opened.ctx) : opened.ctx) };
      const delta = readIfExists(join(directory, DESIGN_DELTA));
      const contracts = readIfExists(join(directory, CONTRACTS));
      // contracts は --full が無くても添える（外との契約の変更はユーザーが判断する中身そのもの）。通し実行では、書いたばかりの
      // 全文をメインの文脈にもう一度載せないよう、要点とパスだけを出し、ユーザーにはファイルで渡す
      const outlined = phase === "through" && !full && contracts !== undefined;
      const outline = outlined ? { path: relative(opened.ctx.config.repoRoot, join(directory, CONTRACTS)), items: contractsOutline(contracts) } : undefined;
      emit({ ...brief, contracts: outlined ? null : (contracts ?? null), ...(outline === undefined ? {} : { contractsOutline: outline }) }, () => {
        const text = renderG4Brief(brief, { contracts: outlined ? undefined : contracts, ...(outline === undefined ? {} : { outline }), delta: full ? (delta ?? `（${DESIGN_DELTA} がありません）`) : undefined });
        return changes instanceof Error || changes.declared || delta !== undefined ? text : `${text}\n\n! ${DESIGN_DELTA} がまだありません`;
      });
      return;
    }

    const cycleDirectory = opened.ctx.cycle?.directory;
    if (cycleDirectory === undefined) throw new HikyakuError("対象のサイクルを決められません");
    const brief = g8Brief(cycleDirectory, directory);
    const fullText = full
      ? { plan: readIfExists(join(directory, "plan.md")), testSpec: readIfExists(join(directory, "test-spec.md")) }
      : undefined;
    emit(brief, () => renderG8Brief(brief, fullText));
  },
});
