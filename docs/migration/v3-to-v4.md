# v3 → v4 移行ガイド

v4 では、サイクルの基本の進め方が、1つのセッションで企画から PR まで進める [通し実行](../workflow/through.md) になり、conductor を廃止しました。永続ドキュメントと `cycles.md` の形は変わらないので、ファイルの移し替えは要りません。

**conductor で進めている途中のサイクルと、進行中のビルドがあるなら、更新する前に次の節を済ませてください。**

## 更新する前にすること

conductor で進めている途中のサイクルは、conductor ブランチ（`{prefix}/{cycle}/conductor`）の PR を、更新する前にベースブランチへマージしておいてください。v4 は conductor ブランチをスタック元として扱わないため、マージしないまま更新すると、そこに取り込んだビルドが完了として見えず、残りのビルドの PR の向き先もずれます。

1. 走っているビルドを PR まで終え、conductor ブランチに取り込む
2. conductor ブランチからベースブランチへの PR を作ってマージする。すべてのビルドが揃っていなくても構いません。途中のビルドだけをマージしてよいかは、各ビルドの `issue.md` の「マージ時点で残る危険」で確かめてください
3. `git worktree list` に `.claude/worktrees/hikyaku-` で始まる worktree が残っていれば、未コミットの変更が無いことを確かめて `git worktree remove` で外す

conductor を使っていないサイクルでも、実装中のビルドは PR まで終えてから更新することを勧めます。`test-spec.md` の形式が変わり、以前の形式のままでは、G8 の提示で受け入れ基準がすべて「どの行にも無い」と出るためです。更新したあとに続けるなら、`test-spec` のステップを報告し直して、新しい形で書き直してください。

## 更新したあとに設定を直す

まず `hikyaku config validate` を実行してください。直すところがまとめて示されます。

`[conductor]` と `[conductor.models]` は使われません。残っていても止まらず、警告だけが出ます。次のコマンドで、テーブルごと消せます。`[pr] reviewers_skip` に `conductor` を書いていれば、それも外します。

```bash
hikyaku config migrate --dry-run   # 差分だけ表示する
hikyaku config migrate             # 消す
```

対象はリポジトリルートの `.hikyaku.config` です。サイクルの `.hikyaku.config` に残っているものは手で消してください。環境変数 `HIKYAKU_CONDUCTOR_MAX_PARALLEL` と、子の起動のために `.claude/settings.json` に足した `Bash(claude -p:*)` の許可も、ほかで使っていなければ消せます。

次の2つは、残っているとエラーで止まります。

- `test_spec_review` は廃止しました。行を削除してください。レビューを外したいなら `plan_review = false` を書きます。`plan.md` と `test-spec.md` は、1回のレビューでまとめて見るようになりました
- 同じテーブルを2回書いた設定ファイルは読み込めません。`hikyaku config validate` が示す行を見て、1つにまとめてください

プロジェクトの見積もりのガイド（`{HIKYAKU_ROOT}/token-guide/guide.md`）を置いているなら、`/hikyaku:token-guide` で見直してください。実装をサブエージェントに任せるようになったので、以前の前提のままでは予測が大きめに出ます。

## Workflow の起動を許可する

通し実行のビルドは、プラグインに同梱した Workflow `hikyaku:build` が進めます。初めて起動するときに Claude Code が許可を求めるので、尋ねられないようにするなら、`.claude/settings.json` に足してください。

```json
{
  "permissions": {
    "allow": ["Workflow(hikyaku:build)"]
  }
}
```

Workflow を使えない環境（`disableWorkflows` を設定しているなど）では、同じ順序を Agent ツールで進めるので、対応は要りません。どちらで動いたかは PR の本文に載ります。

## 進め方の変化

`/hikyaku:planner` で始めたサイクルは、既定で通し実行になります。要件に合意すると同じセッションが設計から PR まで進み、PR は1本だけです。設計案の選択や実装計画の承認のような確認（G3・G4・G8 など）では止まらず、確かめることは PR の本文に並びます。止まるのは、あなたへの問いと、同意が要る回だけです。

以前のようにフェーズごとに進めたいときは、`/hikyaku:planner` を始めるときにそう伝えてください。すべての確認で止まりたいサイクルでは、profile に `thorough` を選びます。ビルドを分けても収まらないサイクルも、フェーズごとに進みます（[収まらないとき](../workflow/through.md#収まらないとき)）。

設計をもう始めているサイクルは、これまでどおりフェーズごとのまま進みます。企画だけを終えたサイクルは、`/hikyaku:planner <cycle>` で設計から通し実行にできます。企画の途中のサイクルでは、G1 の提示で、出所の書かれていない受け入れ基準が「出所を確かめられない」と並びます。止まることはなく、行末に `（出所: チケット）` のように足せば消えます。

## conductor の廃止

`/hikyaku:conductor` と `hikyaku conductor` のコマンドは無くなりました。監督のセッションの仕事の大半が次のセッションを起動するだけの往復で、費用に見合わなかったためです。

| conductor でしていたこと | v4 では |
|---|---|
| ARCHITECT から最後のビルドまでを任せる | [通し実行](../workflow/through.md) で PR まで進める |
| 依存の無いビルドを並列に進める | 通し実行の Workflow が並行に進める。フェーズごとに進めるときは、ビルドごとに自分でセッションを開く |
| 並列のビルドの衝突を解かせる | builder の統合の回を自分で始める（[PR がマージ先と衝突したら](../workflow/build.md#pr-がマージ先と衝突したら)） |
| 最後のビルドで、事後同意の項目をまとめて同意する | architect・ビルド・サイクルに属す patch のそれぞれの PR の前に、その PR の項目に同意する |

conductor で始めたサイクルは、更新したあと、残りのビルドをそれぞれ新しいセッションの `/hikyaku:builder` で、最後を `/hikyaku:close-cycle` で進めます。設計を足すなら `/hikyaku:architect` を使います。監督が下した判断は、これまでどおり記録から読めます。

サイクルに属す patch は、いつもサイクルの `base_branch` から切るようになりました。

patch のステップは作り直しました。進行中の patch は、更新する前に PR を公開するところまで終えてください。更新したあとに続けると、対応方針の合意からやり直しになります。patch のコードレビューは通し実行と同じサブエージェントが行うので、`[review]` の実行先と回数の設定は、フェーズごとの builder にだけ効きます。

CLI を自分のスクリプトから呼んでいる場合は、次のものが無くなったことに注意してください。`ledger conductor-answer`・`ledger answers`、`ledger pr-section` の `--all`、`pr ready` の `--for-merge`、`next` の JSON の `waiting` と `waitingUnavailable`、グローバルオプションの `--cwd` です。`--cwd` の代わりに、対象のディレクトリに移ってから実行してください。
