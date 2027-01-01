## About Hikyaku

@README.md

利用者向けの説明は `docs/` にあります。仕様を確認するときは `docs/reference/` を、手順を確認するときは `skills/<name>/SKILL.md` とその `references/` を読んでください。

## 用語集

用語の定義は [docs/concepts.md](docs/concepts.md#用語) が唯一の正です。ここに表を複製しないでください。

## 設計の原則

スキル・エージェント・スクリプトを変えるときは、次の原則に沿っているかを確かめてください。理由の説明は [docs/concepts.md](docs/concepts.md) が正で（置いている前提と、責任の分け方の表は [docs/introduction.md](docs/introduction.md)）、ここには「変更するときに何を守るか」だけを書きます。並びは concepts.md の節と同じです。原則に反する変更が必要になったら、黙って例外を作らず、原則のほうを見直す提案としてユーザーに確認してください。

### 責任の分け方

1. **責任で分け、手順と判定はスクリプトが決める。** ユーザーは意図・外の前提・リスクの引き受け・境界の理解・問題を変える判断を、LLM は判断と生成を、スクリプトは手順と判定を担います。手順の並び・実行条件・完了の条件は `scripts/lib/steps/` の定義が唯一の正で、SKILL.md は `step next` の転送ループと原則だけを持ちます。数値の比較、集計、形式の検査、書式の決まった記録の収集を、指示文で LLM にやらせないでください。逆に、取捨選択・重複の判定・文面の作成をスクリプトに持たせません。ユーザーの責務を LLM に決めさせる手順も足しません。
2. **ユーザーの方針は黙って切り替えず、黙って従わない。** 宣言や設定のようにユーザーが決めた方針を、スクリプトも LLM も切り替えません。前提が崩れたこと（設計のやり直しなど、記録に残る出来事）をユーザーに知らせるところまでにします。ユーザーの選択がその人自身の宣言・記録・前提と食い違うときは、LLM が根拠と失うものを示して異を唱え、異議と決定の両方を記録に残す手順にしてください。異議の強さは害の重さに合わせ、好みの違いには異を唱えさせません。上げなかった逸脱は PR に並べます。
3. **AI が変えてよいのは解き方だけ。** テストの削除・スキップ・期待値の緩和、受け入れ基準の未実現、スコープの変更を、ユーザーの目に触れずに通る経路を作らないでください。こうした変更はスクリプトが差分から事実として並べ、作った本人ではないレビューが合意と突き合わせます。行き詰まってユーザーに上げるときは、試したこと、問題を変える選択肢とそれぞれで失うもの、推奨を示させます。

### 引き継ぎを会話の外に出す

4. **メインのセッションが読む量を絞り、コードを読む・書く仕事はサブエージェントに任せる。** サイクルは、1つのセッション（`skills/cycle`）が PLAN から CLOSE までを進めます。ビルドの受け渡しは LLM のセッションに見張らせず、Workflow（`workflows/build.js`）に決めさせます。手順・成果物・報告を足すときは、往復と読む量が増えることに見合うかを確かめてください（往復のたびに、全文脈の読み込みがかかります）。大量に読む作業はサブエージェントに委任し、結論だけを返させます。ビルドを分けるのは、サブエージェント1体に収まらないとき（`[context] limit`。判定は `scripts/lib/through.mts` の `designFit`）と、並行に進められるときに限ります。移行の段階を別々にリリースしないと本番データを守れないものは、サイクルを分けます（PR は1本なので、サイクルの中では分けてリリースできません）。セッションをまたぐ引き継ぎは、会話ではなくファイルと記録で行い、中断したら新しいセッションが記録から続けられるようにします。
5. **知見の置き場は、読み込まれ方で選ぶ。** 読まれる頻度が、使われる頻度を上回る場所に載せません。重要度（害が成果物に残るなら高、セッションのコストなら中、すぐ直せるなら低）で残すものを絞り、なくす（リファクタ） → 機械で防ぐ → パス指定の rule → スキル → `conventions` → `overview` / `decisions` / `constraints` の順に当てはめます。低はどこにも書かせません。書かれた基準を、機械の検査やリファクタへ移す経路も持たせてください。基準の正は `skills/init/references/persistence.md` です。

### ずれに気づけて、直せるようにする

6. **as-is と to-be を分ける。** 永続ドキュメントは実装済みの現実だけを表し、これから作るものはサイクルの `design-delta.md` に書きます。永続ドキュメントと `instructions.md` は、コードと同じ PR に書きます。サイクルは、`decisions`・`constraints` を書く前に G10 の同意を取り、ビルドを終えたあとの pr のステップで書きます。patch は、`decisions`・`constraints` の文面を対応方針の合意（P1）で一緒に示して同意を取り、書いた差分がその外に出たときだけ、もう一度尋ねます（P2）。ほかは PR の本文で示します。同じ PR でマージされるので、マージした時点で as-is が保たれます。コードと別の PR で永続ドキュメントを書く手順を足さないでください。
7. **コピーではなくポインタを持たせる。** コード・diff・PR から復元できる情報を、文書やテンプレートに写させないでください。ポインタに件数や範囲を添えるのもコピーです。テンプレートに節を足すときは、その節を読むフェーズが具体的に決まっていて、ほかから復元できないことを確かめます。
8. **状態は保存せず、導出する。** 保存する状態は `cycles.md` の `status` だけです。段階・中断点は、ファイル・ブランチ・`progress.jsonl` の記録から毎回導きます。「現在地」や「完了」を表す列やファイルを足さないでください。
9. **前提・判断・基準を分けて書かせる。** 永続ドキュメントと設計の記録のテンプレートでは、外の前提（事実か仮定か、確かめた日）、判断、推奨、受け入れたこと、再評価条件、基準を、混ぜずに書ける形にしてください。外の前提と受け入れたリスクはユーザーが持つものなので、AI が黙って書き換えたり消したりする手順を足しません。
10. **足すだけでなく、消す経路を持つ。** 文書に追記する手順を足すときは、その記述が古くなったり役に立たなくなったりしたときに、誰がどの根拠で消すかも決めてください。消せるように、基準には何を防ぐためのものかと、何に立っているかを残させます。「役に立たなかった」という信号だけでは働いている基準を消しかねないので、消したものは PR に並べてユーザーが確かめられるようにし、害が成果物に残る基準は、古いと確かめたものだけを消させます。

### 委ねる範囲を決める

11. **止まるのは、同意が要るところだけにする。** 意図を変える判断、外の前提に関わる判断、AI に任せてよい上限を超えるリスクを受け入れる判断は同意で、設定では省けません。サイクルの G1（要件の合意）・G4（外との境界、運用する人の行動、尋ねていない残る危険、尋ねていない ADR に残す判断、いつ・誰が確かめるかを尋ねていない「ビルドの中では確かめられない基準」、上限を超えるリスクに当たる回）・G10（`decisions`・`constraints` の変更と、ユーザーが決める未決の事項）と、patch の P1・P2 がこれに当たります。技術だけの選択のような確認では止まらずに、PR へ並べます。委ねる範囲を決めるのは、スクリプトが判定できる宣言と出来事だけにし、LLM の判断はユーザーに上げる向きにだけ使ってください。同意はその場で取り、後へ回す経路を作りません。後で決める事項は、いつ（サイクルの中の出来事）・誰が決めるかを付けて記録させ、その時が来たらスクリプトが示す形にしてください。ユーザーが決める事項を AI に付け替える経路は作りません。AI が尋ねずに決めた答えは、ユーザーの答えと分けて記録させ、失うものがある選択を AI の答えとして通さないでください。
12. **ユーザーに見せる量は、限られた時間で読める量に合わせる。** 読まれない承認は、確かめたという記録だけを残します。ゲートと PR の本文で示す中身は、ユーザーが判断すべきもの（境界の変更、AI が解釈で決めた振る舞い、受け入れたリスクなど）に絞り、全文は求められたときに見せます。事実（差分の事実、基準ごとの確認、境界の変更）はスクリプトが組み立て、AI が書くのは判断の要約だけにします。示すものを足すときは、代わりに外せるものが無いかを確かめてください。
13. **採否を分けて判断したいものは、サイクルや patch の PR に混ぜない。** フックのように、ワークスペース全体や全セッションに効く変更は、提案として PR の本文に並べさせます。別の PR にして採るかどうかは、ユーザーが決めます。

### Hikyaku 自身を直す

14. **指示文は、いまのモデルに必要な分だけ書く。** 念押しの繰り返しや、コードを読めば分かることの説明は足しません。指示を足す前に、その指示が無いと実際に何が起きたか（PR の「Hikyaku への報告」、フィードバックの issue）を根拠にしてください。設定やモードで手順を分けず、条件はスクリプトが判定して、手順書は1通りにします（分岐ごとに指示が増えるため）。以前のモデル向けの緩和策は、必要かを確かめてから残します。
15. **ユーザーのリポジトリの中身を、外に出す処理を足さない。** Hikyaku へのフィードバックは、ユーザーのリポジトリの中で作り、中身を含まない記録に絞ります。AI は文章を用意するところまでにし、送るかどうかの判断と起票はユーザーが行う手順にしてください。

## Agent Skills

スキルを編集する際は次のページを参照して、仕様やベストプラクティスを遵守してください。

- Agent Skills の仕様: https://agentskills.io/specification.md
- スキル作成のベストプラクティス: https://platform.claude.com/docs/ja/agents-and-tools/agent-skills/best-practices.md

## スクリプト（`scripts/`）

決定的な処理は TypeScript の CLI が担います。**スクリプト = 計算・解析・整形・検証 / LLM = 判断・生成・対話**という境界を守ってください。

- **TypeScript を Node で直接実行します。** ビルド済み JS は同梱しません（ソースと dist の二重管理を避けるため）
- **拡張子は `.mts`**。package.json の `type` に依存せず ESM が確定するため
- **実行時依存ゼロ**が必須要件です。`claude plugin install` されたディレクトリに `node_modules` は無いため、TOML パーサも自前実装しています
- **Node の型剥がしで動く構文だけを使ってください**（`tsconfig` の `erasableSyntaxOnly` が CI で弾きます）
  - ❌ `enum` / 実行時 `namespace` / パラメータプロパティ / デコレータ / import alias
  - ✅ import は拡張子必須（`import { x } from "./config.mts"`）。パスエイリアスは使えません
- 変更したら `npx tsc --noEmit` を通してください
- スクリプトのテストは `tests/` の `.test.mts` に置き、Node 標準の `node:test` と `node:assert/strict` を使います。`npm test` で実行し、テスト用の依存も増やしません。CLI の結合テストは一時 Git リポジトリで実行し、作業中のワークスペースや外部サービスに依存させないでください
- スクリプトを変更したら `npm test` も通してください。CI の `check-scripts` はテスト本体・補助ファイルを型チェックし、単体・CLI 結合テストをファイル単位で分けて並列に実行します。CLI はテストから `tests/helpers.mts` の `cli` 系で起動してください（型剥がしの結果を使い回すローダーを通すため）
- 書き込みを伴うコマンドには必ず `--dry-run` を用意してください。承認はスキル側が取ります
- 作業中の控えは、リポジトリ直下の `.tmp/` に置きます。`start through` と `patch start` が、`.tmp/` をまるごと git の除外に入れます（`progress.mts` の `TMP_EXCLUDE_LINE`。ファイルの形ごとの除外だけでは、メインのセッションが自分で置いた下書きがコミットに入る）。手順書に `git add -A` を書かず、変えたパスを指定させてください
- 以前の版のファイルを読むための処理は、廃止した機能ごとに1か所に絞ります。以前の版の設定は `config-migrate.mts` だけが扱います。v4 で廃止した設定（プロファイル・`[review]`・`[conductor]` など）は `withoutRetired` が読み飛ばし、v2 以前の設定と置き場（`bp_max`・`doc_root`・Asana・`bp-guide/` など）は `withoutLegacy`・`legacyPlaces` が見つけて `legacyError` の1つの案内（先に v3 に更新する）で止めます。v2 以前のキーごとの移行手順や読み替えは足しません（v2 以前から v4 への直接の更新は扱わない）。v3 の経路で設計かビルドを始めたサイクルは `phase.mts` の `isLegacyCycle` が見分け、以前の版の決定の記録（作業単位ごとのファイル、`provisional`、`ai:<フェーズ>`・`supervisor`、`phase:…`）は `ledger.mts` の「以前の版の記録を読む」の節で読むだけにします（新しくは書けない）
- フェーズ（`scripts/lib/branch.mts` の `Phase`）は、作業の単位を表す `init`・`through`（サイクル）・`patch-YYYYMM-slug` だけです。足すときは、ブランチ名の解析が閉じた集合を前提にしていることを確かめてください
- patch のブランチ名（`{prefix}{sep}patch{sep}{YYYYMM}{sep}{slug}`）と作業単位（`patches/{YYYYMM}/{slug}/`）の対応は `scripts/lib/branch.mts` と `scripts/lib/patch.mts` が正です。Stop フックに限らず、ユーザーが手で呼ぶコマンドも含めて、patch の記録を全件走査する処理を足さないでください。`{HIKYAKU_ROOT}/patches/` を読む処理は、現在のブランチの patch に絞ります（patch の記録はマージのたびに増えます）
- サイクルの手順書は `skills/cycle/references/` にあり、段階（plan / design / build / close）ごとに1ファイルです。止まる点・問いの形・共通の進め方は `cycle/SKILL.md` に置き、**同意が要る行為の一覧はその先頭の1か所だけ**にします（文脈の圧縮のあとに付け直されるのは、起動したスキルの先頭だけで、読んだ参照ファイルは付け直されません。前提は `.hikyaku/constraints.md`）。**`SKILL.md` は 8,000 バイト以内、段階ごとの手順書は1ファイル 10,000 バイト以内、合わせて 36,000 バイト以内**にしてください（`step lint` と `tests/through.test.mts` が確かめます。上限は `engine.mts` の `SKILL_LIMIT`・`MANUAL_LIMIT`・`MANUAL_TOTAL_LIMIT`）。段階ごとの手順書と合計の上限は、もとは 8,000 と 32,000 で、[#196](https://github.com/tak-solder/hikyaku/issues/196) の直しを試験走行で確かめるあいだ緩めています。試験走行で問題が無ければ、手順書を詰めて戻してください（`SKILL.md` の上限は、圧縮のあとの付け直しの大きさに立つので緩めません）。詰め方は `.claude/rules/skill-writing.md` にあります。ほかのスキルの手順書を読ませず、サブエージェントにも Hikyaku の手順書を渡しません。足す前に、スクリプトの出力や検査で済まないかを確かめてください。字数だけを理由に、理由の1文・出力の雛形・CLI の契約を削らないでください。レビューには全件を重要度と確信度つきで返させ、絞り込みはメインが行います
- サイクルに残すのは `planning/user-stories.md`・`planning/questions.md`・`design/design-delta.md`・`design/contracts.md`（外との契約を変えるときだけ）と、サイクル直下の `progress.jsonl`・`decisions.jsonl` だけです（`through.mts` の `extraDocumentsProblem` が、ほかの文書があれば pr の報告を拒みます）。足すときは、コード・diff・PR から復元できず、読む人か手順が決まっていることを確かめてください（原則7）
- ビルドの順序は `workflows/build.js` が正です。入力の形は `scripts/lib/through-build.mts` の `BuildInput` と組で、代替（Agent ツール）の順序は `scripts/lib/build-fallback.mts`（`build fallback` が出す。使えない環境でだけ要るので、手順書には置かない）と組です。再開は `agent()` の呼び出し順の先頭から照合されるので（前提は `.hikyaku/constraints.md`）、止まるのは段の終わりだけにし、`answers` は新しく始めるエージェントの指示にだけ使ってください。`answers` に載せるのは動きと番号だけで、本文は控えのファイルを作業役に読ませます（args は起動・完了の通知・再開のたびにメインに積もるため）。1つの指摘で2回止まる作りにしないでください（直しで残った判断と危険は `:直し` の1回にまとめる）（`tests/through-build.test.mts` が確かめます）。ユーザーが受け入れた危険には、その答えのキーを同意の在処として付け（`build.js` の `accepted`）、同じ指摘でもう一度止めません。指示に出すのはキーだけにします（答えの番号は、questions.md の書き直しで再開のたびに変わりうる）。同意があって直さずに残した危険（`leave`）は、それだけを理由に2回目のレビューを起動しません（コードで直したものと、「直す」と答えたものは、2回目が見る）。後の段へ回す指摘は、ビルドごとに写します（片方の答えで、もう片方への指示が変わらないように）。前の段から回ってきた危険への判断で止まるときは、危険の本文を停止の理由に添えてください（回したときは log にしか出ていない）。検証は `hikyaku build check`（`scripts/lib/build-check.mts`。入力の `commands.check` と、`build.js` の `CHECK` の欄と組）の1回にまとめ、検証役にコマンドを1つずつ渡さないでください（往復が増え、失敗の出力が末尾に無いとテストを流し直す）。検証で落ちたところが、その段のどの担当の範囲にも無いときは、1体にだけ範囲の外を直させます（`beyond`。段の全ビルドに起動しても、誰も直せない）。専任のレビューの指摘は、場所が指すファイルを変えたビルドに返します（`pointed`。場所は絶対パスのことも、いくつか並ぶこともあるので、先頭の一致では見ない）。スクリプトからはファイルもシェルも使えません。返り値の `next` がメインの次の手なので、`build.md` に同じ場合分けを書かないでください。返り値はメインの文脈に最後まで残り、段の数だけ積もるので、エージェントが記録できるもの（基準ごとの確認・違えた点・直さなかった指摘）は `build criteria` に書かせて入れず、返し終えた分は `answerTo` が外します。起動の入力・答え・Run ID は `scripts/lib/build-run.mts` が `.tmp/` に控え、文脈の圧縮のあとは `build input --resume` で取り戻します（作り直すと基準のコミットが変わり、終わったエージェントまでやり直しになる）。エージェントに返させる欄を足すときは、上限を description に書き、受け取るところで `cut` を通します。全体のテストを流すのは段の終わりの検証役だけにし、作業役と直しの役には範囲のテスト（「ビルド」の行の `確かめる`）だけを渡します（ビルドが1つのときは全体）。検証で落ちたところの直しは、失敗の出力に出ているビルド（変えたファイル・番号・担当の基準）に絞り、決められないときだけ段の全ビルドに起動します。受け入れ基準を持たないビルド（骨組み・レイヤーごと）には、設計の「インターフェース」の節と突き合わせると伝え、設計が「ビルドの中では確かめられない基準」に挙げた基準は、レビューの未達に数えません（`build.js` の `criteriaOf`・`unverifiable`）。エージェントの `label` は `scripts/lib/build-timing.mts` の `KINDS` と組です（所要を、ラベルから種類とビルドに分けて導く）。入力の `marks` は、実行の記録を読めない環境でだけ `build input` が入れます（LLM に選ばせるオプションを足さない）。レビューの `userRisk`（残すと害が成果物に残る指摘）は、`build-worker` が直さなければ、重要度によらず `:直し` のキーで止まり、2回目のレビューで出たものは高の指摘と一緒に `:レビュー` の1回で止まります。どちらも、サイクルでも patch でも、同意の在処の無い `accept` では進みません（patch には questions.md が無いので、在処は「同意する文面」と「受け入れたこと」だけ）。止まらずに残せるのは、レビューが `consent` に同意の在処（questions.md の番号・「同意する文面」・「受け入れたこと」）を示したものだけです。設計や README に書かれた危険を同意とみなす条件を足さないでください
- ビルドの所要は `hikyaku build timing`（`scripts/lib/build-timing.mts`）が、Claude Code が残す実行の記録から導きます。記録の場所と形は公開された仕様ではなく、確かめた形は `.hikyaku/constraints.md` にあります。出すのは時間・回数・量だけにし、コマンドの文字列（テストかどうかの見分けにだけ読む）・ファイルの名前と中身・プロンプト・エージェントの返り値の本文を出力に入れないでください（原則15。`tests/build-timing.test.mts` が確かめます）。結果は保存しません（原則8）。読めないときは `readable: false` と理由を返し、形を推測して値を作りません。所要をエージェントの返り値や Workflow の返り値に入れないでください（メインの文脈に積もるため）
- patch の手順書は `skills/patch/SKILL.md` と `references/{agree,close,handover}.md` で、ビルドはサイクルの `cycle/references/build.md` と `workflows/build.js` を共用します（作業単位は `U`）。patch だけの実装・レビュー・検証の手順を足さないでください。合意の下書き（`.tmp/hikyaku-pr-<phase>.md`）の `- [ ] P-1.1:` の行と「同意する文面」の diff は、`agree.md` の雛形と `scripts/lib/patch-agreement.mts` が組です。P1 の承認のときに文面を記録に写し、P2 が要るかはその記録と差分だけから判定します（承認のあとに下書きを書き換えても、同意の範囲が広がらないように）。patch で未達のまま出す経路は作りません（受け入れを記録する場所が無いため、合意を取り直す）。patch はサイクルに属しません
- スクリプトから fetch とマージをしないでください。origin との食い違い（別のブランチで進行中のサイクル、切る元のブランチの更新）は、`scripts/lib/remote.mts` が `git ls-remote` で気づいて知らせるところまでにします（手元の参照と差分の基準を動かすのは、知らせを受けたメインのセッション。理由は `.hikyaku/decisions/20261231-scripts-do-not-fetch.md`）。問い合わせは、設計の報告・PR の手順の入口（patch は永続化の手順の入口）・`cycle new` のように回数の少ないところに限り、毎回の判定（`step next` の `when` など）では聞きません
- セキュリティ専任のレビューを起動するかは `scripts/lib/security-signals.mts` だけが判定します。拾い漏れを直すときは語かパスを足し、LLM に省かせる手順は足しません。根拠に行の中身は出しません（秘密情報が写るため）
- PR 本文の「受け入れ基準ごとの確認」の表は、build-worker が `build criteria --record` で書いた記録から `pr body` が作ります（`criteria-record.mts`）。`through.mts` の `acceptanceProblem` が、下書きの表の1列目の番号と、`未達` の行の決定の ID を検査します。メインに表を書かせず、Workflow の返り値にも入れないでください（基準の数に比例して文脈が増えるため）。設計に同意（G4）が要るかの判定は `scripts/lib/steps/design-consent.mts` の `designConsent` だけに置きます
- 知見の重要度と置き場の基準は `skills/init/references/persistence.md` が唯一の正です。init の移行の回（既存文書の振り分け）はこのファイルを読みます。サイクルと patch の永続化の段は、文脈を小さく保つためにこのファイルを読まず、要点だけを手順書（`cycle/references/close.md`・`patch/references/close.md`）に持ちます。基準の考え方を変えるときは、この3つを同じ PR で直してください。rule の書き方は同じディレクトリの `rule-writing.md` に分けています。利用者向けの説明は `docs/configuration/persistence.md` に置きます
- ゲートの条件や、directive の args の値の意味を変えたら、`scripts/commands/config.mts` のゲートの説明行と、`skills/`・`docs/` 全体でその値名・ゲート ID を検索し、前提にしている説明を同じ PR で直してください（直し漏れはテストも lint も通ったまま、誤った説明として残ります）
- 次のものは唯一の正が決まっています。片方だけを変えると、記録や候補が黙って読めなくなるので、組になっているものは同じ PR で直してください
  - ユーザーの決定の一覧の正は `decisions.jsonl` で、書くのは CLI だけです（`hikyaku ledger` と、サイクルでは `question-answers.mts`）。`ledger open` が書けるのは、ユーザーが決める未決の事項（question）だけで、`ledger decide` が書けるのもユーザーの答えだけです（リスクの受け入れを後へ回す値や、AI が決める値を足さない。原則11）。サイクルの問いの答えは `questions.md` に、同意は `step report` の `--input` に1回だけ書かせ、CLI が写します。同じ決定を2か所に書かせる手順を足さないでください。`questions.md` の形（`### Q3:`・`**回答**`・`**AI の答え**`・`**失うもの**`）は `cycle/SKILL.md` と `question-answers.mts` の `readQuestions` が組です。`**AI の答え**`（ビルドが止まった理由に、AI が尋ねずに答えたもの）は `by=ai` で写し、ユーザーの決定にも同意の在処にも数えません（`parseQuestions` はユーザーの答えだけを返し、`build input --answer` は AI の答えの番号を `answers` に載せない）。「失うもの」のある AI の答えは写さず、`build input --answer` が拒みます。サイクルの `accept` は、ユーザーの答えの番号を指していなければ拒みます（受け入れるかを、AI の申告に頼らずユーザーに決めさせる）。AI の答えの番号は `answers` の `AI の答え` のキーで Workflow に渡り（`build-run.mts` の `AI_ANSWERS_KEY` と `build.js` の `AI_KEY` が組）、レビューがそれを同意の在処に挙げても同意に数えません。`by=ai` を書く経路をほかに足さないでください。期限の判定は `scripts/lib/ledger.mts` の `timingOf` だけに置きます
  - ADR・constraints の「受け入れたこと」の行の書式（1件1行、行末の `（拠り所: \`<参照>\`）`）は、テンプレートと `premises.mts` の `parseAcceptedSection` が組です
  - 行き詰まりの報告の3つの節（試したこと / 問題を変える選択肢と `失うもの:` / 推奨）は、`scripts/lib/escalation.mts` と、サイクルと patch の build のステップの「使うコマンド」（`steps/through.mts`・`steps/patch.mts`）が組です
  - 受け入れ基準の行末の `（出所: …）`（`推測: …` の部分を含む）は `cycle/references/plan.md` の雛形と `traceability.mts` の `sourcedStories`、design-delta.md の「運用する人の行動を変えること」と「受け入れる危険」（と「残る危険」と書いた行）・「決めたこと」の行頭に `ADR:` と付けた行・「ビルドの中では確かめられない基準」は `cycle/references/design.md` の雛形と `gate-brief.mts` の `operationChanges`・`unaskedRisks`・`unaskedDecisions`・`unaskedVerifications`（と `unverifiableIds`）、「ビルド」の節の行（`- B1: …（基準: … / 依存: … / 触る: … / 確かめる: …）`）と「インターフェース」の節（基準を持たないビルドがあるときに要る）は同じ雛形と `through-build.mts` の `parseBuilds`・`planBuilds`（design の done の検査と報告、`build input` が同じものを使う）、再評価条件の `（期日: …）` は ADR・constraints の雛形（`cycle/references/close.md`）と `revisits.mts` が組です
  - 既存の ADR・constraints の見直しの手がかりは `scripts/lib/doc-review.mts` だけに置きます。拾い漏れを直すときは手がかり（前提の種類の語を含む）を足し、文面が古いかの判定はスクリプトに持たせません。「そのまま」に付けさせる照合の場所も、実在するかだけを確かめます
  - `decisions`・`constraints` の差分を同意が要る変更として拾う処理は `promotions.mts`（`docChanges`・`consentChanges`）だけに置き、サイクルの G10 と pr の検査、patch の P2 が使います
  - PR 本文の事実の節（差分の事実・宣言の変更・未決事項など）は `pr body`（`scripts/commands/pr-body.mts`）の出力を貼り、スキルの指示文で書き写させません。節を足すときは `pr body` に足してください（節ごとのコマンドは足しません）
  - PR 本文の「Hikyaku への報告」は、LLM が報告の行（`- [ ] [高|中|低] …（発生した版: …）`）だけを書き、起票のリンク・公開リポジトリである注意・issue の本文になるコードブロックは `pr body --draft` の `frameFeedback` が組み立てます。行の形は `cycle/references/close.md`・`patch/references/close.md` と `pr-body.mts` の `REPORT_LINE`、コードブロックの中身は `.github/ISSUE_TEMPLATE/feedback-quick.md` が組です。枠の文面を手順書に書かせないでください
- PR を作るスキルを足したら、PR を作った直後に `hikyaku pr request-reviewers <phase> [<cycle>] --pr <PR>` を呼ぶ手順を入れ、その作業の種類を `scripts/lib/config.mts` の `REVIEWER_SKIP_TARGETS` にも足してください（`[pr] reviewers_skip` でオフにできるようにするため）

## ドキュメント

ファイルごとに役割が分かれています。書く場所を間違えると必ず内容が食い違います。

| ファイル | 役割 | 書かないこと |
|---|---|---|
| `README.md` | 何であり、なぜ存在し、どう使い始めるか | 設定キー・CLI 詳細（`docs/` が正） |
| `docs/` | 利用者向けの説明のすべて | プラグイン本体の開発方法 |
| `AGENTS.md`（このファイル） | プラグイン本体を開発するときのルール | 利用者向けの説明 |
| `CHANGELOG.md` | バージョン間の変更と、利用者が必要な対応 | 設計判断の経緯（issue に書く） |

- **同じ表を2箇所に置かないでください。** 用語集は `docs/concepts.md`、どこで止まるかの表は `docs/workflow/cycle.md`、サイクルと patch で読むドキュメントの対応は `hikyaku context`（`scripts/commands/context.mts`）が唯一の正です
- **CLI の引数リファレンスは `hikyaku help` が正です。** `docs/reference/cli.md` と SKILL.md には「いつ、なぜ使うか」だけを書いてください
- **`${CLAUDE_PLUGIN_ROOT}` を `docs/` に書かないでください。** この変数は Claude Code がスキルやフックを実行するときにしか定義されず、ユーザーのシェルでは空になります。SKILL.md の中でのみ使い、`docs/` のコマンド例は `hikyaku <command>`（[実行方法](docs/reference/cli.md#実行方法) のシェル関数）で書きます
- **プラグインのインストール先を推測して書かないでください。** 古いバージョンのディレクトリは更新後も残り、ディレクトリ名はバージョン番号とは限りません（コミットハッシュや `unknown` になります）。パスは `claude plugin list --json` の `installPath` から引きます
- **`docs/` は人間が読むため、文章を基本にしてください。** 箇条書きは並列な列挙に限り、説明・理由・因果は段落で書きます。太字は数カ所に絞り、「本章では〜」のような予告文は書きません。SKILL.md・エージェント定義・このファイルは AI 向けなので対象外で、トリガー精度と機械可読性を優先します
- 挙動を変えたら、対応する `docs/` の記述も同じ PR で直してください

## 作業時の注意

- 開発の取り込み先は `main` です。Codex のホスト対応（v3 で廃止）と、Codex でのレビュー（v4 で廃止）は持ちません。Codex で Hikyaku のスキルを動かすための入口や読み替えは足さないでください。
- `main` 向け PR で `skills/`, `agents/`, `scripts/`, `hooks/`, `workflows/`, `.claude-plugin/` を変更したときは、`.claude-plugin/plugin.json` の `version` を更新してください。
- `beta/v<N>`（次のメジャーを積むブランチ）向けの PR では、`version` を `<N>.0.0-beta.<n>` の形式にし、上に挙げたディレクトリを変更した PR ごとに `<n>` を上げてください（最初は `1`）。次のマイナーを積む `beta/v<N>.<M>` 向けでは `<N>.<M>.0-beta.<n>` です。CHANGELOG は beta の番号ごとに節を分けず、`[<N>.0.0]`（`[<N>.<M>.0]`）の節に追記します。beta へのマージではタグを打ちません（タグは `main` への push だけ）。
- `feature/v<N>-*`（beta の前段を積むブランチ）向けの PR では `version` を変えず、CHANGELOG だけ同じ節に追記してください。`version` は beta に入れる PR で上げます。
- リリースするときは、beta から切ったブランチで `-beta.<n>` を外して `main` に向けます。`main` 向けの PR は `MAJOR.MINOR.PATCH` だけ、`beta/*` 向けの PR は `-beta.<n>` 付きだけを CI（`check-skill-versions`）が通します。
- `main` 向けのバージョンは `MAJOR.MINOR.PATCH` の形式で、変更の内容に応じて適切にインクリメントしてください。スキルのフロントマターに `metadata` は置かず、プラグインのマニフェストで管理します。
- `docs/`, `README.md`, `AGENTS.md`, `CHANGELOG.md` だけの変更ではバージョンを上げません（プラグインの挙動が変わらないため）。
- バージョンを上げる際は`CHANGELOG.md`に変更内容を記載してください。
    - **何が変わったか**（どのスキル・エージェント・設定キーがどうなったか）を具体的に書いてください。
    - **利用者に必要な対応**（互換性の有無、移行手順、既定値の変化）を `Migration` に書いてください。
    - **理由は必要なときだけ一文で**書いてください。判断の経緯は issue に記録し、CHANGELOG からはリンクします。

## プラグイン構成

このリポジトリは Claude Code のプラグイン仕様（[plugins.md](https://code.claude.com/docs/en/plugins.md), [plugins-reference.md](https://code.claude.com/docs/en/plugins-reference.md)）に準拠しています。

```
./
├── .claude-plugin/
│   ├── plugin.json            # プラグインマニフェスト
│   └── marketplace.json       # マーケットプレイス定義（リポジトリ自身を単一プラグイン構成のマーケットプレイスとして配布）
├── agents/<name>.md           # スキルと Workflow から委任される各サブエージェント定義
├── workflows/build.js         # サイクルと patch のビルドを進める Dynamic Workflow（hikyaku:build）
├── hooks/hooks.json           # Claude Code のフック（Stop: 手順の途中で止まるのを1回だけ引き止める）
├── scripts/                   # CLI（実行時依存ゼロ）
│   ├── hikyaku.mts
│   ├── lib/
│   └── commands/
├── skills/<name>/SKILL.md     # 各スキル定義（cycle / patch / init）。インストール後は /hikyaku:<name> で呼び出される
└── docs/                      # 利用ドキュメント
```

<!-- hikyaku:docs:begin -->
## 設計ドキュメント

- decisions: `.hikyaku/decisions/` — 設計判断（ADR）。コードから復元できない唯一の情報。1判断1ファイル（`{YYYYMMDD}-{slug}.md`）
- constraints: `.hikyaku/constraints.md` — Hikyaku の作りを縛る条件。ホスト（Claude Code）とモデルの挙動に立つ前提と確かめた日、作りの形として受け入れたこと
- conventions: `AGENTS.md` — リポジトリ全体に効く取り決め（設計の原則・スクリプト規約・ドキュメントの役割・バージョン運用）
- glossary: `docs/concepts.md#用語` — 「用語」節だけが対象の用語集。AGENTS.md が唯一の正と宣言している。ほかの節は利用者向けの説明なので、Hikyaku は追記しない

この一覧は Hikyaku が document-guide.md から生成しています（`hikyaku docs link`）。
編集は document-guide.md 側で行ってください。
<!-- hikyaku:docs:end -->
