# dry-run: 差分の取得

**承認前に書き込みを行わない。** `--dry-run` で差分だけを取得する。

- [ ] 追加するビルドを JSON の配列に書き（`git rev-parse --git-path hikyaku` の下。コミットしない）、`--dry-run` で変更後の一覧と
  依存グラフを取得する。`deps` には既存の buildID か、同じファイルの n 件目を指す `new:n` を書く。
  更新するビルドは `id` を書いて同じ配列に入れる（書いた項目だけが変わる。分割は「元ビルドの更新 + 新ビルド」）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" tasklist add {cycle} \
  --from {builds.json} --dry-run
```

  `peak` は estimate で `tokens estimate` が返した予測ピーク
- [ ] 「直列だけの鎖」が出たら、まとめられるかを確かめる（estimate の指示）。まとめるなら `scope` を `done` で報告し直す。
  残すなら、理由を G6 で示す
- [ ] issue.md の本文（新規なら全文、更新なら変更箇所）を、まだ書き込まずに用意する
- [ ] `--dry-run` の出力と issue.md の本文は、レビュー・G6 の提示・書き込みで使うので、このセッションに残しておく
