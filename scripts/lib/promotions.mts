/**
 * 永続ドキュメント（decisions・constraints）の変更のうち、同意が要るものを判定する（promotions）。
 *
 * サイクルは、決める前に G10 で同意を取り、pr のステップで書く。patch は、文面を P1 で示して同意を取り、
 * 書いた差分がその外に出たときだけ P2 で尋ねる。どちらも、作業を始める前の状態と作業ツリーの差分から
 * 事実として並べる（docChanges）。同意が要るかの判定は consentChanges だけに置く。
 *
 * 文書の節の箇条書きを読む sectionItems も、ここに置く（gate-brief.mts・traceability.mts が使う）。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { loadGuide } from "./docs.mts";
import { gitSync } from "./git.mts";
import { outsideAgreement } from "./patch-agreement.mts";
import { readProgress } from "./progress.mts";

/**
 * 見出し（レベルは問わない）の直下の箇条書きを、項目ごとに返す。
 *
 * 同名の節が複数あれば、すべて拾う。字下げした続きの行は、直前の項目につなげる。
 * コードブロックの中は読まない（テンプレートの例を項目として拾わないため）。
 */
export function sectionItems(source: string, heading: string): string[] {
  const items: string[] = [];
  let inside = false;
  let fenced = false;

  for (const raw of source.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;

    const head = /^#{1,6}\s+(.*)$/.exec(line);
    if (head) {
      inside = (head[1] as string).trim() === heading;
      continue;
    }
    if (!inside) continue;

    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      items.push((bullet[1] as string).trim());
      continue;
    }
    if (/^\s+\S/.test(line) && items.length > 0) {
      items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`;
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// 同意が要る変更（ADR approval-kind-in-step-definitions）
//
// 判定はこの節の consentChanges だけに置く。サイクルの G10 と patch の P2 が、同じ宛先の表と差分を使う。

/** 変更に同意が要る論理名。外の前提と受け入れたリスクを持つ文書（原則11） */
export const CONSENT_TARGETS = ["decisions", "constraints"] as const;
export type ConsentTarget = (typeof CONSENT_TARGETS)[number];

export interface DocChange {
  /** リポジトリルートからの相対パス */
  path: string;
  doc: ConsentTarget;
  status: "A" | "M" | "D";
  before?: string;
  after?: string;
}

export interface ConsentChange {
  doc: ConsentTarget;
  text: string;
}

const STATUS_LABELS: Record<DocChange["status"], string> = { A: "追加", M: "変更", D: "削除" };

/** 同意が要る変更（唯一の判定）。decisions・constraints の差分は、追加・変更・削除のすべてが当たる */
export function consentChanges(changes: DocChange[]): ConsentChange[] {
  return changes.map((change) => ({ doc: change.doc, text: `${change.path}（${STATUS_LABELS[change.status]}）` }));
}

/** 空のツリー（親の無いコミットの手前と比べるとき） */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** 作業単位の記録を書くスキル（progress.jsonl の skill） */
export type UnitSkill = "through" | "patch";

/**
 * 作業を始める前の状態のコミット。作業単位の progress.jsonl の、そのスキルの最初の記録の時刻より前の、
 * HEAD から辿れる最後のコミット。記録が無ければ HEAD。
 * 記録を含むコミットで区切ると、文書の変更を先に別のコミットにしたときに、その変更が基準に入って見えなくなる
 */
function unitBaseline(repoRoot: string, progressPath: string, skill: UnitSkill): string | undefined {
  if (gitSync(repoRoot, ["rev-parse", "--verify", "-q", "HEAD"]) === undefined) return undefined;
  let first: string | undefined;
  try {
    first = readProgress(dirname(progressPath)).find((event) => event.skill === skill)?.at;
  } catch {
    return undefined;
  }
  if (first === undefined) return "HEAD";
  // コミットの日時は秒単位。同じ秒のコミットを基準に入れないよう1秒前で区切る（入れないと、その秒に
  // コミットした文書の変更が見えなくなる。外せば作業を始める前の変更が同意の側に数えられるだけ）
  const cutoff = new Date(new Date(first).getTime() - 1000).toISOString();
  // first-parent で辿る（作業のブランチにベースブランチを取り込んでも、取り込んだ側のコミットを基準にしない）
  const before = gitSync(repoRoot, ["rev-list", "-1", "--first-parent", `--before=${cutoff}`, "HEAD"]);
  if (before === undefined) return undefined;
  return before.trim() === "" ? EMPTY_TREE : before.trim();
}

/**
 * 作業単位（サイクル・patch）が書いた decisions・constraints の変更（作業を始める前と作業ツリーの差分。
 * 追跡外のファイルも追加として数える）。skill は、その作業単位の記録を書くスキル。
 * 所在は作業ツリーの document-guide.md から引く（未作成・対象外は見ない）。確かめられなければ理由を返す
 */
export function docChanges(config: ResolvedConfig, unitDirectory: string, skill: UnitSkill): DocChange[] | string {
  const paths = new Map<string, ConsentTarget>();
  let guide;
  try {
    guide = loadGuide(config.hikyakuRoot);
  } catch (error) {
    return `document-guide.md を読めません: ${error instanceof Error ? error.message : String(error)}`;
  }
  for (const entry of guide) {
    if ((CONSENT_TARGETS as readonly string[]).includes(entry.name) && entry.path !== undefined) {
      paths.set(entry.path.replace(/^\.\//, ""), entry.name as ConsentTarget);
    }
  }
  if (paths.size === 0) return [];
  const docOf = (path: string): ConsentTarget | undefined => {
    for (const [prefix, doc] of paths) {
      const dir = prefix.endsWith("/") ? prefix : `${prefix}/`;
      if (path === prefix || path.startsWith(dir)) return doc;
    }
    return undefined;
  };

  const root = config.repoRoot;
  const progressPath = join(unitDirectory, "progress.jsonl");
  const base = unitBaseline(root, progressPath, skill);
  if (base === undefined) return "git の履歴を読めず、作業を始める前の状態と比べられません";
  const pathspec = [...paths.keys()];
  const diff = gitSync(root, ["diff", "--name-status", "--no-renames", "-z", base, "--", ...pathspec]);
  const untracked = gitSync(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspec]);
  if (diff === undefined || untracked === undefined) return "git の差分を読めず、decisions・constraints の変更を確かめられません";
  const contentAfter = (path: string): string | undefined =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;

  const changes: DocChange[] = [];
  const fields = diff.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const raw = (fields[i] as string).trim()[0];
    const path = fields[i + 1] as string;
    const doc = docOf(path);
    if (doc === undefined) continue;
    // 種類の変更（T）なども変更として数える（読み飛ばすと同意が要る変更を見落とす）
    const code: DocChange["status"] = raw === "A" || raw === "D" ? raw : "M";
    const change: DocChange = { path, doc, status: code };
    if (code !== "A") change.before = gitSync(root, ["show", `${base}:${path}`]);
    if (code !== "D") {
      const after = contentAfter(path);
      if (after !== undefined) change.after = after;
    }
    changes.push(change);
  }
  for (const path of untracked.split("\0").filter((p) => p !== "")) {
    const doc = docOf(path);
    if (doc === undefined) continue;
    changes.push({ path, doc, status: "A", after: readFileSync(join(root, path), "utf8") });
  }
  return changes;
}

/** 同意の判定の材料。同意が要る変更と、差分を確かめられなかった理由 */
export interface PromotionConsent {
  changes: ConsentChange[];
  /** 差分を確かめられなかった理由（同意の側に倒す） */
  problem?: string;
}

/** patch が書いた、同意の要る変更（decisions・constraints の差分。patch を始める前と比べ、P1 で同意を得た文面に収まるものは除く） */
export function patchConsent(config: ResolvedConfig, unitDirectory: string, agreed: string): PromotionConsent {
  const changes = docChanges(config, unitDirectory, "patch");
  if (typeof changes === "string") return { changes: [], problem: changes };
  return { changes: consentChanges(outsideAgreement(changes, agreed)) };
}
