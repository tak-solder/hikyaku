import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendJsonl, parseJsonl, readJsonl } from "../scripts/lib/jsonl.mts";
import {
  assertDecider,
  decideItem,
  formatWhen,
  nextItemId,
  noticeLines,
  openItem,
  parsePremise,
  parsePremises,
  parseWhen,
  parseWho,
  readLedger,
  summarize,
  timingOf,
  whoLabel,
  type CycleTimeline,
  type DecideRecord,
  type LedgerItem,
  type OpenRecord,
  type RefContext,
} from "../scripts/lib/ledger.mts";
import type { ProgressEvent } from "../scripts/lib/progress.mts";
import { cli, cliInput, snapshot, succeeds, temporaryDirectory, workspace, write } from "./helpers.mts";

// ---------------------------------------------------------------------------
// jsonl

const isAny = (value: unknown): value is { record: string } =>
  typeof value === "object" && value !== null && ((value as { record?: unknown }).record === "open" || (value as { record?: unknown }).record === "decide");
const LABELS = { writer: "w。", shape: "記録" };

test("parseJsonl: 空行を読み飛ばし、壊れた行・形の合わない行は行番号つきでエラー", () => {
  assert.equal(parseJsonl('{"record":"open"}\n\n{"record":"decide"}\n', "x.jsonl", isAny, LABELS).length, 2);
  assert.throws(() => parseJsonl('{"record":"open"}\n{"record":"open",\n', "x.jsonl", isAny, LABELS), /x\.jsonl:2 を JSON として読めません/);
  assert.throws(() => parseJsonl('{"record":"open"}\n{"record":"bogus"}\n', "x.jsonl", isAny, LABELS), /x\.jsonl:2 は記録の形をしていません/);
});

test("readJsonl / appendJsonl: 無ければ空、追記でディレクトリを作る", (t) => {
  const path = join(temporaryDirectory(t), "through", "decisions.jsonl");
  assert.deepEqual(readJsonl(path, isAny, LABELS), []);
  appendJsonl(path, { record: "open" });
  assert.equal(readJsonl(path, isAny, LABELS).length, 1);
});

// ---------------------------------------------------------------------------
// いつ・誰が・前提

const PATCH = "patch-202611-fix-typo";

function refs(t: TestContext, opening = "through"): RefContext {
  const cycleDirectory = temporaryDirectory(t);
  mkdirSync(join(cycleDirectory, "patches", "202611", "fix-typo"), { recursive: true });
  return { cycleDirectory, opening };
}

test("parseWhen: 語彙の5種を受け付け、@unit を補って保存する", (t) => {
  const ctx = refs(t);
  assert.deepEqual(parseWhen("now", ctx), { kind: "now" });
  assert.deepEqual(parseWhen("phase:through", ctx), { kind: "phase", phase: "through" });
  assert.deepEqual(parseWhen("gate:G4", ctx), { kind: "gate", gate: "G4", unit: "through" });
  assert.deepEqual(parseWhen("merge", ctx), { kind: "merge", unit: "through" });
  assert.deepEqual(parseWhen("close", ctx), { kind: "close" });
  assert.equal(formatWhen(parseWhen("gate:G1", ctx)), "gate:G1@through");
  assert.equal(formatWhen(parseWhen("gate:G10", ctx)), "gate:G10@through");
  assert.equal(formatWhen(parseWhen("merge@through", ctx)), "merge@through");
  // patch で記録する事項: サイクルのゲートは through を、patch のゲートと merge は記録する単位を補う
  const patch = { ...ctx, opening: PATCH };
  assert.equal(formatWhen(parseWhen("gate:G10", patch)), "gate:G10@through");
  assert.equal(formatWhen(parseWhen("gate:P1", patch)), `gate:P1@${PATCH}`);
  assert.equal(formatWhen(parseWhen("merge", patch)), `merge@${PATCH}`);
});

test("parseWhen: 語彙外・存在しないゲート・存在しない参照先・担わない単位を拒否する", (t) => {
  const ctx = refs(t);
  for (const raw of ["2026-12-01", "来週", "after:through", "", "gate:G9", "gate:", "gate:G3", "gate:G8", "gate:G6", "phase:plan", "phase:architect",
    "phase:build-01", "phase:close", "merge@build-01", "merge@close", "merge@patch-202611-other", "gate:G4@patch-202611-fix-typo", "gate:P1",
    "gate:P1@through", "gate:G1@architect", "phase:create", "phase:init", "merge@init"]) {
    assert.throws(() => parseWhen(raw, ctx), Error, raw);
  }
  assert.equal(formatWhen(parseWhen(`merge@${PATCH}`, ctx)), `merge@${PATCH}`);
  assert.equal(formatWhen(parseWhen(`phase:${PATCH}`, ctx)), `phase:${PATCH}`);
  assert.equal(formatWhen(parseWhen(`gate:P1@${PATCH}`, ctx)), `gate:P1@${PATCH}`);
  assert.equal(formatWhen(parseWhen("gate:G4@through", ctx)), "gate:G4@through");
});

