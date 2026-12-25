import { test } from "node:test";
import assert from "node:assert/strict";
import jsQR from "jsqr";
import { cachedRate, coinGeckoRate, encodeBech32, formatAda, isPreprodAddress, krakenEcbRate, nokToLovelace, nokToOre, uniqueAmount } from "../../src/sdk/index.js";
import { qrMatrix, qrSvg } from "../../src/widget/qr.js";
import { ADDRESS } from "../helpers.js";

test("NOK -> lovelace er eksakt og runder opp", () => {
  assert.equal(nokToLovelace(13, "1.3"), 10_000_000n);
  assert.equal(nokToLovelace(49, "1.30000000"), 37_692_308n);
  assert.equal(nokToLovelace(0.01, "3"), 3334n);
  assert.equal(nokToLovelace(199, "0.00000001"), 19_900_000_000_000_000n);
  assert.equal(nokToOre(0.29), 29n);
  assert.equal(formatAda(37_692_308n), "37.692308");
  assert.equal(formatAda("5"), "0.000005");
});

test("ugyldige beløp og kurser avvises", () => {
  for (const bad of [0, -1, NaN, Infinity, 1.005]) assert.throws(() => nokToOre(bad), RangeError);
  for (const bad of ["0", "-1", "1,3", "1e5", ""]) assert.throws(() => nokToLovelace(10, bad), RangeError);
});

test("unikt beløp kolliderer aldri og legger på under 0,002 ADA", () => {
  const taken = new Set<string>();
  for (let i = 0; i < 1500; i++) {
    const v = uniqueAmount(37_692_308n, taken, () => 0);
    assert.ok(!taken.has(v.toString()));
    assert.ok(v > 37_692_308n && v < 37_692_308n + 4000n);
    taken.add(v.toString());
  }
});

test("bare gyldige Preprod-adresser godtas", () => {
  assert.ok(isPreprodAddress(ADDRESS));
  assert.ok(isPreprodAddress("addr_test1qr2n5fj4xc89jg53kr28ljf83xkmwzuwxmz77wpy96m0jtxv0ljjhl4ncca9sux8q53mmfulaeml0t5kku3sng08cxpsyqc09f"));
  const mainnetHeader = encodeBech32("addr_test", Buffer.concat([Buffer.from([0x61]), Buffer.alloc(28, 7)]));
  assert.equal(isPreprodAddress(mainnetHeader), false);
  assert.equal(isPreprodAddress(encodeBech32("addr", Buffer.concat([Buffer.from([0x61]), Buffer.alloc(28, 7)]))), false);
  assert.equal(isPreprodAddress(ADDRESS.slice(0, -1) + (ADDRESS.endsWith("q") ? "p" : "q")), false);
});

test("QR-koden kan dekodes til betalingslenken", () => {
  const uri = "web+cardano:" + ADDRESS + "?amount=37.692308";
  const m = qrMatrix(uri);
  const scale = 4, size = (m.length + 8) * scale;
  const px = new Uint8ClampedArray(size * size * 4).fill(255);
  m.forEach((row, y) => row.forEach((dark, x) => {
    if (!dark) return;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const i = (((y + 4) * scale + dy) * size + (x + 4) * scale + dx) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }));
  const decode = jsQR as unknown as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;
  assert.equal(decode(px, size, size)?.data, uri);
  assert.match(qrSvg(uri), /^<svg [^>]*viewBox/);
  assert.doesNotMatch(qrSvg(uri), /href|<image/);
});

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("kurs: CoinGecko, fallback til Kraken x ECB, og 60 s cache", async () => {
  let t = 1_800_000_000_000, geckoCalls = 0, down = false;
  const fake = (async (url: string) => {
    if (url.includes("coingecko")) { geckoCalls++; return down ? reply({}, 429) : reply({ cardano: { nok: 1.3012, last_updated_at: t / 1000 } }); }
    if (url.includes("kraken")) return reply({ result: { ADAEUR: { c: ["0.122", "1"] } } });
    return reply({ date: "2026-12-24", rates: { NOK: 10.664 } });
  }) as unknown as typeof fetch;
  const rates = cachedRate([coinGeckoRate(fake, () => t), krakenEcbRate(fake, () => t)], 60_000, () => t);
  const first = await rates.getRate();
  assert.equal(first.adaNok, "1.30120000");
  assert.match(first.source, /CoinGecko/);
  assert.equal(first.fetchedAt, new Date(t).toISOString());
  t += 59_000;
  await rates.getRate();
  assert.equal(geckoCalls, 1);
  t += 2000;
  down = true;
  const second = await rates.getRate();
  assert.equal(second.adaNok, "1.30100800");
  assert.match(second.source, /Kraken.*2026-12-24/);
});

test("kurs: gammel eller ugyldig kurs brukes ikke", async () => {
  const stale = (async () => reply({ cardano: { nok: 1.3, last_updated_at: 1000 } })) as unknown as typeof fetch;
  await assert.rejects(cachedRate([coinGeckoRate(stale)]).getRate(), /eldre enn/);
  const zero = (async () => reply({ cardano: { nok: 0, last_updated_at: Date.now() / 1000 } })) as unknown as typeof fetch;
  await assert.rejects(cachedRate([coinGeckoRate(zero)]).getRate(), /Ugyldig kurs/);
});
