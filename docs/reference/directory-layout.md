# ディレクトリとファイル

```
リポジトリルート/
├── .hikyaku.config            # 振る舞いの設定（必須）。ドキュメントの所在は含まない
├── AGENTS.md                  # 永続ドキュメントの索引ブロックが埋め込まれる
├── .tmp/                      # 作業中の控え（コミットしない）
│   ├── hikyaku-pr-{phase}.md  #   PR の本文の下書き（pr create が PR を作ったあとに消す。patch の下書きは合意として使い続けるので消さない）
│   ├── hikyaku-build-*.json   #   ビルドの入力・答え・Run ID の控え
│   ├── hikyaku-criteria-*.json     # 基準ごとの確認の記録（build criteria）
│   └── hikyaku-docs-review-*.json  # 既存の ADR・constraints の見直しで決めたこと（docs review）
├── .claude/
│   ├── rules/                 # パス指定の rule（サイクルと patch の PR で書く）
│   └── skills/                # このリポジトリのスキル
├── docs/                      # 永続ドキュメント（所在はリポジトリ規約に従う）
│   ├── overview.md
│   ├── constraints.md
│   └── adr/
└── docs/hikyaku/              # HIKYAKU_ROOT
    ├── document-guide.md      # 永続ドキュメントの所在を宣言（必須）
    ├── cycles.md              # サイクル索引（必須）
    ├── instructions.md        # ワークフロー独自の指示（任意）
    ├── .hikyaku.local         # 最後に作業したサイクル（git 管理対象外）
    ├── .gitignore             # .hikyaku.local と feedback/ の2行だけ
    ├── feedback/              # feedback export の書き出し（git 管理対象外）
    ├── progress.jsonl         # init の手順の進捗
    ├── patches/               # patch の記録（patch prune で古い月を消せる）
    │   └── {YYYYMM}/{slug}/
    │       └── progress.jsonl #   patch の手順の進捗
    └── cycles/
        ├── 001-user-auth/
        └── 002-billing/
```

永続ドキュメントは HIKYAKU_ROOT の外にあり、リポジトリ側の規約に従った場所に置きます。所在は `document-guide.md` が宣言します。

## HIKYAKU_ROOT 直下

| ファイル | 役割 | 書き換えるのは |
|---|---|---|
| `document-guide.md` | 永続ドキュメントの所在と管理主体。無ければ Hikyaku は動かない | init と、文書を足したサイクル・patch |
| `cycles.md` | サイクル索引。採番と、依存・重なりの判定はここから行う | `cycle new` / `cycle close` / `cycle depends` / `cycle link` / `external sync` |
| `instructions.md` | このリポジトリで Hikyaku を回すときの手順・前提（任意） | サイクルと patch の永続化 |
| `.hikyaku.local` | このチェックアウトで最後に作業したサイクル | `cycle use` |
| `feedback/{YYYYMMDD}.md` | Hikyaku へのフィードバックの書き出し。中身を含まない記録の集計と起票の下書き。送るかはユーザーが決める | `feedback export` |
| `.gitignore` | `.hikyaku.local` と `feedback/` の2行だけ | init |
| `progress.jsonl` | init の手順の進捗 | `hikyaku step`（report・restart・feedback） |

`.gitignore` に包括パターンを書かないでください。サイクルの文書は、すべてコミットして引き継ぎます。

`instructions.md` はインストラクションの優先順位で SKILL.md より上位にあり、スキルの挙動を上書きするための正規の場所です。並行するほかのサイクルも読むため、書き換えはコードと同じ PR で行い、マージした時点で効きます。

## サイクルディレクトリ

```
cycles/{NNN}-{slug}/
├── .hikyaku.config       # このサイクルだけの上書き（任意）
├── planning/
│   ├── user-stories.md   # 合意した要件と、基準ごとの出所
│   └── questions.md      # ユーザーへの問いと答え（企画・設計・ビルドを通して1つ。あるときだけ）
├── design/
│   ├── design-delta.md   # 決めたことと理由、壊れる量と条件、運用する人がすること
│   └── contracts.md      # 外との契約を変える場合のみ（API・DB スキーマ・イベント・保存形式など）
├── decisions.jsonl       # ユーザーが決めたことの一覧（問いへの答えと同意。CLI が写す）
└── progress.jsonl        # 手順の進捗（中断からの再開に使う）
```

