# CLI リファレンス

決定的な処理はすべてスクリプトが担います。スキルが自動的に呼ぶため手で実行する場面は限られますが、状態の確認と検証は直接呼ぶ価値があります。

各コマンドの引数と挙動は `hikyaku help <command>` が持ちます。ここには「いつ、なぜ使うか」だけを書きます。

## 実行方法

Claude Code のスキル内ではプラグインの位置が解決されます。自分のシェルから Claude Code のインストール済みプラグインを叩く場合はパスが必要です。次の関数を `~/.zshrc` や `~/.bashrc` に入れてください。

```bash
hikyaku() {
  local dir
  dir=$(claude plugin list --json |
    node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).find(p=>p.id.startsWith("hikyaku@"))?.installPath ?? ""')
  [ -n "$dir" ] || { echo "hikyaku プラグインが見つかりません" >&2; return 1; }
  node "$dir/scripts/hikyaku.mts" "$@"
}
```

以降、このドキュメントのコマンドはすべて `hikyaku <command>` の形で書きます。

**インストール先を推測せず、`claude plugin list --json` の `installPath` から引いてください。** プラグインは `~/.claude/plugins/cache/{marketplace}/{plugin}/{version}/` に展開されますが、更新しても古いバージョンのディレクトリは残り、ディレクトリ名はバージョン番号とは限りません（コミットハッシュや `unknown` になることがあります）。パスを固定で書いたり、最新らしきディレクトリを選んだりすると、実際に有効なものとは別のバージョンを叩くことになります。

リポジトリを clone して使うこともできます（[CI での検証](../operations/ci.md) はこの形です）。

```bash
node /path/to/hikyaku/scripts/hikyaku.mts <command>
```

**`${CLAUDE_PLUGIN_ROOT}` はシェルでは使えません。** これは Claude Code がスキルやフックを実行するときにだけ定義される変数で、SKILL.md の中でのみ有効です。

## グローバルオプション

| オプション | 意味 |
|---|---|
| `--root <path>` | HIKYAKU_ROOT を明示指定する |
| `--json` | 機械可読な JSON で出力する |
| `--dry-run` | 書き込みを行わず、何が起きるかだけを表示する |
| `--help` | ヘルプを表示する |

書き込みコマンドはすべて `--dry-run` に対応します。承認は常に呼び出し元のスキルが取り、スクリプトは「何が起きるか」を返す責務だけを持ちます。

## 終了コード

| コード | 意味 |
|---|---|
| `0` | 成功 |
| `1` | エラー（実行できなかった） |
| `2` | 検証失敗（実行したが問題が見つかった） |

## フェーズ

`<phase>` を取るコマンドに渡せるのは、作業の単位を表す次の3つです。

| 値 | 作業の単位 | 記録の場所 |
|---|---|---|
| `through` | サイクル | `cycles/{NNN}-{slug}/` の直下 |
| `patch-YYYYMM-slug` | patch | `{HIKYAKU_ROOT}/patches/{YYYYMM}/{slug}/` |
| `init` | 初期化 | HIKYAKU_ROOT の直下 |

## 状態を見る

