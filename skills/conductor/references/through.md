# 通し実行（設計から PR まで）

あなたのセッションが、設計・ゲートと同意・ビルドの依頼・永続化・PR までを続けて行う。子の `claude -p` も、フェーズごとの PR も使わない。
読む手順書はこの1ファイルだけで、architect・builder・close-cycle の SKILL.md と steps は読まない。

以下の `HK` は `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts"`（シェルでは変数が空なので、directive の報告のコマンドの先頭にあるパスを使う）、
`C` はサイクルのディレクトリ名。`skills/` で始まるパスはプラグインの中、`through/`・`planning/` はサイクルのディレクトリの中。

## 進め方

- **コードを書かず、コードと差分の全文を読まない。** 書くのも直すのも `build-worker`、読んで確かめるのは `change-reviewer`。
  あなたは事実（`diff facts`・テストの結果）と報告で判断する。あなたが読んだものは、往復のたびに最後まで読み直される
- **往復を減らす。** 結果を待たずに打てるツールは1回の応答にまとめる。続けて打つコマンドは `&&` でつなぐ。報告はステップの終わりに1回だけ。
  ファイルは1回で書き上げ、書いた直後に読み直さない
- 止まるのは、ユーザーに尋ねることがあるときとゲートだけ。確認だけのことは止まらずに進め、PR の「見てほしいところ」に並べる
- 問いは、選択肢ごとの欠点と推奨を付け、画面・業務・手間の言葉で、1回にまとめて尋ねる。範囲を削る・先送りする案には「今回やり切る」案を並べる
- ユーザーが決めたこと（推奨と違う選択・受け入れたリスク・要件の変更）は記録する。`open` の出力の ID を `decide` に渡す

```bash
HK ledger open through C --type question|risk --who user --when now --summary "<何を決めるか>" [--loses "<失うもの>"]
HK ledger decide through <ID>[,<ID>…] C --decision decided|consented --by user --input "<ユーザーの答え>"
```

- 始め・再開: `HK start through C && HK step next through C`。`stop` なら理由を1行で伝え、フェーズごとの経路を案内して終える。
  `continue` なら「通し実行で進めます（1セッション・PR 1本。同意が要ることと問いだけで止まります）」と注意の行を1行ずつ伝えて続ける。
  ブランチを尋ねるよう出たら、示された選択肢でユーザーに尋ねる

## design

- [ ] `HK context through C` の候補のうち、変更に関わる節だけを読む。user-stories.md はこのセッションで読んでいなければ読む。
  既存コードは、触れるファイルの在処と先例が分かるところまで見る。広く辿る必要があれば `code-explorer` 1体に問いを渡し、結論だけを受け取る。
  並行サイクルがあれば、その `design/design-delta.md`・`through/design-delta.md` と重なるかも見る
- [ ] 分岐する判断（案ごとに失うものが違い、あとから安く変えられない）だけ、2案以上を「壊れる量・条件」と `constraints` の想定の量を並べて比べる。
  想定の量が無ければ推測せずに尋ねる。外部のライブラリの既定の挙動に依る推奨は、動かして確かめる。
  ユーザーに見える違い・費用・データ・運用の手間が変わる選択は尋ね、ほかは推奨で決めて理由を残す
- [ ] `through/design-delta.md` を書く（短く。コードと、永続ドキュメントにあることは写さない）。触れるパスはバッククォートで書く
  （境界・重い領域・並行サイクルとの照合がここを読む）

```markdown
# 設計差分
## このサイクルで作るもの
## 決めたこと        （判断・退けた案・理由・壊れる量と条件。ADR にするものに印）
## 運用する人の行動を変えること   （いつ・誰が・何を・しないと何が起きるか。1件1行。無ければ「なし」）
## 永続ドキュメントの更新予定
## ビルド            （1つなら省く。並行に進められるときか、1体に収まらないときだけ分け、触るファイルを重ねない）
```

- [ ] 外との契約（API・DB・保存形式・設定・CLI）を変えるなら `through/contracts.md` に形・互換性・移行の段階を書く
  （書き方は `skills/architect/references/templates.md` の「contracts.md」だけを読む）
- [ ] コミットして `done` を報告する。`--peak` は、いちばん大きいビルドを1体のサブエージェントが作るときの文脈の見込み。
  `--harm` は比べた案のうち最も重い害（高: 害が成果物に残る / 中: 直せる手間）、`--paths` は触れるパスの glob

## fit

設計して分かった、通し実行を続けられない条件。値の `overPeak` か `overlapping` にある。

- `overPeak`: 並行に進められるビルドに分けて収まるなら、設計を直して `design` を `done` で報告し直す。収まらなければ `skipped`
- `overlapping`: 重なりをユーザーに示し、このまま進める（`done`）か、フェーズごとの経路で相手に合わせる（`skipped`）かを尋ねる

`skipped` のあとは手順が止まる。メッセージの案内どおりに、企画の PR と次のコマンドをユーザーに伝えて終える。

## G4

`HK gate brief G4 through C` の出力を要約せずに示し、directive の「承認: 同意」の理由を冒頭に書いて、決めたことの推奨と失うものを添えて尋ねる。
差し戻されたら design-delta.md を直して提示し直す。

## build

