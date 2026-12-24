/** next — 着手可能なビルドを返す */

import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { flagBoolean } from "../lib/args.mts";
import { dependencyJson, pendingCycleDependencies } from "../lib/cycle-deps.mts";
import { branchName, buildPhase } from "../lib/branch.mts";
import { listRemoteBranches, readFileAtRef } from "../lib/git.mts";
import { deriveState, phaseLabel, suggestCommand, suggestFor } from "../lib/phase.mts";
import { emit } from "../lib/output.mts";
import { register } from "../lib/registry.mts";
import {
  blockedBuilds,
  buildDirName,
  directDependentCounts,
  isComplete,
  orderForStart,
  readyBuilds,
  type BuildRecord,
} from "../lib/tasklist.mts";
import { resolveViews, sectionNote, type TasklistViews } from "../lib/views.mts";
import { deriveWaiting, waitingLines } from "../lib/waiting.mts";
import { openCycle } from "../lib/workspace.mts";

register({
  name: "next",
  summary: "着手可能なビルドを返す（複数返る場合は並行実行できる）",
  usage: "hikyaku next [<cycle>] [--no-fetch] [--root <path>] [--json]",
  details: [
    "答える問いは「依存ビルドがマージされたか」ではなく、",
    "**「依存ビルドの成果が、いま居るブランチの履歴に在るか」** です。",
    "マージは成果が履歴に入る経路の1つで、先行ビルドのブランチから積む",
    "（スタックする）のがもう1つです。**どちらでも着手できます。**",
    "",
    "tasklist.md と各ビルドの完了の記録（build-NN/progress.jsonl の builder の pr の done）を",
    "3つの断面で読み、buildID で突き合わせます。",
    "",
    "  一覧・依存グラフ         作業ツリー    まだコミットしていない追加分も候補に出すため",
    "  完了の記録（着手判定）   HEAD          「実装が自分の履歴に在る」ことの確認",
    "  完了の記録（マージ済み） origin/{base} 依存のラベルと、サイクルが完了したかの判定",
    "",
    "完了の記録は実装と同じブランチにコミットされるため、**HEAD に記録が在る",
    "こと自体が、その実装が自分の履歴に在ることを意味します**。作業ツリーを",
    "読むと未コミットの編集まで数えてしまうため、HEAD を見ます。tasklist.md の",
    "PR 列が埋まっていれば（close-cycle の後など）、それも完了として読みます。",
    "",
    "縮退は常に安全側に倒れます。デフォルトブランチに居て先行ビルドが未マージなら",
    "完了の記録が無いので待機中になり、手元に無いコードの上に実装を始めることはありません。",
    "**着手判定は HEAD までで閉じるので、ネットワークにもリモート追跡参照にも",
    "依存しません。**",
    "",
    "origin/{base} がリモートの先端と食い違う場合だけ、その追跡参照を1本",
    "更新します（作業ツリーにもローカルの {base} にも触りません）。失敗しても",
    "警告するだけで、着手可能・待機の判定は変わりません。--no-fetch で無効にできます。",
    "",
    "origin にブランチがあるビルドは、着手可能から外して「着手中」に並べます。ブランチの先端に作業の記録",
    "（build-NN/progress.jsonl）が無いと分かれば「ブランチあり（記録なし）」に分けます（JSON の inProgressWithoutRecord。",
    "inProgress にも入ります）。先端のコミットが手元に無ければ分けません。",
    "マージ後にブランチを削除しない設定のリポジトリでは残存ブランチが「着手中」に",
    "見えるため、完了したビルドは着手中として扱いません。",
    "",
    "作業ツリーに差し戻しの記録（return.md）があれば、着手可能なビルドを返しません。",
    "設計を見直している最中なので、どのビルドもその上に積むべきではないためです。",
    "",
    "サイクルに依存（cycles.md の依存列。cycle depends で記録する）があり、依存先の全ビルドの完了の記録が",
    "HEAD に無ければ、着手可能なビルドを返しません（JSON の cycleDependencies に依存先と理由が入ります）。",
    "依存先の成果がこのツリーに入るまで、どのビルドもその前提を満たさないためです。",
    "",
    "JSON の waiting には、ユーザーの答えを待っている問い（items）と、それを待っているビルド（builds）が入ります",
    "（導出は conductor waiting と同じ）。着手可否の判定は変えません。テキストでは、待ちがあれば",
    "「答えを待っているビルド」の節を足します。",
    "",
    "{HIKYAKU_ROOT}/instructions.md があれば、そのパスを JSON の instructions とテキストの先頭に出します。",
    "ビルドの選び方の指示が書かれていることがあり、builder はビルドを選ぶ前に読みます。",
    "",
    "available は着手する順に並びます。直接依存されている数（そのビルドを dependencies に持つビルドの数）が",
    "多い順で、同数ならビルド番号の小さい順です。JSON の recommended は、そのうちユーザーの答えを待っていない",
    "（waiting.builds に無い）先頭の1件で、テキストでは「← 推奨」を付けます。builder が buildID を省略したとき",
    "（instructions.md に選び方の指示が無ければ）と、conductor が次のビルドを選ぶときに使います。",
    "着手可能なビルドがすべて答えを待っていれば null です。",
  ].join("\n"),
  run: async ({ args, operands }) => {
    const { config, context: ctx } = openCycle(args, operands[0]);

    const remote = await listRemoteBranches(config.repoRoot);
    const views = await resolveViews(config, ctx, {
      remoteTips: remote.tips,
      fetch: !flagBoolean(args, "no-fetch"),
    });

    // 一覧は作業ツリー、完了は HEAD。これが「このツリーから着手できるか」の答え
    const builds = views.builds;
    // 着手する順（直接依存されている数が多い順、同数なら番号順）。先頭が推奨
    const ready = orderForStart(readyBuilds(builds), builds);
    const dependents = directDependentCounts(builds);
    const blocked = blockedBuilds(builds);

    const state = deriveState(ctx.directory, ctx.record, builds, views.mergedIds);
    // サイクルの依存。依存先の成果がこのツリーに入るまで、どのビルドにも着手させない（#161）
    const cycleWaits = state.phase === "building" ? await pendingCycleDependencies(config, ctx.record) : [];

    const branchFor = (build: BuildRecord): string =>
      branchName(config.branch, buildPhase(build.id), ctx.name);
    const hasBranch = (build: BuildRecord): boolean => remote.names.includes(branchFor(build));

    // 差し戻し中は設計が確定していないので、どのビルドにも着手させない
    const available = state.returned !== undefined || cycleWaits.length > 0 ? [] : ready.filter((build) => !hasBranch(build));
    const inProgress = ready.filter((build) => hasBranch(build));
    // ブランチはあるが作業の記録が無いと確かめられたもの（ブランチだけを割り当てられた場合など）
    const withoutRecord = new Set<string>();
    for (const build of inProgress) {
      const tip = remote.tips.get(branchFor(build));
      const path = relative(config.repoRoot, join(ctx.directory, buildDirName(build.id), "progress.jsonl"));
      if (tip !== undefined && (await readFileAtRef(config.repoRoot, tip, path)).state === "absent") withoutRecord.add(build.id);
    }
    // 待機中のビルドにブランチがあるなら、他セッションが積んで作業している可能性がある
    const blockedWithBranch = blocked.filter((build) => hasBranch(build));

    // ユーザーの答えを待っている問いとビルド（conductor が積んだ問い）。着手可否は変えない
    const waiting = await deriveWaiting(config, ctx, builds);
    // 次に着手するビルド。答えを待っているビルドは、答えが出るまで選ばない
    const recommended = available.find((build) => !waiting.builds.some((w) => w.id === build.id));

    // このリポジトリの指示（ビルドの選び方を含むことがある）。builder はビルドを選ぶ前に読む
    const instructionsPath = join(config.hikyakuRoot, "instructions.md");
    const instructions = existsSync(instructionsPath) ? relative(config.repoRoot, instructionsPath) : null;

    // 依存が HEAD には在るが base には無い＝スタックしている
    const stacked =
      views.mergedIds !== undefined &&
      ready.some((build) => build.dependsOn.some((dep) => !views.mergedIds?.has(dep)));

    emit(
      {
        cycle: ctx.name,
        phase: state.phase,
        returned: state.returned ?? null,
        available: available.map((b) => b.id),
        recommended: recommended?.id ?? null,
        inProgress: inProgress.map((b) => b.id),
        inProgressWithoutRecord: [...withoutRecord],
        blocked: blocked.map((b) => b.id),
        cycleDependencies: cycleWaits.map(dependencyJson),
        blockedWithBranch: blockedWithBranch.map((b) => b.id),
        mergePending: state.mergePending,
        stacked,
        list: { source: "worktree", path: views.relativePath },
        readiness: sectionJson(views.head),
        merged: {
          ...sectionJson(views.base),
          ids: views.mergedIds === undefined ? null : [...views.mergedIds],
        },
        base: {
          branch: views.baseBranch ?? null,
          stale: views.freshness.stale ?? null,
          remote: views.freshness.remote ?? null,
          local: views.freshness.local ?? null,
          fetched: views.fetched,
        },
        remoteUnavailable: remote.unavailable,
        waiting: { items: waiting.items, builds: waiting.builds },
        waitingUnavailable: waiting.unavailable,
        instructions,
      },
      () => {
        const lines = [`cycle ${ctx.name}: ${phaseLabel(state)}`, ""];
        if (instructions !== null) {
          lines.push(`! このリポジトリの指示があります: ${instructions}（ビルドを選ぶ前に読んでください）`, "");
        }

        if (state.returned !== undefined) {
          lines.push(
            "設計の前提が崩れたため、architect に差し戻されています。",
            "再設計が終わるまで、どのビルドにも着手できません。",
            "",
            `  ${suggestFor(state, ctx.name)}`,
          );
          return lines.join("\n");
        }

        const waitingSection = waitingLines(waiting, builds);
        if (state.phase !== "building") {
          lines.push(
            `このサイクルはまだビルド段階ではありません。`,
            "",
            `  ${suggestCommand(state.phase, ctx.name)}`,
            "",
            // ARCHITECT の問いを待っている間もビルド段階の前なので、待ちの節はここにも出す
            ...(waitingSection.length > 0 ? [...waitingSection, ""] : []),
            sectionNote("判定", views.head, " の完了の記録（未コミットの変更は数えません）"),
            sectionNote("マージ状況", views.base, " の完了の記録"),
          );
          if (views.fetched) lines.push(`  origin/${views.baseBranch} を更新しました`);
          return lines.join("\n");
        }

        if (cycleWaits.length > 0) {
          lines.push("依存しているサイクルの成果がこのツリーにないため、どのビルドにも着手できません:");
          for (const wait of cycleWaits) lines.push(`  ${wait.reason ?? wait.id}`);
          lines.push("");
        }

        lines.push("着手可能:");
        if (available.length === 0) {
          lines.push("  （なし）");
        } else {
          for (const build of available) {
            const count = dependents.get(build.id) ?? 0;
            const mark = build === recommended ? "  ← 推奨" : "";
            lines.push(
              `  ${buildDirName(build.id)}  ${build.title}${dependencyNote(build, views)}  後続: ${count}件${mark}`,
            );
          }
          if (available.length > 1) {
            lines.push("  （直接依存されている数が多い順、同数なら番号順）");
          }
        }

        for (const [title, group] of [
          ["着手中（他セッションが作業中の可能性）:", inProgress.filter((build) => !withoutRecord.has(build.id))],
          ["ブランチあり（記録なし。割り当てられただけか、着手して間もない可能性）:", inProgress.filter((build) => withoutRecord.has(build.id))],
        ] as const) {
          if (group.length === 0) continue;
          lines.push("", title);
          for (const build of group) lines.push(`  ${buildDirName(build.id)}  ${build.title}  ${branchFor(build)}`);
        }

        if (blocked.length > 0) {
          lines.push("", "待機中:");
          for (const build of blocked) {
            const waiting = build.dependsOn.filter((dep) => {
              const target = builds.find((b) => b.id === dep);
              return target === undefined || !isComplete(target);
            });
            const note = hasBranch(build) ? "  ブランチあり（他セッションが着手済みの可能性）" : "";
            lines.push(
              `  ${buildDirName(build.id)}  ${build.title}  ` +
                `依存: ${waiting.map(buildDirName).join(", ")} の成果がこのツリーにありません${note}`,
            );
          }
        }

        if (waitingSection.length > 0) lines.push("", ...waitingSection);

        if (ready.length === 0 && blocked.length === 0 && state.mergePending.length > 0) {
          lines.push(
            "",
            `このツリーの全ビルドは完了しています。マージ待ち: ${state.mergePending
              .map(buildDirName)
              .join(", ")}`,
            "  マージされると close-cycle に進めます。",
          );
        }

        lines.push(
          "",
          sectionNote("判定", views.head, " の完了の記録（未コミットの変更は数えません）"),
          `  一覧と依存グラフは作業ツリーの ${views.relativePath} から`,
          sectionNote("マージ状況", views.base, " の完了の記録"),
        );

        if (views.fetched) {
          lines.push(`  origin/${views.baseBranch} を更新しました`);
        }

        if (stacked) {
          lines.push(
            "",
            "! 依存ビルドがデフォルトブランチに入っていません（スタック）。",
            "  成果はこのツリーに在るので着手できますが、**PR の base はデフォルト",
            "  ブランチではなくスタック元のブランチ**になります。",
            `  base は hikyaku pr base build-NN ${ctx.name} で確認してください。`,
          );
        }

        if (views.freshness.stale === true) {
          lines.push(
            "",
            `! ローカルの origin/${views.baseBranch} がリモートより古いままです` +
              `（リモート: ${short(views.freshness.remote)} / 手元: ${short(views.freshness.local)}）。`,
            "  マージ済みラベルが古く見えます。着手可能・待機の判定には影響しません。",
            `  git fetch origin ${views.baseBranch} で更新できます。`,
          );
        }

        if (remote.unavailable !== undefined) {
          lines.push("", "! origin に到達できないため、着手中の判別ができません");
        }

        if (available.length > 0) {
          const first = available[0];
          lines.push("", `実行: /hikyaku:builder ${ctx.name} ${first?.id ?? ""}`);
        }
        return lines.join("\n");
      },
    );
  },
});

/** 依存が「マージ済み」か「このツリーにしか無い（スタック）」かを添える */
function dependencyNote(build: BuildRecord, views: TasklistViews): string {
  if (build.dependsOn.length === 0) return "  依存: なし";

  const labelled = build.dependsOn.map((dep) => {
    if (views.mergedIds === undefined) return buildDirName(dep);
    return views.mergedIds.has(dep)
      ? `${buildDirName(dep)}（マージ済み）`
      : `${buildDirName(dep)}（このツリーに含まれる）`;
  });
  return `  依存: ${labelled.join(", ")}`;
}

function sectionJson(section: TasklistViews["head"]): Record<string, unknown> {
  return {
    source: section.source,
    ref: section.ref ?? null,
    sha: section.sha ?? null,
    committedAt: section.committedAt ?? null,
    unavailable: section.unavailable ?? null,
  };
}

function short(sha: string | undefined): string {
  return sha === undefined ? "?" : sha.slice(0, 7);
}
