---
name: init
description: "Hikyaku 初期化: ワークスペースを作成し、リポジトリ既存の設計ドキュメントを document-guide.md に登録する。v1 からの移行もここで行う。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{HIKYAKU_ROOT}]"
---

# Hikyaku Init

Hikyaku ワークスペースを初期化する。このスキルは1つのリポジトリにつき原則1回だけ実行する。

## あなたの役割

`document-guide.md` を作ることがゴール。これは「どの永続ドキュメントが、どこに、
誰の管理で存在するか」を宣言する唯一の場所で、存在しなければ Hikyaku は動作しない。

機械的な雛形生成はスクリプトが行う。あなたの仕事はリポジトリを調べて、既存の
設計ドキュメントを見つけ、ユーザーと相談して guide に当てはめること。

## 作業ステップ

Step 0〜3 はワークスペースができる前の準備で、ここに書いてある。雛形を生成したあとの手順は
`step next` が1手ずつ返す（Step 4 以降）。

### Step 0: 既存ワークスペースの確認

- [ ] `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" doctor` を実行する

Node が v22.18.0 未満の場合はここで終了し、更新を案内する（型剥がしがフラグ無しで
有効になる最小バージョン）。`settings の ask / deny` の警告があれば、そのまま示す。conductor で非対話の子を
動かすと、その規則に当たる操作は拒否される。規則を外すかはユーザーが決めるので、こちらで settings を書き換えない。

- [ ] v2 の conductor の設定が残っていないか確かめる。`step` は設定を読むので、ルートの `.hikyaku.config` に
  v2 の `[conductor]` の設定（`provider`・`[conductor.claude]`・`[conductor.codex]`）が残っていると動かない。
  `doctor` が廃止キーを報告したとき、または移行の回を始める前に、次で変換案を出す

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" config migrate --dry-run
```

変換するものがあれば、出力（どのキーをどこへ移し、何を消すか）をそのままユーザーに示し、取り込むかを尋ねる。
取り込むかはユーザーの方針なので、こちらで決めない。衝突（移し先に別の値がある）で止まったら、
衝突を示して、どちらを残すかをユーザーに決めてもらう。

- 取り込む: `config migrate` を実行する
- 取り込まない: `config migrate --drop` を実行する（旧キーを消すだけ。残すとルートの設定を読むコマンドが止まり続ける）

どちらも `.hikyaku.config` の差分をユーザーに見せ、コミットは PR（`pr` の手順）に含める。
「ありません」と出たら何もしない。進行中のサイクルの `.hikyaku.config` に残っている分は手で同じ形に直す。

- [ ] 既に `document-guide.md` が存在する場合は、`step next` で初期化済みかを確かめる

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" step next init
```

`stop` が返ったら初期化済み（手順を終えている、または v2 までに初期化された）なので、
メッセージを伝えて終了する。それ以外は中断からの再開（雛形を生成した直後の中断を含む）なので、
返った1手から Step 4 の転送ループで続ける。

`stop` のメッセージが「v3 で廃止した論理名が残っています」と知らせていたら、移行が要る。
ユーザーに伝えて同意を得たら、案内されたコマンドで移行の回を始め、Step 4 の転送ループで続ける。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" step restart init --round migrate --reason "v3 への移行"
```

移行の回では、廃止した論理名の文書（`learnings` など）の中身を、重要度と置き場で振り分ける
（振り分け → 承認 → 書き込み → 索引 → PR）。判定は `doc-triager` エージェントに委任する。

→ Step 1 へ。

### Step 1: HIKYAKU_ROOT の決定

- [ ] 先に、既存の設計ドキュメントを探す（`docs/` `doc/` `adr/` `architecture/` `CONTRIBUTING.md` と、AGENTS.md / CLAUDE.md の
  ドキュメント規約）。v1 のワークスペースと、`doctor` が報告した要対応の項目も見る
- [ ] **登録する文書も、v1 も、要対応の項目も無ければ、確認を1回にまとめる。** 次を示して、このまま進めてよいかを1回だけ尋ねる

```
既存の設計ドキュメントは見つかりませんでした。既定のまま初期化してよいですか？

- HIKYAKU_ROOT: {引数で指定されたパス。無ければ docs/hikyaku}
- 永続ドキュメント: どれも「未作成」で登録し、必要になったときに作ります
- {AGENTS.md。無くて CLAUDE.md があれば CLAUDE.md}: Hikyaku の索引を、マーカーで囲んで{追記します / 新しく作ります}
- （依存関係のインストールが要るとき）conductor の子の準備のコマンド: `{候補}` を設定に入れます
- `hikyaku/init` ブランチで PR を作ります

