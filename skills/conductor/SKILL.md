---
name: conductor
description: "Hikyaku 監督: PLAN 済みのサイクルを、ARCHITECT → BUILD を非対話の子セッション（claude -p）に実行させて進める。子の問いには監督が答え、取り返しのつかない判断だけをユーザーに上げる。モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。"
user-invocable: true
argument-hint: "[{cycle}]"
---

# Hikyaku Conductor

PLAN を終えたサイクルを、ARCHITECT から最後のビルドまで進める。あなたは**監督**で、
各フェーズは非対話の**子セッション**（`claude -p`）が既存のスキルのまま実行する。

```
/hikyaku:planner       → ユーザーと要件をすり合わせる（conductor の対象外）
/hikyaku:conductor     → architect → build-01 → build-02 … を子に実行させる  ← あなたはここ
                          各 PR は conductor ブランチへ向け、監督が取り込む
（ユーザーが conductor ブランチ → デフォルトブランチの PR をマージ）
/hikyaku:conductor     → close-cycle を子に実行させる
```

**あなたの仕事は、子の手順を進め、問いに答えること。** 実装はしない。成果物を書き換えない。
コミットもしない。行う git 操作は、conductor ブランチの用意と、子の PR の conductor ブランチへの
取り込みと、依存しているサイクルの成果（デフォルトブランチ）の取り込みだけ（子の worktree は `conductor worktree` が作る・外す）。

## 原則

- **状態は保存しない。** 次に何をするかは毎回 `cycle status` / `next` から導く。子の session-id も
  記録しない。監督のセッションが落ちたら、子を新しく起動し直せば、子が `step next` で progress.jsonl から続きを導く
- **子の報告をそのまま信じない。** 「検証の義務」を必ず行う
- **デフォルトブランチにはマージしない。** サイクルの統合ブランチ（conductor ブランチ）を1本切り、
  各フェーズのブランチはそこから切って PR もそこへ向ける。子の PR を conductor ブランチに取り込むのは
  監督、conductor ブランチをデフォルトブランチへマージするのはユーザー
- **委任の範囲を固定する。** Step 0 でユーザーと合意したときの `digest` を、以後のすべての
  `conductor launch` / `parse` に `--expect-digest` で渡す。子が `.hikyaku.config` を書き換えて
  権限や振り分けが変わっていれば、CLI がエラーで止まる。そのときはユーザーに上げる
- **監督のターンとコンテキストを小さく保つ。** 監督のコンテキストは全ビルドを通して残り、ターンのたびに読み直される
  - plan.md・test-spec.md・設計の文書・差分の全文を自分で読まない。スクリプトが出す事実（`gate brief`・`diff facts`）で判断し、
    それで決められないときだけ、確かめたい問いとパスをサブエージェントに渡して結論を受け取る
  - ユーザーへの報告は節目だけにする: 委任の合意、待っている問い、障害、最後の PR、完了。起動・再開・取り込みの
    たびの進捗は書かず、ツールの呼び出しだけを続ける。進捗を尋ねられたら `cycle status` から答える
  - 続けて打てるコマンドは1回の応答にまとめる（結果を見ないと決められないものだけを分ける）。完了の通知が複数
    届いていれば、解析（`conductor parse`）をまとめて実行してから、1件ずつ判断する
- **子の自由文から問いを推測しない。** 判断の起点は常に `conductor parse` の結果
- **子の手順の位置は `conductor parse` の `step` で読む。** 子が最後に進めた作業単位の次の1手
  （`step next` と同じ判定）が入る。progress.jsonl を自分で読んで位置を判断しない
- **子は常に作業単位（architect / build-NN / close）の worktree で動く。** `conductor worktree add` が作り、
  返った `path` を `{path}` と書く。**監督の Bash の作業ディレクトリは、メインの作業ツリー（conductor ブランチ）から
  動かさない**（取り込みの git をそこで行うため）
  - 子の作業単位を読む Hikyaku CLI には `--cwd {path}` を付ける（`conductor launch` / `parse`・`cycle status`・
    `branch verify`・`ledger consent-list`・`pr create` など）。`launch` は `{path}` の外では組み立てを拒む
  - worktree の中の git は `git -C {path} …`、テストは `cd {path} && {テストのコマンド}` を `run_in_background` で実行する
    （前景の `cd` は監督の作業ディレクトリを動かす。サブシェル `( … )` は許可の確認にかかる）。
    子の成果物は `{path}` の下で読む
- **ビルドの並列数は `conductor asks` の `parallel` に従う。** 何を今起動するかは `conductor slots` が決め、
  監督は選ばない（並列数が 1 でも同じ）。architect・close-cycle は常に1つずつ
- **走りきる。** ユーザーに上げる問いは、その場で尋ねずに子に記録させ（`--escalate`）、それに依存しない
  ビルドを先に進める。待っている問いは、走っている子も着手できるビルドも無くなったときにまとめて尋ねる
  （走っている子がいる間に答えを待って止まると、その子の完了を処理できない）。待ちは
  `conductor waiting` が記録から導く（保存しない）。障害（error）・2回目の violation・stepProblems・
  `check-pr` の不合格は、従来どおりその場でユーザーに上げる
- **監督は安全側にだけ倒す。** 監督の答えは `conductor launch --from supervisor` で渡し、CLI が
  安全側の値（`ask.safe`）・リスクの申告・上限を検査する。拒まれたら答えずにユーザーに上げる

## 作業ステップ

### Step 0: 前提の確認と委任の合意

- [ ] 設定と対象サイクルを解決する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" config {cycle} --require-cycle --json
```

- 未初期化（`.hikyaku.config` が無い等）なら、`/hikyaku:init` を先に実行するよう伝えて**終了**する
- サイクルを決められなければ、進行中サイクルの一覧を示してユーザーに尋ねる

- [ ] サイクルの状態を確認する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" cycle status {cycle} --json
```

| `phase` | 対応 |
|---|---|
| `planning` | `/hikyaku:planner {cycle}` を先に実行するよう伝えて**終了**する。要件のすり合わせはユーザーが対話で行う |
| `closed` / `abandoned` | 何もせず**終了**する |
| それ以外 | 続ける |

- [ ] 委任される範囲と、子に許可するツールを取得する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor asks {cycle} --json
```

出力の `digest` を控える（以後のすべての `launch` / `parse` に渡す）。

- [ ] このリポジトリの指示を読む。`context` が返す「ワークフロー」の instructions.md（あれば）を読み、AGENTS.md・
  CLAUDE.md とあわせて、人に選ばせると定めている判断を控える（「問いへの答え方」で使う。指示はスキルより優先する）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" context architect {cycle}
```

