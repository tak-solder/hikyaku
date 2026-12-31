/** トークン数の表記（--peak の値と、上限との比較の表示） */

/**
 * トークン数を読む。0 を許す（成分が無いと判断したことを渡せるようにするため）。
 * 整数（120000・120,000）か、k / m の単位を付けた値（120k・1.2m）
 */
export function parseTokenAmount(raw: string): number | undefined {
  const match = /^\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(raw);
  if (match === null) return undefined;
  const unit = (match[2] ?? "").toLowerCase();
  const scale = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1;
  const tokens = Math.round(Number((match[1] as string).replace(/,/g, "")) * scale);
  return Number.isFinite(tokens) && tokens >= 0 ? tokens : undefined;
}

/**
 * 380000 → 380k、540400 → 540.4k。k 単位で書くが、丸めない（1000 未満はそのまま）。
 * 表の値はそのまま --peak や tasklist に渡され、判定の帯と比べ直されるので、丸めると
 * 540,400（分割を検討）が 540k（狙いの帯）になって判定が変わる。parseTokenAmount で元の値に戻る
 */
export function formatK(value: number | undefined): string {
  if (value === undefined) return "—";
  if (!Number.isInteger(value)) return String(value);
  if (Math.abs(value) < 1_000) return String(value);
  const whole = Math.trunc(value / 1_000);
  const rest = Math.abs(value % 1_000);
  if (rest === 0) return `${whole}k`;
  return `${value < 0 && whole === 0 ? "-" : ""}${whole}.${String(rest).padStart(3, "0").replace(/0+$/, "")}k`;
}
