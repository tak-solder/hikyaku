# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

各エントリには「何が変わったか」と「利用者に必要な対応」を書きます。設計判断の経緯は issue と `docs/` を参照してください。

## [4.0.0]

実際の開発での検証をもとに、同じ品質を少ないトークンで得られるように、サイクルを1つのセッションで進める形に一本化しました。フェーズごとにセッションを分ける進め方と conductor は無くなりました。更新の手順は [v3 → v4 移行ガイド](docs/migration/v3-to-v4.md) にあります。

### Added

- **`/hikyaku:cycle`**: チケットから、企画・要件の合意・設計・ビルド・レビュー・永続化までを1つのセッションで進め、PR を1本だけ作る。途中のサイクルの再開にも使う（`/hikyaku:cycle <cycle>`）。止まるのは、ユーザーへの問いと同意が要る回（G1・G4・G10）だけ。サイクルに残すのは `user-stories.md`・`questions.md`・`design-delta.md`・`contracts.md`（外との契約を変えるときだけ）と、サイクル直下の `progress.jsonl`・`decisions.jsonl` だけ（[docs](docs/workflow/cycle.md)）
- **Workflow `hikyaku:build`**: サイクルと patch のビルド（実装 → 検証 → レビュー → 直し → 必要なら2回目のレビュー）を、Claude Code の Dynamic Workflow で進める。複数のビルドも、依存と触るファイルの重なりから段を決めて進める。Workflow を使えない環境では、同じ順序を Agent ツールで進める。入力は `hikyaku build input` が作る
- **`build-worker`・`build-checker`・`change-reviewer`・`security-reviewer` エージェント**: ビルド1つの実装と、差分のレビュー（合意・正しさ・テストの効き目・セキュリティを1回で）を受け持つ。セキュリティに関わる差分では、専任のレビューを並行に1回起動する。当たるかは `diff facts` が設計の宣言と差分から判定する
- **設計の段の実験**: 方式を実測で比べないと決められないとき、サブエージェントが作業ツリーの一時コピーの中で実験のコードを書いて測り、結果だけを設計に残す。スパイクのサイクルの代わり
- **消す候補と Hikyaku への報告**: 永続化のときに、今回読み込まれた rule・`conventions` のうち役に立たなかったものを消すか効く範囲を狭め、Hikyaku の手順そのものへの改善の提案を PR の本文の「Hikyaku への報告」に並べる
- **`hikyaku docs review`**: 今回の変更で古くなりうる既存の ADR と `constraints` を、指すファイル・再評価条件の語・前提の種類・指す ADR から並べる。1件ずつ「直す・置き換える・そのまま（理由）」を決め、直すと決めた文書が変わるまで完了しない。決めたことは PR に並ぶ
- **`hikyaku patch start`**: patch の対象・ブランチ・記録・セッション名をまとめて用意する。再開にも使う
- **`hikyaku build input` / `build criteria`**、**`diff facts --since` / `--format security`**、**`start through`**
- **`gate brief G1`**: チケットにも回答にも無く AI が補った要件を抜き出す。受け入れ基準の行末に出所（`（出所: チケット | Q2 | 補完）`）を書く
- **`[user] engineer = false`**: 承認する人がエンジニアでないと宣言する。問いとゲートの提示を平易な言葉で行う
- **`hikyaku revisits` と、再評価条件の期日**（`（期日: YYYY-MM-DD）`・`（期日: YYYY-MM）`）: 過ぎたものと 60 日以内のものを、サイクルを始めるときに示す
- **`design-delta.md` の「運用する人の行動を変えること」と「受け入れる危険」**: 項目があれば（危険は、ユーザーの答えを指していなければ）G4 で止まる
- **patch で、推奨に反して害が成果物に残る案を選んだとき**: 何を受け入れるかをユーザーの言葉で尋ね、受け入れを ADR として同じ PR に書く（あとのサイクルが参照できるように。`constraints` には足さない）
- **ADR に残す判断**: `design-delta.md` の「決めたこと」で行頭に `ADR:` と付けた判断がユーザーの答えを指していなければ、G4 で止まる（実装の前に採るかを決められるように）
- **`[agents] build_limit`**: ビルドで使いうるエージェントの数の上限
- **`hikyaku build timing`**: ビルドの所要を、Claude Code が残す実行の記録から導く。エージェントごとの所要（種類・ビルド・何回目か・やり直し・終わらなかったか）、その中のテストのコマンドの回数と時間・ほかのコマンドの時間・残り、最初の書き込みまでの時間、エージェントのあいだの時間、停止ごとの時間（ユーザーの答えを待った時間と、メインが処理した時間）、レビューごとの指摘の数、文脈の実績と設計の見込み（`--peak`）・上限の比較、文脈の圧縮の回数を出す。出すのは時間・回数・量だけで、保存しない。記録を読めなければ `readable: false` と理由を返して終了コード 2 で終わる。いまのセッションの記録を読めない環境では、`build input` が入力に `marks` を入れ、エージェントが開始と終了の印（`build timing --mark`）を記録する（[#196](https://github.com/tak-solder/hikyaku/issues/196)）
- **PR の「Hikyaku への報告」**: 報告の行を、issue（簡易フィードバック）にそのまま貼れるコードブロックにまとめ、起票のリンクと、公開リポジトリである注意を添える（v3 と同じ形。影響度の高い順）。`pr body --draft` が、下書きに書かれた報告の行から組み立てる（サイクルと patch）
- **止まる前の通知**: サイクルと patch で、問い・ゲート・進められない停止・PR の完成でターンを終える前に、`PushNotification`（あれば）で知らせる。Stop フックの引き止めの文にも同じ案内を足した
- **ビルドの分け方（骨組み・レイヤーごと・結合）**: 設計が、最初のビルドでインターフェース・スキーマ・生成物・マイグレーションをまとめて作り、次の段でレイヤーごとの実装を並行に進め、最後の段でつないで受け入れ基準を確かめる形に分ける。骨組みとレイヤーごとのビルドは受け入れ基準を持たなくてよく（`基準: なし`）、`design-delta.md` の「インターフェース」の節と突き合わせる（節が無ければ、design の完了と `build input` が拒む）。どの基準も、どれかのビルドの担当であることは変わらない
- **`design-delta.md` の「ビルド」の行の `確かめる`**: そのビルドの範囲のテストのコマンド。作業役と直しの役はこれだけを実行し、全体のテストは段の終わりに検証役が流す。書いていないビルドには、範囲のテストだけを実行するよう伝える（ビルドが1つのときは、これまでどおり全体）
- **`design-delta.md` の「ビルドの中では確かめられない基準」**: 外部のサービスの実際の出力でしか確かめられない基準などを挙げ、いつ・誰が確かめるかを決める。ユーザーの答えを指していなければ G4 で止まる。挙げた基準は、ビルドのレビューが未達に数えない
- **`questions.md` の `**AI の答え**`**: ビルドが止まった理由に、AI が尋ねずに決めた答えを、ユーザーの答え（`**回答**`）と分けて書く。`decisions.jsonl` には `by=ai` で写り、ユーザーの決定にも同意の在処にも数えない
- **`hikyaku build check`**: ビルドの段の終わりの検証（渡されたファイルだけのコミット・全体のテスト・基準の記録の検査・セキュリティ専任が要るかの判定）を1回で行い、結果を1行の JSON で返す。落ちたテストは、失敗の印のある行からの数行と出力の末尾を抜き出し、全文を `.tmp/hikyaku-check-<作業単位>.log` に残す。検証役（`build-checker`）はこのコマンドを1回実行するだけになった（試験走行では、18秒のテストに検証役が1回 30〜60 秒かかり、失敗が出力の末尾に無いとテストを流し直していた）
- **設計の報告の、基準が最後の1体に集まっているときの案内**: design の `done` の報告が、最後の段の1体が基準の半分より多くを受け持つときに、そのことと、全機能が書き足すファイルを骨組みが機能ごとのファイルに分ける分け方を示す。組み直すかは LLM が決める
- **`build input --format`**: 整形のコマンド。段の終わりの検証（`build check`）がテストの前に流し、この段で変えたファイルの整形をコミットに含める（整形ツールで直る lint の指摘で、検証のやり直しと停止が起きていた）。段の外のファイルと、手元の変更はコミットしない
- **切る元のブランチの更新の知らせ**: サイクルの PR の手順の入口と、patch の永続化の手順の入口で、切る元のブランチが origin で進んでいれば、取り込むコマンドと一緒に知らせる（並行していたサイクルが先にマージされても、気づく手順が無かった）。取り込むかはメインのセッションが決める
- **`hikyaku build fallback`**: Workflow（`hikyaku:build`）を使えない環境で、同じ順序を Agent ツールで進める手順を出す。手順書（`cycle/references/build.md`）に置いていた6手順を移した（使える環境でも、起動のたびにメインの文脈に載っていたため）

### Changed

- **サイクルの手順書**: 条件に当たった回にだけ要る手順を、スクリプトの出力へ移した。`start through` の結果ごとの「すること」（ブランチを尋ねるときの選択肢を含む）は `start` の出力に、設計の `fit`（1体に収まらない・並行サイクルと重なる）ですることは、当たった条件の分だけ directive の「使うコマンド」に出る。検査のエラーと同じことを言っていた説明（`pr` の `done` で検査されること、`accept` が受け付けられる条件）は削った。`SKILL.md` と段階ごとの手順書の合計は 35,570 バイトから 32,523 バイトになった
- **patch**: サイクルと同じ形に組み直した。問い・内容の承認・進め方（patch かサイクルか）・`decisions` と `constraints` の文面を P1 の1回の提示にまとめ、示した選択肢から選ばれればそのまま作り始める。実装・検証・レビューはサイクルと同じ Workflow `hikyaku:build` が進める。P2 は、P1 で同意を得た文面の外に出たときだけ現れる。ステップは scope → P1 → pr → build → docs →（P2）→ publish（[docs](docs/workflow/patch.md)）
- **ビルドの分け方**: 「レイヤーごと」を「レイヤーか機能ごと」に広げた。経路の表や入力の検査のように全機能が書き足す1つのファイルは、骨組みが機能ごとのファイルに分けて登録の行まで書き、機能ごとのビルドが最上位のレイヤーまで作って、その機能の基準を持つ。数分かかる計測は、実装と別のビルドにする。応答や保存形式に項目を足すビルドは、それを完全一致で見る既存のテストも「触る」に入れる（試験走行では、5ビルドのうち最後の結合の1体が基準 41 件中 40 件を持ち、稼働の半分を超えた。[#196](https://github.com/tak-solder/hikyaku/issues/196)）
- **直しの役（`build-worker`）**: 確かめるのに数分を超える計測（ベンチマークの流し直し・新旧の比較）が要る指摘は、測らずに、要る計測を理由に書いて直さなかったと返す（試験走行では、直しの1体が計測の待ちに約 18 分を使った）。テストのコマンドには、普段の所要の数倍までの打ち切りの時間を付ける
- **後の段へ回す指摘**: ユーザーの同意が要る危険を後の段へ回すのは、その段がコードで危険そのものを無くすときだけにした（注意書きや README を書くだけなら、その段で尋ねる）
- **`[context] limit`**: ビルド1つを受け持つサブエージェントの文脈の上限になった。設計の見込みがこれを超えると、ビルドを分け直すまで進まない。メインのセッションの文脈は、この値では止めない
- **状態の導出**: サイクルの状態は `planning` / `designing` / `building` / `legacy`（v3 の経路で設計かビルドを始めた）/ `closed` / `abandoned`。`cycle list` と `cycle status` の出力から、ビルドの進み具合とスタックの表示が無くなった
- **PR のマージ先**: サイクルも patch も、`base_branch`（無ければデフォルトブランチ）だけ。ほかのブランチには積まない
- **サイクルの依存**: 依存先のサイクルが `closed` になるまで、依存を足したサイクルは始められない。並行するサイクルと触れるパスが重なったときに、相手を待つと決めると記録する
- **`cycle new`**: 知らないオプションを拒む。`--profile` と `--spike` は無い
- **`config`**: 知らないオプションを拒む。ゲートの表示は、同意で止まる G1・G4・G10 の説明になった
- **init**: 既存文書の振り分けを、組み込みの読み取り専用のエージェントに任せる。登録する設計ドキュメントが無いリポジトリでは、確認を1回にまとめる
- **`constraints`**: 実装の方式そのものは昇格させない（別の方式に作り替えても守る決まりに限る。方式は `overview`）
- **範囲を削る・先送りする提案**: 「今回やり切る」案を、所要と危険つきで並べる
- **すべてのコマンド**: 知らないオプションと余分な位置引数を拒む（以前は、宣言の無いコマンドが打ち間違いを黙って無視した）
- **設計の同意（G4）の判定**: 「運用する人の行動を変えること」「受け入れる危険」を、箇条書きの書き方（字下げ・番号付き・小見出しの下・段落だけ）によらず読む。設計が挙げた `Q<番号>` は、`questions.md` に答えがあるときだけ尋ねた扱いにする（`2026Q4` や `FAQ3` は番号と読まない）
- **受け入れ基準の行**: 番号を太字にした行（`- [ ] **US-1.2**: …`）も基準として読む。`US-N.M` を含むチェックボックスの行が基準として読めないときは、stories の完了を拒む
- **`build input`**: 始めたビルドの控えがあるとき（基準のコミットから進んでいてビルドの記録があるか、答えがある）、実行の記録を読めなくても作り直さずに止まり、`--resume` か `--continuing` を案内する
- **`external sync`**: 外部列に番号を読めない値があると、issue を作らずに `reason: "ref-unreadable"` を返す。失敗の理由は gh の出力から取り、`stage` を付ける
- **`pr body --draft`・`pr update-body --facts`**: 事実の節の目印が片方だけ残っている本文は、差し替えずに止まる
- **セキュリティ専任レビューの根拠**: 一致した行の先頭ではなく、一致の最初の語だけを出す（行の中身が写らないように）
- **`init` の除外設定の検査**: サイクルの文書と記録を実際に除外する行だけを、ファイルと行番号つきで示す
- **`cycle new`・`cycle close` の日付**: UTC ではなくローカルの日付を記録する
- **`step lint`**: 手順書の大きさの報告をファイルごとに1回にし、SKILL.md と合わせた上限も検査する
- **`progress.jsonl`**: セッションの文脈の実測（`context`・`contextUnavailable`）を書かない（読む処理が無かった）
- **ビルドの2回目のレビュー**: 残すと害が成果物に残る指摘（`userRisk`）は、重要度によらず `:レビュー` の停止に入る。残すには、答えに同意の在処が要る
- **patch のビルド**: 危険が残る指摘を受け入れる答えに、同意の在処（合意の「同意する文面」か、constraints・ADR の「受け入れたこと」）が要る。合意に無い危険は、P1 を取り直して文面に足す
- **`pr create`**: `--base` を省ける（既定は `pr base` と同じ値）。サイクル・patch・init の手順から、`pr base` の値を写す1手を外した
- **`ledger decide`**: `--input`（ユーザーの答え）が必須。`--by` は省ける
- **ゲートの承認**: 決定の記録を読めなければ、常に承認を拒む（以前は、自分の作業単位のファイルだけを読んで通すことがあった）
- **v2 以前の設定と置き場**（`doc_root`・`issue_backend`・`bp_max`・`[bp_actual]`・`[context]` の旧キー・Asana・`{HIKYAKU_ROOT}/.hikyaku.config`・`bp-guide/`）: キーごとの移行手順ではなく、「先に v3 に更新する」という1つの案内で止まる。`config validate --json` では kind `retired` の1件にまとまる（`legacy` は無い）
- **版の検査（開発用の CI）**: `workflows/` の変更でも、`plugin.json` の `version` の更新を求める
- **design の完了の報告**: ビルドの段の並びと、触るファイルが重なって直列にした組（重なったパスつき）を示す。「ビルド」の節を読めない・基準の割り当てに漏れがある設計は、G4 の前に完了を拒む（以前は `build input` で初めて分かった）
- **`build input --answer`**: サイクルでは、`**AI の答え**` に「失うもの」があると受け付けない（ユーザーに尋ねて `**回答**` に書き直す）。`accept`（このまま受け入れる）は、ユーザーの答えの番号を指していなければ受け付けない。`answers` に載る同意の在処は、ユーザーの答えのある番号だけ（答えの文に書いた「受け入れたこと」は在処にならない）。AI の答えの番号は別に渡り、レビューがそれを同意の在処として挙げても同意に数えない
- **ビルドの検証で落ちたところの直し**: 失敗の出力に出ているビルド（変えたファイル・番号・担当の基準）だけに起動する。出力から決められないときは、これまでどおり段の全ビルドに起動する
- **手順書の大きさの検査（開発用）**: `SKILL.md` は 8,000 バイトのまま、段階ごとの手順書は1ファイル 10,000 バイト、合計 36,000 バイトに緩めた（#196 の直しを試験走行で確かめるあいだ）

- **PR の本文の「見直した既存の決まり」と「受け入れ基準ごとの確認」**: 開いて見せるのを、ユーザーが判断するものに絞った。「見直した既存の決まり」は、文書を変えたもの（直す・置き換える）だけを理由つきで並べ、「そのまま」は件数と、折りたたんだ一覧（文書ごとに項目の名前。再評価条件か外の前提に当たったものには結論を添える）にまとめる。照合の場所（`照合: …`）は本文に写さない。「受け入れ基準ごとの確認」は、確かめていない基準（未確認・未達）の行だけを開いて見せ、確かめた基準の表は折りたたむ。既存の決まりが 90 件近いリポジトリで、「そのまま」の行だけで本文の7〜8割を占め、GitHub の本文の上限に迫っていた

- **`hikyaku docs review` の照合**: 「そのまま」に、決定の文ごとの照合の場所（`照合: …`）を求めるのを、文書が名指ししているファイルそのものが今回変わったものに限った。ディレクトリや glob で広く指しているだけの文書は、理由だけで「そのまま」にできる。照合が要る項目には、一覧に要る場所の数を出す（差し戻されるまで、文の数だけ要ることが分からなかった）
- **`change-reviewer` の「テストの効き目」**: 行を書き換えてテストが落ちるかを試すのをやめ、その行が壊れたら落ちるテストがあるかを、テストを読んで確かめる。一時コピーの中で依存を入れ直すと、元の作業ツリーの依存のリンクが壊れ、次の検証が全ファイルで落ちた
- **`hikyaku cycle new` の番号**: origin のブランチの名前に入っているサイクルの番号を避けて決める（別のブランチで進行中のサイクルと、番号が重なっていた）。origin に届かなければ、これまでどおり手元の一覧だけで決め、そのことを出力に出す
- **並行サイクルとの重なり**: 手元の一覧に無いサイクル（別のブランチで進行中）も、手元にあるリモート追跡ブランチの設計を読んで、触るファイルの重なりを示す。設計の報告のときに、origin と先頭が違う並行サイクルのブランチを「手元が古い」と知らせる。スクリプトは fetch しない
- **`build input --answer`**: 何回でも渡せる（並べると、後ろの1つだけが記録されて警告も出なかった）
- **並行するビルドの「確かめる」**: 全体のコマンド（`--tests` を `&&` で分けた部分）と同じものが入っていると、`build input` が拒む（作業役が流すと、並行する相手の書きかけで落ちる）

### Removed

- **フェーズごとの進め方**: `/hikyaku:planner`（`/hikyaku:cycle` に改名）・`/hikyaku:architect`・`/hikyaku:builder`・`/hikyaku:close-cycle`・`/hikyaku:create-cycle`・`/hikyaku:navigator` と、内部スキルの build-manager・retrospective。フェーズ `plan`・`architect`・`build-NN`・`close`・`create` と、`tasklist.md`・`build-NN/` の文書（`issue.md`・`plan.md`・`test-spec.md`・`handoff.md`・`agreement.md`・`retrospective.md`）・`return.md`（差し戻し）
- **conductor**: `/hikyaku:conductor` と、監督・子セッション（`claude -p`）でサイクルを進める経路。`hikyaku conductor …` の全コマンド、設定 `[conductor]`
- **プロファイル**: `profile`・`--profile` と、確認のゲート（G2・G3・G6・G7・G8）、設定 `*_gate`・`*_review`（`security_review` は残る）・`retrospective`・`validate`
- **Codex でのレビューと `[review]`**: `review resolve` / `run` / `action` / `findings` と、`[review]` の `provider`・`max_rounds`・`auto_fix`・`timeout`・モデルの指定、環境変数 `HIKYAKU_REVIEW_PROVIDER`。`[review.security] triggers` は残る
- **事後同意**: `[consent] deferred`、`[app] merge_gate`、`ledger object --defer`、`step report --loses`、`ledger consent-list`、PR 本文の「受け入れたリスク（マージの前の同意）」の節。pr のステップと `pr body` は、`merge@…` の risk・異議の決定を確かめない
- **安全でない分割とスタック**: `[data_integrity]`、`pr base`・`branch verify` の `stackedOn`
- **スパイクのサイクル**: `cycle new --spike`、`spike record`
- **予測ピークの見積もりのガイド**: `/hikyaku:token-guide`、`tokens guide` / `stamp` / `estimate` / `history` / `session`、`{HIKYAKU_ROOT}/token-guide/`、`[context] estimate_ratio`・`merge_ratio`
- **振り返りと、記録から候補を集める仕組み**: `promotions`、`rules candidates`、`[rules]`、`[metrics]`、`feedback export` の upstream の節
- **サイクルに属す patch**: `patch start` / `patch resolve` の `--cycle`、patch の同意ゲートと `handoff.md`
- **エージェント**: `doc-reviewer`・`code-architect`・`cycle-scanner`・`implementer`・`doc-triager`、設定 `[agents] cycle_scanner`
- **CLI**: `next`、`tasklist`、`gate brief G8`、`ledger return-draft`・`ledger conductor-answer`・`ledger answers`、`pr ready --for-merge`、`step` の `--skill`・`--findings`・`--adopted`、`start plan|architect|build-NN|close`、グローバルオプション `--cwd`、`doctor` の settings の ask / deny の照合
- **CLI（使われていなかったもの）**: `docs scaffold`、`patch resolve`（`patch start --dry-run` が同じ値を返す）、`--no-fetch`（何もしていなかった）、`step report --bp` の廃止の案内、`start through --json` の `fit.notices`（常に空）
- **手順から呼ばれないコマンド**: `ledger pr-section`・`ledger premises`（同じ節は `pr body` が出す。宣言の変更は `validate --base <ref>` でも見られる）、`ledger show`（`ledger list --all` か `decisions.jsonl` を読む）、`pr title`（`pr create` が付ける）、`session title`（`start through`・`patch start` が返す）、`external ref`（`pr body` が入れる）、`revisits`（`start through` が示す）
- **`ledger open`・`ledger decide` の、手順が使わない値**: `ledger open` の `--type risk|objection|provisional`・`--who ai:<フェーズ>`・`--when phase:<フェーズ>`・`--when` の `@<作業単位>`・`--premises`・`--loses`・`--harm`・`--ask`、`ledger decide` の `--by ai:<フェーズ>`・`--reason`。記録できるのは、ユーザーが決める未決の事項だけ。以前の版の記録は読める
- **`areas dormant` と設定 `[areas]`**: v4 の手順のどこからも呼ばれていなかった
- **JSON の重複した欄**: `pr base` の `baseBranch`、`branch verify` の `startPoint`・`prBase`、`start through` の `branch.prBase`、`patch start` の `baseBranch`（どれも、残した欄と同じ値）
- **v2 以前の設定の読み替えとキーごとの案内**: `doc_root` を `hikyaku_root` として読み替えない。Asana 専用の案内も無い

### Fixed

- **ビルドの「触る」の重なり**: 同じディレクトリで、ファイル名の決まった部分が食い違う glob（`import-*.ts` と `export-*.ts`）を重なりと判定し、並行にできなかった
- **サブエージェントの後片付け**: 名前の一致で一時フォルダを一括で消し、別の作業のものまで消すことがあった。消す・止めるのは、その実行で自分が作ったものに限ると定義に書いた
- **Stop フック**: 最後のメッセージがユーザーへの問いで終わっていれば引き止めない。引き止めるときは、前のメッセージを参照せずに問いの全文を書くよう案内する
- **`ledger decide`**: 1つの答えで決まる未決の事項を、ID をカンマで並べて1回で記録できる
- **設定ファイル**: 同じテーブル（`[pr]` など）を2回書いたらエラーにする
- **`pr create`**: いまの HEAD を含む PR がマージ済みなら、作らずに返す
- **`pr create`**: 認証切れや未 push の失敗でも Draft を外して作り直していた。作り直すのは、API が Draft 非対応を返したときだけにした。フォークから出た同名ブランチの PR を、既存の PR と取り違えない。失敗時の案内に PR の本文を含むコマンド行を出さない
- **ビルドの Workflow**: 検証が落ちたあとの直しで残った判断が、報告から消えていた。変えたファイルの無いビルドで、検証役が作業ツリー全体をコミットしうる指示になっていた。並行するビルドの再開で、答えを受けた報告が欠け、返し終えた報告が繰り返されていた
- **ビルドの Workflow**: 同意済みの危険で、同じ指摘にもう一度止まっていた。前の段から回ってきた危険を実装の停止で受け入れても、直しのあとに同じ危険で止まり、同意済みの危険が重要度「高」だと、それだけを理由に2回目のレビューが起動して「高が残った」と止まっていた。受け入れた答えを同意の在処として指摘に付け、同意があって直さずに残した危険だけが高なら2回目のレビューを行わず、2回目に同意済みの危険が高で返っても報告に並べるだけにした（コードで直したものと、「直す」と答えたものは、これまでどおり2回目が見る）。前の段から回ってきた危険への判断で実装が止まるときは、危険の本文を停止の理由に添え、同意の在処の無い受け入れでは進まない
- **ビルドの Workflow**: 段の検証で落ちたところが、その段のどの担当の範囲にも無いとき（応答に項目を足したビルドと、その応答を見る既存のテストを受け持つビルドが別の段にあるなど）、段の全ビルドに直しを起動しても誰も直せずに止まっていた。失敗の出力に、ほかの段の「触る」のパスが出ているときは、1体にだけ、範囲の外のそのファイルの期待値を設計と契約に合わせて直させる
- **ビルドの Workflow**: セキュリティ専任のレビューの指摘が、場所を絶対パスで書いていると、そのファイルを変えたビルドではなく段の先頭のビルドに渡っていた。渡されたビルドは範囲の外なので直せず、判断として返して止まっていた。指摘の場所が指すファイルを変えたビルドに返す（絶対パスでも、場所がいくつか並んでいても）
- **作業中の控え（`.tmp/`）**: メインのセッションが自分で置いた下書きが、`git add -A` でコミットに入ることがあった（除外していたのは、Hikyaku が置くファイルの形だけ）。`start through` と `patch start` が、`.tmp/` をまるごと git の除外（`.git/info/exclude`）に入れる。ビルドが止まった理由への答えと、patch の合意の記録をコミットする手順も、`git add -A` ではなく変えたパスを指定する形にした
- **`cycle close`・`cycle link`・`cycle depends`**: cycles.md に同じ ID の行が2つあると、別のサイクルの行まで書き換えていた。`validate` が ID の重複を報告する
- **`--keep-branch`・`--facts`**: 後ろの位置引数を値として食べていた
- **`step next`・`step report`**: v3 の経路で設計かビルドを始めたサイクルで止まらなかった（止めていたのは `start through` だけ）
- **`validate`**: 依存を slug やディレクトリ名で書いた循環を見逃していた
- **境界と重い領域の照合**: 設計が `src/a.ts:40` や `src/(group)/page.tsx` の形で書いたパスを拾わなかった
- **G1 の提示**: `**回答**:` の次の行から答えを書いた問いを、未回答と示していた
- **`docs review`**: constraints のコードブロックの中の `##` を項目と読み、同じ見出しの項目の本文を取り違えていた
- **基準ごとの確認の「未達」**: バッククォートで囲んだテスト名に「未達」を含むだけの行を、未達と読んでいた。囲んでいない「未達」は、どこにあっても未達と読む。`build criteria --record` は、先頭以外に「未達」を書いた記録を拒む
- **設定ファイル**: 範囲外の Unicode エスケープ（`"\UFFFFFFFF"`）でスタックトレースが出ていた
- **`cycle new` が書く cycles.md の「依存」の説明**: v3 の判定のままだった

### Migration

- **設計かビルドを始めているサイクルは、更新する前に v3 のまま CLOSE まで終えてください。** v4 は、`tasklist.md`・`build-NN/`・`design/progress.jsonl`・`return.md` のあるサイクルを進められません。企画（G1）まで終えたサイクルは、更新したあと `/hikyaku:cycle <cycle>` で設計から続けられます
- **進行中の patch は、更新する前に公開まで終えてください。** ステップが変わったので、途中から続けると対応方針の合意からやり直しになります
- **廃止した設定は、残っていても止まりません。** `hikyaku config validate` と `doctor` が警告し、ルートの設定は `hikyaku config migrate` で消せます。サイクルの設定は手で消してください
- **`[context] limit` の意味が変わりました。** メインのセッションではなく、ビルド1つを受け持つサブエージェントの文脈の上限です。値を変えていたなら見直してください
- **設定ファイルに同じテーブルが2回あると、エラーで止まります。** `hikyaku config validate` が行を示すので、1つにまとめてください
- **Workflow の許可**: 初めてのビルドで、Claude Code が `hikyaku:build` の起動の許可を求めます。`permissions.allow` に `Workflow(hikyaku:build)` を足すと尋ねられません。使えない環境では自動で Agent ツールに切り替わります
- **CLI を自分のスクリプトから呼んでいる場合**は、無くなったコマンドとオプションを [移行ガイド](docs/migration/v3-to-v4.md#無くなったコマンド) で確かめてください
- **設計が `Q<番号>` を挙げているのに、その答えが `questions.md` に無いサイクル**は、次の design の報告で G4（設計の同意）が返ります。答えを `questions.md` に書くか、G4 で同意してください
- **受け入れ基準の番号をバッククォートや角括弧で囲んでいる、番号付きリストで書いているサイクル**は、stories の完了が拒まれます。`- [ ] US-1.2: …` の形に直してください
- **cycles.md の外部列に、GitHub の issue 以外の値を手で入れているサイクル**は、`external sync` が issue を作らなくなります。issue を作るなら、列を空にしてください
- **ビルドを別のセッションで続けるとき**は、`build input` に `--continuing` を付けてください。始め直すなら `.tmp/hikyaku-build-<unit>.json` を消します
- **beta の版を、ビルドの途中で更新しないでください**（`4.0.0-beta.1` で始めたサイクルを `4.0.0-beta.2` 以降で続けるとき）。Workflow がエージェントに渡す指示とレビューの返り値の形が変わったので、同じ実行を再開すると、終わったエージェントの結果を使い回せず、作業ツリーに変更が残ったままやり直しになります。答えの在処の数え方も変わったので、前の版で通った答えでもう一度止まることがあります。更新するのは、ビルドを始める前（設計を終えたところ）か、ビルドを終えたあとにしてください。Workflow の入力に検証のコマンド（`commands.check`）が要るようになったので、それより前の版で作った入力では、Workflow は何も起動せずに作り直しを求めます。途中で更新してしまったら、再開せずに `build input … --continuing` で作業ツリーの続きから始めます（控えの答えは消えるので、止まった理由にはもう一度答えます）。企画・設計・永続化の段階の途中での更新は、そのまま続けられます
- **設計の「ビルド」の行の「確かめる」に、全体のテスト・型検査・lint のコマンドをそのまま書いているサイクル**は、そのビルドが並行する段にあると `build input` が拒みます。範囲のテストだけに直してください（設計の同意の取り直しは要りません）
- **設計を終えているサイクル**は、そのまま進められます（`基準: なし` のビルドを書いている設計は、`build input` が「インターフェース」の節を求めます）。並行に進むビルドを増やしたいときは、「ビルド」の節を骨組み・レイヤーごと・結合に組み直して、design を `done` で報告し直してください（基準を持たないビルドを書くなら、「インターフェース」の節も要ります）
- **通知**は Claude Code のデスクトップ通知（Remote Control がつながっていればスマートフォンにも）で、端末を見ているあいだは送られません
- **v2 以前から v4 へは、直接は更新できません。** 先に v3 に更新して移行を終えてください（[v2 → v3](docs/migration/v2-to-v3.md)）
- **`[areas] dormant_days` は、残っていても止まりません。** 警告が出るので、ルートの設定は `hikyaku config migrate` で消してください
- **以前の版で、マージの前の同意に回したリスク（`merge@…`）で決定の無いもの**は、PR の節には出ず、G10 で尋ねられます
- **進行中のビルド**は、再開すると、2回目のレビューの危険と patch の受け入れで新しく止まることがあります
- **リポジトリ直下の `.tmp/` に、コミットするつもりの新しいファイルを置いているなら**、別の場所へ移してください。サイクルか patch を始めると、`.tmp/` の下の未追跡のファイルは `git status` に出なくなります（追跡済みのファイルには影響しません。除外は手元の `.git/info/exclude` だけで、リポジトリには入りません）

## [3.3.4]

利用者からの報告をまとめた [#185](https://github.com/tak-solder/hikyaku/issues/185) の項目を直しました。

### Fixed

- **`review run code`**: `origin/HEAD` の無いクローンで、ルートの `REVIEW.md` を取る `git fetch` が拒まれ、リポジトリの観点が当たらないまま成功していた。この取得のコマンドだけを許可して起動し、それでも拒まれたら警告（JSON の `warnings`）を出す
- **`diff facts`**: 既存の行を変えずに足しただけのアサーションはファイルごとの件数にまとめ、消したアサーションを先に並べる（PR 本文の打ち切りで隠れていた。1行ずつは `--format json`）。題の文言を変えただけのテストは、削除ではなく「テストの宣言の文言の変更」に分ける。`skip(10)` や `{ skip: 10 }` をスキップの印と数えない
- **Stop フック**: 記録した問いを待つ blocked（`waiting: <ID>`）を、行き詰まりの報告の欠けとして引き止めない
- **`pr create`**: いまの HEAD を含む PR がマージ済みなら、作らずに返す（`merged: true`）。別のマシンで再開したときに、公開が未完了に見えて PR を作り直そうとしていた
- **`next`**: ブランチはあるが作業の記録が無いビルドを、「着手中」と分けて「ブランチあり（記録なし）」と示す（JSON の `inProgressWithoutRecord`）
- **`start`**: 「状態」に、並行する別のビルドではなく対象のビルドの成果物を示す
- **`cycle use`**: サイクルの設定に誤りがあれば、その場で止まる

### Changed

- **`review run`**: 結果の最後に、直す前に `review action` を呼ぶことと、最後のラウンドでは `confirm` が返ることを示す
- **`step next` の注意**: 期限の来た未決事項のうちユーザーが決めるものに、推奨のまま成果物に書かずに尋ね、答えを `ledger decide` で記録する案内を添える
- **architect**: 設計案の Minimal の観点を「新しい部品・層・依存を足さない」に変え、部品を足す判断では必ず入れる。G6 の答えが設計に及んでも、文書の直しだけなら `design-delta` からやり直し、G3 を取り直さない。publish だけが残った前の回を、追加設計の中断と取り違えない
- **build-manager**: G6 では新しい `issue.md` の全文ではなく要点を示す。tasklist のレビューには本文をファイルのパスで渡す
- **builder**: 合意との突き合わせで、差分の事実をファイルのパスで渡す。変更前と同じことを確かめるシナリオの期待値は、推定の値ではなく「変更前の実行結果と同じ」と書く
- **patch**: 対応方針の合意のあとに通常のサイクルへ切り替える手順を足し、すべて引き継ぐときは patch の記録を先に閉じる
- **planner**: 登録された `glossary` を読む
- **docs**: Claude のコードレビューで必ず見させたい取り決めは `REVIEW.md` に置くことを、設定と知見の置き場の説明に足した

### Migration

- 対応は不要です

## [3.3.3]

### Changed

- **conductor の監督は、判断を本文で尋ねたら `PushNotification` で知らせる**: 3.3.1 で、前提が問いと選択肢に収まらない判断を `AskUserQuestion` ではなく本文で尋ねるようにしたところ、本文だけでは通知が出ず、席を外したユーザーが気づけなくなった。「ユーザーに上げるとき」（`skills/conductor/SKILL.md`）で、本文で尋ねたらターンを終える前に、サイクルと判断を待つ問いの数と止まっているものを1行で通知する。返事を待つ間に待っている問いを指し直すだけなら送り直さず、新しく尋ねる問いが増えたときだけ送る

### Migration

- 対応は不要です。通知は Claude Code のデスクトップ通知（Remote Control がつながっていればスマートフォンにも）で、端末を見ているあいだは送られません

## [3.3.2]

### Changed

- **close の PR の「Hikyaku への報告」のコードブロックを、そのまま issue の本文として起票できる形にした**: `skills/close-cycle/steps/pr.md` は、報告を `- [ ] [影響度] {報告内容}（発生した版: {版}）` の1件1行で影響度の高い順に並べ、コードブロックの中身全体を issue の本文にする。起票のリンク（Markdown のリンク）・公開リポジトリなので全文を読む案内・詳しいフィードバックの案内は、コードブロックの外に置く。あわせて「簡易フィードバック」の issue テンプレートを、フォーム（`feedback-quick.yml`）から本文を置き換えるだけの Markdown テンプレート（`.github/ISSUE_TEMPLATE/feedback-quick.md`）にした。フォームでは報告を1つの欄に貼り、版を別の欄に書く必要があったため
- **`upstream` の候補に重要度（影響度）を付ける**: 「永続化すること」の `upstream` の行は `[高]`・`[中]`・`[低]` を付けられるようになり、`upstream` に限って低も書ける（Hikyaku への報告で、リポジトリのどの置き場にも載らないため）。close-cycle の G10 は Hikyaku への報告を重要度で落とさず、当て直した重要度を影響度にする。基準は `skills/close-cycle/references/persistence.md`
- **`hikyaku promotions` が、`upstream` と `workflow` の候補に発生した版を添える**: 出どころ（`build-NN/handoff.md` など）と同じ作業単位の `progress.jsonl` に現れた Hikyaku の版を、JSON では `versions`、テキストでは `（版: …）` で返す

### Migration

- 対応は不要です。影響度の無い `upstream` の行もこれまでどおり読めます（close-cycle が G10 で重要度を当て直します）。簡易フィードバックの起票先は `issues/new?template=feedback-quick.md` に変わりました。フォームにあった「公開してよいかの確認」の必須のチェックは無くなり、PR の本文とテンプレートの案内で、起票する前に全文を読むよう伝えます

## [3.3.1]

### Changed

- **conductor の監督は、判断に必要な前提がユーザーに伝わっているかで尋ね方を決める**: 子の出力・成果物・それまでの判断はユーザーには見えておらず、`AskUserQuestion` のダイアログには問いと選択肢しか載らないため、監督に任せていたユーザーには問いの意図が分からないことがあった。「ユーザーに上げるとき」（`skills/conductor/SKILL.md`）に、前提が問いと選択肢の文に収まるときだけ `AskUserQuestion` を使い、収まらなければ前提を本文で説明してからターンを終えて返事を待つ、という規則を置いた
  - 本文では、現在地、どのフェーズ・ビルドのどの作業で起きたか、そこに至った経緯（子が決めたことと、`ledger answers` やユーザーの答えのうち関わるもの）、子の問いの本文・選択肢・推奨か子の出力（要約しない）、拠り所になる成果物の記述、監督が自分で答えなかった理由、答えごとに監督が次に何をするかを、番号付きで示す。答えの読み取れない問いは、その問いだけを尋ね直す
  - 子の問い（「待っている問いを尋ねる」）は常に本文で尋ねる。障害（error）・2回目の violation・stepProblems・`check-pr` の不合格・digest の食い違いと、Step 0 の委任の確認も本文で尋ねる。最後の PR の指摘に対応するかは、PR の URL を問いに入れて `AskUserQuestion` で尋ねる
  - その場で尋ねた返事を待つ間に子の完了の通知が届いたら処理し、返事がまだなら待っている問いを番号で指してターンを終える
  - 子の問いを `--escalate` で記録させるとき、監督は自分で答えなかった理由を会話に控える

### Migration

- 対応は要らない。設定のダイジェストは変わらないので、起動中の conductor の監督は起動し直さなくてよい（新しい手順は次に起動したときから効く）

## [3.3.0]

### Added

- **サイクルをまたぐ依存で、依存先の成果がこのツリーに入るまでビルドを待たせる**: cycles.md の「依存」列を、表示だけでなく着手の判定に使うようにした。依存先の全ビルドの完了の記録が HEAD に無いあいだ、`next` はどのビルドも着手可能として返さず（JSON の `cycleDependencies` に依存先と理由）、`start build-NN` は止まり、`conductor slots` はビルドを起動しない（`held` に理由）。依存先が closed になるのは待たない（ビルド単位の依存と同じく「成果が履歴に在るか」で判定する）。依存先が closed なら、これまでどおりビルドを見ずに満たしたとする（未完了のビルドを残して閉じたサイクルや、ビルドの無いサイクルへの依存も待たせない）。依存先が中止（abandoned）されたときも待たせ、依存を外すかをユーザーが決める（[#161](https://github.com/tak-solder/hikyaku/issues/161)）
  - `hikyaku cycle depends <cycle> --on <依存先> | --remove <依存先>` を足した。自分自身・存在しないサイクル・循環になる依存は拒む
  - 依存列の値は ID・ディレクトリ名・slug のどれでも依存先として解決する（3.2 までは表示だけだったので、手で `001-tags` のように書いた cycles.md がある）。`--on` / `--remove` と循環の検出も解決した ID で比べる
  - architect の cycle-scan で、並行するサイクルに寄せる（相手のマージを前提に設計する）と決めたら、`cycle depends` で依存を記録する。issue.md に「着手の条件」を自由文で書かない。conductor の監督も、寄せる答えはこのサイクルを待たせる側なので答えてよい
  - `conductor slots` の `cycleDependencies` に、依存先がデフォルトブランチでは満たされているか（`onBase`）と `baseBranch` を返す。監督はすべて満たされていれば、デフォルトブランチを conductor ブランチへ取り込み、テストを再実行してから push する（衝突・失敗はユーザーに上げる）

- **スパイク（マージしない比較の実験）を、専用のサイクルとして扱えるようにした**: 方式を実データや実測で比べないと要件や設計を決められないときは、サイクルの中で実験せず、スパイクのサイクルを分けて元のサイクルをそれに依存させる（[#151](https://github.com/tak-solder/hikyaku/issues/151)）
  - `cycle new --spike` は、サイクルのディレクトリに印の `spike.md` を書く（このファイルがあるサイクルをスパイクとして扱う）。cycles.md の書式は変えない。印を cycles.md の列にしないのは、3.2 以前の版が cycles.md を知っている列だけで書き直し、列が黙って消えるため
  - スパイクのサイクルに依存するサイクルは、ビルドだけでなく設計（`start architect`）も、スパイクの全ビルドの完了の記録が入るまで止まる。`cycle status` の JSON に `cycleDependencies`（`spike` 付き）を足し、conductor はスパイクを待っているあいだ architect を起動しない
  - `hikyaku spike record <build-NN> [<cycle>]` を足した。スパイクのビルドで完了を記録したあと、実験のコードを `<ビルドのブランチ>-experiment` に push して残し、ビルドのブランチを PR のマージ先の上にサイクルのディレクトリの変更だけを載せた1コミットに作り直す。その PR をマージすると、実験のコードと履歴を入れずに完了の記録だけがデフォルトブランチに入る。記録のあとに実験のコードを足して実行し直すと（ビルドのブランチが origin の実験のブランチの続きでないと）、どちらのブランチも書き換えずに止まり、追加の実験は実験のブランチで行うよう案内する
  - builder の review・handoff・pr の directive に `spike` を足した。review では「実験のコードが PR に入る」という指摘を採らない（`spike record` が外すため）。スパイクのビルドは `build-NN/results.md` に結果の要約（実データ由来の生の結果は写さない）を書き、pr で `spike record` を実行してから push する
  - `hikyaku context architect` は、依存しているスパイクのサイクルの `results.md` を「依存しているスパイクの結果」として返す
  - planner と architect に「スパイクが必要になったとき」の手順を足した。分けるかはユーザーに尋ねる同意の問い（`ask: spike`。conductor でも監督は答えない）

- **conductor の取り込みで衝突したら、後のビルドの子に統合させる**: 並列に走らせたビルドの PR を conductor ブランチへ取り込もうとして衝突したとき（`check-pr` の衝突、取り込みのマージの衝突）と、取り込んだあとのテストが落ちたときに、監督はユーザーに上げる前に、そのビルドの子を「統合の回」で起動する。子はスタック元を自分のブランチに取り込み、衝突とテストの失敗を解いて、ローカル検証・合意との突き合わせ・コードレビューを経て PR を更新する。監督は `check-pr` からやり直して取り込む。統合の回は1ビルドにつき1回までで、そのあともう一度衝突・失敗したとき、子が合意を変えないと解けないと報告したときはユーザーに上げる（[#163](https://github.com/tak-solder/hikyaku/issues/163)）
  - builder に回の種類 `integrate` を足した（`step restart build-NN <cycle> --round integrate`）。この回では integrate（スタック元の取り込みと衝突の解消。`skills/builder/steps/integrate.md`）→ verify → agreement-review → review → pr → publish だけが返り、plan・test-spec・G7・G8・実装・handoff・振り返りは回さない。合意（issue.md・plan.md・test-spec.md）を変えないと解けないなら、行き詰まりとして報告する
  - `conductor launch builder <cycle> <build> --integrate` を足した。統合の回を始める固定文（子が `step restart --round integrate` を記録してから `step next` で進める）で子を起動する。`--message`・`--from`・`--notice`・`--escalate` とは並べられない
  - builder の publish は、PR が既に開いていれば（統合の回など）`pr update-body --facts` で本文の事実の節を作り直す
  - `conductor check-pr` の JSON に `conflicting` と `conflictOnly`（不合格の理由が conductor ブランチとの衝突だけ）を足した。監督は `conflictOnly` で統合の回に進むかを決める。`--wait` の待ち始めの猶予のあいだに衝突で返るときは、「CI のチェックがまだ登録されていません」を理由に並べない

- **Claude Code の settings の ask / deny と、conductor の子に許可するツールの重なりを警告する**: conductor の子（`claude -p`）は承認の手段を持たないので、settings の `permissions.ask` に当たる操作は尋ねられずに拒否され、`deny` は `--allowedTools` より優先する。`hikyaku doctor` に「settings の ask / deny」の検査を足し、`hikyaku conductor asks` の JSON に `permissionConflicts`（と読めなかった settings の `permissionProblems`）、テキストに重なる許可の行を足した。ユーザー（`CLAUDE_CONFIG_DIR` か `~/.claude`）・プロジェクト・ローカルの settings を読み、`ask` は子に許可する全ツールと、`deny` は `[conductor] allowed_tools` と比べる（既定の Read と deny の `Read(.env)` のような意図した制限は警告しない）。子が許可の規則を持たずに auto の安全判定で実行する git の操作（`git add`・`git commit`・`git push`・`git fetch`・`git merge` など）も、`ask` と `deny` の両方と比べる（`ask` に `Bash(git push:*)` があると子は push できない。各件の `via` が `allow` / `auto`）。比べるのは `Bash(...)` の完全一致・前方一致（`:*`・末尾の ` *`）の規則どうしとツール名だけの規則で、警告にとどめる（[#49](https://github.com/tak-solder/hikyaku/issues/49)）
  - init の Step 0 と conductor の Step 0（起動前の確認）で、この警告をユーザーに示す。settings の規則を外すかはユーザーが決める
  - 設定のダイジェストには入れない（settings は委任の範囲ではない）

### Changed

- `pr body` は、PR の本文の下書きの置き場（`.tmp/hikyaku-pr-*.md`）を git の除外（`.git/info/exclude`）に足す。下書きは PR を作ると `pr create` が消すが、それまでのあいだに `git add -A` でコミットされ、デフォルトブランチに入ることがあった

### Fixed

- **並列のビルドの `pr base` が、相手のビルドを先に conductor ブランチへ取り込んだあと、conductor ブランチを返さなかった**: conductor ブランチを「先端が HEAD の祖先」で見分けていたため、先端が進むと外れ、取り込み済みの architect のブランチ（消し損ねて残っていれば）か、デフォルトブランチを返していた。統合の回の子が、差分の基準とマージ先を取り違える。HEAD と conductor ブランチの分岐点がデフォルトブランチに無ければ、conductor ブランチから切ったとみなす。あわせて、conductor ブランチに取り込み済みのブランチはスタック元に選ばず、取り込んでいないブランチの上に積んだときだけそちらを選ぶようにした
- **conductor の子が監督に委ねた risk の事項が、誰も決めないまま close を通っていた**: close で決める事項（G10 の `userItems`・`cycle close` の安全網）は who=user だけで、子が `--who supervisor` で記録した事項は数えていなかった。close まで決定の無い who=supervisor の事項も、ユーザーが決める事項として扱う。あわせて、`ledger open --type risk` は `--who user` だけを受け付ける（受け入れたリスクはユーザーが持つ）
- **conductor から close の子へ、G10 でユーザーが決める未決の事項の答えを渡せなかった**: `conductor launch --from user --closes` が、close の待ちの事項と同意ゲートの項目しか受け付けず、ほかの作業単位で記録した `who: user` の事項（G10 の `userItems`）を拒んでいた。子はその事項に `ledger decide --by user` を記録できず、`cycle close` で止まっていた。close の子では `userItems` の事項も `--closes` に渡せるようにし、閉じる固定文に事項ごとの決定のひな形を足した。conductor の SKILL.md の「待っている問いを尋ねる」に、その ID も渡すことを書いた
- `cycle list --active` で、closed のサイクルしか無いときに「サイクルはまだありません」と出ていたのを「進行中のサイクルはありません」に直した

### Migration

- cycles.md の「依存」列に値のある進行中のサイクルは、依存先が closed でなく、その全ビルドの完了の記録がこのツリーに入っていなければ、ビルドに着手できなくなる。依存先が中止（abandoned）されたときも待つ。これまでどおり進めたいなら `hikyaku cycle depends <cycle> --remove <依存先>` で外す
- 3.2 以前の版は依存を見ないので、チームの一部が古い版のままだと、その人の `next`・`start` は依存先を待たずに着手させる
- スパイクのサイクル（`spike.md`）を 3.2 以前の版で進めると、普通のサイクルとして扱われる（builder は `spike record` を呼ばずに実験のコードを PR にし、依存するサイクルの設計も待たない）。スパイクを使うなら、そのサイクルに関わるメンバーを 3.3 に上げる
- 統合の回に対応は要らない。conductor が取り込みで衝突したときにだけ始まる
- 統合の回の途中のビルドを 3.2 以前の版で開くと、回の種類を知らないので手順を最初から数え直し、「その後のステップの成果物が先にある」として止まる（記録は壊れない）。3.3 で開き直せば統合の回から続く
- 進行中のサイクルに、決定の無い who=supervisor の事項があると、close-cycle の G10 が同意になり、`cycle close` が止まる。`hikyaku ledger list <cycle>` で確かめ、ユーザーが決めて記録する
- settings の `ask` / `deny` に、conductor の子に許可するツールや子が実行する git の操作と重なる規則があると、`hikyaku doctor` と conductor の起動前の確認で警告が出る（警告だけで、止まらない）

## [3.2.1]

### Changed

- **close-cycle の G10 は、ユーザーが決める未決の事項があれば同意になる**: 決める人がユーザー（`who: user`）で決定の無い事項（いつ が `merge@close` のものを除く）が残っていると、G10 は decisions・constraints の変更があるときと同じく同意になり、express（`promotion_gate` が off）でも conductor のもとでも省かれない。directive の `args.userItems` に事項を1行ずつ並べ、G10 で事項ごとにユーザーの決定を記録する。これまでは express で G10 が手順から外れ、事項が決まらないままサイクルが閉じていた（[#162](https://github.com/tak-solder/hikyaku/issues/162)）
  - 確認として承認したあとにユーザーが決める事項が記録されたら、承認を同意として取り直す
  - `conductor asks` の `consentWhen`・`hikyaku config` のゲートの説明行も同じ条件にした
- **`hikyaku context` の出力に、指示の優先順を添える**: リポジトリ全体の指示（AGENTS.md・CLAUDE.md など）→ `instructions.md` → スキルの指示の順で、上位と食い違えば上位に従う（JSON は `precedence`）。これまで優先順を書いていたのは planner の SKILL.md だけで、ほかのフェーズには届いていなかった。planner の SKILL.md の優先順はこの出力を指す形にした（[#51](https://github.com/tak-solder/hikyaku/issues/51)）
- **conductor の監督は、リポジトリの指示が人に選ばせると定めている判断を、委任された問いでもユーザーに上げる**: Step 0 で `context` が返す instructions.md と AGENTS.md・CLAUDE.md を読み、「問いへの答え方」でその判断を答えずにユーザーに上げる（[#51](https://github.com/tak-solder/hikyaku/issues/51)）
- **build-manager の scope は、依存し合わないビルドが同じ箇所を変えるとき、受け持ちを issue.md に書く**: 両方の issue.md の「やること」に、どちらが何を受け持つかと、その箇所の途中の形をテストで完全一致で確かめないことを書く。conductor でビルドを並列に走らせると、後に取り込むビルドで衝突しても解く子がいなかったため（[#163](https://github.com/tak-solder/hikyaku/issues/163) の一部）

### Fixed

- **`cycle close` は、ユーザーが決める事項に決定が無ければ closed にしない**: `--dry-run` も止まり、事項の一覧と `ledger decide` の案内を示す。次のサイクルへ持ち越すなら、そう決めたことをユーザーの決定として記録すれば通る。いつ が `merge@close` の事項は close の PR の前に確かめるので数えない。`--status abandoned` では止めない（[#162](https://github.com/tak-solder/hikyaku/issues/162)）

### Migration

- 進行中のサイクルで、ユーザーが決める事項に決定の無いものがあると、close-cycle の G10 が express でも現れ、`cycle close` が止まるようになった。事項をユーザーが決めて `hikyaku ledger decide close <ID> <cycle> --decision <decided|consented|rejected> --by user --input "<答え>"` で記録する。`hikyaku ledger list <cycle>` で残っている事項を確かめられる
- 更新の前に起動していた conductor の監督は、`conductor asks` の説明が変わるだけで設定のダイジェストは変わらないので、起動し直さなくてよい

## [3.2.0]

### Added

- **conductor の子を、常に作業単位ごとの git worktree で動かすようにした**: architect・ビルド・close の子は、メインの作業ツリーの `.claude/worktrees/hikyaku-<cycle>-<作業単位>` で動く。監督の作業ツリーは conductor ブランチに置いたまま、取り込みと次の着手判定に使う。並列数に関わらず手順を1本にするため（`skills/conductor/SKILL.md` の Step 1〜3 と Step 5 を書き直した）
  - `conductor worktree <add|setup|remove> <architect|build-NN|close>` を足した。add は作業単位のブランチ（ローカル → origin → architect / build は conductor ブランチ、close はベースブランチから作る、の順）を worktree に checkout し、`.git/info/exclude` に `/.claude/worktrees/` を足す。remove はブランチを消さずに外し、未コミットの変更や未追跡のファイルがあれば止まる。監督は、取り込み・close の完了・答えを待つ blocked のあとで worktree を外す
  - `[conductor] worktree_setup` を足した。add が worktree を作った直後に、その中で実行するコマンド（依存関係のインストールなど。新しい worktree には gitignore されたファイルが無いため）。失敗するか 30 分を超えたら worktree を残して止まり、`setup` でやり直す。add と setup は `--expect-digest` が要る
  - `conductor launch` は、子の作業単位の worktree の中（`--cwd`）でしか組み立てず、`cd <worktree> && claude -p …` の形で子を起動するコマンドを返す（JSON の `worktree`）。`conductor asks` に `worktreeSetup` を足した
  - `conductor parse` は、子の手順の記録が作業ディレクトリに無く別の worktree にあれば、`--cwd` を案内する
  - init が生成する `.hikyaku.config` の雛形に、コメントアウトした `[conductor]` の節（`worktree_setup`・`max_parallel`）を足した。init の cleanup の手順（`skills/init/steps/cleanup.md`）は、AGENTS.md・README・CI の手順か、ロックファイル（`package-lock.json` → `npm ci` など）からインストールのコマンドの候補を決め、`worktree_setup` に入れるかをユーザーに尋ねる
  - グローバルオプション `--cwd <path>` を足した。監督が自分の作業ディレクトリを動かさずに、worktree の中で CLI を実行するため。ファイルを指す引数（`--message`・`--out`・`--body-file`・`--transcript`、`conductor parse` の結果ファイル）は、移る前の場所から解決する
- **conductor がビルドを並列に走らせられるようにした**: `[conductor] max_parallel`（1 以上の整数、既定 `1`、上限なし）を足した。2 以上にすると、監督は依存し合わないビルドの子をその数まで同時に走らせる。ARCHITECT と CLOSE は従来どおり1つずつ
  - 環境変数 `HIKYAKU_CONDUCTOR_MAX_PARALLEL`（1 以上の整数）が `max_parallel` より優先する。クラウドのセッションなど、リポジトリの設定を変えずに並列数を決めるため。出どころは `conductor asks` の `parallel` に出る。並列数とその出どころは設定のダイジェストに入り、食い違いがこの環境変数の違いだけによるときは、そう示す
  - `conductor slots` を足した。今起動するビルド（`launch`）と、走っているビルド（このサイクルのビルドのブランチを持つ worktree から導く `inFlight`）、取り込んだあとに残った worktree（`stale`）を返す。答えを待つビルドは選ばず（`--answered` で答えを受け取ったビルドを先に選ぶ）、差し戻しの再設計の間は新しく起動しない。origin にブランチがあるのに worktree の無いビルドは起動せず、理由を添えて `held` に返す。事後同意が有効なら、最後のビルドになりうるビルドをほかの子と並べない（並べるとどちらも最後のビルドにならず、同意ゲートが手順から消えるため）。conductor ブランチの上でしか実行できない
  - `conductor check-pr` は、conductor ブランチと衝突している PR を不合格にする（GitHub の `mergeable`。計算中なら待つ）。並列のビルドを先に取り込むと、後のビルドの PR は衝突しうるため
  - 監督は、ほかのビルドを先に取り込んだあとで取り込むビルドについて、マージ後 push の前に conductor ブランチでテストを再実行する。取り込みが衝突したとき・テストが落ちたときは、取り込まずにユーザーに上げる
- **`hikyaku config validate` を足した**: リポジトリルートと、`cycles.md` にある各サイクルの `.hikyaku.config` を1つずつ読み、存在しないキー（綴りの近いキーがあれば「もしかして」で候補を添える）・型の誤りと範囲外の値・廃止キー・その設定ファイルには書けないキーを、設定ファイルごとにまとめて示す。ほかに問題が無ければ実際に読み込んで、キー同士の関係（`[context]` の `merge_ratio` < `estimate_ratio` など）も確かめる。読み取り専用で、問題があれば終了コード 2。閉じたサイクルの設定の知らないキーと v3 で廃止したキーだけは、読むだけの操作もそれらを読み飛ばすので警告にとどめる（[#147](https://github.com/tak-solder/hikyaku/issues/147)）
- **PR を出したあとの修正を、本文の事実と記録に残すようにした**
  - `pr body` の出力を目印（`<!-- hikyaku:facts -->` と `<!-- /hikyaku:facts -->`）で囲む。`pr update-body <phase> [<cycle>] --pr <PR> --facts` を足し、いまの PR の本文のうち目印の間だけを、いまの差分で作り直す（人が書いた部分は残す。目印の無い以前の PR では末尾に足す）。レビュー対応でテストを消したり期待値を緩めたりしても、差分の事実が PR を作ったときのまま残っていたため。GitHub の API で本文を変えるだけで、コミットも push もしない
  - `step feedback <phase> [<cycle>] --summary <指摘と直したこと> [--source <URL>,...]` を足した。完了の記録（pr の done）のあとの修正を `progress.jsonl` に `pr-feedback` として記録し、`step status` に並べる。手順の現在地は変えない
  - builder の `references/pr-feedback.md` と patch の「PR レビュー指摘への対応」を、修正・ドキュメント・振り返りの追記・修正の記録（と同意の決定）を1つのコミットにして修正ごとに1回だけ push し、そのあと `pr update-body --facts` で本文の事実の節を作り直す手順にした

### Changed

- **完了の記録を PR を作る前に書き、フェーズの終盤の push を1回にした**: planner・architect・builder・close-cycle の `pr` は、PR の本文の下書き（`.tmp/hikyaku-pr-<phase>.md`）を作って完了を記録（`--pr` は添えない）し、ここまでを1回だけ push するステップになった。PR はこのあとの `publish` で作り（`pr create`）、Ready にしてレビュアーを依頼する。`publish` の記録は、コミットしないローカルの記録 `progress.local.jsonl`（作業単位のディレクトリ。`.git/info/exclude` に入れる）に書くので、PR を作ったあとに記録だけのコミットと push は無い（PR の CI が記録のためだけに走らない）。例外は close-cycle の `publish` の後ろの「別の PR にするもの」（followups）で、その記録は close の PR にコミットして push する。`publish` の操作はどれも何度実行しても同じ結果になるので、別のマシンで再開したらやり直すだけ。patch は実装の前に PR を作るので `pr` は従来どおりで、最後の `publish` の記録だけをローカルにした
  - 完了の記録は PR の URL を持たない。`cycle close` は、記録の行を取り込んだマージのメッセージ（`Merge pull request #N`・squash の件名の `(#N)`・conductor の取り込みの PR の URL）から PR を導き、読めなければ gh でコミットに紐づく PR を引いて、tasklist.md の PR 列を埋め、出力（JSON の `prs`）にもビルドごとの PR を並べる。導けなかったビルドは「（完了の記録）」になる。conductor のサイクルで最後の PR をマージコミットでマージしたときは、最後の PR ではなくフェーズの PR が並ぶ
  - サイクルの途中の `tasklist read` などは、このマシンの `publish` に記録した PR があればそれを、無ければ「（完了の記録）」を表示する
- **builder は予測ピークが上限を超えたとき、分割の検討の前にユーザーに確かめる**
  - `split` ステップ（`skills/builder/steps/split.md`）は、上限を超えたことと見積もりの内訳を報告し、分割の検討に進むかを `AskUserQuestion` で尋ねる（ask: split-check）。進むなら従来どおり build-manager を呼び、分割せずに進めるなら `split` を `skipped` で報告して先へ進む（`split` を skippable にした）。conductor の子では監督が答え、安全側は「分割を検討する」だけ
  - 尋ねる基準を、見積もりの上限（limit × estimate_ratio、既定 540k）から上限（`[context] limit`、既定 600k）にした。builder の段階では plan.md まで具体化しており、G8 と実装開始前の区切りが実測のコンテキストに誤差を足して `limit` と比べ直すので、バッファを重ねない。doc-reviewer の plan のレビューが分割の検討を推奨する基準も `limit` にした。architect のビルド分割（build-manager）の基準と `tokens estimate` の判定は変わらない
  - 上限超えに一度合意したら、同じ予測ピークで尋ね直さない。`split` を見送ったときの予測ピーク、またはビルド分割の承認（G6。architect のものか、builder から呼んだ build-manager のもの）でユーザー自身が承認した予測ピーク（tasklist.md の値が `limit` を超えるとき）を、記録から「合意したピーク」として導く（`scripts/lib/peak-acceptance.mts`）。合意したピーク以下なら、G8 の差し戻しで plan をやり直しても `split` は返らず、区切りの推奨が「分割」でも directive に `合意済み` の行（JSON の `context.peakAccepted`）を添えて、分割の検討も確認もさせない。合意より大きく見積もり直したときだけ、合意した値を理由に添えて尋ね直す。G6 は、最後の承認が監督の答え（`ledger conductor-answer` の記録）なら数えない
- **builder はセキュリティレビューの起動を尋ねる前に、コードレビューを起動する**: `skills/builder/steps/review.md` の手順を、code のレビュー（`review run code`）をバックグラウンドで起動 → `security_review = "recommended"` で判定基準に該当すれば `AskUserQuestion` で起動を確認（ask: security-review）→ 起動するなら security のレビューを並列に起動、の順にした。これまでは確認の答えを待ってから2つを起動していたため、答えるまでコードレビューも始まらなかった。conductor の子では従来どおり1つずつ前景で実行し、問いで止まるのは code のレビューを終えたあと
- **設定のキー・型・値の範囲を `scripts/lib/config.mts` の1か所の宣言にまとめ、すべてのテーブルで知らないキーをエラーにした**: これまで未知のキーを検査していたのは `[review]`・`[conductor]`・`[app]`・`[boundaries]`・`[consent]` などの一部のテーブルだけで、トップレベル・`[branch]`・`[pr]`・`[session]`・`[external]`・`[diff]`・`[context]`・`[data_integrity]`・`[rules]`・`[areas]`・`[metrics]` のタイプミスは黙って無視されていた。読み込みはルートとサイクルの設定をそれぞれこの宣言で検査し、エラーにはどの設定ファイルかと近いキーの候補、`config validate` の案内を添える。閉じたサイクルの設定は、`cycle list`・`cycle status`・`validate` では知らないキーで止めずに読み飛ばす（そのサイクルを開く `config <cycle>` などは止まる）（[#147](https://github.com/tak-solder/hikyaku/issues/147)）
- `conductor asks` / `launch` / `parse` の設定のダイジェストに含める設定ファイルのパスを、リポジトリからの相対パスにした。worktree で読んでも同じ設定なら同じ値になるようにするため。値が変わるので、更新の前に合意した監督のセッションは起動し直す
- **close の PR の「Hikyaku への報告」を、そのまま issue に貼れるコードブロックにした**: `skills/close-cycle/steps/pr.md` は、報告を `- [ ] {報告内容}` の1件1行で、プロジェクトの固有名を含めずに一般化してコードブロックに並べ、貼り先と「詳しく伝えたい項目は詳しいフィードバックで別に起票する」案内を添える。あわせて Hikyaku の issue テンプレートを、貼るだけの「簡易フィードバック」（`.github/ISSUE_TEMPLATE/feedback-quick.yml`）と、1件ずつ詳しく書く「詳しいフィードバック」（`feedback.yml` から `feedback-detail.yml` に改名）の2種類にした
- **architect の手順に、#156 で挙がった抜けを足した**:
  - 移行の段階の例を「… → 旧形式の削除 → 移行用の処理の削除」まで伸ばし、移行のために足す処理（二重書き込み・変換・互換の分岐・フラグ）を消す段まで書くようにした（`design-delta.md`・templates.md）
  - G3 で、どの案を選んでも同じになる判断を trade-off表の前に一覧で示す。分岐の無い判断は ADR に残らないため
  - 既存データの移行が要る判断では、移行せずに既存データを消して作り直す案も options に入れる
  - 設計の質問は画面の言葉で書き、内部の名前は括弧で添える。複数の問いは本文に番号で並べ、`AskUserQuestion` には1度に1問だけ載せる
  - 差し戻しの再設計で、差し戻しの問いが挙げていない範囲にも同じ前提に依る判断が無いかを確かめる
  - survey で、調査結果が述べる経路のファイルが Key Files に入っているかを見て、確かめた経路だけを codebase-survey.md に書く
  （[#156](https://github.com/tak-solder/hikyaku/issues/156)）

### Fixed

- **`conductor launch` のコマンドが、ドキュメントの案内どおりの許可（`Bash(claude -p:*)`）だけでは起動できなかったのを直した**: 子の環境変数をコマンドの前の `VAR=…` で渡していたこと、結果を一時ディレクトリへ `> <file>` でリダイレクトしていたことが、どちらも許可の確認にかかっていた（実際の `claude -p` で確かめた）。環境変数は子の `--settings` の `env` で渡し、結果はリダイレクトせずにバックグラウンドの実行の出力ファイルを `conductor parse` に渡す（`--out` を渡したときだけリダイレクトする）。`conductor parse` は、出力の前後に混ざった標準エラーの行を読み飛ばす
- **差分の基準が古いローカルのブランチにならないようにした**: `scripts/lib/stack.mts` の `resolvableRef` は、ローカルのブランチが追跡参照（`origin/<branch>`）より遅れているだけなら追跡参照を返す。これまではローカルのブランチがあれば常にそれを使っていたため、fetch しても古いローカルの main を基準に merge-base を取り、`diff facts`・`review`・`pr body` などの差分に他の PR の変更が混ざった。ローカルにしか無いコミットがあるときは従来どおりローカルを使う。patch のブランチを切る案内（`branch verify` の出力・patch の SKILL.md）は `git switch --no-track -c` にし、切る元が `origin/<base>` になっても上流がベースブランチに設定されないようにした（[#156](https://github.com/tak-solder/hikyaku/issues/156)）
- **前のフェーズが記録した `phase:<フェーズ>` と `when: close` の未決事項を、そのフェーズの最初の手から示す**: `scripts/lib/ledger.mts` の期限の判定は、現在地のあるフェーズ（進行中のフェーズ）の `phase:` の事項を「来た」とし、`when: close`（と `phase:close`）の事項は close の最初の手（collect）から「来た」とする。これまでは記録のあとにそのフェーズの報告が1つあるまで「まだ」のままで、planner が `phase:architect` で残した事項が architect の回の始めの notices に出なかった。`ledger list` と `cycle status` の表示も、そのフェーズの記録が1件でもあれば同じ判定になる（最初の手を報告する前は従来どおり「まだ」）（[#156](https://github.com/tak-solder/hikyaku/issues/156)）
- **`pr create` が、PR を作ったあとに手順の下書き（`.tmp/hikyaku-pr-<phase>.md`）を消す**: コミットしない下書きが残り、次のビルドの `diff facts` に「追加・実装・未追跡」として並んでいた。conductor の子の worktree でも未追跡のファイルになり、取り込みのあとの `conductor worktree remove` が止まる。`.tmp/` のほかのファイルは消さない
- `diff facts` は、承認のあとに plan.md・test-spec.md のチェックボックスの印（`[ ]` / `[x]`）だけを変えた変更を「合意の文書の書き換え」に並べない（implement の手順どおりに plan.md の実装ステップに印を付けると、毎回 PR の本文に出ていた）
- planner の G1 で未決事項の答えを記録するコマンドに `--decision decided` を足した。`ledger decide` は `--decision` を必須にしているため、書かれていたとおりに打つと失敗していた（[#156](https://github.com/tak-solder/hikyaku/issues/156)）
- **`tasklist add / update / done` の出力の文言を直した**: 書き込んだときの見出しを「追加しました」「更新しました」にし、`--dry-run` の出力に「いまの tasklist.md にこの1件だけを反映したもので、同じ回のほかの操作は反映されず、add の ID は書き込む順で決まる」と添えた。build-manager の `dry-run.md` にも、複数の操作の `--dry-run` が積み重ならないことを書いた。add を続けて dry-run すると同じ ID が出て、新しいビルド同士の依存は自分自身への依存として拒まれていた（[#156](https://github.com/tak-solder/hikyaku/issues/156)）
- conductor が取り込んだフェーズのブランチをリモートから消したあと、`git ls-remote --heads` で消えたことを確かめ、残っていればユーザーに上げるようにした。削除が何も消さずに終わることがあり、残ったブランチが次の `pr base` の候補に混ざっていた（[#142](https://github.com/tak-solder/hikyaku/issues/142)）
- `step next` の報告の行で、`approved` / `rejected` とコマンドが空白なしで連結して表示されていたのを直した
- PR のマージ先を決められないときの案内が、存在しないキー `[branch] base_branch` を設定するよう示していたのを、トップレベルの `base_branch` に直した（v3.2 からは書くと知らないキーとして止まるため）
- builder の G8 の手順に、承認を報告したらコミット & push することを足した。agreement-review の `diff facts` が承認の記録のコミットを基準にするため、コミットしないと取り直しになっていた
- build-manager の SKILL.md・scope のステップと doc-reviewer が「完了判定は PR 列が非空」と書いていたのを、完了の記録から導く v3 の判定に合わせた

### Migration

- conductor の子は worktree で動くようになったので、テストに依存関係のインストールが要るリポジトリでは `[conductor] worktree_setup`（`"npm ci"` など）を書いてコミットする。書かないと、子は依存関係の無い worktree でテストを実行することになる。初期化済みのリポジトリの `.hikyaku.config` には、雛形の `[conductor]` の節は足されないので、手で書く
- `max_parallel` の既定は `1` で、従来どおり1件ずつ進む
- 更新の前に起動していた conductor の監督は、設定のダイジェストの値が変わるので起動し直す。監督の作業ツリーに残ったフェーズのブランチは、worktree に checkout できるよう、先に conductor ブランチへ切り替えておく。architect と close は新しい監督が worktree を作って続きから進める。途中のビルドは、ブランチが origin にあると `conductor slots` が起動しない（`held`）ので、`hikyaku conductor worktree add build-NN <cycle> --expect-digest <digest>` で worktree を作ると、走っているビルドとして監督が続きから起動する
- ルートか進行中のサイクルの `.hikyaku.config` に、Hikyaku が知らないキー（タイプミスや、どの版にも無いキー）があると、設定を読むコマンドが止まるようになった。`hikyaku config validate` で問題を確かめ、キーを直すか消す。閉じたサイクルの設定の知らないキーは直さなくてよい（型や範囲の誤りは、これまでどおり `cycle list` などを止める）
- builder は、見積もり直した予測ピークが `[context] limit`（既定 600k）以下なら分割を尋ねなくなった。540k〜600k のビルドもそのまま進む。従来の基準で止めたいなら、`[context] limit` を下げる（architect の分割の基準も一緒に下がる）
- フェーズの終盤の手順が変わった（完了の記録 → push 1回 → `publish` で PR を作成）。`pr` の `done` に `--pr` を添えた以前の記録もそのまま完了として読むので、進行中のサイクルに移行は要らない。旧版で PR を作ったあと `pr` を報告していない作業単位は、新しい `pr` で完了を記録すれば、`publish` の `pr create` が開いている PR をそのまま返す（作り直さない）

## [3.1.1]

### Changed

- **patch をモデルから呼び出せるようにした**: `skills/patch/SKILL.md` の `disable-model-invocation: true` を外し、description の「明示的に起動したときだけ動く」を「ユーザーが patch の使用を明示的に指示したときだけ使う」に変えた。これにより、`/hikyaku:patch` に加えて「patch で対応して」のような自然文の指示でも起動でき、小さな変更の依頼というだけでは AI は patch を選ばない。navigator は従来どおりユーザーの明示的な起動だけで動く

### Migration

- 対応は不要。`/hikyaku:patch` の使い方は変わらない。自然文の指示でも起動させたくない場合は、patch のスキルのフロントマターに `disable-model-invocation: true` を戻す

## [3.1.0]

### Added

- **architect が外との契約の変更を `design/contracts.md` に分ける**: API・DB スキーマ・イベント・保存形式・設定・CLI のように、リポジトリの外が依存する契約を変えるサイクルだけが作る。契約1つにつき1節で、種類・正の在処（パス）・使う側・形・互換性・移行の段階を書く。形は承認する人が判断に使うものを種類ごとに決め（API は入出力の型・エラー・呼べる人、DB スキーマはカラムの型・NULL 可否・既定値・制約・インデックスなど）、表か型定義で書く。互換性も種類ごとに確かめることを決めた。データの形を変える設計の移行の段階は design-delta.md から contracts.md に移った。close-cycle は昇格させない（実装後の正はコード側）
- **G4 の提示に contracts.md の全文を添える**: `hikyaku gate brief G4` は contracts.md があれば `--full` 無しでも全文を出し、`--json` には `contracts` を足した。`[boundaries]` の照合と G3 の申告の裏取りは、design-delta.md・ADR に加えて contracts.md が触れるパスも見る
- `hikyaku context build-NN` と patch のフェーズが contracts.md を候補に返す。builder は issue.md の「参照する設計ドキュメント」が指す節だけを読む。doc-reviewer（architecture / tasklist / plan / test-spec）と cycle-scanner も contracts.md を読む

### Changed

- **buildID を省略した builder は、直接依存されている数が最も多いビルドを選ぶ**: `hikyaku next` は着手可能なビルドを、そのビルドを `dependencies` に持つビルドの数が多い順（同数ならビルド番号の小さい順）に並べ、各行に後続の件数を、ユーザーの答えを待っていない先頭のビルドに「推奨」を表示する。`--json` には `recommended` を足した。builder は buildID を省略するとこの推奨を選び、conductor も次のビルドに `recommended` を使う（これまでは `available` から `waiting.builds` を除いた、番号が最も小さいビルドを LLM が選んでいた）。builder では instructions.md の選び方の指示がこの順より優先する

### Migration

- 対応は不要。進行中のサイクルは contracts.md が無いまま従来どおり動く。design-delta.md に契約の変更を書いたままのサイクルでも、G4 の境界の照合は design-delta.md を読み続ける
- buildID を省略した builder と conductor が選ぶビルドが変わる。builder で従来どおり番号順に進めたい場合は、buildID を指定するか instructions.md に選び方を書く

## [3.0.0]

v3 は、フェーズの中の手順をスクリプトが1手ずつ決めるようにし、ビルドの大きさを BP から予測ピーク（メインセッションのコンテキストの予測）に置き換えたメジャーバージョンです。あわせて、承認を「確認」と「同意」に分け、AI に任せる範囲をユーザーの宣言と記録で決める仕組みを加えました。考え方は [概念と設計思想](docs/concepts.md)、移行の手順は [v2 → v3 移行ガイド](docs/migration/v2-to-v3.md) にあります。

### Added

- **手順のエンジン（`hikyaku step next / report / restart / status / where`）**: 各フェーズの中の手順を、設定と進捗から1手ずつ返す。進捗は作業単位のディレクトリの `progress.jsonl` に追記し、成果物と一緒にコミットする。現在地は保存せず、記録と成果物から毎回導く。`hikyaku start` がフェーズの冒頭の準備（サイクルの記録・ブランチ・状態・セッション名）をまとめて行う（[#50](https://github.com/tak-solder/hikyaku/issues/50)）
- **Stop フック**（`hooks/hooks.json`）: スキルの手順の途中でセッションが止まろうとしたら、1回だけ続きを促す。Hikyaku の手順を進めていないセッションでは何もしない
- **予測ピーク**: ビルドの大きさを、固定費・読み込み・実装・テスト・未知の領域の5成分の和（トークン）で見積もる。成分は LLM が見積もりのガイドに沿って出し、`hikyaku tokens estimate` が合計と判定を行う。境目は `[context] limit`（既定 600k）から求め、見積もりの上限は 90%（540k）、統合の目安は 2/3（400k）。実測は `tokens session`、予測と実測の比較は `tokens history` で行う（[#68](https://github.com/tak-solder/hikyaku/issues/68)）
- **コンテキストの区切り**: builder の G8・実装開始前・レビュー前に、`step next` がコンテキストを実測して完了時点の見込みを出し、継続・セッションの切り替え・分割のどれかを推奨する。切り替えは `step report build-NN implement --result handover` で記録し、新しいセッションが実装から続ける
- **token-guide スキル（`/hikyaku:token-guide`）**: 見積もりのガイドをリポジトリの実績で校正する。ガイドは版とハッシュを持ち（`tokens guide` / `tokens stamp`）、close-cycle は予測が同じ向きに大きく外れたサイクルでこのスキルを呼んで別の PR にする
- **承認を「確認」と「同意」に分けた**: 同意（G1、patch の P1 / P2、`decisions`・`constraints` の変更を含む G10、差し戻しからの再設計の回の G3 / G4 など）は、どのプロファイルでも、個別キーでも、conductor のもとでも省かない。`step next` の directive に `approval` が付く
- **アプリケーションの状況と境界の宣言（`[app]`・`[[app.areas]]`・`[boundaries]`）**: 公開範囲・データの重さ・壊れたときの影響から AI に任せてよい害の上限を決め、上限を超える案・重い領域・外との境界に触れる回の G3 / G4 を同意にする。上限はユーザーがマージした宣言（基準のブランチとの merge-base）で決め、作業中のブランチでは緩められない。G4・G8 の提示は `hikyaku gate brief` が組み立てる
- **合意との突き合わせ（builder の `agreement-review`）**: 検証の後・コードレビューの前に、どのプロファイルでも、`hikyaku diff facts` が差分から並べた事実（テストの削除・スキップ・アサーションの変更・設定の宣言の変更・合意の文書の書き換え）を、doc-reviewer（`context: agreement`）が合意と突き合わせる。印は `[diff]` で足せる
- **未決事項と決定の記録（`hikyaku ledger`・`decisions.jsonl`）**: 決めずに進めたこと・暫定の決定・異議・受け入れたリスクを、いつ・誰が決めるかとともに記録する。期限が来たものは `step next` と `cycle status` が示す。ユーザーの選択が宣言や記録と食い違うときの異議（`ledger object`）と、委任の前提が崩れたあとの `delegation` ゲートを加えた
- **事後同意（`[consent] deferred`）**: マージがユーザーの関門である（`merge_gate = "user"`）サイクルで、ユーザーが G1 で選べば、上限を超えるリスクの受け入れを止めずに積み、PR を作る直前の同意ゲートでまとめて同意する。退けた項目は作り直しの経路（`ledger return-draft` など）で扱う
- **patch スキル（`/hikyaku:patch`）**: サイクルを作らずに、小さな変更を依頼のすり合わせから PR まで1セッションで進める。サイクルに属さない patch は、コードと同じ PR で永続ドキュメントも直す。古い記録は `hikyaku patch prune` で消す（[#93](https://github.com/tak-solder/hikyaku/issues/93)）
- **知見の置き場**: 知見を重要度（高・中・低）で絞り、読み込まれ方で置き場（なくす → 機械で防ぐ → パス指定の rule → スキル → `conventions` → `overview` / `decisions` / `constraints`）を選ぶ。基準は `skills/close-cycle/references/persistence.md`。`hikyaku promotions`・`rules check`・`rules candidates`・`areas dormant` を加えた
- **close-cycle が記述を消し、置き換える**: G10 で追加・置き換え・削除を分けて提示する。PR のあとの `followups` で、見積もりのガイドの見直し、フック、基準を試しに消す PR をそれぞれ別のブランチの PR にし、消した基準の効果をマージ前後の指標（`[metrics] window`）で比べる
- **conductor が走りきる**: ユーザーに上げる問いはその場で尋ねずに積み、依存しないビルドを先に進める（`conductor waiting`）。監督の答えは安全側の値だけを `conductor launch --from supervisor` が受け付け、子が `ledger conductor-answer` で記録する。最後の PR に `ledger answers` の一覧を載せる
- `hikyaku pr create` / `pr update-body` / `pr body`: Draft PR の作成と本文の差し替えを REST だけで行い、本文に貼る事実の節をまとめて出す
- `hikyaku review findings`: 中間レビューの指摘の件数と採用率をステップごとに集計する
- `hikyaku feedback export`: Hikyaku へのフィードバックを、中身を含まない記録から書き出す。外部には送らない

### Changed

- planner・architect・build-manager・builder・close-cycle・retrospective・create-cycle・init が、`step next` の転送ループで進むようになった。各ステップの指示は `skills/<name>/steps/` に分かれ、実行するステップの分だけを読む
- **ビルドの完了**を、`tasklist.md` の `PR` 列ではなく、builder の pr の `done`（`build-NN/progress.jsonl`）から導くようにした。`PR` 列は `cycle close` がまとめて埋める。依存グラフはビルドごとのブロックに分け、並行するビルドの PR がコンフリクトしない形にした。`tasklist.md` の列は `buildID` / `title` / `予測ピーク` / `dependencies` / `PR` になった
- **永続ドキュメントの論理名を5つに絞った**: `overview` / `decisions` / `constraints` / `conventions`（必須）と `glossary`（任意）。BUILD は `overview` / `decisions` / `constraints` の全文を読まず、`issue.md` が指す節だけを読む。`document-guide.md` のパスにアンカーを付けて節を指せる
- **handoff.md と retrospective.md の形式**: handoff.md は「後続ビルドが前提にすること」「残したこと」「レビューの記録」「永続化すること」の4節にした。retrospective.md は「永続化すること」と「役に立たなかった記述」を1件1行で書く
- **外部連携はサイクルごとの GitHub issue だけになった**: planner が PLAN の PR の直前に1回起票し、各フェーズの PR は `Refs`、close の PR は `Closes` で参照する
- G10 は、`decisions`・`constraints` の変更を含まない回が確認になり、express では省かれる（新しい `promotion_gate`）
- conductor の子を auto モードとバックグラウンドの実行の無効で起動するようにした。既定の許可から `git` と `gh` を外し、Claude Code の安全判定にかける
- レビュー: メインのセッションは常に Claude Code として扱う。Codex はレビューの実行先（`[review] provider = "codex"`）としてだけ使う
- `origin/HEAD` の参照が無いクローンではデフォルトブランチを origin に問い合わせ、GitHub の GraphQL が使えない環境では `check-pr`・`pr ready`・`pr request-reviewers`・`external sync` が REST に切り替える（[#142](https://github.com/tak-solder/hikyaku/issues/142)）
- `pr request-reviewers` と `pr ready` は、`gh` が使えなくても手順を止めず、`applied: false` と代わりに行うことを返す

### Removed

- BP（ビルドポイント）: `bp_max`、`hikyaku bp` のコマンド、`{HIKYAKU_ROOT}/bp-guide/`、`/hikyaku:bp-guide`、`--bp`（予測ピーク・`hikyaku tokens`・`/hikyaku:token-guide`・`--peak` に置き換え）
- 論理名 `learnings` / `test-strategy` / `security-model` / `tech-stack` / `db-schema` / `interfaces`
- Codex のホスト対応（Codex 用のマニフェスト・入口・実行規約、`codex-plugin` ブランチの配布）、`[review.provider_for]`、`review resolve` / `review run` の `--self`、`tokens session` の `--host`
- ビルドごとの外部起票と Asana への投影（`tasklist link`、`tasklist add --issue`、`[external] target = "asana"`、`asana_project_gid`、`cycle new --external-project`）
- `user_stories_gate`（G1 は常に同意）
- v2 の conductor の設定（`[conductor] provider`・`[conductor.claude]`・`[conductor.codex]`）
- close-cycle 自身の振り返りと、close-cycle による見積もりのガイドの補正
- `tasklist done` の `--pr`（完了は pr の `done` で記録する）

### Migration

- **v2 で作成したサイクルは v3 のフェーズでは扱わない。** 進行中のサイクルは v2.12.0 に固定して終えてから上げる（[v2 → v3 移行ガイド](docs/migration/v2-to-v3.md#v2-のまま進行中のサイクルを終える)）
- 次の設定はエラーになるので、直してから使う
  - `bp_max` は削除する。境目は `[context] limit` から求まり、既定のままでよい
  - `user_stories_gate` は削除する
  - `[review.provider_for]` は、`claude = "codex"` なら `provider = "codex"` に書き換え、それ以外は削除する
  - `[external] target = "asana"` と `asana_project_gid` は、`"github"` か `"none"` にして削除する
  - v2 の conductor の設定は `hikyaku config migrate`（または `/hikyaku:init`）で移す
  - `[consent]` はルートに書けない。使うサイクルのサイクル設定に書く
  - v3 のベータ版で使っていた `[context]` の `merge_below`・`split_above`・`approval`・`implement`・`review` は削除する。`split_above` を変えていたなら `limit` を `split_above ÷ 0.9` を目安に書く
- 廃止した論理名の行が `document-guide.md` に残っていると `validate` が失敗する。行を消すだけにせず、`/hikyaku:init` の移行の回で中身を振り分ける
- `bp-guide/README.md` に固有の数え方を書いていたら、`/hikyaku:token-guide` でガイドに書き直してから `bp-guide/` を消す。`[pr] reviewers_skip` の `bp-guide` は `token-guide` に直す
- `progress.jsonl` と `decisions.jsonl` はコミット対象。`.gitignore` で除外しない
- conductor には auto モードを使える環境が要る。使えない環境では子が `git` も `gh` も実行できずに止まる
- express で G10 を止めたいなら `promotion_gate = true` を書く
- 差し戻し中の `return.md` が旧テンプレートのままなら、「試したこと」「問題を変える選択肢」（各項目に `失うもの:`）「推奨」を書き足す
- `feedback export` を使うなら、`{HIKYAKU_ROOT}/.gitignore` に `feedback/` を足す（`hikyaku init --root <HIKYAKU_ROOT>` の再実行でもよい）
- CLI を独自のスクリプトから呼んでいる場合は次を直す: `tasklist done --pr`（pr の `done` で記録してから `tasklist done --id`）、`pr request-reviewers` / `pr ready` の失敗の判定（終了コードではなく `applied: false`）、`config --json` の `review.<種類>.providers`（`provider` に）、`conductor asks` / `parse` の `handler` の `human`（`user` に）、`conductor launch --resume --message`（`--from user|supervisor` か `--notice` が要る）

## [2.12.0]

### Changed

- **builder の PR 作成後の push を1回にまとめた**: 振り返り（旧 Step 9）を PR 作成の前に移して Step 8 とし、`retrospective.md` までコミットしてから push する。PR 作成後の push は `tasklist done` の1回だけになり、ビルドあたりの CI 実行が3回から2回に減る。PR レビュー指摘への対応でも、振り返りの追記を済ませてからまとめて1回 push する
- **PR を Draft で作り、フェーズの完了時に Ready にする**: planner・architect・builder・close-cycle の PR と conductor の最後の PR は、常に `gh pr create --draft` で作成する。builder は `tasklist done` を push してから切り替える。完了時に `gh pr ready` で Ready for Review にするかは新しい設定キー `[pr] auto_ready`（既定 true）で決まり、false なら Draft のまま残す。レビュアーのアサインは Ready の後に移した。Draft PR に対応していないリポジトリでは通常の PR で作成し、完了時にその旨を伝える
- **conductor が子の Draft PR を Ready にする**: 子セッションは非対話規約で `gh pr ready` を禁じられ、builder の PR は Draft のまま監督に渡る。監督は `check-pr` の前に `gh pr ready` で Ready for Review にする。`check-pr` で Draft と判定された場合（確認の途中で Draft に戻された場合）は、従来どおり Ready にし直さず人間に上げる

### Migration

- 設定変更は不要。既定ではビルドの完了時に Ready for Review になる。自分で確認してから Ready にしたい場合は `[pr] auto_ready = false` を設定する。conductor の子が作るフェーズの PR にはこの設定は効かず、監督が取り込む前に Ready にする。Draft の PR で CI を走らせるかどうかは、各リポジトリの CI の設定のまま変わらない
- Ready への切り替えに失敗した PR は Draft のまま残る。完了の案内に従って `gh pr ready <PR>` を実行する

## [2.11.0]

### Changed

- **builder のレビュー指摘への対応**: `max_rounds = 1` では妥当な指摘を自動修正し、検証後は対応確認・再レビューなしで PR 作成へ進む。`max_rounds` が2以上なら途中の指摘は自動修正し、最終回に未解決の指摘がある場合だけ対応を確認する。同じ指摘の繰り返しによる途中の確認も省く。Claude Code と Codex の両方に適用する

### Migration

- 設定変更は不要。`max_rounds` が1以上の場合は `auto_fix` の値に関わらず妥当な指摘が自動修正される。`auto_fix` は `max_rounds = 0`（無制限）での2回目以降の確認にだけ適用する。無制限の確認・打ち切り方針は従来どおり

## [2.10.0]

### Added

- **conductor のプロバイダ別モデル設定**: `[conductor.claude]` / `[conductor.codex]` の `model` と、その配下の `[models]` によるフェーズ別モデルを追加した。選択したプロバイダの設定だけを初回起動・再開に使い、`conductor asks` に解決済みモデルを表示する。プロバイダ別のフェーズ設定、プロバイダ別の既定、旧形式のフェーズ設定、旧形式の既定の順に優先する（[#59](https://github.com/tak-solder/hikyaku/issues/59)）

### Fixed

- クラウド判定で子のプロバイダが切り替わったとき、旧形式のモデル名が別の CLI に渡る問題を修正した

### Migration

- 同じプロバイダで使う既存の `[conductor] model` / `[conductor.models]` はそのまま使える。旧形式は明示した `provider`（未指定なら `claude`）に属する。クラウド判定で別のプロバイダに切り替わった場合は、その CLI の既定モデルを使うため、固定したいモデルは `[conductor.claude]` / `[conductor.codex]` とその配下の `[models]` に移す

## [2.9.3]

### Fixed

- **planner スキル**: `context plan` が返す候補の説明を、`repo` 管理の独自ドキュメントも含む実装に合わせた。概要欄から今回のスコープに関係するものを選んで読むよう明記した

## [2.9.2]

### Changed

- **SKILL.md の短縮**: planner / architect / builder / close-cycle / build-manager / create-cycle / init / conductor / retrospective の SKILL.md を短くした（合計 3,341 → 2,995 行）。手順・承認ゲート・問いのタグは変えていない。フェーズ間で重複していたサイクル解決・ブランチ確認・状態確認・セッション名・doc-reviewer 起動の記述を縮め、各ゲートに併記していた profile 名を外して `config --json` の `gates` / `reviews` を正にした。builder のセキュリティ判定基準の固定値も外し、`security.triggers` を参照する。設計の経緯や CLI の内部挙動の説明は `docs/` と `hikyaku help` に任せた。retrospective のテンプレートは `skills/retrospective/references/templates.md` に、builder の test-spec.md のフォーマットは `skills/builder/references/templates.md` に移した（[#77](https://github.com/tak-solder/hikyaku/pull/77)）

### Migration

- 対応は不要。成果物の形式（retrospective.md・test-spec.md を含む）は変わらない

## [2.9.1]

### Changed

- **document-guide.md の論理名**: 既定に無い論理名を、管理が `repo` の行で使えるようにした。運用手順書や PRD など、リポジトリ固有の永続ドキュメントを登録できる。`hikyaku validate` / `docs validate` はパスの実在を確かめ、`hikyaku context` は plan・architect・build-NN の候補に含める（理由欄は「リポジトリ固有の永続ドキュメント」、要否は概要欄で判断する）。管理が `hikyaku` / `未作成` / `対象外` の行で既定に無い論理名を使った場合は、従来どおり `validate` がエラーにする。init スキルとドキュメントガイドの記述を合わせた（[#74](https://github.com/tak-solder/hikyaku/issues/74)）

### Fixed

- **`hikyaku tasklist`**: `read` / `add` / `update` / `done` / `link` が、受け付けないオプションと余分な位置引数を黙って無視していたのを、終了コード 1 のエラーにして書き込まないようにした。`--deps 1,2` が空白を含む1つの引数で渡った場合は、`--deps=1,2` の形を案内する。`add` / `update` は出力の見出しに、追加・更新したビルドの BP と依存を表示する（[#75](https://github.com/tak-solder/hikyaku/issues/75)）
- **conductor / bp-guide スキル**: SKILL.md で省略形の `hikyaku <command>` と書いていた CLI 呼び出し（`pr title` / `external ref` / `config` / `help bp guide`）を、ほかの箇所と同じ `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" <command>` の形に揃えた。省略形は利用者のシェル関数が前提で、エージェントがそのまま実行すると失敗するため（[#78](https://github.com/tak-solder/hikyaku/pull/78)）

### Migration

- 既定に無い論理名を `repo` 管理で登録していたリポジトリでは、`validate` のエラーが消える。対応は不要
- `tasklist` のコマンドに未知のオプションや余分な引数を渡していたスクリプトは、エラーになるため修正する。シェルの関数から呼ぶ場合は `--deps=1,2` の形で渡すと、単語分割の有無に左右されない

## [2.9.0]

### Added

- Codex 用の conductor / navigator 入口を追加した。Codex を監督にして子セッションを進める手順と、状態を読んで選択したスキルを実行する案内に対応する
- conductor の子セッションを `[conductor] provider = "codex"` で Codex CLI に切り替え可能にした。非対話規約、JSONL の結果解析と thread_id による再開に対応する。クラウドではレビューと同じ環境判定で、明示指定より優先して同じプロバイダーに固定する。クラウドでない環境の既定は Claude のまま。Codex では `allowed_tools` は空配列、`budget_per_run` は 0 のみ受け付ける

### Changed

- Codex 実行規約に architect の引数の読み替え、conductor の委任と子の完了待ち、navigator から選択したスキルを実行する手順を明記した

### Migration

- Codex を子に使う場合は CLI のインストールと認証を済ませ、`provider = "codex"` を設定する。`workspace-write`・承認なしでテストや git・gh を実行できる環境が必要。監督は Claude Code / Codex のどちらでも実行できる
- Codex でも `$hikyaku:conductor` と `$hikyaku:navigator` を利用できる

## [2.8.2]
### Changed

- **tasklist.md の依存グラフ**: `hikyaku tasklist` が生成する Mermaid グラフを、ビルドの状態で色分けするようにした。`PR` 列が埋まったビルドは紫（完了）、着手可能なビルドは緑、先行ビルドに未完了があるビルドはグレー（待機中）で、配色は GitHub の PR（Merged / Open）に合わせた。先行ビルドが未完了の依存線は点線にする。`tasklist.md` のグラフの下に凡例を1行加えた。build-manager のスキルとテンプレート、docs の記述を合わせた

### Migration

- 対応は不要。既存の tasklist.md は、次に `hikyaku tasklist add / update / done` で書き込まれたときに色分けされたグラフへ再生成される。グラフに手で書いた `class` / `linkStyle` は上書きされる

## [2.8.1]

### Changed

- **tasklist.md の依存グラフ**: `hikyaku tasklist` が生成する Mermaid グラフに推移的簡約をかけ、他の依存を経由して到達できる線（`b01 → b02 → b03` があるときの `b01 → b03`）を描かないようにした。到達可能性は変わらず、線だけが減る。`dependencies` 列、着手可否の判定、handoff の参照は従来どおり宣言された直接の依存を使う。循環があるあいだは簡約せず、宣言された線をそのまま描く（`validate` が循環を報告する）。build-manager のスキルとテンプレートの記述を合わせた

### Migration

- 対応は不要。既存の tasklist.md は、次に `hikyaku tasklist add / update / done` で書き込まれたときにグラフが簡約された形へ再生成される

## [2.8.0]

### Added

- **`[data_integrity]` 設定**: `release_branches`（リリースされるブランチの glob。ルート設定のみ。デフォルトブランチは暗黙に含まれる）と `allow_unsafe_split`（既定 `false`。サイクル設定で上書き可）を追加した。`hikyaku config --json` の `unsafeSplit` が、安全でない分割を許すかを返す。許すのは `allow_unsafe_split = true` で、base_branch がリリースされるブランチに一致せず、デフォルトブランチ（`origin/HEAD`）を特定できるときだけ（[#65](https://github.com/tak-solder/hikyaku/issues/65)）
- **`hikyaku validate` の検査**: issue.md の「マージ時点で残る危険」について、そのサイクルで安全でない分割が許されているか、「解消するビルド: build-NN」が書かれ、実在し、そのビルドに依存しているかを検査する
- **問い `unsafe-split`**: build-manager が、BP の上限を超えるのにマージ時点のデータ安全を保つ分割を見つけられないときに尋ねる。conductor では既定で監督が答え、上限を超えたまま1ビルドにまとめる側を選ぶ

### Changed

- architect / build-manager / builder: 各ビルドは、PR をマージした時点で既存機能に影響せず、本番データが壊れたり不整合を起こしたりしない単位に分割・実装することを原則にした。design-delta.md にはデータの形を変える設計の移行の段階を書き、builder は plan.md の非機能要件に「マージ時点のデータ安全」の根拠を書いて、コードレビュー前に差分と突き合わせる
- build-manager: BP 6〜8 で分割せずに許容する理由に「分割するとマージ時点でデータの安全を保てない」を加えた。issue.md のテンプレートに「マージ時点で残る危険」の節（安全でない分割を使ったビルドだけ）を加えた
- doc-reviewer: `context: tasklist` と `context: plan` で、マージ時点のデータ安全の不備を報告するようにした

### Migration

- 既定では緩和されないので、設定を書かなければ全サイクルで原則（マージ時点で本番データを壊さない分割）が適用される
- `feature/*` のようなまだリリースしないブランチを base_branch にするサイクルで中間状態を許したいときは、そのサイクルの `.hikyaku.config` に `[data_integrity] allow_unsafe_split = true` を書く。デフォルトブランチ以外にもリリースされるブランチ（`release/*` など）があれば、ルートの `.hikyaku.config` の `[data_integrity] release_branches` に書く
- `origin/HEAD` が無いクローンでは緩和されない。`git remote set-head origin --auto` で設定する

## [2.7.0]

### Added

- **navigator スキル（`/hikyaku:navigator [{cycle}]`）**: `cycle list` / `cycle status` / `next` で進行中のサイクルの状態を読み、「{サイクル} を進める」「新しいサイクルを始める」「各サイクルの進捗を詳しく確認する」から選ばせる。サイクルを選ぶと、その状態に合ったスキル（planner / architect / builder / close-cycle）を起動する。読むだけで、ファイルの書き込み・コミット・ブランチの切り替えはしない。`disable-model-invocation: true` で、明示的に起動したときだけ動く。Codex 用入口はまだない

### Migration

- 対応は不要。既存のスキルとコマンドは変わらない

## [2.6.0]

builder のコードレビューとセキュリティレビューを、Claude Code と Codex に組み込みのレビュー機能へ移した。どのプロバイダで、どのモデル・エフォートで、何回まで回すかを設定できる（[#57](https://github.com/tak-solder/hikyaku/issues/57)）。

### Added

- **`[review]` 設定**: `provider`（`auto` / `claude` / `codex`）、`max_rounds`（`1` / `n` / `0` = 無制限）、`auto_fix`、`timeout`（分）を持つ。モデルとエフォートは `[review.claude]` / `[review.codex]` に書き、`[review.code]` / `[review.security]` / `[review.doc]` と `[review.<種類>.<プロバイダ>]` で種類ごとに上書きできる。未知のキーはエラーになる。`config --json` の `review.<種類>.providers` は、プロバイダを決める規則を優先順に並べたもの（`provider_for` はメインのプロバイダが決まるまで解決できないため）
- **`hikyaku review resolve` / `review run`**: レビューの起動方法を解決し、`claude -p "/code-review ..."`・`/security-review`・`codex exec review` を別プロセスで実行する。生の出力は `.git` の中に保存する。空の結果・エラー・タイムアウトは終了コード 1 にし、指摘0件と取り違えないようにした
- **`[review.provider_for]`**: メインのセッションのプロバイダごとに、レビューの実行先を書く（例: `claude = "codex"`、`codex = "claude"`）。行が無ければ `provider` に戻る。種類ごとに `[review.<種類>.provider_for]` でも書ける。「もう一方」のような相対の指定にしないのは、プロバイダが増えたときに意味が決まらなくなるため
- **環境変数 `HIKYAKU_REVIEW_PROVIDER`**: 設定ファイルの `provider` より優先し、全種類のレビューのプロバイダを上書きする。クラウド環境など、設定したプロバイダの CLI が使えない場所のため。値の出所は `review resolve` と `config` に表示する。CLI を起動できないときに別のプロバイダへ自動で切り替えることはせず、失敗のメッセージでこの変数を案内する
- **クラウド環境でのプロバイダの固定**: `CLAUDE_CODE_REMOTE=true` なら `claude`、`CODEX_ENVIRONMENT_ID` が空でなければ `codex` に固定する。各プロバイダのクラウド環境には相手の CLI が無いため。`HIKYAKU_REVIEW_PROVIDER` と設定ファイルより優先し、出所は「クラウド環境（<変数名>）」と表示する
- プロファイルに code / security の `max_rounds` の既定値を足した（express / economy = 1、standard = 2、thorough = 3）
- `skills/builder/references/security-review.md`: `/security-review` を使えないとき（スタックしたビルド、origin/HEAD が無いリポジトリ、Codex）に渡すセキュリティの観点

### Changed

- builder の Step 6 は、実装をローカルでコミットしてからネイティブのレビューを並列に実行し、`max_rounds` まで繰り返す。前の回と同じ指摘が繰り返されたら回数に関わらず止めて対応を尋ねる。plan.md のスコープ準拠は builder 自身が差分と突き合わせて確かめる
- doc-reviewer を起動する planner / architect / build-manager / builder は、`hikyaku review resolve doc` で起動方法を決める。メインと同じプロバイダなら従来どおりサブエージェント、別のプロバイダなら定義の本文を指示文にして別プロセスで実行する
- `codex/compatibility.md` に、`--self claude` を `--self codex` に読み替える規約を足した
- `code-architect` / `code-explorer` / `doc-reviewer` のエージェント定義から `model: sonnet` を削除した。`CLAUDE_CODE_SUBAGENT_MODEL` を設定していればそのモデルで、していなければメインのセッションと同じモデルで動く。`cycle-scanner` は `haiku` のまま

### Removed

- `code-reviewer` と `security-reviewer` のエージェントを削除した

### Migration

- 既定のままなら対応は不要。コードとセキュリティのレビューは、メインのセッションと同じプロバイダのネイティブのレビュー機能で行われる。standard では最大2回、thorough では最大3回、指摘がなくなるまで再レビューするようになる。従来どおり1回にするなら `[review] max_rounds = 1` を書く
- 別のプロバイダでレビューするには、そのプロバイダの CLI（`claude` または `codex`）を PATH に入れ、ログインしておく
- Claude Code と Codex のクラウド環境では、設定に関わらずそこで動いているプロバイダでレビューする。対応は不要
- それ以外で設定したプロバイダの CLI が無い環境では、`HIKYAKU_REVIEW_PROVIDER=claude` のように環境変数で切り替える
- `/security-review` は origin リモートを使う。origin/HEAD が無いリポジトリでは自動で指示文の形に切り替わる
- エージェント `hikyaku:code-reviewer` / `hikyaku:security-reviewer` を直接呼んでいた独自の手順は、`hikyaku review run` に置き換える
- サブエージェントの既定のモデルが Sonnet 固定からメインのセッションのモデルに変わる。従来どおり Sonnet で動かしたい場合は、Claude Code を起動する環境で `CLAUDE_CODE_SUBAGENT_MODEL=sonnet` を設定する

## [2.5.0]

### Changed

- Claude Code 用の全10スキルから `disable-model-invocation` を削除し、モデル（AI 自身）がスキルを呼び出せるようにした。代わりに各スキルの `description` に「モデルによる Hikyaku ワークフロー以外からの呼び出しは禁止です。」を追記し、ワークフロー外での誤呼び出しを防ぐ

### Migration

- 対応は不要。`/hikyaku:...` での起動は従来どおり使える。Hikyaku ワークフローの実行中は、AI が次のスキルを自分で呼び出すことがある

## [2.4.2]

### Added

- Codex 用の `.codex-plugin/plugin.json`、`.agents/plugins/marketplace.json`、`codex/skills/*/SKILL.md` を追加した。Codex では専用入口から従来の Hikyaku 手順を読み、パス・引数・内部スキル・エージェント委任の表記を Codex の機能に読み替える
- `codex/compatibility.md` に Codex での実行規約を追加し、`docs/getting-started-codex.md` に導入と起動方法を記載した

### Changed

- 共通手順の 2.4.1 を取り込み、差し戻し・受け入れ基準の追跡・PR レビュアー割り当て・指摘からの追加設計に対応した
- Codex 向けの CI を `check-codex-plugin.yml` に分離し、`codex-plugin` ブランチ向け PR でマニフェストのバージョン形式・更新と入口の参照先を検証するようにした。更新検出の対象は Codex 固有のファイルに加え、共通の `skills/`・`agents/`・`scripts/` も含む。スクリプトの型チェック・テストも `codex-plugin` 向け PR で実行する
- Claude Code 用の全10スキルと Codex 用の全9スキルから、フロントマターの `metadata`（`repository` / `version`）を削除した。バージョンは各プラグインのマニフェストに集約した。開発ルールと CI もスキル内のバージョンを要求しない形に揃えた

### Migration

- `SKILL.md` の `metadata.version` を参照する独自ツールは、対象ホストの `.claude-plugin/plugin.json` または `.codex-plugin/plugin.json` の `version` を参照するよう変更する
- Claude Code 利用者の操作は変わらない。従来の `/hikyaku:...` と `skills/`・`agents/` の手順は維持する
- Codex 利用者は `codex plugin marketplace add tak-solder/hikyaku@codex-plugin` でマーケットプレイスを追加し、プラグインをインストールする。`$hikyaku:init` などの Codex 用スキルを選ぶ。Node.js v22.18.0 以上が必要

## [2.4.1]

conductor を実際に回したときに見つかった問題を直し、最後の PR に付いた指摘へビルドを足して対応する入口を足した。

### Added

- **architect の指摘からの追加設計（`/hikyaku:architect {cycle} add {指摘}`）**: 全ビルドを終えたあとに付いたレビューの指摘を受けて、対応するビルドを足す。architect のブランチで作業し、並行サイクルの確認と既存コードの調査は行わない。設計の変更が要るときだけ質問・設計判断・承認を経て、build-manager でビルドを追加し、PR を作る。完了したビルドは更新しない
- **conductor**: 最後の PR が開いたまま再実行されると、指摘にビルドを足して対応するかを人間に尋ね、対応する指摘を受け取って architect を追加設計として起動する。追加したフェーズの PR は、最後の PR の本文に追記する
- **`hikyaku conductor launch architect {cycle} add --message {指摘のファイル}`**: 追加設計の子を起動する。初回の起動でも `--message` が必須で、中身がプロンプトの `add` の後ろに続けて渡る

### Fixed

- **`hikyaku conductor launch`**: 子に `ScheduleWakeup` / `CronCreate` を使わせない。子が gate を出したあとタイマーで回答を待つと、`claude -p` が終了せず、結果ファイルも完了の通知も監督に届かなかった。非対話規約にも、ブロックを出したらそのままターンを終えることを書いた

### Migration

- 対応は不要。設定・ファイル形式に変更はない

## [2.4.0]

ARCHITECT 以降を監督セッションに任せる conductor を追加する（[issue #40](https://github.com/tak-solder/hikyaku/issues/40)）。

### Added

- **`/hikyaku:conductor`**: PLAN 済みのサイクルを、ARCHITECT から最後のビルドまで非対話の子セッション（`claude -p`）に実行させる監督スキル。子の問いは `conductor parse` の振り分けに従って監督が答えるか人間に上げ、同意ゲート（G6 / G8 / G10）は起動時の合意によって監督に委任される。サイクルの統合ブランチ（`{cycle}/conductor`）を切り、各フェーズのブランチはそこから切って PR もそこへ向ける。監督は検証を済ませた PR を conductor ブランチに取り込み、デフォルトブランチにはマージしない。最後のビルドを取り込んだら conductor ブランチ → デフォルトブランチの PR を作って止まり、人間がマージしたあと再実行すると CLOSE から再開する
- **`skills/conductor/references/headless-protocol.md`**: 非対話で起動された子セッションが、問いの箇所で gate / done / blocked のブロックを出して止まるための規約
- **`hikyaku conductor asks`**: 子が出しうる問いと、監督・人間への振り分けを、サイクルの profile と設定を重ねて一覧する。子に許可するツールの一覧と、委任の範囲を決める設定のダイジェストも返す
- **`hikyaku conductor launch`**: 子（`claude -p`）の起動・再開コマンドを組み立てて返す。自分では実行しない。子に既定で許可するのは、スキルが使う `git` のサブコマンドと Hikyaku CLI の実行などに限る（`git -c` や `node -e` の形は許可しない）
- **`hikyaku conductor parse`**: 子の結果ファイルから gate / done / blocked を取り出し、gate なら問いの振り分けを返す。ブロックが規約どおりでなければ `violation` を返す
- **`launch` / `parse` の `--expect-digest`**: 監督が起動時に人間と合意したときの設定のダイジェスト（profile と `.hikyaku.config` の内容から作る）を渡す。設定が変わっていればエラーで止まる
- **`hikyaku pr request-reviewers <phase> [<cycle>] --pr <PR>`**: PR を作った直後に、設定のレビュアーをアサインする。PR の実際のマージ先が conductor ブランチなら `[conductor] phase_reviewers`、それ以外なら `[pr] reviewers` を使う。PR の作成者本人・依頼済み・レビュー済みの相手には依頼せず、`--dry-run` で依頼予定だけを返す。依頼は `gh pr edit --add-reviewer` で行うので `@copilot` も使える
- **`[pr] reviewers` / `reviewers_skip`**: PR を作る全てのスキルがアサインするレビュアーと、スキル（`init` / `bp-guide` / `create` / `plan` / `architect` / `build` / `close` / `conductor`）ごとにアサインをオフにする設定。既定は空で、設定しなければ挙動は変わらない
- **`[conductor] phase_reviewers` / `review_timeout`**: conductor ブランチ向けのフェーズの PR にアサインするレビュアーと、レビューの依頼や CI を待つ上限（分。既定 15）
- **`hikyaku conductor check-pr`**（`gh` の応答に必須のフィールドが無い、型が違うなどの場合は、判定せず終了コード 1 で止まる。Draft は `isDraft` が `false` と確認できたときだけ Ready とみなす）: フェーズの PR を conductor ブランチに取り込む前に、マージ先が conductor ブランチであること・PR が開いていること・Draft でないこと・レビューの依頼（人・チーム・Bot）が残っていないこと・未解決のレビュースレッドが無いこと・CI が失敗も待機もしていないことを `gh` で確かめる。`--wait` は、待てば解消しうる問題（CI の実行中、レビューの依頼が残っている）だけで止まっているあいだ確かめ直し、上限（`review_timeout`）を超えたら `timedOut` で返す。`[conductor] require_approval = true` なら、1人以上の承認があり変更の要求が残っていないことも求める。承認と変更の要求は、レビュアーごとに承認・変更の要求・取り下げのうち最新のもので判定し、コメントだけのレビューでは上書きしない。CI のチェックの状態を判定できなければ失敗とする。`--wait` のときは、PR を作った直後にチェックがまだ登録されていなくても最初の 60 秒は待つ。`--interval` は 1 秒以上。結果の `headSha`（検証した PR の head のコミット）を、監督は取り込みに使う。満たさなければ終了コード 2。監督はローカルの `git merge` で取り込むため、ブランチ保護の必須チェックが働かない。その代わりの検証
- **`hikyaku conductor lint`**: 子として動くスキルの問いのタグと、conductor の ID の表の食い違いを検出する（プラグイン本体の開発用。CI の check-scripts が実行する）
- **`[conductor]` 設定**: `escalate` / `delegate`（問いの ID ごとに人間・監督への振り分けを上書きする）、`allowed_tools`（子に許可するツールを足す）、`budget_per_run`（呼び出しごとの費用の上限。既定 0 で上限なし）、`require_approval`（PR を取り込む条件に承認を加える。既定 false）、`model` と `[conductor.models]`（子のモデル。全フェーズの既定と、フェーズごとの上書き。未指定なら Claude Code の既定）

### Changed

- **PR を作るスキル（planner / architect / builder / close-cycle / create-cycle / init / bp-guide）**: PR を作った直後に `hikyaku pr request-reviewers` を呼ぶ手順を足した。設定が空なら何もしない
- **ブランチのフェーズ名に `conductor` を追加**: `branch verify conductor` / `pr title conductor` などで conductor の統合ブランチを扱える。`context` は読むべきフェーズではないとして拒否する。`pr base` は、conductor ブランチの上に積んだフェーズでは conductor ブランチを返し、conductor ブランチ自身の PR は常にデフォルトブランチへ向ける。conductor ブランチは、デフォルトブランチから切った直後でも、デフォルトブランチの `PR` 列にビルドが記録されるまでは取り込み済みとみなさない
- **architect / builder / build-manager / close-cycle / retrospective**: ユーザーに尋ねる箇所に `（G8）` や `（ask: branch）` の形で ID を付けた。手順は変わらない

### Migration

- conductor を使わない場合、対応は不要。`[pr] reviewers` を設定しなければ、既存のスキルの挙動は変わらない（PR を作った直後に `pr request-reviewers` が呼ばれるが、何もしない）
- conductor を使う場合は、監督のセッションで `Bash(claude -p:*)` を許可する。テストのコマンドが子の既定の許可（`git` / `ls` / `cat` と Hikyaku CLI の実行など。`node` は Hikyaku CLI 以外を許可しない）に含まれなければ、`[conductor] allowed_tools` に足してコミットする。手順は conductor にある

## [2.3.0]

各フェーズの成果物の形式を見直した。受け入れ基準をフェーズをまたいで番号で追跡できるようにし、handoff.md を昇格先ごとの節に分け、企画でやらないと決めたことの書き場所を作った。

### Added

- **`hikyaku validate`**: `user-stories.md` の受け入れ基準に番号（`US-N.M`）があれば、番号の重複、`issue.md` の「対応する受け入れ基準」からの存在しない番号への参照、どのビルドにも割り当てられていない受け入れ基準を検出する。番号が1つも無いサイクルは検査しない。ビルド分割の前（tasklist が空）は割り当ての網羅を見ない
- **planner（user-stories.md）**: 受け入れ基準に `US-{ストーリー番号}.{連番}` の番号を振る。やらないと決めたことは、ストーリーにせず「スコープ外」の節に理由とともに書く（MoSCoW の Won't はここに入る）
- **build-manager（issue.md）**: 「対応する受け入れ基準」の節を追加した。そのビルドで満たす user-stories.md の番号を書く。見出しは `validate` が読むので変えない
- **builder（test-spec.md）**: 各シナリオに、検証する受け入れ基準の番号を書く「対応」欄を追加した
- **doc-reviewer**: user-stories では受け入れ基準の番号不備とスコープ外との矛盾を、architecture ではスコープ外に挙げたものを設計に含めていないかを、tasklist では「対応する受け入れ基準」の中身が issue.md のスコープで満たせるかを、test-spec では番号が各シナリオに現れるかを見る

### Changed

- **builder（handoff.md）**: 節を読み手で分けた。前半の「後続ビルド向け」は実装内容の要約・公開インターフェース・実装中の判断・環境変更・意図的に残した未対応、後半の「昇格素材（close-cycle 向け）」は overview への影響・新たな制約・踏んだ落とし穴・覆した設計判断。「技術的判断の記録（ADR-N）」は、本物の ADR と紛らわしいため「実装中の判断」に、「既知の制約・注意点」は「意図的に残した未対応」と「新たな制約」に分けた
- **close-cycle**: handoff.md からは「昇格素材」の節だけを拾い、節ごとの昇格先（overview / constraints / learnings / ADR）に振り分ける。覆された設計判断は、旧 ADR を `superseded` にして新エントリを起こす
- **architect**: user-stories.md の「スコープ外」に挙げたものは設計に含めない。分割後の `validate` で割り当て漏れが報告されたら、既存ビルドへの割り当てかビルドの追加で埋める

### Migration

- 対応は不要。番号の無い user-stories.md を持つ既存サイクルは、これまでどおり検査されない
- 番号を振った user-stories.md で、`issue.md` に「対応する受け入れ基準」の節が無いビルドがあると `validate` が失敗する。2.3.0 より前に作ったサイクルの途中で番号を足す場合は、既存の issue.md にも節を足す（基盤整備などで対応しないビルドは「なし（理由）」と書く）
- 2.3.0 より前に書かれた handoff.md も、close-cycle はそのまま読める（節の外の発見は内容で昇格先を判断する）

## [2.2.1]

スキルとエージェント定義を監査し、実装やほかの指示ファイルと食い違っていた記述を直した。あわせて、本文の強調を各ファイル数カ所に絞った。

### Fixed

- **architect（references/templates.md）**: ADR のテンプレートを SKILL.md の運用に揃えた。`hikyaku` 管理では判断ごとに日付ファイル（`{YYYYMMDD}-{slug}.md`）を作り、`status: accepted` で書き、覆すときは旧エントリを `superseded` にする。Step 4c が参照していた design-delta.md のテンプレートを追加した。Hikyaku が作らない tech-stack / db-schema / interfaces のテンプレートを削除した
- **architect**: 差し戻しからの再設計では、Step 6 のブランチ確認も `branch verify build-{NN}` で行う。コードと食い違う参考ドキュメントは handoff.md ではなく codebase-survey.md に記録する。既存の ADR を覆す場合は、新しいエントリとして記録する
- **retrospective**: `retrospective = "prompt"` を「デフォルト」と書いていた誤りを直した（既定は profile により `auto` か `skip`）
- **doc-reviewer**: コードレビューの参照先を builder Step 8 から Step 6 に直した。参照するドキュメントを v1 のファイル名（`interfaces.md` / `decisions.md` / `AD-N`）から論理名に改めた
- **code-reviewer**: `conventions.md` を論理名 `conventions` に改めた（実体が AGENTS.md の場合がある）
- **init / close-cycle**: 完了時の案内から、create-cycle が受け取らない `--profile` を削除した
- **planner / architect / builder / close-cycle / init / bp-guide**: 実行手順に素の `hikyaku` で書かれていたコマンドを `node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts"` 形式に揃えた（`hikyaku` はユーザーのシェル関数で、スキルの実行環境には無い）
- **builder（references/retry-policy.md）**: 上限2回に合わせ、報告フォーマットから3回目の行を削除した
- **bp-guide**: Step 4 の「承認前に書き込まない」を「承認前にコミットしない」に改めた（`bp test` のために変更案を一時的に書く手順と矛盾していたため）

### Changed

- 全スキルとエージェント定義で太字を、手順を誤ると取り返しのつかない制約（ブランチ確認、PR への同梱、承認前に書き込まない等）に絞った。文言は変えていない
- v1 / v2 の経緯を書いていた箇所を、現在のルールだけの記述にした
- BP とセッションの説明から「1セッション20万トークン」を削除した。基準は「1セッションで実装から PR 作成までを完結できるか」で、実際の大きさは基準表と振り返りの実績で調整する（実運用では1セッションが20万トークンを超えることが多く、目安として機能していなかったため）。`hikyaku init` が生成する `bp-guide/README.md` の冒頭文も同じ表現にした

### Migration

- 対応は不要。設定・ファイル形式・CLI に変更はない
- BP のしきい値と既定値は変わらない。生成済みの `bp-guide/README.md` はワークスペースの持ち物なので書き換わらない。20万トークンの記述を消したい場合は手で直す
- 既存の `AD-N` 形式の ADR を `repo` 管理で使っている場合はそのまま使える（テンプレートは `hikyaku` 管理のときだけ適用される）

## [2.2.0]

builder から architect への差し戻し経路を定義した（[issue #41](https://github.com/tak-solder/hikyaku/issues/41)）。

### Added

- **`{cycle}/return.md`**: builder が architect に差し戻すときに書く記録。差し戻し元のビルドのブランチにだけコミットし、デフォルトブランチにはマージしない。1行目の見出し `# 差し戻し: build-NN` から差し戻し元のビルドを読む。テンプレートは builder の references にある
- **builder**: 設計どおりでは要件を満たせないと分かったら、自分で設計を変えずに「設計に合わせる / このビルドの中で設計を改める / architect に差し戻す」を確認する。差し戻すなら `return.md` を書いて止まる（handoff.md・振り返り・PR・`tasklist done` は行わない）。Step 2 で差し戻し中と分かったら、作業を始めずに architect を案内する
- **architect**: `/hikyaku:architect {cycle} build-NN` で、差し戻しからの再設計として動く。差し戻し元のビルドのブランチ上で再設計し（architect 用のブランチも PR も作らない）、最後に `return.md` と差し戻し元の plan.md / test-spec.md を削除する

### Changed

- **`hikyaku cycle status` / `cycle list` / `next`**: 作業ツリーに `return.md` があれば、フェーズは `building` のまま「差し戻し中: build-NN」と表示し、再開コマンドに `/hikyaku:architect {cycle} build-NN` を案内する。`next` は差し戻し中に着手可能なビルドを返さない。JSON 出力に `returned` を追加した

### Migration

- 対応は不要。`return.md` が無いサイクルの挙動は変わらない
- 差し戻しは差し戻し元のブランチの上でだけ検出される。他のブランチやチェックアウトから差し戻しに気づく仕組みは無い

## [2.1.0]

BP 見積もりの精度改善（[issue #34](https://github.com/tak-solder/hikyaku/issues/34) の 2・4）。基準表への当てはめをスクリプトに寄せ、基準表をワークスペースの持ち物にした。

### Added

- **`{HIKYAKU_ROOT}/bp-guide/`**: BP の基準表をワークスペースの持ち物にした。`rules.toml`（正本）/ `README.md`（人間向けの説明。表は `rules.toml` から生成）/ `cases.toml`（期待値テスト）の3ファイルで、`hikyaku init` が既定値から生成する
  - 加算要素は `flag`（該当すれば定数）/ `per`（1単位につき。`free` / `cap`）/ `tiered`（段階表）の3種類で書け、`input` で既存の指標の値を共有できる。リポジトリ固有の要素（「決済 API を叩くなら +2」「テーブル1つにつき Entity 設計で +1」）を足せる
  - 無ければ Hikyaku の既定値で動く。既定値は旧 `bp-guide.md` の表と同じしきい値で、境界の重なり（DB テーブル数 1 が BP1 と BP2 の両方に載る等）だけを決定的に解消した
- **`hikyaku bp estimate`**: 指標と加算要素の値を `--<キー>` で渡すと、基準表に当てた BP・内訳・`bp_max` に対する判定を返す。`--markdown` で plan.md / issue.md に貼る内訳表を出す。基準表に無いオプションはエラー（タイプミスで加算要素が黙って落ちるのを防ぐ）
- **`hikyaku bp guide`**: 現在有効な基準表と出どころ（ワークスペース / 既定値）、`bp estimate` に渡すオプション名を表示する
- **`hikyaku bp render`**: `bp-guide/README.md` のマーカーブロックを `rules.toml` から再生成する
- **`hikyaku bp test`**: `bp-guide/cases.toml` の期待値と算出結果を照合する。`bp-guide/` が無ければ組み込みの既定ケースを走らせる。`--builtin` はワークスペースを見ずに組み込みの既定値と既定ケースだけを照合し、プラグインの CI（check-scripts）がこれを実行する
- **`hikyaku bp history`**: 各ビルドの `retrospective.md` から見積もり・実績・乖離・セッションの完結状況を集める
- **`/hikyaku:bp-guide`**: ワークフローの外で基準表を運用するスキル。`bp history` を素材に `rules.toml` を調整し、期待値ケースを足し、README を再生成する。ブランチは `init` と同じサイクルに属さない形（`{prefix}{separator}bp-guide`）
- `hikyaku validate` が `bp-guide/` の構文・README の表の古さ・期待値の不一致を検出する。`hikyaku doctor` は `bp-guide/` が無いことを注意（warn）として出す

### Changed

- **build-manager / builder**: BP は LLM が表を読んで当てはめるのをやめ、入力値（新規ファイル数・実装行数・影響ファイル数・加算要素）を見積もって `bp estimate` に渡す。作成するファイルを名前で列挙してから数え、内訳表を issue.md / plan.md にそのまま貼る
- **retrospective（`build-NN`）**: 実績 BP は `bp actual` の実測値（新規ファイル数・追加行数）に申告（影響ファイル数・加算要素）を添えて `bp estimate` で出す。1セッションで完結したかを記録し、乖離の要因を「入力値の読み違え」と「基準表の問題」に分けて書く。節の形は固定（`bp history` が読む）
- **doc-reviewer（tasklist / plan）**: BP のレビュー対象は表への当てはめではなく入力値の妥当性（列挙したファイルとスコープ・クラス設計の整合、加算要素の取りこぼし）
- `skills/build-manager/references/bp-guide.md` から数値の表を除き、手順と入力値の数え方だけを残した。表は `hikyaku bp guide` が唯一の正
- `bp actual` の出力に、実績 BP を出すための `bp estimate` の引数を添えた（挙動は変わらない）

### Migration

- **v2.0 で初期化したワークスペースはそのまま動きます。** `bp-guide/` が無ければ既定値で計算し、`bp guide` / `bp estimate` の出力先頭に「既定値」と出ます。リポジトリに合わせて調整するなら `hikyaku init --root <HIKYAKU_ROOT>` を再実行してください（無いファイルだけ生成します）
- 旧表で曖昧だった境界は既定値で片方に寄せています（DB テーブル数 1 → BP2、3 → BP3、6 → BP8。画面数 5 → BP8。新規ファイル数 30 → BP8、0 → BP1）。2.0.0 で LLM が選んだ値と1段階ずれることがあります
- `.hikyaku.config` に変更はありません。2.0.0 で作ったサイクルはそのまま引き継げます

## [2.0.2]

### Changed

- **ブランチ規則検証メッセージ**: ユーザーが Hikyaku の命名規則に沿わないブランチにいる場合のメッセージを簡潔にした
  - 推測による進行を避け、明確な指示を提示するようにした

### Migration

- 利用者側での対応は不要。メッセージの表示内容が変わるのみ

## [2.0.1]

### Added

- **`test_spec_review`**: builder が `test-spec.md` に対して `doc-reviewer` を起動するかどうかを、`plan_review` から独立して指定できるようにした（`context: test-spec`）
  - 既定値は `plan_review` と同じプロファイル別の値（express / standard / thorough で `true`、economy で `false`）
  - plan.md はレビューしつつ test-spec.md だけ省く、といった組み合わせが個別キーの上書きで作れる

### Migration

- 既定値は変わらないため、`test_spec_review` を明示していない設定は従来どおり動作する
- v1 時代に存在した同名キー（test-spec 承認ゲートの skip、v2.0.0 で廃止）とは意味が異なる。今回の `test_spec_review` は `doc-reviewer` によるレビューの有無を切り替えるキーで、G8（plan + test-spec の人間承認）はこれまでどおりプロファイルの管轄外で常に有効

## [2.0.0]

複数サイクルの並行実行、ファイル正への一本化、決定的な処理のスクリプト化を軸とした大規模改修。設計の経緯と判断理由は [issue #26](https://github.com/tak-solder/hikyaku/issues/26) に記録している。

### Added

- **CLOSE フェーズ（`/hikyaku:close-cycle`）**: 実装済みの成果を永続ドキュメントへ昇格させ、サイクルを締める。永続ドキュメントを書けるのはこのスキルだけになった（ADR の追記のみ architect が例外）
- **`/hikyaku:init`**: ワークスペースを初期化し、リポジトリ既存の設計ドキュメントを `document-guide.md` に登録する。v1 からの移行もここで行う
- **`/hikyaku:create-cycle`**: サイクルを作成する。`--profile` は必須で、config の値は推奨として提示するだけ
- **`document-guide.md`（必須）**: 永続ドキュメントの所在と管理主体を宣言する。**存在しなければ Hikyaku は動作しない**。管理列（`hikyaku` / `repo` / `未作成` / `対象外`）が「誰の持ち物か」を示し、`repo` なら既存形式が正で Hikyaku は追記しかしない
- **`cycles.md`（必須）**: サイクル索引。並行サイクル検出の起点で、`hikyaku` 列に作成時のバージョンを記録する
- **CLI（`scripts/hikyaku.mts`）**: 決定的な処理をすべてスクリプトへ移した。**Node v22.18.0 以上が必要**。実行時依存ゼロで、CI では clone するだけで動く
  - 書き込みコマンドはすべて `--dry-run` に対応。終了コードは `0` 成功 / `1` エラー / `2` 検証失敗
- **profile（express / economy / standard / thorough）**: 承認ゲートとレビューの量をサイクル単位で選べる。`cycles.md` に記録され、作成後は変わらない（→ [プロファイル](docs/configuration/profiles.md)）
  - G1（user-stories 承認）/ G6（tasklist 変更）/ G8（plan + test-spec）/ G10（永続ドキュメント昇格）はどの profile でも省略しない
  - `code_review` も全 profile で実行する。`security_review` の既定は `recommended` で、`off` にはしない
- **サイクル固有の設定（`{HIKYAKU_ROOT}/cycles/{NNN}-{slug}/.hikyaku.config`）**: そのサイクルだけキー単位で上書きする。`base_branch` / `[branch]` / `[pr]` / `[session]` / `[external]` も対象で、サイクルごとに向かうブランチ・ブランチ命名規則・PR タイトル・セッション名・外部投影先を変えられる
  - 指定するとエラーになるのは `hikyaku_root`（ワークスペースの所在そのもので、サイクル設定をどこから読むかが決まらなくなる）と `profile`（`cycles.md` が唯一の正）だけ
  - 対象サイクルをブランチ名から決める処理は、サイクルを1件ずつ、そのサイクル自身の `[branch]` で解析して照合する。他サイクルの規則で偶然解析できても、取り出したサイクル名が一致しなければ採用しない
  - サイクルごとに `[branch]` を変えると、古い名前のブランチはそのサイクルのものと見なされなくなる（対象サイクルの明示を求められる）。既にブランチを切ってある状態で変えるときはブランチ名も揃える
- **`ask`（サイクル作成時に決める）**: ルート設定の `ask` にキー名を並べると、`create-cycle` がその値をユーザーに尋ね、答えをそのサイクルの `.hikyaku.config` に記録する。ベースブランチや外部投影先のように「サイクルごとに変えたいが、値は作るときまで決まらない」ものを扱う
  - 指定できるのは `base_branch` / `branch.prefix` / `branch.separator` / `pr.title` / `session.title` / `external.target` の6つ。リポジトリルートでのみ意味を持ち、サイクル設定に書くとエラーになる。書き間違えたキー名もエラーにする
  - `profile` と同じ考え方で、設定ファイルの値は尋ねるときの既定として提示するだけ。値そのものは「尋ねる」の合図にしない（`base_branch = "ask"` のような番兵にすると、`ask` という名前のブランチと区別できないため）
  - 答えなくてもエラーにはならず、ルート設定の値がそのまま使われる。答えていないキーは `hikyaku config <cycle>` に「未回答」として出る
  - `cycle new` に `--base-branch` / `--branch-prefix` / `--branch-separator` / `--pr-title` / `--session-title` / `--external` / `--external-repo` / `--external-project` を追加した。`--dry-run` は書き出す `.hikyaku.config` の内容と、まだ答えていないキー・その既定値・渡し方を表示する
- **`tasklist_review`**: build-manager が `tasklist.md` / `issue.md` を書き込む前に `doc-reviewer` を起動する（`context: tasklist`）
  - BP見積もり乖離 / design-delta網羅漏れ / スコープ重複 / 検証不能な受け入れ基準 / 依存関係の不備を証拠ベースで報告する
  - 既定値は `plan_review` などと同じ（express / standard / thorough で有効、economy で無効）。個別キー `tasklist_review` で上書きできる
  - build-manager は承認前にファイルへ書き込まないため、レビュー対象は `tasklist add --dry-run` の出力と issue.md 本文をプロンプトに直接含めて渡す（`architecture_review` / `plan_review` はファイル書き込み後にレビューする点が異なる）
- **`hikyaku context <phase> [<cycle>]`**: そのフェーズで読むべきドキュメントの候補を返す。フェーズ→論理名の対応はこのコマンドが唯一の正
- **ブランチ命名規則と `hikyaku branch verify`**: `{prefix}{separator}{cycle}{separator}{phase}`。今いるブランチを規則と突き合わせ、不一致なら期待する名前と切り替えコマンドを返す
- **`[session] title`**: セッション名のテンプレート。空文字なら変更しない
- **`.hikyaku.local`**: このチェックアウトで最後に作業したサイクルを記録する（git 管理対象外）。サイクル省略時の対象決定にだけ使う
- **外部システムへの親 issue**: サイクルに1つの親と、各ビルドの子を投影する。参照は作成後に自動で記録される（親は `cycles.md` の外部列、子は `tasklist.md` の issue 列）
- **`hikyaku external ref`**: PR 本文へ入れる参照行を返す（build-NN と close は `Closes`、他フェーズは `Refs`）
- **`hikyaku cycle link` / `hikyaku tasklist link`**: gh CLI が使えない環境で、スキルが MCP ツール経由で投影した参照を記録する
- **`[review.security].triggers`**: `security_review` を推奨する判定基準を自然言語で記述できる
- **`cycle-scanner` エージェント**: 走行中の他サイクルの設計差分を読み、重複を報告する（軽量モデル）
- **利用ドキュメント（`docs/`）**: Getting Started・概念・各フェーズ・設定リファレンス・運用ガイド・CLI リファレンス・移行ガイドを追加した。README.md は入口に縮小し、詳細は `docs/` を唯一の正とした
- **`hikyaku pr base <phase> [<cycle>]`**: PR のマージ先ブランチを返す。先行フェーズのブランチから積んでいる（スタックしている）場合はそのブランチを、そうでなければデフォルトブランチを返す。スタック元は状態として保存せず、「同じサイクルの Hikyaku ブランチのうち、HEAD の履歴に含まれていて、まだ base に取り込まれていない、最も近いもの」として導出する。マージ済みのブランチも HEAD の祖先になるため、取り込み済みを除かないと「デフォルトブランチから切っただけ」をスタックと誤判定する
  - 取り込み済みの判定は、祖先関係とデフォルトブランチの `PR` 列を併用する。**squash merge / rebase merge ではマージ済みでもブランチの先端が base の祖先にならない**ため、祖先関係だけでは既に削除されたブランチを PR の base に指名してしまう
  - スタック元が origin に存在しない場合は警告する
  - マージ状況を確認できない（デフォルトブランチの tasklist も base の ref も読めない）場合はスタック元を推測せず、デフォルトブランチを返す
  - `--ref` でローカルに解決できる ref を返す。PR の base に渡すのはブランチ名だが、`git merge-base` に渡すには解決できる ref が要る（リモート追跡参照しか無いブランチを名前のまま渡すと解決に失敗し、コミット済み差分が空のままレビューされる）
- **`branch verify` の `stackedOn` / `prBase`**: スタック元と、PR のマージ先を出力に加えた。builder はブランチ決定時にこれを見て、スタックになることをユーザーへ伝える

### Changed

- **着手可能・待機の判定を `HEAD` 基準にした**: 問うているのは「依存ビルドの成果が、いま居るブランチの履歴に在るか」であって、デフォルトブランチにマージされたかではない。マージでも、先行ビルドのブランチから積む（スタックする）ことでも着手できる。`PR` 列の更新は実装と同じコミットに同梱されるため、`HEAD` で `PR` 列が非空であることがそのまま実装が履歴に在ることを意味する。判定がリモート追跡参照とネットワークから完全に切り離され、古い `origin/{base}` で判定が変わることがなくなった
  - 作業ツリーのファイルではなく `HEAD` を読むため、**未コミットの編集は数えない**。`tasklist done` からコミットまでのあいだ、そのビルドは未完了に見える
  - `tasklist.md` を3つの断面で読み、buildID で突き合わせる。一覧と依存グラフは作業ツリー（まだコミットしていない追加分も候補に出すため）、`PR` 列（着手判定・中断点）は `HEAD`、`PR` 列（マージ済みラベル・`completed` 判定）は `origin/{base}`
- **`deriveState` を2つの問いに分けた**: `completed` かどうかはリポジトリ全体の問いなのでデフォルトブランチで、中断点の特定はツリーローカルの問いなので `HEAD` で判定する。同じ入力で両方を答えていたため、スタック中にマージ待ちの先行ビルドが「未完了」に混ざり、中断点が古いビルドへ戻っていた。デフォルトブランチを読めない場合は `completed` と判定しない（close-cycle を誤って勧めるほうが害が大きい）
- **`cycle list` / `cycle status` を `next` と同じ断面に揃えた**: 作業ツリーの `PR` 列でフェーズを判定していたため、最後のビルドで `tasklist done` した直後に `completed` と表示して close-cycle を勧めていた。ビルド列は「マージ済み / 全体」になり、手元で完了しマージ待ちのビルドは `(+n)` と `マージ待ち:` 行で示す
- **判定の出所を出力するようにした**: どの ref を、いつ時点の内容として読んだかを `next` と `cycle status` が表示する
- **`origin/{base}` が古いときだけ追跡参照を1本更新するようにした**: `git ls-remote` の結果（着手中の検出で既に取得済み）とローカルの `origin/{base}` を比べ、食い違うときだけ `git fetch origin +refs/heads/{base}:refs/remotes/origin/{base}` を実行する。作業ツリーにもローカルの `{base}` にも触らない。**着手判定はこの ref を見ないので、fetch の成否で着手できるかは変わらない**。`--no-fetch` で無効にできる
- **ref の読み取りで「ファイルが無い」と「ref が読めない」を区別するようにした**: 前者は「その断面には1件も無い」と確定できるため作業ツリーへ縮退しない。両方を同じ失敗として扱っていたため、ARCHITECT の PR が未マージなだけの状態で作業ツリーへ縮退し、ビルドブランチ上の自分の `PR` 列を「マージ済み」として拾っていた。判定は終了コードで行う（`fatal:` メッセージは locale 依存のため）
- **待機中のビルドについてもブランチの存在を表示するようにした**: 従来は着手可能なビルドしか照合していなかったため、他セッションが積んで作業中でも「待機中」としか見えなかった
- **`code-reviewer` / `security-reviewer` の差分基準を `origin/main` の決め打ちから `{BASE_BRANCH}` に変えた**: base はサイクルごとに変えられ、スタック時は先行ビルドのブランチになる。builder が `pr base` で導出して渡す
- **スキルは HIKYAKU_ROOT を引数に取らなくなった**: `.hikyaku.config` から解決する。サイクルの指定も任意で、省略時は 現在のブランチ → `.hikyaku.local` → 唯一の進行中サイクル の順に決まる。決められないときはユーザーに尋ねる
- **設定を置ける場所をリポジトリルートとサイクルディレクトリの2箇所にした**: ルートの `.hikyaku.config` が必須になり、`{HIKYAKU_ROOT}/.hikyaku.config` は読み込まれない（残っているとエラー）
- **`create-cycle` から PLAN へそのまま続けられるようになった**: 既定は「続ける」。続ける場合は PLAN のブランチで作業し、PR を1本に畳む
- **gh CLI が無い場合も投影内容を返すようになった**: `reason: "gh-not-found"` とともに内容を出し、スキル側が GitHub MCP ツールで適用する
- **`tasklist.md` の `PR` 列を `[#12](URL)` 形式に整えるようになった**: 生の URL だと表が横に伸びるため。完了判定は「非空かどうか」の一点なので判定には影響しない
- **`{HIKYAKU_ROOT}/.gitignore` は `.hikyaku.local` の1行だけになった**: サイクル文書はすべてコミット対象になる。close-cycle が `retrospective.md` を昇格素材として読むため
- **サイクル構造**: `{HIKYAKU_ROOT}/cycles/{NNN}-{slug}/` にまとめ、永続ドキュメントは HIKYAKU_ROOT の外に置く
- **`DOC_ROOT` → `HIKYAKU_ROOT`**: 永続ドキュメントが外に出たため
- **状態を保存せず導出するようになった**: 保存するのは `cycles.md` の `status` 3値のみ。フェーズはファイルの存在、着手中はブランチの存在、完了は `tasklist.md` の `PR` 列から導出する
  - ビルドに `status` 列は無い。完了判定はデフォルトブランチの tree から読む（作業ツリーを見ると自分の PR 列が見えて誤判定するため）
- **architect が永続ドキュメントを書かなくなった**: 作るのは `design-delta.md` のみ。ADR だけが例外で `status: accepted` で追記する
- **builder が永続ドキュメントを書かなくなった**: 設計とのズレは `handoff.md` に記録し、close-cycle が昇格させる
- **全スキルが PR を作るようになった**: デフォルトブランチに入っていない情報は他サイクルから見えないため。フェーズ PR はドキュメントのみで、速やかにマージすることを想定する
- **成果物を1つ作るごとにコミット & push するようになった**: コミットされていないと中断検出が機能しないため
- **振り返りの改善提案に行き先ができた**: 分類が `doc:{論理名}` / `workflow` / `記録のみ` の3つになり、close-cycle が永続ドキュメントか `instructions.md` へ反映する。R-N は以後の取り決め、L-N は踏んだ地雷（`learnings` 行き）
- **`{HIKYAKU_ROOT}/instruction.md` → `instructions.md`**: `git mv` で改名するだけでよく、中身の変換は不要
- **`<SKILL_ROOT>` → `${CLAUDE_PLUGIN_ROOT}`**: 前者は公式の置換変数ではなかった
- **G4 の承認観点を「反映の正しさ」に限定した**: 技術選定は G3 で決着済みのため

### Removed

- **`issue_backend` の抽象化を廃止**: ファイルが常にマスターになり、外部システムへは `[external]` による冪等な片方向投影のみを行う。読み取りと完了判定は常にファイル
  - v1 では `github`/`asana` を選ぶと `build-*/` が丸ごと `.gitignore` され、リポジトリからビルドの中身が見えなくなっていた
- **G5（ビルド分割ドラフト承認）を廃止**: 外部システムでの issue 乱造を防ぐためのゲートだったため、ファイル正に変えた時点で理由が消えた
- **`tech-stack` / `db-schema` / `interfaces` を Hikyaku が作らなくなった**: 正はコード側（lockfile / マイグレーション / OpenAPI）にあり、写すと必ず腐るため。リポジトリにあれば参考として読むが、コードと矛盾したらコードを正とする
- **`test_spec_review` 設定を廃止**: G8（plan + test-spec の承認）として全 profile で常に有効になった

### Migration

**進行中のサイクルがある場合は、プラグインのバージョンを固定して完走してから移行してください。** `/hikyaku:init` が v1 構造を検出し、対話しながら移行します。手順は [v1 → v2 移行ガイド](docs/migration/v1-to-v2.md) にあります。

| 対応が必要なもの | 内容 |
|---|---|
| **Node.js** | v22.18.0 以上が必要になりました。`hikyaku doctor` で確認できます |
| **`doc_root`** | `hikyaku_root` へリネームしてください。当面は旧キーも読みます |
| **`issue_backend`** | **エラーになります。** `[external] target` へ移行してください。完了判定がライブ照会から `PR` 列に変わり挙動が変わるため、黙って読み替えることはしません |
| **`test_spec_review`** | 廃止されました。G8 として常に有効です |
| **ディレクトリ構造** | `planning/` `tasklist.md` `build-NN/` は `cycles/{NNN}-{slug}/` 配下へ移動します（`cycles/001-legacy/` へのアーカイブが第一候補） |
| **`architecture/` 配下** | 移動しません。`document-guide.md` に `repo` 管理として登録します |
| **`retrospective.md` 等** | コミット対象になります。v1 では `.gitignore` されていたため、サイクルをまたいで学びが蓄積しませんでした |
| **リポジトリルートの `.hikyaku.config`** | 必須になりました。`hikyaku_root` はここでのみ宣言でき、リポジトリルート自身（`.`）は指定できません |
| **`{HIKYAKU_ROOT}/.hikyaku.config`** | 読み込まれません。**残っているとエラーになります。** 内容をリポジトリルートへ移して削除してください |
| **`{HIKYAKU_ROOT}/instruction.md`** | `instructions.md` へ改名してください。`hikyaku validate` が旧名の残存を検出します |
| **スキルの引数** | `{HIKYAKU_ROOT}` を渡さなくなりました。`/hikyaku:planner 002-billing` のようにサイクルだけを渡すか、省略します |

移行の中心は「ファイルを動かすこと」ではなく、**既存ドキュメントを `document-guide.md` に `repo` 管理として登録すること**です。`AD-N` 形式の ADR もそのまま使い続けられ、形式変換は不要です。

`overview` が空の状態から始まるため、初回サイクルの architect は差分調査ができず全体調査になります（v1 と同じコスト）。初回の close-cycle で `overview` が作られ、2周目から差分調査が効きます。

## [1.0.0] - 2026-07-07

### Added

- **issue 保存先バックエンドの抽象化（`issue_backend`）**: `.hikyaku.config` に `file`（既定）/ `github` / `asana` を設定すると、各ビルドの issue.md / plan.md / handoff.md の記録先を切り替えられる
  - `github` では完了判定が sub-issue の open/close のライブ照会になり、PR マージ時の `Closes #N` で自動クローズされる
  - `tasklist.md` の buildID / title / BP / dependencies はどのバックエンドでもファイル管理のまま、依存関係判定の唯一の真実として維持する
  - `file` 以外では `build-*/` が丸ごと `.gitignore` の対象になる（外部レコードが正になるため、配下に残るファイルが無くなる）
  - `build-manager` がビルド記録 I/O 全般の唯一の窓口になった
- **中間成果物レビュー（`doc-reviewer`）**: `user_stories_review` / `architecture_review` / `plan_review`（既定いずれも `true`）に応じて、承認前の user-stories / architecture / plan をレビューする
  - `architecture` / `plan` ではセキュリティ設計の考慮漏れも報告対象に含む
- **DOC_ROOT レベルの config 上書き**: `{DOC_ROOT}/.hikyaku.config` で `doc_root` を除くキーをキー単位で上書きできる
- **プロジェクトディレクトリの自動初期化**: `/hikyaku:planner` の初回実行時に `{DOC_ROOT}/.gitignore` と `{DOC_ROOT}/.hikyaku.config` の雛形を冪等に生成する
- **`security-reviewer` の確度が低い懸念の報告**: 高感度カテゴリ（認証・認可、暗号、外部入力等）では、確定的な根拠が無くても具体箇所を指摘できる懸念を「確度: 要確認」ラベル付きで別枠報告する

### Removed

- **`security-reviewer` のエスカレーション判定を廃止**: `/security-review` への誘導をやめ、OWASP 系パターンの指摘に専念する。`/security-review` スキル自体は変更なく、任意のタイミングで実行できる

### Migration

- **破壊的変更**: `retrospective.md` / `test-spec.md` / `design-questions.md` / `build-{NN}/questions.md` が `.gitignore` の対象になり、以後コミットされません（`planning/questions.md` は architect の必須入力のため対象外）。既存のコミット履歴には影響しません
- `issue_backend` を設定しなければ `file` が既定となり、既存ワークフローの動作は変わりません
- `user_stories_review` / `architecture_review` / `plan_review` は既定 `true` のため、各承認前にレビューステップが挟まります。承認ラウンドは増えませんが、レビュー実行分のセッション消費が増えます
- builder からの `/security-review` 自動エスカレーションが無くなるため、セキュリティ感度の高い変更を扱う場合は実行タイミングを運用で決めてください
- 「確度が低い懸念」の報告により指摘件数が増える場合があります（重要度: 高/中/低とは別枠で提示されます）

## [0.8.1] - 2026-06-21

### Added

- **`test_spec_review` 設定オプション**: `false` にすると builder の test-spec.md 承認ゲートをスキップできる（既定: `true`）

### Migration

- 既存ワークフローへの影響はありません。未設定なら既定 `true` で従来の承認ゲートが維持されます

## [0.8.0] - 2026-06-07

### Added

- **`.hikyaku.config`（TOML）のサポート**: リポジトリルートに配置すると、スキル呼び出し時の引数省略や動作カスタマイズができる
  - `doc_root` — DOC_ROOT を固定し、各スキルの引数を省略可能にする
  - `base_branch` — PR のベースブランチ。未設定時は `git remote show origin` で自動検出する
  - `retrospective` — 振り返りを `prompt`（既定）/ `auto` / `skip` で制御する
  - `bp_max` — ビルド分割の BP 上限（既定: 8）
  - `code_review` / `security_review` — `false` で builder のレビューをスキップする（既定: `true`）

### Migration

- 既存ワークフローへの影響はありません。`.hikyaku.config` を作らなければすべて既定値です
- planner / architect / builder の `argument-hint` を `[{DOC_ROOT}]` に変更しました（引数がオプションであることの明示のみで、動作に影響はありません）

## [0.7.0] - 2026-05-20

### Added

- **企画フェーズの4項目サマリを永続化**: 「実現したいこと / 背景・目的 / 対象画面・対象データ / 制約・要件」を `planning/user-stories.md` の「## 概要」に記録する。会話表示のみで揮発していた合意内容を後段フェーズから参照できる
- **設計判断ログ（ADR）の新設**: `architecture/decisions.md` に、分岐ありと判定された判断を 決定 / 文脈 / 検討した案 / 採用理由 / トレードオフ の1エントリ（`AD-N`）として記録する
- **builder の判断追従**: builder が `architecture/decisions.md` を読み、採用案を意図せず覆さないようにした。覆す場合は新エントリの追記と handoff.md への記録を義務づける

### Migration

- 既存の `planning/`, `architecture/`, `build-NN/` の中身は変更不要です
- 作成済み `user-stories.md` への「## 概要」追記は任意です（新規ワークフローのみ義務）
- `decisions.md` は分岐ありの判断が出た時点で作成されます

## [0.6.0] - 2026-05-19

### Added

- **サブエージェント定義の新設**: `agents/` に `code-explorer` / `code-architect` / `code-reviewer` / `security-reviewer` を追加し、architect / builder から委任する
- **planner に「目的とスコープのすり合わせ」ステップを追加**: 質問ループの前に4項目を要約して認識を合わせる
- **architect の既存コード調査を並列化**: 規模に応じて `code-explorer` を複数起動し、返された Key Files はメインセッションが直接読む
- **architect に「主要設計判断の特定と分岐評価」を追加**: 代替案が複数ある判断で `code-architect` を2〜3並列起動し、trade-off 比較と推奨案提示を行う
- **builder に「コードレビュー」ステップを追加**: `code-reviewer` と `security-reviewer` を並列起動し、指摘ごとに「今修正 / 新ビルド化 / そのまま進める」を選べる
- **証拠ベースの判定ルール**: レビューの判定基準を数値しきい値から根拠の種類に変更し、各指摘に根拠ラベルを必須化した

### Migration

- 既存の `planning/`, `architecture/`, `build-NN/` の中身は変更不要です
- ステップ番号の変更はスキル内部の参照のため、対応は不要です

## [0.5.1] - 2026-05-11

### Added

- `.claude-plugin/plugin.json` に `license` フィールド（MIT）を追加

### Changed

- **BP 閾値を統一**: 複数ファイルに分散していた値を「分割推奨: 合計 BP 6以上 / 分割必須: 9以上」に揃えた。互換性への影響なし
- **設計フェーズの承認順序を変更**: 設計ドキュメントの承認を先に、ビルド分割を後にした
- builder に「後続ビルドのセッションは PR マージ後に開始する」注記を追加

### Fixed

- planner の description の typo を修正
- ディレクトリ構造例のインデントを揃えた

## [0.5.0] - 2026-05-11

### Changed

- **BREAKING**: Claude Code プラグイン形式に対応し、`claude plugin install hikyaku@hikyaku` で導入できるようにした
- **BREAKING**: スキル名から `hikyaku-` プレフィックスを除去した（プラグインの名前空間機能と統合）
  - `/hikyaku-planner` → `/hikyaku:planner`、`/hikyaku-architect` → `/hikyaku:architect`、`/hikyaku-builder` → `/hikyaku:builder`
  - 内部スキル: `hikyaku-build-manager` → `build-manager`、`hikyaku-retrospective` → `retrospective`

### Migration

- 0.4.x のスタンドアロン構成を使っている場合は、`.claude/skills/` から旧 `hikyaku-*` スキルを削除し、プラグインを導入し直してください
- 既存の `{DOC_ROOT}/` 配下のドキュメントは変更不要です

## [0.4.1] - 2026-04-12

### Changed

- **リトライポリシーの判定基準を変更**: 「根本原因ベース」から「同一ファイルへの修正回数ベース」にした。AI が原因の変化を自己判断してカウントをリセットし、コンテキストを浪費する問題を防ぐ

## [0.4.0] - 2026-04-11

### Changed

- **全スキルの作業ステップをチェックボックス形式に再構成**: 完了条件を明確にし、手順のスキップを防ぐ (#16)
- 全スキルに Step 0（ファイル読み込み）を追加し、テンプレートの読み込み漏れを防いだ
- 承認ステップを作成ステップに統合し、フィードバックループを明確にした
- mermaid フローチャートと冗長なリストを削除し、全体で約185行削減した
- plan.md テンプレートに BP 見積もりセクション、tasklist.md テンプレートに builder 呼び出しコマンドを追加

## [0.3.0] - 2026-04-06

### Added

- `hikyaku-build-manager` スキル: ビルドの追加・更新・分割と依存グラフ管理を一元化 (#11)
- `hikyaku-retrospective` スキル: 各フェーズ末の振り返りを独立したスキルにした (#12)
- BP 見積もりに影響ファイル数の加算要素を追加 (#11)

### Changed

- builder の plan.md と test-spec.md の承認ステップを分離した (#13)
- issue.md の重複を除き、handoff.md との棲み分けを明確にした (#13)
- テンプレートのヘッダー例から `#` を除去し、二重見出しを防いだ (#12)

## [0.2.1] - 2026-03-28

### Changed

- **ビルド分割時のリナンバリングを不要にした**: 末尾追加 + 依存グラフ方式へ変更 (#10)

## [0.2.0] - 2026-03-24

### Changed

- builder の承認ステップを統合した（plan.md + test-spec.md の一括承認） (#9)

### Fixed

- `copilot-instruction.md` を `copilot-instructions.md` に修正 (#8)

## [0.1.2] - 2026-03-21

### Added

- スキルバージョン更新時にタグを自動作成する CI (#6, #7)
- スキルバージョンの統一性を検証する CI (#5)
- `copilot-instructions.md` (#6)
- `instruction.md` によるワークフロー固有インストラクションのサポート

### Changed

- **用語を統一**: タスク → ビルド、プロジェクト → ワークフロー/リポジトリ、SP → BP (#3)
- Agent Skills 仕様に準拠（frontmatter の改善、`references/` の整理） (#3, #4)
- BP 見積もりの精度を改善（API 閾値の調整、加算要素チェックの必須化） (#2)
- builder の buildID 引数をオプションにした（省略時は next） (#3)
- retry-policy に同一原因の判定基準を追加 (#1)

## [0.1.0] - 2026-03-18

### Added

- 初期リリース: `hikyaku-planner`, `hikyaku-architect`, `hikyaku-builder` の3スキル