- [ ] 子がテストを実行できるかを確認する
  - テストのコマンドを AGENTS.md / README / package.json などから引く
  - `asks` の `allowedTools` で許可されているかを照合する
    （既定はファイル操作と Hikyaku CLI の実行などだけで、`git`・`gh`・`npm test` / `node --test` は含まない）
  - 許可されていなければ、下の確認に「テストのコマンドは auto モードの安全判定にかかり、止められると builder は
    ローカル検証で blocked になる。判定を通さずに許可するなら `[conductor] allowed_tools` に足してコミットする」と添える
  - `asks` の `permissionConflicts` があれば、下の確認に1件ずつ添える。settings の `ask` に当たる操作は子では尋ねられずに
    拒否され、`deny` は allow より優先する。子に使わせるなら settings の規則を外すか、許可しないかをユーザーが決める
  - テストに依存関係のインストール（`node_modules` など gitignore されたもの）が要るのに、`asks` の `worktreeSetup` が
    null なら、下の確認に「子の worktree には依存関係が無い。`[conductor] worktree_setup` にインストールのコマンドを書いて
    コミットする」と添える

- [ ] **ユーザーに1回だけ確認する**。次を本文で示し、進めてよいかを尋ねてターンを終える（前提が問いと選択肢に
  収まらないので `AskUserQuestion` は使わない。「ユーザーに上げるとき」）

```
サイクル {cycle}（profile: {profile}）を {ARCHITECT / BUILD / CLOSE} から進めます。
planning/user-stories.md を承認済みの要件として扱います。
監督が判断する問い: {asks の出力}
ユーザーに上げる問い: {asks の出力（同意ゲートを含む）}、回によって同意になるゲート（consentWhen）、およびスコープを広げる回答が要る問い
子のモデル: {asks の出力の models。null は「既定」と書く}
レビューとサブエージェントのモデル: {asks のテキスト出力の「レビューのモデル」「サブエージェントのモデル」の行}
ビルドの並列数: {asks の出力の parallel}
子の作業場所: 作業単位ごとの worktree（.claude/worktrees/）。作った直後の準備: {asks の出力の worktreeSetup。null は「なし」}
フェーズの PR のレビュアーと、待つ上限: {asks の出力の review}
最後の PR のレビュアー: {asks の出力の review.finalReviewers}
問いの扱い: {asks の出力の queueing}
事後同意: {asks の出力の deferredConsent。有効 / 無効（reason） / 選んでいない}
  （有効なら: 上限を超える受け入れは各フェーズで止めず、最後のビルドの同意ゲートで一覧にしてユーザーに尋ねます）
各フェーズの PR は conductor ブランチ（{conductor}）に向け、監督が取り込みます。
取り込んだフェーズのブランチは削除します。この環境でリモートのブランチを削除できなければ、残したまま進めて最後に一覧で示します。
デフォルトブランチにはマージしません。最後のビルドが終わったら、{conductor} → デフォルトブランチの
PR を作って止まります。
```

同意ゲートは監督に委任しない。子がそこで止まったら、ユーザーに上げる。断られたら**終了**する。
想定と違う振り分けを望まれたら、`.hikyaku.config` の `[conductor] escalate` / `delegate` を案内する。

→ Step 1 へ。

### Step 1: 次の作業を決める

- [ ] メインの作業ツリーを conductor ブランチに置き（Step 2 の前半）、`cycle status {cycle} --json` を実行して次の表で決める
  （`completed` から先は、conductor ブランチがマージされたあと。そのときはデフォルトブランチを最新にした上で見る）

| 状態 | 次の作業 |
|---|---|
| `architecting` | `cycleDependencies` に `spike` が true のものがあれば、スパイクのサイクルの完了を待つ（設計に着手しない）。`reason` を示してユーザーに上げる。`conductor waiting` に architect の問いがあれば「待っている問いを尋ねる」へ。どちらも無ければ Step 2（`architect`）→ Step 3 |
| `building` | 「ビルドを起動する」へ |
| `completed` | `conductor waiting` に `close` の問いがあれば「待っている問いを尋ねる」へ。無ければ Step 2（`close`）→ Step 3（`close-cycle`） |
| `closed` | Step 5 へ |

#### ビルドを起動する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor slots {cycle} --json
```

- `stale`（取り込んだあとに外し損ねた worktree）があれば、`conductor worktree remove {build} {cycle}` で外す
- `inFlight` のうち、この会話で子が走っていないもの（監督が落ちて起動し直したとき）は、その worktree で
  新しい session で起動する（Step 3。`returned` が true なら `architect {cycle} build-NN`、そうでなければ `builder`）。
  子は `step next` で続きから進む
- `launch` のビルドごとに Step 2（`build-NN`）→ Step 3 で起動する。起動したら、ほかのビルドの起動に戻る
  （子の完了は待たない）
- `cycleDependencies` があれば（依存しているサイクルの成果が conductor ブランチに無い。どのビルドも起動されない）、
  走っている子がいなくなってから「依存しているサイクルの成果を取り込む」へ
- `idle` が true なら、`waitingItems` があれば「待っている問いを尋ねる」へ。無ければ、`tasklist read {cycle}` で
  全ビルドが完了なら Step 4、それ以外は slots の出力（`held`）を示してユーザーに上げる
- それ以外は、走っている子の完了の通知を待つ（ポーリングしない）。通知が来た子ごとに Step 3 の解析から処理する。
  取り込みは1件ずつ行い、その間に届いた通知はあとでまとめて処理する。待つあいだは何も報告せずにターンを終える

#### 依存しているサイクルの成果を取り込む

`slots` の `cycleDependencies` の `onBase` がすべて true なら、依存先の成果はデフォルトブランチ（`baseBranch`）に入っている。
メインの作業ツリー（conductor ブランチ）で取り込み、テストを再実行してから push する。

```bash
git fetch origin {baseBranch}
git merge --no-ff origin/{baseBranch} -m "依存しているサイクル（{name}）の成果を conductor に取り込む"
git push origin {conductor}
```

- マージのあと、push の前にテストを `run_in_background` で再実行する。マージが衝突したら `git merge --abort` で
  やめ、テストが落ちたら push せずに `git reset --hard ORIG_HEAD` で戻し、どちらもユーザーに上げる（解消は成果物の書き換えなので行わない）
- 取り込んだら「ビルドを起動する」へ戻る
- `onBase` が false の依存先があれば取り込まない。`reason` を示し、依存先のマージを待つかをユーザーに上げる
  （中止された依存先は、依存を外すかをユーザーが決める）

#### 待っている問いを尋ねる

`slots` の `idle` が true のとき（architect・close の待ちは、ビルドが走っていないときに出る）にだけ尋ねる。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor waiting {cycle} --json
```

