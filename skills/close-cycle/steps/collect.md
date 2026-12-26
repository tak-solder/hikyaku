# collect: 候補の収集

サイクルの記録から、永続化の候補と「役に立たなかった記述」を集める。集めるのはスクリプトで、
あなたはファイルを読み回らない。

- [ ] 判定の基準を読む: `${CLAUDE_PLUGIN_ROOT}/skills/close-cycle/references/persistence.md`
  （[persistence.md](../references/persistence.md)）。重要度・置き場はここが正。削れる範囲は G10 の手順にある
- [ ] 候補を集める

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" promotions {cycle}
```

返るのは次の4つ。

| 出力 | 何か |
|---|---|
| 宛先ごとの候補 | 各ビルドの handoff.md、サイクルに属す patch の handoff.md、各フェーズの retrospective.md の「永続化すること」。重要度・`済`・出どころ付き |
| design-delta.md の更新予定 | 設計時に予定した永続ドキュメントの更新。実装の結果と照らして昇格させる |
| 役に立たなかった記述 | 振り返りで挙がった記述を、場所ごとに束ねたもの。理由（古い・自明・無関係）と出どころ付き。件数は G10 の判断の材料で、提示や文書には写さない |
| 読めなかった行 | 書式が崩れていた行。捨てずに、内容を見て候補に含めるかを判断する |

- [ ] rule の候補を集める。レビューの記録で閾値以上引かれた rule（移す候補）、どのファイルにも一致しない rule、
  記録に挙がったが無い rule が、最終変更からの日数と理由とともに返る。rule の整理と「なくす」の提案の材料にする。
  試しに消す候補（一致しない rule・理由の欠けた rule・役に立たなかった記述。重要度が高は入らない）も返る

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" rules candidates {cycle}
```

候補の `approval`（`promotions --json`）は、`decisions`・`constraints` 宛てなら `consent`（同意が要る変更）。
G10 はこの区分で提示を分ける。

- [ ] 未決事項を集める。期限が来た・過ぎた事項と、いつ が `close` の事項（collect の時点の `ledger list` では、close の記録が
  まだ無いので「期限が来た」に数えられないことがある）と、未解決の退けを、G10 で示す

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" ledger list {cycle}
```

- [ ] 今回の設計で古くなりうる既存の ADR と `constraints` を並べ、1件ずつ決める。文面が今のコードの説明として正しいか、外の前提が今回の答えと合うか、
  再評価条件に当たったかを見る（前のサイクルから古いままのものも直す）。直す・置き換えると決めたものは G10 の候補に入れ、「そのまま」は理由と一緒に示す

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" docs review close {cycle}
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" docs review close {cycle} --record   # 標準入力の行の形は、上の出力の終わりにある
```

  決定の文面そのものが変わった ADR は置き換える（`superseded` にして新しく起こす）。数字や前提だけを直して、古い決定を残さない

- [ ] 候補が指す範囲だけを読む
  - 昇格先の文書は、候補が書き込まれる節と、「役に立たなかった記述」が指す節を読む（全文を読み直さない）
  - 覆した設計判断（`decisions` 宛て）があれば、該当の ADR を読む
  - handoff.md や retrospective.md の本文は、候補の根拠を確かめたいときだけ読む
