/**
 * 完了の記録から、ビルドをデフォルトブランチ（など）へ入れた PR を履歴で逆算する（cycle close が PR 列を埋めるときに使う）。
 *
 * builder は PR を作る前に完了の記録（pr の done）をコミットするので、記録に PR の URL が無い。記録の行（時刻を
 * 含み、一意）を初めて入れたコミット X を探し、X を取り込んだ最初のマージのメッセージから PR を読む。
 *
 *   マージコミット       Merge pull request #12 from owner/branch
 *   squash マージ        X 自身の件名の末尾の (#12)
 *   以前の conductor の取り込み  build-01 を conductor に取り込む（https://github.com/o/r/pull/10）
 *
 * 以前の版の conductor で進めたサイクルでは、X を最初に取り込んだマージが conductor ブランチへの取り込みなので、最後の PR ではなく
 * フェーズの PR が返る。読めなければ（rebase マージなど）、gh でコミットに紐づく PR を引く。それも無理なら undefined
 */

import { execFileSync } from "node:child_process";
import { githubRepositoryOf } from "./github.mts";
import { gitSync } from "./git.mts";

/** メッセージから PR を読む。URL があれば URL、番号だけなら #N */
export function prFromMessage(message: string): string | undefined {
  const url = /https?:\/\/[^\s)）]+\/pull\/\d+/.exec(message)?.[0];
  if (url !== undefined) return url;
  const merged = /Merge pull request #(\d+)/.exec(message)?.[1];
  if (merged !== undefined) return `#${merged}`;
  const subject = message.split("\n")[0] ?? "";
  const squashed = /\(#(\d+)\)\s*$/.exec(subject)?.[1];
  return squashed === undefined ? undefined : `#${squashed}`;
}

function messageOf(repoRoot: string, sha: string): string {
  return gitSync(repoRoot, ["log", "-1", "--format=%B", sha]) ?? "";
}

/** X を取り込んだ最初のマージ（X は2番目以降の親の側にあり、1番目の親には無い） */
function firstMergeBringing(repoRoot: string, sha: string): string | undefined {
  const merges = gitSync(repoRoot, ["log", "--merges", "--ancestry-path", "--reverse", "--format=%H %P", `${sha}..HEAD`]);
  if (merges === undefined) return undefined;
  for (const line of merges.split("\n")) {
    const [merge, firstParent] = line.trim().split(" ");
    if (merge === undefined || merge === "" || firstParent === undefined) continue;
    if (gitSync(repoRoot, ["merge-base", "--is-ancestor", sha, firstParent]) === undefined) return merge;
  }
  return undefined;
}

/** gh でコミットに紐づく PR の URL を引く（rebase マージなど、メッセージに PR が無いとき） */
function prFromGithub(repoRoot: string, sha: string): string | undefined {
  try {
    const out = execFileSync("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/pulls`, "--jq", ".[0].html_url // empty"], {
      cwd: repoRoot, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

/** #N を、リポジトリの PR の URL にする。origin から分からなければ gh に聞き、それも無理なら #N のまま */
function linkOf(repoRoot: string, ref: string): string {
  const number = /^#(\d+)$/.exec(ref)?.[1];
  if (number === undefined) return ref;
  const repository = githubRepositoryOf(gitSync(repoRoot, ["remote", "get-url", "origin"])?.trim());
  if (repository !== undefined) return `https://github.com/${repository}/pull/${number}`;
  try {
    const url = execFileSync("gh", ["api", `repos/{owner}/{repo}/pulls/${number}`, "--jq", ".html_url"], {
      cwd: repoRoot, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return url === "" ? ref : url;
  } catch {
    return ref;
  }
}

/**
 * 完了の記録の行（時刻 at）を入れた PR を、HEAD の履歴から求める。
 * recordPath はリポジトリからの相対パス（build-NN/progress.jsonl）
 */
export function prOfRecord(repoRoot: string, recordPath: string, at: string): string | undefined {
  const introduced = gitSync(repoRoot, ["log", "--reverse", "--format=%H", `-S${at}`, "HEAD", "--", recordPath])
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (introduced === undefined) return undefined;
  const merge = firstMergeBringing(repoRoot, introduced);
  const fromMessage =
    (merge === undefined ? undefined : prFromMessage(messageOf(repoRoot, merge))) ?? prFromMessage(messageOf(repoRoot, introduced));
  if (fromMessage !== undefined) return linkOf(repoRoot, fromMessage);
  return prFromGithub(repoRoot, introduced);
}
