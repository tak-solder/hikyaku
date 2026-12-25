# cleanup: 雛形の警告と旧名ファイルの後始末、conductor の準備のコマンド

雛形を生成したときの警告を確かめ、片付ける。警告は何度でも同じものが出るので、
中断から再開したときは次で見直す。

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/hikyaku.mts" init --root {HIKYAKU_ROOT} --dry-run
```

- [ ] v1 の除外設定（`retrospective.md` など）が `{HIKYAKU_ROOT}/.gitignore` に残っていると警告されたら、
  ユーザーに削除を提案する
  - `.gitignore` が除外するのは `.hikyaku.local`（最後に作業したサイクルを記録するローカル専用ファイル）と
    `feedback/`（`feedback export` の書き出し）だけ。
    包括パターンは書かない。close-cycle は別セッションで `handoff.md` と `retrospective.md` から候補を集めるため、
    まとめて除外すると読めなくなる
- [ ] `{HIKYAKU_ROOT}/.hikyaku.config` があると警告されたら（v2.0 の初期実装が生成していた）、
  内容をリポジトリルートの `.hikyaku.config` へ移して削除するよう案内する
  - 設定を置ける場所はリポジトリルートとサイクルディレクトリの2箇所だけで、中間層は読み込まれない
- [ ] 改名されたファイルが旧名のまま残っていないか確認する

| 旧名 | 新名 |
|---|---|
| `{HIKYAKU_ROOT}/instruction.md` | `{HIKYAKU_ROOT}/instructions.md` |

旧名が残っていれば `git mv` で改名する。中身の変換は不要で、そのまま使える。v2 以降は新しい名前しか
読まないので、旧名のまま残すと読み込まれていないことに誰も気づけない。`hikyaku validate` も残存を検出する。

## conductor の worktree の準備（`[conductor] worktree_setup`）

conductor の子は作業単位ごとの git worktree で動き、新しい worktree には gitignore されたファイル
（`node_modules`・仮想環境など）が無い。テストに依存関係のインストールが要るリポジトリでは、
`worktree_setup` が無いと子がテストを実行できない。

- [ ] `.hikyaku.config` の `[conductor]` に `worktree_setup` が既に書かれていれば、何もしない
- [ ] インストールのコマンドの候補を1つ決める。AGENTS.md・README・CI の設定にセットアップの手順があれば、それを優先する。
  無ければロックファイル・パッケージの定義から決める

| 見つけたもの | 候補 |
|---|---|
| `package-lock.json` | `npm ci` |
| `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` |
| `yarn.lock` | `yarn install --frozen-lockfile` |
| `bun.lock` / `bun.lockb` | `bun install --frozen-lockfile` |
| `uv.lock` | `uv sync` |
| `poetry.lock` | `poetry install` |
| `Gemfile.lock` | `bundle install` |
| `composer.lock` | `composer install` |

  - 依存関係が要らない（ロックファイルもパッケージの定義も無い、依存が空）なら、尋ねずに次へ進む
  - Go・Cargo のように、テストの実行時に依存関係を取ってくるものは要らない
- [ ] 候補と、その根拠（どのファイルから決めたか）を示し、`worktree_setup` に入れるかを `AskUserQuestion` で尋ねる
  （初期化の始めに1回の確認で示して「OK」を得ていれば、尋ね直さない）。
  conductor を使わないなら入れなくてよいことも添える。決めるのはユーザー
- [ ] 入れるなら、雛形のコメントアウトされた `# worktree_setup = …` を外して値を書く（`[conductor]` の見出しの下）

