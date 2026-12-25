# 通し実行: 永続化と PR

## candidates

このサイクルで分かったことから、次のサイクルでも効き、コードと PR からは分からないものだけを選ぶ。すぐ直せること・1回きりのことは残さない。

- `constraints`: 別の方式に作り替えても守る決まり。外の前提（事実か仮定か・確かめた日）、受け入れたこと、再評価条件
- `decisions`: design-delta.md で「ADR」と付けた判断
- `overview`: コードから読み取れない境界と、その理由。モジュールや関数の一覧は書かない
- 手戻りの原因のうち、検査・rule・規約の1行で次を防げるもの

`decisions`・`constraints` に書くものがあれば `done`、無ければ `skipped`（`--reason "同意が要る候補なし"`）を報告する。文書はまだ書かない。

## G10

- [ ] `decisions`・`constraints` に書く文面（追加・変更・削除）と、値の `userItems`（未決の事項）に番号を付け、1件ずつ答えられる形で示す。
  値の `written` は同意の前に書いた差分なので、その中身も示す。未決の事項の答えは `ledger decide` で記録する
- [ ] 確認で済むもの（`overview` など）はここに並べず、PR に書く

## pr

- [ ] 永続ドキュメントを書く。所在は document-guide.md（`HK context through C` にも出る）。同意を得た文面と `overview` などの更新だけを、既存の形に
  合わせて書く。まだ無い文書なら次の形で作り、document-guide.md の管理とパスを埋めて `HK docs link` で索引に載せる

```markdown
## （制約の要約）                       ← constraints は1ファイルに項目を並べる
- **制約**: …
- **外の前提**:
  - …（事実|仮定。出どころ、YYYY-MM-DD 確認）
- **受け入れたこと**:
  - …（拠り所: `app.data`）             ← 拠り所は外の前提があるときだけ
- **再評価条件**: …（期日: YYYY-MM-DD）  ← 期日は決めたときだけ
```

  ADR は1判断1ファイル（`{YYYYMMDD}-{slug}.md`）。先頭の frontmatter は `status: implemented`（コードと同じ PR でマージされるため）。
  見出しに判断の要約を書き、**決定・文脈・外の前提・検討した案（壊れる量・条件つき）・推奨・採用理由・受け入れたこと・トレードオフ・再評価条件・影響範囲**を並べる
- [ ] 外部連携が有効なら `HK external sync C`。続けて `HK cycle close C && HK validate C && HK pr body through C`
- [ ] 本文の下書きを `.tmp/hikyaku-pr-through.md` に書く。`pr body` の出力は末尾にそのまま貼る

```markdown
## 何が変わるか            （使う人の言葉で数行）
## 見てほしいところ        （同意を得たこと / AI が決めたこと / 直さなかった指摘 / 運用する人がすること / 既存テストの変更。1件1行）
## 受け入れ基準ごとの確認
| 基準 | 何で確かめたか |
|---|---|
| US-1.1 | `tests/…` の「…」 |
| US-1.2 | 未達。<決定の ID>: 受け入れた理由 |
## 永続ドキュメント        （書いたものと置き場）
```

  どの基準にも1行を置き、1列目は番号だけにする。手で確かめた・確かめていないものは、そう書く。検査は `done` の報告で行われる
- [ ] 全部コミットしてから `done` を報告し、記録をコミットして push する。G10 が返ったら、同意の無い差分か未決の事項があるので従う

## publish

コミットも push もしない。何度実行しても同じ結果になる。

```bash
HK pr base through C
HK pr create through C --base <上の出力> --body-file .tmp/hikyaku-pr-through.md --json
HK pr ready through C --pr <URL> && HK pr request-reviewers through C --pr <URL>
```

`gh` が使えなければ、出力の `manual` か、ホストの GitHub のツールで行う。`done` を報告し、PR の URL・「見てほしいところ」の要点・
マージはユーザーが行うこと（マージでサイクルが閉じる）を伝えて終える。

PR への指摘は `build-worker` に直させ、`HK step feedback through C --summary "<直したこと>"` を同じコミットに入れて1回だけ push し、
`HK pr update-body through C --pr <URL> --facts` を実行する。
