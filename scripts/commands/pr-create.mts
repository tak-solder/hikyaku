/** pr create / pr update-body — フェーズの PR を REST で作る・本文を差し替える */

import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { flagBoolean, flagString } from "../lib/args.mts";
import { branchName, isPatchPhase, defaultTitleFor, phaseTitleLabel, renderPrTitle } from "../lib/branch.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { currentBranch, gitSync } from "../lib/git.mts";
import { ghErrorText } from "../lib/gh-failure.mts";
import { ghRest, prRef } from "../lib/github.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import { requirePhase, resolvePrBase, scopeFor } from "../lib/scope.mts";
import { composePrBody, FACTS_BEGIN, FACTS_END, replaceGenerated } from "./pr-body.mts";

/**
 * API が Draft の PR に対応していないと返したか。原因は stderr にしか出ない。エラーの message には
 * コマンド行（-F draft=true）が並ぶので、そちらを見ると認証切れや未 push まで Draft 非対応と取り違える
 */
function draftUnsupported(error: unknown): boolean {
  const stderr = typeof error === "object" && error !== null ? (error as { stderr?: unknown }).stderr : undefined;
  return typeof stderr === "string" && /draft pull requests? (are|is) not (supported|available)/i.test(stderr);
}

function readBody(path: string | undefined): string {
  if (path === undefined) throw new HikyakuError("--body-file に PR の本文のファイルを指定してください");
  if (!existsSync(path)) throw new HikyakuError(`--body-file のファイルがありません: ${path}`);
  return readFileSync(path, "utf8");
}

/**
 * 各フェーズの手順が PR の本文を書かせる下書き（.tmp/hikyaku-pr-<phase>.md）を、PR を作ったあとに消す。
 * コミットしない・gitignore もされないので、残ると次のビルドの diff facts に「追加・未追跡」として並ぶ。手順の下書き以外のファイルは消さない
 */
function removeDraft(path: string | undefined, repoRoot: string): boolean {
  if (path === undefined) return false;
  const absolute = resolve(path);
  const directory = dirname(absolute);
  if (directory !== resolve(repoRoot, ".tmp") || !/^hikyaku-pr-.+\.md$/.test(basename(absolute)) || !existsSync(absolute)) return false;
  rmSync(absolute);
  // 空になった .tmp も残さない（ほかのファイルがあれば残す）
  if (readdirSync(directory).length === 0) rmdirSync(directory);
  return true;
}

/**
 * 同じ向き（base ← このリポジトリの head）の PR の一覧。head は {owner}:<branch> で絞る。フォークから出た
 * 同じ名前のブランチの PR を、自分の PR と取り違えないため（絞りが効かない応答に備えて、リポジトリの違う head も除く）
 */
async function pullsOf(cwd: string, state: "open" | "closed", base: string, head: string): Promise<any[]> {
  const pulls = await ghRest(cwd, `repos/{owner}/{repo}/pulls?state=${state}&base=${encodeURIComponent(base)}&head={owner}:${encodeURIComponent(head)}&per_page=100`);
  return (Array.isArray(pulls) ? pulls : []).filter((pull) => {
    if (pull?.head?.ref !== head) return false;
    const from = pull.head.repo?.full_name;
    const into = pull.base?.repo?.full_name;
    return typeof from !== "string" || typeof into !== "string" || from === into;
  });
}

/**
 * 同じ向きのマージ済みの PR のうち、いまの HEAD を含むもの。ブランチ名は回をまたいで使い回されるので、
 * 名前だけでは決めない。確かめられなければ undefined（これまでどおり PR を作る側に進む）
 */
async function mergedPull(cwd: string, base: string, head: string): Promise<any | undefined> {
  let closed: any[];
  try {
    closed = await pullsOf(cwd, "closed", base, head);
  } catch {
    return undefined;
  }
  return closed.find(
    (pull) =>
      typeof pull.merged_at === "string" &&
      typeof pull.head.sha === "string" &&
      gitSync(cwd, ["merge-base", "--is-ancestor", "HEAD", pull.head.sha]) !== undefined,
  );
}

