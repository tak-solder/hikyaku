# route: 通し実行で続けるかの判定

値の `fit` が、設計から PR までをこのセッションで続けられるか（通し実行）の判定。判定はスクリプトが行い、あなたは決めない。

- `fit` が true → 「このまま通し実行で設計に進みます（1セッション・PR 1本。止まるのは問いと同意だけで、確認は PR に並べます。フェーズごとに分けるなら言ってください）」と1行で伝え（`notices` があれば添える）、`done` を報告する。
  返事は待たない。続けて `${CLAUDE_PLUGIN_ROOT}/skills/conductor/references/through.md`（[through.md](../../conductor/references/through.md)）を読み、そのとおりに進める
  （企画だけの振り返りと PR は手順から外れる。ここまでのコミットは通し実行の PR に入る）
- `fit` が false → 理由（`reasons`）を1行で伝え、それを `--reason` に書いて `skipped` を報告する。今までどおり振り返りと PR に進む

ユーザーがフェーズごとに分けて進めると言っていたら、`fit` に関わらず `skipped` を報告する。