test("parseWho / whoLabel: user と ai:<フェーズ> を受け付け、語彙外とフェーズでない ai を拒否する", () => {
  assert.equal(parseWho("user"), "user");
  assert.equal(whoLabel(parseWho("ai:through")), "AI（through）");
  assert.equal(parseWho(` ai:${PATCH} `), `ai:${PATCH}`);
  assert.throws(() => parseWho("supervisor"), Error, "廃止した監督は、読むだけで書けない");
  assert.equal(whoLabel("supervisor"), "監督（廃止）");
  assert.equal(whoLabel("user"), "ユーザー");
  assert.equal(whoLabel("ai:build-03"), "AI（build-03）", "以前の記録の who も読める");
  for (const raw of ["human", "ai", "ai:", "ai:reviewer", "conductor", "ai:plan", "ai:architect", "ai:build-03", "ai:close"]) {
    assert.throws(() => parseWho(raw), Error, raw);
  }
});

test("parsePremise / parsePremises: 書式の8種だけを受け付ける", () => {
  for (const raw of ["app.exposure", "app.data", "app.impact", "app.merge_gate", "area:billing", "constraints#no-external-send",
    "adr:20261116-pending-items-ledger.md", "assumption:外部公開はしない"]) {
    assert.doesNotThrow(() => parsePremise(raw), raw);
  }
  for (const raw of ["app.owner", "area:", "constraints", "docs/foo.md", "assumption:"]) assert.throws(() => parsePremise(raw), Error, raw);
  assert.deepEqual(parsePremises("app.exposure,adr:20261116-pending-items-ledger.md"), ["app.exposure", "adr:20261116-pending-items-ledger.md"]);
  assert.throws(() => parsePremises("app.exposure,app.bogus"));
  assert.throws(() => parsePremises("assumption:社内向け,外部は無い"));
});

test("assertDecider: who=user はユーザーだけ（答えが必須）、ほかは同じ種類かユーザー", () => {
  const user = { id: "x.1", who: "user" as const };
  assert.throws(() => assertDecider(user, "ai:through", "OK"), (error: Error & { hint?: string }) =>
    /AI（through） は決められません/.test(error.message) && /付け替える手順はありません/.test(error.hint ?? ""));
  assert.throws(() => assertDecider(user, "ai:through", undefined));
  assert.throws(() => assertDecider(user, "user", undefined), /--input/);
  assert.doesNotThrow(() => assertDecider(user, "user", "その方針で進めて"));
  const ai = { id: "x.2", who: `ai:${PATCH}` as const };
  assert.doesNotThrow(() => assertDecider(ai, `ai:${PATCH}`, undefined));
  assert.doesNotThrow(() => assertDecider(ai, "user", "OK"));
  assert.throws(() => assertDecider(ai, "ai:through", undefined), /AI（through） は決められません/);
});

// ---------------------------------------------------------------------------
// 読み書きと導出

function opened(id: string, unit: string, overrides: Partial<OpenRecord> = {}): OpenRecord {
  return { record: "open", at: "2026-11-16T10:00:00Z", id, unit, type: "question", summary: `事項 ${id}`, when: "now", who: "user", ...overrides };
}

function decided(id: string, unit: string, at: string, decision: DecideRecord["decision"]): DecideRecord {
  return { record: "decide", at, id, unit, decision, by: "user", input: "OK" };
}

const PATCH_LEDGER = join("patches", "202611", "fix-typo", "decisions.jsonl");

test("openItem / decideItem: 決定は決めた単位に書き、事項のファイルは変えない。同じ ID の2回目の open は拒否", (t) => {
  const dir = temporaryDirectory(t);
  openItem(dir, opened(`${PATCH}.1`, PATCH), readLedger(dir));
  const before = readFileSync(join(dir, PATCH_LEDGER), "utf8");
  decideItem(dir, decided(`${PATCH}.1`, "through", "2026-11-16T11:00:00Z", "decided"), readLedger(dir));
  assert.equal(readFileSync(join(dir, PATCH_LEDGER), "utf8"), before);
  assert.equal(readFileSync(join(dir, "decisions.jsonl"), "utf8").trim().split("\n").length, 1, "through の記録はサイクルの直下");
  assert.throws(() => openItem(dir, opened(`${PATCH}.1`, PATCH, { who: `ai:${PATCH}` }), readLedger(dir)), /すでに記録/);
  assert.equal(readFileSync(join(dir, PATCH_LEDGER), "utf8"), before);
  assert.throws(() => decideItem(dir, { ...decided(`${PATCH}.1`, "through", "2026-11-16T12:00:00Z", "decided"), by: "ai:through" }, readLedger(dir)));
  // 以前の作業単位（plan・build-NN など）には書けない
  assert.throws(() => openItem(dir, opened("build-02.1", "build-02"), readLedger(dir)), /作業単位のディレクトリが分かりません/);
});

