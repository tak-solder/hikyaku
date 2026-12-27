/**
 * gh の失敗の分類（US-18）。PR を作ったあとに付随する処理（レビュアーの依頼・Ready への切り替え）は、
 * gh が使えなくても手順を止めず、何ができなかったかとユーザーが代わりに行うことを返す。
 * 出力の欄（applied / reason）は external sync にそろえる。
 */

export interface GhFailure {
  /** gh-unavailable: gh が無い / gh-failed: それ以外（認証・権限・ネットワーク・応答の不正） */
  reason: "gh-unavailable" | "gh-failed";
  /** 失敗した呼び出し（gh pr view など） */
  stage: string;
  /** エラーの1行目 */
  error: string;
}

/**
 * gh の失敗の原因の文面。gh は原因（API のエラーの本文、gh auth login を促す文面）を stderr に出す。
 * execFile のエラーの message は「Command failed: gh …」で始まり、渡した引数（PR や issue の本文を含む）が
 * そのまま並ぶので、コマンド行は出さない。原因が分からなければ空文字列
 */
export function ghErrorDetail(error: unknown): string {
  const fields = (typeof error === "object" && error !== null ? error : {}) as { stderr?: unknown; cmd?: unknown };
  if (typeof fields.stderr === "string" && fields.stderr.trim() !== "") return fields.stderr.trim();
  const message = error instanceof Error ? error.message : String(error);
  // 引数が改行を含むと、コマンド行は複数行になる。cmd があればその分を丸ごと除く
  const command = typeof fields.cmd === "string" ? `Command failed: ${fields.cmd}` : undefined;
  if (command !== undefined && message.startsWith(command)) return message.slice(command.length).trim();
  return message.replace(/^Command failed:[^\n]*\n?/, "").trim();
}

/** 原因の文面が無いとき（タイムアウトなど）に、コマンド行の代わりに出す文面 */
function exitText(error: unknown): string {
  const fields = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; signal?: unknown; killed?: unknown };
  if (fields.killed === true || typeof fields.signal === "string") return "gh が応答しないので打ち切りました";
  return typeof fields.code === "number" ? `gh が終了コード ${fields.code} で失敗しました（原因の出力なし）` : "gh が失敗しました（原因の出力なし）";
}

/** 人に見せる失敗の理由（複数行のことがある）。コマンド行は含まない */
export function ghErrorText(error: unknown): string {
  const detail = ghErrorDetail(error);
  return detail === "" ? exitText(error) : detail;
}

export function ghFailure(stage: string, error: unknown): GhFailure {
  // execFile は gh が PATH に無いと code: ENOENT・「spawn gh ENOENT」で失敗する。fetchPrGraphql などが包んだエラーは
  // code を持たないので文面で見るが、gh の設定ファイルの ENOENT などを取り違えないよう spawn の失敗に限る
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const hint = typeof error === "object" && error !== null ? (error as { hint?: unknown }).hint : undefined;
  const message = error instanceof Error ? error.message : String(error);
  // 包んだエラー（HikyakuError）は hint に gh の元のエラーを持つので、そちらを理由に出す
  const wrapped = typeof hint === "string" && hint.trim() !== "";
  const unavailable = code === "ENOENT" || /\bspawn gh ENOENT\b/.test(`${message}\n${wrapped ? hint : ""}`);
  const detail = wrapped ? ghErrorDetail(new Error(hint as string)) : ghErrorDetail(error);
  return { reason: unavailable ? "gh-unavailable" : "gh-failed", stage, error: firstLine(detail === "" ? exitText(error) : detail) };
}

function firstLine(message: string): string {
  return message.split("\n").find((line) => line.trim() !== "")?.trim() ?? "（理由不明）";
}
