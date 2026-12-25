/** diff facts — ビルドの差分から、問題を変えうる変更を事実として並べる（読み取り専用） */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flagBoolean, flagString } from "../lib/args.mts";
import { AGREEMENT_FILE, collectDiffFacts, renderFactsPr, renderFactsText } from "../lib/diff-facts.mts";
import { HikyakuError } from "../lib/errors.mts";
import { emit, isJsonMode } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { judgeSecurity, renderSecurity } from "../lib/security-signals.mts";
import { requirePhase, resolvePrBase, scopeFor } from "../lib/stack.mts";
import { buildDirName, normalizeBuildId } from "../lib/tasklist.mts";

const FORMATS = ["text", "json", "pr", "security"] as const;
type Format = (typeof FORMATS)[number];

register({
  name: "diff facts",
  summary: "ビルドの差分から、テストの削除・スキップ・アサーション・設定の宣言・合意の文書の書き換えを事実として並べる",
  usage: "hikyaku diff facts <build-NN|through> [<cycle>] [--format text|json|pr|security] [--since <コミット>] [--no-fetch] [--root <path>] [--json]",
  options: ["format", "since", "no-fetch"],
  maxOperands: 2,
  details: [
    "PR のマージ先（hikyaku pr base と同じ）と HEAD の merge-base から、作業ツリーまでを比べます。",
    "未コミットの変更と未追跡のファイルも含めます。このビルドの成果物（plan.md・progress.jsonl など）は一覧から除きます。",
    "through（通し実行）では、サイクルのディレクトリをまるごと一覧から除きます（企画と設計の文書も同じ PR に入るため）。",
    "あわせて、セキュリティ専任のレビューが要るかを、設計が触れる外との境界と、差分のパス・増減した行の語から判定します",
    "（security_review が on なら常に要り、off なら起動しません。差分を読めなければ要る側に倒します。JSON は security）。",
    "",
    "並べるもの:",
    "  変更ファイルと種類（追加・変更・削除・リネームと、実装・テスト・生成物の分類）",
    "  テストファイルの削除（リネームでテストの分類から外れたものを含む）",
    "  削除されたテストの宣言・追加されたスキップの印・アサーションの行の変更（[diff] の印）",
    "  設定の宣言（[app]・[[app.areas]]・[boundaries]・[consent]）の変更",
    "  issue.md の変更と、G8 の承認より後の plan.md・test-spec.md の書き換え",
    "",
    "スコープの内か外か、アサーションの変更が緩和かどうかは判定しません。",
    "合意との突き合わせは、builder の agreement-review で doc-reviewer（context: agreement）が行います。",
    "",
    "  --format text  既定。レビュアーとユーザーが読む形",
    "  --format json  事実の全件（--json と同じ）",
    `  --format pr    PR 本文の節。変更ファイルの一覧は写さず、事実と ${AGREEMENT_FILE} の「返した理由」を並べる`,
    "",
    "  --format security  through だけ。セキュリティ専任のレビューが要るかの判定（required と signals）を1行の JSON で出す",
    "  --since <コミット>  through だけ。マージ先ではなく、そのコミットからの差分を見る（ビルドの段ごとのレビュー）",
    "",
    "基準を解決できないときも止めず、理由を注意に出します（終了コード 0）。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    if (!phase.startsWith("build-") && phase !== "through") {
      throw new HikyakuError(`diff facts はビルド（build-NN）と通し実行（through）でだけ実行します: ${phase}`);
    }
    const raw = flagString(args, "format") ?? (isJsonMode() ? "json" : "text");
    if (!(FORMATS as readonly string[]).includes(raw)) {
      throw new HikyakuError(`--format の値が不正です: ${raw}`, `使用できる値: ${FORMATS.join(" | ")}`);
    }
    const format = raw as Format;
    const since = flagString(args, "since");
    if (phase !== "through" && (since !== undefined || format === "security")) throw new HikyakuError("--since と --format security は through でだけ使えます");
    const scope = scopeFor(args, phase, operands[1]);
    if (scope.context === undefined) throw new HikyakuError("対象のサイクルを決められません");
    // マージ先を決められなくても止めない（agreement-review と PR の手順が事実の欠けを注意として読めるように）
    let base: { name: string; ref: string | undefined };
    const notices: string[] = [];
    if (since !== undefined) base = { name: since, ref: since };
    else try {
      const prBase = await resolvePrBase(scope, phase, { fetch: !flagBoolean(args, "no-fetch") });
      base = { name: prBase.base, ref: prBase.ref };
    } catch (error) {
      if (!(error instanceof HikyakuError)) throw error;
      base = { name: "(決められない)", ref: undefined };
      notices.push(`PR のマージ先を決められないので、差分を調べていません: ${error.message}`);
    }
    // build-001 と build-01 は同じビルド。ディレクトリ名はほかのコマンドと同じく正規化して引く
    const unit = phase === "through" ? phase : buildDirName(normalizeBuildId(phase));
    // 通し実行の記録はサイクルの直下にある
    const buildDirectory = phase === "through" ? scope.context.directory : join(scope.context.directory, unit);
    const facts = await collectDiffFacts({
      config: scope.config,
      phase: unit,
      buildDirectory,
      cycleDirectory: scope.context.directory,
      base,
      notices,
    });
    if (format === "pr") {
      const agreementPath = join(buildDirectory, AGREEMENT_FILE);
      const agreement = existsSync(agreementPath) ? readFileSync(agreementPath, "utf8") : undefined;
      process.stdout.write(`${renderFactsPr(facts, agreement)}\n`);
      return;
    }
    // 専任のセキュリティレビューが要るか。通し実行はこの出力を見てレビューを起動するので、同じ1回で返す
    const security = phase === "through" ? await judgeSecurity(scope.config, scope.context.directory, facts) : undefined;
    if (format === "security" && security !== undefined) {
      process.stdout.write(`${JSON.stringify({ required: security.required, signals: security.signals })}\n`);
      return;
    }
    const output = security === undefined ? facts : { ...facts, security };
    if (format === "json") {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return;
    }
    emit(output, () => (security === undefined ? renderFactsText(facts) : `${renderFactsText(facts)}\n\n${renderSecurity(security)}`));
  },
});
