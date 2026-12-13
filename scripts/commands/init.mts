/** init — ワークスペースの雛形を冪等に生成する */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { flagBoolean, flagString } from "../lib/args.mts";
import { ASK_KEYS, EXTERNAL_TARGETS, PROFILE_NAMES } from "../lib/config.mts";
import { LOCAL_FILE } from "../lib/local.mts";
import { cyclesPath, renderCyclesFile } from "../lib/cycles.mts";
import { guidePath } from "../lib/docs.mts";
import { HikyakuError } from "../lib/errors.mts";
import { emit } from "../lib/output.mts";
import { repoRelative, repoRoot } from "../lib/paths.mts";
import { register } from "../lib/registry.mts";
import { renderGuideScaffold } from "./docs.mts";

interface PlannedFile {
  path: string;
  content: string;
  /**
   * create 生成 / skip 既存のため何もしない / append 既存の末尾へ追記
   *
   * 既存ファイルの内容は決して書き換えない。append は .gitignore だけの例外で、
   * 無い行を足すだけ（既存行の削除・整理はしない）。
   */
  status: "create" | "skip" | "append";
}

register({
  name: "init",
  summary: "HIKYAKU_ROOT の雛形（設定・cycles.md・document-guide.md）を生成する",
  usage: "hikyaku init --root <path> [--dry-run] [--json]",
  writes: true,
  details: [
    "生成するファイル（既存のものは決して上書きしません）:",
    "",
    "  リポジトリルート/.hikyaku.config   設定の唯一のベース。hikyaku_root を記録する",
    "  {HIKYAKU_ROOT}/cycles.md           サイクル索引",
    "  {HIKYAKU_ROOT}/document-guide.md   ドキュメントガイドの雛形（全て『未作成』）",
    "  {HIKYAKU_ROOT}/.gitignore          .hikyaku.local と feedback/ を除外する（既存があれば無い行だけ追記）",
    "",
    "既存の設計ドキュメントを検出して document-guide.md へ登録するのは",
    "/hikyaku:init スキルの役割です（対話が必要なため）。",
    "",
    "予測ピークの見積もりのガイド（token-guide/guide.md）は生成しません。無ければプラグインの",
    "標準のガイドで見積もり、補正するとき（/hikyaku:token-guide）に作られます。",
    "",
    "設定を置ける場所はリポジトリルートとサイクルディレクトリの2箇所だけです。",
    "{HIKYAKU_ROOT}/.hikyaku.config は作りません（読み込まれません）。",
    "",
    ".gitignore が除外するのは .hikyaku.local と feedback/ の2行だけです。サイクル文書はすべて",
    "コミット対象にします。close-cycle が別セッションで retrospective.md を素材として",
    "読むため、まとめて除外すると読めなくなります。"
  ].join("\n"),
  run: ({ args, operands }) => {
    const root = repoRoot();
    const requested = flagString(args, "root") ?? operands[0];
    if (requested === undefined) {
      throw new HikyakuError(
        "HIKYAKU_ROOT を指定してください",
        "例: hikyaku init --root docs/hikyaku",
      );
    }


    // 絶対パスも正規化する。`/repo/.` や `/repo/sub/..` のような表記で
    // 「リポジトリルート自身は不可」の検査を迂回できないようにする。
    const hikyakuRoot = resolve(root, requested);
    if (hikyakuRoot === root) {
      throw new HikyakuError(
        "HIKYAKU_ROOT にリポジトリルート自身は指定できません",
        "例: hikyaku init --root docs/hikyaku",
      );
    }
    // TOML と git のパスに埋めるので、OS に依らず `/` 区切りで書く
    const rel = repoRelative(root, hikyakuRoot);
    const dryRun = flagBoolean(args, "dry-run");

    const repoConfigPath = join(root, ".hikyaku.config");
    const repoConfigIssues = [
      ...inspectRepoConfig(repoConfigPath, rel),
      ...inspectStaleWorkspaceConfig(hikyakuRoot),
      ...inspectGitignore(join(hikyakuRoot, ".gitignore")),
    ];

    const planned: PlannedFile[] = [
      plan(repoConfigPath, renderRepoConfig(rel)),
      plan(cyclesPath(hikyakuRoot), renderCyclesFile([])),
      plan(guidePath(hikyakuRoot), renderGuideScaffold()),
      planGitignore(join(hikyakuRoot, ".gitignore")),
    ];

    emit(
      {
        hikyakuRoot,
        dryRun,
        files: planned.map((f) => ({ path: relative(root, f.path), status: f.status })),
        repoConfigIssues,
      },
      () => {
        const lines = [`HIKYAKU_ROOT: ${rel}`, ""];
        for (const file of planned) {
          const mark = file.status === "skip" ? "=" : "+";
          const note =
            file.status === "create"
              ? "生成"
              : file.status === "append"
                ? "足りない除外の行を追記"
                : "既存のため変更しません";
          lines.push(`${mark} ${relative(root, file.path).padEnd(40)} ${note}`);
        }
        if (repoConfigIssues.length > 0) {
          lines.push(
            "",
            "⚠ 既存ファイルに対応が必要です（このコマンドは既存の記述を書き換えません）:",
            ...repoConfigIssues.map((issue) => `  - ${issue}`),
          );
        }
        if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
        else if (planned.every((f) => f.status === "skip") && repoConfigIssues.length === 0) {
          lines.push("", "すべて既存のため、変更はありません。");
        }
        return lines.join("\n");
      },
    );

    if (dryRun) return;

    for (const file of planned) {
      if (file.status === "skip") continue;
      mkdirSync(join(file.path, ".."), { recursive: true });
      writeFileSync(file.path, file.content, "utf8");
    }
  },
});

