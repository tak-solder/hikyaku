# cycle-scan: 並行サイクルの確認

自分のほかに進行中のサイクルがあるので、今回のスコープとの重複を確かめる。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle list --active
```

- [ ] `cycle-scanner` エージェントを起動する
  - 値 `scannerModel` が null でなければ、そのモデルを指定して起動する（`[agents] cycle_scanner`。null なら指定しない）
  - 渡す情報: 今回の `user-stories.md` のパス / 走行中サイクルのディレクトリ一覧 / `document-guide.md` のパス
  - 出力フォーマットは `${CLAUDE_PLUGIN_ROOT}/agents/cycle-scanner.md` を参照
- [ ] 重複が報告されたら、ユーザーに提示して方針を確認する（ask: overlap）
  - 設計を分ける / どちらかに寄せる / そのまま進める
- [ ] 相手のサイクルに寄せる（相手のマージを前提に設計する）と決まったら、依存を記録する。このサイクルのビルドは、
  相手の全ビルドの完了の記録がこのツリーに入るまで待機になる（`next`・`start`・`conductor slots` が理由を返す）。
  issue.md に「着手の条件」を自由文で書かない（スクリプトが読めない）。相手を自分に寄せる場合は、相手のサイクルの
  依存はそのサイクルの architect が決めるので、ここでは記録しない

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle depends {cycle} --on {相手のサイクル} --dry-run
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle depends {cycle} --on {相手のサイクル}
```

  cycles.md の変更は設計の PR に含める。

全走行サイクルの本文を本セッションで読むと、大規模リポジトリでコンテキストが破綻する。
だから軽量エージェントに委任し、返ってきた重複箇所だけを本セッションで扱う。
