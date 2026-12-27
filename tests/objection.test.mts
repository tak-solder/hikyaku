/**
 * 異議（ledger object とゲートの承認の検査）と、記録する側の手順。
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  consentDecided,
  readLedger,
  unacceptedObjections,
  type DecideRecord,
  type Ledger,
  type LedgerItem,
  type OpenRecord,
} from "../scripts/lib/ledger.mts";
import { cli, snapshot, succeeds, temporaryDirectory, workspace, write } from "./helpers.mts";

const CYCLE = "docs/hikyaku/cycles/001-test";
const LEDGER = `${CYCLE}/decisions.jsonl`;
const ROOT = join(import.meta.dirname, "..");
const PATCH = "patch-202611-fix-typo";

// ---------------------------------------------------------------------------
// unacceptedObjections（単体）

function open(id: string, overrides: Partial<OpenRecord> = {}): OpenRecord {
  return {
    record: "open", at: "2026-11-16T00:00:00.000Z", id, unit: "through", step: "G4",
    type: "objection", summary: "s", when: "now", who: "user", harm: "高", premises: ["app.data"], ...overrides,
  };
}

function decide(id: string, overrides: Partial<DecideRecord> = {}): DecideRecord {
  return { record: "decide", at: "2026-11-16T01:00:00.000Z", id, unit: "through", decision: "consented", by: "user", input: "進める", ...overrides };
}

function ledgerOf(...items: [OpenRecord, DecideRecord[]][]): Ledger {
  return {
    items: items.map(([o, ds]): LedgerItem => ({ open: o, decisions: ds, latest: ds[ds.length - 1] })),
    orphans: [],
  };
}

const ids = (items: LedgerItem[]) => items.map((item) => item.open.id);

test("unacceptedObjections: 決定の無い高の異議は止め、accepts 付きのユーザーの consented で片づく", () => {
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), []]), "through", "G4")), ["a"]);
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a", { accepts: "ログに残ることを受け入れる" })]]), "through", "G4")), []);
  // accepts が無い・空白だけ
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a")]]), "through", "G4")), ["a"]);
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a", { accepts: "  " })]]), "through", "G4")), ["a"]);
  // 前提は記録するときに求める。前提の無い既存の事項でも、受け入れで片づけられる
  const bare = open("a");
  delete bare.premises;
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([bare, [decide("a", { accepts: "受け入れる" })]]), "through", "G4")), []);
});

test("unacceptedObjections: ユーザー以外の決定では片づかず、最新の決定で判定する", () => {
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a", { by: "ai:through", accepts: "受け入れる" })]]), "through", "G4")), ["a"]);
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a", { by: "ai:through", decision: "decided" })]]), "through", "G4")), ["a"]);
  const later = decide("a", { at: "2026-11-16T02:00:00.000Z" });
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a", { accepts: "受け入れる" }), later]]), "through", "G4")), ["a"]);
});

test("unacceptedObjections: ユーザーが選択を改めた decided で片づく（解釈）", () => {
  assert.deepEqual(ids(unacceptedObjections(ledgerOf([open("a"), [decide("a", { decision: "decided" })]]), "through", "G4")), []);
});

test("consentDecided: ユーザーの consented / decided / resolved を決定として数え、高の異議は受け入れの言葉の無い consented を数えない", () => {
  const judged = (o: OpenRecord, ...ds: DecideRecord[]) => consentDecided({ open: o, decisions: ds, latest: ds[ds.length - 1] });
  const question = open("q", { type: "question", harm: undefined, premises: undefined });
  assert.equal(judged(question), false);
  for (const decision of ["consented", "decided", "resolved"] as const) assert.equal(judged(question, decide("q", { decision })), true, decision);
  assert.equal(judged(question, decide("q", { decision: "rejected" })), false, "rejected は数えない");
  assert.equal(judged(question, decide("q"), decide("q", { decision: "rejected", at: "2026-11-16T02:00:00.000Z" })), false, "最新の決定で判定する");
  assert.equal(judged(question, decide("q", { by: "ai:through" })), false, "以前の記録の AI の決定は、ユーザーの決定でない");
  const high = open("h");
  assert.equal(judged(high, decide("h")), false);
  assert.equal(judged(high, decide("h", { accepts: "  " })), false);
  assert.equal(judged(high, decide("h", { accepts: "古いデータが返ることを受け入れる" })), true);
  assert.equal(judged(high, decide("h", { decision: "decided" })), true);
  assert.equal(judged(high, decide("h", { decision: "resolved" })), true, "作り直したあとの resolved");
  assert.equal(judged(open("m", { harm: "中" }), decide("m")), true);
});

test("unacceptedObjections: 中の異議・別のステップ・別の作業単位・objection 以外は数えず、上限を超える中は数える", () => {
  const ledger = ledgerOf(
    [open("mid", { harm: "中" }), []],
    [open("step", { step: "design" }), []],
    [open("unit", { unit: PATCH }), []],
    [open("risk", { type: "risk" }), []],
    [open("ceiling", { harm: "中", exceedsCeiling: true }), []],
  );
  assert.deepEqual(ids(unacceptedObjections(ledger, "through", "G4")), ["ceiling"]);
  assert.deepEqual(ids(unacceptedObjections(ledger, PATCH, "G4")), ["unit"]);
});

test("readLedger: basis の無い既存の open も読め、basis があれば読める", (t) => {
  const directory = temporaryDirectory(t);
  writeFileSync(
    join(directory, "decisions.jsonl"),
    `${JSON.stringify(open("through.1-aaaa"))}\n${JSON.stringify(open("through.2-aaaa", { basis: '[app] data = "personal"' }))}\n`,
  );
  const ledger = readLedger(directory);
  assert.equal(ledger.items.length, 2);
  assert.equal(ledger.items[1]?.open.basis, '[app] data = "personal"');
});

// ---------------------------------------------------------------------------
// CLI

interface Directive {
  kind: string;
  step?: string;
  approval?: string;
  revise?: string;
  args?: Record<string, unknown>;
  objection?: { guide: string[]; pointers: string[]; command: string };
}

const STORIES = "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n";

function next(directory: string): Directive {
  return (JSON.parse(succeeds(directory, "step", "next", "through", "001", "--json")) as { directive: Directive }).directive;
}

function report(directory: string, step: string, ...extra: string[]): Directive {
  const result = cli(directory, "step", "report", "through", step, "001", ...extra, "--json");
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { directive: Directive }).directive;
}

/** 企画を終えて、要件の合意（G1。同意のゲート）を提示しているサイクル */
function atG1(t: TestContext): string {
  const directory = workspace(t, true);
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  assert.equal(report(directory, "stories", "--result", "done").step, "G1");
  return directory;
}

