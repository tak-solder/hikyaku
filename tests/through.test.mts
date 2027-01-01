import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addTables, cli, cliInput, cliWith, succeeds, temporaryDirectory, testEnvironment, workspace, write } from "./helpers.mts";
import { MANUAL_LIMIT, MANUAL_TOTAL_LIMIT, SKILL_LIMIT } from "../scripts/lib/steps/engine.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const DELTA = `${CYCLE}/design/design-delta.md`;
const QUESTIONS = `${CYCLE}/planning/questions.md`;
/** 答えのある問い（設計が番号で指す） */
const answers = (...ids: number[]): string => ids.map((id) => `### Q${id}: 問い${id}\n**回答**: はい\n`).join("\n");
const STORIES = "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n- [ ] US-1.2: 消せる（出所: チケット）\n";

interface Directive { kind: string; skill: string; step?: string; section?: string; read?: string; args?: Record<string, unknown>; approvalReason?: string; message?: string }

function git(directory: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: directory, encoding: "utf8", env: testEnvironment() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(directory: string): void {
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "x", "--allow-empty");
}

function directive(directory: string, ...args: string[]): Directive {
  return (JSON.parse(succeeds(directory, "step", ...args, "--json")) as { directive: Directive }).directive;
}
const next = (directory: string, phase = "through") => directive(directory, "next", phase, "001");
const report = (directory: string, step: string, ...extra: string[]) => directive(directory, "report", "through", step, "001", "--result", ...extra);
const design = (directory: string, ...extra: string[]) => report(directory, "design", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts", ...extra);

interface Start { branch: { status: string }; outcome: { kind: string; message?: string }; fit: { fit: boolean; reasons: string[] } }
const start = (directory: string, ...extra: string[]) => JSON.parse(succeeds(directory, "start", "through", "001", ...extra, "--json")) as Start;

/** 企画を終えてコミットした、main に居るワークスペース */
function planned(t: Parameters<typeof workspace>[0], tables = ""): string {
  const directory = workspace(t, true);
  if (tables !== "") addTables(directory, tables);
  writeFileSync(join(directory, ".hikyaku.config"), `base_branch = "main"\n${readFileSync(join(directory, ".hikyaku.config"), "utf8")}`);
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  // 企画を planner で終えている
  write(directory, `${CYCLE}/planning/progress.jsonl`, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "planner", step: "G1", result: "approved" })}\n`);
  write(directory, "src/a.ts", "export const a = 1;\n");
  commit(directory);
  return directory;
}

const draft = (directory: string, rows: string) => write(directory, ".tmp/hikyaku-pr-through.md", `# x\n\n| 基準 | 確認 |\n|---|---|\n${rows}\n\nビルドの実行: Workflow（エージェント 3 体）\n`);

test("through: 設計から PR までを通し、確認だけの回では止まらない", (t) => {
  const directory = planned(t);
  const started = start(directory);
  assert.equal(started.outcome.kind, "continue");
  assert.equal(started.branch.status, "created");
  assert.equal(git(directory, "branch", "--show-current"), "hikyaku/001-test/through");
  const first = next(directory);
  assert.equal(first.step, "design");
  assert.equal(first.section, "design");
  assert.ok(first.read !== undefined && existsSync(first.read));
  assert.equal(cli(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "1k").status, 1, "design-delta.md が無ければ受け付けない");
  write(directory, DELTA, "# 設計差分\n\n## 運用する人の行動を変えること\n\nなし\n");
  assert.equal(design(directory).step, "build", "standard でも、確認の G4 は手順に入らない");
  assert.equal(report(directory, "build", "done").step, "candidates");
  assert.equal(report(directory, "candidates", "skipped", "--reason", "同意が要る候補なし").step, "pr");

  draft(directory, "| US-1.1 | t |");
  const open = cli(directory, "step", "report", "through", "pr", "001", "--result", "done");
  assert.match(open.stderr, /サイクルを閉じていません/);
  succeeds(directory, "cycle", "close", "001");
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /行の無い基準.*US-1\.2/);
  draft(directory, "| US-1.1 | t |\n| US-1.2 | 未達 |");
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /未達の基準.*US-1\.2/);

  draft(directory, "| US-1.1 | t |\n| US-1.2 | 未達。Q1: 後でよい |");
  write(directory, `${CYCLE}/planning/questions.md`, "### Q1: 消せないまま出してよいか（US-1.2）\n**回答**: （未回答）\n\n### Q11: 別の問い\n**回答**: はい\n");
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /ユーザーの決定がありません/, "Q11 の答えを Q1 の決定と読まない");
  write(directory, `${CYCLE}/planning/questions.md`, "### Q1: 消せないまま出してよいか（US-1.2）\n**回答**: 後でよい\n**失うもの**: 間違えて登録したものが残る\n\n### Q11: 別の問い\n**回答**: はい\n");
  write(directory, `${CYCLE}/build-01/plan.md`);
  assert.match(cli(directory, "step", "report", "through", "pr", "001", "--result", "done").stderr, /残さない文書.*: build-01\/plan\.md。/, "planner で企画した planning/ の記録は挙げない");
  rmSync(join(directory, CYCLE, "build-01"), { recursive: true });
  commit(directory);
  assert.equal(report(directory, "pr", "done").step, "publish");
  assert.equal(report(directory, "publish", "done").kind, "done");
});

