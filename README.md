# Hikyaku (飛脚)

Hikyaku は **PLAN → DESIGN → BUILD → CLOSE の4つの段階**で構成される、AIエージェント協働開発ワークフローです。1つのセッションが、チケットから PR までを続けて進めます。Claude Code のプラグインとして配布され、Agent Skills の仕様に準拠しています。

AIエージェントと開発を進めると、2つの問題に必ず突き当たります。1つは、機能が大きくなるほど1セッションのコンテキストに収まらなくなること。もう1つは、設計ドキュメントが実装とずれていき、しかもずれていることに誰も気づけなくなることです。

Hikyaku は前者を、メインのセッションの文脈を小さく保ち、実装とレビューをビルドごとのサブエージェントに任せることで、後者を「実装済みの現実」と「これから作るもの」の分離で解きます。

## 特徴

- **1つのセッション、1本の PR** — 企画から PR までを同じセッションが進める。止まるのは、ユーザーへの問いと同意が要るところだけ。中断しても、記録から続きを再開できる
- **永続ドキュメントとサイクルドキュメントの分離** — 未実装の設計が「現実」として読まれる事故を防ぐ
- **複数サイクルの並行実行** — 1リポジトリで複数のラインを同時に回せる
- **リポジトリがマスター** — ビルドの管理も設計判断もリポジトリ側に置き、GitHub にはサイクルごとの issue を片方向で投影するだけ
- **決定的な状態管理** — 状態は保存せず、ファイル・ブランチ・記録から導出する

## インストール

Claude Code では次のコマンドで導入します。

```bash
claude plugin marketplace add tak-solder/hikyaku
claude plugin install hikyaku@hikyaku
```

**Node.js v22.18.0 以上が必要です。** スクリプトは TypeScript のまま Node で直接実行します（型剥がしがフラグ無しで有効になる最小バージョンです）。実行時依存はゼロで、`npm install` もビルドも不要です。

```bash
node --version
```

環境が要件を満たしているかは init スキルが最初に確認します。CLI を自分のシェルからも叩きたい場合は [実行方法](docs/reference/cli.md#実行方法) を参照してください。

## 使い始める

導入したいリポジトリで初期化し、`/hikyaku:cycle` にチケットを渡します。

```
/hikyaku:init            → ワークスペースを初期化（リポジトリにつき1回）
      ↓
/hikyaku:cycle           → 企画 → 要件の合意 → 設計 → 実装 → レビュー → 永続化 → PR 1本
      ↓
PR をマージする            → サイクルも閉じる
```

1つのセッションが企画から PR までを受け持ち、大きな変更はビルドに分けて、実装とレビューをサブエージェントに任せます（[サイクル](docs/workflow/cycle.md)）。途中で止まっても、`/hikyaku:cycle <cycle>` で続きから再開します。

サイクルを回すほどではない小さな変更（バグ修正・軽い仕様変更・QA のフィードバック）は、`/hikyaku:patch` で依頼のすり合わせから PR までを1セッションで進められます（[patch](docs/workflow/patch.md)）。

最初の1サイクルを通す手順は [Getting Started](docs/getting-started.md) にあります。

## ドキュメント

- [Getting Started](docs/getting-started.md) — インストールから最初の1サイクル完走まで
- [はじめに](docs/introduction.md) — 置いている前提と、責任の分け方
- [ワークフロー](docs/workflow/README.md) — サイクルと patch で何が起き、どこで承認を求められるか
- [概念と設計思想](docs/concepts.md) — 用語集と、個々の仕組みがこの形になっている理由
- [設定](docs/configuration/config-file.md) — `.hikyaku.config` / [ドキュメントガイド](docs/configuration/documents.md) / [知見の置き場](docs/configuration/persistence.md) / [外部連携](docs/configuration/external.md)
- [運用](docs/operations/multi-cycle.md) — 並行運用 / [トラブルシューティング](docs/operations/troubleshooting.md) / [CI](docs/operations/ci.md)
- [リファレンス](docs/reference/cli.md) — CLI / [ディレクトリ構造](docs/reference/directory-layout.md) / [スキルとエージェント](docs/reference/agents-and-skills.md)
- [v3 → v4 移行ガイド](docs/migration/v3-to-v4.md) / [v2 → v3 移行ガイド](docs/migration/v2-to-v3.md)

## 開発

プラグイン本体を開発する場合は [AGENTS.md](AGENTS.md) を参照してください。変更履歴は [CHANGELOG.md](CHANGELOG.md) にあります。
