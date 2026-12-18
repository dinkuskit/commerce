import assert from "node:assert/strict";
import test from "node:test";
import {
  moneyEquals,
  normalizeMoney,
  parseMinorUnits,
  saleIsStrictlyLower,
} from "../../../dist/features/catalog/money.js";
import { CatalogError, normalizeWeightOz } from "../../../dist/features/catalog/index.js";
import { formatMinorUnitsAsDecimal } from "../../../dist/features/structured-data/index.js";
import { isCalendarDay } from "../../../dist/shared/calendar-day.js";

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const nextInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

test("seeded property fuzz: parseMinorUnits, normalizeMoney, moneyEquals, saleIsStrictlyLower, and formatMinorUnitsAsDecimal", () => {
  const rng = createRng(0x4d6f6e65);

  for (let i = 0; i < 400; i++) {
    const aVal = nextInt(rng, 0, 10_000_000);
    const bVal = i % 5 === 0 ? aVal : nextInt(rng, 0, 10_000_000);
    const aStr = String(aVal);
    const bStr = String(bVal);

    assert.equal(parseMinorUnits(aStr), BigInt(aVal));
    const a = normalizeMoney({ currency: "USD", minor: aStr });
    const b = normalizeMoney({ currency: "USD", minor: bStr });

    assert.deepEqual(a, { currency: "USD", minor: aStr });
    assert.equal(moneyEquals(a, a), true);
    assert.equal(moneyEquals(a, b), moneyEquals(b, a));
    assert.equal(moneyEquals(a, b), aVal === bVal);

    assert.equal(saleIsStrictlyLower(a, a), false);
    assert.equal(saleIsStrictlyLower(a, b), aVal < bVal);
    if (aVal !== bVal) {
      assert.equal(saleIsStrictlyLower(a, b) !== saleIsStrictlyLower(b, a), true);
    }

    const formatted = formatMinorUnitsAsDecimal(a);
    assert.match(formatted, /^(0|[1-9]\d*)\.\d{2}$/);
    const [whole, frac] = formatted.split(".");
    assert.equal(BigInt(whole) * 100n + BigInt(frac), BigInt(aVal));
  }

  // Safe integer boundary checks.
  const maxSafe = String(Number.MAX_SAFE_INTEGER);
  const aboveSafe = String(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
  assert.equal(parseMinorUnits(maxSafe), BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(formatMinorUnitsAsDecimal({ currency: "USD", minor: maxSafe }), "90071992547409.91");
  assert.throws(
    () => parseMinorUnits(aboveSafe),
    (err) => err instanceof CatalogError && err.code === "INVALID_INPUT",
  );

  // Malformed Money / minor strings / non-string runtime inputs.
  for (const badMinor of ["", "00", "01", "-1", "12.34", " 10", "10 ", "+10", "1e2", "0x10", 100, 100n, null, undefined, {}]) {
    assert.throws(
      () => parseMinorUnits(badMinor),
      (err) => err instanceof CatalogError && err.code === "INVALID_INPUT",
      `parseMinorUnits(${String(badMinor)})`,
    );
    assert.throws(
      () => normalizeMoney({ currency: "USD", minor: badMinor }),
      (err) => err instanceof CatalogError && err.code === "INVALID_INPUT",
      `normalizeMoney(${String(badMinor)})`,
    );
    assert.throws(
      () => formatMinorUnitsAsDecimal({ currency: "USD", minor: badMinor }),
      /USD integer minor units/,
      `formatMinorUnitsAsDecimal(${String(badMinor)})`,
    );
  }

  for (const badMoney of [null, undefined, "100", [], { currency: "EUR", minor: "100" }, { currency: "USD" }]) {
    assert.throws(
      () => normalizeMoney(badMoney),
      (err) => err instanceof CatalogError && err.code === "INVALID_INPUT",
    );
    assert.throws(() => formatMinorUnitsAsDecimal(badMoney), /USD integer minor units/);
  }
  assert.throws(
    () => normalizeMoney({ currency: "USD", minor: "100", extra: true }),
    (err) => err instanceof CatalogError && err.code === "INVALID_INPUT",
  );
  assert.equal(formatMinorUnitsAsDecimal({ currency: "USD", minor: "100", extra: true }), "1.00");
  assert.equal(saleIsStrictlyLower({ currency: "EUR", minor: "10" }, { currency: "USD", minor: "100" }), false);
  assert.equal(moneyEquals({ currency: "EUR", minor: "100" }, { currency: "USD", minor: "100" }), false);
});

test("seeded property fuzz: isCalendarDay accepts only true Gregorian YYYY-MM-DD dates", () => {
  const rng = createRng(0x63616c64);
  const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = (y, m) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

  for (let i = 0; i < 400; i++) {
    const year = nextInt(rng, 1900, 2199);
    const month = nextInt(rng, 0, 14);
    const day = nextInt(rng, 0, 33);
    const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const valid = month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
    assert.equal(isCalendarDay(iso), valid, iso);
  }

  // Known tricky boundary dates and extended-year / non-YYYY-MM-DD forms.
  for (const [candidate, expected] of [
    ["2000-02-29", true],
    ["2024-02-29", true],
    ["2028-02-29", true],
    ["1900-02-29", false],
    ["2100-02-29", false],
    ["2025-02-29", false],
    ["2026-02-31", false],
    ["2026-04-31", false],
    ["2026-06-31", false],
    ["2026-09-31", false],
    ["2026-11-31", false],
    ["-002026-01", false],
    ["+002026-01", false],
    ["2026/01/01", false],
    ["2026-1-01 ", false],
    [" 2026-01-1", false],
    ["2026-01-01T00:00:00Z", false],
    [null, false],
    [20260101, false],
  ]) {
    assert.equal(isCalendarDay(candidate), expected, String(candidate));
  }
});

test("seeded property fuzz: normalizeWeightOz enforces (0, 2400] with <= 2 decimals", () => {
  const rng = createRng(0x77656967);

  for (let i = 0; i < 300; i++) {
    const hundredths = nextInt(rng, 1, 240_000);
    const whole = Math.floor(hundredths / 100);
    const frac = hundredths % 100;
    const str = frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, "0")}`;
    const expected = hundredths / 100;

    assert.equal(normalizeWeightOz(str), expected);
    assert.equal(normalizeWeightOz(` ${str} `), expected);
    assert.equal(normalizeWeightOz(expected), expected);
  }

  for (const blank of ["", "   ", "\t\n", null]) {
    assert.equal(normalizeWeightOz(blank), null);
  }

  for (const invalid of [
    0,
    "0",
    "0.00",
    -0.5,
    "-1",
    2400.01,
    "2400.01",
    "2401",
    "1.234",
    1.234,
    1e-7,
    "1e3",
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    undefined,
    {},
    [],
  ]) {
    assert.throws(
      () => normalizeWeightOz(invalid),
      (err) => err instanceof CatalogError && err.code === "INVALID_INPUT",
      String(invalid),
    );
  }
});
