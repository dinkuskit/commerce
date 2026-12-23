import assert from "node:assert/strict";
import test from "node:test";
import { composeCheckoutPricing } from "../../../dist/features/checkout/pricing.js";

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

const halfUpTax = (amount, rate) => (amount * rate + 500_000n) / 1_000_000n;

function makeExecution({ resolveShippingConfiguration } = {}) {
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    execution: {
      pricing: {
        resolveShippingConfiguration: async () => {
          reads += 1;
          return resolveShippingConfiguration ? resolveShippingConfiguration() : null;
        },
      },
    },
  };
}

test("seeded property-based fuzz: composeCheckoutPricing preserves conservation, tax rounding, and shipping invariants", async () => {
  const rng = createRng(0x20261218);
  const ADDRESS = "100 Main St\nSuite 4\nAustin\nTX\n78701\nUS";

  for (let trial = 0; trial < 350; trial++) {
    const lineCount = nextInt(rng, 0, 6);
    const lines = [];
    for (let i = 0; i < lineCount; i++) {
      const minor = nextInt(rng, 0, 50_000);
      const quantity = nextInt(rng, 1, 15);
      lines.push({
        catalogItemId: `item-${trial}-${i}`,
        name: `Item ${i}`,
        quantity,
        unitPrice: { currency: "USD", minor: String(minor) },
      });
    }

    const shipsGoods = rng() > 0.25;
    const isFlat = rng() > 0.3;
    const flatAmount = nextInt(rng, 0, 3_000);
    const hasFreeOver = isFlat && rng() > 0.4;
    const freeOverMinor = hasFreeOver ? nextInt(rng, 1, 40_000) : undefined;
    const shippingConfig = isFlat
      ? {
          configurationId: `ship-${trial}`,
          revision: nextInt(rng, 1, 20),
          mode: "flat",
          amount: { currency: "USD", minor: String(flatAmount) },
          ...(hasFreeOver ? { freeOver: { currency: "USD", minor: String(freeOverMinor) } } : {}),
        }
      : {
          configurationId: `ship-${trial}`,
          revision: nextInt(rng, 1, 20),
          mode: "free",
        };

    const useCoupon = rng() > 0.35;
    const useTax = rng() > 0.35;
    const waiveShipping = useCoupon && rng() > 0.65;
    const addons = [];
    const expectedLineDiscounts = lines.map(() => 0n);
    const expectedLineRates = lines.map(() => 0n);

    if (useCoupon) {
      const couponLines = lines.map((line, index) => {
        const subtotal = BigInt(line.unitPrice.minor) * BigInt(line.quantity);
        const maxOff = Number(subtotal);
        const off = maxOff === 0 ? 0 : nextInt(rng, 0, maxOff);
        expectedLineDiscounts[index] += BigInt(off);
        return {
          item: line.catalogItemId,
          price: line.unitPrice.minor,
          qty: line.quantity,
          off: String(off),
        };
      });
      addons.push({
        from: "dinkus-coupons",
        ref: `coupon-${trial}`,
        ...(waiveShipping ? { ship: "free" } : {}),
        lines: couponLines,
      });
    }

    let expectedShipRate = 0n;
    if (useTax) {
      const shipRate = nextInt(rng, 0, 150_000);
      expectedShipRate = BigInt(shipRate);
      const taxLines = lines.map((line, index) => {
        const rate = nextInt(rng, 0, 150_000);
        expectedLineRates[index] += BigInt(rate);
        return {
          item: line.catalogItemId,
          price: line.unitPrice.minor,
          qty: line.quantity,
          off: "0",
          rate: String(rate),
        };
      });
      addons.push({
        from: "dinkus-tax",
        ref: `tax-${trial}`,
        to: ADDRESS,
        shipRate: String(shipRate),
        lines: taxLines,
      });
    }

    const runner = makeExecution({
      resolveShippingConfiguration: () => {
        if (!shipsGoods) {
          throw new Error("digital-only checkout must not resolve shipping configuration");
        }
        return shippingConfig;
      },
    });

    const snapshot = await composeCheckoutPricing(
      lines,
      runner.execution,
      shipsGoods,
      addons,
      ADDRESS,
    );

    if (!shipsGoods) {
      assert.equal(runner.reads, 0, `trial ${trial}: digital-only must not read shipping`);
      assert.equal(snapshot.shipping.mode, "free");
      assert.equal(snapshot.shipping.charge.minor, "0");
    } else {
      assert.equal(runner.reads, 1);
    }

    assert.equal(snapshot.lines.length, lines.length);

    let sumSubtotal = 0n;
    let sumDiscount = 0n;
    let sumLineTax = 0n;

    for (let i = 0; i < lines.length; i++) {
      const input = lines[i];
      const out = snapshot.lines[i];
      const expectedSub = BigInt(input.unitPrice.minor) * BigInt(input.quantity);
      const expectedDisc = expectedLineDiscounts[i];
      const expectedNet = expectedSub - expectedDisc;

      assert.equal(BigInt(out.lineSubtotal.minor), expectedSub);
      assert.equal(BigInt(out.discount.minor), expectedDisc);
      assert.equal(expectedDisc >= 0n && expectedDisc <= expectedSub, true);
      assert.equal(BigInt(out.netAmount.minor), expectedNet);

      sumSubtotal += expectedSub;
      sumDiscount += expectedDisc;

      if (useTax) {
        const expectedTax = halfUpTax(expectedNet, expectedLineRates[i]);
        assert.equal(BigInt(out.tax.minor), expectedTax);
        sumLineTax += expectedTax;
      } else {
        assert.equal("tax" in out, false);
      }
    }

    const expectedNetMerchandise = sumSubtotal - sumDiscount;
    assert.equal(BigInt(snapshot.merchandiseSubtotal.minor), sumSubtotal);
    assert.equal(BigInt(snapshot.couponDiscount.minor), sumDiscount);
    assert.equal(BigInt(snapshot.netMerchandise.minor), expectedNetMerchandise);

    const chargeMinor = BigInt(snapshot.shipping.charge.minor);
    if (!shipsGoods || waiveShipping || !isFlat) {
      assert.equal(chargeMinor, 0n);
      assert.equal(snapshot.shipping.mode, "free");
    } else if (hasFreeOver && expectedNetMerchandise >= BigInt(freeOverMinor)) {
      assert.equal(chargeMinor, 0n);
      assert.equal(snapshot.shipping.mode, "free");
    } else if (hasFreeOver && flatAmount === 0) {
      assert.equal(chargeMinor, 0n);
      assert.equal(snapshot.shipping.mode, "free");
    } else {
      assert.equal(chargeMinor, BigInt(flatAmount));
      assert.equal(snapshot.shipping.mode, "flat");
    }

    if (useTax) {
      const expectedTotalTax = sumLineTax + halfUpTax(chargeMinor, expectedShipRate);
      assert.equal(BigInt(snapshot.tax.minor), expectedTotalTax);
      assert.equal(
        BigInt(snapshot.finalTotal.minor),
        expectedNetMerchandise + chargeMinor + expectedTotalTax,
      );
    } else {
      assert.equal("tax" in snapshot, false);
      assert.equal(BigInt(snapshot.finalTotal.minor), expectedNetMerchandise + chargeMinor);
    }
  }
});

