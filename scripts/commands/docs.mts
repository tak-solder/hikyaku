/** docs list / validate / link — document-guide.md を扱う */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { flagBoolean, flagString } from "../lib/args.mts";
import { isPatchPhase } from "../lib/branch.mts";
import { DOC_REVIEW_EXCLUDE_LINE, docCandidates, parseDocDecisions, readDocReview, renderDocReview, writeDocReview, type DocReview } from "../lib/doc-review.mts";
import { mergeBaseOf, nameStatus, untrackedFiles } from "../lib/git.mts";
import { parseQuestions } from "../lib/question-answers.mts";
import { markdownSection } from "../lib/traceability.mts";
import { draftPath } from "../lib/patch-agreement.mts";
import { addGitExclude } from "../lib/progress.mts";
import { repositoryFiles, overlaps, touchedPaths } from "../lib/risk.mts";
import { requirePhase, resolvePrBase, scopeFor } from "../lib/stack.mts";
import { readStdin } from "../lib/stdin.mts";
import { criteriaUnit } from "../lib/through-build.mts";
import { loadConfig } from "../lib/config.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import {
  DOC_DEFINITIONS,
  docRef,
  INDEX_MARKER,
  guidePath,
  loadGuide,
  renderIndexBlock,
  validateGuide,
} from "../lib/docs.mts";
import { renderTable, upsertMarkerBlock } from "../lib/markdown.mts";
import { emit, table } from "../lib/output.mts";
import { register } from "../lib/registry.mts";


register({
  name: "docs list",
  summary: "document-guide.md を解析して永続ドキュメントの一覧を返す",
  usage: "hikyaku docs list [--root <path>] [--json]",
  details: [
    "管理列の意味:",
    "  hikyaku  Hikyaku のテンプレートに従う。書く/書かない・振る舞い・形式のすべてを適用",
    "  repo     既存形式が正。Hikyaku は追記のみで、形式には手を出さない",
    "  未作成    次に必要になったとき Hikyaku が作成する",
    "  対象外    意図的に持たない（理由を概要欄に書く）",
  ].join("\n"),
  run: ({ args }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const entries = loadGuide(config.hikyakuRoot);

    emit({ entries }, () =>
      table(
        entries.map((e) => [e.name, e.ownership, docRef(e) ?? "—", e.summary]),
        ["論理名", "管理", "パス", "概要"],
      ),
    );
  },
});

register({
  name: "docs validate",
  summary: "document-guide.md のパスが実在するか、記載に漏れがないかを検証する",
  usage: "hikyaku docs validate [--root <path>] [--json]",
  details: [
    "検証する内容:",
    "  - 論理名が既知のものか、重複していないか",
    "  - 管理が hikyaku / repo の行のパスが実在するか",
    "  - パスにアンカー（docs/concepts.md#用語）があれば、その見出しの節が在るか",
    "    （アンカーは GitHub 式。見出しの改名・削除で読む場所を失ったことに気づくため）",
    "  - 必要なドキュメントの行が揃っているか（未作成 / 対象外 でも行は必要）",
    "  - 対象外の行に理由が書かれているか",
    "",
    "ポインタ形式にしている利点がここに出る。コピーと違い、陳腐化を機械検出できる。",
    "",
    "問題が見つかった場合は終了コード 2 で終了します。",
  ].join("\n"),
  run: ({ args }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const entries = loadGuide(config.hikyakuRoot);
    const problems = validateGuide(entries, config.repoRoot);

    emit({ ok: problems.length === 0, problems }, () =>
      problems.length === 0
        ? "document-guide.md に問題は見つかりませんでした。"
        : problems.map((p) => `✗ ${p.entry}: ${p.message}`).join("\n"),
    );

    if (problems.length > 0) {
      throw new ValidationError(problems.map((p) => `${p.entry}: ${p.message}`));
    }
  },
});

