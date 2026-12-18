# pr: 完了の記録と push（PR は publish で作る）

振り返りまで済ませてから、PR の本文の下書きを作り、完了を記録して、ここまでの成果を1回だけ push する。
PR はこのあとの publish で作る。完了の記録を PR より先に書くので、PR を作ったあとに記録だけのコミットと
push は要らない（PR の CI が記録のためだけに走らない）。

- [ ] PR のマージ先を確かめる（publish で使う）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr base build-{NN} {cycle}
```

返った値を PR の base にする。**デフォルトブランチを決め打ちしない。**
スタックしている場合はスタック元のブランチが返る。デフォルトブランチ宛てに作ると、
先行ビルドの差分まで含んだ PR になる。

- [ ] 本文に貼る節を出す（差分の事実と agreement.md の返した理由・宣言の変更・未決事項・issue への参照）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr body build-{NN} {cycle}
```

  終了コード 2 で止まったら、マージの前にユーザーが同意する項目に決定が足りない（ほかのフェーズで記録した項目は
  同意ゲートに出ないので、ここで見つかる）。出力の手順で一覧をユーザーに示し、項目ごとの決定を記録してから
  （ask: deferred-consent）やり直す。conductor の子なら、PR を作らずに blocked でユーザーに上げる
- [ ] PR の本文の下書きを `.tmp/hikyaku-pr-build-{NN}.md` に書く（コミットしない。PR を作ったあと `pr create` が消す）
  - `pr body` の出力を本文の末尾にそのまま貼る（手で書き直さない）
  - 「確度: 要確認」の懸念が残る場合は、未決事項の ID と要点を本文に入れる。懸念の本文は未決事項の記録
    （`hikyaku ledger show <ID>`）に置き、PR に重複して転記しない
- [ ] `done` を報告する（`--pr` は添えない）。この記録がビルドの完了の記録になる
- [ ] 依存グラフを描き直す

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" tasklist done {cycle} --id {buildID}
```

完了の記録（`build-{NN}/progress.jsonl` の pr の done）を読み、このビルドのブロックだけを描き直す。PR 列には
書かない（並行するビルドの PR が隣り合う行を埋めてコンフリクトするため、PR 列は close-cycle が履歴から PR を導いて
まとめて埋める）。

- [ ] progress.jsonl と tasklist.md をコミットし、ここまでのコミットと一緒に push する。ビルドの終盤の push はこの1回にする
  - `args.spike` が true（スパイクのサイクル）なら、push の前に実験のコードを外す。実験のコードは
    `<ビルドのブランチ>-experiment` に残り、ビルドのブランチは結果の文書と完了の記録だけのコミットに作り直される。
    出力の「次:」のとおりに push し（一度 push していれば `--force-with-lease`）、PR の本文の下書きは
    作り直したあとの差分で書き直す（`pr body` をもう一度実行して貼り直す）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" spike record build-{NN} {cycle} --dry-run
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" spike record build-{NN} {cycle}
```


**この記録は必ずこのビルドの PR に同梱する。** 先にデフォルトブランチへ入れると、
未マージのビルドを完了と誤判定する。デフォルトブランチ上に完了の記録が在ること自体が「マージ済み = 完了」を
意味するのは、この同梱が守られているからこそ成立する。