function jsonl(directory: string, path: string): Record<string, unknown>[] {
  return readFileSync(join(directory, path), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

const OBJECT = ["ledger", "object", "through", "001", "--summary", "ログに個人データを残す", "--basis", '[app] data = "personal"', "--loses", "ログからの漏えいを防げない"];
const APPROVE = ["step", "report", "through", "G1", "001", "--result", "approved", "--input", "OK"];

function openId(directory: string, ...args: string[]): string {
  return (JSON.parse(succeeds(directory, "ledger", "open", ...args, "--json")) as { record: OpenRecord }).record.id;
}

/**
 * 決定の無い異議を、記録の形で置く（ledger object は決定と対でしか書かない。中断した回や以前の版の記録に残る形）。
 * step は現在のステップ
 */
function pendingObjection(directory: string, harm: "高" | "中", summary: string): string {
  const step = (JSON.parse(succeeds(directory, "step", "next", "through", "001", "--json")) as { directive: { step: string } }).directive.step;
  const id = `through.${90 + Math.floor(Math.random() * 9)}-${Math.random().toString(16).slice(2, 6).padEnd(4, "0")}`;
  const record = open(id, { at: new Date().toISOString(), step, harm, summary });
  writeFileSync(join(directory, LEDGER), `${JSON.stringify(record)}\n`, { flag: "a" });
  return id;
}

test("ledger object: 異議と決定を同じ作業単位に対で書き、step は現在のステップ。中は --accepts・--premises が要らない", (t) => {
  const directory = atG1(t);
  succeeds(directory, ...OBJECT, "--harm", "中", "--decision", "consented", "--input", "そのままでよい");
  const [o, d] = jsonl(directory, LEDGER);
  assert.deepEqual(
    [o?.["record"], o?.["type"], o?.["when"], o?.["who"], o?.["step"], o?.["basis"], o?.["loses"], o?.["harm"]],
    ["open", "objection", "now", "user", "G1", '[app] data = "personal"', "ログからの漏えいを防げない", "中"],
  );
  assert.deepEqual([d?.["record"], d?.["id"], d?.["decision"], d?.["by"], d?.["input"]], ["decide", o?.["id"], "consented", "user", "そのままでよい"]);
  // ledger list で追える（US-1.5・US-1.6）
  assert.match(succeeds(directory, "ledger", "list", "001", "--all"), /ログに個人データを残す: そのままでよい/);
});

test("ledger object: 害が高で consented なら --accepts・--premises が必須で、そろえば前提と結び付けて残る", (t) => {
  const directory = atG1(t);
  const before = snapshot(directory);
  for (const extra of [
    ["--premises", "app.data"],
    ["--premises", "app.data", "--accepts", "  "],
    ["--accepts", "ログに残ることを受け入れる"],
  ]) {
    const result = cli(directory, ...OBJECT, "--harm", "高", "--decision", "consented", "--input", "進める", ...extra);
    assert.equal(result.status, 1, extra.join(" "));
  }
  assert.deepEqual(snapshot(directory), before);
  succeeds(directory, ...OBJECT, "--harm", "高", "--decision", "consented", "--input", "進める", "--accepts", "ログに残ることを受け入れる", "--premises", "app.data,area:billing");
  const [o, d] = jsonl(directory, LEDGER);
  assert.deepEqual(o?.["premises"], ["app.data", "area:billing"]);
  assert.equal(d?.["accepts"], "ログに残ることを受け入れる");
});

test("ledger object: 害が高で decided でも、ユーザーの言葉（--input）が無ければ拒否する", (t) => {
  const directory = atG1(t);
  const before = snapshot(directory);
  assert.equal(cli(directory, ...OBJECT, "--harm", "高", "--decision", "decided", "--premises", "app.data").status, 1);
  assert.equal(cli(directory, ...OBJECT, "--harm", "高", "--decision", "decided", "--premises", "app.data", "--input", "  ").status, 1);
  assert.deepEqual(snapshot(directory), before);
});

test("ledger object: 害が高でも decided なら --accepts を求めない（解釈）", (t) => {
  const directory = atG1(t);
  succeeds(directory, ...OBJECT, "--harm", "高", "--decision", "decided", "--input", "ログに残さない方式に改める");
  assert.equal(jsonl(directory, LEDGER).length, 2);
});

test("ledger object: 語彙外・必須の欠落を拒否し、--dry-run は書かない", (t) => {
  const directory = atG1(t);
  const before = snapshot(directory);
  assert.equal(cli(directory, ...OBJECT, "--harm", "低", "--decision", "consented", "--input", "x").status, 1);
  assert.equal(cli(directory, ...OBJECT, "--harm", "中", "--decision", "rejected", "--input", "x").status, 1);
  assert.equal(cli(directory, ...OBJECT, "--harm", "中", "--decision", "consented", "--input", "x", "--ask", "G8").status, 1, "いまは無いゲート");
  assert.equal(cli(directory, "ledger", "object", "through", "001", "--summary", "s", "--loses", "l", "--harm", "中", "--decision", "consented", "--input", "x").status, 1, "--basis が無い");
  succeeds(directory, ...OBJECT, "--harm", "中", "--decision", "consented", "--input", "x", "--dry-run");
  assert.deepEqual(snapshot(directory), before);
});

test("step report: 高の異議が片づくまでゲートの approved を拒否し、consented + accepts で受け付ける", (t) => {
  const directory = atG1(t);
  const id = pendingObjection(directory, "高", "s");
  const refused = cli(directory, ...APPROVE);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`害が高の異議が片づいていません（${id}）`));
  assert.match(refused.stderr, /ledger decide through <ID> 001-test --decision consented --by user/);
  // 受け入れの言葉の無い決定では片づかない
  succeeds(directory, "ledger", "decide", "through", id, "001", "--decision", "consented", "--by", "user", "--input", "進める");
  assert.equal(cli(directory, ...APPROVE).status, 1);
  // 差し戻しは受け付ける
  assert.equal(report(directory, "G1", "--result", "rejected", "--input", "直して").revise, "直して");
  succeeds(directory, "ledger", "decide", "through", id, "001", "--decision", "consented", "--by", "user", "--input", "進める", "--accepts", "受け入れる");
  assert.equal(report(directory, "G1", "--result", "approved", "--input", "OK").step, "design");
});

