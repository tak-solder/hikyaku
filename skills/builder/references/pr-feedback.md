# PRレビュー指摘への対応

PR を出したあとの修正は、修正ごとに1回だけ push する。修正・ドキュメントの更新・振り返りの追記・修正の記録を
1つのコミットにまとめ、記録だけのコミットや push はしない（push のたびに CI が走るため）。

- [ ] PR のレビューコメントを確認する
- [ ] `cycles/{cycle}/build-{NN}/plan.md` を参照してコンテキストを復元する
- [ ] 修正を実装し、ローカル検証を実行する（`steps/verify.md` と同じ）
- [ ] ドキュメント更新チェック — サイクルドキュメントのみを更新する
  - `cycles/{cycle}/build-{NN}/` — plan.md, issue.md, test-spec.md, handoff.md
  - `cycles/{cycle}/design/design-delta.md` — 設計レベルの変更があった場合
  - `cycles/{cycle}/design/contracts.md` — 外との契約に変更があった場合
  - 永続ドキュメントは更新しない。昇格が必要な内容は handoff.md に記録する
- [ ] `/hikyaku:retrospective {cycle} build-{NN}` を呼び出す（既に retrospective.md があれば追記モードで動作する。`retrospective` が `skip` なら、この項目ごと飛ばす）
  - 呼ぶ前に、振り返りの手順を最初から回し直す区切りを記録する。builder の手順は終わっていて
    報告するものが無いので、区切らないと前回の振り返りの記録で終わったものと数えられる

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" step restart build-{NN} {cycle} --skill retrospective --reason "PR レビュー対応の振り返り"
```

  - 呼ばれた側は、restart が返した1手から `step next build-{NN} {cycle} --skill retrospective` で手順を進める。
    `done` が返ったら戻る（builder の報告は要らない）
- [ ] 修正を記録する（拾った指摘とどう直したかを1〜2文で。指摘のコメントの URL があれば `--source` に）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" step feedback build-{NN} {cycle} --summary "<指摘と直したこと>" [--source <URL>,...]
```

- [ ] コミットする前に、本文の事実の節を作り直せるか（マージの前にユーザーが同意する項目の決定が足りているか）を確かめる

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr update-body build-{NN} {cycle} --pr {PR の URL} --facts --dry-run
```

  終了コード 2 で止まったら、決定が足りない。出力の手順で一覧をユーザーに示し、項目ごとの決定を記録してから
  （ask: deferred-consent）やり直す。決定の記録も同じコミットに入る
- [ ] 修正、ドキュメント更新、retrospective.md、progress.jsonl（と決定の記録）をまとめて1つのコミットにし、1回だけ push する
- [ ] PR の本文の事実の節（差分の事実・未決事項など）を、いまの差分で作り直す。人が書いた部分は残り、
  GitHub の API で本文を変えるだけなので、コミットも push もしない

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr update-body build-{NN} {cycle} --pr {PR の URL} --facts
```
