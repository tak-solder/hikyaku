# build-split: ビルド分割（build-manager）

ビルド分割の承認は build-manager の G6 だけで取る。build-manager は `--dry-run` で差分を提示し、
承認後に初めて書き込むので、拒否されても外部に何も残らない。

- [ ] 設計に基づいてビルドの論理的な単位（タイトル・スコープ・依存関係）を整理する
  - 各ビルドをマージした時点で本番データを壊さないことを、分割の前提にする（SKILL.md の「守る原則」）
- [ ] `/hikyaku:build-manager {cycle}` を呼び出す
  - 伝える情報: 各ビルドのタイトル・スコープ・依存関係・参照すべき設計ドキュメント・
    contracts.md の移行の段階
  - 参照すべき設計ドキュメントは、ビルドごとに、永続ドキュメント（`overview` / `decisions` /
    `constraints`）と contracts.md のどの節がそのビルドに効くかまで伝える。builder は全文を読まず、issue.md が指す節だけを
    読む。全文を読んで設計したあなたが選ばないと、builder は制約を知らないまま実装する
  - build-manager が予測ピークの見積もり、tasklist の更新、issue.md の作成、承認（G6）までを行う
- [ ] 値 `round` に応じて、build-manager に伝える操作を変える
  - `return`（差し戻しからの再設計）: 影響を受けるビルドは、追加よりも更新で扱う。差し戻し元の issue.md・予測ピーク・
    依存を改める。他のビルドに波及する場合はそれも更新する
  - `add`（指摘からの追加設計）: 指摘に対応するビルドを追加する。既存のビルドは完了しているので更新しない。
    issue.md の「やること」に、対応する指摘（PR のコメントの URL があればそれも）を書く
- [ ] 戻ったら、build-manager が伝えた内容に応じて対応する
  - ビルドを書き込んで戻った（G6 でのビルド分割へのフィードバックは build-manager の中で反映済み） → adr・design-delta で
    ビルドの分割まで記録を待たせた暫定の判断があれば、ここで `ledger open architect` で記録してから `done` を報告する
  - 設計へのフィードバックで、書き込まずに戻った → `done` を報告せずに設計へ戻る。案の選び直しや新しい判断が
    要るなら `questions`、文書の直しだけなら直して `design-delta` を `done` で報告し直し、`step next` に従う。追加設計で `design-change` をスキップしていたら、
    `design-change` を `done` で報告し直す。既存のビルドだけで完了の条件を満たしていても、`done` で先へ進めない
