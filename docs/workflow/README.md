# ワークフロー

作業の単位は2つあります。チケットを企画から PR まで進めるサイクルと、サイクルを作らない小さな変更の patch です。どちらも1つのセッションで進み、PR を1本作ります。

## サイクル

```
/hikyaku:cycle <チケット>
  企画 → 要件の合意 → 設計 → ビルド → レビュー → 検証 → 永続化 → PR 1本
      ↓
PR をマージする（サイクルも閉じる）
```

サイクルは PLAN・DESIGN・BUILD・CLOSE の4つの段階を、同じセッションが続けて進めます。

| 段階 | 決めること | 残るもの |
|---|---|---|
| PLAN | 何を作るか | `planning/user-stories.md`, `planning/questions.md` |
| DESIGN | どう作るか、どう割るか | `design/design-delta.md`, `design/contracts.md` |
| BUILD | 実装・検証・レビュー | コード |
| CLOSE | 何を残すか | 永続ドキュメントの更新, `cycles.md` の更新 |

大きな変更は設計のときにビルドに分け、触るファイルが重ならないビルドは並行に進みます。コードを書くのもレビューするのもサブエージェントで、メインのセッションは結果だけを受け取ります。あなたが答えるのは、問いと、同意が要るところだけです。詳しくは [サイクル](cycle.md) にあります。

## patch

バグ修正や軽い仕様変更、QA のフィードバックへの対応のように、サイクルを回すほどではない変更は `/hikyaku:patch` で進めます。依頼のすり合わせから PR までを1セッションで行い、記録は PR の本文に集めます。大きいと分かった変更は、調べたことを引き継いでサイクルに切り替えます。詳しくは [patch](patch.md) にあります。

## どこから始めるか

入口は `/hikyaku:cycle` です。未初期化なら init を代行します。ただし init は自分のブランチで PR を作るので、そのあとサイクルをどのブランチで進めるかを尋ねられます。init の PR を先にマージしてから始めるほうが簡単です（[Getting Started](../getting-started.md)）。`/hikyaku:init` は、初期化だけを先に済ませたいときに使います。

```
/hikyaku:cycle 請求書を PDF で出せるようにしたい    ← チケットを渡して始める
/hikyaku:cycle 002-billing                          ← 途中のサイクルを再開する
/hikyaku:cycle                                      ← 進行中のサイクルが1つならそれを再開する
```

サイクルの指定を省いた場合は、現在のブランチ → `.hikyaku.local` の記録 → 進行中のサイクルが1つだけならそれ、の順に決まります。決まらなければ候補が示されます。複数のサイクルを並行に進めるときのことは [複数サイクルの並行運用](../operations/multi-cycle.md) にあります。

HIKYAKU_ROOT は渡しません。`.hikyaku.config` から解決されます。

## PR とブランチ

サイクルも patch も、PR はコードと文書の入った1本だけです。マージすると、サイクルの完了の記録もデフォルトブランチに入ります。

ブランチの命名は次の構造で固定です。現在地の導出にブランチ名を解析するため、変えられるのは `prefix` と `separator` だけです。

```
{prefix}{separator}{cycle}{separator}through                    例: hikyaku/002-billing/through
{prefix}{separator}patch{separator}{YYYYMM}{separator}{slug}     例: hikyaku/patch/202611/list-sort
{prefix}{separator}init                                        例: hikyaku/init
```

始めるときに、切る元のブランチ（`base_branch`。無ければデフォルトブランチ）に居れば、期待する名前でブランチを作って切り替えます。別の作業ブランチに居るときだけ、規則どおりのブランチを作るか、いまのブランチで進めるか、別のブランチへ切り替えるかを尋ねます。実行環境がブランチ名を決めているのか（クラウド版の Claude Code など）、別の作業のブランチに紛れ込んでいるのかをセッションの中から区別できないためです。

PR を作ったスキルは、設定があれば `[pr] reviewers` のレビュアーをアサインします。アサインしたくない作業の種類は `[pr] reviewers_skip` でオフにできます（[.hikyaku.config](../configuration/config-file.md#pr)）。

## 承認とレビュー

止まるのは、あなたへの問いと、同意が要る回だけです。サイクルでは、要件の合意（G1）、設計の同意（G4。当たる回だけ）、永続化の同意（G10。`decisions`・`constraints` を変える回と、未決の事項が残る回）です（[どこで止まるか](cycle.md#どこで止まるか)）。patch では、対応方針の合意と、合意した文面の外に出た `decisions`・`constraints` の変更です。

レビューは、作った本人ではないサブエージェントが差分を見ます。担うエージェントの一覧は [エージェント](../reference/agents-and-skills.md) にあります。
