# close: サイクルの終了

- [ ] サイクルを closed にする

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle close {cycle} \
  --summary "{一行要約}"
```

中止する場合（セッションの準備で、未完了のまま締めるとユーザーが答えた場合）は
`--status abandoned` を付ける。

ユーザーが決める事項に決定の無いものがあると、`cycle close` は止まる（いつ が `merge@close` の事項は数えない）。
G10 に戻り、事項をユーザーに示して決定を記録してから実行し直す。決めずに閉じる経路は無い。

`cycle close` は tasklist.md の PR 列も、各ビルドの完了の記録を取り込んだ履歴から PR を導いてまとめて埋める。
出力の `prs` に「（完了の記録）」が残ったビルドは PR を導けなかったので、完了の案内で伝える（サイクルの途中は、
並行するビルドの PR がコンフリクトしないよう PR 列を書かない）。cycles.md と一緒に tasklist.md もコミットする。

サイクルディレクトリは残す。PR 履歴から辿れることに価値がある。
