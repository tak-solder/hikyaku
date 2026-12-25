# Hikyaku (飛脚)

Hikyaku は **PLAN → ARCHITECT → BUILD → CLOSE の4フェーズ**で構成される、AIエージェント協働開発ワークフローです。Claude Code のプラグインとして配布され、Agent Skills の仕様に準拠しています。コードとセキュリティのレビューは Codex に任せることもできます。

AIエージェントと開発を進めると、2つの問題に必ず突き当たります。1つは、機能が大きくなるほど1セッションのコンテキストに収まらなくなること。もう1つは、設計ドキュメントが実装とずれていき、しかもずれていることに誰も気づけなくなることです。

Hikyaku は前者をフェーズとビルドへの分割で、後者を「実装済みの現実」と「これから作るもの」の分離で解きます。

## 特徴

- **大きさに合わせたセッション** — 1つのセッションに収まるサイクルは、企画から PR まで通しで進める。収まらなければフェーズごとに分け、引き継ぎはファイルで行う
- **永続ドキュメントとサイクルドキュメントの分離** — 未実装の設計が「現実」として読まれる事故を防ぐ
- **複数サイクルの並行実行** — 1リポジトリで複数のラインを同時に回せる
- **リポジトリがマスター** — ビルドの管理も設計判断もリポジトリ側に置き、GitHub にはサイクルごとの issue を片方向で投影するだけ
- **決定的な状態管理** — 状態は保存せず、ファイル・ブランチ・記録から導出する
- **プロファイル** — 承認とレビューの量をサイクルごとに選べる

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

導入したいリポジトリで初期化し、`/hikyaku:planner` で要件に合意します。1つのセッションに収まるサイクルなら、そのまま設計・実装・CLOSE まで進んで PR が1本できます（[通し実行](docs/workflow/through.md)）。収まらないサイクルは、4つのフェーズを順に回します。

```
/hikyaku:init            → ワークスペースを初期化（リポジトリにつき1回）
      ↓
/hikyaku:create-cycle    → サイクルを作成し profile を選択
      ↓
/hikyaku:planner         → 何を作るか（planning/）
      ↓
/hikyaku:architect       → どう作るか、どう割るか（design/ + tasklist.md + build-NN/issue.md）
      ↓
/hikyaku:builder         → 実装 → PR（依存が無ければ並行実行可）
      ↓
/hikyaku:close-cycle     → 永続ドキュメントへ昇格し、サイクルを closed に
```

`init` と `create-cycle` は明示的に制御したいときの入口で、planner が必要に応じて代行します。実質の最短経路は4フェーズです。フェーズごとに分けるサイクルでも、PLAN を終えたあとは `/hikyaku:conductor` で ARCHITECT から最後のビルドまでを任せられます（[conductor](docs/workflow/conductor.md)）。どこから再開すればよいか分からなくなったら、`/hikyaku:navigator` が状態を読んで次のスキルを提案します。サイクルを回すほどではない小さな変更（バグ修正・軽い仕様変更・QA のフィードバック）は、`/hikyaku:patch` で依頼のすり合わせから PR までを1セッションで進められます（[patch](docs/workflow/patch.md)）。ワークフローの外には `/hikyaku:token-guide` があり、ビルドの大きさの見積もり方（予測ピークのガイド）をリポジトリの実績で校正します。

最初の1サイクルを通す手順は [Getting Started](docs/getting-started.md) にあります。

## ドキュメント

- [Getting Started](docs/getting-started.md) — インストールから最初の1サイクル完走まで
- [概念と設計思想](docs/concepts.md) — 用語集と、この形になっている理由
- [ワークフロー](docs/workflow/README.md) — 各フェーズで何が起き、どこで承認を求められるか
- [設定](docs/configuration/config-file.md) — `.hikyaku.config` / [プロファイル](docs/configuration/profiles.md) / [ドキュメントガイド](docs/configuration/documents.md) / [知見の置き場](docs/configuration/persistence.md) / [外部連携](docs/configuration/external.md) / [予測ピークと見積もりのガイド](docs/configuration/token-guide.md)
- [運用](docs/operations/multi-cycle.md) — 並行運用 / [トラブルシューティング](docs/operations/troubleshooting.md) / [CI](docs/operations/ci.md)
- [リファレンス](docs/reference/cli.md) — CLI / [ディレクトリ構造](docs/reference/directory-layout.md) / [内部スキルとエージェント](docs/reference/agents-and-skills.md)
- [v2 → v3 移行ガイド](docs/migration/v2-to-v3.md) / [v1 → v2 移行ガイド](docs/migration/v1-to-v2.md)

## 開発

プラグイン本体を開発する場合は [AGENTS.md](AGENTS.md) を参照してください。変更履歴は [CHANGELOG.md](CHANGELOG.md) にあります。