test("nextItemId: 連番に乱数を添え、同じツリーから2つのブランチが採番しても重ならない", (t) => {
  const dir = temporaryDirectory(t);
  appendJsonl(join(dir, "decisions.jsonl"), opened("through.3-0a0b", "through"));
  const ledger = readLedger(dir);
  const ids = new Set(Array.from({ length: 20 }, () => nextItemId(ledger, "through")));
  for (const id of ids) assert.match(id, /^through\.4-[0-9a-f]{4}$/);
  assert.ok(ids.size > 1);
  assert.match(nextItemId(ledger, PATCH), /^patch-202611-fix-typo\.1-[0-9a-f]{4}$/, "連番は作業単位ごと");
});

test("readLedger: 全単位（以前の planning・design・build-NN も）を読み ID で結び、最新は at 順（同時刻は読み順で後のもの）", (t) => {
  const dir = temporaryDirectory(t);
  appendJsonl(join(dir, "decisions.jsonl"), opened("through.1", "through"));
  appendJsonl(join(dir, "planning", "decisions.jsonl"), opened("plan.1", "plan"));
  appendJsonl(join(dir, "design", "decisions.jsonl"), opened("architect.1", "architect"));
  appendJsonl(join(dir, PATCH_LEDGER), opened(`${PATCH}.1`, PATCH));
  appendJsonl(join(dir, "design", "decisions.jsonl"), decided("architect.1", "architect", "2026-11-16T09:00:00Z", "decided"));
  appendJsonl(join(dir, "design", "decisions.jsonl"), decided("architect.1", "architect", "2026-11-16T10:00:00Z", "rejected"));
  appendJsonl(join(dir, "build-01", "decisions.jsonl"), decided("architect.1", "build-01", "2026-11-16T11:00:00Z", "resolved"));
  appendJsonl(join(dir, "build-01", "decisions.jsonl"), decided("plan.1", "build-01", "2026-11-16T10:00:00Z", "decided"));
  appendJsonl(join(dir, "design", "decisions.jsonl"), decided("plan.1", "architect", "2026-11-16T10:00:00Z", "rejected"));
  appendJsonl(join(dir, PATCH_LEDGER), decided("through.1", PATCH, "2026-11-16T10:00:00Z", "rejected"));
  appendJsonl(join(dir, "decisions.jsonl"), decided("through.1", "through", "2026-11-16T10:00:00Z", "decided"));
  appendJsonl(join(dir, "build-02", "decisions.jsonl"), decided("missing.1", "build-02", "2026-11-16T10:00:00Z", "decided"));
  const ledger = readLedger(dir);
  assert.deepEqual(ledger.items.map((item) => item.open.id).sort(), ["architect.1", `${PATCH}.1`, "plan.1", "through.1"]);
  const item = (id: string): LedgerItem => ledger.items.find((entry) => entry.open.id === id) as LedgerItem;
  assert.equal(item("architect.1").latest?.decision, "resolved");
  assert.equal(item("plan.1").latest?.unit, "build-01", "同時刻は読み順（design → build-01）で後のもの");
  assert.equal(item("through.1").latest?.unit, PATCH, "同時刻は読み順（サイクルの直下 → patch）で後のもの");
  assert.equal(item("through.1").decisions.length, 2);
  assert.equal(item(`${PATCH}.1`).latest, undefined);
  assert.equal(ledger.orphans.length, 1);
  assert.equal("status" in item("through.1").open, false);
});

