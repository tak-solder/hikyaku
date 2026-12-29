# 永続化と PR

## candidates

次のサイクルでも効き、コードと PR からは分からないものを選ぶ。すぐ直せることと1回きりのことは残さない。

- `constraints`: 別の方式に作り替えても守る決まり。外の前提（事実か仮定か・確かめた日）、受け入れたこと、再評価条件
- `decisions`: design-delta.md で行頭に `ADR:` と付けた判断
- `overview`: コードから読み取れない境界と、その理由。モジュールや関数の一覧は書かない
- 手戻りの原因のうち、検査・rule・規約の1行で次を防げるもの

消すものも選ぶ。読み込まれた rule・`conventions` のうち、古い・自明・無関係だったものは、消すか glob を狭める（害が成果物に残る基準は、
古いと確かめたものだけ）。

Hikyaku の手順の穴で、どのリポジトリにも当てはまるものは、PR の「Hikyaku への報告」に `- [ ] [高|中|低] <どの手順で何が起きるか>（発生した版: <HK version>）` で書く。
固有名・コード・データは書かない。行だけを書けば、`pr body --draft` が、起票のリンクを添えて issue に貼れる形にまとめる。

今回の変更で古くなりうる既存の決まりを、`HK docs review through C` が並べる。いまも合っているかを1件ずつ見て、
出力の示す形で `--record` に渡す（PR に並ぶ）。

- 置き換える: 決定の文面そのものが変わった。ADR は `superseded` にして新しく起こす（数字だけを直して、古い決定を残さない）
- 直す: 決定は同じで、前提・受け入れたこと・再評価条件が変わった。再評価条件に当たったなら、見直した結論と次の条件を書く

`decisions`・`constraints` に書くもの（上で直す・置き換えると決めたものを含む）があれば `done`、無ければ `skipped`（`--reason "同意が要る候補なし"`）を報告する。書くのは同意のあとの `pr`。

## G10

`decisions`・`constraints` に書く文面（追加・変更・削除）と、値の `userItems`（未決の事項）に番号を付け、1件ずつ答えられる形で示す。
値の `written` は同意の前に書いてしまった差分なので、その中身も示す。未決の事項の答えは `HK ledger decide through <ID> C --decision decided|consented --by user --input "<答え>"` で記録する。
`overview` などの確認で済むものは、ここではなく PR に書く。

## pr

`cycle close` と検査が前の結果を読むので、この順に行う。

1. 永続ドキュメントを書く。所在は document-guide.md（`HK context through C` にも出る）。同意を得た文面と `overview` などの更新を、既存の形に合わせる。
   まだ無い文書は下の形で作り、document-guide.md の管理とパスを埋めて `HK docs link` で索引に載せる
2. directive の「使うコマンド」に `external sync` があれば、それを先に。続けて `HK cycle close C && HK validate C`
3. 本文の下書きを `.tmp/hikyaku-pr-through.md` に書き、`HK pr body through C --draft` で、基準ごとの確認の表と差分の事実を入れる
4. 全部コミットしてから `done` を報告し、記録をコミットして push する。自分で書いた文書の差分は、全文を出さず `git diff --stat` で足りる

`constraints` の項目（1ファイルに並べる。`premises` の検査が行の形を読む）:

```markdown
## （制約の要約）
- **制約**: …
- **外の前提**:
  - …（事実|仮定。出どころ、YYYY-MM-DD 確認）
- **受け入れたこと**:
  - …（拠り所: `app.data`）             ← 拠り所は外の前提があるときだけ
- **再評価条件**: …（期日: YYYY-MM-DD）  ← 期日は決めたときだけ
```

ADR は1判断1ファイル（`{YYYYMMDD}-{slug}.md`）。frontmatter は `status: implemented`（コードと同じ PR でマージされるため）。見出しに判断の要約、本文に
**決定・文脈・外の前提・検討した案（壊れる量・条件つき）・推奨・採用理由・受け入れたこと・トレードオフ・再評価条件・影響範囲**。

PR の本文:

```markdown
## 何が変わるか （使う人の言葉で数行）
## 見てほしいところ （同意を得たこと / AI が決めたこと / 直さなかった指摘 / 運用する人がすること / 既存テストの変更。1件1行）
## 永続ドキュメント （書いたもの・消したものと置き場）
## Hikyaku への報告 （あるときだけ）
ビルドの実行: Workflow（エージェント 4 体） | Agent ツール（Workflow を使えなかった理由）
```

「見てほしいところ」には、`pr body` が出した「確かめていない基準」も入れる。表の行を直すなら、`HK build criteria through C --record` に `US-1.1: …` の行を渡して
`--draft` をやり直す。`done` の報告で、どの基準にも行があること、`未達` の行に決定の番号（`Q14` か ID）があること、「ビルドの実行:」の行、見直すと決めた文書が変わっていることが検査される。

## publish

このステップの記録はコミットされないので、ここではコミットも push もしない。

```bash
HK pr create through C --body-file .tmp/hikyaku-pr-through.md --json
HK pr ready through C --pr <URL> && HK pr request-reviewers through C --pr <URL>
```

`gh` が使えなければ、出力の `manual` か、ホストの GitHub のツールで行う。`done` を報告し、PR の URL・「見てほしいところ」の要点・
マージはユーザーが行うこと（マージでサイクルが閉じる）を伝えて終える。

PR への指摘は、小さければ自分で、大きければ `build-worker` で直し、直しと `HK step feedback through C --summary "<直したこと>"` の記録を同じコミットに入れて push し、
`HK pr update-body through C --pr <URL> --facts` で事実の節を作り直す。
