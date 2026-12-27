/**
 * git への問い合わせ。
 *
 * 判定の入力は、コミット済みの履歴（merge-base・祖先関係・ref の tree）と、差分（nameStatus・unifiedDiff）。
 * 成否は終了コードだけで見る（fatal の文面は locale で変わる）。
 *
 * リモートに問い合わせるのは、デフォルトブランチの自動検出（origin/HEAD の参照が無いとき）と、
 * リモートにあるブランチの一覧（着手中の表示、同じ名前のブランチの検出）だけ。
 * リモートに届かなくてもワークフローは止めず、届かなかったことを値で返す。fetch はしない。
 */

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

type RunResult = { ok: true; stdout: string } | { ok: false; message: string };

/**
 * git を実行し、成否を値で返す。
 *
 * **終了コードだけで判断する。** fatal メッセージは locale 依存なので、
 * 文字列の一致で場合分けしてはいけない（LANG が日本語の環境で壊れる）。
 */
async function tryGit(cwd: string, argv: string[], timeout = 15_000, maxBuffer = 8 * 1024 * 1024): Promise<RunResult> {
  try {
    const { stdout } = await run("git", argv, { cwd, timeout, maxBuffer });
    return { ok: true, stdout };
  } catch (error) {
    // execFile の message は "Command failed: git …" で始まり、原因は stderr 側にある。
    // 認証失敗・DNS・remote 不在などを利用者に見せるため stderr の先頭行を優先する
    const stderr = (error as { stderr?: unknown }).stderr;
    const fromStderr =
      typeof stderr === "string"
        ? stderr
            .split("\n")
            .map((line) => line.trim())
            .find((line) => line !== "")
        : undefined;
    const message = fromStderr ?? (error instanceof Error ? error.message : String(error));
    return { ok: false, message: message.split("\n")[0] ?? message };
  }
}

/**
 * git を同期で実行する。失敗は undefined（終了コードだけで判断する）。
 * ステップの判定（consent など）は同期で評価されるので、そこから git を読むときに使う
 */
