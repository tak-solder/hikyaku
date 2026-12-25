# architecture-review: doc-reviewer による設計のレビュー

`doc-reviewer` を起動する（`context: architecture`）。

- [ ] 起動方法を決める

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" review resolve doc architect {cycle} --json
```

  `mode: agent` ならサブエージェントとして起動する。`mode: process` なら
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" review run doc architect {cycle} --context architecture --files <渡す情報のパスをカンマ区切りで>`
  を実行し、返った本文をレビュー結果として扱う。終了コード 1 は失敗で、指摘0件として扱わずユーザーに報告する
- [ ] 渡す情報: `design-delta.md`, `contracts.md`（あれば。そのときは `${CLAUDE_PLUGIN_ROOT}/skills/architect/references/templates.md` の
  「contracts.md」の節のパスも渡す。種類ごとに書く形と互換性で確かめることの表がある）, `codebase-survey.md`, 今回追記した ADR, `user-stories.md`
- [ ] 明確な不整合・網羅漏れは反映する（重要度が低の指摘と主観的な指摘は反映しない）。レビューは1つの回に1回だけで、
  反映したあとや G4 の差し戻しで設計をやり直しても回し直さない
- [ ] 指摘と対処は G4 の提示で使うので、このセッションに残しておく
- [ ] `done` に `--findings`（レビューが返した指摘の件数。`###` の項目の数で、確度が低い懸念も含む）と
  `--adopted`（そのうち design-delta.md・contracts.md・ADR に反映した件数）を添える。主観的として無視した指摘も `--findings` には数える
