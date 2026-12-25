import { createHmac, timingSafeEqual } from "node:crypto";

export function signWebhookPayload(secret: string, body: string, timestamp: number): string {
  if (secret.length < 16) throw new Error("Webhook-hemmeligheten må ha minst 16 tegn");
  return "sha256=" + createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
}

export interface VerifyWebhookInput {
  secret: string;
  /** Rå forespørselstekst, før JSON.parse. */
  body: string;
  /** X-AdaPay-Signature */
  signature: string | undefined;
  /** X-AdaPay-Timestamp (unix-sekunder) */
  timestamp: string | undefined;
  toleranceSeconds?: number;
  now?: number;
}

/** false ved feil signatur eller tidsstempel utenfor replay-vinduet. Dedupliser i tillegg på deliveryId i kroppen. */
export function verifyWebhookSignature(input: VerifyWebhookInput): boolean {
  const { secret, body, signature, timestamp, toleranceSeconds = 300, now = Date.now() } = input;
  if (!signature || !timestamp || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhookPayload(secret, body, Number(timestamp)));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
