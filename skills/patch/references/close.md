# patch: 仕上げ

## docs

次の変更でも効き、コードと PR からは分からないことと、この変更で事実でなくなった記述を扱う。どちらも無ければ `skipped`（`--reason "なし"`）。

サイクルに属さない（値の `cycle` が「なし」）なら、この PR で書く。所在は document-guide.md。

- `constraints`・`decisions`: P1 で同意を得た文面をそのまま書く。作ってから分かったことで足す・変える文面があれば、それも書いてから報告する（P2 が返る）。
  作り方が前に受け入れた範囲を広げていないか、`HK build criteria U --notes`（違えた点・直さなかった指摘）からも見直す
- 既存の `constraints`・ADR: `HK docs review U` が、この変更で古くなりうるものを並べる。文面・前提・再評価条件が今も合うかを見て、
  `--record` に `1: 直す | 置き換える | そのまま — 理由` の行を渡す（PR に並ぶ）
- `overview` などの説明: この変更で事実でなくなった所だけを直す。ほかに気づいた古い記述は PR に書く
- 手戻りの原因のうち、検査・rule・規約の1行で次を防げるもの

書いたら `HK docs validate && HK rules check` を通し、`done` の報告と一緒にコミットする。

サイクルに属すなら、永続ドキュメントは書かずに、値の作業単位のディレクトリの `handoff.md` に残す。close-cycle が昇格させるので、行の形を変えない。
設計の予定と結果が違うなら、結果のほうを書く。決めずに残したことは `HK ledger open U --type question|provisional --who user --when merge|close --summary "…"`。

```markdown
# U: （依頼の要約） 申し送り
## 永続化すること
- `overview` [中]: （そのまま書ける文面）（根拠）      ← 宛先は document-guide.md の論理名か rule:<パス>。重要度は 高（害が成果物に残る）か 中
```

## P2

P1 で同意を得た文面の外に出た `decisions`・`constraints` の差分がある。値の `consentChanges` の差分だけを、足す行・消す行と、
それが無いと何が起きるかを添えて示し、同意を求める。前に同意した範囲がどこまでで、今回の何がその外かも書く。

受け入れられなければ、直す案（合意の範囲が広がるなら `scope` から）と失うものを示す。`rejected` なら文書を直し、`docs` を `done` で報告し直す。

## consent

サイクルに属す patch で、マージの前にユーザーが同意する項目がある。`HK ledger consent-list U` の一覧を示し（求められたら `--full`）、項目ごとの答えを記録する。

```bash
HK ledger decide <作業単位> <ID> <cycle> --decision consented|decided|rejected|resolved --by user --input "<答え>" [--accepts "<ユーザーが受け入れると書いた言葉>"]
```

退けられたら `step next` の値に従う。`reworkFrom` ならそのステップから作り直し、`returns` ならこの patch では作り直せないので、記録したフェーズで直すことを伝えて止まる。

## publish

このステップの記録はコミットされない。途中で失敗しても、同じコマンドをやり直せる。

合意の下書き（`.tmp/hikyaku-pr-<作業単位>.md`）の末尾に次を足す。合意した挙動は書き換えない。

```markdown
## 見てほしいところ   （AI が決めたこと / 直さなかった指摘と理由 / 既存テストの変更 / 手元で確かめたこと。1件1行。無ければ「なし」）
## ドキュメント       （直した文書ごとに、足した・直した・消したこと。サイクルに属すなら handoff.md。無ければ「なし」）
ビルドの実行: Workflow（エージェント 4 体） | Agent ツール（Workflow を使えなかった理由）
```

```bash
HK pr body U --draft && git push -q && HK pr update-body --pr <値の pr> --body-file <下書き>
HK pr ready U --pr <値の pr> && HK pr request-reviewers U --pr <値の pr>
```

`pr body` が終了コード 2 で止まったら、同意の決定が足りない（`consent`）。`gh` が使えなければ、出力の `manual` か、ホストの GitHub のツールで行う。

`done` を報告し、PR の URL・できるようになったこと・切り替えるときの注意・見てほしいところの要点と、マージはユーザーが行うことを伝えて終える。
サイクルに属すなら、handoff.md に残したものを close-cycle が昇格させることも伝える。
