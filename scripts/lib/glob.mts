/**
 * パスの glob を正規表現にする。
 *
 * 記法は1つ: `**\/` は0個以上のディレクトリ、`**` は任意の文字列、`*` は `/` をまたがない任意の文字列、
 * `?` は `/` 以外の1文字。波括弧は展開しない（字義どおり）。展開は rules.mts の expandBraces が先に行う。
 *
 * 当て方は2つあり、呼び出し元が選ぶ。
 *
 *   path  パターンの全体を、渡した文字列の全体に当てる（diff-stats.mts の matchesPathPattern が、
 *         `/` を含まないパターンにはファイル名だけを渡す）
 *   rule  リポジトリルートからの相対パスに当てる。`/` を含まないパターン（`*.md`）はどの階層の
 *         ファイル名にも当たり、先頭が `/` ならルート直下だけに当たる
 *
 * 照合はファイルの数 × パターンの数だけ呼ばれるので、コンパイルした結果を使い回す。
 * 返す正規表現に g・y のフラグは無く、test は状態を持たない
 */

export type GlobMode = "path" | "rule";

const compiled = new Map<string, RegExp>();

export function globToRegExp(glob: string, mode: GlobMode): RegExp {
  const key = `${mode}\n${glob}`;
  let regexp = compiled.get(key);
  if (regexp === undefined) {
    regexp = compile(glob, mode);
    compiled.set(key, regexp);
  }
  return regexp;
}

function compile(glob: string, mode: GlobMode): RegExp {
  if (mode === "path") return new RegExp(`^${globSource(glob)}$`);
  const anchored = glob.startsWith("/");
  const body = anchored ? glob.slice(1) : glob;
  const prefix = !anchored && !body.includes("/") ? "(?:.*/)?" : "";
  return new RegExp(`^${prefix}${globSource(body)}$`);
}

function globSource(body: string): string {
  let source = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char === "*" && body[index + 1] === "*") {
      if (body[index + 2] === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else {
        source += ".*";
        index += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return source;
}