- [ ] ビルド1つにつき `build-worker` を1体起動する。並行に進められるビルドは1回のメッセージで同時に起動する。渡すのはポインタだけ:
  `planning/user-stories.md`（分けたときは担当の基準の番号）、`through/design-delta.md`、`through/contracts.md`、関わる `constraints`・規約の節、
  テストのコマンド、（分けたとき）触ってよいファイル
- [ ] 報告を受けたら `HK diff facts through C` を実行し、`change-reviewer` を**1体**起動する。渡すのは、user-stories.md・design-delta.md・contracts.md の
  パス、`diff facts` の出力、差分の基準（出力の基準のコミット）、worker が報告した「違えた点」
- [ ] 重要度が高・中の指摘は、同じ `build-worker` に続きとして返す（`SendMessage`。使えなければ指摘とポインタを渡して起動し直す）。
  低は直さずに PR に並べる。**2回目のレビューは、直したあとにも高が残る疑いがあるときだけ**、高の指摘の箇所に絞って行う
- [ ] 検証: 全体のテスト（と型検査・lint）を自分で1回だけ実行し、出力は末尾だけを見る。`diff facts` をもう一度実行し、テストの削除・スキップ・
  期待値の変更が、基準か設計に根拠のあるものかを確かめる。根拠の無いものは戻す
- [ ] 満たせない基準・根拠の無いテストの変更・スコープの変更は、黙って通さない。試したこと・選択肢と失うもの・推奨を示してユーザーに尋ね、
  決定を記録する（基準の未達は `--type risk --loses`）。同じ失敗への修正が2回続いて通らないときも同じ
- [ ] コミットして `done` を報告する

## candidates

このサイクルで分かったことから、次のサイクルでも効くものだけを選ぶ（すぐ直せる・コードを読めば分かるものは残さない）。

- `constraints`: 外の前提（事実か仮定か・確かめた日）、受け入れたこと、再評価条件（`（期日: YYYY-MM-DD）`）、別の方式に作り替えても守る決まり
- `decisions`（ADR）: design-delta.md で印を付けた判断。`overview`: 責務・境界・データの流れの変化
- 会話の中で受けた指摘や、手戻りの原因になったことのうち、規約・rule・検査にすれば次を防げるもの

`decisions`・`constraints` に書くものが1件でもあれば `done`、無ければ `--reason "同意が要る候補なし"` で `skipped` を報告する。文書はまだ書かない。

## G10

`decisions`・`constraints` に書く内容（追加・変更・削除を、書く文面のまま）と、値の `userItems`（未決の事項）を番号を付けて並べ、
1件ずつ答えられる形で尋ねる。`written` に項目があれば、同意の前に書いた差分なので、その内容も示す。未決の事項は答えを `ledger decide` で記録する。
overview などの確認で済むものは、ここでは並べずに PR に書く。

## pr

1回の応答にできるだけまとめる。

- [ ] 永続ドキュメントを書く。所在は `context` の出力（document-guide.md）。同意を得た `decisions`・`constraints` と、`overview` などの現実の更新だけ。
  コードと同じ PR でマージされるので、ADR は `status: implemented` で書く。形は既存の文書に合わせ、新しく作るなら
  `skills/architect/references/templates.md` の「ADR」か `skills/close-cycle/references/constraints-template.md` を読む
- [ ] `HK cycle close C --dry-run && HK cycle close C && HK validate C`。外部連携が有効なら、先に `HK external sync C`
- [ ] `HK pr body through C` を実行し、本文の下書きを `.tmp/hikyaku-pr-through.md` に書く。`pr body` の出力は末尾にそのまま貼る

```markdown
## 何が変わるか          （使う人の言葉で数行）
## 見てほしいところ      （同意を得たこと、AI が推奨で決めたこと、直さなかった指摘、運用する人がすること、既存テストの変更。1件1行）
## 受け入れ基準ごとの確認
| 基準 | 何で確かめたか |
|---|---|
| US-1.1 | `tests/…` の「…」 |
| US-1.2 | 未達。<決定の ID>: ユーザーが受け入れた理由 |
## 永続ドキュメント      （書いたものと、置き場）
```

  表の1列目は基準の番号だけ。どの基準にも行を置く。手で確かめたもの・確かめていないものは、そう書く
- [ ] すべてコミットしてから `done` を報告し、progress.jsonl をコミットして push する。値 `declarationChanged` が true なら、見直す受け入れを PR で示す

G10 が現れたら、同意の無い `decisions`・`constraints` の差分か、未決の事項がある。G10 に従う。

## publish

コミットも push もしない。何度実行しても同じ結果になる。

```bash
BASE=$(HK pr base through C)   # 出力からブランチ名を取る
HK pr create through C --base "$BASE" --body-file .tmp/hikyaku-pr-through.md --json
HK pr ready through C --pr <URL> && HK pr request-reviewers through C --pr <URL>
```

`gh` が使えなければ、出力の `manual` か、ホストの GitHub のツールで代わりに行う。`done` を報告し、PR の URL、「見てほしいところ」の要点、
マージはユーザーが行うこと（サイクルはこの PR のマージで閉じる）を伝えて終える。

PR を出したあとの指摘は、`build-worker` に直させ、`HK step feedback through C --summary "<直したこと>"` を同じコミットに入れて1回だけ push し、
`HK pr update-body through C --pr <URL> --facts` で事実の節を作り直す。