test("summarize: rejected が最新なら未解決の退け、resolved で消え、未決だけが open に入る", (t) => {
  const dir = temporaryDirectory(t);
  const path = join(dir, "decisions.jsonl");
  appendJsonl(path, opened("through.1", "through"));
  appendJsonl(path, opened("through.2", "through"));
  appendJsonl(path, opened("through.3", "through", { when: "close" }));
  appendJsonl(path, decided("through.1", "through", "2026-11-16T11:00:00Z", "rejected"));
  appendJsonl(path, decided("through.2", "through", "2026-11-16T11:00:00Z", "rejected"));
  appendJsonl(path, decided("through.2", "through", "2026-11-16T12:00:00Z", "resolved"));
  const summary = summarize(readLedger(dir), timeline({}));
  assert.deepEqual(summary.rejected.map((item) => item.open.id), ["through.1"]);
  assert.deepEqual(summary.open.map((item) => item.open.id), ["through.3"]);
  assert.deepEqual(summary.due, []);
});

// ---------------------------------------------------------------------------
// 期限

const AT = "2026-11-16T10:00:00Z";

function ev(at: string, skill: string, step: string, result: ProgressEvent["result"] = "done"): ProgressEvent {
  return { at: `2026-11-16T${at}:00Z`, skill, step, result };
}

function timeline(
  events: Record<string, ProgressEvent[]>,
  options: { active?: boolean; current?: Record<string, string | null> } = {},
): CycleTimeline {
  return {
    active: options.active ?? true,
    events: new Map(Object.entries(events)),
    current: new Map(Object.entries(options.current ?? {})),
    merged: undefined,
  };
}

function timing(when: string, line: CycleTimeline, unit = "through"): string {
  return timingOf({ open: opened(`${unit}.1`, unit, { when, at: AT }), decisions: [], latest: undefined }, line);
}

test("timingOf: now は来たまま過ぎない", () => {
  assert.equal(timing("now", timeline({ through: [ev("11:00", "through", "design")] })), "due");
  assert.equal(timing("now", timeline({}, { active: false })), "due");
});

test("timingOf: phase の来た・過ぎた", () => {
  // patch で記録した phase:through
  assert.equal(timing("phase:through", timeline({ through: [ev("10:10", "through", "stories")] }), PATCH), "due");
  assert.equal(timing("phase:through", timeline({ through: [ev("09:50", "through", "stories")] }), PATCH), "pending", "事項より前の記録では来ない");
  assert.equal(timing("phase:through", timeline({}), PATCH), "pending");
  // 進行中のフェーズは、記録の後の報告を待たずに来た
  assert.equal(timing("phase:through", timeline({ through: [] }, { current: { through: "design" } }), PATCH), "due");
  // 記録した時点でフェーズが終わっていたら過ぎた
  assert.equal(timing("phase:through", timeline({ through: [ev("09:00", "through", "publish")] }, { current: { through: null } }), PATCH), "overdue");
  assert.equal(timing(`phase:${PATCH}`, timeline({ [PATCH]: [ev("11:00", "patch", "scope"), ev("12:00", "patch", "publish")] })), "due");
  assert.equal(timing(`phase:${PATCH}`, timeline({ through: [ev("11:00", "through", "design")] })), "pending", "ほかの単位の記録では来ない");
});

test("timingOf: close は、永続化の段（candidates から後ろ）に入って来て、サイクルが active でなくなって過ぎた", () => {
  assert.equal(timing("close", timeline({})), "pending");
  assert.equal(timing("close", timeline({ through: [] }, { current: { through: "build" } })), "pending");
  assert.equal(timing("close", timeline({ through: [] }, { current: { through: "candidates" } })), "due");
  assert.equal(timing("close", timeline({ through: [ev("11:00", "through", "candidates")] }, { current: { through: "G10" } })), "due");
  assert.equal(timing("close", timeline({ through: [ev("11:00", "through", "pr")] }, { current: { through: "publish" } })), "due");
  assert.equal(timing("phase:close", timeline({ through: [] }, { current: { through: "candidates" } })), "due");
  assert.equal(timing("close", timeline({}, { active: false })), "overdue");
});

