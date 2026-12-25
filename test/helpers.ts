import { createServer, type IncomingHttpHeaders } from "node:http";
import { AdaPay, encodeBech32, MemoryStore, type AdaPayConfig, type IncomingPayment, type Order, type PaymentVerifier } from "../src/sdk/index.js";

export const ADDRESS = encodeBech32("addr_test", Buffer.concat([Buffer.from([0x60]), Buffer.alloc(28, 7)]));
export const SECRET = "test-hemmelighet-bare-i-minnet-123";

export function clock(start = Date.parse("2026-12-25T12:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

export class FakeVerifier implements PaymentVerifier {
  payments: IncomingPayment[] = [];
  fail = false;
  calls = 0;
  async incomingPayments(_order: Order) {
    this.calls++;
    if (this.fail) throw new Error("Koios nede");
    return structuredClone(this.payments);
  }
  async minPaymentLovelace() { return 1_000_000n; }
}

export function setup(overrides: Partial<AdaPayConfig> = {}) {
  const time = clock();
  const verifier = new FakeVerifier();
  const store = overrides.store ?? new MemoryStore();
  const pay = new AdaPay({
    products: [{ id: "pdf", name: "PDF-guide", amountNok: 99 }, { id: "liten", name: "For liten", amountNok: 0.5 }],
    store,
    verifier,
    rates: { getRate: async () => ({ adaNok: "1.30000000", source: "testkurs", fetchedAt: new Date(time.now()).toISOString() }) },
    recipientAddress: ADDRESS,
    checkIntervalMs: 0,
    now: time.now,
    ...overrides,
  });
  const incoming = (order: Order, extra: Partial<IncomingPayment> = {}): IncomingPayment => ({
    txHash: "a".repeat(64), lovelace: BigInt(order.amountLovelace), confirmations: 3, blockTime: Math.floor(time.now() / 1000), messages: [order.reference], ...extra,
  });
  return { pay, verifier, store, time, incoming };
}

export async function receiver(statusFor: (attempt: number) => number = () => 200) {
  const got: { headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { got.push({ headers: req.headers, body }); res.writeHead(statusFor(got.length)).end(); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  // En feilet test skal ikke holde prosessen i live.
  server.unref();
  return { got, url: "http://127.0.0.1:" + port + "/hook", close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}
