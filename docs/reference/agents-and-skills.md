# 内部スキルとエージェント

ユーザーが直接呼び出すものではなく、各フェーズのスキルが自動的に呼び出します。プロファイルで「レビューを省く」「実行コストを節約する」と言うとき、実際に増減するのがここです。

## 内部スキル

内部スキルは呼び出し元と同じセッションで動きます（コンテキストを共有します）。

### build-manager

予測ピークの成分の見積もりと分割単位の判断、`issue.md` の作成、レビュー、承認を行います。成分の合計と判定（`hikyaku tokens estimate`）、`tasklist.md` の行の更新・依存グラフの再生成・循環依存の検証はスクリプトの担当です。

architect のビルド分割ステップと、builder の実装中にスコープが変わったときに呼ばれます。書き込み前に `tasklist_review` が有効なら `doc-reviewer`（`context: tasklist`）を起動し、予測ピークの成分の乖離やスコープの重複を確認します。承認（G6）はどのプロファイルでも省略されません。

### retrospective

セッションの経験から、次の2つを取り出して記録します。

| 節 | 何か | close-cycle の扱い |
|---|---|---|
| 永続化すること | 以後に効く知見のうち、重要度と置き場の基準を満たすもの | 重複を束ね、置き場ごとに反映する |
| 役に立たなかった記述 | 読み込まれた記述のうち、古い・自明・無関係だったもの | 削除・置き換え・glob の見直しを提案する |

どちらも1件1行で、`handoff.md` の「永続化すること」と同じ形で書きます。形が決まっているので、`hikyaku promotions` がサイクル全体の分を集められます。重要度が低の知見は書きません。重要度と置き場の考え方は [知見の置き場](../configuration/persistence.md) にあります。

Hikyaku の手順そのものに穴があると思える場合も、このリポジトリで埋めるなら `{HIKYAKU_ROOT}/instructions.md` 宛てに書きます。Hikyaku 自体の不具合と思われるものは報告として記録され、close の PR の本文に並びます。

実装フェーズ（`build-{NN}`）では、これに加えて予測ピークと実測を記録します。architect 段階・builder 段階の予測と、`hikyaku tokens session` で実測したセッションのコンテキスト（ピーク・開始時の固定分・呼び出し回数・コンパクション回数・モデル・ホスト・Hikyaku の版）、`hikyaku tokens history build-NN` が PR の base から数えた差分（新規ファイル数・追加行数とその実装とテストの内訳）を並べ、1セッションで完結したかと、乖離の要因を成分ごとに残します。永続化の候補ではなく、事実の記録です。この節の形は固定で、`hikyaku tokens history` が読みます。close-cycle はこの記録から見積もりのガイドの見直しが必要かを判定し、`/hikyaku:token-guide` がガイドを補正する素材にします。

実装フェーズでは、G8 の提示・実装開始前・レビュー前の区切りで測ったコンテキスト（`progress.jsonl` の記録）も確かめます。上限を超える見込みのまま継続した区切りがあれば、どこで膨らんだかを乖離の要因に書きます。値そのものは `retrospective.md` に書き写さず、`hikyaku tokens history` が `progress.jsonl` から読みます。

各フェーズの末尾で呼ばれます。`economy` では `skip`、それ以外は `auto` です。呼び出し元の手順が `call` で振り返りを返し、retrospective は `hikyaku step next <phase> <cycle> --skill retrospective` で自分の手順を進めます。記録は呼び出し元と同じ `progress.jsonl` に入ります。`prompt` で実施しないと答えた場合は、残りの手順は対象外になってすぐに呼び出し元へ戻ります。PR レビュー対応で振り返るときは、builder が `hikyaku step restart` で区切ってから呼ぶので、既存の `retrospective.md` へ追記する形で手順が最初から回ります。

## エージェント

エージェントは別コンテキストで動き、結果だけを本セッションに返します。探索や洗い出しの過程で本セッションのコンテキストを消費しないための委任です。

| エージェント | 呼ぶ側 | 役割 |
|---|---|---|
| `cycle-scanner` | architect | 走行中の他サイクルの設計差分を読み、重複を報告する（既定は軽量モデル。`[agents] cycle_scanner` で変えられる） |
| `code-explorer` | planner（通し実行）/ architect / patch | 既存コード調査。通し実行には結論と、チケットと食い違うこと・尋ねるべきことだけを返す。`overview` が渡されると差分調査に切り替わる。patch では項目ごとの現状を調べる |
| `code-architect` | architect | 指定観点（Minimal / Clean / Pragmatic など）の単一設計案を返す |
| `doc-reviewer` | planner / architect / build-manager / builder | 中間成果物の整合性・網羅性・曖昧さを証拠ベースで報告する |
| `implementer` | builder | plan.md の「実装の単位」1つ分のコードとテストを書き、変えたファイルと計画との違いだけを返す |
| `build-worker` | Workflow（通し実行） | ビルド1つ分のコードとテストを書き、変えたファイル・違えた点・確かめていない点だけを返す |
| `build-checker` | Workflow（通し実行） | コミット・全体のテスト・差分の判定のコマンドを実行し、結果だけを返す。CLAUDE.md は読み込まない |
| `change-reviewer` | Workflow（通し実行） | 作った本人ではない立場から、合意との突き合わせ・正しさ・テストの効き目・セキュリティを1回で見る |
| `security-reviewer` | Workflow（通し実行） | セキュリティに関わる差分だけ、`change-reviewer` と並行に1回、セキュリティに絞って見る |
| `doc-triager` | init（移行の回） | 既存の文書を項目ごとに読み、コードと突き合わせて、重要度と置き場を判定する |