test("timingOf: gate は現在地か記録で来て、承認で過ぎ、前の回の承認は数えない", () => {
  assert.equal(timing("gate:G4@through", timeline({ through: [] }, { current: { through: "G4" } })), "due");
  assert.equal(timing("gate:G4@through", timeline({ through: [] }, { current: { through: "design" } })), "pending");
  assert.equal(timing("gate:G4@through", timeline({ through: [ev("11:00", "through", "G4", "rejected")] })), "due");
  assert.equal(timing("gate:G4@through", timeline({ through: [ev("11:00", "through", "G4", "approved")] })), "overdue");
  assert.equal(timing("gate:G4@through", timeline({ through: [ev("09:00", "through", "G4", "approved")] }, { current: { through: "G4" } })), "due", "事項より前の承認は数えない");
  // 近似の現在地: stories まで終えたら次は G1
  assert.equal(timing("gate:G1@through", timeline({ through: [ev("09:00", "through", "stories")] })), "due");
  assert.equal(timing("gate:G1@through", timeline({})), "pending");
  // step restart で回し直した回: 前の回の G4 の承認でも、前の回の位置でも過ぎない
  const again = [ev("09:00", "through", "G4", "approved"), ev("09:30", "through", "pr"), ev("11:00", "through", "*", "restart"), ev("11:30", "through", "stories")];
  const item = { open: opened("through.1", "through", { when: "gate:G4@through", at: "2026-11-16T12:00:00Z" }), decisions: [], latest: undefined };
  assert.equal(timingOf(item, timeline({ through: again })), "pending");
  const merge = { open: opened("through.2", "through", { when: "merge@through", at: "2026-11-16T12:00:00Z" }), decisions: [], latest: undefined };
  assert.equal(timingOf(merge, timeline({ through: again })), "pending");
  // patch のゲート
  assert.equal(timing(`gate:P1@${PATCH}`, timeline({ [PATCH]: [ev("11:00", "patch", "scope")] }), PATCH), "due");
  assert.equal(timing(`gate:P1@${PATCH}`, timeline({ [PATCH]: [ev("11:00", "patch", "P1", "approved")] }), PATCH), "overdue");
});

test("timingOf: 外れたゲートは後ろのステップの完了で過ぎ、記録した時点でもう過ぎていたゲートも過ぎた", () => {
  // G4 の記録が無いまま、事項より後に build が完了した
  assert.equal(timing("gate:G4@through", timeline({ through: [ev("11:00", "through", "build")] })), "overdue");
  assert.equal(timing("gate:G4@through", timeline({ through: [ev("11:00", "through", "design")] })), "pending", "前のステップの完了では過ぎない");
  // 記録の前に通り過ぎていた（近似の現在地が G より後ろ）
  assert.equal(timing("gate:G4@through", timeline({ through: [ev("09:00", "through", "build")] })), "overdue");
  assert.equal(timing("gate:G1@through", timeline({ through: [ev("09:00", "through", "G1", "approved")] }, { current: { through: "design" } })), "overdue");
  assert.equal(timing("gate:G10@through", timeline({ through: [ev("09:00", "through", "publish")] }, { current: { through: null } })), "overdue");
  // その単位にないゲート（以前の記録の G8 など）は記録だけで判定する
  assert.equal(timing("gate:G8@through", timeline({ through: [ev("11:00", "through", "publish")] }, { current: { through: null } })), "pending");
  assert.equal(timing("gate:G8@build-02", timeline({ "build-02": [ev("11:00", "builder", "G8", "approved")] })), "overdue");
});

test("timingOf: merge の区切り（サイクルは pr、patch は consent か publish）に来たら来たままになる", () => {
  assert.equal(timing("merge@through", timeline({ through: [ev("11:00", "through", "build")] })), "pending");
  assert.equal(timing("merge@through", timeline({ through: [] }, { current: { through: "G10" } })), "pending");
  assert.equal(timing("merge@through", timeline({ through: [] }, { current: { through: "pr" } })), "due");
  assert.equal(timing("merge@through", timeline({ through: [ev("11:00", "through", "pr"), ev("11:10", "through", "publish")] })), "due");
  assert.equal(timing("merge@through", timeline({}, { current: { through: null } })), "due");
  // patch は Draft PR を先に作るので、pr の記録では来たにならない
  assert.equal(timing(`merge@${PATCH}`, timeline({ [PATCH]: [ev("11:00", "patch", "pr")] }), PATCH), "pending");
  assert.equal(timing(`merge@${PATCH}`, timeline({ [PATCH]: [] }, { current: { [PATCH]: "docs" } }), PATCH), "pending");
  assert.equal(timing(`merge@${PATCH}`, timeline({ [PATCH]: [] }, { current: { [PATCH]: "publish" } }), PATCH), "due");
  // 手順を持たない単位（以前の記録の merge@architect など）は来ない
  assert.equal(timing("merge@architect", timeline({ architect: [ev("11:00", "architect", "pr")] }), "architect"), "pending");
});

