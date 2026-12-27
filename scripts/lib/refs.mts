/**
 * 外部システムへの参照（issue / PR）の表記。
 *
 * cycles.md の外部列（サイクルの issue）の表記を揃える。
 * 生の URL のままだと表が横に伸びて読めなくなるため `[#12](URL)` に整える。
 * 外部列は表示と PR からの参照にだけ使い、完了の判定には使わない。
 */

/** 既に Markdown リンクになっているか */
function isMarkdownLink(raw: string): boolean {
  return /^\[[^\]]*\]\([^)]+\)$/.test(raw.trim());
}

/**
 * 参照から番号を取り出す。
 * GitHub の issue / PR、GitLab の MR、末尾の #N に対応する。
 */
export function refNumber(raw: string): string | undefined {
  return (
    /\/(?:issues|pull|merge_requests)\/(\d+)/.exec(raw)?.[1] ??
    /(?:^|[\s(])#(\d+)(?:[\s)]|$)/.exec(raw)?.[1]
  );
}

/**
 * 参照を `[#12](URL)` に整える。
 *
 * - 既に Markdown リンクならそのまま（人が書いた表記を壊さない）
 * - 番号を判別できなければ `[{label}](URL)`
 * - URL ですらなければそのまま返す
 */
export function formatRef(raw: string, label = "link"): string {
  const text = raw.trim();
  if (text === "" || isMarkdownLink(text)) return text;
  if (!/^https?:\/\//.test(text)) return text;

  const number = refNumber(text);
  return `[${number === undefined ? label : `#${number}`}](${text})`;
}

/** Markdown リンクから URL を取り出す（無ければそのまま） */
function refUrl(raw: string): string | undefined {
  const text = raw.trim();
  if (text === "") return undefined;
  const link = /^\[[^\]]*\]\(([^)]+)\)$/.exec(text)?.[1];
  if (link !== undefined) return link;
  return /^https?:\/\//.test(text) ? text : undefined;
}

/**
 * サイクルの PR の本文に入れる、サイクルの issue への参照行（`Closes #12`）。サイクルの PR は1本で、マージでサイクルも issue も
 * 閉じる。参照が無い・外部への参照でない・target が none なら空。クローズキーワードは #12 か URL しか解釈しないので、
 * Markdown リンクにしない。呼ぶのは pr body だけで、サイクルに属さない作業（patch・init）では呼ばれない
 */
export function cycleRefLine(target: string, reference: string, _phase?: string): string {
  const number = refNumber(reference);
  const url = refUrl(reference);
  const subject = number !== undefined ? `#${number}` : url !== undefined && /^https?:\/\//.test(url) ? url : undefined;
  if (target === "none" || subject === undefined) return "";
  return `Closes ${subject}`;
}