通し実行の4体は、定義の `effort` で思考の量を決めています（`build-worker` は medium、`build-checker` は low、2つのレビュアーは high）。`CLAUDE_CODE_EFFORT_LEVEL` を設定していれば、そちらが優先されます。モデルは指定しないので、`CLAUDE_CODE_SUBAGENT_MODEL` か、無ければメインと同じモデルで動きます。

これらを起動する順序は `workflows/build.js`（Workflow `hikyaku:build`）が決めます。`effort` は起動のときにも同じ値を渡します。

`doc-reviewer` は plan のレビューで、`issue.md` が指す節に加えて `decisions` / `constraints` / `conventions` の見出しの一覧を見て、効きそうな節だけを読みます。builder は `issue.md` が指す節しか読まないので、architect の選び漏れや、選んだあとに他サイクルが足した記述を拾えるのはここだけです。

フェーズごとの経路では、`code-explorer` が返す Key Files は本セッション自身が読みます。要約だけで設計を進めると、規約やインターフェースの解像度が落ちるためです。通し実行では結論だけを受け取ります。メインのセッションが PR まで続き、読んだコードを往復のたびに読み直すことになるためで、規約やインターフェースは、実装する `build-worker` が自分でコードを読んで合わせます。

`doc-reviewer` は渡された context（`user-stories` / `architecture` / `tasklist` / `plan` / `agreement`）に応じて観点を切り替えます。architecture と plan ではセキュリティ設計の考慮漏れも見ます。tasklist は予測ピークの見積もりの妥当性と分割の網羅性が対象で、tasklist.md・issue.md がまだファイルに書き込まれていない段階でレビューするため、build-manager が内容をプロンプトへ直接渡します。plan は、plan.md と test-spec.md がそろったところで2つをまとめて1回見ます。受け入れ基準の網羅とスコープ逸脱に加えて、plan.md に書かれた予測ピークの成分の妥当性も見ます（tasklist は issue.md のスコープ記述から、plan は実装計画から、それぞれ内訳表の成分と根拠が記述と合っているかを見ます。合計と判定はコマンドが行うので対象外です）。test-spec.md については、受け入れ基準ごとに確かめることの漏れと、解釈の印の漏れを見ます。

`agreement` は builder の検証の後・コードレビューの前に、どのプロファイルでも入ります。`hikyaku diff facts` が差分から並べた事実（テストの削除・スキップ・アサーションの変更・設定の宣言の変更・合意の文書の書き換え）を、issue.md・test-spec.md・plan.md の「マージ時点のデータ安全」と突き合わせ、合意に無い変更・スコープ外の変更・データ安全の不備を指摘します。スクリプトは判定をしないので、緩和かどうか、スコープの内か外かを決めるのはこのレビューです。作った本人の builder は、指摘を直すか理由を返すだけです。

`doc-reviewer` は `[review.doc]` で `codex` を選んだときだけ、定義の本文を指示文にして `codex exec` で起動されます（[.hikyaku.config](../configuration/config-file.md#review)）。

## コードとセキュリティのレビュー

builder と patch のコードレビューとセキュリティレビューは、Hikyaku のエージェントではなく、Claude Code か Codex に組み込みのレビュー機能が行います。どちらで行うかは `[review]` の `provider` で決まります。起動は `hikyaku review run` が受け持ち、2つのレビューは並列に動いて、指摘は呼び出したスキル（builder か patch）が統合します。同じ箇所への重複は1件に束ねられ、セキュリティの指摘が優先されます。

| レビュー | Claude | Codex |
|---|---|---|
| コード | `/code-review` | `codex exec review --base` |
| セキュリティ | `/security-review`。スタックしたビルドなどでは観点の指示文 | 観点の指示文を渡した `codex exec review` |

セキュリティの観点の指示文は `skills/builder/references/security-review.md` にあります。組み込みのレビュー機能には指示文を渡せないので、plan.md や合意のスコープから外れていないかは、その前の `doc-reviewer`（`context: agreement`）が確かめます。

## プロファイルとの対応

| エージェント・レビュー | express | economy | standard | thorough |
|---|---|---|---|---|
| `cycle-scanner` | 他サイクルがあれば起動 | 同左 | 同左 | 同左 |
| `code-explorer` | 既存コードがあれば起動 | 同左 | 同左 | 同左 |
| `code-architect` | 案ごとにコードを辿る必要がある判断で起動 | 同左 | 同左 | 同左 |
| `doc-reviewer`（中間成果物） | ✓ | ✗ | ✓ | ✓ |
| `doc-reviewer`（`agreement`） | ✓ | ✓ | ✓ | ✓ |
| `implementer` | 実装の単位ごとに起動（小さなビルドを除く） | 同左 | 同左 | 同左 |
| `doc-triager` | 移行の回で起動 | 同左 | 同左 | 同左 |
| コードレビュー | ✓ | ✓ | ✓ | ✓ |
| セキュリティレビュー | 推奨時のみ確認 | 推奨時のみ確認 | 推奨時のみ確認 | 常に起動 |
| `retrospective`（内部スキル） | auto | skip | auto | auto |

economy が省くのは中間成果物の `doc-reviewer` と `retrospective` です。合意との突き合わせ（`agreement`）は、問題を黙って変えていないかを確かめるものなので、economy でも省きません。調査系（`cycle-scanner` / `code-explorer` / `code-architect`）は成果物の生成に必要なので、どのプロファイルでも起動します。express が承認を省いても品質が落ちないのは、`doc-reviewer` が全フェーズで動いているからです。

## 定義の場所

エージェントの定義は `agents/{name}.md`、内部スキルは `skills/{name}/SKILL.md` にあります。出力フォーマットや判定基準を確認したい場合はそちらを参照してください。
