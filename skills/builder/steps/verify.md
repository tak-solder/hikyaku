# verify: ローカル検証

**全ての項目がパスするまで Push しない。**

- [ ] リポジトリの規約に従い品質管理を実行する（lint, test, build 等）
  - 出力は、失敗した箇所と末尾の集計だけを読む（全部を出すとコンテキストに残る）
- [ ] エラーがあれば修正して再実行する。1つの実装の単位の中で閉じた大きな直しは、`implementer` に任せる
  - `${CLAUDE_PLUGIN_ROOT}/skills/builder/references/retry-policy.md`（[retry-policy.md](../references/retry-policy.md)）の試行回数上限に従う
  - 上限に達したらユーザーに報告して判断を仰ぐ
- [ ] すべてパスしてから `done` を報告する
