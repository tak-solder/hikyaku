---
name: planner
description: "Hikyaku 企画フェーズ: チケットと既存の企画ドキュメントを読み込み、サイクルのユーザーストーリーとして合意する。1つのセッションに収まるサイクルは、そのまま設計から PR まで続ける（通し実行）。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{cycle} | チケットの内容]"
---

# Hikyaku Planner

引数の全文:

<arguments>
$ARGUMENTS
</arguments>

- [ ] 引数を読み分ける。全体が `NNN` か `NNN-slug` なら対象のサイクル。それ以外はチケット（企画のインプット）
- [ ] `${CLAUDE_PLUGIN_ROOT}/skills/planner/references/through/start.md` を読む。引数がチケットでなければ、同じ応答で
  次も実行する（`{cycle}` は省いてよい）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" start through {cycle}
```

通し実行にできないと出たサイクルと、ユーザーがフェーズごとに分けると言ったときだけ、
`${CLAUDE_PLUGIN_ROOT}/skills/planner/references/phased.md` を読んで企画だけを行う（通し実行ではこのファイルを読まない）。