test("through: 問いの答えと同意のゲートを、decisions.jsonl に1回だけ写す", (t) => {
  const directory = planned(t);
  start(directory);
  const questions = `${CYCLE}/planning/questions.md`;
  write(directory, questions, "# 問いと答え\n\n### Q1: 上限は\n案: 50\n**回答**: 次のとおり\n- 50 件\n- 超えたら断る\n\n### Q2: 消せなくてよいか\n**回答**: よい\n**失うもの**: 間違えた登録が残る\n\n### Q3: まだ\n**回答**:\n");
  write(directory, DELTA, "# 設計差分\n\n## 運用する人の行動を変えること\n\n- 年に1回、証明書を更新する\n");
  succeeds(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts", "--dry-run");
  assert.equal(existsSync(join(directory, CYCLE, "decisions.jsonl")), false, "--dry-run では書かない");
  design(directory);
  report(directory, "G4", "approved", "--input", "手順の変更に同意する");
  type Row = { type: string; summary: string; loses?: string; ask?: string; latest: { decision: string; input: string } };
  const decided = () => (JSON.parse(succeeds(directory, "ledger", "list", "001", "--all", "--json")) as { decided: Row[] }).decided;
  assert.deepEqual(decided().map((row) => [row.type, row.latest.decision, row.latest.input]), [
    ["question", "decided", "次のとおり\n- 50 件\n- 超えたら断る"],
    ["risk", "consented", "よい"],
    ["consent", "consented", "手順の変更に同意する"],
  ]);
  assert.match(decided()[2]?.summary ?? "", /設計の同意（.*運用する人/, "何への同意かを残す");
  assert.match(succeeds(directory, "ledger", "list", "001", "--all"), /G4 設計の同意.*手順の変更に同意する/);

  // 答えを直したら書き足し、変わらなければ書かない
  writeFileSync(join(directory, questions), readFileSync(join(directory, questions), "utf8").replace("**回答**: よい", "**回答**: 消せるようにする"));
  report(directory, "build", "done");
  report(directory, "candidates", "skipped", "--reason", "なし");
  assert.equal(decided().length, 3);
  assert.equal(decided()[1]?.latest.input, "消せるようにする");
  const lines = readFileSync(join(directory, CYCLE, "decisions.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 7);
  assert.match(cli(directory, "ledger", "open", "through", "001", "--type", "consent", "--who", "user", "--when", "now", "--summary", "x").stderr, /--type に書けるのは question だけ/);
});

test("through: 手順書の節と報告の案内がテキストで読める", (t) => {
  const directory = planned(t);
  start(directory);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /skills\/cycle\/references\/design\.md の「design」の節/);
});

test("through: 運用する人の行動を変える設計は G4 の同意になり、差し戻せる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n\n## 運用する人の行動を変えること\n\n- 年に1回、証明書を更新する\n");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /運用する人/);
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001"), /証明書/);
  assert.equal(report(directory, "G4", "rejected", "--input", "やめて").step, "G4");
  assert.equal(report(directory, "G4", "approved", "--input", "よい").step, "build");
  assert.equal(report(directory, "build", "done").step, "candidates", "ビルドのあとに G4 へ戻らない");
});

test("through: 異議の案内の全文は、そのセッションの最初のゲートでだけ出し、--full で出し直せる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n\n## 運用する人の行動を変えること\n\n- 年に1回、証明書を更新する\n");
  design(directory);
  const show = (session: string, ...extra: string[]) => cliWith(directory, { CLAUDE_CODE_SESSION_ID: session }, "step", "next", "through", "001", ...extra).stdout;
  const full = show("s1");
  assert.match(full, /照合に使える宣言・記録/);
  assert.match(full, /報告: .* --result <結果>\n {2}approved --input .*\n {2}rejected --input/);
  assert.equal(cliWith(directory, { CLAUDE_CODE_SESSION_ID: "s1" }, "step", "report", "through", "G4", "001", "--result", "rejected", "--input", "直して").status, 0);
  const short = show("s1");
  assert.match(short, /異議: .*食い違う.*受け入れの言葉.*--full/);
  assert.doesNotMatch(short, /照合に使える/);
  assert.ok(Buffer.byteLength(full) - Buffer.byteLength(short) > 1_000);
  assert.match(show("s1", "--full"), /照合に使える/);
  assert.match(show("s2"), /照合に使える/, "別のセッションでは、もう一度全文を出す");
});

test("through: 設計の値に宣言を示し、使うコマンドの形が実際に受け付けられる", (t) => {
  const directory = planned(t, '\n[boundaries]\nexternal = ["src/api/**"]\n');
  start(directory);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /値: app=なし boundaries=\{"external":\["src\/api\/\*\*"\]/);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  const text = succeeds(directory, "step", "next", "through", "001");
  const form = /failed の --reason の形: "(.+)"（/.exec(text)?.[1];
  assert.ok(form !== undefined, text);
  const reason = form.replaceAll(" ⏎ ", "\n").replaceAll("…", "中身");
  succeeds(directory, "step", "report", "through", "build", "001", "--result", "failed", "--reason", reason);
  for (const when of ["gate:G4", "gate:G10", "merge", "close"]) {
    succeeds(directory, "ledger", "open", "through", "001", "--type", "question", "--who", "user", "--when", when, "--summary", "x", "--dry-run");
  }
});

