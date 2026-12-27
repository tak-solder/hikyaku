# v3 → v4 移行ガイド

v4 では、サイクルを1つのセッションで企画から PR まで進める形に一本化しました。フェーズごとにセッションを分ける進め方（planner → architect → builder → close-cycle）と conductor は無くなり、入口は `/hikyaku:cycle` と `/hikyaku:patch` の2つです。永続ドキュメントと `cycles.md` の形は変わらないので、ファイルの移し替えは要りません。

**設計かビルドを始めているサイクルと、進行中の patch があるなら、更新する前に次の節を済ませてください。**

v2 以前から v4 へ直接は更新できません。先に v3 に更新して [v2 → v3 移行ガイド](v2-to-v3.md) の移行を終えてください。v2 以前の設定（`bp_max`・`doc_root`・`issue_backend`・Asana への投影など）や置き場（`{HIKYAKU_ROOT}/.hikyaku.config`・`bp-guide/`）が残っていると、v4 はキーごとの直し方を示さず、v3 への更新を促して止まります。

## 更新する前にすること

v4 は、v3 の経路で設計かビルドを始めたサイクルを進められません。更新する前に、v3 のまま最後（close-cycle の PR のマージ）まで終えてください。

| サイクルの状態 | すること |
|---|---|
| 企画（G1）まで終えた | そのまま更新してよい。更新したあと `/hikyaku:cycle <cycle>` で、設計から始まる |
| 企画の途中 | v3 のまま G1 まで終えるのを勧める。更新してから続けると、v3 が `planning/` に置いた記録（`planning/progress.jsonl` など）を、PR の前に消すよう求められる |
| 設計を始めた、ビルドの途中、CLOSE の前 | v3 のまま、CLOSE の PR のマージまで終える |
| conductor で進めている | conductor ブランチの PR をベースブランチへマージし、残りのビルドと CLOSE を v3 のまま終える |

v4 が「v3 の経路で始めた」とみなすのは、サイクルのディレクトリに `tasklist.md`・`build-NN/`・`design/progress.jsonl`・`return.md` のどれかがあるときです。更新してしまったあとに気づいたら、プラグインを v3 に戻して終えてください。終えられないサイクルは、`hikyaku cycle close <cycle> --status abandoned` で中止として記録し、残りを新しいサイクルで進めます。

進行中の patch は、更新する前に PR を公開するところまで終えてください。手順が変わったので、途中から続けると対応方針の合意からやり直しになります。進行中のサイクルに属す patch（`--cycle`）は、そのサイクルと一緒に v3 で終えます。

企画（G1）まで終えたサイクルを v4 で続けるときは、次の2つも確かめてください。

- 受け入れ基準の番号をバッククォートや角括弧で囲んでいる、または番号付きリストで書いていると、企画の完了が拒まれます。`- [ ] US-1.2: …` の形に直してください。
- `cycles.md` の外部列に GitHub の issue 以外の値を手で入れていると、`external sync` が issue を作りません。issue を作るなら、列を空にしてください。

## 更新したあとに設定を直す

まず `hikyaku config validate` を実行してください。直すところがまとめて示されます。

次の設定は廃止しました。残っていても止まらず、効かないことを知らせる警告だけが出ます。ルートの設定からは、次のコマンドで消せます。

```bash
hikyaku config migrate --dry-run   # 何を消すかだけ表示する
hikyaku config migrate             # 消す
```

| 廃止した設定 | 理由 |
|---|---|
| `profile` と `--profile` | 止まるのは問いと同意だけになり、選ぶものが無くなった |
| `*_gate`、`*_review`（`security_review` を除く）、`retrospective`、`validate` | 確認のゲート・中間レビュー・振り返りが無くなった |
| `[review]` の `provider`・`max_rounds`・`auto_fix`・`timeout`・モデルの指定 | レビューはサブエージェントが行う。`[review.security] triggers` だけ残る |
| `[data_integrity]` | PR が1本になり、途中のビルドだけがマージされることが無くなった |
| `[consent]`、`[app] merge_gate` | 同意は、その場で取る（`merge_gate` は事後同意の条件だった） |
| `[context] estimate_ratio`・`merge_ratio` | 上限は `limit` の1つになった |
| `[agents] cycle_scanner`、`[metrics]`、`[rules]`、`[areas]` | 使う仕組みが無くなった（`[[app.areas]]` は重い領域の宣言で、そのまま使える） |
| `[conductor]` | conductor が無くなった |
| `[pr] reviewers_skip` の `create`・`plan`・`architect`・`build`・`close`・`token-guide`・`conductor` | サイクルは `through` の1つになった |

対象はリポジトリルートの `.hikyaku.config` です。サイクルの `.hikyaku.config` に残っているものは手で消してください。環境変数 `HIKYAKU_REVIEW_PROVIDER`・`HIKYAKU_CONDUCTOR_MAX_PARALLEL` と、`.claude/settings.json` に足した `Bash(claude -p:*)` の許可も、ほかで使っていなければ消せます。

