import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendJsonl, parseJsonl, readJsonl } from "../scripts/lib/jsonl.mts";
import {
  assertDecidable,
  decideItem,
  formatWhen,
  nextItemId,
  noticeLines,
  openItem,
  parsePremise,
  parsePremises,
  parseWhen,
  readLedger,
  summarize,
  timingOf,
  whoLabel,
  type CycleTimeline,
  type DecideRecord,
  type LedgerItem,
  type OpenRecord,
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

test("parseWhen: now・gate・merge・close を受け付け、@through を補って保存する", () => {
  assert.deepEqual(parseWhen("now"), { kind: "now" });
  assert.deepEqual(parseWhen("gate:G4"), { kind: "gate", gate: "G4", unit: "through" });
  assert.deepEqual(parseWhen("merge"), { kind: "merge", unit: "through" });
  assert.deepEqual(parseWhen("close"), { kind: "close" });
  assert.equal(formatWhen(parseWhen("gate:G1")), "gate:G1@through");
  assert.equal(formatWhen(parseWhen("gate:G10")), "gate:G10@through");
  assert.equal(formatWhen(parseWhen("merge")), "merge@through");
});

test("parseWhen: 語彙外・サイクルの手順に無いゲート・フェーズ・ほかの単位への参照を拒否する", () => {
  for (const raw of ["2026-12-01", "来週", "after:through", "", "gate:G9", "gate:", "gate:G3", "gate:G8", "gate:G6", "gate:P1",
    // 以前の版が書けた形（読むだけ）
    "phase:through", "phase:plan", "phase:close", "merge@through", "merge@build-01", "gate:G4@through", "gate:G1@architect",
    `merge@${PATCH}`, `phase:${PATCH}`, `gate:P1@${PATCH}`]) {
    assert.throws(() => parseWhen(raw), Error, raw);
  }
});

test("whoLabel: user と、以前の記録の ai:<フェーズ>・supervisor を読める", () => {
  assert.equal(whoLabel("user"), "ユーザー");
  assert.equal(whoLabel("ai:build-03"), "AI（build-03）");
  assert.equal(whoLabel("supervisor"), "監督（廃止）");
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

test("assertDecidable: 事項があり、ユーザーの答えがあるときだけ決められる（以前の記録の AI の事項も、ユーザーが決められる）", (t) => {
  const dir = temporaryDirectory(t);
  appendJsonl(join(dir, "decisions.jsonl"), opened("through.1", "through"));
  appendJsonl(join(dir, "design", "decisions.jsonl"), opened("architect.1", "architect", { who: "ai:architect", type: "provisional" }));
  const ledger = readLedger(dir);
  assert.throws(() => assertDecidable(ledger, { id: "through.1" }), /--input/);
  assert.throws(() => assertDecidable(ledger, { id: "through.1", input: "  " }), /--input/);
  assert.throws(() => assertDecidable(ledger, { id: "through.9", input: "OK" }), /ありません/);
  assert.doesNotThrow(() => assertDecidable(ledger, { id: "through.1", input: "その方針で進めて" }));
  assert.doesNotThrow(() => assertDecidable(ledger, { id: "architect.1", input: "OK" }));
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

test("openItem / decideItem: サイクルの直下に書き、以前の単位のファイルは変えない。同じ ID の2回目の open は拒否", (t) => {
  const dir = temporaryDirectory(t);
  appendJsonl(join(dir, PATCH_LEDGER), opened(`${PATCH}.1`, PATCH));
  const before = readFileSync(join(dir, PATCH_LEDGER), "utf8");
  openItem(dir, opened("through.1", "through"), readLedger(dir));
  decideItem(dir, decided(`${PATCH}.1`, "through", "2026-11-16T11:00:00Z", "decided"), readLedger(dir));
  assert.equal(readFileSync(join(dir, PATCH_LEDGER), "utf8"), before);
  assert.equal(readFileSync(join(dir, "decisions.jsonl"), "utf8").trim().split("\n").length, 2, "記録はサイクルの直下");
  assert.throws(() => openItem(dir, opened(`${PATCH}.1`, "through"), readLedger(dir)), /すでに記録/);
  assert.throws(() => decideItem(dir, { record: "decide", at: "2026-11-16T12:00:00Z", id: "through.1", unit: "through", decision: "decided", by: "user" }, readLedger(dir)), /--input/);
});

test("nextItemId: 連番に乱数を添え、同じツリーから2つのブランチが採番しても重ならない", (t) => {
  const dir = temporaryDirectory(t);
  appendJsonl(join(dir, "decisions.jsonl"), opened("through.3-0a0b", "through"));
  const ledger = readLedger(dir);
  const ids = new Set(Array.from({ length: 20 }, () => nextItemId(ledger)));
  for (const id of ids) assert.match(id, /^through\.4-[0-9a-f]{4}$/);
  assert.ok(ids.size > 1);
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
  };
}

function timing(when: string, line: CycleTimeline, unit = "through"): string {
  return timingOf({ open: opened(`${unit}.1`, unit, { when, at: AT }), decisions: [], latest: undefined }, line);
}

test("timingOf: now は来たまま過ぎない", () => {
  assert.equal(timing("now", timeline({ through: [ev("11:00", "through", "design")] })), "due");
  assert.equal(timing("now", timeline({}, { active: false })), "due");
});

test("timingOf: 以前の記録の phase の来た・過ぎた", () => {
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

/** decisions.jsonl の記録（ID の一致するもの） */
function recordsOf<T>(directory: string, id: string, record: "open" | "decide"): T[] {
  return readFileSync(join(directory, LEDGER), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { id: string; record: string })
    .filter((entry) => entry.id === id && entry.record === record) as T[];
}

test("ledger open: ユーザーが決める事項を記録し、--type・--who は省ける。--dry-run は書き込まない", (t) => {
  const directory = workspace(t, true);
  const before = snapshot(directory);
  succeeds(directory, "ledger", "open", "through", "001", "--when", "merge", "--summary", "外部APIの退避", "--dry-run");
  assert.deepEqual(snapshot(directory), before);

  const id = openId(directory, "through", "001", "--type", "question", "--when", "merge", "--who", "user", "--summary", "外部APIの退避");
  assert.match(id, /^through\.1-/);
  const [open] = recordsOf<OpenRecord>(directory, id, "open");
  assert.deepEqual([open?.type, open?.who, open?.when, open?.step, open?.unit], ["question", "user", "merge@through", "stories", "through"]);
  assert.equal(typeof open?.hikyaku, "string");
  const short = openId(directory, "through", "001", "--when", "close", "--summary", "締めで決める");
  const [defaulted] = recordsOf<OpenRecord>(directory, short, "open");
  assert.deepEqual([defaulted?.type, defaulted?.who, defaulted?.when], ["question", "user", "close"]);
});

test("ledger open: 語彙外・以前の版の値・使わない欄を拒否し、リスクと異議には書く場所を案内する", (t) => {
  const directory = workspace(t, true);
  const base = ["ledger", "open", "through", "001", "--summary", "s"];
  for (const extra of [
    ["--when", "gate:G9"],
    ["--when", "gate:G8"],
    ["--when", "gate:P1"],
    ["--when", "after-review"],
    ["--when", "now", "--who", "human"],
    ["--when", "now", "--who", "ai:through"],
    ["--when", "now", "--type", "provisional"],
    ["--when", "now", "--premises", "app.data"],
    ["--when", "now", "--harm", "中"],
    ["--when", "now", "--loses", "x"],
    ["--when", "now", "--ask", "G4"],
    ["--when", "phase:through"],
    ["--when", "merge@through"],
    ["--when", "gate:G4@through"],
  ]) {
    assert.notEqual(cli(directory, ...base, ...extra).status, 0, extra.join(" "));
  }
  // リスクの受け入れは後へ回せない（その場で同意を取る）。異議は決定と対で記録する
  for (const when of ["merge", "now"]) {
    assert.match(cli(directory, ...base, "--type", "risk", "--when", when).stderr, /questions\.md の問いに「失うもの」/);
    assert.match(cli(directory, ...base, "--type", "objection", "--when", when).stderr, /ledger object/);
  }
  assert.equal(existsSync(join(directory, LEDGER)), false);
});

test("ledger open: サイクルに属さない patch は拒否する", (t) => {
  const directory = workspace(t);
  const result = cli(directory, "ledger", "open", "patch-202611-fix", "--type", "question", "--when", "now", "--who", "user", "--summary", "s");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /サイクルに属していません/);
});

test("ledger open: 外れたゲートを指すと記録して知らせる", (t) => {
  const directory = workspace(t, true);
  const out = succeeds(directory, "ledger", "open", "through", "001", "--when", "gate:G4", "--summary", "s");
  assert.match(out, /G4 は今の設定では現れないので、後ろのステップに進むと期限を過ぎた事項になります/);
  assert.equal(existsSync(join(directory, LEDGER)), true);
  // 手順に入るゲートには知らせない
  assert.doesNotMatch(succeeds(directory, "ledger", "open", "through", "001", "--type", "question", "--when", "gate:G1", "--who", "user", "--summary", "s"), /現れない/);
});

test("ledger decide: 追記だけで事項の行は変えず、ユーザーのほかの決め手と答えの無い決定と --dry-run は書き込まない", (t) => {
  const directory = workspace(t, true);
  const first = openId(directory, "through", "001", "--when", "gate:G4", "--summary", "あとで決める");
  const question = openId(directory, "through", "001", "--when", "now", "--summary", "ユーザーの問い");
  const opens = readFileSync(join(directory, LEDGER), "utf8");

  const before = snapshot(directory);
  succeeds(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "user", "--input", "OK", "--dry-run");
  assert.match(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "ai:through", "--input", "x").stderr, /--by に書けるのは user だけ/);
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--by", "user").status, 0);
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "decided", "--reason", "調べて決めた").status, 0);
  assert.notEqual(cli(directory, "ledger", "decide", "through", question, "001", "--decision", "postponed", "--by", "user", "--input", "x").status, 0);
  // まとめて決めるときは、1件でも決められなければどれも書かない
  assert.notEqual(cli(directory, "ledger", "decide", "through", `${first},through.9-ffff`, "001", "--decision", "decided", "--by", "user", "--input", "x").status, 0);
  assert.deepEqual(snapshot(directory), before);

  succeeds(directory, "ledger", "decide", "through", `${first},${question}`, "001", "--decision", "consented", "--input", "それでよい",
    "--accepts", "再試行が無いことを受け入れる");
  const after = readFileSync(join(directory, LEDGER), "utf8");
  assert.equal(after.startsWith(opens), true, "事項の行は変えない");
  assert.equal(after.slice(opens.length).trim().split("\n").length, 2);
  const [decision] = recordsOf<DecideRecord>(directory, first, "decide");
  assert.deepEqual([decision?.unit, decision?.by, decision?.input, decision?.accepts], ["through", "user", "それでよい", "再試行が無いことを受け入れる"]);
});

test("以前の版の記録: provisional・ai:*・supervisor・phase:・@unit を含む記録を読め、期限を導け、ユーザーが決められる", (t) => {
  const directory = workspace(t, true);
  const at = "2026-01-01T00:00:00.000Z";
  const legacy = [
    { record: "open", at, id: "plan.1-aaaa", unit: "plan", type: "provisional", summary: "暫定の文言", when: "phase:architect", who: "ai:architect" },
    { record: "open", at, id: "architect.1-bbbb", unit: "architect", type: "question", summary: "監督の問い", when: "gate:G8@build-01", who: "supervisor", ask: "G8" },
    { record: "open", at, id: "build-01.1-cccc", unit: "build-01", type: "risk", summary: "受け入れたリスク", when: "merge@build-01", who: "user", premises: ["app.merge_gate"], loses: "x" },
    { record: "open", at, id: "architect.2-dddd", unit: "architect", type: "question", summary: "決まった問い", when: "phase:close", who: "user" },
    { record: "decide", at, id: "architect.2-dddd", unit: "architect", decision: "decided", by: "supervisor", ask: "G4", reason: "任された" },
    { record: "decide", at, id: "missing.1", unit: "build-01", decision: "decided", by: "ai:build-01", reason: "x" },
  ];
  write(directory, `${CYCLE}/design/decisions.jsonl`, legacy.map((line) => `${JSON.stringify(line)}\n`).join(""));
  type List = { open: { id: string; timing: string; who: string }[]; decided: { id: string }[]; orphans: unknown[] };
  const list = json<List>(directory, "ledger", "list", "001", "--all");
  assert.deepEqual(list.open.map((item) => [item.id, item.timing]).sort(), [["architect.1-bbbb", "pending"], ["build-01.1-cccc", "pending"], ["plan.1-aaaa", "pending"]]);
  assert.deepEqual(list.decided.map((item) => item.id), ["architect.2-dddd"]);
  assert.equal(list.orphans.length, 1);
  const text = succeeds(directory, "ledger", "list", "001", "--all");
  assert.match(text, /AI（architect）/);
  assert.match(text, /監督（廃止）/);
  assert.match(text, /決まった問い: 任された/, "以前の AI・監督の決定の理由も読める");
  // 手順（step next・cycle status）も止まらない
  assert.equal(cli(directory, "step", "next", "through", "001").status, 0);
  assert.equal(cli(directory, "cycle", "status", "001").status, 0);
  // AI が決めることになっていた事項も、ユーザーが決められる（記録はサイクルの直下に足す）
  succeeds(directory, "ledger", "decide", "through", "plan.1-aaaa", "001", "--decision", "decided", "--input", "その文言で");
  assert.deepEqual(json<List>(directory, "ledger", "list", "001").open.map((item) => item.id).sort(), ["architect.1-bbbb", "build-01.1-cccc"]);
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

  const status = json<{ ledger: { due: { id: string }[]; open: { id: string }[]; rejected: { id: string }[] } }>(directory, "cycle", "status", "001");
  assert.deepEqual(status.ledger.due.map((item) => item.id), [gate]);
  assert.deepEqual(status.ledger.open.map((item) => item.id).sort(), [close, gate].sort());
  assert.deepEqual(status.ledger.rejected.map((item) => item.id), [rejected]);
  assert.match(succeeds(directory, "cycle", "status", "001"), /未決事項/);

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
  assert.match(json<{ ledger: { error?: string } }>(directory, "cycle", "status", "001").ledger.error ?? "", /JSON として読めません/);
  const where = cli(directory, "step", "where", "001");
  assert.equal(where.status, 0);
  assert.doesNotMatch(where.stdout, /未決事項/);
  const hook = cliInput(directory, JSON.stringify({ session_id: "s", stop_hook_active: false }), {}, "step", "hook", "stop");
  assert.equal(hook.status, 0);
  assert.doesNotMatch(hook.stderr, /decisions\.jsonl/);
});

test("cycle status: 記録が無ければ未決事項の節を出さない", (t) => {
  const directory = workspace(t, true);
  assert.doesNotMatch(succeeds(directory, "cycle", "status", "001"), /未決事項/);
  assert.deepEqual(json<{ ledger: { due: unknown[]; open: unknown[]; rejected: unknown[] } }>(directory, "cycle", "status", "001").ledger,
    { due: [], open: [], rejected: [] });
});
