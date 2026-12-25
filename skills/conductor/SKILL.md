---
name: conductor
description: "Hikyaku 監督（非推奨）: 4.0.0 より前に conductor で始めたサイクルを終えるためだけに残す。新しいサイクルは /hikyaku:planner を使う。"
user-invocable: true
disable-model-invocation: true
argument-hint: "[{cycle}]"
---

# Hikyaku Conductor（非推奨）

監督と子セッション（`claude -p`）でサイクルを進める経路は、4.0.0 で非推奨にした。ビルドの受け渡しは、通し実行の Workflow が行う。

サイクルを決め（`{cycle}` は省ける）、統合ブランチがあるかを見る。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle status {cycle}
git branch -a --list "*{cycle}*conductor"
```

- 統合ブランチが無い（ほとんどの場合）→ 非推奨になったことを1行で伝え、`/hikyaku:planner {cycle}` を起動するよう案内して終える
- 統合ブランチがある（conductor で始めたサイクルの途中）→ どちらで終えるかをユーザーに尋ねる
  - フェーズごとのスキルを自分で実行する（推奨）: 残りのビルドは `/hikyaku:builder {cycle}`、最後は `/hikyaku:close-cycle {cycle}`。
    統合ブランチの上に積まれるので、そのまま続けられる
  - 監督のまま終える: `${CLAUDE_PLUGIN_ROOT}/skills/conductor/references/sessions.md`（[sessions.md](references/sessions.md)）を読んで進める