`[context] limit` は意味が変わりました。メインのセッションの上限ではなく、ビルド1つを受け持つサブエージェントの文脈の上限です（[`[context]`](../configuration/config-file.md#context)）。値を変えていたなら、見直してください。

同じテーブルを2回書いた設定ファイルは読み込めません。`hikyaku config validate` が示す行を見て、1つにまとめてください。

`{HIKYAKU_ROOT}/token-guide/` は使われなくなりました。消して構いません。

## Workflow の起動を許可する

ビルドは、プラグインに同梱した Workflow `hikyaku:build` が進めます。初めて起動するときに Claude Code が許可を求めるので、尋ねられないようにするなら、`.claude/settings.json` に足してください。

```json
{
  "permissions": {
    "allow": ["Workflow(hikyaku:build)"]
  }
}
```

Workflow を使えない環境（`disableWorkflows` を設定しているなど）では、同じ順序を Agent ツールで進めるので、対応は要りません。どちらで動いたかは PR の本文に載ります。

## 進め方の変化

`/hikyaku:cycle` にチケットを渡すと、同じセッションが企画から PR まで進み、PR は1本だけです。止まるのは、あなたへの問いと、同意が要る回（G1・G4・G10）だけです。技術だけの選択は AI が推奨で進め、確かめることは PR の本文に並びます（[サイクル](../workflow/cycle.md)）。

| v3 でしていたこと | v4 では |
|---|---|
| `/hikyaku:planner`・`/hikyaku:create-cycle` で始める | `/hikyaku:cycle <チケット>` |
| `/hikyaku:navigator` で続きを探す | サイクルのブランチに切り替えて `/hikyaku:cycle <cycle>` で続きから再開する。進行中のサイクルは、マージされるまでデフォルトブランチの `cycle list` には出ない（[複数サイクルの並行運用](../operations/multi-cycle.md)） |
| `/hikyaku:architect`・`/hikyaku:builder`・`/hikyaku:close-cycle` をフェーズごとに開く | 同じセッションが続けて進める |
| プロファイルで承認とレビューの量を選ぶ | 選ばない。止まるのは問いと同意だけ |
| ビルドごとに PR を作り、別々にマージする | PR は1本。大きな変更は設計のときにビルドに分け、サブエージェントが受け持つ |
| ビルドを別々のセッションで並行に進める | 触るファイルが重ならないビルドを、Workflow が並行に進める |
| スパイクのサイクルを分ける | 設計の段の中で、サブエージェントが一時コピーの中で実験する（[実測が要る設計](../workflow/cycle.md#実測が要る設計)） |
| 事後同意で、上限を超えるリスクをマージの前にまとめて同意する | その場で同意する |
| 進行中のサイクルの QA を `/hikyaku:patch --cycle` で受ける | サイクルの PR への指摘として、PR を作ったセッションで直す（[PR への指摘](../workflow/cycle.md#pr-への指摘)） |
| CLOSE のセッションで永続ドキュメントを書き、別の PR にする | コードと同じ PR に書く。`decisions`・`constraints` は G10 で同意してから。サイクルもその PR の中で `closed` になり、マージで閉じる |
| 振り返りと `/hikyaku:token-guide` で見積もりを校正する | 無くなった。ビルドの大きさの見込みは AI が設計のときに出す |
| コードとセキュリティのレビューを Codex に任せる | 無くなった。レビューはサブエージェントが行う |
| conductor に ARCHITECT から最後のビルドまでを任せる | `/hikyaku:cycle` が PR まで進める |

1つのセッションでは進めにくい大きさのサイクルは、チケットを分けて、順にサイクルを回してください。ビルド1つがサブエージェント1体に収まらないときは、設計のときにビルドを分け直すよう求められます。

役に立たなかった rule や規約は、サイクルと patch の永続化のときに、足すのと同じ PR で消します。Hikyaku の手順そのものへの改善の提案は、PR の本文の「Hikyaku への報告」に並びます。

## 無くなったコマンド

CLI を自分のスクリプトから呼んでいる場合は、次のものが無くなったことに注意してください。

- `next`、`tasklist`、`review`、`spike record`、`promotions`、`tokens`、`rules candidates`、`areas dormant`、`conductor`
- `pr title`（タイトルは `pr create` が付ける）、`session title`（セッション名は `start through`・`patch start` が返す）、`external ref`（参照の行は `pr body` が入れる）、`revisits`（期日の過ぎた・近い再評価条件は `start through` が示す）
- `ledger conductor-answer`・`ledger answers`・`ledger return-draft`、`ledger object --defer`
- `ledger consent-list`（事後同意の一覧）、`ledger pr-section`・`ledger premises`（同じ節は `pr body` が PR の本文に並べる。宣言の変更と見直しの対象は `validate --base <ref>` でも見られる）、`ledger show`（`ledger list --all` か `decisions.jsonl` を読む）
- `ledger open` の `--type risk|objection|provisional`・`--who ai:<フェーズ>`・`--when phase:<フェーズ>`・`--when` の `@<作業単位>`・`--premises`・`--loses`・`--harm`・`--ask`、`ledger decide` の `--by ai:<フェーズ>`・`--reason`。記録できるのはユーザーが決める未決の事項だけで、決定にはユーザーの答え（`--input`）が要る。リスクの受け入れは `questions.md` の問いに失うものを書いてその場で答えてもらい、異議は `ledger object` で記録する
- `gate brief G8`、`step report` の `--loses`・`--findings`・`--adopted`、`step next` などの `--skill`
- `start plan|architect|build-NN|close`（`start through` だけになった）、`cycle new` の `--profile`・`--spike`、`patch start` の `--cycle`
- `pr ready` の `--for-merge`、グローバルオプションの `--profile`・`--cwd`（`--cwd` の代わりに、対象のディレクトリに移ってから実行する）
- `docs scaffold`、`patch resolve`（同じ値は `patch start --dry-run` が返す）、`diff facts`・`pr body`・`pr update-body`・`docs review`・`build input` の `--no-fetch`

どのコマンドも、知らないオプションと余分な位置引数を受け付けなくなりました。以前は黙って無視されていた打ち間違いは、エラーで止まります。

フェーズを取るコマンドに渡せるのは、`through`（サイクル）・`patch-YYYYMM-slug`・`init` だけです。
