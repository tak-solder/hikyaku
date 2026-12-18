# publish: PR の作成・公開とレビュアーの依頼

pr のステップで完了を記録して push したブランチから、PR を作って公開する。このステップの記録はコミットしない
（`step report` がローカルの記録 `progress.local.jsonl` に書く）。**このステップでは何もコミット・push しない。**
どの操作も何度実行しても同じ結果になるので、途中で止まったら最初からやり直してよい。

- [ ] 開いている PR があるかを確かめる（`{base}` は `pr base {phase} {cycle}` の値。directive の `値` の phase・cycle を使う）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr create {phase} {cycle} --base {base} --dry-run --json
```

- [ ] 出力の `pr` が null なら、PR を Draft で作る。本文は pr のステップで書いた `.tmp/hikyaku-pr-{phase}.md`
  （別のセッションで再開して下書きが無ければ、pr のステップの指示ファイル（steps/pr.md）の「本文に貼る節を出す」「PR の本文の下書きを書く」の手順で書き直す）。
  タイトルは `pr create` が `pr title` と同じ規則で付け、作ったあとに下書きを消す。PR 作成前の承認は取らない
  （PR はレビューのための提案であって不可逆ではない）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr create {phase} {cycle} --base {base} --body-file .tmp/hikyaku-pr-{phase}.md --json
```

  builder では `--build-title "{ビルド名}"` を添える。Draft に対応していないリポジトリでは、スクリプトが Draft を外して
  作る（`draft: false`）ので、Ready への切り替えは飛ばし、完了の案内で Draft にできなかったことを伝える
- [ ] PR を公開し、レビュアーを依頼する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr ready {phase} {cycle} --pr {PR の URL}
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr request-reviewers {phase} {cycle} --pr {PR の URL}
```

Ready にするかは CLI が設定と実行元から決める。gh が使えずにできなかったこと（出力の `applied` が `false`）は、
止めずに `manual`（ユーザーが代わりに行うこと）を伝え、公開の完了を報告してよい。終了コードが 1 なら
`failed` を報告し、エラーと再実行のコマンドを伝えて止まる。conductor の子で PR を作れなければ（認証が無い・権限が
無いなど）、非対話規約に従って blocked で代行を頼む（下書きは消さずに残す）。

- [ ] PR が既に開いていた（統合の回などで、作り直していない）なら、本文の事実の節をいまの差分で作り直す。
  人が書いた部分は残り、GitHub の API で本文を変えるだけなので、コミットも push もしない

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr update-body {phase} {cycle} --pr {PR の URL} --facts
```

- [ ] `done` を報告する（`--pr` に PR の URL）。記録はコミットしないので、コミットも push もしない