子の問いの前提（子の出力・成果物・それまでの判断）はユーザーに伝わっていないので、「ユーザーに上げるとき」に従い、
`AskUserQuestion` を使わずに本文で説明してから尋ねる。

- [ ] 判断に必要な情報を集める
  - 進捗: メインの作業ツリー（conductor ブランチ）での `cycle status {cycle}` と、`conductor waiting` のテキスト出力
  - これまでの判断: `ledger answers {cycle}`（監督が答えた問い）と、この会話でユーザーが答えた問い
  - 各問いの本文・選択肢・推奨: 問いを出した子の記録先（builder なら `build-NN/questions.md`、architect なら
    `design/design-questions.md`。`source` のブランチの上にある）から読む
  - 問いが指す成果物の記述（issue.md の受け入れ基準、design-delta の該当節など）
- [ ] `items` の問いを、「ユーザーに上げるとき」の本文の形でまとめて示す。監督が自分で答えなかった理由は会話に
  控えたものを示し、無ければ `conductor asks` の振り分けから示す
  - `ask` が `deferred-consent` の待ち（最後のビルドの同意ゲート）は、先にそのビルドの worktree を Step 2 で用意し
    （答えを待つ blocked で外しているため）、conductor ブランチを取り込んでから、その worktree で次の出力を要約せずに示し、
    **項目ごとに**ユーザーの決定（同意 / 退ける など）を受け取る。高として扱う異議には、ユーザーが受け入れると書いた言葉も受け取る

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" ledger consent-list build-NN {cycle} --all --full --cwd {path}
```

  （`--all` は、最後のビルドの子の同意ゲートと同じくサイクル全体の項目を並べるため）
  - `conductor waiting` の `pending`（止まってはいないが、ユーザーが決める未決の事項。受け入れたリスクなど）のうち、同じ話題のものは
    ID と要約を並べて一緒に決めてもらう
- [ ] 返事を問いごとに対応づける（「ユーザーに上げるとき」）。返事が `pending` の事項にも答えていれば、その ID も `--closes` に足す
  （足さないと子は決定を記録できず、答えたのに未決のまま PR と CLOSE に残って、同じことを尋ね直すことになる）
- [ ] 答えを渡すビルドを `conductor slots {cycle} --answered {build,...} --json` に渡し、`launch` に返ったビルドだけを
  再開する（並列数と事後同意の制限は再開にも効く）。残りのビルドの答えは会話に控え、次に `launch` に返ったときに渡す。
  architect・close の待ちはそのまま再開する
- [ ] 再開する作業単位（`source` の `origin/` を除いたブランチの単位。`build-NN`・`architect`・差し戻しの再設計ならその
  ビルド・`close`）ごとに、Step 2 で worktree を用意し（残っているブランチから作り直す）、conductor ブランチを取り込む
  （`git -C {path} merge {conductor}` と `git -C {path} push`。close では取り込まない）。取り込みで衝突したら、ユーザーに上げる
- [ ] 答えをスクラッチパッドのファイルに `回答（ユーザーの判断）: …` の形で書き、`--from user --closes {待ちの ID}` で
  子を再開する。session-id が会話に無ければ（監督が落ちた後など）、`--resume` を外して新しく起動する
  （`--from` を添えれば初回の起動でも `--message` を渡せる）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor launch {phase} {cycle} [{build}] --cwd {path} \
  [--resume {sessionId}] --message {回答ファイル} --from user --closes {ID,...} --expect-digest {digest} --json
```

  - 結果は Step 3 の解析から処理する。`--closes` に渡せるのは、worktree の記録にある、ユーザーが決める未決の事項
    （答えを待つ問いは、再開する子の作業単位のものだけ）と、再開する子の同意ゲートの項目（conductor ブランチを取り込む前に再開すると拒まれる）
  - `deferred-consent` の待ちは、`--closes` に待ちの ID と同意の項目の ID をすべて渡す。回答ファイルには項目ごとの
    ユーザーの決定を、ID を添えて書く（子が項目ごとに `ledger decide --by user` で記録する）
  - close の G10 の待ちで、子の問いにユーザーが決める未決の事項（G10 の `userItems`）が並んでいれば、`--closes` に待ちの ID と
    それらの事項の ID をすべて渡す。渡さないと、子は事項の決定を記録できず `cycle close` で止まる
  - 答えを渡し終えたら Step 1 へ

### Step 2: worktree を用意する

子に `branch` の問いを出させないため、**子を起動する前に**作業単位の worktree を用意する。

- [ ] conductor ブランチを用意する（close-cycle では不要）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" branch verify conductor {cycle} --json
```

`expected` が conductor ブランチの名前。既にあれば（ローカルか origin に）メインの作業ツリーをそれに切り替えて最新にする
（`git pull --ff-only`）。無ければ、デフォルトブランチを最新にしてから `git switch -c {expected}` で作り、push する。
plan の PR がまだマージされていなければ、デフォルトブランチではなく plan のブランチから作る
（plan の成果物が無いと architect が始められない。plan の変更も最後の PR に含まれる）。

- [ ] 作業単位の worktree を用意する（`{unit}` は `architect` / `build-NN` / `close`）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor worktree add {unit} {cycle} --expect-digest {digest} --json
```

  - ブランチは、残っていればそれを、無ければ architect / build は conductor ブランチから、close はベースブランチから作る
  - `created` が false なら、前の子がその worktree で途中まで進めている（監督が落ちた後など）。session-id が会話に
    無ければ、Step 3 で新しい session で起動する
  - `[conductor] worktree_setup` の準備が失敗したら（終了コード 1）、出力を示してユーザーに上げる。子は起動しない。
    直ったら `conductor worktree setup {unit} {cycle} --expect-digest {digest}` でやり直す