test("noticeLines: 期限が来た・過ぎた事項を1事項1行にする", (t) => {
  const dir = temporaryDirectory(t);
  const path = join(dir, "decisions.jsonl");
  appendJsonl(path, opened("through.1", "through", { when: "now", summary: "対象の利用者" }));
  appendJsonl(path, opened("through.2", "through", { when: "gate:G1@through", who: "ai:through", at: AT }));
  appendJsonl(path, opened("through.3", "through", { when: "close", at: AT }));
  const lines = noticeLines(summarize(readLedger(dir), timeline({ through: [ev("10:30", "through", "G1", "approved"), ev("11:00", "through", "design")] })));
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /期限が来た未決事項 through\.1（いつ: now・決める人: ユーザー）: 対象の利用者/);
  assert.match(lines[0] ?? "", /ユーザーに尋ねる.*ledger decide/, "ユーザーが決める事項は、推奨のまま進めさせない");
  assert.match(lines[1] ?? "", /期限を過ぎた未決事項 through\.2.*AI（through）/);
  assert.doesNotMatch(lines[1] ?? "", /ユーザーに尋ねる/);
});

// ---------------------------------------------------------------------------
// CLI

const CYCLE = "docs/hikyaku/cycles/001-test";
const LEDGER = `${CYCLE}/decisions.jsonl`;
const STORIES = "# stories\n\n## ユーザーストーリー\n\n### US-1: 登録\n\n- [ ] US-1.1: 登録できる（出所: チケット）\n";

function json<T>(directory: string, ...args: string[]): T {
  return JSON.parse(succeeds(directory, ...args, "--json")) as T;
}

/** ledger open を実行し、記録した事項の ID（{unit}.{n}-{乱数}）を返す */
function openId(directory: string, ...args: string[]): string {
  const id = json<{ record: OpenRecord }>(directory, "ledger", "open", ...args).record.id;
  assert.match(id, /^[a-z0-9-]+\.\d+-[0-9a-f]{4}$/);
  return id;
}

test("ledger open: 記録して欄が show で読め、--dry-run は書き込まない", (t) => {
  const directory = workspace(t, true);
  const before = snapshot(directory);
  succeeds(directory, "ledger", "open", "through", "001", "--type", "risk", "--when", "merge", "--who", "user", "--summary", "外部APIの退避", "--dry-run");
  assert.deepEqual(snapshot(directory), before);

  const id = openId(directory, "through", "001", "--type", "risk", "--when", "merge", "--who", "user", "--summary", "外部APIの退避",
    "--premises", "app.exposure,assumption:社内向け", "--loses", "安全側の再試行", "--harm", "高", "--ask", "G4");
  assert.match(id, /^through\.1-/);
  assert.equal(existsSync(join(directory, LEDGER)), true, "through の記録はサイクルの直下");
  const shown = json<{ open: OpenRecord }>(directory, "ledger", "show", id, "001");
  assert.deepEqual(shown.open.premises, ["app.exposure", "assumption:社内向け"]);
  assert.equal(shown.open.loses, "安全側の再試行");
  assert.equal(shown.open.harm, "高");
  assert.equal(shown.open.ask, "G4");
  assert.equal(shown.open.when, "merge@through");
  assert.equal(shown.open.step, "stories");
  assert.equal(typeof shown.open.hikyaku, "string");
});

test("ledger open: 語彙外・存在しない参照先・書式外を拒否し、ASKS とゲートの ID は受け付ける", (t) => {
  const directory = workspace(t, true);
  const base = ["ledger", "open", "through", "001", "--type", "question", "--summary", "s"];
  for (const extra of [
    ["--when", "gate:G9", "--who", "user"],
    ["--when", "gate:G8", "--who", "user"],
    ["--when", "gate:P1", "--who", "user"],
    ["--when", "after-review", "--who", "user"],
    ["--when", "now", "--who", "human"],
    ["--when", "now", "--who", "ai:architect"],
    ["--when", "now", "--who", "user", "--premises", "app.owner"],
    ["--when", "now", "--who", "user", "--harm", "低"],
    ["--when", "now", "--who", "user", "--ask", "nonexistent"],
    ["--when", "now", "--who", "user", "--ask", "G8"],
    ["--when", "phase:build-01", "--who", "user"],
    ["--when", "merge@create", "--who", "user"],
  ]) {
    assert.notEqual(cli(directory, ...base, ...extra).status, 0, extra.join(" "));
  }
  // 受け入れたリスクはユーザーが持つ。異議はその場で決めるので merge へ回せない
  assert.match(cli(directory, ...base.slice(0, 4), "--type", "risk", "--summary", "s", "--when", "merge", "--who", "ai:through").stderr, /risk の事項の決める人は user だけ/);
  assert.match(cli(directory, ...base.slice(0, 4), "--type", "objection", "--summary", "s", "--when", "merge", "--who", "user").stderr, /異議の「いつ」に merge は指定できません/);
  assert.equal(existsSync(join(directory, LEDGER)), false);
  const conflict = openId(directory, ...base.slice(2), "--when", "now", "--who", "user", "--ask", "design-conflict");
  const gate = openId(directory, ...base.slice(2), "--when", "now", "--who", "user", "--ask", "P1");
  assert.match(gate, /^through\.2-/);
  assert.equal(json<{ open: OpenRecord }>(directory, "ledger", "show", conflict, "001").open.ask, "design-conflict");
  assert.equal(json<{ open: OpenRecord }>(directory, "ledger", "show", gate, "001").open.ask, "P1");
});