function plan(path: string, content: string): PlannedFile {
  return { path, content, status: existsSync(path) ? "skip" : "create" };
}

interface IgnoredEntry {
  line: string;
  comment: string;
}

/**
 * HIKYAKU_ROOT の .gitignore が除外する行。どれもコミットされると困るローカルの書き出し。
 *   .hikyaku.local — 作業の栞。コミットされると他メンバーの栞を掴む
 *   feedback/      — hikyaku feedback export の書き出し。コミットされると、送るかをユーザーが決める前に共有される
 */
const IGNORED_ENTRIES: IgnoredEntry[] = [
  { line: LOCAL_FILE, comment: "最後に作業したサイクルを記録するローカル専用ファイル" },
  { line: "feedback/", comment: "hikyaku feedback export の書き出し（送るかはユーザーが決める。コミットしない）" },
];

/**
 * .gitignore がその行を既に扱っているか。先頭の `/` の有無は問わない。末尾の `/` はディレクトリにだけ当たるので、
 * ディレクトリの行（feedback/）だけ、有無を問わない（`.hikyaku.local/` はファイルの .hikyaku.local を除外しない）。
 * 否定（`!feedback/`）は、ユーザーが追跡に戻すと決めた方針なので、扱い済みとみなして追記しない
 * （後ろに足すと、gitignore は後の行が勝つので、ユーザーの規則を黙って覆す）
 */
