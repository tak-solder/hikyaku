# ワークフロー

```
/hikyaku:init            → ワークスペースを初期化（リポジトリにつき1回）
      ↓
/hikyaku:create-cycle    → サイクルを作成し profile を選択
      ↓
/hikyaku:planner         → planning/ を生成
      ↓
/hikyaku:architect       → design/ + tasklist.md + build-NN/issue.md を生成
      ↓
/hikyaku:builder         → build-01 を実装 → PR
/hikyaku:builder         → build-02 を実装 → PR   （依存が無ければ並行実行可）
      ↓
/hikyaku:close-cycle     → 永続ドキュメントへ昇格し、サイクルを closed に
```

上は、フェーズごとにセッションを分ける経路です。1つのセッションに収まるサイクルは、planner が G1 のあとそのまま設計・実装・CLOSE まで進め、PR を1本だけ作ります（[通し実行](through.md)）。どちらになるかはスクリプトが判定します。

セッションを分ける経路では、各フェーズは別のセッションが担当します。情報の引き継ぎはすべてファイル経由で、前のセッションの会話履歴は要りません。

| フェーズ | 決めること | 成果物 |
|---|---|---|
| [PLAN](plan.md) | 何を作るか | `planning/user-stories.md`, `planning/questions.md` |
| [ARCHITECT](architect.md) | どう作るか、どう割るか | `design/`, `tasklist.md`, `build-{NN}/issue.md` |
| [BUILD](build.md) | 実装 | コード, `plan.md`, `test-spec.md`, `handoff.md` |
| [CLOSE](close.md) | 何を残すか | 永続ドキュメントの更新, `cycles.md` の更新 |

## どこから始めるか

`init` と `create-cycle` は明示的に制御したいときの入口です。省略して `/hikyaku:planner` から始めれば、未初期化なら init を、サイクルが無ければ create-cycle を planner が代行します。実質の最短経路は4フェーズです。

逆に `create-cycle` から始めた場合も、そのまま PLAN へ続けられます（既定は続ける）。その場合はブランチと PR を PLAN のものに畳むので、PR は増えません。

## サイクルの指定は任意

スキルにサイクルを渡すのは任意です。

```
/hikyaku:builder 002-billing
/hikyaku:builder 002-billing 3    ← buildID まで指定する
/hikyaku:builder                  ← 省略する
```

省略した場合は 現在のブランチ → `.hikyaku.local` の記録 → 進行中サイクルが1つだけならそれ、の順に決まります。決まらなければ候補を挙げて尋ねます。詳細は [複数サイクルの並行運用](../operations/multi-cycle.md)。

HIKYAKU_ROOT は渡しません。`.hikyaku.config` から解決されます。

## PR のリズム

セッションを分ける経路では、すべてのフェーズが PR を作ります。デフォルトブランチに入っていない情報は、他のサイクルからも次のフェーズからも見えないためです。

PLAN / ARCHITECT / CLOSE の PR はドキュメントのみで、速やかにマージすることを想定しています。とくに ARCHITECT の PR を放置すると、`tasklist.md` が main に無いあいだサイクルの進捗が外から見えなくなります。

BUILD の PR にはコードと、そのビルドの完了の記録（`build-NN/progress.jsonl` の pr の `done`）が同梱されます。この同梱があるから、記録が在ること自体が「その実装がこのツリーに在る」ことを意味し、main 上に在れば「マージ済み」を意味します。記録はビルドごとのファイルにあるので、並行するビルドの PR はぶつかりません。`tasklist.md` の `PR` 列は close-cycle がまとめて埋めます。

依存のある後続ビルドは、PR がマージされてから始めるのが既定ですが、そのブランチから積んで（スタックして）始めることもできます。積んだ場合、後続の PR のマージ先は先行ビルドのブランチになります（`hikyaku pr base` が導出します）。