register({
  name: "pr create",
  summary: "サイクルや patch の Draft PR を作る（同じ向きで開いている PR があれば作らずに返す）",
  usage:
    "hikyaku pr create <phase> [<cycle>] --body-file <path> [--base <branch>] [--build-title <text>] [--dry-run] [--root <path>] [--json]",
  options: ["base", "body-file", "build-title"],
  maxOperands: 2,
  writes: true,
  details: [
    "<phase> は init / through（サイクル）/ patch-YYYYMM-slug です。head はいま居るブランチで、命名規則のブランチ（branch verify の expected）でなければ止めます。",
    "push してから実行してください。--base を省くと、pr base と同じマージ先（base_branch か、デフォルトブランチ）を使います。タイトルは [pr] title のテンプレートで決めます（{title} は --build-title の値。patch では依頼の要約、サイクルでは省くと cycles.md の要約）。",
    "",
    "GitHub の REST（gh api）で作るので、gh の GraphQL が使えない環境（Claude Code のクラウドのセッションなど）でも",
    "動きます。作る前に、同じ head と base で開いている PR を探し、あれば作らずにそれを返します（created: false）。",
    "開いている PR が無くても、いまの HEAD を含む PR がマージ済みなら、作らずにそれを返します（merged: true）。公開の記録は",
    "ローカルにしか無く、別のマシンでは公開が済んでいないように見えるためです。同じ名前のブランチを切り直して",
    "コミットを足した回の HEAD は前の PR に含まれないので、新しい PR を作ります。",
    "Draft に対応していないリポジトリでは、Draft を外して作り直し、draft: false を返します。",
    "",
    "--dry-run は、作る PR（タイトル・base・head）と、開いている PR があればそれを返し、作りません。",
    "--dry-run では --body-file を省けます（作る前に、開いている PR があるかだけを確かめるとき）。",
    "作成に失敗したら終了コード 1 で止まります。",
    "",
    "--body-file がリポジトリの .tmp/hikyaku-pr-<phase>.md（手順が書かせる下書き）なら、PR を作ったあと",
    "（開いている PR を返したときも）そのファイルを消します（draftRemoved: true）。コミットしない下書きが残ると、",
    "次の diff facts に並ぶためです。PR を作れなかったときは残します。patch の下書きは、実装とレビューが合意として読み、",
    "公開の前に仕上げるので消しません。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    const scope = scopeFor(args, phase, operands[1]);
    const { config, cycle, context } = scope;
    const given = flagString(args, "base");
    // 空の値は、省略ではなく渡し損ね（$(...) の失敗など）なので、既定に倒さずに止める
    if (given !== undefined && given.trim() === "") {
      throw new HikyakuError("--base の値が空です", "省略すると、hikyaku pr base と同じマージ先（base_branch か、デフォルトブランチ）を使います。");
    }
    const base = given ?? (await resolvePrBase(scope)).base;
    const dryRun = flagBoolean(args, "dry-run");
    // --dry-run は作らないので、本文のファイルが無くてもよい（作る前に、開いている PR を確かめるだけに使える）
    const bodyFile = flagString(args, "body-file");
    const body = dryRun && bodyFile === undefined ? "" : readBody(bodyFile);
    const head = currentBranch(config.repoRoot);
    const expected = branchName(config.branch, phase, cycle);
    if (head !== expected) {
      throw new HikyakuError(
        `いま居るブランチ（${head ?? "不明"}）が、${phase} のブランチ（${expected}）ではありません`,
        "そのブランチに切り替えて push してから実行してください。",
      );
    }
    if (head === base) throw new HikyakuError(`head と base が同じブランチです: ${head}`);
    const title = renderPrTitle(config.pr.title, {
      cycle,
      phase: phaseTitleLabel(phase),
      title: defaultTitleFor(phase, context?.record.summary, flagString(args, "build-title")),
    });
    const cwd = config.repoRoot;

    let open: any[];
    try {
      open = await pullsOf(cwd, "open", base, head);
    } catch (error) {
      throw new HikyakuError("開いている PR を gh api で確かめられませんでした", ghErrorText(error));
    }
    const existing = open[0];
    if (existing !== undefined) {
      const draftRemoved = dryRun ? false : removeDraft(isPatchPhase(phase) ? undefined : bodyFile, cwd);
      const found = { pr: existing.number, url: existing.html_url, base, head, title: existing.title, draft: existing.draft === true, created: false, dryRun, draftRemoved };
      emit(found, () => `同じ向きの PR が開いています（作りません）: ${found.url}`);
      return;
    }
    const merged = await mergedPull(cwd, base, head);
    if (merged !== undefined) {
      const draftRemoved = dryRun ? false : removeDraft(isPatchPhase(phase) ? undefined : bodyFile, cwd);
      const note = "この PR はマージ済みです。公開とレビュアーの依頼は飛ばし、この URL を --pr に添えて publish の done を報告してください";
      const found = { pr: merged.number, url: merged.html_url, base, head, title: merged.title, draft: false, created: false, merged: true, note, dryRun, draftRemoved };
      emit(found, () => `マージ済みの PR があります（作りません）: ${found.url}\n${note}`);
      return;
    }
    if (dryRun) {
      emit({ pr: null, url: null, base, head, title, draft: true, created: false, dryRun }, () =>
        [`PR を作ります（--dry-run）: ${head} → ${base}`, `タイトル: ${title}`].join("\n"),
      );
      return;
    }

    const create = (draft: boolean) =>
      ghRest(cwd, "repos/{owner}/{repo}/pulls", { method: "POST", fields: { title, head, base, body }, typed: { draft } });
    let draft = true;
    let created: any;
    try {
      created = await create(true);
    } catch (error) {
      // Draft に対応していないリポジトリ（プランや公開範囲による）では、Draft を外して作り直す
      if (!draftUnsupported(error)) {
        throw new HikyakuError("PR を作れませんでした", `${ghErrorText(error)}\nブランチを push したか、認証と権限を確かめてください。`);
      }
      draft = false;
      try {
        created = await create(false);
      } catch (retry) {
        throw new HikyakuError("PR を作れませんでした", ghErrorText(retry));
      }
    }
    if (!Number.isInteger(created?.number) || typeof created?.html_url !== "string") {
      throw new HikyakuError("PR の作成の応答を読めません", "GitHub の PR の一覧で、作られたかを確かめてください。");
    }
    const draftRemoved = removeDraft(isPatchPhase(phase) ? undefined : bodyFile, cwd);
    const result = { pr: created.number, url: created.html_url, base, head, title, draft, created: true, dryRun, draftRemoved };
    emit(result, () =>
      [`PR を作りました: ${result.url}`, ...(draft ? [] : ["このリポジトリは Draft に対応していないので、通常の PR で作りました"])].join("\n"),
    );
  },
});

