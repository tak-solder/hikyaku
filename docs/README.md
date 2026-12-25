# Hikyaku ドキュメント

Hikyaku を自分のリポジトリで使うためのドキュメントです。プラグイン本体の開発については [AGENTS.md](../AGENTS.md) を参照してください。

コマンド例に出てくる `hikyaku` は、シェルから CLI を叩くための関数です。定義方法は [実行方法](reference/cli.md#実行方法) にあります。Claude Code のスキル（`/hikyaku:planner` など）を使うだけなら設定は要りません。

## はじめて使う

[Getting Started](getting-started.md) がインストールから最初の1サイクル完走までを一本道で案内します。

Hikyaku がなぜこの形をしているのか（永続ドキュメントとサイクルドキュメントを分ける理由、状態を保存しない理由）は [概念と設計思想](concepts.md) にまとめてあります。用語集もここです。

## 使う

1つのセッションが企画から PR まで通しで進めるのが基本で、収まらないサイクルでは4つのフェーズを別々のセッションが担当します。それぞれで何が起き、どこで承認を求められるかは各ページにあります。

- [ワークフロー全体](workflow/README.md) — 2つの進め方と、どちらになるか
- [通し実行 — 1つのセッションで PLAN から CLOSE まで](workflow/through.md)
- フェーズごとに進めるとき
  - [PLAN — 企画](workflow/plan.md)
  - [ARCHITECT — 設計](workflow/architect.md)
  - [BUILD — 実装](workflow/build.md)
  - [CLOSE — サイクル終了](workflow/close.md)
- [patch — サイクルを作らない小さな変更](workflow/patch.md)

## 設定する

- [.hikyaku.config](configuration/config-file.md) — 設定キーの一覧と、サイクル単位の上書き
- [プロファイル](configuration/profiles.md) — 承認ゲートとレビューの量をサイクルごとに選ぶ
- [ドキュメントガイド](configuration/documents.md) — 永続ドキュメントの所在を宣言する
- [知見の置き場](configuration/persistence.md) — 得た知見を残すか、どこに置くかの考え方
- [サイクルの GitHub issue](configuration/external.md) — サイクルごとに issue を起票し、CLOSE で閉じる
- [予測ピークと見積もりのガイド](configuration/token-guide.md) — ビルドの大きさの見積もり方を、リポジトリの実績で補正する

## 運用する

- [複数サイクルの並行運用](operations/multi-cycle.md) — 対象サイクルの決まり方、中断と再開
- [トラブルシューティング](operations/troubleshooting.md) — エラーメッセージ別の対処
- [CI での検証](operations/ci.md)

## 調べる

- [CLI リファレンス](reference/cli.md)
- [ディレクトリとファイル](reference/directory-layout.md)
- [内部スキルとエージェント](reference/agents-and-skills.md)

## 以前の版から移行する

- [v3 → v4 移行ガイド](migration/v3-to-v4.md)
- [v2 → v3 移行ガイド](migration/v2-to-v3.md)
- [v1 → v2 移行ガイド](migration/v1-to-v2.md)

進行中のサイクルを更新の前に終えておくべきかは版によって違うので、各ガイドの冒頭を先に確かめてください。