- [ ] ブランチを確かめる

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" branch verify {unit} {cycle} --cwd {path} --json
```

`ok: true` を確認する。architect / build では、出力の `prBase` が conductor ブランチになっていることも確認する
（子が作る PR の向き先になる）。`baseResolved: false`（終了コード 2）なら、デフォルトブランチを決められず `prBase` が
分からないので、子を起動せずに出力の案内（`base_branch` の設定か `git remote set-head origin --auto`）をユーザーに示して上げる。

**差し戻しの再設計（`returned`）では worktree を作らない。** 差し戻されたビルドの worktree で architect を起動する。

### Step 3: 子を起動して結果を処理する

- [ ] 起動コマンドを組み立てる

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor launch {architect|builder|close-cycle} {cycle} [{build}] \
  --cwd {path} --expect-digest {digest} --json
```

- [ ] 返ってきた `command` を **Bash の `run_in_background` で実行**する（`timeout` は最大値にする）
  - `command` は `cd {path} && claude -p …` の形で、そのまま実行する（書き換えると許可ルール `Bash(claude -p:*)` に
    当たらなくなる）。バックグラウンドの実行なので、監督の作業ディレクトリは動かない
  - 子は10分を超えうる。フォアグラウンドで待たない。完了の通知を待ち、ポーリングしない
  - 起動が許可ルールで拒否されたら、`Bash(claude -p:*)` を許可するようユーザーに案内して止まる
- [ ] 完了したら結果を解析する。`{出力ファイル}` は、完了の通知にあるバックグラウンドの実行の出力ファイル

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor parse {出力ファイル} {cycle} --cwd {path} --expect-digest {digest} \
  [--expect-answer {answerToken}] --json
```

監督の答え（`--from supervisor`）で再開した子の結果は、そのときの launch の `answerToken` を `--expect-answer` に
渡して読む。子が監督の答えを記録せずに進めていれば、`stepProblems` に入る。

`outcome` で分岐する。その前に `stepProblems` を見る。

- **`stepProblems` が空でなければ、`outcome` で分岐しない。** 子のブロックと手順の位置が食い違っている
  （done なのに手順が終わっていない、G8 で止まったのに手順がそのゲートに居ない、など）。violation と
  同じく、1回目は同じ session-id で `--notice` で再開し、「`step next` で現在地を確かめ、返った1手から続けてください。
  {stepProblems の内容}」とだけ伝える。ただし `--expect-answer` の食い違い（監督の答えの記録が無い）の1回目は、
  同じ答え（`--from supervisor --ask --choice` と申告）で再開し直し、次の parse には新しい `answerToken` を渡す。
  2回目も食い違えば、`stepProblems` と `body` を示してユーザーに上げる。`--cwd` の付け忘れ（記録が別の worktree にある）
  なら、示された `--cwd` で読み直す
- 障害・2回目の violation・stepProblems・`check-pr` の不合格をその場で尋ねている間も、ほかの子は走り続ける。
  返事を待つ間に届いた通知は処理する（「ユーザーに上げるとき」）

#### gate

`ask.handler` で分岐する。

- **`supervisor`**: 「問いへの答え方」に従って判断する。ただし、そこに書いたユーザーに上げる条件に
  当たれば `user` と同じに扱う。ゲート（`step.kind` が `gate`）なら、判断の材料は「問いへの答え方」の表のコマンドの
  出力と子のブロックの本文で、成果物の全文は読まない。承認の観点が分からないときだけ `step.read` の指示ファイルを読む。答えの値は `ask.safe.safe` から選ぶ（迷ったら
  `ask.safe.default`）。`ask.declaresRisk` の問いで受け入れうる答え（questions、review-findings の `proceed`）には、
  受け入れるリスクの申告（`--harm 高|中 --premises <ref,...>`、無ければ `--no-risk`）を添える
- **`user`**: その場では尋ねず、子に問いを記録させる。同意ゲート（`ask.category` が `consent`）も
  こちらに固定され、監督は答えない。自分で答えなかった理由（ユーザーに固定された種別、`escalate` の設定、
  「問いへの答え方」の上げる条件、launch が拒んだ理由）を会話に控える（「待っている問いを尋ねる」で示す）

```bash
# supervisor: 監督の答え（拒まれたら答えずに、下の user の手順でユーザーに上げる）
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor launch {phase} {cycle} [{build}] --cwd {path} \
  --resume {sessionId} --message {回答ファイル} --from supervisor --ask {id} [--choice {値}] \
  [--harm 高|中 --premises {ref,...} | --no-risk] --expect-digest {digest} --json

# user: 子に問いを記録させ、答えを待つ blocked で終えさせる
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor launch {phase} {cycle} [{build}] --cwd {path} \
  --resume {sessionId} --escalate --ask {id} --expect-digest {digest} --json
```

launch が `--from supervisor` を拒んだら（ユーザーが答える問い、安全側でない値、申告の無い受け入れ、上限を
超える申告）、答えを変えて通そうとせず、`--escalate` でユーザーに上げる。

上限を超える申告でも、事後同意が有効で、子に同意ゲートの置き場があり（PR を作る前の architect・最後以外のビルドの
子と、同意ゲートの手前の最後のビルドの子。差し戻しの回は除く）、前提が宣言の参照だけなら、launch は受け付ける。子は答えを記録するときに、その
受け入れを risk の事項として積み（スクリプトが書く）、最後のビルドの同意ゲートでユーザーが決める。監督が答えを
軽くして通すための経路ではないので、上限を超えるかどうかで答えを変えない。

回答ファイルの書式（監督が判断した場合）:

```
回答（委任された判断）: {回答。選択肢があればどれを選んだか}
根拠: {どの成果物の、どの記述に基づくか}
```

子は「委任された判断」を非対話規約に従って記録する。ユーザーの答えは「待っている問いを尋ねる」で渡す。

→ 再開した子の結果を、また Step 3 の解析から処理する。

#### done

`stepProblems` が空なら、子の手順は `step` の作業単位で終わっている（`step.kind` が `done`）。

- [ ] 「検証の義務」のうち、そのフェーズの done に当たるものを行う（テストは `{path}` で再実行する）
- [ ] 問題があれば、「問いへの答え方」の害の重さの基準で分ける。害が低い逸脱は止めずに控えて最後の PR に並べ、それ以外はユーザーに
  上げる（どちらも自分で直さない）。テストの失敗と、説明の無いテストの後退は、害が低くても上げる
- [ ] 子の architect / builder の PR を取り込む前に、監督として公開する

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr ready {architect|build-NN} {cycle} --pr {PR} --for-merge
```

  失敗したら取り込まず、エラーをユーザーに示して止まる。公開後の `check-pr` で Draft に戻っていたら、
  再び Ready にせず、その検証結果をユーザーに上げる。