test("ledger open: サイクルに属さない patch は拒否する", (t) => {
  const directory = workspace(t);
  const result = cli(directory, "ledger", "open", "patch-202611-fix", "--type", "question", "--when", "now", "--who", "user", "--summary", "s");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /サイクルに属していません/);
});

test("ledger open: 外れたゲートを指すと記録して知らせる", (t) => {
  const directory = workspace(t, true);
  const out = succeeds(directory, "ledger", "open", "through", "001", "--type", "question", "--when", "gate:G4", "--who", "user", "--summary", "s");
  assert.match(out, /G4 は今の設定では現れないので、後ろのステップに進むと期限を過ぎた事項になります/);
  assert.equal(existsSync(join(directory, LEDGER)), true);
  // 手順に入るゲートには知らせない
  assert.doesNotMatch(succeeds(directory, "ledger", "open", "through", "001", "--type", "question", "--when", "gate:G1", "--who", "user", "--summary", "s"), /現れない/);
});

test("ledger decide: 追記だけで事項の行は変えず、付け替えと答えの無い user と --dry-run は書き込まない", (t) => {
  const directory = workspace(t, true);
  const provisional = openId(directory, "through", "001", "--type", "provisional", "--when", "gate:G4", "--who", "ai:through", "--summary", "暫定");
  const question = openId(directory, "through", "001", "--type", "question", "--when", "now", "--who", "user", "--summary", "ユーザーの問い");
  const opens = readFileSync(join(directory, LEDGER), "utf8");

  const before = snapshot(directory);
  succeeds(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "user", "--input", "OK", "--dry-run");
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "ai:through", "--input", "x").status, 0);
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "ai:through").status, 0);
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "user").status, 0);
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "postponed", "--by", "user", "--input", "x").status, 0);
  // AI は、決めた作業単位と同じフェーズとしてしか決められない
  assert.match(cli(directory, "ledger", "decide", "through", provisional, "001", "--decision", "decided", "--by", "ai:patch-202611-fix-typo").stderr, /through の記録には書けません/);
  // まとめて決めるときは、1件でも決められなければどれも書かない
  assert.notEqual(cli(directory, "ledger", "decide", "through", `${provisional},${question}`, "001", "--decision", "decided", "--by", "ai:through").status, 0);
  assert.notEqual(cli(directory, "ledger", "decide", "through", `${provisional},through.9-ffff`, "001", "--decision", "decided", "--by", "user", "--input", "x").status, 0);
  assert.deepEqual(snapshot(directory), before);

  succeeds(directory, "ledger", "decide", "through", provisional, "001", "--decision", "consented", "--by", "user", "--input", "それでよい",
    "--accepts", "再試行が無いことを受け入れる");
  const after = readFileSync(join(directory, LEDGER), "utf8");
  assert.equal(after.startsWith(opens), true, "事項の行は変えない");
  assert.equal(after.slice(opens.length).trim().split("\n").length, 1);
  const shown = json<{ latest: DecideRecord }>(directory, "ledger", "show", provisional, "001");
  assert.equal(shown.latest.unit, "through");
  assert.equal(shown.latest.input, "それでよい");
  assert.equal(shown.latest.accepts, "再試行が無いことを受け入れる");
  // AI が決める事項は、同じ決め手が決められる
  const own = openId(directory, "through", "001", "--type", "provisional", "--when", "now", "--who", "ai:through", "--summary", "暫定2");
  succeeds(directory, "ledger", "decide", "through", own, "001", "--decision", "decided", "--by", "ai:through", "--reason", "調べて決めた");
  assert.equal(json<{ latest: DecideRecord }>(directory, "ledger", "show", own, "001").latest.by, "ai:through");
});

