/** 日付の文字列。記録に書く日付は、利用者のいる場所の日付（ローカル時刻）にそろえる */

/** YYYY-MM-DD（ローカル時刻）。toISOString() は UTC なので、日本時間の朝は前日になる */
export function localDate(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