- [ ] 子が PR を作っていれば（architect / builder）、取り込む前にその PR を検証する。レビューや CI を待つので、
  **Bash の `run_in_background` で実行する**（`timeout` は最大値にする）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor check-pr {PR の番号か URL} {cycle} --wait --json
```

  - 確かめるのは、**マージ先が conductor ブランチであること**、PR が開いていること、**Draft でない
    （Ready for Review の）こと**、**レビューの依頼が残っていないこと**、**未解決のレビュースレッドが
    無いこと**、**CI が失敗も待機もしていないこと**、**conductor ブランチと衝突していないこと**。`[conductor] require_approval = true` なら、1人以上の
    承認があり変更の要求が残っていないことも求める（既定では承認は不問）。満たしていなければ
    終了コード 2 になり、理由が `problems` に入る
  - 取り込みはローカルの `git merge` と push で行うので、GitHub のブランチ保護や必須チェックは働かない。
    この検証がその代わりになる
  - 子が作った PR には、`[conductor] phase_reviewers` のレビュアーが、子の `pr request-reviewers` で
    アサインされている（設定が空なら何も依頼されない）
  - `--wait` は、待てば解消しうる問題（CI の実行中、レビューの依頼が残っている）だけで止まっているあいだ、
    確かめ直す。上限は `[conductor] review_timeout`（既定 15 分。0 なら待たない）。上限を超えると
    `timedOut: true` で終了コード 2 になる。Draft・未解決の指摘・CI の失敗・マージ先の食い違い・衝突は、待っても
    解消しないので、見つけた時点で返る（GitHub が衝突の有無を計算しているあいだは待つ）
  - **未解決のレビュースレッド**（`threads.unresolved`）があれば、取り込まない。指摘の場所・投稿者・URL を
    ユーザーに示して上げる。**監督は指摘に自分で対応せず、子を再開して直させることもしない**。ユーザーが対応するか、
    同意して resolve したら、`check-pr` をやり直す
  - Draft・承認の不足・CI の失敗・マージ先の食い違い・待機の上限超過も、取り込まずに `problems` を示して
    ユーザーに上げる（`gh pr ready` で Draft を外したり、依頼を取り下げたりしない）。ユーザーが対応したら
    `check-pr` をやり直す
  - 不合格の理由が **conductor ブランチとの衝突だけ**（`conflictOnly` が true）なら、ユーザーに上げる前に、そのビルドの子に統合させる
    （下の「統合の回」）
  - **終了コード 1**（`gh` の応答に必須のフィールドが無い、型が違う、取得できないなど、状態を判定できなかった）
    も、取り込まない。判定できなかった PR を、CI なし・依頼なし・Ready として合格させない。エラーの内容を
    ユーザーに示して上げる
  - `none`（CI が1つも無い）は失敗にならない。PR を作った直後にチェックがまだ登録されていない場合は、
    `--wait` が最初の少しのあいだ待ってから判定するので、再実行は要らない。`none` で通ったら、最後の PR の
    本文に「フェーズの PR に CI が走っていなかった」と書く
  - 結果の `headSha` は、検証した PR の head のコミット。取り込みにはブランチ名ではなくこれを使う

- [ ] 検証を通った PR を conductor ブランチに取り込む（メインの作業ツリーで行う）

```bash
git fetch origin {フェーズのブランチ}
git rev-parse {フェーズのブランチ} origin/{フェーズのブランチ}
git merge-base --is-ancestor {conductor} {headSha}
```

  - 2行とも `headSha` と一致することを確かめる。一致しなければ取り込まず、ユーザーに上げる。
    ローカルに push されていないコミットがある、または検証のあとに push されたコミットがあるので、
    検証していないコミットを取り込むことになる。`check-pr` をやり直すかはユーザーが決める
  - `merge-base --is-ancestor` が偽（終了コード 1）なら、そのフェーズを切ったあとにほかのビルドを conductor ブランチへ
    取り込んでいる（並列実行）。下のマージのあと、push の前に conductor ブランチでテストを再実行する。並べたビルド同士の
    組み合わせは、どちらの PR の CI も確かめていない。失敗したら push せずにユーザーに上げる
  - マージが衝突したら、`git merge --abort` で取り込みをやめ、push しない。再実行したテストが落ちたときも、
    `git reset --hard ORIG_HEAD` で取り込みを戻し、push しない。どちらも、ユーザーに上げる前にそのビルドの子に統合させる
    （下の「統合の回」）。衝突の解消もテストの期待値の変更も成果物の書き換えなので、監督は行わない

```bash
git pull --ff-only
git merge --no-ff {headSha} -m "{フェーズ} を conductor に取り込む（{PR の URL}）"
git push origin {conductor}
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor worktree remove {unit} {cycle}
git branch -d {フェーズのブランチ}
git push origin --delete {フェーズのブランチ}
```

  - ブランチ名ではなく、`check-pr` が検証したコミット（`headSha`）を `--no-ff` で取り込む
  - checkout されたブランチは消せないので、先に worktree を外す（外せなければユーザーに上げる）
  - **リモートの削除が拒まれても（403 など）止まらず、尋ねない。** Step 0 で合意してある。以後のフェーズではリモートの削除を
    試みず、最後の PR の案内で残ったブランチを一覧にする。残っていても `pr base` は取り込み済みのブランチを選ばず、
    同じブランチを使い直すときは `conductor worktree add` が conductor ブランチの先端に進める
  - push すると、GitHub はその PR をマージ済みとして扱う
  - 取り込んだ PR の `check-pr` の結果（CI の状態）は、Step 4 の最後の PR の本文に、PR へのリンクと1行で残す
    （チェックの件数は PR から読めるので写さない）
  - 差し戻しの再設計（`architect {cycle} build-NN`）は PR を作らない。取り込まずに、同じビルドの worktree で
    builder を起動し直す（Step 3）
  - close-cycle の PR はデフォルトブランチへ向く。取り込まずに Step 5 へ（close の PR はまだマージされていないので、
    Step 1 のデフォルトブランチの `cycle status` は `completed` のままになり、close を起動し直してしまう）
- → Step 1 へ（ビルドなら「ビルドを起動する」へ。close なら Step 5 へ）

#### 統合の回

ビルドの PR が conductor ブランチと衝突した（`check-pr` の衝突、取り込みのマージの衝突）、または取り込んだあとの
テストが落ちたときは、そのビルドの子を統合の回で起動する。子はスタック元を自分のブランチに取り込み、衝突と
テストの失敗を解いて、検証・合意との突き合わせ・レビューを経て PR を更新する。**1ビルドにつき1回まで。** 統合の回の
あとでもう一度衝突・失敗したら、取り込まずにユーザーに上げる（衝突したファイルか、落ちたテストを示す）。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor launch builder {cycle} build-NN --cwd {path} \
  --integrate --expect-digest {digest} --json
```