残すのは、コード・差分・PR から復元できず、あとで読む人か手順が決まっているものだけです。ほかの文書がサイクルに残っていると、スクリプトが PR の手前で止めます（[成果物](../workflow/cycle.md#成果物)）。

ディレクトリ名は `{NNN}-{slug}` です。slug は英数字とハイフンに正規化されます（ブランチ名の解析を壊さないため）。`closed` になったサイクルのディレクトリも残します。PR 履歴から辿れることに価値があるためです。

`progress.jsonl` は、手順がどこまで進んだかの記録です。書くのは `hikyaku step`（report・restart・feedback）と、patch の記録を作る `patch start` だけで、スキルは書き換えません。PR を作ったあとの公開（publish）の記録だけは、コミットしない `progress.local.jsonl` に入ります。

`decisions.jsonl` は、ユーザーが決めたこと（問いへの答え・同意・異議への決定）と、あとの段でユーザーが決める事項（いつ決めるかつき）の記録です。書くのは CLI だけで、問いへの答えは `questions.md` から、同意はゲートの承認から写されます。

v3 までのサイクルのディレクトリには、`tasklist.md`・`build-{NN}/`・`planning/progress.jsonl`・`design/progress.jsonl`・`patches/` などが残っています。閉じたサイクルの記録として残し、消す必要はありません。進行中のまま v4 に更新したサイクルの扱いは [v3 → v4 移行ガイド](../migration/v3-to-v4.md) にあります。

## patch の記録

`{HIKYAKU_ROOT}/patches/{YYYYMM}/{slug}/` は [patch](../workflow/patch.md) の作業単位です。依頼・合意・検証結果は PR の本文にあり、ここに残るのは手順の記録（`progress.jsonl`）だけです。マージのたびに増えるので、ときどき `hikyaku patch prune` で古い月を消してください。

## cycles.md

| 列 | 意味 |
|---|---|
| `ID` | 3桁ゼロ埋めの採番 |
| `slug` | 英数字とハイフン。全履歴で一意ではない |
| `status` | `active` 進行中 / `closed` 完了 / `abandoned` 中止 |
| `profile` | v3 までのサイクルが選んだプロファイル。v4 では使わず、新しいサイクルでは `—` |
| `hikyaku` | 作成時の Hikyaku バージョン。ディレクトリ構造の解釈に使う。以後更新しない |
| `チケット` | このサイクルの発端になった外部チケット（人が作ったもの） |
| `外部` | Hikyaku が起票したサイクルの GitHub issue。可視化のためのビューで、判定には使わない |
| `依存` | 依存するサイクル。依存先が `active` の間は、このサイクルを始められない。`closed` か `abandoned` になれば始められる（[サイクル間の依存](../operations/multi-cycle.md#サイクル間の依存)） |
| `開始` / `完了` | 日付 |
| `要約` | 一行要約 |

列は並びではなく見出し名で読みます。列が増えても既存の `cycles.md` を読めなくなりません。

`status` のほかに、状態を表す列やファイルはありません。段階は文書の有無から、手順の現在地は `progress.jsonl` から、毎回導きます。保存した状態は、いずれ実際とずれるためです。

## ブランチ

構造は固定で、変えられるのは [`[branch]`](../configuration/config-file.md#branch) の `prefix` と `separator` だけです。現在地の導出にブランチ名を解析するためです。

| フェーズ | 形 | 例 |
|---|---|---|
| `init` | `{prefix}{separator}init` | `hikyaku/init`（サイクルに属さない） |
| `through` | `{prefix}{separator}{cycle}{separator}through` | `hikyaku/002-billing/through`（[サイクル](../workflow/cycle.md)） |
| `patch-YYYYMM-slug` | `{prefix}{separator}patch{separator}{YYYYMM}{separator}{slug}` | `hikyaku/patch/202611/list-sort` |

patch はサイクルより先に `patch{separator}` で見分けます。サイクル名は数字で始まるので重なりません。年月をブランチ名に含めるのは、ブランチ名から記録の場所（`patches/{YYYYMM}/{slug}/`）を一意に導くためです。

フェーズは閉じた集合です。これがブランチ名の解析を成立させています（prefix を前から、フェーズを後ろから剥がせばサイクルが残るので、slug がハイフンを含んでいても破綻しません）。
