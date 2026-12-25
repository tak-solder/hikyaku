---
name: conductor
description: "Hikyaku 監督: PLAN 済みのサイクルを設計から PR まで進める。1つのセッションに収まるサイクルは通し実行（ビルドはサブエージェント）で、収まらなければ ARCHITECT → BUILD を非対話の子セッション（claude -p）に実行させる。取り返しのつかない判断だけをユーザーに上げる。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{cycle}]"
---

# Hikyaku Conductor

PLAN を終えたサイクルを、設計から先へ進める。経路は2つあり、どちらで進めるかはスクリプトが決める。

- [ ] 通し実行にできるかを判定する。`{cycle}` は省略してよい

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" start through {cycle}
```

| 結果 | すること |
|---|---|
| `step next through` へ進む | `${CLAUDE_PLUGIN_ROOT}/skills/conductor/references/through.md`（[through.md](references/through.md)）を読み、そのとおりに進める。「始め・再開」の `start` は済んでいる |
| ブランチを尋ねる（終了コード 2） | 期待する名前のブランチを作る / 現在のブランチで作業する（`--keep-branch`）/ 別のブランチに切り替える、のどれかをユーザーに尋ね、`start` をやり直す |
| 通し実行にできない | 理由を1行で伝え、`${CLAUDE_PLUGIN_ROOT}/skills/conductor/references/sessions.md`（[sessions.md](references/sessions.md)）を読み、そのとおりに進める。企画がまだ・新しいセッションなら始められる、という理由なら、その案内をして終える |
| サイクルを決められない・未初期化 | 候補か `/hikyaku:init` を示して、ユーザーに尋ねる |

読むのはどちらか一方だけ。ユーザーが子セッションで分けて進めると言ったら、判定に関わらず sessions.md で進める
（通し実行をもう始めているなら、その進み具合を伝えて確かめる）。