test("step report: decided（解釈）・中・別のステップの異議はゲートを止めない", (t) => {
  const directory = workspace(t, true);
  // stories の最中に記録した高の異議は G1 を止めない
  pendingObjection(directory, "高", "別のステップ");
  assert.equal(jsonl(directory, LEDGER)[0]?.["step"], "stories");
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  report(directory, "stories", "--result", "done");
  pendingObjection(directory, "中", "中");
  succeeds(directory, ...OBJECT, "--harm", "高", "--decision", "decided", "--input", "改める");
  assert.equal(report(directory, "G1", "--result", "approved", "--input", "OK").step, "design");
});

test("step report: 以前の作業単位の記録が壊れていたら、ゲートの approved を拒否する（記録を直すまで、ほかのコマンドも読めない）", (t) => {
  const directory = atG1(t);
  write(directory, `${CYCLE}/planning/decisions.jsonl`, '{"record":"open",\n');
  const broken = cli(directory, ...APPROVE);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /未決事項の記録を読めず、害が高の異議が片づいたかを確かめられません/);
  assert.equal(next(directory).step, "G1", "承認は記録されていない");
  rmSync(join(directory, CYCLE, "planning", "decisions.jsonl"));
  assert.equal(report(directory, "G1", "--result", "approved", "--input", "OK").step, "design");
});