test("through: 設計に書いた残る危険は、ユーザーの答えを指していなければ G4 で尋ねる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, QUESTIONS, answers(2, 6));
  write(directory, DELTA, "# 設計差分\n\n## 決めたこと\n\n- 種類を確かめる（Q6）\n  - 退けた案: 見ない。残る危険: 名前を偽る攻撃は防げない。あとで扱う\n\n## 受け入れる危険\n\n- 広げると誰でも変えられる（Q2）\n- 記録が読まれる\n");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /尋ねていない残る危険/);
  const brief = succeeds(directory, "gate", "brief", "G4", "through", "001");
  assert.match(brief, /## 残る危険[^\n]*\n\n- 記録が読まれる\n- 退けた案: 見ない。残る危険: 名前を偽る攻撃/);
  assert.doesNotMatch(brief, /誰でも変えられる/, "答えのある危険は尋ね直さない");
  write(directory, DELTA, "# 設計差分\n\n## 受け入れる危険\n\n- 広げると誰でも変えられる（Q2）\n- 名前を偽る攻撃は防げない（Q7）\n");
  assert.equal(design(directory).step, "G4", "番号を書いただけで、questions.md に答えの無い問いは尋ねたことにしない");
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001"), /- 名前を偽る攻撃は防げない（Q7）（Q7 の回答が questions\.md に無い）/);
  write(directory, QUESTIONS, answers(2, 6, 7));
  assert.equal(design(directory).step, "build");
});

test("through: ADR に残す判断は、ユーザーの答えを指していなければ G4 で尋ねる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, QUESTIONS, answers(4));
  write(directory, DELTA, "# 設計差分\n\n## 決めたこと\n\n- 並び順は名前順にする\n- ADR: 集計は夜間のバッチで行う。退けた案: 都度の計算\n- ADR: 保存先は既存の表（Q4）\n");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /ADR に残す判断/);
  const brief = succeeds(directory, "gate", "brief", "G4", "through", "001");
  assert.match(brief, /## ADR に残す判断[^\n]*\n\n- ADR: 集計は夜間のバッチで行う。退けた案: 都度の計算\n/);
  assert.doesNotMatch(brief, /保存先は既存の表|名前順/, "答えのある判断と、ADR にしない判断は示さない");
  write(directory, DELTA, "# 設計差分\n\n## 決めたこと\n\n- 並び順は名前順にする\n- ADR: 集計は夜間のバッチで行う（2026Q4 に見直す。FAQ3 を参照）\n");
  assert.equal(design(directory).step, "G4", "英数字に続く Q4・Q3 は問いの番号ではない");
  write(directory, DELTA, "# 設計差分\n\n## 決めたこと\n\n- 並び順は名前順にする\n- ADR: 集計は夜間のバッチで行う（Q5）\n");
  assert.equal(design(directory).step, "G4", "答えの無い問いの番号");
  write(directory, QUESTIONS, answers(4, 5));
  assert.equal(design(directory).step, "build");
});

test("through: ADR に残す判断は、小見出しの下と入れ子も読み、ADR に触れただけの行では止めない", (t) => {
  const directory = planned(t);
  start(directory);
  // 小見出しの下、入れ子、太字の印
  write(directory, DELTA, "# 設計差分\n\n## 決めたこと\n\n### 集計\n\n- 方式\n  - **ADR**: 夜間のバッチで行う\n\n## 受け入れる危険\n\nなし\n");
  assert.equal(design(directory).step, "G4");
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001"), /## ADR に残す判断[^\n]*\n\n- \*\*ADR\*\*: 夜間のバッチで行う\n/);
  // 印の無い行、節の外、コードブロックの中は拾わない
  write(directory, DELTA, "# 設計差分\n\n## 決めたこと\n\n- 並び順は名前順にする（ADR にはしない）\n- 既存の ADR `20261225-x.md` に従う\n\n```\n- ADR: 例\n```\n\n## 永続ドキュメントの更新予定\n\n- ADR: ここは決めたことの外\n");
  assert.equal(design(directory).step, "build");
});

test("gate brief G4 through: 契約は要点とパスだけを出し、--full で全文を出す", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  write(directory, `${CYCLE}/design/contracts.md`, "# 契約\n\n## 注文の API\n\n| 欄 | 型 |\n|---|---|\n| secretShape | string |\n\n- **互換性**: 旧クライアントはそのまま動く\n\n## 保存形式\n");
  const brief = succeeds(directory, "gate", "brief", "G4", "through", "001");
  assert.match(brief, /全文: docs\/.*contracts\.md[\s\S]*- 注文の API \/ 互換性: 旧クライアントはそのまま動く\n- 保存形式/);
  assert.doesNotMatch(brief, /secretShape/);
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001", "--full"), /secretShape/);
});

test("through: 外との境界・上限を超える害・申告の欠けも G4 の同意になる", (t) => {
  const directory = planned(t, '\n[app]\nexposure = "public"\ndata = "personal-or-secret"\nimpact = "high"\n\n[boundaries]\nexternal = ["src/api/**"]\n');
  start(directory);
  write(directory, DELTA, "# 設計差分\n\n`src/api/x.ts` を足す\n");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /外との境界/);
});