変えたいところがあれば教えてください（無ければ「OK」だけで進めます）。
```

  - 答えが「OK」なら、以降の cleanup の準備のコマンドの確認・register の確認・link-approval・ブランチの確認では尋ね直さず、この答えを使う。
    link-approval は、`docs link --dry-run` の差分がマーカーの中だけであることを確かめて、この答えを `--input` に添えて `approved` を報告する
  - 途中で示した内容と違うことが分かったら（登録すべき文書が見つかった、索引の外が変わる、別の作業ブランチに居るなど）、
    そこだけを尋ねる
- [ ] 1つでもあれば、`$ARGUMENTS[0]` のパスを使い、未指定ならユーザーに尋ねる（デフォルト: `docs/hikyaku`）。以降の手順でそれぞれ確認する

HIKYAKU_ROOT にはサイクルの成果物だけを置く。永続ドキュメントはリポジトリ側の
規約に従った場所（`docs/` など）に置き、guide から参照する。

→ Step 2 へ。

### Step 2: v1 構造の検出（該当時のみ）

指定されたパスの直下に `planning/` や `build-01/` があれば、Hikyaku v1 のワークスペースである。
`${CLAUDE_PLUGIN_ROOT}/skills/init/references/v1.md`（[v1.md](references/v1.md)）に従って、
ユーザーと扱いを決める。無ければ飛ばす。

→ Step 3 へ。

### Step 3: 雛形の生成

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" init --root {HIKYAKU_ROOT}
```

生成するのは次の4つ。

| ファイル | 役割 |
|---|---|
| リポジトリルート/`.hikyaku.config` | 設定のベース（必須）。`hikyaku_root` の唯一の宣言先 |
| `{HIKYAKU_ROOT}/cycles.md` | サイクル索引 |
| `{HIKYAKU_ROOT}/document-guide.md` | ドキュメントガイドの雛形 |
| `{HIKYAKU_ROOT}/.gitignore` | `.hikyaku.local` と `feedback/` の2行だけ（既にあれば無い行だけ追記する） |

予測ピークの見積もりのガイド（`{HIKYAKU_ROOT}/token-guide/guide.md`）は生成しない。無ければプラグインの
標準のガイドで見積もり、`/hikyaku:token-guide` で補正するときに作られる。

出た警告は、Step 4 の最初の手順（cleanup）で扱う。

→ Step 4 へ。

### Step 4 以降: step に従って進める

ここから先の手順（警告の後始末 → 既存ドキュメントの登録 → AGENTS.md への索引の承認と書き込み →
PR）は、`step next` が進捗から1手ずつ返す。**手順を自分で組み立てない。**

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" step next init
```

返った1手（directive）の種類ごとに動く。報告のコマンドは directive の「報告」にあるものを使う。

| 種類 | すること |
|---|---|
| `run` | 「指示」のファイルを読み、そのとおりに行う。終えたら `done` を報告する |
| `gate` | 「指示」のファイルを読み、ユーザーに提示して承認を求める。承認されたら `approved`、直す指示なら `rejected` を報告する。どちらも `--input` にユーザーの答えを添える。`rejected` のあとは答えを反映し、`step next` に従って提示し直す |
| `stop` | メッセージをユーザーに伝えて終了する。`pr` の報告のあとに返るものは、完了の案内のあとでよい |

- `step report` は記録したあと、次の1手を返す。それに従って続ける
- 成果物や完了の条件、報告に添える値（`--pr`）は CLI が確かめ、足りなければ報告を受け付けない。
  メッセージに従って直す。報告を通すために、条件を満たしたふりをしたり別のステップとして報告したりしない
- 承認したあとのファイルの変更は Git の履歴で追う。承認を取り直すと決めたら、作り直したステップを
  `done` で報告し直す。そこから後ろはやり直しになる
- 再開したとき、前のステップで会話の中に作った成果（提示した割り当てなど）が手元に無ければ、
  そのステップを `done` で報告し直してやり直す
- 迷ったら `step next` を呼び直す。同じ状態なら同じ1手が返る
- 進捗は `{HIKYAKU_ROOT}/progress.jsonl` に記録される。コミットは `pr` の指示に従い、PR に含める

### 完了の案内

完了の案内は最後のステップ（`pr`）の指示にある。`pr` を報告したあとは、初期化済みを示す `stop` が返る。
