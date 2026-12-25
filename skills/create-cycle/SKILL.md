---
name: create-cycle
description: "Hikyaku サイクル作成: チケットを起点に新しいサイクルを採番し、profile と、ルート設定の ask に並んだキー（base_branch / ブランチ規則 / PR タイトル / セッション名 / 外部投影先）を決めて cycles.md に登録する。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{slug}|{cycle}]"
---

# Hikyaku Create Cycle

新しいサイクル（PLAN → ARCHITECT → BUILD → CLOSE の1周）を作成する。

1サイクル = 1チケットを想定している。バックログ管理は Hikyaku のスコープ外で、
チケットは外部システム（GitHub issue など）に残る。

## 作業ステップ

Step 0〜3 はサイクルを作るまでの準備で、ここに書いてある。サイクルを作ったあとの手順は
`step next` が1手ずつ返す（Step 4 以降）。進捗の記録はサイクルのディレクトリに置くので、
サイクルができるまでは step に乗せられない。

### Step 0: 前提の確認

- [ ] 設定を解決する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" config --json
```

未初期化（`document-guide.md` が無い）の場合は `/hikyaku:init` を案内して終了する。

- [ ] `$ARGUMENTS[0]` が既存のサイクル（`NNN` か `NNN-slug`。`cycle list` に並ぶもの）なら、作成済みの
  サイクルの手順の再開（PLAN へ進むかの確認や、単独で終える PR の途中で中断した）。新しく作らずに
  `step next create {NNN}-{slug}` を呼び、返った1手から Step 4 の転送ループで続ける。`done` が返ったら
  再開するものは無いので、`/hikyaku:navigator` を案内して終える

- [ ] 進行中のサイクルを確認する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle list --active
```

`completed` のまま放置されているサイクルがあれば警告する（ブロックはしない）。
実装は済んでいるのに永続ドキュメントへの昇格が終わっていない状態で、この期間に
他サイクルが古い `overview` を「実装済みの現実」として読む危険がある。

```
⚠ サイクル 001-user-auth が completed のまま残っています。
  実装は完了していますが、永続ドキュメントへの昇格がまだです。
  先に /hikyaku:close-cycle を実行することを推奨します。
```

→ Step 1 へ。

### Step 1: サイクルの定義

- [ ] チケットを確認する。ユーザーが提示していなければ尋ねる
  - チケット番号・URL、または「チケット無し」
- [ ] slug を決める（英数字とハイフン。例: `billing`, `user-auth`）
  - 引数が slug の形の1語なら、それを使う（引数: `$ARGUMENTS`）。文章や URL ならチケットの内容として読み、slug には使わない
  - 無ければチケットの内容から提案し、確認を得る
- [ ] 一行要約を書く（cycles.md の索引に載る）
- [ ] サイクル間の依存があれば特定する
  - 依存はサイクルレベルに留める。ビルドレベルのクロスサイクル依存は扱わない
    （依存グラフが2次元になって破綻するため）
  - 依存が満たされた = 依存先サイクルが `closed` か、依存先の全ビルドの完了の記録がいま居るブランチの履歴に在る
- [ ] スパイク（マージしない比較の実験）のサイクルかを確かめる。planner・architect から分けたときはスパイクのサイクル。
  スパイクなら作成のコマンドに `--spike` を付ける。ビルドの実験のコードはマージされず、結果の文書だけがマージされる

→ Step 2 へ。

### Step 2: profile の選択（必須）

**必ずユーザーに明示的に選ばせる。** config の `profile` は推奨値の提示にすぎず、
無条件には採用しない。毎回意識して選ぶことを担保するため。

```
このサイクルの profile を選択してください（.hikyaku.config の設定: standard）

  express   承認を要件と plan + test-spec に絞り、設計案は AI の推奨を採る → 要件だけ握って任せたい
  economy   承認は残し、中間成果物のレビューを省く → 自分で見るのでレビューは要らない
  standard  全レビュー・各フェーズで承認 → 通常はこれ
  thorough  standard に確認と検証を足す → 影響範囲が大きく、慎重に進めたい
```