test("through: 同意の無い constraints の差分があれば G10 が現れ、pr を報告できない", (t) => {
  const directory = planned(t);
  const guide = join(directory, "docs/hikyaku/document-guide.md");
  const text = readFileSync(guide, "utf8").split("\n").map((line) => (/^\|\s*constraints\s*\|/.test(line) ? "| constraints | hikyaku | docs/constraints.md | 制約 |" : line)).join("\n");
  writeFileSync(guide, text);
  commit(directory);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  report(directory, "build", "done");
  assert.equal(report(directory, "candidates", "skipped", "--reason", "なし").step, "pr");
  write(directory, "docs/constraints.md", "# 制約\n");
  commit(directory);
  const gate = next(directory);
  assert.equal(gate.step, "G10", "コミットした差分も見る");
  assert.match(JSON.stringify(gate.args?.["written"]), /constraints/);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /written=\["constraints/);
  assert.equal(report(directory, "G10", "approved", "--input", "よい").step, "pr");
});

test("through: 未決の事項があれば G10 で尋ねる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  report(directory, "build", "done");
  succeeds(directory, "ledger", "open", "through", "001", "--type", "question", "--who", "user", "--when", "gate:G10", "--summary", "期限は");
  const gate = report(directory, "candidates", "skipped", "--reason", "なし");
  assert.equal(gate.step, "G10");
  assert.match(JSON.stringify(gate.args?.["userItems"]), /期限は/);
  // 決めないまま閉じない（cycle close の安全網）
  assert.match(cli(directory, "cycle", "close", "001").stderr, /決定がありません/);
});

test("through: 企画から始め、記録・決定・設計を分けずに残す", (t) => {
  const directory = planned(t);
  rmSync(join(directory, CYCLE, "planning"), { recursive: true });
  commit(directory);
  assert.equal(start(directory).outcome.kind, "continue");
  assert.equal(next(directory).step, "stories");
  assert.equal(cli(directory, "step", "report", "through", "stories", "001", "--result", "done").status, 1);
  write(directory, `${CYCLE}/planning/user-stories.md`, "# stories\n");
  assert.match(cli(directory, "step", "report", "through", "stories", "001", "--result", "done").stderr, /受け入れ基準の行/);
  write(directory, `${CYCLE}/planning/user-stories.md`, `${STORIES}- [ ] \`US-9.1\`: 番号をバッククォートで囲んだ基準\n`);
  assert.match(cli(directory, "step", "report", "through", "stories", "001", "--result", "done").stderr, /受け入れ基準として読めない行[\s\S]*`US-9\.1`: 番号を/, "読めない基準を黙って落とさない");
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES.replace("（出所: チケット）", "（出所: 補完）"));
  const gate = report(directory, "stories", "done");
  assert.equal(gate.step, "G1");
  assert.match(succeeds(directory, "gate", "brief", "G1", "through", "001"), /US-1\.1/);
  assert.equal(report(directory, "G1", "approved", "--input", "OK").step, "design");
  assert.equal(existsSync(join(directory, CYCLE, "planning/progress.jsonl")), false);
  succeeds(directory, "ledger", "open", "through", "001", "--type", "question", "--who", "user", "--when", "gate:G10", "--summary", "x");
  assert.match(readFileSync(join(directory, CYCLE, "decisions.jsonl"), "utf8"), /gate:G10@through/);
});

test("through: 予測ピークが上限を超えたら fit で止まり、ビルドを分け直して design を報告し直すまで進めない", (t) => {
  const directory = planned(t);
  rmSync(join(directory, CYCLE, "planning"), { recursive: true });
  commit(directory);
  start(directory);
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  report(directory, "stories", "done");
  report(directory, "G1", "approved", "--input", "OK");
  write(directory, DELTA, "# 設計差分\n");
  const fit = report(directory, "design", "done", "--peak", "900k", "--harm", "中", "--paths", "src/a.ts");
  assert.equal(fit.step, "fit");
  assert.match(String(fit.args?.["overPeak"]), /900k.*600k.*分け直して/);
  assert.match(succeeds(directory, "step", "next", "through", "001"), /overPeak=.*900k/, "テキストの directive でも理由が読める");
  // することは、当たった条件の分だけ directive に出す（手順書には置かない）
  assert.match(succeeds(directory, "step", "next", "through", "001"), /使うコマンド:\n  overPeak: 1体に収まるビルドに分け、設計を直して design を done で報告し直す/);
  assert.doesNotMatch(succeeds(directory, "step", "next", "through", "001"), /overlapping: 重なりを示し/, "当たっていない条件のことは出さない");
  assert.match(cli(directory, "step", "report", "through", "fit", "001", "--result", "done").stderr, /900k/, "超えたままでは終えられない");
  assert.match(cli(directory, "step", "report", "through", "fit", "001", "--result", "skipped", "--reason", "大きい").stderr, /fit に skipped は報告できません/, "フェーズごとの経路へ切り替える道は無い");
  assert.equal(next(directory).step, "fit");
  assert.equal(start(directory).outcome.kind, "continue", "始めたサイクルは、再開できる");
  assert.equal(report(directory, "design", "done", "--peak", "400k", "--harm", "中", "--paths", "src/b.ts").step, "build", "分け直して上限に収まれば進む");
});

test("through: 予測ピークの上限は [context] limit で決まる", (t) => {
  const directory = planned(t, '\n[context]\nlimit = "150k"\n');
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  const fit = design(directory);
  assert.equal(fit.step, "fit");
  assert.match(String(fit.args?.["overPeak"]), /200k.*150k/);
});

