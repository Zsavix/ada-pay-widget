const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= gen[i]!;
  }
  return chk;
}
const expand = (hrp: string) => [...hrp].map((c) => c.charCodeAt(0) >> 5).concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31));

function convertBits(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] {
  let acc = 0, bits = 0;
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    acc = ((acc << from) | data[i]!) & 0xffffff;
    bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & ((1 << to) - 1)); }
  }
  if (pad && bits > 0) out.push((acc << (to - bits)) & ((1 << to) - 1));
  return out;
}

export function encodeBech32(hrp: string, bytes: Uint8Array): string {
  const words = convertBits(bytes, 8, 5, true);
  const mod = polymod(expand(hrp).concat(words, [0, 0, 0, 0, 0, 0])) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return hrp + "1" + words.concat(checksum).map((w) => CHARSET[w]).join("");
}

/** Adressebytene til en gyldig Preprod-adresse (bech32 -> rå bytes slik de står i en transaksjon). */
export function preprodAddressBytes(address: string): Uint8Array {
  if (!isPreprodAddress(address)) throw new Error("Ikke en gyldig Preprod-adresse");
  const words = [...address.slice("addr_test1".length, -6)].map((c) => CHARSET.indexOf(c));
  return Uint8Array.from(convertBits(words, 5, 8, false));
}

/** Gyldig testnett-betalingsadresse: riktig sjekksum, prefiks addr_test og nettverks-id 0. */
export function isPreprodAddress(address: string): boolean {
  if (!/^addr_test1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{20,200}$/.test(address)) return false;
  const words = [...address.slice("addr_test1".length)].map((c) => CHARSET.indexOf(c));
  if (polymod(expand("addr_test").concat(words)) !== 1) return false;
  const bytes = convertBits(words.slice(0, -6), 5, 8, false);
  const header = bytes[0];
  return header !== undefined && (header & 0x0f) === 0 && header >> 4 <= 7 && bytes.length >= 29;
}