register({
  name: "docs link",
  summary: "AGENTS.md の索引ブロックを document-guide.md から再生成する",
  usage: "hikyaku docs link [--root <path>] [--dry-run]",
  writes: true,
  details: [
    "AGENTS.md（無ければ CLAUDE.md）に、マーカーで囲んだ索引ブロックを冪等に書き込みます。",
    "",
    "  <!-- hikyaku:docs:begin -->",
    "  ...生成される索引...",
    "  <!-- hikyaku:docs:end -->",
    "",
    "AGENTS.md は AI エージェントが自動で読む唯一の場所であり、ここに索引が無いと",
    "Hikyaku 以外のセッションは永続ドキュメントの存在に気づけません。",
    "マーカー方式なので、人間が書いた部分は保持されます。",
    "",
    "リポジトリ全体の AI 設定を書き換えるため、承認を取ってから実行してください。",
  ].join("\n"),
  run: ({ args }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const entries = loadGuide(config.hikyakuRoot);
    const dryRun = flagBoolean(args, "dry-run");

    const target = findInstructionFile(config.repoRoot);
    const before = existsSync(target) ? readFileSync(target, "utf8") : "";
    const { content, created } = upsertMarkerBlock(before, INDEX_MARKER, renderIndexBlock(entries));
    const changed = content !== before;
    const relPath = relative(config.repoRoot, target) || target;

    emit(
      { file: relPath, changed, created, dryRun, block: renderIndexBlock(entries) },
      () => {
        if (!changed) return `${relPath} の索引ブロックは最新です。変更はありません。`;
        const action = created ? "索引ブロックを追加します" : "索引ブロックを更新します";
        const lines = [`${relPath}: ${action}`, "", renderIndexBlock(entries)];
        if (dryRun) lines.push("", "(--dry-run のため書き込んでいません)");
        return lines.join("\n");
      },
    );

    if (changed && !dryRun) writeFileSync(target, content, "utf8");
  },
});

/** AGENTS.md を優先し、無ければ CLAUDE.md、どちらも無ければ AGENTS.md を新規作成する */
function findInstructionFile(repoRoot: string): string {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const path = join(repoRoot, name);
    if (existsSync(path)) return path;
  }
  return join(repoRoot, "AGENTS.md");
}

register({
  name: "docs scaffold",
  summary: "document-guide.md の雛形を出力する（init から使う）",
  usage: "hikyaku docs scaffold [--root <path>]",
  details: [
    "既知の論理名をすべて『未作成』で並べた雛形を標準出力に書き出します。",
    "検出したリポジトリ固有ドキュメントを当てはめるのは init スキルの役割です。",
    "",
    "このコマンド自体はファイルを書き込みません。",
  ].join("\n"),
  run: ({ args }) => {
    const config = loadConfig({ root: flagString(args, "root"), allowMissingRoot: true });
    if (config.hikyakuRoot !== "" && existsSync(guidePath(config.hikyakuRoot))) {
      throw new HikyakuError(
        `既に存在します: ${guidePath(config.hikyakuRoot)}`,
        "上書きせずに既存の内容を編集してください。",
      );
    }
    const text = renderGuideScaffold();
    emit({ scaffold: text }, () => text);
  },
});

export function renderGuideScaffold(): string {
  const rows = DOC_DEFINITIONS.map((d) => [
    d.name,
    "未作成",
    "—",
    d.level === "required" ? d.purpose : `（任意）${d.purpose}`,
  ]);

  return [
    "# ドキュメントガイド",
    "",
    "このリポジトリの永続ドキュメントが、どこに、誰の管理で存在するかを宣言します。",
    "Hikyaku はこのファイルを唯一の手がかりとして永続ドキュメントを読み書きします。",
    "",
    "| 管理 | 意味 |",
    "| --- | --- |",
    "| `hikyaku` | Hikyaku のテンプレートに従う。形式まで Hikyaku が決める |",
    "| `repo` | 既存形式が正。Hikyaku は追記のみで、形式には手を出さない |",
    "| `未作成` | まだ無い。次に必要になったとき Hikyaku が作成する |",
    "| `対象外` | 意図的に持たない。理由を概要欄に書く |",
    "",
    renderTable(["論理名", "管理", "パス", "概要"], rows),
    "",
  ].join("\n");
}