test("step report: この単位の記録が壊れていたら、ゲートの approved を拒否する（安全側）", (t) => {
  const directory = atG1(t);
  write(directory, LEDGER, '{"record":"open",\n');
  const refused = cli(directory, ...APPROVE);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /G1 の承認を受け付けません: 未決事項の記録を読めず、害が高の異議が片づいたかを確かめられません/);
  assert.equal(next(directory).step, "G1", "承認は記録されていない");
});

test("directive: サイクルの gate に異議の指示とポインタが載り、run には載らない", (t) => {
  const directory = workspace(t, true);
  assert.equal(next(directory).objection, undefined, "stories（run）には載らない");
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  const g1 = report(directory, "stories", "--result", "done");
  assert.deepEqual([g1.kind, g1.step, g1.approval], ["gate", "G1", "consent"]);
  const objection = g1.objection;
  assert.ok(objection !== undefined);
  const guide = objection.guide.join("\n");
  assert.match(guide, /好みの違い/);
  assert.match(guide, /唱えない/);
  assert.match(guide, /根拠/);
  assert.match(guide, /失うもの/);
  assert.match(guide, /中は指摘にとどめ/);
  assert.match(guide, /高は、ユーザーが何を受け入れるかを自分の言葉で書くまで承認を報告しない/);
  const pointers = objection.pointers.join("\n");
  assert.match(pointers, /config 001-test/);
  assert.match(pointers, /ledger list 001-test/);
  assert.match(objection.command, /ledger object through 001-test --summary/);
  const text = succeeds(directory, "step", "next", "through", "001");
  assert.match(text, /^異議:/m);
  assert.match(text, /照合に使える宣言・記録/);
  // 承認して run に進むと載らない
  assert.equal(report(directory, "G1", "--result", "approved", "--input", "OK").objection, undefined);
});