test("ledger list / step next / cycle status: 期限を過ぎた事項を示し続け、Stop フックの経路では読まない", (t) => {
  const directory = workspace(t, true);
  // stories の最中に記録した gate:G1 の事項。G1 を承認して進むと過ぎた
  const gate = openId(directory, "through", "001", "--type", "question", "--when", "gate:G1", "--who", "user", "--summary", "対象の利用者");
  const close = openId(directory, "through", "001", "--type", "question", "--when", "close", "--who", "user", "--summary", "締めで決める");
  const rejected = openId(directory, "through", "001", "--type", "question", "--when", "now", "--who", "user", "--summary", "退けた");
  succeeds(directory, "ledger", "decide", "through", rejected, "001", "--decision", "rejected", "--by", "user", "--input", "やり直す");
  type List = { due: { id: string; timing: string }[]; open: { id: string }[]; rejected: { id: string }[] };
  assert.deepEqual(json<List>(directory, "ledger", "list", "001").due, [], "G1 に来るまでは期限が来ない");

  write(directory, `${CYCLE}/planning/user-stories.md`, STORIES);
  const atGate = json<{ directive: { step: string; notices: string[] } }>(directory, "step", "report", "through", "stories", "001", "--result", "done");
  assert.equal(atGate.directive.step, "G1");
  assert.match(atGate.directive.notices.join("\n"), new RegExp(`期限が来た未決事項 ${gate.replace(".", "\\.")}`));
  succeeds(directory, "step", "report", "through", "G1", "001", "--result", "approved", "--input", "OK");

  const list = json<List>(directory, "ledger", "list", "001");
  assert.deepEqual(list.due.map((item) => [item.id, item.timing]), [[gate, "overdue"]]);
  assert.deepEqual(list.open.map((item) => item.id).sort(), [close, gate].sort());
  assert.deepEqual(list.rejected.map((item) => item.id), [rejected]);

  const next = json<{ directive: { step: string; notices: string[] } }>(directory, "step", "next", "through", "001");
  assert.equal(next.directive.step, "design");
  assert.equal(next.directive.notices.length, 1);
  assert.match(next.directive.notices[0] ?? "", new RegExp(`期限を過ぎた未決事項 ${gate.replace(".", "\\.")}`));

  const status = json<{ ledger: { due: { id: string }[]; open: { id: string }[]; rejected: { id: string }[] } }>(directory, "cycle", "status", "001", "--no-fetch");
  assert.deepEqual(status.ledger.due.map((item) => item.id), [gate]);
  assert.deepEqual(status.ledger.open.map((item) => item.id).sort(), [close, gate].sort());
  assert.deepEqual(status.ledger.rejected.map((item) => item.id), [rejected]);
  assert.match(succeeds(directory, "cycle", "status", "001", "--no-fetch"), /未決事項/);

  // 決定を足すと due・open から消える
  succeeds(directory, "ledger", "decide", "through", gate, "001", "--decision", "decided", "--by", "user", "--input", "社内の利用者");
  assert.deepEqual(json<{ due: unknown[] }>(directory, "ledger", "list", "001").due, []);
  assert.deepEqual(json<{ directive: { notices: string[] } }>(directory, "step", "next", "through", "001").directive.notices, []);

  // 壊れた記録: 手順は止めずに注意で知らせ（step report が進捗を書いたあとに失敗しないため）、
  // Stop フックと step where は読まない。ledger のコマンドは止まる
  writeFileSync(join(directory, LEDGER), "{broken\n", { flag: "a" });
  const failed = json<{ directive: { step: string; notices: string[] } }>(directory, "step", "report", "through", "design", "001", "--result", "failed", "--reason", "試し");
  assert.equal(failed.directive.step, "design");
  assert.match(failed.directive.notices.join("\n"), /未決事項の記録を読めません/);
  const broken = json<{ directive: { notices: string[] } }>(directory, "step", "next", "through", "001");
  assert.match(broken.directive.notices.join("\n"), /未決事項の記録を読めません/);
  assert.notEqual(cli(directory, "ledger", "list", "001").status, 0);
  assert.match(json<{ ledger: { error?: string } }>(directory, "cycle", "status", "001", "--no-fetch").ledger.error ?? "", /JSON として読めません/);
  const where = cli(directory, "step", "where", "001");
  assert.equal(where.status, 0);
  assert.doesNotMatch(where.stdout, /未決事項/);
  const hook = cliInput(directory, JSON.stringify({ session_id: "s", stop_hook_active: false }), {}, "step", "hook", "stop");
  assert.equal(hook.status, 0);
  assert.doesNotMatch(hook.stderr, /decisions\.jsonl/);
});

test("cycle status: 記録が無ければ未決事項の節を出さない", (t) => {
  const directory = workspace(t, true);
  assert.doesNotMatch(succeeds(directory, "cycle", "status", "001", "--no-fetch"), /未決事項/);
  assert.deepEqual(json<{ ledger: { due: unknown[]; open: unknown[]; rejected: unknown[] } }>(directory, "cycle", "status", "001", "--no-fetch").ledger,
    { due: [], open: [], rejected: [] });
});
