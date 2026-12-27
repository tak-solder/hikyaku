# サイクルの GitHub issue

`[external] target = "github"` を設定すると、Hikyaku はサイクルごとに GitHub の issue を1つ起票し、そのサイクルの PR からこの issue を参照します。PR には `Closes` が入るので、その PR がデフォルトブランチにマージされると issue が閉じます。`base_branch` をデフォルトブランチ以外にしているサイクルでは GitHub が閉じないので、手で閉じてください。`github_repo` を PR のリポジトリと別にしているときも、`Closes #N` は PR のリポジトリの番号を指すので、起票した issue は閉じません。

```toml
[external]
target = "github"          # none | github
github_repo = "owner/repo"
```

**マスターは常にファイル側です。** issue は可視化のためのビューにすぎず、読み取りにも完了判定にも使いません。ビルドの分割や進捗は issue に載せず、ビルドごとに issue を作ることもしません。そのたびに外部へ写すと、写し漏れや古い表示が残り、どちらが正しいのか分からなくなるためです。

起票先は[サイクルごとに変えられます](config-file.md#サイクルごとに変える)。ふだんは起票せず特定のサイクルだけ GitHub に出す、サイクルによって起票先のリポジトリを分ける、といった使い分けができます。

## いつ起票されるか

サイクルの PR を作る直前に、1回だけ起票します。本文はサイクルの要約・チケット・サイクルのディレクトリへのリンクです。

サイクルのディレクトリへのリンクは、`origin` のリポジトリから作ります。`github_repo` は issue の起票先なので、サイクルのファイルがあるリポジトリとは限らないためです。`origin` が GitHub でなければ、リポジトリ相対のパスを書きます。リンク先のファイルは PR がマージされるまで開けません。

作成した issue の参照は `cycles.md` の外部列に自動で記録されます。この変更はサイクルの PR でデフォルトブランチに入ります。手で書き写す運用は必ず抜けるため、記録はスクリプトが行います。

## PR からのリンク

PR の本文を組み立てる `hikyaku pr body` が、本文の末尾に入れる1行を出します。

| 作業の単位 | 入れる行 |
|---|---|
| サイクル（`through`） | `Closes #10` |
| patch・init | 入れない（サイクルの issue を参照しない） |

GitHub のクローズキーワードは `#12` か URL しか解釈しないため、Markdown リンクではなく素の番号で出します（リンクだけ張られて issue が閉じない事故を防ぐため）。

**issue が閉じても完了判定には使いません。** サイクルの完了は `cycles.md` の `status` で判定します。

## gh CLI が無い環境

スクリプトから GitHub を呼ぶのは `gh` CLI 経由だけです。`gh` が無い場合も起票する内容は返ります（`applied: false` / `reason: "gh-not-found"`）。その場合はスキル側が GitHub MCP ツールで起票し、参照を記録します。

```bash
hikyaku cycle link 002-billing --external {issueのURL}
```

## 失敗しても止まらない

起票に失敗しても、警告を出して終了コード 0 で終わります（`applied: false` / `reason: "failed"`）。警告には、`gh` が返した原因（認証や権限のエラーなど）と、失敗した呼び出し（`stage`）が出ます。GitHub に到達できないことが、実装や設計を止める理由にはならないためです。ファイル側は既に正しいので、後から起票し直せば収束します。

## 手動で起票し直す

```bash
hikyaku external sync 002-billing --dry-run
```

既に参照が記録されていれば、その issue のタイトルと本文を更新します。GitHub 側で本文を編集していた場合、その編集は上書きされます。`cycles.md` の外部列に issue の番号を読めない値（GitHub 以外の URL やメモ）が入っているときは、その値を上書きしないよう、issue を作らずに知らせます（`applied: false` / `reason: "ref-unreadable"`）。issue を起票したいなら外部列を空にしてからやり直し、既にある issue を使うなら `hikyaku cycle link` でその URL を記録します。通常はスキルが呼ぶので、手で実行するのは起票が抜けたときの復旧くらいです。

進行中のサイクルの `.hikyaku.config` に v2 以前の設定（`target = "asana"` など）が残っていると、`external sync` はエラーで止まります。ルートの設定に戻って起票し直すことはしません。
