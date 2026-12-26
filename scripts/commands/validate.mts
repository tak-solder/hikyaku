/** validate — ワークスペース全体の整合性を検証する */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { flagString } from "../lib/args.mts";
import { loadConfig } from "../lib/config.mts";
import { cycleDir, cycleDirName, dependencyTarget, loadCycles } from "../lib/cycles.mts";
import { loadGuide, RENAMED_FILES, validateGuide } from "../lib/docs.mts";
import { HikyakuError, ValidationError } from "../lib/errors.mts";
import { emit } from "../lib/output.mts";
import { documentFiles, idRanges, persistentAcceptances, premisesReview, reviewLines } from "../lib/premises.mts";
import { register } from "../lib/registry.mts";

interface Problem {
  scope: string;
  message: string;
}

/**
 * ID の範囲を見る永続ドキュメント。glossary は除く: 管理の対象が「用語」節だけで、ほかの節は
 * 利用者向けの説明として範囲の書き方の例（「AD-1〜AD-5」）を載せうる
 */
const PERSISTENT_RANGE_DOCS = ["overview", "decisions", "constraints", "conventions"];

/** ディレクトリの下の .md（再帰） */
function markdownFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...markdownFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
  }
  return files.sort();
}


register({
  name: "validate",
  summary: "document-guide・cycles.md・サイクルの設定の整合性をまとめて検証する",
  usage: "hikyaku validate [<cycle>] [--base <ref>] [--root <path>] [--json]",
  details: [
    "検証する内容:",
    "  - 読み込まれなくなった旧名のファイルが残っていないか",
    "  - document-guide.md のパスが実在するか（docs validate と同じ）",
    "  - cycles.md の依存先サイクルが存在するか、循環していないか",
    "  - 各サイクルのディレクトリが存在するか",
    "  - 進行中のサイクルの設定に、廃止したキーが残っていないか",
    "",
    "スキル内の検証は Hikyaku が書いたものしか見ませんが、これを CI から",
    "呼べば人間が手で編集した内容の不整合も拾えます。",
    "",
    "問題が見つかった場合は終了コード 2 で終了します。",
    "",
    "次は警告として示し、終了コードは変えません（JSON の warnings）:",
    "  - 永続ドキュメント（glossary を除く）と、進行中のサイクル（引数があればそのサイクル）の .md で、",
    "    ポインタに ID の範囲（AD-1〜AD-5・US-15.1〜15.3 の形）が添えられているところ",
    "  - decisions・constraints の「受け入れたこと」の節にあって、箇条書きでない行と、",
    "    （拠り所: …）の中身が参照の書式に合わない行",
    "  - --base <ref> を付けると、その ref から変わった宣言（[app]・[[app.areas]]）と、",
    "    それを拠り所にした受け入れ（hikyaku ledger premises --changed-from <ref> と同じ）",
  ].join("\n"),
  options: ["base"],
  maxOperands: 1,
  run: ({ args, operands }) => {
    const config = loadConfig({ root: flagString(args, "root") });
    const problems: Problem[] = [];

    // 旧名のまま置かれていると、スキルが読まなくなったことに誰も気づけない。
    // 「設定したのに効かない」という最も気づきにくい壊れ方なので、黙って無視しない
    for (const [stale, current] of RENAMED_FILES) {
      if (!existsSync(join(config.hikyakuRoot, stale))) continue;
      const hint = existsSync(join(config.hikyakuRoot, current))
        ? `${current} が既にあります。旧名のファイルは削除してください`
        : `git mv で ${current} へ改名してください`;
      problems.push({
        scope: stale,
        message: `${current} に改名されました。この名前では読み込まれません。${hint}`,
      });
    }

    for (const problem of validateGuide(loadGuide(config.hikyakuRoot), config.repoRoot)) {
      problems.push({ scope: `document-guide/${problem.entry}`, message: problem.message });
    }

    const records = loadCycles(config.hikyakuRoot);
    const ids = new Set(records.map((record) => record.id));
    const filter = operands[0];
    const targetCycles: string[] = [];

    // 引数のタイプミスで対象サイクルが1つも検証されないまま成功するのを防ぐ。
    // 「検証した結果、問題が無かった」と「そもそも検証していない」は別物
    if (
      filter !== undefined &&
      !records.some(
        (record) =>
          filter === record.id || filter === record.slug || filter === cycleDirName(record),
      )
    ) {
      throw new HikyakuError(
        `サイクルが見つかりません: ${filter}`,
        "hikyaku cycle list で一覧を確認してください。",
      );
    }

    for (const record of records) {
      const name = cycleDirName(record);
      if (filter !== undefined && filter !== record.id && filter !== record.slug && filter !== name) {
        continue;
      }

      for (const value of record.dependsOn) {
        // 依存列は ID のほか、ディレクトリ名や slug でも書かれうる
        const dep = dependencyTarget(records, value)?.id ?? value;
        if (!ids.has(dep)) {
          problems.push({ scope: `cycles/${name}`, message: `依存先のサイクルが存在しません: ${value}` });
        }
        if (dep === record.id) {
          problems.push({ scope: `cycles/${name}`, message: "自分自身に依存しています" });
        }
      }

      const directory = cycleDir(config.hikyakuRoot, record);
      if (!existsSync(directory)) {
        problems.push({ scope: `cycles/${name}`, message: `ディレクトリが存在しません: ${directory}` });
        continue;
      }
      // ID の範囲の警告は、進行中のサイクル（引数があればそのサイクル）だけ。閉じたサイクルは履歴
      if (filter !== undefined || record.status === "active") targetCycles.push(directory);

      problems.push(...cycleConfigProblems(config.hikyakuRoot, directory, name, record.status === "active"));
    }

    for (const cycle of findCycleDependencyLoops(records)) {
      problems.push({
        scope: "cycles",
        message: `サイクル間の依存に循環があります: ${cycle.join(" → ")}`,
      });
    }

    // 警告の段階（終了コードは変えない）
    const warnings: Problem[] = [];
    const rangeTargets = [
      ...documentFiles(config, PERSISTENT_RANGE_DOCS),
      ...targetCycles.flatMap((directory) => markdownFiles(directory)),
    ];
    for (const file of rangeTargets) {
      for (const range of idRanges(readFileSync(file, "utf8"))) {
        warnings.push({
          scope: `${relative(config.repoRoot, file)}:${range.line}`,
          message: `ID の範囲（${range.text}）がポインタに添えられています。範囲は古くなるので、ID を個別に書くか、正の所在だけを指してください`,
        });
      }
    }
    const base = flagString(args, "base");
    if (base === undefined) {
      for (const problem of persistentAcceptances(config).problems) {
        warnings.push({ scope: `${problem.source}:${problem.line}`, message: problem.message });
      }
    } else {
      const review = premisesReview(config, base);
      for (const warning of review.warnings) warnings.push({ scope: "受け入れたこと", message: warning });
      if (review.changes.changed.length > 0) {
        const targets = reviewLines(review);
        warnings.push({
          scope: "宣言の変更",
          message: [
            `変わった宣言: ${review.changes.changed.join(", ")}（基準: ${review.changes.bases.map((entry) => entry.ref).join(", ") || "読めず"}）`,
            ...(targets.length === 0 ? ["この宣言を拠り所にした受け入れはありません"] : ["この宣言を拠り所にした受け入れを見直してください:", ...targets]),
          ].join("\n  "),
        });
      }
      for (const notice of review.changes.notices) warnings.push({ scope: "宣言の変更", message: notice });
    }

    emit({ ok: problems.length === 0, problems, warnings }, () =>
      [
        problems.length === 0
          ? "整合性の問題は見つかりませんでした。"
          : problems.map((p) => `✗ ${p.scope}: ${p.message}`).join("\n"),
        ...warnings.map((w) => `! ${w.scope}: ${w.message}`),
      ].join("\n"),
    );

    if (problems.length > 0) {
      throw new ValidationError(problems.map((p) => `${p.scope}: ${p.message}`));
    }
  },
});

