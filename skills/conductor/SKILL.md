---
name: conductor
description: "Hikyaku 監督: サイクルを設計から PR まで進める。1つのセッションに収まるサイクルは通し実行（ビルドはサブエージェント）で、収まらなければ ARCHITECT → BUILD を非対話の子セッション（claude -p）に実行させる。取り返しのつかない判断だけをユーザーに上げる。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{cycle}]"
---

# Hikyaku Conductor

サイクルを、企画の合意から先へ進める（途中の通し実行の再開も受ける）。どの経路で進めるかはスクリプトが決める。

- [ ] `${CLAUDE_PLUGIN_ROOT}/skills/planner/references/through/start.md` を読み、同じ応答で次も実行する（`{cycle}` は省いてよい）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" start through {cycle}
```

- 通し実行にできれば、start.md のとおりに進める
- できない理由が出たサイクルと、ユーザーが子セッションで分けると言ったときだけ、
  `${CLAUDE_PLUGIN_ROOT}/skills/conductor/references/sessions.md`（[sessions.md](references/sessions.md)）を読んで進める
  （通し実行ではこのファイルを読まない）