register({
  name: "docs review",
  summary: "今回の変更で古くなりうる既存の ADR と constraints を並べ、1件ずつ決めたことを記録する",
  usage: "hikyaku docs review <through|close|patch-YYYYMM-slug> [<cycle>] [--record] [--no-fetch] [--dry-run] [--root <path>] [--json]",
  options: ["record", "no-fetch"],
  maxOperands: 2,
  writes: true,
  details: [
    "次の手がかりのどれかに当たる ADR と、constraints の項目を並べます（今回足したものと、前から superseded のものは除く）。",
    "",
    "  ファイル     文書が指すパスが、今回変わったファイルに当たる（close では、設計が触れるパスを変わったものとみなす）",
    "  再評価条件   条件の語が、今回の設計（design-delta.md・contracts.md・questions.md・patch の下書き）に2つ以上ある",
    "  前提の種類   外の前提・再評価条件が使う人・使う場所と経路・量に触れていて、今回のユーザーの答え（questions.md・patch の同意する文面）も触れている",
    "  指す ADR     文書が指す ADR を、今回の設計も指している",
    "",
    "語とパスだけの粗い判定なので、当たっても古いとは限らず、当たらなくても古いことはあります。",
    "",
    "  --record  標準入力の `1: 直す | 置き換える | そのまま — 理由` の行を記録する（番号は一覧の順）。再評価条件か前提の種類に当たったものは、",
    "            条件に当たったかと見直した結論を「再評価条件: …」として理由に書く。",
    "            コードを指す文書の「そのまま」には、決定の1文ごとに確かめた場所を「照合: src/a.ts:12、src/b.ts:30」と行の終わりに付ける",
    "",
    "決めたことは .tmp/ に置き（git の除外に足す）、pr body が PR の本文に並べます。通し実行の pr と close-cycle の write は、",
    "全件を決め、直す・置き換えると決めた文書が変わっているまで完了を受け付けません。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const phase = requirePhase(operands[0]);
    if (phase !== "through" && phase !== "close" && !isPatchPhase(phase)) throw new HikyakuError(`docs review は through・close・patch でだけ実行します: ${phase}`);
    const scope = scopeFor(args, phase, operands[1]);
    const { config, context } = scope;
    const { repoRoot } = config;
    const unit = criteriaUnit(phase === "close" ? "through" : phase, context);
    const dryRun = flagBoolean(args, "dry-run");
    const saved = readDocReview(repoRoot, unit);

    if (flagBoolean(args, "record")) {
      if (saved === undefined) throw new HikyakuError("先に --record を付けずに実行し、一覧を確かめてください");
      const review: DocReview = { candidates: saved.candidates, decisions: { ...saved.decisions, ...parseDocDecisions(repoRoot, await readStdin(), saved.candidates) } };
      if (!dryRun) writeDocReview(repoRoot, unit, review);
      const left = review.candidates.filter((candidate) => review.decisions[candidate.key] === undefined).length;
      emit({ ...review, left, dryRun }, () => `${dryRun ? "記録します（--dry-run）" : "記録しました"}。残り ${left} 件`);
      return;
    }

    const directory = context?.directory;
    const design = [
      ...(directory === undefined ? [] : ["design/design-delta.md", "design/contracts.md", "planning/questions.md"].map((name) => join(directory, name))),
      ...(isPatchPhase(phase) ? [join(repoRoot, draftPath(phase))] : []),
    ].filter((path) => existsSync(path)).map((path) => readFileSync(path, "utf8")).join("\n");
    const questions = directory === undefined ? undefined : join(directory, "planning/questions.md");
    // 今回変わった前提は、ユーザーの答えに現れる（patch では、同意を得る文面）
    const agreed = isPatchPhase(phase) && existsSync(join(repoRoot, draftPath(phase))) ? markdownSection(readFileSync(join(repoRoot, draftPath(phase)), "utf8"), "同意する文面") : undefined;
    const answers = [
      ...(questions === undefined || !existsSync(questions) ? [] : parseQuestions(readFileSync(questions, "utf8")).map(({ id, title, answer, loses }) => ({ id, text: [title, answer, loses ?? ""].join("\n") }))),
      ...(agreed === undefined ? [] : [{ id: "同意する文面", text: agreed }]),
    ];
    const prBase = await resolvePrBase(scope, phase, { fetch: !flagBoolean(args, "no-fetch") });
    const base = prBase.ref === undefined ? undefined : await mergeBaseOf(repoRoot, prBase.ref);
    if (base === undefined) throw new HikyakuError("差分の基準のコミットを決められません", "base_branch を fetch してから実行してください。");
    const documents = [relative(repoRoot, config.hikyakuRoot)];
    const diff = phase === "close" ? undefined : [
      ...((await nameStatus(repoRoot, base, documents)) ?? []).flatMap((entry) => [entry.path, ...(entry.from === undefined ? [] : [entry.from])]),
      ...((await untrackedFiles(repoRoot, documents)) ?? []),
    ];
    // close の時点では、コードの変更はもうマージされている。設計が触れるとしたパスを、変わったものとみなす
    const files = repositoryFiles(config);
    const planned = touchedPaths(design);
    const changed = (diff ?? files.filter((file) => planned.some((path) => overlaps(path, file, files)))).filter((file) => !file.endsWith(".md"));
    const candidates = docCandidates(config, { changed, design, answers, files, base });
    // やり直しても、同じ文書に決めたことは残す
    const keys = new Set(candidates.map((candidate) => candidate.key));
    const review: DocReview = { candidates, decisions: Object.fromEntries(Object.entries(saved?.decisions ?? {}).filter(([key]) => keys.has(key))) };
    if (!dryRun) {
      addGitExclude(repoRoot, DOC_REVIEW_EXCLUDE_LINE);
      writeDocReview(repoRoot, unit, review);
    }
    emit({ ...review, dryRun }, () => renderDocReview(review));
  },
});