test("start through: v3 の企画が途中のサイクルは企画からやり直し、切る元ではないブランチでは尋ねる", (t) => {
  const directory = planned(t);
  write(directory, `${CYCLE}/planning/progress.jsonl`, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "planner", step: "scope", result: "done" })}\n`);
  commit(directory);
  git(directory, "switch", "-qc", "hikyaku/001-test/plan");
  const asked = cli(directory, "start", "through", "001", "--dry-run", "--json");
  assert.equal(asked.status, 2, "v3 の企画のブランチからは、尋ねずに切らない");
  assert.equal((JSON.parse(asked.stdout) as Start).outcome.kind, "ask");
  git(directory, "switch", "-q", "main");
  const started = start(directory);
  assert.deepEqual([started.outcome.kind, started.fit.reasons], ["continue", []]);
  assert.equal(next(directory).step, "stories", "G1 の承認が無ければ、要件の合意から始める");
});

test("手順書: 通し実行でメインが読む量が上限に収まり、既存の手順書を指さない", () => {
  const root = new URL("../skills/", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), "utf8");
  const skill = read("cycle/SKILL.md");
  const stages = ["plan", "design", "build", "close"].map((name) => read(`cycle/references/${name}.md`));
  const total = [skill, ...stages].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  // 合計と1ファイルの上限は、#196 の直しを試験走行で確かめるあいだ緩めている（もとは 32,000 と 8,000。engine.mts の MANUAL_TOTAL_LIMIT）
  assert.ok(total <= MANUAL_TOTAL_LIMIT, `${total} バイト`);
  for (const text of stages) assert.ok(Buffer.byteLength(text) <= MANUAL_LIMIT, `${Buffer.byteLength(text)} バイト`);
  assert.ok(Buffer.byteLength(skill) <= SKILL_LIMIT, "圧縮のあとに付け直されるのは、スキルの先頭の約 5,000 トークンだけ");
  assert.equal(/^## (.+)$/m.exec(skill)?.[1], "ユーザーの同意で止まる点", "止まる点を先頭に置く");
  assert.match(skill, /圧縮されたあとは、`HK step next through C`[\s\S]*build input U --resume/, "現在地とビルドの入力を取り戻す手順も、付け直される SKILL.md に置く");
  for (const text of stages) assert.doesNotMatch(text, /skills\/|steps\//);
  // Workflow を使えないときの手順は build fallback が出す（使える環境で、起動のたびに文脈に載せない）
  assert.match(stages[2] as string, /`HK build fallback U`/);
  assert.doesNotMatch(stages[2] as string, /2回目」として高の指摘/);
  // $ARGUMENTS を書くとチケットの全文がもう一度載り、置き場が1つも無いとホストが末尾に全文を足す
  assert.doesNotMatch(skill, /\$ARGUMENTS/);
  assert.equal(skill.match(/\$0/g)?.length, 1);
});

test("手順書: patch でメインが読む量が、段階ごとの上限と通し実行の合計に収まる", () => {
  const root = new URL("../skills/", import.meta.url);
  const size = (path: string) => Buffer.byteLength(readFileSync(new URL(path, root), "utf8"));
  const total = ["patch/SKILL.md", "patch/references/agree.md", "cycle/references/build.md", "patch/references/close.md"].reduce((sum, path) => sum + size(path), 0);
  assert.ok(total <= 24_000, `${total} バイト`);
  const skill = readFileSync(new URL("patch/SKILL.md", root), "utf8");
  assert.equal(/^## (.+)$/m.exec(skill)?.[1], "ユーザーの同意で止まる点");
  assert.doesNotMatch(skill, /\$ARGUMENTS/);
});

test("through: 並行サイクルの設計と触れるパスが重なれば fit で尋ねる", (t) => {
  const directory = planned(t);
  succeeds(directory, "cycle", "new", "other");
  write(directory, "docs/hikyaku/cycles/002-other/design/design-delta.md", "`src/a.ts` を変える\n");
  commit(directory);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  const fit = design(directory);
  assert.equal(fit.step, "fit");
  assert.match(JSON.stringify(fit.args?.["overlapping"]), /002-other.*src\/a\.ts/);
  assert.equal(report(directory, "fit", "done").step, "build", "ユーザーが進めると決めれば続ける");
});

test("through: 別のブランチにだけあるサイクルは、origin のブランチ名で番号を避け、古い手元を知らせ、fetch したあとの設計で重なりを示す", (t) => {
  const directory = planned(t);
  const origin = temporaryDirectory(t);
  git(origin, "init", "--bare", "-q", "--initial-branch=main");
  git(directory, "remote", "add", "origin", origin);
  git(directory, "push", "-q", "-u", "origin", "main");
  // 別の人が、002-other を自分のブランチで進めている（main にはまだ無い）
  const other = temporaryDirectory(t);
  git(other, "clone", "-q", origin, ".");
  git(other, "switch", "-qc", "hikyaku/002-other/through");
  write(other, "docs/hikyaku/cycles/002-other/design/design-delta.md", "`src/a.ts` を変える\n");
  commit(other);
  git(other, "push", "-q", "origin", "hikyaku/002-other/through");

  const created = JSON.parse(succeeds(directory, "cycle", "new", "third", "--dry-run", "--json")) as { cycle: { id: string }; cyclesElsewhere: string[] };
  assert.equal(created.cycle.id, "003", "origin のブランチの名前にある番号を避ける（fetch していなくても）");
  assert.deepEqual(created.cyclesElsewhere, ["002-other"]);

  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  const reported = succeeds(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts");
  assert.match(reported, /手元に無いか手元が古い、並行サイクルのブランチがある: hikyaku\/002-other\/through[\s\S]*git fetch origin hikyaku\/002-other\/through/);
  assert.equal(next(directory).step, "build", "手元に無い設計とは、重なりを判定できない（知らせるだけで、fetch はしない）");

  git(directory, "fetch", "-q", "origin");
  const fit = design(directory);
  assert.equal(fit.step, "fit");
  assert.match(JSON.stringify(fit.args?.["overlapping"]), /002-other（origin\/hikyaku\/002-other\/through の、最後に fetch した時点の設計）: src\/a\.ts/);
  assert.doesNotMatch(succeeds(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts"), /手元が古い/);
});

test("through: 切る元のブランチが origin で進んでいれば、pr の入口で知らせる（取り込めば出ない）", (t) => {
  const directory = planned(t);
  const origin = temporaryDirectory(t);
  git(origin, "init", "--bare", "-q", "--initial-branch=main");
  git(directory, "remote", "add", "origin", origin);
  git(directory, "push", "-q", "-u", "origin", "main");
  start(directory);
  const event = (step: string, result = "done") => JSON.stringify({ at: "2026-01-01T00:00:00.000Z", skill: "through", step, result });
  write(directory, `${CYCLE}/progress.jsonl`, `${[event("stories"), event("G1", "approved"), event("design"), event("build"), event("candidates"), event("G10", "approved")].join("\n")}\n`);
  write(directory, DELTA, "# 設計差分\n");
  const shown = () => succeeds(directory, "step", "next", "through", "001");
  assert.match(shown(), /永続ドキュメント・サイクルの終了/);
  assert.doesNotMatch(shown(), /origin で進んでいる/);
  // 並行していた別の変更が、先に main に入った
  const other = temporaryDirectory(t);
  git(other, "clone", "-q", origin, ".");
  write(other, "src/b.ts", "export const b = 1;\n");
  commit(other);
  git(other, "push", "-q", "origin", "main");
  assert.match(shown(), /git fetch origin main && git merge origin\/main\s+切る元（main）が origin で進んでいる/, "fetch していなくても、ID の違いで気づく");
  git(directory, "fetch", "-q", "origin", "main");
  assert.match(shown(), /origin で進んでいる/, "fetch しただけでは消えない");
  git(directory, "merge", "-q", "--no-edit", "origin/main");
  assert.doesNotMatch(shown(), /origin で進んでいる/);
});

test("step next・step report: v3 の経路で設計かビルドを始めたサイクルは、start と同じ理由で止まる", (t) => {
  const directory = planned(t);
  write(directory, `${CYCLE}/design/progress.jsonl`, "");
  const stopped = next(directory);
  assert.equal(stopped.kind, "stop");
  assert.match(stopped.message ?? "", /v3 までの経路で設計かビルドを始めた.*v3 で終えてください/);
  const before = readFileSync(join(directory, CYCLE, "design/progress.jsonl"), "utf8");
  const refused = cli(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "1k");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /v3 で終えてください/);
  assert.equal(existsSync(join(directory, CYCLE, "progress.jsonl")), false, "記録を書かない");
  assert.equal(readFileSync(join(directory, CYCLE, "design/progress.jsonl"), "utf8"), before);
  assert.match(JSON.parse(succeeds(directory, "step", "where", "001", "--json")).legacy ?? "", /v3 で終えてください/);
});

test("start through: 進められないサイクルでは理由を添えて止まり、ブランチを作らない", (t) => {
  const directory = planned(t);
  // v3 の経路で設計かビルドを始めた印
  for (const mark of ["tasklist.md", "design/progress.jsonl", "build-01/plan.md", "return.md"]) {
    write(directory, `${CYCLE}/${mark}`);
    const stopped = start(directory);
    assert.equal(stopped.outcome.kind, "stop", mark);
    assert.equal(stopped.branch.status, "skipped", mark);
    assert.match(stopped.fit.reasons.join(), /v3 までの経路で設計かビルドを始めた/, mark);
    assert.match(stopped.outcome.message ?? "", /v3 で終えて/, mark);
    rmSync(join(directory, CYCLE, mark.split("/")[0] === "design" ? "design" : (mark.split("/")[0] ?? mark)), { recursive: true });
  }
  assert.equal(git(directory, "branch", "--show-current"), "main");

  // 依存しているサイクルが終わっていない
  succeeds(directory, "cycle", "new", "other");
  succeeds(directory, "cycle", "depends", "001", "--on", "002");
  const waiting = start(directory);
  assert.equal(waiting.outcome.kind, "stop");
  assert.match(waiting.fit.reasons.join(), /依存しているサイクルが終わっていません（002-other）/);
  succeeds(directory, "cycle", "depends", "001", "--remove", "002");

  // v3 のプロファイルと、フェーズごとのブランチは、始められるかに関わらない
  git(directory, "branch", "hikyaku/001-test/architect");
  const cycles = join(directory, "docs/hikyaku/cycles.md");
  writeFileSync(cycles, readFileSync(cycles, "utf8").replaceAll("| standard |", "| thorough |"));
  assert.equal(start(directory, "--dry-run").outcome.kind, "continue");

  succeeds(directory, "cycle", "close", "001", "--status", "abandoned");
  const ended = start(directory);
  assert.equal(ended.outcome.kind, "stop");
  assert.match(ended.fit.reasons.join(), /abandoned/);
  assert.equal(git(directory, "branch", "--show-current"), "main");
});

test("diff facts through: サイクルの文書を除き、テストの削除を並べる。pr body に載る", (t) => {
  const directory = planned(t);
  write(directory, "tests/a.test.ts", 'test("x", () => { expect(1).toBe(1); });\n');
  commit(directory);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  git(directory, "rm", "-q", "tests/a.test.ts");
  const facts = JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--json")) as { files: { path: string }[]; deletedTestFiles: { path: string }[] };
  assert.deepEqual(facts.files.map((file) => file.path), ["tests/a.test.ts"]);
  assert.equal(facts.deletedTestFiles.length, 1);
  const body = succeeds(directory, "pr", "body", "through", "001");
  assert.match(body, /tests\/a\.test\.ts/);
  assert.doesNotMatch(body, /agreement/);
});

test("cycle status: 途中のサイクルは /hikyaku:cycle から再開するよう案内する", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  assert.match(succeeds(directory, "cycle", "status", "001"), /再開: \/hikyaku:cycle 001-test/);
  // v4 の手順を始めたサイクルは、残さない文書が紛れても v3 の経路とは読まない（pr の報告が挙げる）
  write(directory, `${CYCLE}/tasklist.md`);
  assert.match(succeeds(directory, "cycle", "status", "001"), /再開: \/hikyaku:cycle 001-test/);
  const legacy = planned(t);
  write(legacy, `${CYCLE}/tasklist.md`);
  assert.match(succeeds(legacy, "cycle", "status", "001"), /v3 の経路で進行中[\s\S]*再開: （v3 までの経路/);
});

test("step hook stop: 通し実行は、サイクルを閉じたあとも PR を作るまで引き止める", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  design(directory);
  report(directory, "build", "done");
  report(directory, "candidates", "skipped", "--reason", "なし");
  const log = join(directory, CYCLE, "progress.jsonl");
  writeFileSync(log, readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.stringify({ ...(JSON.parse(line) as object), session: "s1" })).join("\n") + "\n");
  succeeds(directory, "cycle", "close", "001");
  const result = cliInput(directory, JSON.stringify({ session_id: "s1", cwd: directory }), {}, "step", "hook", "stop");
  assert.match(result.stdout, /block[\s\S]*through through/);
});

test("diff facts through: セキュリティ専任のレビューが要るかを、設計と差分と設定から判定する", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, DELTA, "# 設計差分\n");
  const security = () => (JSON.parse(succeeds(directory, "diff", "facts", "through", "001", "--json")) as { security: { required: boolean; signals: { title: string }[] } }).security;
  write(directory, "src/a.ts", "export const a = 2;\n");
  assert.deepEqual([security().required, security().signals], [false, []]);
  assert.match(succeeds(directory, "diff", "facts", "through", "001"), /当たる区分なし/);

  write(directory, "src/new.ts", "app.post('/x', h);\n");
  assert.equal(security().required, true, "未追跡のファイルも見る");
  assert.match(succeeds(directory, "diff", "facts", "through", "001"), /起動する（省かない）[\s\S]*src\/new\.ts:1/);
  rmSync(join(directory, "src/new.ts"));

  write(directory, `${CYCLE}/design/contracts.md`);
  assert.deepEqual(security().signals.map((signal) => signal.title), ["設計が外との境界に触れる"]);
  const config = join(directory, ".hikyaku.config");
  writeFileSync(config, `security_review = "off"\n${readFileSync(config, "utf8")}`);
  assert.equal(security().required, false);
  assert.match(succeeds(directory, "diff", "facts", "through", "001"), /off と設定.*見てほしいところ/);
});

// ---------------------------------------------------------------------------
// ビルドの段の並びと、ビルドの中では確かめられない基準（#196）

test("through: design の done の報告で、ビルドの段と、重なって直列にした組を示す。読めない「ビルド」の節は受け付けない", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, "src/api/users.ts", "x\n");
  write(directory, "src/ui/list.ts", "x\n");
  const done = (builds: string) => {
    write(directory, DELTA, `# 設計差分\n\n## ビルド\n\n${builds}\n## インターフェース\n\n- \`src/types.ts\` の \`User\`\n`);
    return cli(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts");
  };
  const serial = done("- B1: API（基準: US-1.1 / 依存: なし / 触る: src/**）\n- B2: 画面（基準: US-1.2 / 依存: なし / 触る: src/ui/**）\n");
  assert.equal(serial.status, 0, serial.stderr);
  assert.match(serial.stdout, /ビルドの段: B1 → B2（2 ビルド・2 段。段の中は並行）\n {2}B1 と B2 は触るファイルが重なりうるので、並行にせず順に進める（src\/\*\* と src\/ui\/\*\*）\n並行に進むビルドがありません。[^\n]*組み直すかは決めてよい/);
  const heavy = done("- B1: 骨組み（基準: なし / 依存: なし / 触る: src/types.ts）\n- B2: API（基準: なし / 依存: B1 / 触る: src/api/**）\n- B3: 画面（基準: なし / 依存: B1 / 触る: src/ui/**）\n- B4: 結合（基準: US-1.1, US-1.2 / 依存: B2, B3 / 触る: tests/e2e/**）\n");
  assert.match(heavy.stdout, /段の中は並行）\n {2}最後の B4 が、基準 2 件のうち 2 件を1体で受け持つ。[^\n]*骨組みが機能ごとのファイルに分ければ[^\n]*\n段を減らせるなら/, "基準が最後の1体に集まっていれば、機能ごとに並べる分け方を示す");
  const layered = done("- B1: 骨組み（基準: なし / 依存: なし / 触る: src/types.ts）\n- B2: API（基準: なし / 依存: B1 / 触る: src/api/**）\n- B3: 画面（基準: US-1.2 / 依存: B1 / 触る: src/ui/**）\n- B4: 結合（基準: US-1.1 / 依存: B2, B3 / 触る: tests/e2e/**）\n");
  assert.match(layered.stdout, /ビルドの段: B1 → B2 \+ B3 → B4（4 ビルド・3 段。段の中は並行）\n段を減らせるなら/);
  assert.equal(next(directory).step, "build");

  const broken = done("- B1: API（US-1.1 を満たす）\n");
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /design の完了の条件を満たしていません: design-delta\.md の「ビルド」の欄を読めません: US-1\.1 を満たす。欄は 基準・依存・触る・確かめる です/);
  assert.match(done("- B1: API（基準: US-1.1 / 依存: なし / 触る: src/**）\n").stderr, /どのビルドにも割り当てられていない基準があります: US-1\.2/, "割り当ての漏れも、G4 の前に分かる");
  write(directory, DELTA, "# 設計差分\n");
  assert.doesNotMatch(succeeds(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts"), /ビルドの段/, "ビルドが1つなら示さない");
});

