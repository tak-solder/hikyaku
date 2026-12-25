---
name: conductor
description: "Hikyaku 監督: サイクルを設計から PR まで進める。1つのセッションに収まるサイクルは通し実行（ビルドはサブエージェント）で、収まらなければ ARCHITECT → BUILD を非対話の子セッション（claude -p）に実行させる。取り返しのつかない判断だけをユーザーに上げる。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{cycle}]"
---

# Hikyaku Conductor

サイクルを、企画の合意から先へ進める。どの経路で進めるかはスクリプトが決める（`{cycle}` は省ける）。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" start through {cycle}
```

- 次が `step next` か、ブランチを尋ねる結果なら、通し実行で進める。`/hikyaku:planner {cycle}` を Skill ツールで起動する（止まる点と進め方はそこにある）
- 通し実行にできないサイクルと、ユーザーが子セッションで分けると言ったときは、
  `${CLAUDE_PLUGIN_ROOT}/skills/conductor/references/sessions.md`（[sessions.md](references/sessions.md)）を読んで進める