test("seeded monotonicity: increasing discount (lower net merchandise) never reduces shipping charge", async () => {
  const rng = createRng(0x51a7b3c9);
  for (let trial = 0; trial < 100; trial++) {
    const minor = nextInt(rng, 200, 20_000);
    const qty = nextInt(rng, 1, 5);
    const subtotal = minor * qty;
    const lowDiscount = nextInt(rng, 0, Math.floor(subtotal / 2));
    const highDiscount = nextInt(rng, lowDiscount, subtotal);
    const freeOver = nextInt(rng, 1, subtotal + 500);
    const flatAmount = nextInt(rng, 100, 2_500);

    const config = {
      configurationId: "mono-ship",
      revision: 1,
      mode: "flat",
      amount: { currency: "USD", minor: String(flatAmount) },
      freeOver: { currency: "USD", minor: String(freeOver) },
    };
    const { execution } = makeExecution({ resolveShippingConfiguration: () => config });
    const lines = [{ catalogItemId: "sku-1", name: "Item", quantity: qty, unitPrice: { currency: "USD", minor: String(minor) } }];

    const lowDiscSnap = await composeCheckoutPricing(lines, execution, true, [
      { from: "coupon", lines: [{ item: "sku-1", price: String(minor), qty, off: String(lowDiscount) }] },
    ]);
    const highDiscSnap = await composeCheckoutPricing(lines, execution, true, [
      { from: "coupon", lines: [{ item: "sku-1", price: String(minor), qty, off: String(highDiscount) }] },
    ]);

    assert.equal(
      BigInt(highDiscSnap.shipping.charge.minor) >= BigInt(lowDiscSnap.shipping.charge.minor),
      true,
      `trial ${trial}: higher discount must not lower shipping charge`,
    );
  }
});