test("through: ビルドの中では確かめられない基準は、いつ・誰が確かめるかをユーザーの答えが指していなければ G4 で尋ねる", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, QUESTIONS, `${answers(5)}\n### Q8: 出力の確かめ方\n**AI の答え**: リリースのあとでよい\n`);
  const delta = (line: string) => write(directory, DELTA, `# 設計差分\n\n## ビルドの中では確かめられない基準 （外部のサービスの実際の出力など）\n\n${line}\n`);
  delta("- US-1.2: 外部の翻訳サービスの実際の出力");
  const gate = design(directory);
  assert.equal(gate.step, "G4");
  assert.match(gate.approvalReason ?? "", /いつ・誰が確かめるかをユーザーに尋ねていない、ビルドの中では確かめられない基準/);
  assert.match(succeeds(directory, "gate", "brief", "G4", "through", "001"), /## ビルドの中では確かめられない基準（いつ・誰が確かめるかをユーザーが決める。同意が要る）\n\n- US-1\.2: 外部の翻訳サービスの実際の出力/);
  delta("- US-1.2: 外部の翻訳サービスの実際の出力（確かめる: リリースのあと。Q8）");
  assert.equal(design(directory).step, "G4", "AI の答えは、ユーザーが決めたことにならない");
  delta("- US-1.2: 外部の翻訳サービスの実際の出力（確かめる: リリースの前に、運用の担当が本番の鍵で。Q5）");
  assert.equal(design(directory).step, "build");
  delta("なし");
  assert.equal(design(directory).step, "build");
});

