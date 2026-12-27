/** branch verify / pr base — ブランチの命名規則と、PR のマージ先 */

import { flagBoolean } from "../lib/args.mts";
import { isPatchPhase } from "../lib/branch.mts";
import { ValidationError } from "../lib/errors.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { requirePhase, resolvePrBase, scopeFor, verifyBranch } from "../lib/scope.mts";

/** デフォルトブランチ（PR のマージ先の基準）を決められないときの案内 */
const BASE_UNRESOLVED =
  "デフォルトブランチを決められないので、PR のマージ先が分かりません。.hikyaku.config に base_branch を設定するか、" +
  "git remote set-head origin --auto で origin/HEAD を設定してください（origin に届けば自動で問い合わせます）";

register({
  name: "branch verify",
  summary: "今いるブランチを命名規則と突き合わせ、期待するブランチ名を返す",
  usage: "hikyaku branch verify <phase> [<cycle>] [--root <path>] [--json]",
  options: [],
  maxOperands: 2,
  details: [
    "  {prefix}{separator}{cycle}{separator}{phase}",
    "",
    "サイクルのフェーズは through です（例: hikyaku/002-billing/through）。",
    "init はサイクルに属さないため {prefix}{separator}{phase} になります。",
    "patch（patch-YYYYMM-slug）もサイクルに属さず、{prefix}{separator}patch{separator}YYYYMM{separator}slug です。",
    "",
    "**生成と検証を兼ねます。** 不一致のときは期待するブランチ名と切り替えコマンドを",
    "返すので、ブランチの作成にもこのコマンドを使ってください。名前を生成するだけの",
    "コマンドを別に持つと、生成しただけで確認しないまま作業する余地が残ります。",
    "",
    "手順の冒頭と、成果物をコミットする直前に実行してください。冒頭では",
    "**一致しないのが普通**です（まだそのブランチに居ないため）。",
    "",
    "  一致            終了コード 0",
    "  不一致           終了コード 2。期待するブランチ名と切り替えコマンドを表示",
    "",
    "終了コード 2 は「実行したが問題が見つかった」なので、実行できなかった場合",
    "（終了コード 1）と区別して扱えます。",
    "",
    "不一致のときの扱いは、現在のブランチがデフォルトブランチかどうかで変わります。",
    "出力の onBaseBranch がこれを示します。",
    "",
    "  onBaseBranch: true   まだブランチを切っていないだけ。expected を作れば良い",
    "  onBaseBranch: false  既に何らかの作業ブランチに居る。**どう扱うかはユーザーの判断**",
    "  onBaseBranch: null   デフォルトブランチを特定できない（origin/HEAD が無い等）",
    "",
    "false と null のとき、スクリプトは「どうすべきか」を決めません。エージェントが",
    "用意した別のブランチかもしれず、実行環境がブランチ名を決めているのかもしれず、",
    "外からは区別できないためです。**呼び出し元のスキルはユーザーに尋ねてください。**",
    "「今回は実行環境の都合だから」という推測を通すと、本当に紛れ込んだ場合も",
    "同じ理屈で通ります。区別できないからこそユーザーに尋ねる場面です。",
    "",
    "デフォルトブランチは base_branch の設定が正で、未設定なら origin/HEAD から",
    "導出します。origin/HEAD の参照が無いクローン（新しく clone したクラウドのセッションなど）では、",
    "git ls-remote --symref origin HEAD で origin に問い合わせます（書き込みはしません）。",
    "それでも分からなければ null にします（\"main\" と推測しません）。サイクルのフェーズでは、",
    "ブランチ名が合っていても（ok: true）、baseResolved: false を返して終了コード 2 で止まります",
    "（PR のマージ先を決められないまま先へ進まないため）。",
    "",
    "ブランチ名は着手状態の導出に解析されるため、構造は固定です。",
    "prefix と separator は [branch] で設定できますが、separator に空文字は指定できません",
    "（サイクルとフェーズを切り出せなくなるため）。separator を \"-\" にしても解析できるのは、",
    "フェーズが閉じた集合だからです。prefix を前から、フェーズを後ろから剥がせば",
    "サイクルが残ります。",
    "",
    "[branch] はサイクル設定でも上書きできます。期待するブランチ名は対象サイクルの",
    "設定で組み立てるため、サイクルごとに prefix が違っていても正しい名前が出ます（patch と init はルートの設定）。",
    "",
    "サイクルを省略すると通常の解決に委ねますが、現在のブランチも判断材料に",
    "使うため、サイクルが分かっている場合は明示してください。",
    "",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    const { config, cycle, context } = scopeFor(args, phase, operands[1]);
    const { ok, expected, actual, parsed, base, baseRef, onBaseBranch } = await verifyBranch(config, phase, cycle);
    // サイクルのフェーズで PR のマージ先を決められないなら、ブランチ名が合っていても先へ進ませない
    // （ok だけを見て進むと、マージ先の無いまま PR を作ろうとする）
    const baseResolved = context === undefined || base !== undefined;

    emit(
      {
        ok,
        expected,
        actual,
        phase,
        cycle,
        parsed,
        baseBranch: base ?? null,
        startPointRef: baseRef ?? null,
        onBaseBranch,
        baseResolved,
      },
      () => {
      if (ok && !baseResolved) {
        return [`✓ ${actual}`, `! ${BASE_UNRESOLVED}`].join("\n");
      }
      if (ok) {
        return `✓ ${actual}`;
      }

      const lines = [
        `期待するブランチ: ${expected}`,
        `現在のブランチ  : ${actual ?? "(detached HEAD)"}`,
        `デフォルトブランチ: ${base ?? "(特定できません)"}`,
        "",
      ];

      if (onBaseBranch === true) {
        lines.push(
          "デフォルトブランチに居ます。まだこのフェーズのブランチを切っていないだけなので、",
          "期待する名前で作成してください。",
          "",
          `作成: git switch -c ${expected}`,
        );
        return lines.join("\n");
      }

      lines.push(
        parsed === undefined
          ? "既に作業ブランチに居ますが、Hikyaku の命名規則に沿っていません。"
          : `現在のブランチは ${parsed.cycle ?? "-"} の ${parsed.phase} を指しています。`,
        "",
        "hikyaku の規則に従ったブランチで作業してください",
        // patch は切る元が決まっている（デフォルトブランチ）。いまの HEAD から切らない。
        // 切る元は origin/<base> になりうるので、上流が切る元にならないよう --no-track を付ける
        isPatchPhase(phase) && baseRef !== undefined
          ? `git switch ${expected} || git switch --no-track -c ${expected} ${baseRef}`
          : `git switch ${expected} || git switch -c ${expected}`,
      );

      return lines.join("\n");
      },
    );

    if (!ok) {
      throw new ValidationError([
        `ブランチが一致しません（期待: ${expected} / 現在: ${actual ?? "detached HEAD"}）`,
      ]);
    }
    if (!baseResolved) throw new ValidationError([BASE_UNRESOLVED]);
  },
});

register({
  name: "pr base",
  summary: "PR のマージ先ブランチを返す",
  usage: "hikyaku pr base <phase> [<cycle>] [--ref] [--root <path>] [--json]",
  options: ["ref"],
  maxOperands: 2,
  details: [
    "base_branch か、デフォルトブランチを返します。サイクルも patch も PR は1本で、ほかのブランチには積みません。",
    "",
    "**--ref を付けるとローカルで解決できる ref を返します。** PR の base に渡すのは",
    "ブランチ名ですが、git merge-base や git diff に渡すには解決できる ref が要ります。",
    "リモート追跡参照しか無いブランチを名前のまま渡すと解決に失敗し、コミット済み",
    "差分が空になります。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    const scope = scopeFor(args, phase, operands[1]);
    const { cycle } = scope;
    const { base: prBase, ref: localRef } = await resolvePrBase(scope);

    const wantRef = flagBoolean(args, "ref");

    emit(
      {
        base: prBase,
        ref: localRef ?? null,
        phase,
        cycle,
      },
      () => (wantRef ? (localRef ?? prBase) : prBase),
    );
  },
});
