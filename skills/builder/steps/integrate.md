# integrate: スタック元の取り込みと衝突の解消（統合の回）

このビルドは完了しているが、PR をスタック元（conductor ブランチなど）へ取り込もうとして衝突したか、取り込んだあとの
テストが落ちた。並列に走ったほかのビルドが、先に同じ箇所を変えて取り込まれている。この回では、スタック元を
このブランチに取り込み、両方のビルドの意図が残る形に直す。合意（issue.md・plan.md・test-spec.md）は変えない。

- [ ] スタック元を確かめて取り込む

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr base build-{NN} {cycle}
git fetch origin {base}
git merge origin/{base}
```

- [ ] 衝突を解く。先に取り込まれたビルドの変更を消さない。どちらのビルドが何を受け持つかは、両方の issue.md の
  「やること」と、先のビルドの handoff.md（`git show origin/{base}:{先のビルドのディレクトリ}/handoff.md`）で確かめる
- [ ] 衝突が無くても、取り込んだ状態でテストを実行し、落ちたら直す。先のビルドのテストが、このビルドがまだ入っていない
  途中の形を完全一致で確かめていて落ちるなら、両方が入った形を確かめるように直す。テストの削除・スキップ・期待値の緩和で
  通さない（agreement-review の `diff facts` が事実として並べ、PR に載る）
- [ ] マージのコミットを作る（push は pr のステップでまとめて行う）
- [ ] 解くのに合意の変更（受け入れ基準の取り下げ、どちらかのビルドの振る舞いを諦めるなど）が要るなら、解かずに
  行き詰まりとして `failed` を報告する。報告の3つの節（試したこと / 問題を変える選択肢と `失うもの:` / 推奨）は
  `${CLAUDE_PLUGIN_ROOT}/skills/builder/references/retry-policy.md`（[retry-policy.md](../references/retry-policy.md)）に従う
- [ ] `done` を報告する。このあとは検証・合意との突き合わせ・レビュー・完了の記録・PR の更新だけを回す
  （plan・test-spec・実装・handoff・振り返りはこの回では回さない）
