/**
 * conductor の子を動かす worktree と、ビルドの子を並列に走らせるときの判定（conductor worktree / slots）。
 *
 * conductor の子は、並列数に関わらず常に作業単位（architect / build-NN / close）ごとの git worktree で動く。
 * 監督の作業ツリーは conductor ブランチに置いたまま、取り込みと次の着手判定に使う。手順を1本にして、
 * 並列でも逐次でも同じ経路を通すため。走っている作業単位は保存せず、その作業単位のブランチを持つ
 * worktree から毎回導く。監督が落ちても、残った worktree から続きを導ける。
 *
 * 何を今起動してよいかはここで決め、監督（LLM）には選ばせない。
 */

import { join } from "node:path";
import type { ResolvedConfig } from "./config.mts";
import { MAX_PARALLEL_ENV } from "./conductor.mts";
import { buildDirName, normalizeBuildId } from "./tasklist.mts";

/**
 * worktree を置くディレクトリ（メインの作業ツリーからの相対）。Claude Code が自分の worktree を置く場所と
 * 同じにする。リポジトリの外に置くと、監督が子の成果物を読むたびに作業ディレクトリの外として確認を求められ、
 * リポジトリの中の普通のディレクトリに置くと、テストランナーや型検査の glob が子のコピーまで拾う
 * （ドットで始まるディレクトリは多くの glob が既定で辿らない）
 */
export const WORKTREE_DIRECTORY = ".claude/worktrees";

/** git の除外（.git/info/exclude）に足す行。worktree が監督の作業ツリーの未追跡に見えないように */
export const WORKTREE_EXCLUDE_LINE = `/${WORKTREE_DIRECTORY}/`;

/** conductor の子が動く作業単位。ビルドは build-NN */
export type WorktreeUnit = "architect" | "close" | `build-${string}`;

/** 作業単位の指定（architect / close / build-NN / NN）を読む。ビルドは build-NN にそろえる */
export function parseWorktreeUnit(raw: string): WorktreeUnit {
  if (raw === "architect" || raw === "close") return raw;
  return buildDirName(normalizeBuildId(raw)) as WorktreeUnit;
}

/** 作業単位の worktree のパス。名前にサイクルを含め、並行する別のサイクルの worktree と重ならないようにする */
export function worktreePathFor(mainRoot: string, cycle: string, unit: WorktreeUnit): string {
  return join(mainRoot, WORKTREE_DIRECTORY, `hikyaku-${cycle}-${unit}`);
}

export interface WorktreeEntry {
  path: string;
  /** refs/heads/ を除いたブランチ名。detached なら undefined */
  branch: string | undefined;
}

/** git worktree list --porcelain を読む */
export function parseWorktreeList(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim(), branch: undefined };
      entries.push(current);
    } else if (line.startsWith("branch ") && current !== undefined) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  return entries;
}

export interface SlotInput {
  /** 同時に走らせてよい子の数 */
  maxParallel: number;
  /** 依存が満たされた未完了のビルド（着手する順。next の並びと同じ） */
  ready: string[];
  /** 走っているビルド（このサイクルのビルドのブランチを持つ worktree がある） */
  inFlight: string[];
  /** 完了していない全ビルド（依存が満たされていないものも含む） */
  unfinished: string[];
  /** origin にブランチがあるビルド（答えを待っている・ほかのセッションが着手済み） */
  hasRemoteBranch: string[];
  /** ユーザーの答えを待っているビルド */
  waiting: string[];
  /** 監督がユーザーの答えを受け取り、再開するビルド（conductor slots --answered） */
  answered: string[];
  /** 差し戻し中（走っているビルドの worktree に return.md がある） */
  returned: string | undefined;
  /** 依存しているサイクルを待つ理由（#161。依存先の成果が conductor ブランチに無い）。無ければ undefined */
  cycleWait?: string | undefined;
  /** 事後同意が有効か。有効なら最後のビルドが同意ゲートを持つので、最後になりうるビルドを並べない */
  deferredConsent: boolean;
}

export interface HeldBuild {
  id: string;
  reason: string;
}

export interface SlotPlan {
  /** 今起動するビルド（answered の再開を先に、残りは ready の順） */
  launch: string[];
  /** 着手できるが、今は起動しないビルドと理由 */
  held: HeldBuild[];
  /** 空いている枠の数（起動する分を引く前） */
  free: number;
}

/**
 * 今起動するビルドを決める。
 *
 * - 枠は maxParallel から走っているビルドの数を引いたもの
 * - 差し戻し中は新しく起動しない（再設計が終わるまで、どのビルドもその上に積むべきではない。next と同じ）
 * - 答えを待っているビルドと、origin にブランチのある（ほかのセッションが着手済みの）ビルドは、answered に
 *   無ければ起動しない
 * - 事後同意が有効なら、ほかの子と並べて起動すると、起動しないビルドが残らないものは起動しない。
 *   最後のビルドは「ほかの全ビルドが完了を記録した」ビルドで、最後の2つを並べるとどちらも最後にならず、
 *   同意ゲートが手順から消える。最後になりうるビルドは、ほかが取り込まれてから単独で走らせる
 */
export function planSlots(input: SlotInput): SlotPlan {
  const inFlight = new Set(input.inFlight);
  const free = Math.max(0, input.maxParallel - inFlight.size);
  const held: HeldBuild[] = [];
  const launch: string[] = [];

  const answered = input.answered.filter((id) => input.ready.includes(id) && !inFlight.has(id));
  const candidates = [...answered, ...input.ready.filter((id) => !answered.includes(id) && !inFlight.has(id))];

  for (const id of candidates) {
    if (!answered.includes(id)) {
      if (input.waiting.includes(id)) continue;
      if (input.hasRemoteBranch.includes(id)) {
        held.push({ id, reason: "origin にブランチがあります（ほかのセッションが着手済みか、走っていた worktree が消えた）" });
        continue;
      }
    }
    if (input.returned !== undefined) {
      held.push({ id, reason: `${input.returned} が architect に差し戻されています。再設計が終わるまで新しく起動しません` });
      continue;
    }
    if (input.cycleWait !== undefined) {
      held.push({ id, reason: `依存しているサイクルを待っています（${input.cycleWait}）` });
      continue;
    }
    if (launch.length >= free) {
      held.push({ id, reason: `並列数の上限（${input.maxParallel}）まで走っています` });
      continue;
    }
    const running = inFlight.size + launch.length;
    if (input.deferredConsent && running > 0) {
      const started = new Set([...inFlight, ...launch, id]);
      const remaining = input.unfinished.filter((other) => !started.has(other));
      if (remaining.length === 0) {
        held.push({
          id,
          reason: "事後同意が有効で、最後のビルドになりうるので、ほかのビルドを取り込んでから単独で起動します（最後のビルドの同意ゲートを手順に残すため）",
        });
        continue;
      }
    }
    launch.push(id);
  }
  return { launch, held, free };
}

/** 並列数の出どころ（conductor asks と slots の表示） */
export function describeParallelSource(config: ResolvedConfig): string {
  switch (config.conductor.maxParallelSource) {
    case "env":
      return `環境変数 ${MAX_PARALLEL_ENV}`;
    case "config":
      return "[conductor] max_parallel";
    default:
      return "既定";
  }
}
