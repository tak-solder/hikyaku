/**
 * gh 経由の GitHub の読み取り。
 *
 * レビューの依頼は、gh pr view / REST では足りない。Copilot などの Bot への依頼は、GraphQL の reviewRequests に
 * しか現れない（gh pr view --json reviewRequests と REST の requested_reviewers は空で返る）。Bot の依頼を
 * 見落とすと、依頼済みの Copilot に重ねて再依頼する。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HikyakuError } from "./errors.mts";

export const run = promisify(execFile);

/** gh CLI が使えるか */
export async function hasGh(cwd: string): Promise<boolean> {
  try {
    await run("gh", ["--version"], { cwd, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * リモートの URL から GitHub の owner/repo を取り出す。github.com 以外なら undefined。
 * https://github.com/o/r(.git)・git@github.com:o/r(.git)・ssh://git@github.com/o/r(.git) に対応する
 */
export function githubRepositoryOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match?.[1];
}

/**
 * gh の応答を検証する。
 *
 * 検証の代わりに型だけキャストして欠けたフィールドを空や false として扱うと、CI やレビューの
 * 状態を取得できなかった応答が「CI なし・依頼なし・Ready」として合格してしまう。取り込みの
 * 検証は fail-closed にする: 必須のフィールドが無い、型が違う応答は、判定せずにエラーにする。
 * 実際の gh は CI が無い PR でも statusCheckRollup を空配列で返すので、空配列は正常
 */
function requireFields(raw: unknown, what: string, checks: Record<string, (value: unknown) => boolean>): Record<string, any> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HikyakuError(`${what} の応答が JSON のオブジェクトではありません`, "取り込めるかを判定できないので止めます。");
  }
  const bad = Object.entries(checks).filter(([key, valid]) => !valid((raw as Record<string, unknown>)[key])).map(([key]) => key);
  if (bad.length > 0) {
    throw new HikyakuError(
      `${what} の応答に、必須のフィールドが無いか、型が違います: ${bad.join(", ")}`,
      "CI やレビューの状態を取得できていない可能性があるので、判定せずに止めます。gh を更新して、もう一度実行してください。",
    );
  }
  return raw as Record<string, any>;
}

/**
 * gh の応答に現れるレビュアー・依頼先・レビューから名前を取り出す。
 * User・Bot は login、Team は slug（無ければ name）、レビューは author.login を持つ
 */
export function reviewerLogin(entry: unknown): string | undefined {
  const item = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
  const author = typeof item["author"] === "object" && item["author"] !== null ? (item["author"] as Record<string, unknown>) : {};
  const name = item["login"] ?? item["slug"] ?? item["name"] ?? author["login"];
  return typeof name === "string" ? name : undefined;
}

const isString = (value: unknown): boolean => typeof value === "string" && value !== "";
const isArray = (value: unknown): boolean => Array.isArray(value);

/** gh pr view --json number,baseRefName,author,latestReviews の結果（レビュアーのアサイン用） */
export function parsePrReviewState(raw: unknown): {
  number: number;
  baseRefName: string;
  author: string;
  latestReviews: unknown[];
} {
  const view = requireFields(raw, "gh pr view", {
    number: (value) => Number.isInteger(value),
    baseRefName: isString,
    author: (value) => typeof value === "object" && value !== null && isString((value as Record<string, unknown>)["login"]),
    latestReviews: isArray,
  });
  return {
    number: view["number"],
    baseRefName: view["baseRefName"],
    author: view["author"]["login"],
    latestReviews: view["latestReviews"],
  };
}

/** 依頼先。User・Bot・Mannequin は login、Team は slug を持つ */
export interface RequestedReviewer {
  __typename?: string;
  login?: string;
  slug?: string;
}

export interface PrGraphql {
  reviewRequests: RequestedReviewer[];
}

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewRequests(first: 50) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login }
            ... on Bot { login }
            ... on Mannequin { login }
            ... on Team { slug }
          }
        }
      }
    }
  }
}`;

/** この PR の、レビューの依頼を取得する */
export async function fetchPrGraphql(cwd: string, number: number): Promise<PrGraphql> {
  try {
    const { stdout } = await run(
      "gh",
      ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-F", `number=${number}`, "-f", `query=${QUERY}`],
      { cwd, timeout: 30_000 },
    );
    const pr = JSON.parse(stdout)?.data?.repository?.pullRequest;
    if (pr === undefined || pr === null) throw new Error("PR が見つかりません");
    // 依頼の一覧が取れていない応答を、「依頼なし」として扱わない
    if (!Array.isArray(pr.reviewRequests?.nodes)) throw new Error("reviewRequests が応答に含まれていません");
    const requests: Record<string, any>[] = pr.reviewRequests.nodes;
    return {
      // 依頼先を読めない依頼（null など）も、依頼が残っているものとして数える
      reviewRequests: requests.map((node) =>
        typeof node?.["requestedReviewer"] === "object" && node["requestedReviewer"] !== null
          ? (node["requestedReviewer"] as RequestedReviewer)
          : { __typename: "Unknown", login: "（不明なレビュアー）" },
      ),
    };
  } catch (error) {
    throw new HikyakuError(
      `PR #${number} のレビューの依頼を gh api graphql で取得できませんでした`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

