/**
 * 段の終わりの検証（build check）。コミット・全体のテスト・基準の記録の検査・セキュリティ専任が要るかの判定を、1つのコマンドで行う。
 *
 * Workflow のスクリプトはコマンドを実行できないので、検証は build-checker が受け持つ。手順は決まっているのに、コマンドを1つずつ
 * 渡すと、検証役が段ごとに3〜8回の往復で実行し、失敗の出力が末尾に無いとテストを流し直していた（18秒のテストに30〜60秒かかる）。
 * ここでまとめて実行し、Workflow の CHECK の欄と同じ形の JSON を返す
 */

import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

export const BUILD_CHECK_EXCLUDE_LINE = "/.tmp/hikyaku-check-*.log";

/** 全体のテストの出力の全文を置くファイル（リポジトリルートから）。直しの役が、抜き出しで足りないときに読む */
export const buildCheckLog = (unit: string): string => `.tmp/hikyaku-check-${unit}.log`;

/** Workflow（workflows/build.js）の CHECK と同じ欄。検証役は、この JSON をそのまま返す */
export interface BuildCheck {
  commit: string;
  passed: boolean;
  failure: string;
  securityRequired: boolean;
  securityEvidence: string;
}

/** 落ちたテストの行（道具が付ける印）。先にこちらから拾う */
const FAILED = /^\s*not ok\b|\bFAIL(?:ED|URE)?\b|[✖✗×]/;
/** 失敗の印になりうる行。道具ごとの形は決め打ちにせず、広く拾う（通ったテストが標準エラーに出す行も当たるので、FAILED で足りない分だけ使う） */
const SUSPECT = /^\s*\w*Error\b|\berror\b.*:|\bfailed\b/i;
/** 通ったテストの行（名前に error などの語があっても拾わない） */
const PASSED = /^\s*(?:ok\b|[✔✓]|PASS\b)|^#\s/;
const AFTER = 14;
const BLOCKS = 5;
const TAIL = 12;

/**
 * 失敗が分かる部分の抜き出し。失敗の印のある行から数行（先頭から BLOCKS か所まで）と、出力の末尾。
 * 末尾だけを見せると、失敗の中身が途中にある道具（TAP など）では何が落ちたか分からず、流し直すことになる
 */
export function failureExcerpt(output: string, limit = 3400): string {
  const lines = output.trimEnd().split(/\r?\n/);
  const tail = Math.max(0, lines.length - TAIL);
  // 落ちたテストの行を先に、足りなければ疑わしい行を、出てくる順に BLOCKS か所まで
  const pick = (pattern: RegExp, taken: number[]): number[] => {
    const starts = [...taken];
    for (let index = 0; index < tail && starts.length < BLOCKS; index += 1) {
      const line = lines[index] as string;
      if (pattern.test(line) && !PASSED.test(line) && starts.every((start) => Math.abs(index - start) > AFTER)) starts.push(index);
    }
    return starts;
  };
  const starts = pick(SUSPECT, pick(FAILED, [])).sort((a, b) => a - b);
  const blocks = starts.map((start) => lines.slice(start, Math.min(start + AFTER + 1, tail)).join("\n"));
  const end = lines.slice(tail).join("\n");
  const joined = [...blocks, end].join("\n…\n");
  if (joined.length <= limit) return joined;
  // 長ければ、どの部分も同じ長さまでに切る。末尾は後ろを残す（最後の要約の行が要る）
  const each = Math.max(80, Math.floor(limit / (blocks.length + 1)) - 4);
  return [...blocks.map((part) => (part.length <= each ? part : `${part.slice(0, each)}…`)), end.length <= each ? end : `…${end.slice(-each)}`].join("\n…\n");
}

interface Ran { status: number | null; output: string }