register({
  name: "pr update-body",
  summary: "PR の本文をファイルの内容に差し替える（--facts は事実の節だけを今の差分で作り直す）",
  usage:
    "hikyaku pr update-body --pr <number|url> --body-file <path> [--dry-run] [--json]\n" +
    "       hikyaku pr update-body <phase> [<cycle>] --pr <number|url> --facts [--dry-run] [--json]",
  options: ["pr", "body-file", "facts"],
  maxOperands: 2,
  writes: true,
  details: [
    "GitHub の REST（gh api）で書くので、gh の GraphQL が使えない環境でも動きます。",
    "--body-file は本文を丸ごと差し替えます（追記ではありません）。--dry-run は書き込みません。",
    "",
    `--facts は、いまの PR の本文のうち目印（${FACTS_BEGIN} と ${FACTS_END}）の間だけを、pr body <phase> の出力で`,
    "作り直します。サイクルでは、受け入れ基準ごとの確認の表も、記録があれば作り直します。人が書いた部分には触れません。目印が無ければ（以前の版で作った PR）、末尾に足します。",
    "PR を作ったあとにレビューの指摘で直したとき、差分の事実（テストの削除・アサーションの変更など）を本文に",
    "反映するために使います。コミットも push もしません。--dry-run は差し替えた本文を出して書き込みません。",
    "マージの前にユーザーが同意する項目に決定が足りなければ、pr body と同じく終了コード 2 で止まります。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const pr = flagString(args, "pr");
    if (pr === undefined) throw new HikyakuError("--pr に PR の番号か URL を指定してください");
    const ref = prRef(pr);
    const dryRun = flagBoolean(args, "dry-run");
    if (flagBoolean(args, "facts")) {
      await updateFacts(args, operands, pr, ref, dryRun);
      return;
    }
    if (operands.length > 0) throw new HikyakuError("フェーズを指定するのは --facts のときだけです");
    const body = readBody(flagString(args, "body-file"));
    if (!dryRun) {
      try {
        await ghRest(process.cwd(), `repos/${ref.repo}/pulls/${ref.number}`, { method: "PATCH", fields: { body } });
      } catch (error) {
        throw new HikyakuError(`PR ${pr} の本文を更新できませんでした`, ghErrorText(error));
      }
    }
    emit({ pr: ref.number, updated: !dryRun, dryRun }, () =>
      dryRun ? `PR #${ref.number} の本文を差し替えます（--dry-run）` : `PR #${ref.number} の本文を、渡したファイルの中身に差し替えました（読み返して確かめなくてよい）`,
    );
  },
});

async function updateFacts(
  args: Parameters<typeof flagBoolean>[0],
  operands: string[],
  pr: string,
  ref: ReturnType<typeof prRef>,
  dryRun: boolean,
): Promise<void> {
  if (operands[0] === undefined) throw new HikyakuError("--facts にはフェーズを指定してください（pr update-body <phase> [<cycle>] --pr <PR> --facts）");
  const composed = await composePrBody(args, operands[0], operands[1]);
  if (!composed.ok) {
    emit({ pr: ref.number, ok: false, problem: composed.problem }, () => composed.problem);
    throw new ValidationError(["マージの前にユーザーが同意する項目の決定が足りないので、本文を更新しません"]);
  }
  let current: string;
  try {
    const pull = await ghRest(process.cwd(), `repos/${ref.repo}/pulls/${ref.number}`);
    current = typeof pull?.body === "string" ? pull.body : "";
  } catch (error) {
    throw new HikyakuError(`PR ${pr} の本文を読めませんでした`, ghErrorText(error));
  }
  const body = replaceGenerated(current, composed);
  const changed = body !== current;
  if (!dryRun && changed) {
    try {
      await ghRest(process.cwd(), `repos/${ref.repo}/pulls/${ref.number}`, { method: "PATCH", fields: { body } });
    } catch (error) {
      throw new HikyakuError(`PR ${pr} の本文を更新できませんでした`, ghErrorText(error));
    }
  }
  emit({ pr: ref.number, updated: !dryRun && changed, changed, dryRun, body }, () =>
    !changed
      ? `PR #${ref.number} の事実の節は、いまの差分と同じです（更新しません）`
      : dryRun
        ? `PR #${ref.number} の事実の節を差し替えます（--dry-run）\n\n${body}`
        : `PR #${ref.number} の事実の節を、いまの差分で差し替えました`,
  );
}