test("through: インターフェースの節は、コードブロックだけでも中身があると読む。確かめられない基準は、項目の先頭の番号だけを読む", (t) => {
  const directory = planned(t);
  start(directory);
  write(directory, QUESTIONS, answers(5));
  const builds = "## ビルド\n\n- B1: 骨組み（基準: なし / 依存: なし / 触る: src/types.ts）\n- B2: 画面（基準: US-1.1, US-1.2 / 依存: B1 / 触る: src/ui/**）\n";
  const done = (rest: string) => { write(directory, DELTA, `# 設計差分\n\n${builds}\n${rest}`); return cli(directory, "step", "report", "through", "design", "001", "--result", "done", "--peak", "200k", "--harm", "中", "--paths", "src/a.ts"); };
  for (const empty of ["", "## インターフェース\n\n（骨組みが作る形）\n", "## インターフェース\n\n### 型\n\n- なし\n"]) assert.match(done(empty).stderr, /受け入れ基準を持たないビルド（B1）の突き合わせ先がありません/, empty);
  for (const filled of ["## インターフェース\n```ts\nexport interface User { id: string }\n```\n", "## インターフェース （骨組みが作る形）\n\n### 型\n\n~~~\ntype A = 1\n~~~\n", "## インターフェース\n\n| 型 | 項目 |\n|---|---|\n| User | id |\n"]) assert.equal(done(filled).status, 0, filled);
  const made = done("## インターフェース\n\n- `User`\n\n## ビルドの中では確かめられない基準\n\n- US-1.2: 外部の出力（US-1.1 と同じ画面。確かめる: リリースの前に運用の担当が。Q5）\n");
  assert.equal(made.status, 0, made.stderr);
  commit(directory);
  assert.deepEqual((JSON.parse(succeeds(directory, "build", "input", "through", "001", "--tests", "t", "--json")) as { args: { unverifiable: string[] } }).args.unverifiable, ["US-1.2"], "説明の中で触れただけの US-1.1 は、未達から外さない");
});