- worktree（`{path}`）は取り込みのあとに外すので、まだ残っている。外していたら Step 2 で作り直す
- 新しい session で起動する（`--resume` は付けない）。結果は Step 3 の解析から処理し、done なら `check-pr` から
  やり直す。子が合意を変えないと解けないと報告したら（blocked）、ユーザーに上げる

#### blocked

- [ ] `cycle status {cycle} --cwd {path} --json` を実行する。`step` があれば、子がどこで止まったか（`step.kind` が `stop` なら
  `step.message`）もユーザーに上げるときに添える
- `waiting` があれば（答えを待つ blocked。`--escalate` で記録させた問い）、ユーザーに上げずに
  `conductor worktree remove {unit} {cycle}` で worktree を外し（ブランチと記録は push 済み。並列実行の枠も空く）、Step 1 へ
  （問いは「待っている問いを尋ねる」でまとめて尋ねる）。外せなければユーザーに上げる
- `returned` があれば（builder からの差し戻し）、同じビルドの worktree で `architect {cycle} build-NN` を起動する（Step 3）。
  再設計の間、`slots` は新しいビルドを起動しない
- `handover` があれば（子が区切りの推奨に従ってセッションを切り替えた）、ユーザーに上げずに、同じ worktree で
  **新しい session で**起動し直す（Step 3。`--resume` は付けない）。新しい子は `step next` で implement から続ける
- 本文が PR の作成の代行を頼んでいれば（子が `pr create` で PR を作れなかった）、子が書いた `{path}/.tmp/hikyaku-pr-{phase}.md` を
  本文にして、子が push したブランチから PR を Draft で作る（`pr create` を `--cwd {path}` で実行するか、GitHub の MCP ツールで作る）。
  作れたら同じ session-id で `--notice` で再開し、「PR を作りました: {URL}。この URL で publish を続け、`--pr` に添えて done を報告してください」と
  伝える。作れなければユーザーに上げる
- それ以外は、`body` を示してユーザーに上げる。指示があればそれに従い、無ければ**終了**する

#### violation

規約どおりのブロックが無い。**子の自由文から問いや結果を推測しない。**

- 1回目: 同じ session-id で `--notice` で再開し、「非対話規約に従い、最後に gate / done / blocked のどれか1つを
  出力してください」と伝え、`reason` を添える（blocked の行き詰まりの報告が欠けていたときは、欠けた節が
  `reason` にある）
- 2回目も violation なら、`body`（出力の末尾）と `reason` を示してユーザーに上げる

#### error

予算超過や利用上限への到達などで子が異常終了した。`reason` と `costUsd` を示してユーザーに上げ、再開するかを尋ねる。
再開するなら、**同じ session-id で** `--resume` と `--notice` を付け、「中断したところから続けてください」とだけ伝える。
子は止まる直前の文脈を持っているので、新しい session で起動し直すより確実に続きから進む。
`--resume` 自体が失敗したときだけ、新しい session で起動し直す（子は `step next` で progress.jsonl から続きを導く）。

### Step 4: デフォルトブランチへの PR を作って止まる

最後のビルドを conductor ブランチに取り込んだら、CLOSE には進まない。close-cycle は全ビルドが
デフォルトブランチにマージされていることを前提にしている（未マージの実装を永続ドキュメントに
書くと、永続ドキュメントとサイクルドキュメントを分けた意味が無くなる）。

以下の PR 作成・更新では、ビルドが残した「確度: 要確認」の懸念があれば、handoff の該当節への
コミット固定リンクと要点を本文に反映し、完了の案内にも含める。懸念の全文は転記しない。

- [ ] **作る前に、同じ向き（conductor ブランチ → デフォルトブランチ）で開いている PR が既に無いかを確かめる**。
  監督が Step 4 の直後に落ちて再実行されると、状態導出は `building` のまま（デフォルトブランチにはまだ
  ビルドの完了の記録が入っていない）で、同じ Step 4 に戻ってくるため。PR が重複して作られたり、作成に
  失敗したりするのを防ぐ

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" branch verify conductor {cycle} --json   # baseBranch がデフォルトブランチ
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr create conductor {cycle} --base {baseBranch} --dry-run --json
```

  - **出力の `pr` が null でなければ（開いている PR がある）、PR を作らない。** 「最後の PR が既にあるとき」へ進む
  - null なら、次の手順で作る（閉じられた PR や、マージ済みの PR は対象にしない）
- [ ] conductor ブランチ → デフォルトブランチの PR を作る
  - 本文を `.tmp/hikyaku-pr-conductor.md` に書き（コミットしない）、`pr create conductor {cycle} --base {baseBranch}
    --body-file .tmp/hikyaku-pr-conductor.md` で作る（タイトルは `pr title conductor` と同じ規則で付く）。
    Draft に対応していないリポジトリでは Draft を外して作られる（`draft: false`）ので、その旨を案内する
  - 本文に、取り込んだフェーズの PR を順に並べ、それぞれで子が解釈で決めた振る舞いを1行ずつ示す
    （ユーザーがレビューで確認するため）
  - 監督が承認した逸脱があれば、「監督が承認した逸脱」の節に1件1行で並べる（文面・実際・害が低いと見た理由・フェーズの PR）
  - `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" ledger answers {cycle} --format pr` の出力（「監督が答えた問い」の節）を、
    本文にそのまま貼る。`--no-risk` で答えた問いの「リスクなしと申告」も、スクリプトが決定の記録から示す。監督は書き写さない
  - `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" ledger pr-section <最後のビルド> {cycle} --all` の出力（全フェーズで
    受け入れたリスクと、同意・退けの決定と答えの出どころ）が空でなければ、本文にそのまま貼る。監督は書き写さない。
    ただし PR を作る前に `--json` の `undecided` を見て、空でなければ PR を作らずに、その ID を示してユーザーに上げる
    （最後のビルドの同意ゲートを通らなかった項目の安全網）
  - `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" ledger premises --changed-from {baseBranch} --format pr` の出力が空でなければ、
    本文にそのまま貼る（conductor ブランチとベースブランチの差分で、サイクルで変えた宣言と、それを拠り所にした全フェーズの
    受け入れが出る。ユーザーが見直すのはこの PR。フェーズの PR は監督が取り込む）
  - 外部連携が有効なら、`node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" external ref conductor {cycle}` の行
    （サイクルの issue への `Refs #12`）を本文の末尾に入れる。issue は CLOSE の PR で閉じる
