# pr: 完了の記録と push（PR は publish で作る）

PR の本文の下書きを作り、完了を記録して、ここまでの成果を1回だけ push する。PR はこのあとの publish で作るので、
PR を作ったあとに記録だけのコミットと push は要らない。

- [ ] コミットする前に、もう一度ブランチを確認する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" branch verify close {cycle}
```

- [ ] 本文に貼る節を出す（差分の事実・宣言の変更・未決事項・issue への参照。中身の無い節は出ない）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr body close {cycle}
```

  終了コード 2 で止まったら、マージの前にユーザーが同意する項目に決定が足りない。出力の手順で一覧をユーザーに示し、
  項目ごとの決定を記録してから（ask: deferred-consent）やり直す。conductor の子なら、PR を作らずに blocked でユーザーに上げる。
- [ ] PR の本文の下書きを `.tmp/hikyaku-pr-close.md` に書く（コミットしない。PR を作ったあと `pr create` が消す）
  - 本文には、追加・置き換え・削除を分けて書く。**削除と置き換えは、何を・なぜ消したか（根拠の出どころ）を
    必ず書く**。ユーザーが G10 のあとで削除を確かめ直せる場はこの PR になる
  - G10 を省いた回（write の `promotionGate` が `skipped`）は、確認の変更をユーザーが初めて見る場がこの PR になる。
    その旨を本文の先頭に書く
  - 手を入れなかったが気づいた点（このサイクルの記録に根拠の無い、古そうな記述）と、G10 で示したリファクタの提案
    （宛先 `refactor`）があれば、本文に並べる
  - Hikyaku への報告（宛先 `upstream` の候補と、G10 で `workflow` から移したもの）があれば、「Hikyaku への報告」の節に
    次のコードブロックで並べる。コードブロックの中身が、そのまま Hikyaku の issue（簡易フィードバック）の本文になるようにする
    - 「Hikyaku の版」には `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" version` の出力を書く
    - 「報告」は1件1行の `- [ ] {報告内容}` にする。報告内容は、どのスキル・手順で何が起きたかを1文で書く
    - プロジェクトの名前・機能名・ファイル名・コードを含めず、一般化して書く（Hikyaku のリポジトリは公開されている）
    - コードブロックの直後に、次の3つを1行ずつ添える
      - 起票先: `https://github.com/tak-solder/hikyaku/issues/new?template=feedback-quick.md`（本文をコードブロックの中身で置き換える）
      - 「Hikyaku のリポジトリは公開されています。起票する前に全文を読み、プロジェクトの固有名が残っていないか確かめてください」
      - 「詳しく伝えたい項目は、詳しいフィードバックの issue を別に立ててください」

````markdown
```markdown
## Hikyaku の版

3.3.2

## 報告

- [ ] tasklist add --dry-run を続けて実行すると、新しいビルド同士の依存を評価できない
- [ ] G3 で、どの案でも同じになる判断が示されず、選ばずに決まったことに気づけない
```
````
  - `pr body` の出力を本文の末尾にそのまま貼る（手で書き直さない）。末尾の `Closes #12` で、サイクルの issue はこの PR のマージで閉じる
- [ ] `done` を報告する（`--pr` は添えない）
- [ ] progress.jsonl をコミットし、ここまでのコミットと一緒に push する（push はこの1回にする）
