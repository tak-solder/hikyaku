# 通し実行: ビルド・レビュー・検証

## build

終わったときに、どの受け入れ基準にも確かめたテストか理由があり、作った本人ではないレビューが差分を1回見ていて、高・中の指摘が片づき、
全体のテストが通っている。実装 → 検証 → レビュー → 直し の受け渡しは Workflow が決めるので、起動から結果までのあいだにすることは無い。

### 起動

```bash
HK through input C --tests "<全体のテスト && 型検査 && lint>" [--rules <関わる規約・constraints の節,…>] [--security]
```

出力の `args` を JSON の値のまま渡して、Workflow ツールを `name: "hikyaku:build"` で1回起動する。通し実行は、この手順で Workflow を使う。

- 「始める前にユーザーに示す」と出たら、段とエージェントの数を示して、進めるかを尋ねる
- `--security` は、設計から危険があると分かっているときに足す。付けなくても、差分の判定に当たれば専任のレビューが入る

### 結果

| 結果 | すること |
|---|---|
| `finished: true` | 下の「確かめる」へ |
| `stops` に `answerKey` がある | 理由と `detail` を、問いの形にしてユーザーに尋ね、答えを記録して再開する |
| `answerKey` が null | 途中で終わったエージェントがある。同じ `args` で再開する。続けて2回起きたら、理由を示してユーザーに尋ねる |

再開は、最初の起動が返した `scriptPath` と `resumeFromRunId` に、同じ `args` へ `answers` だけを足して渡す。終わったエージェントは結果が使い回される。
`args` のほかの値を変えると、やり直しになる。

```json
"answers": { "B1:レビュー": { "action": "fix", "text": "<ユーザーの答え>" } }
```

`action` は、`fix`（答えに沿って直す・続ける）か `accept`（このまま受け入れる）。満たせない基準を受け入れるなら `--type risk --loses` で記録し、
その ID を PR の表に書く。答えが設計を変えるなら、再開せずに design-delta.md を直し、`design` を `done` で報告し直す。

別のセッションで再開して `nothing to resume` と出たら、`HK through input … --continuing` の `args` で始める（作業ツリーの続きから進む）。

### Workflow が使えないとき

ツールが無い・起動を拒まれたなら、`through input` の `args` の `waves` の順に、同じことを Agent ツールで行う。段の中のビルドは1つのメッセージで並行に起動する。

1. `build-worker` に、目的・受け入れ基準と設計と規約のパス・範囲・確かめるコマンドを渡す
2. コミットしてテストを実行し、`HK diff facts through C --since <段の前のコミット>` を見る
3. `change-reviewer` に、基準のコミット・文書のパス・作った側の申告を渡す。出力が「起動する」なら `security-reviewer` も同じメッセージで起動し、
   `change-reviewer` には「専任が見る」と伝える
4. 高・中の指摘を同じ `build-worker` に返す（`SendMessage` で再開する）。低は残す
5. 1回目に高があったときだけ、`change-reviewer` に「2回目」として高の指摘と直しの差分を渡す。まだ高が残れば、ユーザーに尋ねる

### 確かめる

全体のテスト・型検査・lint を1回実行し（出力は末尾だけを残す）、`HK diff facts through C` で、テストの削除・スキップ・期待値の変更に
基準か設計の根拠があるかを見る。根拠の無いもの、数行で済む直しは自分で直し、大きければ `build-worker` に渡す。

`rejected`（直さなかった指摘と理由）は、基準と設計に照らして決める。`openFindings`・`deviations` は PR の「見てほしいところ」に入れる。
答えを待って止まるなら `failed` を報告する（`--reason` の形はスクリプトが示す）。