function ignores(source: string, entry: IgnoredEntry): boolean {
  const directory = entry.line.endsWith("/");
  const bare = entry.line.replace(/\/$/, "");
  return source
    .split("\n")
    .map((line) => line.trim().replace(/^!/, "").replace(/^\//, ""))
    .map((line) => (directory ? line.replace(/\/$/, "") : line))
    .some((line) => line === bare);
}

/**
 * .gitignore だけは既存があっても追記する。
 *
 * skip にすると、v1 から移行したリポジトリ（v1 は {DOC_ROOT}/.gitignore を生成していた）や、
 * feedback/ が足される前に導入したワークスペースで、除外すべきファイルが追跡対象のままになる。
 * 足すのは無い行だけで、既存行には手を出さない。
 */
function planGitignore(path: string): PlannedFile {
  if (!existsSync(path)) return { path, content: renderGitignore(), status: "create" };

  const source = readFileSync(path, "utf8");
  const missing = IGNORED_ENTRIES.filter((entry) => !ignores(source, entry));
  if (missing.length === 0) return { path, content: source, status: "skip" };

  const separator = source === "" || source.endsWith("\n") ? "" : "\n";
  return { path, content: `${source}${separator}\n${renderGitignore(missing)}`, status: "append" };
}

/**
 * v1 が生成した .gitignore の除外設定を検出する。
 *
 * v1 は retrospective.md / test-spec.md / design-questions.md を除外していた。
 * v2 では close-cycle が別セッションで retrospective.md を昇格素材として読むため、
 * 除外されたままだと学びが永久に昇格しない。init は既存行を消さないので、報告する。
 */
function inspectGitignore(path: string): string[] {
  if (!existsSync(path)) return [];
  const stale = ["retrospective.md", "test-spec.md", "design-questions.md", "build-", "questions.md"];
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && line !== LOCAL_FILE)
    .filter((line) => stale.some((entry) => line.includes(entry)));
  if (lines.length === 0) return [];
  return [
    `${path}: v1 の除外設定が残っています（${lines.join(", ")}）。` +
      "v2 ではサイクル文書をすべてコミット対象にします。とくに retrospective.md を" +
      "除外したままだと close-cycle が昇格素材として読めません。削除を検討してください",
  ];
}

/**
 * 既存のリポジトリルート設定を検査する。
 *
 * init は既存ファイルを決して上書きしないため、既に .hikyaku.config がある場合は
 * hikyaku_root が記録されないまま終わる。黙って進むと、設定が古い doc_root を
 * 指したままになり、以降のコマンドが別のパスを見にいく。必要な対応を明示する。
 */
function inspectRepoConfig(path: string, expectedRoot: string): string[] {
  if (!existsSync(path)) return [];
  const source = readFileSync(path, "utf8");
  const issues: string[] = [];

  const declared = /^\s*hikyaku_root\s*=\s*["']([^"']*)["']/m.exec(source)?.[1];
  const legacy = /^\s*doc_root\s*=\s*["']([^"']*)["']/m.exec(source)?.[1];

  if (declared === undefined && legacy !== undefined) {
    issues.push(
      `doc_root = "${legacy}" は v1 のキーです。hikyaku_root = "${expectedRoot}" にリネームしてください`,
    );
  } else if (declared === undefined) {
    issues.push(`hikyaku_root = "${expectedRoot}" を追記してください`);
  } else if (declared !== expectedRoot) {
    issues.push(
      `hikyaku_root が "${declared}" ですが、今回指定されたのは "${expectedRoot}" です。どちらが正しいか確認してください`,
    );
  }

  if (/^\s*issue_backend\s*=/m.test(source)) {
    issues.push(
      "issue_backend は廃止されました。[external] target へ移行してください（完了判定が変わるため自動変換しません）",
    );
  }
  return issues;
}

/**
 * v2.0 の初期実装が生成していた中間層の設定を検出する。
 * 読み込まれなくなったので、置いたままだと設定が黙って無視される。
 */
function inspectStaleWorkspaceConfig(hikyakuRoot: string): string[] {
  const path = join(hikyakuRoot, ".hikyaku.config");
  if (!existsSync(path)) return [];
  return [
    `${path} は読み込まれません。内容をリポジトリルートの .hikyaku.config へ移して削除してください`,
  ];
}

/**
 * リポジトリルートの設定。hikyaku_root はここでのみ有効。
 *
 * テーブルの見出し（[branch] など）はコメントアウトしない。見出しごと
 * コメントアウトすると、利用者がキーのコメントだけを外したときに
 * そのキーがトップレベルへ落ちて黙って無視される。空テーブルは既定値へ
 * フォールバックするので、見出しを出しておいても実害はない。
 */
function renderRepoConfig(hikyakuRoot: string): string {
  return [
    "# Hikyaku の設定（リポジトリ全体）",
    "#",
    "# ドキュメントの所在は document-guide.md が唯一の宣言先です。",
    "# このファイルには振る舞いの設定だけを書きます。",
    "#",
    "# base_branch / [branch] / [pr] / [session] / [external] は、サイクルごとに",
    "# {HIKYAKU_ROOT}/cycles/{NNN}-{slug}/.hikyaku.config で上書きできます。",
    "",
    `hikyaku_root = "${hikyakuRoot}"`,
    "",
    "# サイクル作成時に create-cycle が尋ねるキー。答えはそのサイクルの",
    "# .hikyaku.config に記録されます。下に書いた値は、尋ねるときの既定として",
    "# 提示されます（profile と同じで、config は推奨、決めるのは作成時）。",
    `# 指定できるキー: ${ASK_KEYS.join(" | ")}`,
    '# ask = ["base_branch", "external.target"]',
    "",
    "# サイクル作成時に提示する profile の既定値。",
    "# 無条件には採用されず、create-cycle が必ず明示的な選択を求めます。",
    `# profile = "standard"   # ${PROFILE_NAMES.join(" | ")}`,
    "",
    "# PR のベースブランチ（未設定ならリポジトリのデフォルトブランチを自動検出）",
    '# base_branch = "main"',
    "",
    "# ブランチ名は {prefix}{separator}{cycle}{separator}{phase} で構成します。",
    "# 着手状態の導出にブランチ名を解析するため、構造は固定です。",
    "[branch]",
    '# prefix = "hikyaku"',
    '# separator = "/"        # 空文字は不可（解析できなくなるため）',
    "",
    "# PR タイトルは表示専用なので自由に組み立てられます。",
    "# 使える変数: {cycle} {cycle_id} {cycle_name} {phase} {build_id} {title}",
    "[pr]",
    '# title = "[hikyaku] {cycle}: {phase} {title}"',
    "",
    "# セッション名。変数は [pr] と共通です。",
    "# 空文字にするとセッション名を変更しません。",
    "[session]",
    '# title = "{cycle} {phase} {title}"',
    "",
    "# security_review を推奨する判定基準。設定すると既定値を丸ごと置き換えます。",
    "# 機微情報の定義はプロダクトごとに異なるため、自然言語で記述します。",
    "[review.security]",
    "# triggers = \"\"\"",
    "# - 個人情報・秘密情報を扱う",
    "# - 認証・認可",
    "# - 決済",
    "# \"\"\"",
    "",
    "# サイクルごとに GitHub issue を1つ起票し、CLOSE の PR で閉じます。マスターは常にファイル側です。",
    "[external]",
    `# target = "none"        # ${EXTERNAL_TARGETS.join(" | ")}`,
    '# github_repo = "owner/repo"',
    "",
    "# メインセッションのコンテキストの上限です。予測ピークが見積もりの上限（limit × estimate_ratio）を",
    "# 超えたら分割を検討し、limit × merge_ratio 未満なら統合を検討します。",
    "# builder の区切り（G8・実装開始前・レビュー前）では、完了時点の見込みを limit と比べます。",
    "[context]",
    '# limit = "600k"',
    '# estimate_ratio = "90%"',
    '# merge_ratio = "66.7%"  # 既定は 2/3',
    "",
    "# /hikyaku:conductor の子は、作業単位ごとの git worktree で動きます。新しい worktree には",
    "# gitignore されたファイル（node_modules・仮想環境など）が無いので、テストに依存関係の",
    "# インストールが要るなら worktree_setup に書きます（worktree を作った直後に、その中で実行する）。",
    "[conductor]",
    '# worktree_setup = "npm ci"',
    "# max_parallel = 1       # 同時に走らせるビルドの子の数（環境変数 HIKYAKU_CONDUCTOR_MAX_PARALLEL が優先）",
    "",
  ].join("\n");
}

/**
 * HIKYAKU_ROOT の .gitignore。
 *
 * 除外するのは作業の栞（.hikyaku.local）とフィードバックの書き出し（feedback/）だけ。包括パターンは書かない。
 * サイクル文書はすべてコミット対象で、とくに retrospective.md は close-cycle が
 * 別セッションから昇格素材として読むため、除外すると読めなくなる。
 */
function renderGitignore(entries: IgnoredEntry[] = IGNORED_ENTRIES): string {
  return entries.flatMap((entry) => [`# ${entry.comment}`, entry.line, ""]).join("\n");
}
