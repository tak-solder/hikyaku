# 通し実行: 始め方と進め方

このセッションが、企画・設計・ゲート・ビルドの依頼・永続化・PR までを続けて行う。手順は `step next` が返し、directive の「指示」が
その段階の手順書（plan / design / build / close.md）を指す。**その段階に入ったときに、その1ファイルだけを読む。**
ほかの SKILL.md・steps・references は読まない。

`HK` は `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts"`、`C` はサイクルのディレクトリ名。文書のパスはサイクルのディレクトリから。

## 始める・再開する

| `start through` の結果 | すること |
|---|---|
| 次が `step next` | 「通し実行で進めます（1セッション・PR 1本。止まるのは問いと同意だけ。分けて進めるなら言ってください）」と注意の行を伝え、`HK step next through C` |
| サイクルが無い・引数がチケット | 新しく作る（plan.md の「サイクルを作る」）。進行中のサイクルの続きかもしれなければ尋ねる |
| 通し実行にできない | 理由を1行で伝え、呼び出したスキルが指す、フェーズごとの手順へ |
| ブランチを尋ねる（終了コード 2） | 規則どおりのブランチを作る / いまのブランチで進める（`--keep-branch`）/ 別のブランチへ切り替える、から選んでもらう |
| 未初期化 | `/hikyaku:init` を代行してからやり直す |

## 進め方

- **コードを書かず、コードと差分の全文を読まない。** 書く・直すのは `build-worker`、確かめるのは `change-reviewer`。あなたは事実と報告で判断する
- **往復を減らす。** 独立したツールは1回の応答にまとめ、続くコマンドは `&&` でつなぐ。文書は1回で書き上げ、読み直さない。
  報告とコミットも1回で: `HK step report … && git add <変えたパス> && git commit -qm "<要約>" && git push -q`
- 問いは1回にまとめ、番号・選択肢ごとの欠点・推奨を付けて、画面と業務の言葉で書く。範囲を削る・先送りする案には「今回やり切る」案を並べる
- **サイクルに残す文書**は、user-stories.md・questions.md・design-delta.md・（外との契約を変えるなら）contracts.md だけ。計画・調査・レビュー結果・
  振り返りのファイルは作らない（`pr` の報告で検査される）。同じことを2か所に書かず、書いてある場所を指す（`Q3`・ADR の名前）
- 問いと答えは、企画でも設計でもビルドでも `planning/questions.md` の1つに足す（`### Q3: <問い>` と、次の行の `**回答**: <答え>`）
- 推奨と違う選択・受け入れたリスク・要件の変更は、決定として記録する（`open` が出す ID を `decide` に渡す）

```bash
HK ledger open through C --type question|risk --who user --when now --summary "<何を決めるか>" [--loses "<失うもの>"]
HK ledger decide through <ID>[,<ID>…] C --decision decided|consented --by user --input "<ユーザーの答え>"
```

- directive に異議の案内があり、答えが宣言や記録と食い違えば、それに従って異を唱える