/** サイクル設定を読めるか。進行中のサイクルでは、廃止したキーが残っていないかも見る（閉じたサイクルの設定は履歴として許す） */
function cycleConfigProblems(hikyakuRoot: string, directory: string, name: string, active: boolean): Problem[] {
  let cycleConfig;
  try {
    cycleConfig = loadConfig({ root: hikyakuRoot, cycleDir: directory, closedCycle: !active });
  } catch (error) {
    if (!(error instanceof HikyakuError)) throw error;
    return [{ scope: `${name}/.hikyaku.config`, message: error.message }];
  }
  return active ? cycleConfig.retired.map((error) => ({ scope: `${name}/.hikyaku.config`, message: error.message })) : [];
}

function findCycleDependencyLoops(
  records: { id: string; dependsOn: string[] }[],
): string[][] {
  const edges = new Map(records.map((record) => [record.id, record.dependsOn]));
  const state = new Map<string, "visiting" | "done">();
  const found: string[][] = [];
  const stack: string[] = [];

  const visit = (id: string): void => {
    const current = state.get(id);
    if (current === "done") return;
    if (current === "visiting") {
      found.push([...stack.slice(stack.indexOf(id)), id]);
      return;
    }
    state.set(id, "visiting");
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      if (edges.has(next)) visit(next);
    }
    stack.pop();
    state.set(id, "done");
  };

  for (const record of records) visit(record.id);
  return found;
}
