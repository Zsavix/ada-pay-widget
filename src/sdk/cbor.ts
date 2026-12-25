// Liten CBOR-koder for Cardano-transaksjoner. Ren TS uten Node-avhengigheter.
export type Cbor = bigint | number | string | boolean | null | Uint8Array | Cbor[] | CborMap | CborTag;
export class CborMap {
  constructor(readonly entries: [Cbor, Cbor][] = []) {}
  get(key: number): Cbor | undefined { return this.entries.find(([k]) => k === BigInt(key) || k === key)?.[1]; }
}
export class CborTag {
  constructor(readonly tag: bigint, readonly value: Cbor) {}
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
export const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(hex: string): Uint8Array {
  if (typeof hex !== "string" || hex.length % 2 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("Ugyldig heksadesimal data");
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

function head(major: number, value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 64n) throw new RangeError("CBOR-tall utenfor området");
  const size = value < 24n ? 0 : value < 0x100n ? 1 : value < 0x10000n ? 2 : value < 0x100000000n ? 4 : 8;
  const out = new Uint8Array(1 + size);
  out[0] = (major << 5) | (size === 0 ? Number(value) : 24 + Math.log2(size));
  for (let i = 0; i < size; i++) out[size - i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
}

export function encode(v: Cbor): Uint8Array {
  if (typeof v === "number") v = BigInt(v);
  if (typeof v === "bigint") return v >= 0n ? head(0, v) : head(1, -v - 1n);
  if (typeof v === "boolean") return Uint8Array.of(v ? 0xf5 : 0xf4);
  if (v === null) return Uint8Array.of(0xf6);
  if (v instanceof Uint8Array) return concat([head(2, BigInt(v.length)), v]);
  if (typeof v === "string") {
    const bytes = new TextEncoder().encode(v);
    return concat([head(3, BigInt(bytes.length)), bytes]);
  }
  if (Array.isArray(v)) return concat([head(4, BigInt(v.length)), ...v.map(encode)]);
  if (v instanceof CborTag) return concat([head(6, v.tag), encode(v.value)]);
  return concat([head(5, BigInt(v.entries.length)), ...v.entries.flatMap(([k, x]) => [encode(k), encode(x)])]);
}

/** Leser ett element fra posisjon og gir verdien og posisjonen etter. */
export function decodeAt(data: Uint8Array, at: number, depth = 0): [Cbor, number] {
  if (depth > 32 || at >= data.length) throw new Error("Ugyldig CBOR");
  const first = data[at++]!;
  const major = first >> 5, info = first & 31;
  let value = 0n;
  if (info < 24) value = BigInt(info);
  else if (info <= 27) {
    const size = 1 << (info - 24);
    if (at + size > data.length) throw new Error("Avkortet CBOR");
    for (let i = 0; i < size; i++) value = (value << 8n) | BigInt(data[at++]!);
  } else if (info !== 31 || major < 2 || major > 5) throw new Error("Ugyldig CBOR");
  const open = info === 31;
  const more = (n: number) => {
    if (!open) return BigInt(n) < value;
    if (data[at] !== 0xff) return true;
    at++;
    return false;
  };
  const next = (): Cbor => { const [x, end] = decodeAt(data, at, depth + 1); at = end; return x; };
  switch (major) {
    case 0: return [value, at];
    case 1: return [-value - 1n, at];
    case 2: case 3: {
      let bytes: Uint8Array;
      if (open) {
        const parts: Uint8Array[] = [];
        for (let n = 0; more(n); n++) { const p = next(); parts.push(typeof p === "string" ? new TextEncoder().encode(p) : (p as Uint8Array)); }
        bytes = concat(parts);
      } else {
        const end = at + Number(value);
        if (end > data.length) throw new Error("Avkortet CBOR");
        bytes = data.slice(at, end);
        at = end;
      }
      return [major === 2 ? bytes : new TextDecoder().decode(bytes), at];
    }
    case 4: {
      const list: Cbor[] = [];
      for (let n = 0; more(n); n++) list.push(next());
      return [list, at];
    }
    case 5: {
      const entries: [Cbor, Cbor][] = [];
      for (let n = 0; more(n); n++) entries.push([next(), next()]);
      return [new CborMap(entries), at];
    }
    case 6: return [new CborTag(value, next()), at];
    default:
      if (info === 20 || info === 21) return [info === 21, at];
      if (info === 22 || info === 23) return [null, at];
      throw new Error("CBOR-type som ikke støttes");
  }
}

export function decode(data: Uint8Array): Cbor {
  const [value, end] = decodeAt(data, 0);
  if (end !== data.length) throw new Error("Ekstra data etter CBOR");
  return value;
}