| コマンド | いつ使うか |
|---|---|
| `cycle list [--active]` | 走行中のサイクルを見渡したいとき。状態は文書の有無から導く |
| `cycle status <cycle>` | 1つのサイクルの段階、依存しているサイクル、期限が来た・過ぎた未決事項と未解決の退けを見たいとき |
| `step where [<cycle>]` | このチェックアウトで、どの作業単位の手順が途中かを知りたいとき |
| `config [<cycle>]` | 設定のマージ結果を確認したいとき。`--no-cycle` で、選択済みのサイクルを参照せずルート設定だけを返す |
| `config migrate` | 4.0.0 で廃止した設定を、ルートの `.hikyaku.config` から消すとき。`--dry-run` で何を消すかだけ見られる（[廃止した設定](../configuration/config-file.md#廃止した設定)） |
| `revisits [--within <日数>]` | ADR と constraints の再評価条件のうち、期日の過ぎたもの・近いもの（既定 60 日以内）を確かめるとき。サイクルを始めるときも同じ一覧が示される |

## 検証する

| コマンド | いつ使うか |
|---|---|
| `doctor` | 環境が動く状態かを確認したいとき。導入直後と、動かないとき |
| `validate [<cycle>]` | ファイルの整合性を確認したいとき。[CI](../operations/ci.md) から呼ぶと効く。ポインタに添えた ID の範囲と、「受け入れたこと」の行の書式も警告する |
| `config validate` | `.hikyaku.config` に書いた内容を確かめたいとき。ルートと各サイクルの設定の、存在しないキー（近いキーの候補つき）・型や範囲の誤り・廃止キー・書けない場所のキーをまとめて示す |
| `docs validate` | ドキュメントガイドのパス（アンカー付きなら、その節）だけを確認したいとき |
| `rules check` | パス指定の rule（`.claude/rules/`）を足したり直したりしたあと。glob が広すぎて本文が長い rule と、どのファイルにも一致しなくなった rule を見つける |
| `areas dormant --paths <glob,...>` | 長く触られていなかった領域に変更を入れる前。変えるパスのうち休眠している領域と、結び付いた rule・ADR・constraints の項目を示す |

## ドキュメント

| コマンド | いつ使うか |
|---|---|
| `docs list` | 登録されている永続ドキュメントの一覧と管理主体を見たいとき |
| `docs link` | ドキュメントを追加・移動したあと、AGENTS.md の索引を再生成するとき |
| `docs scaffold` | ガイドの雛形が欲しいとき（通常は `init` が呼ぶ） |
| `docs review <through\|patch-…> [<cycle>]` | 永続化の段で、今回の変更で古くなりうる既存の ADR と `constraints` を並べ、1件ずつ決めたことを記録する（`--record`）とき |
| `context <through\|patch-…> [<cycle>]` | サイクルか patch で読むべきドキュメントの候補を知りたいとき |

`context` は、作業の単位→論理名の対応の唯一の正です。手順書に「何を読むか」を書くと同じ表が複数の場所に載って必ず食い違うため、ここに集約しています。返すのは候補と理由までで、絞り込みはしません。どれが今回のスコープに関係するかは概要欄を読んで判断することで、それはスキルの仕事です。

| コマンド | いつ使うか |
|---|---|
| `feedback export` | Hikyaku 自体の手順のどこで止まりやすいかを伝えたいとき。`{HIKYAKU_ROOT}/feedback/{YYYYMMDD}.md` に、止まった手順・ゲートにかかった時間と、起票の下書きの枠を書き出す |

`feedback export` は、作業の記録（progress.jsonl）のうち中身を含まない欄（日時・スキル・ステップ・結果・版）だけを読み、スキルとステップの単位で集計します。patch の記録（`{HIKYAKU_ROOT}/patches/`）は、マージのたびに増えるので読みません。外部には何も送りません。送るかどうかの判断と起票は、あなたが行います。進め方の改善の提案は、サイクルと patch の PR の本文の「Hikyaku への報告」に並びます。

書き出し先が git の追跡対象だと、書き出さずに止まります。コミットされると、送るかを決める前にリポジトリの中で共有されてしまうためです。`init` は `{HIKYAKU_ROOT}/.gitignore` に `feedback/` を足します。

## サイクル

| コマンド | いつ使うか |
|---|---|
| `start through [<cycle>]` | サイクルを始める・再開するとき（通常は `/hikyaku:cycle` が呼ぶ）。作業サイクルの記録・ブランチの確認と作成・セッション名をまとめて行い、進められなければ理由を返す |
| `cycle new <slug>` | サイクルを作るとき（通常は `/hikyaku:cycle` が呼ぶ） |
| `cycle use <cycle>` | このチェックアウトの作業サイクルを記録するとき |
| `cycle depends <cycle> --on <依存先>` | 並行するサイクルのマージを待つと決め、サイクルの依存を記録するとき。依存先は ID・slug・ディレクトリ名で指定できる。`--remove` で外す |
| `cycle close <cycle>` | サイクルを `closed` にするとき（通常は手順が呼び、PR に入る）。ユーザーが決める事項に決定の無いものがあると止まる。`--status abandoned` で中止として記録する |
| `cycle link <cycle> --external <url>` | サイクルの GitHub issue の参照を手で記録するとき |

`start` は、冒頭で毎回行う準備（`cycle use`・`branch verify`・`session title`）を1回で済ませます。デフォルトブランチに居れば、期待する名前のブランチを作って切り替えます。切る元ではない作業ブランチに居るときは、作らずに終了コード 2 で止まり、どのブランチで作業するかをあなたに尋ねます。

## patch

| コマンド | いつ使うか |
|---|---|
| `patch start [<slug>]` | patch を始めるとき・再開するとき（通常は `/hikyaku:patch` が呼ぶ）。対象を決め、ブランチと記録を作る。切る元でも patch でもないブランチに居れば、作らずに終了コード 2 で止まる |
| `patch resolve [<slug>]` | `patch start` が決める対象だけを、書き込まずに確かめたいとき |
| `patch prune --before <YYYYMM>` | PR を作った古い月の patch の記録をまとめて消すとき |

`patch prune` が消すのは `{HIKYAKU_ROOT}/patches/` の下だけです。PR を作った記録が無いものと、いま居るブランチの patch は消さずに一覧に出します。消したあとのコミットと PR は自分で行います。

## 手順

| コマンド | いつ使うか |
|---|---|
| `step next <phase> [<cycle>]` | 次の1手を知りたいとき（スキルの転送ループが呼ぶ） |
| `step report <phase> <step> [<cycle>] --result <結果>` | 1手の結果を記録するとき。記録したあと次の1手を返す |
| `step status <phase> [<cycle>]` | 手順の一覧と、それぞれが完了・スキップ・未完了・対象外のどれかを見たいとき |
| `step feedback <phase> [<cycle>] --summary <指摘と直したこと> [--source <URL>,...]` | PR を出したあとに、レビューの指摘などで直したことを `progress.jsonl` に記録するとき。手順の現在地は変えない |
| `step restart <phase> [<cycle>] [--round <回の種類>] --reason <理由>` | 同じ作業単位で手順を最初から回し直すとき（init の移行の回など） |
| `step hook stop` | Claude Code の Stop フックとして呼ばれる。手で実行するものではない |
| `step lint` | ステップの定義と手順書の対応を確かめるとき（プラグイン自身の CI 用） |

`step next` は、作業単位の `progress.jsonl` と成果物から現在地を導き、次の1手を返します。`run` はステップを行うもので、読むべき手順書の節と報告のコマンドが付きます。`gate` はユーザーの承認を求めるもので、同意が要る理由が付きます。`stop` は進められない状態、`done` は手順を終えた状態です。

`step report` が記録できるのは、現在地のステップと、完了したステップの報告し直しだけです。成果物や完了の条件が要るステップは、満たしていなければ `done` を受け付けません。ゲートの承認は、差し戻すか、前のステップを報告し直すまで有効です。

`step hook stop` は、プラグインが Claude Code の Stop フックとして登録しているコマンドです。スキルの転送ループの途中でセッションが止まろうとしたときに、1回だけ続きを促します。最後のメッセージがユーザーへの問いで終わっていれば、引き止めません。

## ビルド

| コマンド | いつ使うか |
|---|---|
| `build input <through\|patch-…> [<cycle>] --tests <コマンド>` | ビルドを始めるとき（通常は手順が呼ぶ）。設計の「ビルド」の節から段を決め、Workflow（`hikyaku:build`）に渡す入力と、起動するエージェントの数の見込みを出す。`--resume` で、起動した入力・答え・Run ID を取り戻す。始めたビルドの控えがあるときに作り直そうとすると止まるので、`--resume` で再開するか、`--continuing` で作業ツリーの続きから始める |
| `build criteria <through\|patch-…> [<cycle>]` | 受け入れ基準ごとに何で確かめたかと、設計と違えた点・直さなかった指摘を記録し（`--record`）、漏れを確かめ（`--check`）、違えた点だけを読む（`--notes`）とき（通常は `build-worker` と手順が呼ぶ） |
| `diff facts <through\|patch-…> [<cycle>]` | テストの削除・スキップ・アサーションの変更・設定の宣言の変更を、差分から事実として並べるとき。セキュリティ専任のレビューが要るかの判定も添える。スコープの内外や、緩和かどうかは判定しない |
| `gate brief G1\|G4 through [<cycle>]` | G1・G4 でユーザーに示す中身を組み立てるとき。G1 は AI が補った受け入れ基準と、出所を確かめられないものを出す。G4 は外との境界の変更、申告に無い重い領域、運用する人の行動を変えること、尋ねていない残る危険を出す |

## 未決事項

| コマンド | いつ使うか |
|---|---|
| `ledger open <phase> [<cycle>] --type --when --who --summary` | 決めずに先へ進めること・暫定で決めたこと・受け入れたリスクを、いつ・誰が決めるかとともに残すとき |
| `ledger decide <phase> <id>[,<id>...] [<cycle>] --decision --by` | 未決事項への決定を残すとき。1つの答えで同じ決定になる事項は、ID をカンマで並べて1回で記録できる |
| `ledger object <phase> [<cycle>] --summary --basis --loses --harm --decision --input` | ゲートで、ユーザーの選択がその人自身の宣言・記録と食い違うと異を唱えたとき、異議とユーザーの決定を対で残す（ゲートの指示に呼び方が載る） |
| `ledger list [<cycle>]` | 未決事項と、期限が来た・過ぎたもの、未解決の退けを見渡したいとき。`--all` で、決まったことを答えと一緒に並べる |
| `ledger consent-list <phase> [<cycle>]` | マージの前にユーザーが決める項目を1項目3行で示すとき。全文は `--full` |
| `ledger pr-section <phase> [<cycle>]` | PR 本文に、未解決の退け・マージの前に決める事項・期限を過ぎた事項の節を貼るとき（手順は `pr body` を通して使う。中身が無ければ空） |
| `ledger show <id> [<cycle>]` | 1件の事項の前提・失うもの・決定の経緯を読みたいとき |
| `ledger premises [--changed-from <ref>]` | アプリケーションの状況の宣言を変えたとき、それを拠り所にして受け入れたリスク（未決事項の記録と、ADR・`constraints` の「受け入れたこと」の行）を見直す対象として並べる |

「いつ」に書けるのはサイクルの中の出来事（ゲートに来たとき、PR のマージの前、サイクルを閉じるとき）だけで、日付や自由文、存在しないゲートはエラーになります。書ける値は `hikyaku help ledger open` にあります。

サイクルでは、問いへの答えは `questions.md` に、同意は `step report` の `--input` に1回だけ書き、CLI が決定の記録（`decisions.jsonl`）へ写します。`ledger open` で残すのは、あとの段で決めることだけです。

害が高（害が成果物に残る）の異議は、ユーザーが選択どおりに進めるなら、何を受け入れるかをユーザーの言葉で `--accepts` に書き、拠り所にした前提を `--premises` に添えます。そのステップに片づいていない高の異議があるあいだ、ゲートの承認は受け付けられません。

期限が来たかどうかは、手順の記録（`progress.jsonl`）から導かれます。期限が来た事項と過ぎた事項は、`step next` が返す1手の注意（`notices`）と `cycle status` に、決まるまで示され続けます。

## 命名と PR

| コマンド | いつ使うか |
|---|---|
| `branch verify <phase> [<cycle>]` | 今いるブランチが規則どおりか確認するとき。デフォルトブランチを決められなければ（`baseResolved: false`）、ブランチ名が合っていても終了コード 2 で止まる |
| `pr title <phase> [<cycle>]` | PR タイトルを生成するとき |
| `pr base <phase> [<cycle>]` | PR のマージ先（`base_branch` か、デフォルトブランチ）を得るとき。`--ref` でローカルに解決できる ref を返す |
| `session title <phase> [<cycle>]` | セッション名を生成するとき |
| `pr body <phase> [<cycle>]` | PR の本文に貼る節（受け入れ基準ごとの確認・差分の事実・宣言の変更・未決事項・見直した決まり・サイクルの issue への参照）をまとめて出すとき。`--draft` で、書いておいた下書きに入れる |
| `pr create <phase> [<cycle>] --base <branch> --body-file <path>` | Draft PR を作るとき（通常は手順が呼ぶ）。同じ向きで開いている PR か、いまの HEAD を含むマージ済みの PR があれば、作らずに返す |
| `pr update-body --pr <PR> --body-file <path>` | PR の本文を丸ごと差し替えるとき |
| `pr update-body <phase> [<cycle>] --pr <PR> --facts` | PR を出したあとに直したとき、本文のうち `pr body` が出した節だけを、いまの差分で作り直すとき。人が書いた部分は残る |
| `pr ready` | 設定に従って Draft PR を公開するとき。`gh` が使えなくても止めず、代わりに行うことを示す（[トラブルシューティング](../operations/troubleshooting.md#github-の-graphql-が使えないclaude-code-のクラウドのセッションなど)） |
| `pr request-reviewers <phase> [<cycle>] --pr <PR>` | PR を作った直後に、設定のレビュアーをアサインするとき。`gh` が使えなくても止めず、代わりに依頼するレビュアーを示す |

`branch verify` は生成と検証を兼ねています。名前を生成するだけのコマンドを別に持つと、生成しただけで確認しないまま作業する余地が残るためです。

サイクルも patch も PR は1本で、ほかのブランチには積みません。`pr base` は、PR を作るときと差分を測るときの基準を同じにするための、ただ1つの導出です。

`branch verify` / `pr title` / `session title` は対象サイクルの設定でテンプレートを展開します。`[branch]` / `[pr]` / `[session]` は[サイクルごとに変えられる](../configuration/config-file.md#サイクルごとに変える)ためです。patch と init はルートの設定で展開します。

## 外部連携

| コマンド | いつ使うか |
|---|---|
| `external sync [<target>] [<cycle>]` | サイクルの issue の起票が抜けたときに起票し直すとき |
| `external ref <phase> [<cycle>]` | PR 本文に入れる、サイクルの issue への参照行を生成するとき |

## セットアップ

| コマンド | いつ使うか |
|---|---|
| `init --root <path>` | 雛形を生成するとき（通常は `/hikyaku:init` が呼ぶ） |
| `version` | プラグインのバージョンを確認するとき |
| `help [<command>]` | 引数と挙動を調べるとき |
