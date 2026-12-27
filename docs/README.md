# Hikyaku ドキュメント

Hikyaku を自分のリポジトリで使うためのドキュメントです。プラグイン本体の開発については [AGENTS.md](../AGENTS.md) を参照してください。

コマンド例に出てくる `hikyaku` は、シェルから CLI を叩くための関数です。定義方法は [実行方法](reference/cli.md#実行方法) にあります。Claude Code のスキル（`/hikyaku:cycle` など）を使うだけなら設定は要りません。

## はじめて使う

[Getting Started](getting-started.md) がインストールから最初の1サイクル完走までを一本道で案内します。

Hikyaku が置いている前提と、AI・ユーザー・スクリプトの責任の分け方は [はじめに](introduction.md) にあります。

## 使う

サイクルも patch も、1つのセッションが PR まで進めます。何が起き、どこで承認を求められるかは各ページにあります。

- [ワークフロー全体](workflow/README.md) — サイクルと patch
- [サイクル — 1つのセッションで企画から PR まで](workflow/cycle.md)
- [patch — サイクルを作らない小さな変更](workflow/patch.md)

## なぜこの形か

個々の仕組みの理由（永続ドキュメントとサイクルドキュメントを分ける理由、状態を保存しない理由など）は [概念と設計思想](concepts.md) にまとめてあります。用語集もここです。

## 設定する

- [.hikyaku.config](configuration/config-file.md) — 設定キーの一覧と、サイクル単位の上書き
- [ドキュメントガイド](configuration/documents.md) — 永続ドキュメントの所在を宣言する
- [知見の置き場](configuration/persistence.md) — 得た知見を残すか、どこに置くかの考え方
- [サイクルの GitHub issue](configuration/external.md) — サイクルごとに issue を起票し、PR のマージで閉じる

## 運用する

- [複数サイクルの並行運用](operations/multi-cycle.md) — 対象サイクルの決まり方、中断と再開
- [トラブルシューティング](operations/troubleshooting.md) — エラーメッセージ別の対処
- [CI での検証](operations/ci.md)

## 調べる

- [CLI リファレンス](reference/cli.md)
- [ディレクトリとファイル](reference/directory-layout.md)
- [スキルとエージェント](reference/agents-and-skills.md)

## 以前の版から移行する

- [v3 → v4 移行ガイド](migration/v3-to-v4.md)
- [v2 → v3 移行ガイド](migration/v2-to-v3.md)

進行中のサイクルを更新の前に終えておくべきかは版によって違うので、各ガイドの冒頭を先に確かめてください。