test("directive: 登録して実在する decisions・constraints だけをポインタに載せる", (t) => {
  const directory = atG1(t);
  const guidePath = join(directory, "docs/hikyaku/document-guide.md");
  const guide = readFileSync(guidePath, "utf8");
  const pointers = () => next(directory).objection?.pointers.join("\n") ?? "";
  // init の既定はどれも未作成
  assert.doesNotMatch(pointers(), /decisions: |constraints: /);
  // decisions を hikyaku 管理で登録し、constraints は未作成、overview は対象外のまま
  writeFileSync(
    guidePath,
    guide
      .replace(/^\| decisions .*$/m, "| decisions | hikyaku | `docs/decisions/` | ADR |")
      .replace(/^\| overview .*$/m, "| overview | 対象外 | — | 持たない |"),
  );
  assert.match(pointers(), /decisions: docs\/decisions\//);
  assert.doesNotMatch(pointers(), /constraints: |overview/);
});

test("directive: 節を指して登録した constraints は、アンカーを落とさずにポインタに載せる", (t) => {
  const directory = atG1(t);
  const guidePath = join(directory, "docs/hikyaku/document-guide.md");
  writeFileSync(join(directory, "docs/constraints.md"), "# 制約\n\n## 制約\n\n- 例\n");
  writeFileSync(
    guidePath,
    readFileSync(guidePath, "utf8").replace(/^\| constraints .*$/m, "| constraints | repo | `docs/constraints.md#制約` | 制約 |"),
  );
  assert.match(next(directory).objection?.pointers.join("\n") ?? "", /constraints: docs\/constraints\.md#制約/);
});

test("directive: サイクルに属さない patch の P1 には異議の指示が載らない（解釈）", (t) => {
  const directory = workspace(t);
  const resolved = JSON.parse(succeeds(directory, "patch", "start", "fix-typo", "--keep-branch", "--dry-run", "--json")) as { phase: string; unitDirectory: string };
  write(directory, `.tmp/hikyaku-pr-${resolved.phase}.md`, "- [ ] P-1.1: x\n");
  const step = (id: string, ...extra: string[]) => {
    const result = cli(directory, "step", "report", resolved.phase, id, "--result", "done", ...extra, "--json");
    assert.equal(result.status, 0, result.stderr);
    return (JSON.parse(result.stdout) as { directive: Directive }).directive;
  };
  const p1 = step("scope", "--peak", "100k");
  assert.equal(p1.step, "P1");
  assert.equal(p1.objection, undefined);
});

// ---------------------------------------------------------------------------
// 記録する側

test("記録する側: run の最中とゲートの提示中に記録すると、その単位とそのステップに入る", (t) => {
  const directory = workspace(t, true);
  openId(directory, "through", "001", "--type", "question", "--who", "user", "--when", "gate:G10", "--summary", "あとで決める");
  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  report(directory, "stories", "--result", "done");
  openId(directory, "through", "001", "--type", "question", "--who", "user", "--when", "now", "--summary", "合意の前に決める");
  report(directory, "G1", "--result", "approved", "--input", "OK");
  openId(directory, "through", "001", "--when", "merge", "--summary", "確度: 要確認");
  // G1 の承認そのもの（step report が写す consent の事項）は除く
  const items = jsonl(directory, LEDGER).filter((line) => line["record"] === "open" && line["type"] !== "consent");
  assert.deepEqual(items.map((item) => [item["unit"], item["step"], item["when"]]), [
    ["through", "stories", "gate:G10@through"],
    ["through", "G1", "now"],
    ["through", "design", "merge@through"],
  ]);
});

test("記録する側: サイクルの手順書が ledger open・ledger decide・ledger list を呼ぶ", () => {
  const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
  assert.match(read("skills/cycle/SKILL.md"), /ledger open through C --type question --who user --when/);
  assert.match(read("skills/cycle/SKILL.md"), /ledger list C --all/);
  assert.match(read("skills/cycle/references/close.md"), /ledger decide through <ID> C .*--by user --input/);
});