- [ ] 設定に従って公開する（失敗したら、再実行のコマンドと Draft のままであることを案内する。出力の
  `applied` が `false` なら、gh でできなかったことと `manual` をユーザーに伝える）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr ready conductor {cycle} --pr {PR}
```
- [ ] この PR にレビュアーをアサインする（`[pr] reviewers` が空、または `[pr] reviewers_skip` に
  `conductor` があれば何もしない）。ユーザーがレビューする PR なので、待たない。出力の `applied` が `false` なら、
  `manual`（ユーザーが代わりに依頼するレビュアー）を伝える

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr request-reviewers conductor {cycle} --pr {PR の URL}
```
- [ ] リモートに残ったフェーズのブランチがあれば、名前を並べて、不要なら消してよいことを伝える
- [ ] PR の URL を示し、「マージしたら `/hikyaku:conductor {cycle}` を実行すると CLOSE から再開する」と
  案内して**終了**する

#### 最後の PR が既にあるとき

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr ready conductor {cycle} --pr {PR}
```

監督が落ちて再実行された場合と、最後の PR に付いた指摘へビルドを足して対応する場合に来る。

- [ ] 最後の PR の本文に無い、conductor ブランチに取り込んだフェーズの PR があれば（指摘を受けて足した
  architect とビルドの PR）、本文の一覧に追記する（追記した本文をファイルに書き、`pr update-body --pr {PR} --body-file {ファイル}`）。
  レビュアーのアサイン（上の手順。依頼済みの相手には重ねて依頼しない）を行い、PR の URL を示して
  **終了**する
- [ ] 追記するものが無ければ、最後の PR の指摘にビルドを足して対応するかをユーザーに尋ねる（指摘はユーザーが
  PR で読んでいるので、PR の URL を問いの文に入れれば `AskUserQuestion` でよい）。対応しないなら、マージ後の
  再開を案内して**終了**する
- [ ] 対応するなら、対応する指摘をユーザーから受け取る（PR のコメントの URL と内容。監督は指摘を選ばない）。
  architect のブランチ（`branch verify architect {cycle}` の `expected`）が残っていて、conductor ブランチに
  取り込んでいないコミットがあれば、前回の追加設計が途中で止まっている。そのこともユーザーに示す
- [ ] 指摘をスクラッチパッドのファイルに書き、architect を指摘からの追加設計として起動する。worktree は
  Step 2 の architect と同じく用意する（残っていればそのまま使う）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" conductor launch architect {cycle} add --cwd {path} \
  --message {指摘のファイル} --expect-digest {digest} --json
```

  - 以後は Step 3 と同じ。architect の PR を検証して conductor ブランチに取り込み、Step 1 から
    追加したビルドを進める。最後のビルドを取り込むと、またこの節に来て本文に追記する
  - 再開（`--resume`）では、Step 3 と同じく回答のファイルを `--message` に渡し、`--from` か `--notice` を添える

### Step 5: 完了

close-cycle の子が done になったら、close の worktree で `cycle status {cycle} --cwd {path} --json` が `closed` であることを
確認し、`conductor worktree remove close {cycle}` で外す（外せなければユーザーに上げる）。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" pr ready close {cycle} --pr {CLOSE の PR}
```

失敗したら再実行のコマンドを示す（`applied` が `false` なら `manual` を示す）。CLOSE の PR と、子が別のブランチで作った PR（見積もりのガイドの
見直し・フックの提案）があれば併せて示して終了する。監督はどれも取り込まない。

## 問いへの答え方

監督が答えてよいのは、**issue と承認済みの成果物から導ける回答**と、**挙動を狭める回答**だけ。
スコープを広げる回答が必要なら、どの種別でもユーザーに上げる。

**issue や user-stories の文面と違う回答は、害の重さで分ける**（基準は `${CLAUDE_PLUGIN_ROOT}/skills/close-cycle/references/persistence.md`
の重要度）。文面と違うというだけでは上げない。1件の問いで、ほかのビルドまで止まるため。

- 監督が承認する: 害が低い技術的な逸脱で、次のどれも変えないもの — 使う人に見える振る舞い、受け入れ基準の達成、外との契約、保存するデータ、
  費用、運用する人の手間。例: 内部のログの書式、処理の順序。回答の「根拠」に、文面のどこと違うかと
  害が低いと見た理由を書き、申告の要る問いでは `--no-risk` を添える
- ユーザーに上げる: それ以外。どれに当たるかを決められなければ、変えるとみなして上げる

監督が承認した逸脱は、最後の PR の本文の「監督が承認した逸脱」に1件1行で並べる（文面・実際・理由）。

Step 0 で控えたリポジトリの指示が人に選ばせると定めている判断（広く影響する技術選定など）は、
委任された種別でも答えずにユーザーに上げる。
`（--choice …）` は launch に渡す値。監督が選べる値は `conductor parse` の `ask.safe.safe` が正で、それ以外は launch が拒む。

| id | 答え方 |
|---|---|
| `cycle` | 対象サイクル名を答える |
| `branch` | Step 2 で用意したブランチなら「Hikyaku の規則に従う」。食い違いの理由が分からなければユーザーに上げる |
| `build-select` | Step 1 で選んだビルドを答える |
| `handover` | 子は問わずに、非対話規約の「セッションを切り替える」に従って終える。問いが上がったら「切り替える」と答える |
| `overlap` | このサイクルの design-delta で分担を決められるなら答える。相手のサイクルに寄せる（相手のマージを前提に設計する）のは、このサイクルを待たせる側なので答えてよい（子が `cycle depends` で依存を記録する）。**他のサイクルの設計を変える必要があればユーザーに上げる** |
| `G3` | 推奨案が user-stories と `constraints` に反していなければ推奨案を選ぶ（`--choice recommended`）。反していれば差し戻す（`rejected`）。推奨以外の案（`other`）は選べない。同意の回は `handler` が `user` になり、答えない |
| `G2` / `G4` / `G7` | 子が示した要点（G4 は `gate brief G4 architect {cycle} --cwd {path}` の出力）が user-stories と矛盾しなければ承認し、矛盾すれば差し戻す（`approved` / `rejected`。G4 の同意の回は答えない） |
| `retrospective` | 実施する（`run`） |
| `security-review` | 起動する（`run`）。起動しない（`skip`）は選べない |
| `docs-link` | `--dry-run` の差分がマーカーで囲まれた索引ブロックの中だけなら承認する（`approved`） |
| `G6` | 子が示した一覧で、各ビルドが並行に進められるか、分ける理由（直列だけの鎖を残した理由）が書かれていて、各ビルドの予測ピークが見積もりの上限（`estimateLimit`）以下（超えるなら issue.md に許容する理由がある）なら承認する（`approved`）。「マージ時点で残る危険」を書いたビルドがあれば、`node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" config {cycle} --json` の `unsafeSplit.allowed` が true であることも確かめる |
| `G8` | 「検証の義務」の G8 を行い、満たしていれば承認する（`approved`） |
| `questions` | 成果物から導けるものだけ答える（`--choice` なし。リスクの申告が要る）。導けないものはユーザーに上げる |
| `adr-status` | 既存の形式に欄を足さない（挙動を狭める側） |
| `design-conflict` | 「architect に差し戻す」を選ぶ（`return`）。設計に合わせて要件を改める（`conform`）・ビルドの中で設計を改める（`adjust`）は選べず、必要ならユーザーに上げる |
| `unsafe-split` | 「上限を超えたまま1ビルドにまとめる」を選ぶ（`merge`。データ安全を保つ側）。**安全でない分割（`unsafe`）や設計に戻る（`redesign`）が必要ならユーザーに上げる** |
| `review-findings` | 明確なバグ・規約違反は「今修正する」（`fix`）。スコープ外は「新ビルド化」（`new-build`）。「そのまま進める」（`proceed`）は確度の低い懸念だけで、リスクの申告が要る |

