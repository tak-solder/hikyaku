/**
 * スパイク（マージしない比較の実験）のサイクルの印（#151）。
 *
 * サイクルのディレクトリに spike.md があればスパイクのサイクル。cycles.md の列にしないのは、3.2 以前の版が
 * cycles.md を知っている列だけで書き直し、列が黙って消えるため。サイクルのディレクトリの知らないファイルは、
 * どの版も読み飛ばすだけで消さない。印は cycle new --spike が作り、以後変えない（profile と同じくサイクルの属性）。
 *
 * 中身は固定の説明だけにする。確かめる問いは user-stories.md の役目なので写さない。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

export const SPIKE_FILE = "spike.md";

/** サイクルのディレクトリ（作業ツリー）に印があるか */
export function isSpikeCycle(cycleDirectory: string): boolean {
  return existsSync(join(cycleDirectory, SPIKE_FILE));
}

/** cycle new --spike が書く印の本文 */
export function spikeMarker(cycleName: string): string {
  return [
    `# ${cycleName} はスパイクのサイクル`,
    "",
    "このファイルがあるサイクルは、スパイク（マージしない比較の実験）のサイクルとして扱われます。消さないでください。",
    "",
    "- ビルドの実験のコードはデフォルトブランチに入れず、結果の要約（build-NN/results.md）と完了の記録だけを入れます（hikyaku spike record）",
    "- このサイクルに依存するサイクルは、ビルドだけでなく設計も、このサイクルの全ビルドの完了の記録が入るまで待ちます",
    "- 確かめる問いは planning/user-stories.md にあります",
    "",
  ].join("\n");
}