ゲートとレビューの内訳を聞かれたら、`node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" config --profile {profile}` の
出力を示す（内訳を覚えて答えない）。profile はサイクルの属性であり、作成時に決まって以後変わらない。

→ Step 3 へ。

### Step 3: 作成

- [ ] 差分を提示する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle new {slug} \
  --profile {profile} --ticket "{ticket}" --summary "{要約}" \
  --depends {依存サイクルID} [--spike] --dry-run
```

- [ ] 出力の `askAtCreate` が空でなければ、そのキーをユーザーに尋ねる

ルート設定の `ask` に並んでいるキーは、このサイクルの値をここで決めるという
意味なので、勝手に既定で通さない。出力に各キーの既定値と対応するオプションが
並ぶので、1つずつ尋ねてから、オプションを付けて `--dry-run` をやり直す。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle new {slug} \
  --profile {profile} --ticket "{ticket}" --summary "{要約}" \
  --base-branch {回答} --external {回答} --external-repo {回答} --dry-run
```

尋ねるときは、出力の既定値をそのまま採る選択肢も必ず提示する。profile と同じで、
ルート設定の値は推奨の提示にすぎない。何を答えてもそのサイクルの `.hikyaku.config`
に記録され、以後そのサイクルの全フェーズで使われる。

`askAtCreate` が空なら、この確認は飛ばす。`ask` に並んでいないキーは、
サイクルごとに決めるものではない。

- [ ] 内容を確認して実行する（`--dry-run` を外す）

スクリプトが採番し、ディレクトリを作り、cycles.md に追記する。決めた値があれば
`{サイクル}/.hikyaku.config` も書き出す。
cycles.md には作成時の Hikyaku バージョンも記録される。ディレクトリ構造や
ファイル形式は作成時に決まるため、後からそれを解釈するのに必要になる。

- [ ] 作業サイクルとして記録する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle use {NNN}-{slug}
```

- [ ] patch から引き継いだ場合（呼び出しで引き継ぎの内容を渡された）は、その内容を
  `{HIKYAKU_ROOT}/cycles/{NNN}-{slug}/planning/intake.md` に書く（形は
  `${CLAUDE_PLUGIN_ROOT}/skills/patch/references/templates.md` の「intake.md」）。cycles.md と一緒にコミットする。
  planner はこれを企画の入力として読む

→ Step 4 へ。

### Step 4 以降: step に従って進める

planner から代行された場合は、step に乗せずにここで終える。既に PLAN の途中なので、
そのまま planner へ戻る（PLAN へ進むかの確認もしない）。

それ以外は、ここから先の手順（PLAN へ進むかの確認 → plan のブランチで planner へ、または
単独で PR）を、`step next` が進捗から1手ずつ返す。**手順を自分で組み立てない。**

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" step next create {NNN}-{slug}
```

返った1手（directive）の種類ごとに動く。報告のコマンドは directive の「報告」にあるものを使う。

| 種類 | すること |
|---|---|
| `run` | 「指示」のファイルを読み、そのとおりに行う。終えたら `done` を報告する |
| `done` | 手順をすべて終えた。PLAN へ続けた場合は指示どおり planner を呼ぶ。単独で終えた場合は下の「完了の案内」へ |
| `stop` | メッセージをユーザーに伝えて終了する |

- `step report` は記録したあと、次の1手を返す。それに従って続ける
- 成果物や完了の条件、報告に添える値（`--pr`）は CLI が確かめ、足りなければ報告を受け付けない。
  メッセージに従って直す。報告を通すために、条件を満たしたふりをしたり別のステップとして報告したりしない
- `skipped` は、指示ファイルがスキップを指示する場合だけ。理由を `--reason` に書く
- 迷ったら `step next` を呼び直す。同じ状態なら同じ1手が返る
- 進捗は `{HIKYAKU_ROOT}/cycles/{NNN}-{slug}/progress.jsonl` に記録される。cycles.md と一緒にコミットする

### 完了の案内

単独で終えた場合は、次を案内する。

```
サイクル {NNN}-{slug} を作成しました（profile: {profile}）。

企画フェーズを開始するには、新しいセッションで:
/hikyaku:planner {NNN}-{slug}
```