## 検証の義務

| 時点 | 行うこと |
|---|---|
| G8 の前 | `gate brief G8 build-NN {cycle} --cwd {path}` の出力だけを見る。どの行にも無い受け入れ基準が残っている、解釈が user-stories と矛盾する、テストで確かめないこと・既存テストの変更・備えない場面が受け入れ基準に反する、のどれかなら差し戻す。plan.md と test-spec.md の中身の突き合わせは、子の plan-review（doc-reviewer）が済ませている。子の設定で plan-review が無い（economy など）か、番号で追跡できないと出たら、サブエージェントに2つの文書と issue.md のパスを渡し、網羅しているかの結論だけを受け取る |
| builder の done の後 | テストを `{path}` で自分で再実行する（`cd {path} && …` を `run_in_background` で。読むのは成否と末尾の集計だけ）。`diff facts build-NN {cycle} --cwd {path}` の事実と `build-NN/agreement.md` を突き合わせ、テストの削除・スキップ・期待値の変更と計画に無いファイルに、対応か返した理由があるかを見る。説明の無い事実だけを、サブエージェントに合意と突き合わせさせる。差分は読まない |

テストのコマンドは handoff.md / plan.md から引く。再実行に許可が要ればユーザーに案内する。

## ユーザーに上げるとき

子の問いは `--escalate` で記録させて積み、「待っている問いを尋ねる」でまとめて尋ねる。障害（error）・
2回目の violation・stepProblems・`check-pr` の不合格・設定の変化（digest の食い違い）などは、その場で尋ねる。

**尋ね方は、判断に必要な前提がユーザーに伝わっているかで決める。** 監督が読んだ子の出力・成果物・記録と、
監督がそれまでに下した判断は、ユーザーには見えていない。`AskUserQuestion` のダイアログには問いと選択肢しか
載らず、開いている間は直前の本文も見えないことがある。

- 前提が問いと選択肢の文に収まるとき（ユーザーが自分で見ているもの、たとえば PR の URL を添えれば足りるとき）だけ、
  `AskUserQuestion` で尋ねる
- 収まらなければ、`AskUserQuestion` を使わず、前提を本文で説明してから判断を求め、ターンを終えて返事を待つ。
  子の問いは常にこちら

本文では、次のうち当てはまるものを示す。問いが複数なら番号を振る。

- 現在地: 取り込んだフェーズの PR、走っている子、答えを待っているビルドを数行で
- 何が起きたか: どのフェーズ・ビルドの、どの作業か（子の問いなら `id` と種別。ビルドならそのビルドが何をするものか）
- そこに至った経緯: 子がそれまでに決めたことと、これまでの判断（`ledger answers` とユーザーの答え）のうち関わるもの
- 子の問いの本文・選択肢・推奨、または子の出力・`problems`・`reason`（要約しない。子が選択肢ごとに失うものを
  示していれば、それも）
- 判断の拠り所になる成果物の記述（パスと節、要点）
- 監督が自分で答えなかった・対処しなかった理由（launch が拒んだならその理由）
- 答えごとに監督が次に何をするか（再開・取り込み・終了と、再開されるビルド・待ち続けるビルド）
- 答え方: 番号ごとに、選択肢か自由文で答えればよいこと

本文で尋ねたら、ターンを終える前に `PushNotification` で知らせる（本文だけでは、`AskUserQuestion` と違って
ユーザーに通知が出ず、席を外したユーザーが気づけない）。メッセージは1行・200字以内で、サイクルと、判断を待つ問いの
数と、止まっているものを書く（例: `{cycle}: 判断待ちの問いが2件。build-03 と build-05 が止まっています`）。

返事は問いごとに対応づける。答えの無い問いや、どの選択肢か読み取れない答えは推測で埋めず、その問いだけを
本文で尋ね直す。返事を待つ間に子の完了の通知が届いたら、ふだんどおり処理する。処理を終えても返事が無ければ、
待っている問いを番号で1行指してターンを終える（新しい本文に埋もれさせない）。指し直すだけなら通知は送り直さず、
新しく尋ねる問いが増えたときだけ送る。

ユーザーの回答は「回答（ユーザーの判断）」として `--from user` で子に渡す。ユーザーが「監督に任せる」と
答えても、監督は判断しない。ユーザーが答える問いへの `--from supervisor` は launch が拒むので、ユーザーに答えを求める。
