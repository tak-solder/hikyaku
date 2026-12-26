---
paths:
  - "scripts/lib/steps/**"
  - "scripts/commands/step.mts"
---

# ステップエンジンと手順の定義

- gate は承認の種類を `consent`（確認なら `false`）、確認の回にも手順に入れるかを `enabled`、構造の条件を `when` に分けて書く。`when` に「確認では止まらない」の条件を書くと、同意の回まで手順から消えるが、`step lint` はこの誤りを検出しない。
- 位置だけを読む評価（`directiveOf` の既定、`notices: false`）は未決事項の記録を読まない。例外はサイクルの G10 の `when`（サイクル全体。decisions・constraints の差分と、ユーザーが決める未決の事項）で、読めなければ同意の側に倒す。事項を記録するコマンドの `step` は `step next` と同じ評価（`positionOnly: false`）で求める。
- `when` が書き換わりうる記録（decisions.jsonl など）を読むなら、後ろの区切りのステップ（pr など）をその回で終えたら手順から外す。外さないと、あとから記録が足されたときに承認の無いゲートが現れ、終えた pr をやり直しにする。
- ゲートを足したら、そのゲートが承認する成果物を作る run を `reworks` に書く。省くと退けたときに最も近い前の run へ戻り、作り直しが広すぎるか狭すぎる。`step lint` は書き忘れを検出しない。
- directive の args に配列やオブジェクトを載せたら、テキストの directive（`--json` なし）で中身が読めるかをテストで確かめる。スキルは `step next` をテキストで呼ぶので、`[object Object]` になると手順が黙って働かない。
