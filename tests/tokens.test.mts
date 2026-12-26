import assert from "node:assert/strict";
import { test } from "node:test";
import { formatK, parseTokenAmount } from "../scripts/lib/tokens.mts";

test("tokens: トークン数を整数・カンマ区切り・k / m の単位で読み、0 を許す", () => {
  assert.equal(parseTokenAmount("120000"), 120_000);
  assert.equal(parseTokenAmount("120,000"), 120_000);
  assert.equal(parseTokenAmount("120k"), 120_000);
  assert.equal(parseTokenAmount("1.2m"), 1_200_000);
  assert.equal(parseTokenAmount(" 45K "), 45_000);
  assert.equal(parseTokenAmount("0"), 0);
  for (const invalid of ["", "-5", "12kk", "1,23", "abc", "1e5"]) {
    assert.equal(parseTokenAmount(invalid), undefined, invalid);
  }
});

test("tokens: k 単位の表記は丸めず、読み直すと元の値に戻る", () => {
  assert.equal(formatK(380_000), "380k");
  assert.equal(formatK(999), "999");
  assert.equal(formatK(undefined), "—");
  for (const value of [450_400, 450_401, 450_010, 1_234_567, 1_000, 0]) {
    assert.equal(parseTokenAmount(formatK(value)), value, String(value));
  }
  assert.equal(formatK(450_400), "450.4k");
  assert.equal(formatK(450_010), "450.01k");
});
