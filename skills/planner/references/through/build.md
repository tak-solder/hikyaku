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

返り値の `next` に沿って進める。`stops` は止まった理由、`remarks` はまだ返していない残りの指摘だけ。前の段の報告は繰り返されないので、実行の記録を読み直さない。

止まったら、チケット・questions.md・設計・`constraints` から答えが決まるものは、それで答える（決めた根拠を PR に書く）。決まらないものを、問いの形で
尋ねる。同意を得た設計を変える直しは、レビューが動かして確かめた結果と、変えないと起きることを添える。答えは questions.md に書き、次で控える。

```bash
HK build input U --answer "<answerKey>=fix|accept:<結論の1文（Q13）>" && git add -A && git commit -qm "<何の答えか>"
```

再開は、同じ `name: "hikyaku:build"` に、出力の `resumeFromRunId` と、起動したときの `args` に `answers` だけを足したものを渡す。終わったエージェントは
結果が使い回され、`args` のほかの値を変えるとやり直しになる。手元に `args` が無ければ（文脈の圧縮のあとなど）`HK build input U --resume` が全体を出す。

- `fix` は答えに沿って直す・続ける、`accept` はこのまま受け入れる。答えは `Q13` のように番号で指し、全文を書き写さない（作業役が questions.md を読む）
- 満たせない基準を受け入れるなら `--type risk --loses` で記録し、その ID を PR の表に入れる
  （`echo "US-1.2: 未達。<ID>: 受け入れた理由" | HK build criteria U --record`）。patch には未達のまま出す受け入れは無い
- 答えが設計や基準を変えるなら、先に design-delta.md を直して `design` を `done` で報告し直し（patch は下書きを直して `scope` から）、コミットしてから、
  同じ `args` で再開する。ビルドの分け方が変わるときと、別のセッションで `nothing to resume` と出たときは、`HK build input … --continuing` の `args` で始める
  （作業ツリーの続きから進む）

### Workflow が使えないとき

ツールが無い・起動を拒まれたなら、`build input` の `args` の `waves` の順に、同じことを Agent ツールで行う。段の中のビルドは1つのメッセージで並行に起動する。

1. `build-worker` に、目的・受け入れ基準と設計と規約のパス・範囲・確かめるコマンドと、基準ごとの確認・違えた点・
   直さなかった指摘を記録するコマンド（`HK build criteria U --build B1 --record`。行の形は `--help`）を渡す
2. コミットしてテストと `HK build criteria U --build B1 --check` を実行し、`HK diff facts U --since <段の前のコミット>` を見る
3. `change-reviewer` に、基準のコミット・文書のパス・担当の基準・後の段か別の担当に回した基準（未達に数えない）・作った側の申告を渡す。出力が「起動する」なら `security-reviewer` も同じメッセージで起動し、
   `change-reviewer` には「専任が見る」と伝える
4. 指摘を全件、同じ `build-worker` に返す（`SendMessage` で再開する）。低は、範囲の中で数行で直せるものだけ直させる
5. 直しをコミットし、2 をもう1回行う
6. 1回目に高があったときだけ、`change-reviewer` に「2回目」として高の指摘と直しの差分を渡す。まだ高が残れば、ユーザーに尋ねる

### 確かめる

`HK build criteria U --check && HK build criteria U --notes && HK diff facts U` で、確かめていない基準、違えた点と直さなかった指摘、テストの削除・スキップ・期待値の変更に基準か設計の根拠があるかを見る。検証は最後の直しのあとに通っているので、
テストを流し直さず、コードも読み直さない。

- 根拠の無い変更や、直さなかった指摘と `remarks` のうち基準と設計に照らして直すべきものは、`build-worker` に渡す。返ってきたらコミットし、全体のテストを
  ここで実行して（出力は末尾だけを残す）、直しが検証を通ったことを確かめる。自分で直すと、コードを読む量がここに残り、直しを見る人もいなくなる
- 残したものは PR の「見てほしいところ」に入れる。基準ごとの表は `pr body` が作るので、`build criteria` の全体を並べて読まない

答えを待って止まるなら `failed` を報告する（`--reason` の形は directive の「使うコマンド」にある）。