test("adversarial boundary fuzz: empty lines, malformed quantities/rates, contention, and MAX_SAFE_INTEGER overflow", async () => {
  const TO = "1 Example Way\n\nTestville\nCA\n00000\nUS";
  const flatConfig = {
    configurationId: "ship-adv",
    revision: 1,
    mode: "flat",
    amount: { currency: "USD", minor: "500" },
  };
  const { execution } = makeExecution({ resolveShippingConfiguration: () => flatConfig });
  const baseLine = { catalogItemId: "mug", name: "Mug", quantity: 2, unitPrice: { currency: "USD", minor: "500" } };

  // Empty lines with mismatched addon lines or mismatched address must trigger contention, never silently bypass.
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [],
        execution,
        true,
        [{ from: "dinkus-tax", to: TO, shipRate: "97500", lines: [{ item: "mug", price: "500", qty: 2, off: "0", rate: "97500" }] }],
        TO,
      ),
    /Checkout contention; retry/,
  );
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [],
        execution,
        true,
        [{ from: "dinkus-tax", to: "999 Wrong St", shipRate: "97500", lines: [] }],
        TO,
      ),
    /Checkout contention; retry/,
  );
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [],
        execution,
        false,
        [{ from: "dinkus-tax", to: TO, shipRate: "-1", lines: [] }],
        TO,
      ),
    /Invalid add-on answer/,
  );

  // Empty lines with valid matching empty addon passes cleanly.
  const emptyValid = await composeCheckoutPricing(
    [],
    execution,
    true,
    [{ from: "dinkus-tax", to: TO, shipRate: "100000", lines: [] }],
    TO,
  );
  assert.equal(emptyValid.merchandiseSubtotal.minor, "0");
  assert.equal(emptyValid.shipping.charge.minor, "500");
  assert.equal(emptyValid.tax.minor, "50");
  assert.equal(emptyValid.finalTotal.minor, "550");

  // Invalid line.quantity values fail cleanly without RangeError.
  for (const badQty of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
    await assert.rejects(
      () => composeCheckoutPricing([{ ...baseLine, quantity: badQty }], execution, false),
      /Invalid quantity/,
      `quantity=${String(badQty)}`,
    );
  }

  // Invalid rate / shipRate values fail cleanly via fail(...) rather than RangeError/SyntaxError or negative tax.
  const badRates = [-1, "-1", 9.75, "9.75", Number.NaN, "NaN", Number.POSITIVE_INFINITY, "", " ", "0x10", Number.MAX_SAFE_INTEGER + 1, "9007199254740992", null];
  for (const badRate of badRates) {
    await assert.rejects(
      () =>
        composeCheckoutPricing(
          [baseLine],
          execution,
          false,
          [{ from: "tax", to: TO, shipRate: "0", lines: [{ item: "mug", price: "500", qty: 2, off: "0", rate: badRate }] }],
          TO,
        ),
      /Invalid add-on answer/,
      `line.rate=${String(badRate)}`,
    );
    await assert.rejects(
      () =>
        composeCheckoutPricing(
          [baseLine],
          execution,
          true,
          [{ from: "tax", to: TO, shipRate: badRate, lines: [{ item: "mug", price: "500", qty: 2, off: "0", rate: "0" }] }],
          TO,
        ),
      /Invalid add-on answer/,
      `shipRate=${String(badRate)}`,
    );
  }

  // Rate without `to` address is rejected cleanly.
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [baseLine],
        execution,
        false,
        [{ from: "coupon", lines: [{ item: "mug", price: "500", qty: 2, off: "0", rate: "97500" }] }],
      ),
    /Invalid add-on answer/,
  );
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [baseLine],
        execution,
        true,
        [{ from: "coupon", shipRate: "97500", lines: [{ item: "mug", price: "500", qty: 2, off: "0" }] }],
      ),
    /Invalid add-on answer/,
  );

  // Over-discount across single or multiple addons.
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [baseLine],
        execution,
        false,
        [{ from: "c1", lines: [{ item: "mug", price: "500", qty: 2, off: "1001" }] }],
      ),
    /Invalid add-on answer/,
  );
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [baseLine],
        execution,
        false,
        [
          { from: "c1", lines: [{ item: "mug", price: "500", qty: 2, off: "600" }] },
          { from: "c2", lines: [{ item: "mug", price: "500", qty: 2, off: "401" }] },
        ],
      ),
    /Invalid add-on answer/,
  );

  // Stale item, unitPrice, quantity, and address contention.
  for (const stale of [
    [{ from: "c1", lines: [{ item: "other", price: "500", qty: 2, off: "0" }] }],
    [{ from: "c1", lines: [{ item: "mug", price: "501", qty: 2, off: "0" }] }],
    [{ from: "c1", lines: [{ item: "mug", price: "500", qty: 1, off: "0" }] }],
    [{ from: "tax", to: "other", shipRate: "0", lines: [{ item: "mug", price: "500", qty: 2, off: "0", rate: "0" }] }],
  ]) {
    await assert.rejects(
      () => composeCheckoutPricing([baseLine], execution, false, stale, TO),
      /Checkout contention; retry/,
    );
  }

  // MAX_SAFE_INTEGER boundary: exact MAX_SAFE_INTEGER succeeds; exceeding it rejects cleanly.
  const maxSafeStr = String(Number.MAX_SAFE_INTEGER);
  const atBoundary = await composeCheckoutPricing(
    [{ catalogItemId: "max", name: "Max", quantity: 1, unitPrice: { currency: "USD", minor: maxSafeStr } }],
    execution,
    false,
  );
  assert.equal(atBoundary.finalTotal.minor, maxSafeStr);

  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [{ catalogItemId: "max", name: "Max", quantity: 2, unitPrice: { currency: "USD", minor: maxSafeStr } }],
        execution,
        false,
      ),
    /safe integer/,
  );
  await assert.rejects(
    () =>
      composeCheckoutPricing(
        [{ catalogItemId: "max", name: "Max", quantity: 1, unitPrice: { currency: "USD", minor: maxSafeStr } }],
        execution,
        true,
      ),
    /safe integer/,
  );
});
