export const LOVELACE_PER_ADA = 1_000_000n;
const RATE_SCALE = 100_000_000n; // 8 desimaler på kursen

/** NOK -> øre. Avviser mer enn to desimaler, negative og uendelige tall. */
export function nokToOre(amountNok: number): bigint {
  const ore = Math.round(amountNok * 100);
  if (!Number.isFinite(amountNok) || amountNok <= 0 || !Number.isSafeInteger(ore) || Math.abs(amountNok * 100 - ore) > 1e-6) {
    throw new RangeError("Ugyldig NOK-beløp: " + amountNok);
  }
  return BigInt(ore);
}

/** Desimalstreng -> heltall skalert med 1e8. Flere desimaler kuttes. */
export function parseRate(rate: string): bigint {
  const m = /^(\d{1,9})(?:\.(\d+))?$/.exec(rate);
  if (!m) throw new RangeError("Ugyldig kurs: " + rate);
  const scaled = BigInt(m[1]!) * RATE_SCALE + BigInt((m[2] ?? "").slice(0, 8).padEnd(8, "0"));
  if (scaled <= 0n) throw new RangeError("Kursen må være positiv");
  return scaled;
}

/** Runder alltid opp til nærmeste lovelace, så selger aldri får mindre enn prisen. */
export function nokToLovelace(amountNok: number, adaNok: string): bigint {
  const numerator = nokToOre(amountNok) * LOVELACE_PER_ADA * RATE_SCALE;
  const denominator = 100n * parseRate(adaNok);
  return (numerator + denominator - 1n) / denominator;
}

/** 37692308n -> "37.692308" */
export function formatAda(lovelace: bigint | string): string {
  const v = BigInt(lovelace);
  return (v / LOVELACE_PER_ADA).toString() + "." + (v % LOVELACE_PER_ADA).toString().padStart(6, "0");
}

/**
 * Unikt beløp på delt mottakeradresse: rund opp til 1000 lovelace og legg til 1-999.
 * Påslaget er under 0,002 ADA og gjør at betalingen kan kobles til riktig ordre uten metadata.
 */
export function uniqueAmount(base: bigint, taken: ReadonlySet<string>, random: () => number = Math.random): bigint {
  const rounded = ((base + 999n) / 1000n) * 1000n;
  const start = Math.floor(random() * 999);
  for (let block = 0n; block < 10n; block++) {
    for (let i = 0; i < 999; i++) {
      const candidate = rounded + block * 1000n + BigInt(((start + i) % 999) + 1);
      if (!taken.has(candidate.toString())) return candidate;
    }
  }
  throw new Error("Ingen ledige unike beløp - for mange åpne ordrer med samme pris");
}