PR を作ったスキルは、設定があれば `[pr] reviewers` のレビュアーをアサインします。ドキュメントだけの PR など、アサインしたくないスキルは `[pr] reviewers_skip` でオフにできます（[.hikyaku.config](../configuration/config-file.md#pr)）。

## ブランチ

各フェーズは作業前に `hikyaku branch verify` で現在のブランチを確認します。命名は次の構造で固定です。

```
{prefix}{separator}{cycle}{separator}{phase}
例: hikyaku/002-billing/build-01
```

着手状態の導出にブランチ名を解析するため、構造は変えられません（`prefix` と `separator` のみ設定可能）。

不一致だったときの扱いはスクリプトではなくスキルが決めます。デフォルトブランチに居るならまだブランチを切っていないだけなので、期待する名前で作成します。別の作業ブランチに居る場合はユーザーに尋ねます。実行環境がブランチ名を決めている場合（クラウド版の Claude Code など）と、別の作業のブランチに紛れ込んでいる場合は、セッションの中からは区別できないためです。

規則から外れたブランチで作業すると、`next` の「着手中」表示と、`hikyaku pr base` によるスタック元の導出が効かなくなります。どちらもブランチ名から導出しているためです。着手可能・待機の判定（完了の記録）と中断検出（成果物の有無）には影響しません。

## 次に何をするか迷ったら

`/hikyaku:navigator` は、進行中のサイクルの状態を読んで次に実行するスキルを提案します。久しぶりにリポジトリを開いたときや、セッションが途中で落ちたときの入口です。サイクルごとのフェーズ・中断点・差し戻し・着手可能なビルドを表にまとめたうえで、「{サイクル} を進める」「新しいサイクルを始める」「各サイクルの進捗を詳しく確認する」から選ばせます。サイクルを選ぶと、その状態に合ったスキル（planner / architect / builder / close-cycle）を起動します。どのビルドに着手するかといった細かい選択は、起動したスキルが尋ねます。PR のマージ待ちのように人の作業しか残っていないサイクルは、表に載せるだけで選択肢にはしません。

作業中のサイクルについては、フェーズの中のどこまで進んだかも示します（「build-02 の G8 の承認待ち」など）。これは `step where` が `progress.jsonl` から導く位置で、起動したスキルもその1手から続けます。

navigator はファイルを書かず、ブランチも切り替えません。状態の判定はすべて `cycle list` / `cycle status` / `next` / `step where` の結果に従うので、提案はこれらのコマンドを自分で実行したときと食い違いません。AI が自然文の依頼から勝手に呼び出すことはなく、使うときは明示的に起動します。

## ARCHITECT 以降を任せる

PLAN を終えたあと、`/hikyaku:conductor` で ARCHITECT から最後のビルドまでを任せることもできます。開いているセッションが監督になり、各フェーズを非対話のセッションに実行させて、承認や確認の問いには監督が答えます。詳しくは [conductor](conductor.md) にあります。

## サイクルを作らない小さな変更

バグ修正や軽い仕様変更、QA のフィードバックへの対応のように、サイクルを回すほどではない変更は `/hikyaku:patch` で進めます。依頼のすり合わせから PR までを1セッションで行い、記録は PR の本文に集めます。進行中のサイクルの QA にも、閉じたサイクルの後の単独の変更にも使えます。大きいと分かった変更は、調べたことを引き継いで通常のサイクルに切り替えます。詳しくは [patch](patch.md) にあります。

## 承認とレビュー

どこで手が止まるかはプロファイルによって変わります。全体像は [プロファイル](../configuration/profiles.md) に、レビューを担うエージェントの一覧は [内部スキルとエージェント](../reference/agents-and-skills.md) にあります。

どのプロファイルでも省略されない承認は、要件の合意（PLAN）、tasklist と issue の変更（ARCHITECT・BUILD）、plan と test-spec の承認（BUILD）の3つです。永続ドキュメント昇格の承認（CLOSE）も、`decisions`・`constraints` の変更を含む回と、ユーザーが決める未決の事項が残っている回は省略されません（それ以外の回は express で省かれます）。設計が運用する人の行動を変えるときの承認（ARCHITECT）も同じです。patch では、対応方針の合意と、`decisions`・`constraints` を変えたときの承認が省略されません。
