# ビルド・レビュー・検証

通し実行と patch で使う。`U` は作業単位（通し実行は `through C`、patch は `patch-YYYYMM-slug`。属すサイクルがあれば後ろに付ける）。

## build

終わったときに、どの受け入れ基準にも確かめたテストか理由があり、作った本人ではないレビューが差分を1回見ていて、指摘の直しも
含めた最後の差分で全体のテストが通っている。実装 → 検証 → レビュー → 直し の受け渡しは Workflow が決めるので、起動から結果までのあいだにすることは無い。

### 起動

```bash
HK build input U --tests "<全体のテスト && 型検査 && lint>" [--rules <関わる規約・constraints の節,…>] [--security]
```

出力の `args` を JSON の値のまま渡して、Workflow ツールを `name: "hikyaku:build"` で1回起動する。通し実行と patch は、この手順で Workflow を使う。

- 段とエージェントの数の見込みは、起動と一緒に1行で伝える（確認なので待たない）。`build_limit` を超えると出たときだけ、始める前に尋ねる
- `--security` は、設計から危険があると分かっているときに足す。付けなくても、差分の判定に当たれば専任のレビューが入る

### 結果

返り値の `next` に沿って進める。`stops` は止まった理由、`builds` はビルドごとの報告。

再開は、同じ `name: "hikyaku:build"` に、起動の結果の Run ID を `resumeFromRunId` として添え、同じ `args` へ `answers` だけを足して渡す。終わったエージェントは結果が使い回される。
`args` のほかの値を変えると、やり直しになる。

`action` は、`fix`（答えに沿って直す・続ける）か `accept`（このまま受け入れる）。満たせない基準を受け入れるなら `--type risk --loses` で記録し、
その ID を PR の表に入れる（`echo "US-1.2: 未達。<ID>: 受け入れた理由" | HK build criteria U --record`）。答えが設計を変えるなら、再開せずに design-delta.md を直し、`design` を `done` で報告し直す。
patch では、未達のまま出す受け入れは無い。合意を変える答えなら、再開せずに下書きを直し、`scope` を `done` で報告し直して P1 で合意を取り直す。

別のセッションで再開して `nothing to resume` と出たら、`HK build input … --continuing` の `args` で始める（作業ツリーの続きから進む）。

### Workflow が使えないとき

ツールが無い・起動を拒まれたなら、`build input` の `args` の `waves` の順に、同じことを Agent ツールで行う。段の中のビルドは1つのメッセージで並行に起動する。

1. `build-worker` に、目的・受け入れ基準と設計と規約のパス・範囲・確かめるコマンドと、基準ごとの確認を記録するコマンド
   （`HK build criteria U --build B1 --record`）を渡す
2. コミットしてテストと `HK build criteria U --build B1 --check` を実行し、`HK diff facts U --since <段の前のコミット>` を見る
3. `change-reviewer` に、基準のコミット・文書のパス・担当の基準・後の段か別の担当に回した基準（未達に数えない）・作った側の申告を渡す。出力が「起動する」なら `security-reviewer` も同じメッセージで起動し、
   `change-reviewer` には「専任が見る」と伝える
4. 指摘を全件、同じ `build-worker` に返す（`SendMessage` で再開する）。低は、範囲の中で数行で直せるものだけ直させる
5. 直しをコミットし、2 をもう1回行う
6. 1回目に高があったときだけ、`change-reviewer` に「2回目」として高の指摘と直しの差分を渡す。まだ高が残れば、ユーザーに尋ねる

### 確かめる

`HK build criteria U --check && HK diff facts U` で、確かめていない基準と、テストの削除・スキップ・期待値の変更に基準か設計の根拠があるかを見る。検証は最後の直しのあとに通っているので、
テストを流し直さず、コードも読み直さない。

- 根拠の無い変更や、`rejected`（直さなかった指摘と理由）のうち基準と設計に照らして直すべきものは、`build-worker` に渡す。返ってきたらコミットし、
  全体のテストをここで実行して（出力は末尾だけを残す）、直しが検証を通ったことを確かめる。自分で直すと、コードを読む量がここに残り、直しを見る人もいなくなる
- 残した `rejected`・`openFindings`・`deviations` は PR の「見てほしいところ」に入れる

答えを待って止まるなら `failed` を報告する（`--reason` の形は directive の「使うコマンド」にある）。
