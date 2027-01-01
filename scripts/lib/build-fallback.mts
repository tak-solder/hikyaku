/**
 * Workflow（hikyaku:build）を使えないときの、Agent ツールでの進め方。順序は workflows/build.js と同じ。
 *
 * 手順書（cycle/references/build.md）には置かない。使えない環境でだけ要る手順で、置くと、使える環境でも起動のたびにメインの文脈に載る。
 */

/** 代替の手順。unit は作業単位（`through 001-x`・`patch-202601-y`） */
export function fallbackSteps(cli: string, unit: string): string[] {
  return [
    "`build input` の `args` の `waves` の順に、Workflow と同じことを Agent ツールで行う。段の中のビルドは1つのメッセージで並行に起動する。",
    "",
    "1. `build-worker` に、目的・受け入れ基準（担当が無ければ、設計の「インターフェース」の節と突き合わせると伝える）と設計と規約のパス・範囲・",
    "   確かめるコマンド（`builds` の `tests`。無ければ範囲のテストだけ。ビルドが1つなら全体）と、基準ごとの確認・違えた点・",
    `   直さなかった指摘を記録するコマンド（\`${cli} build criteria ${unit} --build B1 --record\`。行の形は \`--help\`）を渡す`,
    `2. \`printf '%s\\n' <変えたファイル> | ${cli} build check ${unit} --build B1 --since <段の前のコミット>\` で、コミット・全体のテスト・基準の検査を1回で行う`,
    "3. `change-reviewer` に、基準のコミット・文書のパス・担当の基準・後の段か別の担当に回した基準と `unverifiable` の基準（未達に数えない）・作った側の申告を渡す。",
    "   2 の `securityRequired` が true なら `security-reviewer` も同じメッセージで起動し、`change-reviewer` には「専任が見る」と伝える",
    "4. 指摘を全件、同じ `build-worker` に返す（`SendMessage` で再開する）。低は、数行で直せるものだけ。データや操作に届く危険が直らずに残れば尋ねる",
    "5. 直しをコミットし、2 をもう1回行う",
    "6. 1回目に高があったときだけ、`change-reviewer` に「2回目」として高の指摘と直しの差分を渡す。まだ高か、同意の無い危険が残れば、ユーザーに尋ねる",
  ];
}
