# plan-review: doc-reviewer による plan.md と test-spec.md のレビュー

`doc-reviewer` で plan.md と test-spec.md を1回でレビューする（`--context plan`）。起動方法は SKILL.md の「doc-reviewer の起動」。

- [ ] 渡す情報はパスと節の名前にする。本文をプロンプトに写さない
  - レビュー対象: `plan.md`, `test-spec.md`（スキップしたなら無し）, `issue.md`
  - 節だけ読ませるもの: `issue.md` の「参照する設計ドキュメント」が指す節（design-delta.md・contracts.md・永続ドキュメント）、
    依存ビルドの `handoff.md` の「後続ビルドが前提にすること」
  - 見出しの一覧だけを見させるもの: `decisions` / `constraints` / `conventions` のパス（`docs list` で引く）。
    指されていない節に効きそうなものがあれば、その節だけを読ませる
- [ ] 指されていない節に基づく指摘なら、その節を読んで plan.md を直す。あなたは指された節しか読んでいないので、
  この指摘が選び漏れを拾う唯一の機会
- [ ] 高と中の指摘だけを反映する。低は反映しない
- [ ] 見積もりの乖離の指摘は `tokens estimate` を再実行して反映する。見積もり直したら、報告の `--peak` に添える
- [ ] `done` に `--findings`（レビューが返した指摘の件数。`###` の項目の数で、確度が低い懸念も含む）と
  `--adopted`（そのうち反映した件数）を添える。反映しなかった指摘も `--findings` には数える
