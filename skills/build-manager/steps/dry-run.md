# dry-run: 差分の取得

**承認前に書き込みを行わない。** `--dry-run` で差分だけを取得する。

- [ ] スクリプトに `--dry-run` を付けて実行し、変更後の一覧と依存グラフを取得する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" tasklist add {cycle} \
  --title "..." --peak 380k --deps 1,2 --dry-run
```

  `--peak` は estimate で `tokens estimate` が返した予測ピーク。更新は `tasklist update` に `--dry-run` を付ける。
  分割は「元ビルドの update + 新ビルドの add」で表す
  - 複数の操作の `--dry-run` は積み重ならない。それぞれ、いまの tasklist.md にその1件だけを反映した結果を返す。
    add を続けると同じ ID が出るので、新しいビルドの ID は書き込む順に読み替えて提示する。新しいビルド同士の
    依存は、`--dry-run` では同じ ID への依存（自分自身への依存・循環）として拒まれるので、書き込みの順で確かめる
- [ ] issue.md の本文（新規なら全文、更新なら変更箇所）を、まだ書き込まずに用意する
- [ ] `--dry-run` の出力と issue.md の本文は、レビュー・G6 の提示・書き込みで使うので、このセッションに残しておく