// ---------------------------------------------------------------------------
// GraphQL が使えない環境（Claude Code のクラウドのセッションなど）の REST の経路

/**
 * gh の失敗が「GraphQL を使えない」ことによるか。Claude Code のセッションでは GraphQL が 403 で拒まれ、
 * その応答が REST と CCR のルート（/pulls/{n}/ccr/...）を案内する。この応答を見たときだけ REST に切り替える
 * （ほかの環境で CCR のルートを推測で叩かない）
 */
export function isGraphqlUnavailable(error: unknown): boolean {
  const parts: unknown[] = [error instanceof Error ? error.message : error];
  if (typeof error === "object" && error !== null) {
    parts.push((error as { stderr?: unknown }).stderr, (error as { hint?: unknown }).hint);
  }
  return parts.some((part) => typeof part === "string" && /GraphQL is not available/i.test(part));
}

/** PR の番号か URL。URL ならそのリポジトリ、番号なら gh が解決する既定のリポジトリ（{owner}/{repo}） */
export interface PrRef {
  repo: string;
  number: number;
}

export function prRef(pr: string): PrRef {
  const url = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(pr);
  if (url !== null) return { repo: url[1] as string, number: Number(url[2]) };
  const number = /^#?(\d+)$/.exec(pr.trim());
  if (number === null) throw new HikyakuError(`PR の番号か URL ではありません: ${pr}`);
  return { repo: "{owner}/{repo}", number: Number(number[1]) };
}

/** gh api で REST を呼び、JSON を返す。fields は -f（文字列）、typed は -F（真偽値・数値）で渡す */
export async function ghRest(
  cwd: string,
  path: string,
  options: { method?: string; fields?: Record<string, string>; typed?: Record<string, string | number | boolean>; arrays?: Record<string, string[]> } = {},
): Promise<any> {
  const args = ["api", path];
  if (options.method !== undefined) args.push("--method", options.method);
  for (const [key, value] of Object.entries(options.fields ?? {})) args.push("-f", `${key}=${value}`);
  for (const [key, value] of Object.entries(options.typed ?? {})) args.push("-F", `${key}=${value}`);
  for (const [key, values] of Object.entries(options.arrays ?? {})) for (const value of values) args.push("-f", `${key}[]=${value}`);
  const { stdout } = await run("gh", args, { cwd, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (stdout.trim() === "") return null;
  try {
    return JSON.parse(stdout);
  } catch {
    throw new HikyakuError(`gh api ${path} の応答を JSON として読めません`, stdout.slice(0, 200));
  }
}

/** REST の PR の state（open / closed）と merged を、gh pr view の state（OPEN / CLOSED / MERGED）にそろえる */
function prStateOf(pull: Record<string, any>): string {
  if (pull["state"] === "open") return "OPEN";
  return pull["merged"] === true || typeof pull["merged_at"] === "string" ? "MERGED" : "CLOSED";
}

/** GET /pulls/{n} を検証する（gh pr view と同じく fail-closed） */
export function parseRestPull(raw: unknown): Record<string, any> {
  const pull = requireFields(raw, "gh api pulls", {
    number: (value) => Number.isInteger(value),
    state: isString,
    draft: (value) => typeof value === "boolean",
    base: (value) => typeof value === "object" && value !== null && isString((value as Record<string, unknown>)["ref"]),
    head: (value) =>
      typeof value === "object" && value !== null && isString((value as Record<string, unknown>)["ref"]) &&
      typeof (value as Record<string, unknown>)["sha"] === "string" && /^[0-9a-f]{40,64}$/.test((value as Record<string, string>)["sha"] as string),
    user: (value) => typeof value === "object" && value !== null && isString((value as Record<string, unknown>)["login"]),
  });
  return { ...pull, normalizedState: prStateOf(pull) };
}

/** Draft の PR を Ready for Review にする（GraphQL が使えないときの CCR のルート） */
export async function markReadyRest(cwd: string, pr: string): Promise<void> {
  const ref = prRef(pr);
  await ghRest(cwd, `repos/${ref.repo}/pulls/${ref.number}/ccr/ready_for_review`, { method: "POST" });
}