export function gitSync(cwd: string, argv: string[]): string | undefined {
  try {
    return execFileSync("git", argv, {
      cwd, encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/**
 * 現在のブランチ名。.git を直接読むので git バイナリに依存しない。
 * detached HEAD や .git が見つからない場合は undefined。
 */
export function currentBranch(repoRootPath: string): string | undefined {
  const gitDir = resolveGitDir(repoRootPath);
  if (gitDir === undefined) return undefined;

  const headPath = join(gitDir, "HEAD");
  if (!existsSync(headPath)) return undefined;

  const ref = /^ref:\s*refs\/heads\/(.+)$/m.exec(readFileSync(headPath, "utf8").trim());
  return ref?.[1];
}

/**
 * デフォルトブランチ。origin/HEAD が指す先から導出する。
 *
 * 設定の base_branch が正だが、未設定のときの自動検出をスクリプト側で持つ。
 * origin/HEAD の参照が無いクローンでは origin に問い合わせ、それでも分からなければ undefined を返す。
 * 「分からない」を "main" と推測すると、main 以外を使うリポジトリで
 * 「デフォルトブランチ上ではない」と誤判定する。
 */
export function defaultBranch(repoRootPath: string): string | undefined {
  if (resolveGitDir(repoRootPath) === undefined) return undefined;
  return originHeadRef(repoRootPath) ?? remoteDefaultBranch(repoRootPath);
}

/**
 * ローカルの origin/HEAD の参照が指すブランチ（問い合わせない）。Claude の /security-review のように、
 * 参照そのものを読む外のツールが使えるかを判定するときはこちらを使う
 */
export function originHeadRef(repoRootPath: string): string | undefined {
  const gitDir = resolveGitDir(repoRootPath);
  if (gitDir === undefined) return undefined;
  const head = join(commonGitDir(gitDir), "refs", "remotes", "origin", "HEAD");
  if (!existsSync(head)) return undefined;
  return /^ref:\s*refs\/remotes\/origin\/(.+)$/m.exec(readFileSync(head, "utf8").trim())?.[1];
}

/** プロセスの中で引いたリモートのデフォルトブランチ（保存しない。1回の実行で何度も問い合わせないため） */
const remoteHeads = new Map<string, string | undefined>();

/**
 * origin/HEAD の参照が無いクローン（新しく clone したクラウドのセッションなど）で、origin に
 * デフォルトブランチを問い合わせる（git ls-remote --symref origin HEAD）。origin/HEAD は clone のときに
 * この値から作られるので、意味は同じ。git remote set-head などの書き込みはしない（ユーザーのリポジトリの
 * 設定を黙って変えない）。origin が無い・届かないときは undefined（推測しない）
 */
function remoteDefaultBranch(repoRootPath: string): string | undefined {
  if (remoteHeads.has(repoRootPath)) return remoteHeads.get(repoRootPath);
  let name: string | undefined;
  try {
    const stdout = execFileSync("git", ["ls-remote", "--symref", "origin", "HEAD"], {
      cwd: repoRootPath, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
      // 認証のプロンプトで止まらない（届かなければ分からないとする）
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    name = /^ref:\s*refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout)?.[1];
  } catch {
    name = undefined;
  }
  remoteHeads.set(repoRootPath, name);
  return name;
}

/** worktree では refs は共有される（HEAD だけが worktree 固有） */
function commonGitDir(gitDir: string): string {
  const pointer = join(gitDir, "commondir");
  if (!existsSync(pointer)) return gitDir;
  const target = readFileSync(pointer, "utf8").trim();
  return isAbsolute(target) ? target : resolve(gitDir, target);
}

/** worktree では .git がファイルで、gitdir: の行が実体を指す */
function resolveGitDir(repoRootPath: string): string | undefined {
  const dotGit = join(repoRootPath, ".git");
  if (!existsSync(dotGit)) return undefined;
  if (statSync(dotGit).isDirectory()) return dotGit;

  const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
  if (pointer === undefined) return undefined;
  return isAbsolute(pointer) ? pointer : resolve(repoRootPath, pointer);
}

/** パスが git の管理下にあるか（.hikyaku.local の取り違え検出に使う） */
export async function isTracked(cwd: string, path: string): Promise<boolean> {
  const result = await tryGit(cwd, ["ls-files", "--error-unmatch", "--", path], 10_000);
  return result.ok && result.stdout.trim() !== "";
}

/** ローカルに保存されている ref のコミット SHA。リモートへは問い合わせない */
export async function localSha(cwd: string, ref: string): Promise<string | undefined> {
  const result = await tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!result.ok) return undefined;
  const sha = result.stdout.trim();
  return sha === "" ? undefined : sha;
}

export interface RemoteBranches {
  /** リモートに存在するブランチ名 */
  names: string[];
  /** 取得できなかった場合の理由（着手中の表示だけが落ちる） */
  unavailable: string | undefined;
}

export async function listRemoteBranches(cwd: string): Promise<RemoteBranches> {
  const result = await tryGit(cwd, ["ls-remote", "--heads", "origin"]);
  if (!result.ok) return { names: [], unavailable: result.message };

  const names: string[] = [];
  for (const line of result.stdout.split("\n")) {
    const ref = line.split("\t")[1] ?? "";
    if (ref.startsWith("refs/heads/")) names.push(ref.slice("refs/heads/".length));
  }
  return { names: [...new Set(names)], unavailable: undefined };
}

/**
 * ref の tree のファイル。
 *
 * found      … 読めた
 * absent     … **ref は在るがファイルが無い**（その断面にはまだ無い、という確定情報）
 * unreadable … ref 自体が無い / 読めない。本当に不明で、呼び出し元の縮退が要る
 */
export type FileAtRef =
  | { state: "found"; content: string }
  | { state: "absent"; content: undefined }
  | { state: "unreadable"; content: undefined; unavailable: string };

/**
 * ref の tree からファイルを読む。
 *
 * **「ファイルが無い」と「ref が読めない」を分ける。** 両方を同じ失敗に潰すと、まだ無いだけの状態を
 * 「読めなかった」と誤解する。判定は終了コードで行う（fatal の文面は locale で変わる）。
 */
export async function readFileAtRef(cwd: string, ref: string, repoRelativePath: string): Promise<FileAtRef> {
  if ((await localSha(cwd, ref)) === undefined) return { state: "unreadable", content: undefined, unavailable: `${ref}: ref がありません` };

  const exists = await tryGit(cwd, ["cat-file", "-e", `${ref}:${repoRelativePath}`]);
  if (!exists.ok) return { state: "absent", content: undefined };

  const shown = await tryGit(cwd, ["show", `${ref}:${repoRelativePath}`]);
  if (!shown.ok) return { state: "unreadable", content: undefined, unavailable: `${ref}: ${shown.message}` };
  return { state: "found", content: shown.stdout };
}

export interface KnownBranch {
  /** 解決に使う ref（リモート追跡参照があればそちら） */
  ref: string;
  /** ブランチ名（origin/ を剥がしたもの） */
  name: string;
}

/**
 * ローカルのブランチとリモート追跡参照を列挙する。ネットワークへは行かない。
 *
 * 同名がローカルとリモートの両方にあればリモート追跡参照を採る。
 * PR の base に使うのはリモート側のブランチだから。
 */
export async function listKnownBranches(cwd: string): Promise<KnownBranch[]> {
  const result = await tryGit(cwd, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
    "refs/remotes/origin",
  ]);
  if (!result.ok) return [];

  const found = new Map<string, string>();
  for (const raw of result.stdout.split("\n")) {
    const short = raw.trim();
    if (short === "" || short === "origin/HEAD") continue;
    if (short.startsWith("origin/")) {
      found.set(short.slice("origin/".length), short);
    } else if (!found.has(short)) {
      found.set(short, short);
    }
  }
  return [...found].map(([name, ref]) => ({ name, ref }));
}

/** ancestor が descendant の履歴に含まれているか */
export async function isAncestor(
  cwd: string,
  ancestorRef: string,
  descendantRef: string,
): Promise<boolean> {
  const result = await tryGit(cwd, ["merge-base", "--is-ancestor", ancestorRef, descendantRef]);
  return result.ok;
}

/** リポジトリ全体から、指定したパスを除く pathspec（`--` から） */
function excludingPathspec(excludePaths: string[]): string[] {
  return ["--", ".", ...excludePaths.map((path) => `:(exclude,literal)${path}`)];
}

/** base と head の merge-base。解決できなければ undefined */
export async function mergeBaseOf(cwd: string, baseRef: string, head = "HEAD"): Promise<string | undefined> {
  const found = await tryGit(cwd, ["merge-base", baseRef, head]);
  if (!found.ok) return undefined;
  const sha = found.stdout.trim();
  return sha === "" ? undefined : sha;
}

export type NameStatusCode = "A" | "M" | "D" | "R" | "C" | "T" | "U" | "X";

export interface NameStatusEntry {
  status: NameStatusCode;
  /** リポジトリルートからの相対パス。リネーム・コピーは移動先 */
  path: string;
  /** リネーム・コピーの移動元 */
  from?: string;
}

/**
 * from から作業ツリーまでの変更ファイルと種類（git diff --name-status -M）。
 * コミット済みの変更と、未コミットの追跡ファイルの変更の両方を含む。未追跡のファイルは含まない
 * （untrackedFiles で別に取る）。失敗は undefined
 */
export async function nameStatus(cwd: string, from: string, excludePaths: string[] = []): Promise<NameStatusEntry[] | undefined> {
  const result = await tryGit(cwd, ["diff", "--name-status", "-M", "-z", "--no-ext-diff", from, ...excludingPathspec(excludePaths)]);
  if (!result.ok) return undefined;
  const fields = result.stdout.split("\0");
  const entries: NameStatusEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] as string;
    if (field === "") continue;
    // R100・C075 のように類似度が付く
    const code = (field[0] ?? "X") as NameStatusCode;
    if (code === "R" || code === "C") {
      entries.push({ status: code, from: fields[index + 1] ?? "", path: fields[index + 2] ?? "" });
      index += 2;
    } else {
      entries.push({ status: code, path: fields[index + 1] ?? "" });
      index += 1;
    }
  }
  return entries;
}

/**
 * from から作業ツリーまでの、指定したパスの unified diff（-U0。hunk の行番号と増減の行だけ）。
 * 行の照合に使うので文脈の行は要らない。外部の diff ツールと色は切る。
 * 見出しの接頭辞は a/ b/ に固定する（利用者の diff.mnemonicPrefix・diff.noprefix で見出しのパスが変わらないように）。
 * パスが空なら空文字列。失敗は undefined
 */
export async function unifiedDiff(cwd: string, from: string, paths: string[]): Promise<string | undefined> {
  if (paths.length === 0) return "";
  const result = await tryGit(
    cwd,
    [
      "-c", "core.quotePath=false",
      "diff", "-M", "-U0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/",
      from, "--", ...paths.map((path) => `:(literal)${path}`),
    ],
    30_000,
    64 * 1024 * 1024,
  );
  return result.ok ? result.stdout : undefined;
}

/** 未追跡で、ignore されていないファイル（作業中に足したばかりのファイル）。失敗は undefined */
export async function untrackedFiles(cwd: string, excludePaths: string[] = []): Promise<string[] | undefined> {
  const result = await tryGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z", ...excludingPathspec(excludePaths)]);
  if (!result.ok) return undefined;
  return result.stdout.split("\0").filter((path) => path !== "");
}

/** 1回の git log に渡すファイルの数。引数の長さの上限（ARG_MAX）を超えないよう分ける */
const LAST_TOUCHED_CHUNK = 500;

/**
 * files のどれかを最後に変えたコミットの日時（コミッタの日時）。
 * glob は渡さない: rule の glob（rules.mts の matchesRule）と git の pathspec では `*.md` や `{a,b}` の意味が違うので、
 * 呼び出し側が追跡ファイルを絞ってから渡す。files が空・どれも履歴が無ければ null、git の失敗は undefined
 */
export async function lastTouched(cwd: string, files: string[]): Promise<Date | null | undefined> {
  let latest: Date | null = null;
  for (let start = 0; start < files.length; start += LAST_TOUCHED_CHUNK) {
    const chunk = files.slice(start, start + LAST_TOUCHED_CHUNK);
    // :(literal) でファイル名の中の * や [ を pathspec の記号として読ませない
    const result = await tryGit(cwd, ["log", "-1", "--format=%cI", "--", ...chunk.map((file) => `:(literal)${file}`)]);
    if (!result.ok) return undefined;
    const value = result.stdout.trim();
    if (value === "") continue;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return undefined;
    if (latest === null || date > latest) latest = date;
  }
  return latest;
}

/** origin の URL。無ければ undefined */
export async function originUrl(cwd: string): Promise<string | undefined> {
  const result = await tryGit(cwd, ["remote", "get-url", "origin"]);
  if (!result.ok) return undefined;
  const url = result.stdout.trim();
  return url === "" ? undefined : url;
}
