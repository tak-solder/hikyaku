---
paths:
  - "tests/**/*.test.mts"
---

# スクリプトのテスト

- `scripts/lib/steps/<skill>.mts` を最初に import すると、`steps/index.mts` との循環 import で未初期化の値を読んで `ReferenceError`（TDZ）で落ちる。`ledger.mts` か `steps/index.mts` を先に import する。