/** git を実行し、終了コードと出力を返す（パスは文字どおりに読ませる。glob の印を含む名前のファイルを、別の意味に読ませない） */
export function gitLiteral(repoRoot: string, argv: string[], literal = true): Ran {
  const result = spawnSync("git", [...(literal ? ["--literal-pathspecs"] : []), ...argv], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

/**
 * コミットできるパスだけを残す。git が知っているファイルか、いまあって git が無視していないファイル。
 * 作って消したファイルと無視されるファイルは、git add が全体ごと失敗する。ディレクトリは、その下の全部（ユーザーの手元の変更も）を
 * ステージするので受けない。絶対パスは、リポジトリの中ならルートからのパスに直す
 */
export function committable(repoRoot: string, files: string[]): string[] {
  const inside = files.map((file) => (isAbsolute(file) ? relative(repoRoot, file) : file)).filter((file) => file !== "" && !file.startsWith("..") && !isAbsolute(file));
  return [...new Set(inside)].filter((file) => {
    if (gitLiteral(repoRoot, ["ls-files", "--error-unmatch", "--", file]).status === 0) return statSync(join(repoRoot, file), { throwIfNoEntry: false })?.isDirectory() !== true;
    return statSync(join(repoRoot, file), { throwIfNoEntry: false })?.isFile() === true && gitLiteral(repoRoot, ["check-ignore", "-q", "--", file], false).status !== 0; // check-ignore はパス名を取り、--literal-pathspecs を受け付けない
  });
}

/** 渡されたファイルだけをコミットする。パスの無い git add -A は、作業ツリーの全部（ユーザーの手元の変更も）をステージするので使わない */
export function commitFiles(repoRoot: string, files: string[], message: string): { committed: boolean; problem?: string } {
  const known = committable(repoRoot, files);
  if (known.length === 0) return { committed: false };
  const added = gitLiteral(repoRoot, ["add", "-A", "--", ...known]);
  if (added.status !== 0) return { committed: false, problem: `git add が失敗しました: ${added.output}` };
  if (gitLiteral(repoRoot, ["diff", "--cached", "--quiet", "--", ...known]).status === 0) return { committed: false };
  const done = gitLiteral(repoRoot, ["commit", "-qm", message, "--", ...known]);
  return done.status === 0 ? { committed: true } : { committed: false, problem: `git commit が失敗しました: ${done.output}` };
}

/**
 * 整形のコマンドをシェルで実行し、変わったファイルのうち、since からこの段で変えたものを返す（コミットに足すため）。
 * 整形の前から手元で変わっていたファイルは、since からの差分にあっても、標準入力に無ければ足さない（作業役が渡したものだけをコミットする決まりを保つ）
 */
export function formatFiles(repoRoot: string, command: string, since: string): { files: string[]; problem?: string } {
  const dirty = (): string[] => gitLiteral(repoRoot, ["diff", "--name-only"]).output.split("\n").filter((line) => line !== "");
  const before = new Set(dirty());
  const result = spawnSync(command, { cwd: repoRoot, shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const staged = new Set(gitLiteral(repoRoot, ["diff", "--name-only", since, "HEAD"]).output.split("\n"));
  const files = dirty().filter((file) => !before.has(file) && staged.has(file));
  if (result.status === 0) return { files };
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/).slice(-TAIL).join("\n");
  return { files, problem: `整形のコマンドが失敗した（終了コード ${result.status ?? "なし（打ち切り）"}）: ${command}\n${output}` };
}

/** 全体のテストのコマンドをシェルで実行し、出力の全文をファイルに書く（量が多くても、標準出力と標準エラーの順を保つ） */
export function runTests(repoRoot: string, command: string, log: string): Ran {
  const path = join(repoRoot, log);
  mkdirSync(dirname(path), { recursive: true });
  const file = openSync(path, "w");
  try {
    const result = spawnSync(command, { cwd: repoRoot, shell: true, stdio: ["ignore", file, file] });
    return { status: result.status, output: readFileSync(path, "utf8") };
  } finally {
    closeSync(file);
  }
}
