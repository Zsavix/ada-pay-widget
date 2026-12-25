import { randomBytes } from "node:crypto";
import type { Decision, Order, OrderEvent, Product, PublicOrder, Refund, RefundEvent, ReviewItem, ReviewReason, WebhookDelivery } from "./types.js";
import type { Claim, OrderStore } from "./store.js";
import type { IncomingPayment, PaymentVerifier } from "./verifier.js";
import type { RateProvider } from "./rate.js";
import { formatAda, nokToLovelace, nokToOre, uniqueAmount } from "./money.js";
import { isPreprodAddress } from "./address.js";
import { createReceipt, MERCHANT_NAME } from "./receipt.js";
import { signWebhookPayload } from "./webhook.js";
import { attribute, evaluate, isLate, primaryReason, reviewItem, type Attribution } from "./review.js";

export interface AdaPayConfig {
  products: Product[];
  store: OrderStore;
  verifier: PaymentVerifier;
  rates: RateProvider;
  /** Delt Preprod-adresse: bare ordrereferansen i metadata 674 kobler sikkert; unikt beløp peker bare ut en kandidat til kontroll. */
  recipientAddress?: string;
  /** Alternativ: egen adresse per ordre (da fanges også delbetalinger uten referanse). */
  addressForOrder?: (orderId: string) => Promise<string> | string;
  expiresInSeconds?: number;
  /** Ventetid etter utløp før ordren lukkes, så indekseringen rekker å se en betaling i siste liten. */
  expiryGraceSeconds?: number;
  minConfirmations?: number;
  webhook?: { url: string; secret: string };
  /** Ventetid i ms før forsøk nr. 2, 3, ... */
  retryDelaysMs?: number[];
  /** Minste tid mellom to kjedeoppslag for samme ordre. */
  checkIntervalMs?: number;
  merchantName?: string;
  /**
   * Hvor lenge etter fristen en BETALT ordre alene holder adressen under overvåking (ekstra betalinger).
   * Ubetalte ordrer overvåkes uten tidsgrense til de er betalt, godkjent eller avvist.
   */
  extraWatchSeconds?: number;
  /** Grunnintervall for adresser uten åpne ordrer. Ganges med 12 etter ett døgn og 72 etter en uke. */
  closedCheckIntervalMs?: number;
  /** Hvor lenge etter fristen en ubetalt, utløpt ordre arkiveres. Standard 30 døgn. */
  archiveAfterMs?: number;
  /** Gyldighetstid (TTL) for en refusjonstransaksjon. */
  refundTtlSeconds?: number;
  now?: () => number;
  fetch?: typeof fetch;
}

export class AdaPayError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const OPEN = new Set<Order["status"]>(["pending", "confirming"]);
const DAY = 86_400_000;
/** Overlapp mot forrige skanning, så forsinket indeksering og omorganiseringer fanges opp. */
const RESCAN_OVERLAP_MS = DAY;

export type ReviewCase = ReviewItem & { approvable: boolean; blockedReason: string | null; refundLovelace: string | null; refundBlockedReason: string | null };
export type RefundRecord = Refund & { events: RefundEvent[] };
export interface RefundInput extends DecisionInput {
  returnAddress: string;
}
/** Ventetid etter TTL før en innsendt refusjon som ikke finnes på kjeden kan frigis. */
const REFUND_RELEASE_GRACE_MS = 600_000;
interface RefundQuote { rule: Refund["rule"]; lovelace: bigint; sources: string[]; reviewIds: string[] }
export interface DecisionInput {
  reviewer: string;
  note: string;
  role?: Decision["role"];
}

export class AdaPay {
  readonly config: AdaPayConfig;
  #now: () => number;
  #fetch: typeof fetch;
  #scans = new Map<string, Promise<void>>();
  #scannedAt = new Map<string, number>();
  #delivering: Promise<void> | undefined;
  #deliverAgain = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;

  constructor(config: AdaPayConfig) {
    if (!config.recipientAddress && !config.addressForOrder) throw new Error("Mottakeradresse mangler");
    if (config.recipientAddress && !isPreprodAddress(config.recipientAddress)) throw new Error("Mottakeradressen må være en gyldig Preprod-adresse (addr_test1...)");
    for (const p of config.products) nokToOre(p.amountNok);
    if (config.webhook) {
      if (!/^https?:$/.test(new URL(config.webhook.url).protocol)) throw new Error("Webhook må være http(s)");
      signWebhookPayload(config.webhook.secret, "", 0);
    }
    if ((config.minConfirmations ?? 3) < 1) throw new Error("minConfirmations må være minst 1");
    this.config = config;
    this.#now = config.now ?? Date.now;
    this.#fetch = config.fetch ?? fetch;
  }

  product(productId: string): Product | undefined { return this.config.products.find((p) => p.id === productId); }

  async createOrder(productId: string): Promise<Order> {
    const product = this.product(productId);
    if (!product) throw new AdaPayError(404, "Ukjent produkt");
    const c = this.config;
    let rate, minimum;
    try {
      [rate, minimum] = await Promise.all([c.rates.getRate(), c.verifier.minPaymentLovelace()]);
    } catch (e) {
      throw new AdaPayError(503, "Kurs eller kjededata er utilgjengelig: " + (e as Error).message);
    }
    const base = nokToLovelace(product.amountNok, rate.adaNok);
    if (base < minimum) throw new AdaPayError(422, "Beløpet er under Cardanos minste utgang (" + formatAda(minimum) + " ADA)");
    const orderId = "ord_" + randomBytes(16).toString("hex");
    const recipientAddress = c.addressForOrder ? await c.addressForOrder(orderId) : c.recipientAddress!;
    if (!isPreprodAddress(recipientAddress)) throw new Error("Ugyldig Preprod-adresse for ordren");
    const now = this.#now();
    // Ingen await mellom uttak av opptatte beløp og insert, så to ordrer kan ikke få samme beløp.
    const taken = new Set(c.store.list().filter((o) => o.recipientAddress === recipientAddress && this.#watched(o)).map((o) => o.amountLovelace));
    const order: Order = {
      orderId,
      reference: "AP-" + randomBytes(5).toString("hex").toUpperCase(),
      productId: product.id,
      productName: product.name,
      amountNok: product.amountNok,
      rate,
      amountLovelace: (c.addressForOrder ? base : this.#uniqueAmount(base, taken, recipientAddress)).toString(),
      recipientAddress,
      dedicatedAddress: Boolean(c.addressForOrder),
      network: "preprod",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (c.expiresInSeconds ?? 900) * 1000).toISOString(),
      minConfirmations: c.minConfirmations ?? 3,
      status: "pending",
      txHash: null,
      confirmations: 0,
      paidLovelace: "0",
      reviewReason: null,
      missingLovelace: "0",
      overpaidLovelace: "0",
      paidAt: null,
      claimedByOrderId: null,
      simulated: false,
      receipt: null,
      webhookUrl: c.webhook?.url ?? null,
      version: 0,
    };
    c.store.insert(order);
    return order;
  }

  getOrder(orderId: string): Order {
    const order = this.config.store.get(orderId);
    if (!order) throw new AdaPayError(404, "Fant ikke ordren");
    return order;
  }

  publicOrder(order: Order): PublicOrder {
    const { webhookUrl: _url, version: _version, claimedByOrderId: _claimed, ...rest } = order;
    return { ...rest, paymentUri: "web+cardano:" + order.recipientAddress + "?amount=" + formatAda(order.amountLovelace), serverTime: new Date(this.#now()).toISOString() };
  }

  /** Ordrer vi fortsatt leter etter betalinger til. Ubetalte og uavgjorte slipper aldri ut på tid. */
  #watched(o: Order): boolean {
    if (o.status === "rejected") return false;
    if (o.status === "paid") return this.#now() < Date.parse(o.expiresAt) + (this.config.extraWatchSeconds ?? 86_400) * 1000;
    return true;
  }

  /** Gamle ubetalte ordrer overvåkes for alltid, men må ikke bruke opp alle unike beløp. */
  #uniqueAmount(base: bigint, taken: ReadonlySet<string>, address: string): bigint {
    try {
      return uniqueAmount(base, taken);
    } catch {
      const recent = this.config.store.list().filter((o) => o.recipientAddress === address && this.#watched(o) && this.#now() - Date.parse(o.expiresAt) < 7 * DAY);
      return uniqueAmount(base, new Set(recent.map((o) => o.amountLovelace)));
    }
  }

  /** Sjeldnere oppslag jo eldre den nyeste fristen på adressen er. */
  #idleInterval(newestExpiry: number): number {
    const base = this.config.closedCheckIntervalMs ?? 300_000;
    const age = this.#now() - newestExpiry;
    return age < DAY ? base : age < 7 * DAY ? base * 12 : base * 72;
  }

  /** Slår opp på kjeden og oppdaterer ordren. Trygg å kalle så ofte man vil. */
  async checkOrder(orderId: string, options: { force?: boolean } = {}): Promise<Order> {
    const order = this.getOrder(orderId);
    if (this.#watched(order)) await this.#scanAddress(order.recipientAddress, options.force ?? false);
    return this.getOrder(orderId);
  }

  /** Alle ordrer på samme adresse vurderes samlet, så hver transaksjon klassifiseres nøyaktig ett sted. */
  async #scanAddress(address: string, force: boolean): Promise<void> {
    const running = this.#scans.get(address);
    if (running) {
      await running;
      if (!force) return;
    }
    const last = this.#scannedAt.get(address);
    if (!force && last !== undefined && this.#now() - last < (this.config.checkIntervalMs ?? 10_000)) return;
    this.#scannedAt.set(address, this.#now());
    const task = this.#scan(address).finally(() => this.#scans.delete(address));
    this.#scans.set(address, task);
    await task;
  }

  async #scan(address: string): Promise<void> {
    const { store } = this.config;
    const watched = store.list().filter((o) => o.recipientAddress === address && this.#watched(o));
    if (!watched.length) return;
    const oldest = watched.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b));
    const startedAt = this.#now();
    // Etter første skanning hentes bare nye transaksjoner (med overlapp), så gamle ordrer ikke gir stadig større oppslag.
    const cursor = store.cursor(address);
    let since = Date.parse(oldest.createdAt);
    if (cursor !== undefined) since = Math.max(since, Math.min(cursor - RESCAN_OVERLAP_MS, ...watched.filter((o) => o.status === "confirming").map((o) => Date.parse(o.createdAt))));
    const incoming = await this.config.verifier.incomingPayments({ ...oldest, createdAt: new Date(since).toISOString() });
    // Alt herfra er synkront, så to skanninger i samme prosess kan ikke blande seg.
    const orders = store.list().filter((o) => o.recipientAddress === address);
    const byOrder = new Map<string, Attribution[]>();
    const duplicates: { orderId: string; attribution: Attribution; original: string }[] = [];
    // Selgers egne refusjoner kan sende veksel tilbake til mottakeradressen. Det er ikke en innbetaling.
    const refundTxs = new Set(store.refunds().map((r) => r.refundTxHash));
    for (const payment of [...incoming].sort((a, b) => a.blockTime - b.blockTime || a.txHash.localeCompare(b.txHash))) {
      if (refundTxs.has(payment.txHash)) continue;
      const found = attribute(payment, orders);
      const registered = store.claimedBy(payment.txHash);
      if (registered === "") continue; // allerede til manuell kontroll, ukoblet
      if (!found.orderIds.length) {
        // Allerede registrert på en ordre (f.eks. oppgitt av kjøper): tell den med der, men aldri som sikker.
        if (registered) byOrder.set(registered, [...(byOrder.get(registered) ?? []), { payment, orderIds: [registered], certain: false }]);
        else this.#unmatched(payment, address);
        continue;
      }
      const owner = registered ?? (found.orderIds.length === 1 ? found.orderIds[0]! : undefined);
      for (const orderId of found.orderIds) {
        if (owner !== undefined && orderId !== owner) duplicates.push({ orderId, attribution: found, original: owner });
        else byOrder.set(orderId, [...(byOrder.get(orderId) ?? []), found]);
      }
      // Tvetydig transaksjon registreres ukoblet, så den aldri kan gjøre opp en ordre senere.
      if (owner === undefined) store.commit({ claims: [{ txHash: payment.txHash, orderId: "" }] });
    }
    for (const order of orders) {
      const attributed = byOrder.get(order.orderId) ?? [];
      if (order.status === "paid" || order.status === "rejected") this.#extraPayments(order, attributed);
      else if (attributed.length) this.#settle(order, order.reviewReason ? this.#withRecorded(order, attributed) : attributed);
      else if (!order.reviewReason && OPEN.has(order.status)) this.#settle(order, attributed);
    }
    for (const d of duplicates) this.#flagDuplicate(d.orderId, d.attribution.payment, d.original, false);
    store.setCursor(address, startedAt);
    this.archiveExpired();
  }

  /** Den aktive køen: ordrer vi forventer noe av. Arkiverte er ute, men adressen deres skannes fortsatt. */
  activeOrders(): Order[] {
    return this.config.store.list().filter((o) => o.status !== "archived" && this.#watched(o));
  }

  /** Flytter gamle, ubetalte og utløpte ordrer til "archived". Returnerer antallet. */
  archiveExpired(): number {
    const after = this.config.archiveAfterMs ?? 30 * DAY;
    const now = this.#now();
    let count = 0;
    for (const o of this.config.store.list()) {
      if (o.status !== "expired" || now - Date.parse(o.expiresAt) < after) continue;
      if (this.config.store.commit({ order: { ...o, status: "archived", archivedAt: new Date(now).toISOString() }, expectedVersion: o.version })) count++;
    }
    return count;
  }

  /** Legger til tidligere registrerte betalinger som ligger utenfor skannevinduet, så summen blir riktig. */
  #withRecorded(order: Order, attributed: Attribution[]): Attribution[] {
    const present = new Set(attributed.map((a) => a.payment.txHash));
    const recorded = this.config.store.reviews()
      .filter((r) => r.orderId === order.orderId && r.claimedByOrderId === null && !present.has(r.txHash))
      .map((r): Attribution => ({
        payment: { txHash: r.txHash, lovelace: BigInt(r.txLovelace), blockTime: Date.parse(r.paidAt) / 1000, confirmations: order.confirmations, messages: [], simulated: r.simulated },
        orderIds: [order.orderId],
        certain: !r.reasons.includes("missing_reference"),
      }));
    return [...recorded, ...attributed];
  }

  #delivery(deliveryId: string, orderId: string, event: OrderEvent, payload: Record<string, unknown>): WebhookDelivery[] {
    const url = this.config.webhook?.url;
    if (!url) return [];
    const body = JSON.stringify({ deliveryId, event, createdAt: new Date(this.#now()).toISOString(), network: "preprod", ...payload });
    return [{ deliveryId, orderId, event, url, body, attempts: 0, nextAttemptAt: this.#now(), state: "queued", lastError: null }];
  }

  /** Fast id per ordre, hendelse og sak: samme hendelse kan aldri køes to ganger. */
  #orderEvent(order: Order, event: OrderEvent, review: ReviewItem | null): WebhookDelivery[] {
    const suffix = event === "order.manual_review" ? "_" + review!.reviewId.slice(3, 15) : "";
    return this.#delivery("whd_" + order.orderId.slice(4) + "_" + event.slice(6) + suffix, order.orderId, event, {
      simulated: order.simulated || review?.simulated === true,
      order: { orderId: order.orderId, productId: order.productId, amountNok: order.amountNok, amountLovelace: order.amountLovelace, paidLovelace: order.paidLovelace, status: order.status, txHash: order.txHash, confirmations: order.confirmations, reviewReason: order.reviewReason, missingLovelace: order.missingLovelace, overpaidLovelace: order.overpaidLovelace },
      review,
      receipt: order.receipt,
    });
  }

  /** Betaling som ikke kan kobles til noen ordre. */
  #unmatched(payment: Attribution["payment"], recipientAddress: string): void {
    const review = reviewItem({ order: null, recipientAddress, payment, reasons: ["missing_reference"], received: payment.lovelace, now: this.#now() });
    const deliveries = this.#delivery("whd_tx_" + review.reviewId.slice(3), "", "order.manual_review", { simulated: review.simulated, order: null, review, receipt: null });
    this.config.store.commit({ claims: [{ txHash: payment.txHash, orderId: "" }], reviews: [review], deliveries });
    void this.deliverDue();
  }

  #settle(order: Order, attributed: Attribution[]): void {
    const result = evaluate(order, attributed, this.#now(), this.config.expiryGraceSeconds ?? 120);
    // En sak som allerede er til kontroll går aldri tilbake, selv om kjeden svarer annerledes.
    if (order.reviewReason && !result.reason) return;
    const next: Order = {
      ...order,
      status: result.status,
      // Delbetaling er ikke lenger riktig årsak når det er kommet mer penger; alle andre årsaker blir stående.
      reviewReason: result.reason === null ? null : primaryReason([...result.reasons, ...(order.reviewReason && order.reviewReason !== "underpayment" ? [order.reviewReason] : [])]),
      paidLovelace: result.paidLovelace.toString(),
      missingLovelace: result.reason ? result.missingLovelace.toString() : "0",
      overpaidLovelace: result.overpaidLovelace.toString(),
      confirmations: result.confirmations,
      txHash: result.txHash ?? (order.reviewReason ? order.txHash : null),
      paidAt: result.paidAt ?? (order.reviewReason ? order.paidAt : null),
      simulated: order.simulated || attributed.some((a) => a.payment.simulated === true),
    };
    if (next.reviewReason) next.status = next.reviewReason === "underpayment" && BigInt(next.missingLovelace) > 0n ? "underpaid" : "manual_review";
    const unchanged = (["status", "reviewReason", "paidLovelace", "confirmations", "txHash"] as const).every((k) => next[k] === order[k]);
    if (unchanged) return;
    const now = this.#now();
    if (next.status === "paid") next.receipt = createReceipt(next, new Date(now).toISOString(), this.config.merchantName ?? MERCHANT_NAME);
    const known = new Set(this.config.store.reviews().map((r) => r.reviewId));
    const reviews = result.reason
      ? attributed.map((a) => reviewItem({ order: next, payment: a.payment, reasons: result.reasons, received: result.paidLovelace, now })).filter((r) => !known.has(r.reviewId))
      : [];
    const deliveries: WebhookDelivery[] = [];
    if (next.status === "paid") deliveries.push(...this.#orderEvent(next, "order.paid", null));
    if (next.status === "expired") deliveries.push(...this.#orderEvent(next, "order.expired", null));
    if (next.status === "underpaid") deliveries.push(...this.#orderEvent(next, "order.underpaid", reviews.at(-1) ?? null));
    if (next.status === "manual_review" && reviews.length) deliveries.push(...this.#orderEvent(next, "order.manual_review", reviews.at(-1)!));
    // Sikre koblinger registreres med en gang, også mens vi venter på bekreftelser.
    const claims: Claim[] = attributed.filter((a) => a.orderIds.length === 1).map((a) => ({ txHash: a.payment.txHash, orderId: order.orderId }));
    if (this.config.store.commit({ order: next, expectedVersion: order.version, claims, reviews, deliveries }) && deliveries.length) void this.deliverDue();
  }

  /** Flere transaksjoner til en ordre som allerede er betalt: kvitteringen står, men pengene må avklares. */
  #extraPayments(order: Order, attributed: Attribution[]): void {
    const known = new Set(this.config.store.reviews().map((r) => r.reviewId));
    let received = BigInt(order.paidLovelace);
    const used = new Set([order.status === "paid" ? order.txHash : null, ...this.config.store.decisions().filter((d) => d.orderId === order.orderId).flatMap((d) => d.usedTxHashes)]);
    for (const a of attributed) {
      if (used.has(a.payment.txHash)) continue;
      received += a.payment.lovelace;
      const reasons: ReviewReason[] = order.status === "rejected" ? ["late_payment"] : ["overpayment"];
      if (order.status === "paid" && isLate(order, a.payment)) reasons.push("late_payment");
      if (!a.certain) reasons.push("missing_reference");
      const review = reviewItem({ order, payment: a.payment, reasons, received, now: this.#now() });
      if (known.has(review.reviewId)) continue;
      this.config.store.commit({ claims: [{ txHash: a.payment.txHash, orderId: order.orderId }], reviews: [review], deliveries: this.#orderEvent(order, "order.manual_review", review) });
      void this.deliverDue();
    }
  }

  /** Transaksjonen tilhører en annen ordre: flagg denne, rør aldri den opprinnelige. */
  #flagDuplicate(orderId: string, payment: { txHash: string; lovelace: bigint; blockTime: number; simulated?: boolean }, original: string, buyerClaim: boolean): void {
    const order = this.getOrder(orderId);
    const review = reviewItem({ order, payment, reasons: ["duplicate_tx"], received: BigInt(order.paidLovelace), now: this.#now(), claimedByOrderId: original, buyerClaim });
    if (this.config.store.reviews().some((r) => r.reviewId === review.reviewId)) return;
    const closed = order.status === "paid" || order.status === "rejected";
    const next: Order = closed ? order : {
      ...order, status: "manual_review", reviewReason: "duplicate_tx", claimedByOrderId: original, txHash: payment.txHash, paidAt: review.paidAt,
      missingLovelace: review.missingLovelace, simulated: order.simulated || review.simulated,
    };
    if (this.config.store.commit({ order: next, expectedVersion: order.version, reviews: [review], deliveries: this.#orderEvent(next, "order.manual_review", review) })) void this.deliverDue();
  }

  /**
   * Kjøperen oppgir transaksjons-ID. Gir aldri godkjenning: enten manuell kontroll (mangler referanse)
   * eller duplikat. Transaksjonen må allerede være sett på mottakeradressen.
   */
  async claimTransaction(orderId: string, txHash: string): Promise<Order> {
    const hash = txHash.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new AdaPayError(400, "Transaksjons-ID skal være 64 heksadesimale tegn");
    try {
      await this.checkOrder(orderId, { force: true });
    } catch (e) {
      if (e instanceof AdaPayError) throw e;
      throw new AdaPayError(503, "Får ikke sjekket kjeden akkurat nå. Prøv igjen.");
    }
    const { store } = this.config;
    const order = this.getOrder(orderId);
    const owner = store.claimedBy(hash);
    if (owner === orderId) return order;
    if (store.refunds().some((r) => r.status !== "cancelled" && r.sourceTxHashes.includes(hash))) throw new AdaPayError(409, "Selger har reservert eller gjennomført refusjon av denne transaksjonen");
    if (store.decisions().some((d) => d.action === "rejected" && d.orderId === null && d.txHash === hash)) throw new AdaPayError(409, "Selger har allerede avvist denne transaksjonen");
    if (order.status === "paid") throw new AdaPayError(409, "Ordren er allerede betalt");
    if (order.status === "rejected") throw new AdaPayError(409, "Ordren er avsluttet av selger. Lag en ny ordre.");
    const seen = store.reviews().find((r) => r.txHash === hash);
    const source = owner ? store.get(owner) : undefined;
    if (owner === undefined || (owner === "" && !seen)) throw new AdaPayError(404, "Fant ikke transaksjonen på mottakeradressen ennå");
    const payment = seen
      ? { txHash: hash, lovelace: BigInt(seen.txLovelace), blockTime: Date.parse(seen.paidAt) / 1000, simulated: seen.simulated }
      : { txHash: hash, lovelace: BigInt(source!.paidLovelace), blockTime: Date.parse(source!.paidAt!) / 1000, simulated: source!.simulated };
    // En tvetydig transaksjon hører allerede til andre ordrers kontrollsaker.
    const linked = owner === "" ? store.reviews().filter((r) => r.txHash === hash && r.orderId) : [];
    if (linked.some((r) => r.orderId === orderId)) return order;
    const original = owner || linked[0]?.orderId;
    if (original) this.#flagDuplicate(orderId, payment, original, true);
    else {
      const received = BigInt(order.paidLovelace) + payment.lovelace;
      const reasons: ReviewReason[] = ["missing_reference"];
      if (order.status === "expired" || order.status === "archived" || isLate(order, { ...payment, confirmations: 0, messages: [] })) reasons.push("late_payment");
      if (received > BigInt(order.amountLovelace)) reasons.push("overpayment");
      if (received < BigInt(order.amountLovelace)) reasons.push("underpayment");
      const review = reviewItem({ order, payment, reasons, received, now: this.#now(), buyerClaim: true });
      const next: Order = {
        ...order, status: "manual_review", reviewReason: primaryReason([...reasons, ...(order.reviewReason && order.reviewReason !== "underpayment" ? [order.reviewReason] : [])]), txHash: hash, paidAt: review.paidAt, paidLovelace: review.receivedLovelace,
        missingLovelace: review.missingLovelace, overpaidLovelace: review.overpaidLovelace, simulated: order.simulated || review.simulated,
      };
      if (store.commit({ order: next, expectedVersion: order.version, claims: [{ txHash: hash, orderId }], reviews: [review], deliveries: this.#orderEvent(next, "order.manual_review", review) })) void this.deliverDue();
    }
    return this.getOrder(orderId);
  }

  /** Alt som venter på et menneske. Ukoblede saker skjules når noen har knyttet transaksjonen til en ordre. */
  manualReview(): ReviewCase[] {
    const all = this.config.store.reviews();
    const closed = new Set(this.config.store.decisions().flatMap((d) => d.closedReviewIds));
    const attached = new Set(all.filter((r) => r.orderId).map((r) => r.txHash));
    return all.filter((r) => !closed.has(r.reviewId) && (r.orderId || !attached.has(r.txHash))).map((r) => {
      const blockedReason = this.#blocked(r);
      const quote = this.#refundQuote(r);
      return { ...r, approvable: blockedReason === null, blockedReason, refundLovelace: typeof quote === "string" ? null : quote.lovelace.toString(), refundBlockedReason: typeof quote === "string" ? quote : null };
    });
  }

  decisions(): Decision[] { return this.config.store.decisions(); }

  /** Åpne saker på samme ordre som gjelder ordrens egne penger (ikke duplikater). */
  #siblings(item: ReviewItem): ReviewItem[] {
    const closed = new Set(this.config.store.decisions().flatMap((d) => d.closedReviewIds));
    return this.config.store.reviews().filter((r) => r.orderId === item.orderId && !closed.has(r.reviewId));
  }

  /** null når saken kan godkjennes, ellers forklaringen. */
  #blocked(item: ReviewItem): string | null {
    const { store } = this.config;
    if (!item.orderId) return "Transaksjonen er ikke koblet til noen ordre.";
    if (item.reasons.includes("duplicate_tx")) return "Transaksjonen er brukt på en annen ordre. Kan bare avvises.";
    const order = this.getOrder(item.orderId);
    if (order.status === "paid") return "Ordren er allerede betalt. Ekstra betaling avklares utenfor systemet; lukk saken.";
    if (order.status === "rejected") return "Ordren er allerede avvist.";
    const own = this.#siblings(item).filter((r) => !r.reasons.includes("duplicate_tx"));
    if (own.some((r) => ![undefined, "", order.orderId].includes(store.claimedBy(r.txHash)))) return "Transaksjonen tilhører en annen ordre.";
    const hashes = new Set(own.map((r) => r.txHash));
    if (store.refunds().some((f) => f.status !== "cancelled" && f.sourceTxHashes.some((h) => hashes.has(h)))) return "Refusjon er reservert eller gjennomført. Kan ikke godkjennes.";
    if (store.decisions().some((d) => d.action === "rejected" && hashes.has(d.txHash) && (d.orderId === null || d.orderId === order.orderId))) return "Transaksjonen er allerede avvist.";
    const received = [...new Map(own.map((r) => [r.txHash, BigInt(r.txLovelace)])).values()].reduce((a, b) => a + b, 0n);
    if (received < BigInt(order.amountLovelace)) return "Delbetaling: mottatt beløp dekker ikke prisen.";
    return null;
  }

  #openCase(reviewId: string): ReviewItem {
    const item = this.config.store.reviews().find((r) => r.reviewId === reviewId);
    if (!item) throw new AdaPayError(404, "Fant ikke saken");
    if (this.config.store.decisions().some((d) => d.closedReviewIds.includes(reviewId))) throw new AdaPayError(409, "Saken er allerede avgjort");
    return item;
  }

  #decisionInput(input: DecisionInput): { reviewer: string; note: string; role: Decision["role"] } {
    const reviewer = String(input.reviewer ?? "").trim(), note = String(input.note ?? "").trim();
    if (!reviewer || reviewer.length > 80) throw new AdaPayError(400, "reviewer må oppgis (1-80 tegn)");
    if (note.length < 3 || note.length > 500) throw new AdaPayError(400, "note (begrunnelse) må oppgis (3-500 tegn)");
    return { reviewer, note, role: input.role ?? "seller_token" };
  }

  /** Selger godkjenner: transaksjonene sjekkes på kjeden på nytt, og alt lagres i én atomisk commit. */
  async approveReview(reviewId: string, input: DecisionInput): Promise<{ decision: Decision; order: Order }> {
    const who = this.#decisionInput(input);
    const first = this.#openCase(reviewId);
    const early = this.#blocked(first);
    if (early) throw new AdaPayError(409, early);
    let chain: IncomingPayment[];
    try {
      await this.checkOrder(first.orderId!, { force: true });
      this.#openCase(reviewId); // noen kan ha avgjort saken mens vi ventet
      const own = this.#siblings(first).filter((r) => !r.reasons.includes("duplicate_tx"));
      const oldest = Math.min(...own.map((r) => Date.parse(r.paidAt)));
      chain = await this.config.verifier.incomingPayments({ ...this.getOrder(first.orderId!), createdAt: new Date(oldest).toISOString() });
    } catch (e) {
      if (e instanceof AdaPayError) throw e;
      console.error("AdaPay godkjenning feilet:", (e as Error).message);
      throw new AdaPayError(503, "Får ikke sjekket kjeden akkurat nå. Prøv igjen.");
    }
    // Alt herfra er synkront: les på nytt etter ventingen og skriv i én commit.
    const item = this.#openCase(reviewId);
    const blocked = this.#blocked(item);
    if (blocked) throw new AdaPayError(409, blocked);
    const order = this.getOrder(item.orderId!);
    const open = this.#siblings(item);
    const hashes = [...new Set(open.filter((r) => !r.reasons.includes("duplicate_tx")).map((r) => r.txHash))];
    const found = hashes.map((h) => chain.find((p) => p.txHash === h));
    if (found.some((p) => !p)) throw new AdaPayError(409, "Finner ikke transaksjonen på kjeden nå. Godkjenn ikke før den vises igjen.");
    const payments = (found as IncomingPayment[]).sort((a, b) => a.blockTime - b.blockTime);
    const confirmations = Math.min(...payments.map((p) => p.confirmations));
    if (confirmations < order.minConfirmations) throw new AdaPayError(409, "Vent på bekreftelser: " + confirmations + " av " + order.minConfirmations);
    const received = payments.reduce((sum, p) => sum + p.lovelace, 0n);
    const required = BigInt(order.amountLovelace);
    if (received < required) throw new AdaPayError(409, "Delbetaling: mottatt beløp dekker ikke prisen.");
    const now = new Date(this.#now()).toISOString();
    const last = payments.at(-1)!;
    const next: Order = {
      ...order, status: "paid", resolution: "approved", txHash: last.txHash, paidAt: new Date(last.blockTime * 1000).toISOString(), confirmations,
      paidLovelace: received.toString(), missingLovelace: "0", overpaidLovelace: (received - required).toString(),
      simulated: order.simulated || payments.some((p) => p.simulated === true),
    };
    next.receipt = createReceipt(next, now, this.config.merchantName ?? MERCHANT_NAME, { reviewId, reason: item.reason });
    const decision: Decision = {
      reviewId, closedReviewIds: open.map((r) => r.reviewId), orderId: order.orderId, action: "approved", ...who, decidedAt: now,
      originalReason: item.reason, txHash: item.txHash, usedTxHashes: hashes, expectedLovelace: order.amountLovelace, receivedLovelace: next.paidLovelace, simulated: next.simulated,
    };
    const ok = this.config.store.commit({
      order: next, expectedVersion: order.version, decision,
      claims: hashes.map((txHash) => ({ txHash, orderId: order.orderId })),
      deliveries: this.#orderEvent(next, "order.paid", null),
    });
    if (!ok) throw new AdaPayError(409, "Saken eller ordren ble endret i mellomtiden. Last inn på nytt.");
    void this.deliverDue();
    return { decision, order: this.getOrder(order.orderId) };
  }

  /** Selger avviser: saken lukkes uten kvittering. Refusjon er et eget steg. */
  async rejectReview(reviewId: string, input: DecisionInput): Promise<{ decision: Decision; order: Order | null }> {
    const who = this.#decisionInput(input);
    const item = this.#openCase(reviewId);
    if (this.config.store.refunds().some((f) => (f.status === "reserved" || f.status === "submitted") && f.reviewIds.includes(reviewId))) throw new AdaPayError(409, "Refusjon pågår. Fullfør eller avbryt den først.");
    const order = item.orderId ? this.getOrder(item.orderId) : null;
    const open = order ? this.#siblings(item) : [item];
    const settled = order?.status === "paid" || order?.status === "rejected";
    // Et avvist duplikat skal ikke lukke ordrens egne saker.
    const onlyThis = !order || settled || (item.reasons.includes("duplicate_tx") && open.some((r) => !r.reasons.includes("duplicate_tx")));
    const closing = onlyThis ? [item] : open;
    const now = new Date(this.#now()).toISOString();
    const next: Order | null = order && !onlyThis ? { ...order, status: "rejected", resolution: "rejected" } : null;
    const decision: Decision = {
      reviewId, closedReviewIds: closing.map((r) => r.reviewId), orderId: item.orderId, action: "rejected", ...who, decidedAt: now,
      originalReason: item.reason, txHash: item.txHash, usedTxHashes: [], expectedLovelace: item.expectedLovelace, receivedLovelace: item.receivedLovelace, simulated: item.simulated,
    };
    const current = next ?? order;
    const deliveries = this.#delivery("whd_" + reviewId.slice(3) + "_rejected", item.orderId ?? "", "order.manual_review_rejected", {
      simulated: item.simulated,
      order: current && { orderId: current.orderId, productId: current.productId, amountNok: current.amountNok, status: current.status, reviewReason: current.reviewReason },
      review: item, decision, receipt: null,
    });
    const ok = this.config.store.commit({ ...(next ? { order: next, expectedVersion: order!.version } : {}), decision, deliveries });
    if (!ok) throw new AdaPayError(409, "Saken eller ordren ble endret i mellomtiden. Last inn på nytt.");
    void this.deliverDue();
    return { decision, order: item.orderId ? this.getOrder(item.orderId) : null };
  }

  /**
   * Hva kan refunderes for en sak? Betalt ordre: bare det overskytende av betalingen som gjorde den opp,
   * eller hele en ekstra betaling. Alt annet: hele det mottatte beløpet. Duplikat: ingenting.
   */
  #refundQuote(item: ReviewItem): RefundQuote | string {
    const { store } = this.config;
    if (item.reasons.includes("duplicate_tx")) return "Pengene hører til en annen ordre. Refunder fra den ordrens sak.";
    const all = store.reviews();
    const decisions = store.decisions();
    const order = item.orderId ? this.getOrder(item.orderId) : null;
    const closing = decisions.find((d) => d.closedReviewIds.includes(item.reviewId));
    let rule: Refund["rule"] = "full";
    let group = [item];
    let sources: string[] | undefined;
    if (!order) {
      if (store.claimedBy(item.txHash)) return "Transaksjonen er koblet til en ordre. Bruk den ordrens sak.";
    } else {
      const own = all.filter((r) => r.orderId === order.orderId && !r.reasons.includes("duplicate_tx"));
      const used = order.status === "paid" ? [...new Set([order.txHash!, ...decisions.filter((d) => d.orderId === order.orderId).flatMap((d) => d.usedTxHashes)])] : [];
      if (used.includes(item.txHash)) {
        rule = "excess";
        sources = used;
        group = own.filter((r) => used.includes(r.txHash));
      } else if (order.status === "rejected") {
        if (closing) group = own.filter((r) => closing.closedReviewIds.includes(r.reviewId));
      } else if (order.status !== "paid" && !closing) {
        const closed = new Set(decisions.flatMap((d) => d.closedReviewIds));
        group = own.filter((r) => !closed.has(r.reviewId));
      }
    }
    sources ??= [...new Set(group.map((r) => r.txHash))];
    if (sources.some((h) => ![undefined, "", order?.orderId].includes(store.claimedBy(h)))) return "Transaksjonen tilhører en annen ordre.";
    const active = store.refunds().find((f) => f.status !== "cancelled" && f.sourceTxHashes.some((h) => sources!.includes(h)));
    if (active) return active.status === "completed" ? "Allerede refundert." : "Refusjon pågår.";
    const lovelace = rule === "excess"
      ? BigInt(order!.paidLovelace) - BigInt(order!.amountLovelace)
      : [...new Map(group.map((r) => [r.txHash, BigInt(r.txLovelace)])).values()].reduce((a, b) => a + b, 0n);
    if (lovelace <= 0n) return "Ingen overskytende beløp å refundere.";
    return { rule, lovelace, sources, reviewIds: group.map((r) => r.reviewId) };
  }

  #case(reviewId: string): ReviewItem {
    const item = this.config.store.reviews().find((r) => r.reviewId === reviewId);
    if (!item) throw new AdaPayError(404, "Fant ikke saken");
    return item;
  }

  refunds(): RefundRecord[] {
    const events = this.config.store.refundEvents();
    return this.config.store.refunds().map((r) => ({ ...r, events: events.filter((e) => e.refundId === r.refundId) }));
  }

  /** Lukkede saker det fortsatt ligger penger å refundere på (én linje per beløp). */
  refundableClosed(): ReviewCase[] {
    const open = new Set(this.manualReview().map((r) => r.reviewId));
    const seen = new Set<string>();
    const out: ReviewCase[] = [];
    for (const r of this.config.store.reviews()) {
      if (open.has(r.reviewId) || !this.config.store.decisions().some((d) => d.closedReviewIds.includes(r.reviewId))) continue;
      const quote = this.#refundQuote(r);
      if (typeof quote === "string") continue;
      const key = [...quote.sources].sort().join();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...r, approvable: false, blockedReason: "Saken er avgjort.", refundLovelace: quote.lovelace.toString(), refundBlockedReason: null });
    }
    return out;
  }

  async #chainPayments(address: string, sinceMs: number): Promise<IncomingPayment[]> {
    try {
      return await this.config.verifier.incomingPayments({ recipientAddress: address, createdAt: new Date(sinceMs).toISOString() } as Order);
    } catch (e) {
      console.error("AdaPay kjedeoppslag feilet:", (e as Error).message);
      throw new AdaPayError(503, "Får ikke sjekket kjeden akkurat nå. Prøv igjen.");
    }
  }

  /** Reserverer refusjonen FØR selger signerer. Innbetalingene verifiseres på kjeden på nytt. */
  async prepareRefund(reviewId: string, input: RefundInput): Promise<Refund> {
    const who = this.#decisionInput(input);
    const returnAddress = String(input.returnAddress ?? "").trim();
    if (!isPreprodAddress(returnAddress)) throw new AdaPayError(400, "Returadressen må være en gyldig Preprod-adresse (addr_test1…). Hovednett avvises.");
    const item = this.#case(reviewId);
    const early = this.#refundQuote(item);
    if (typeof early === "string") throw new AdaPayError(409, early);
    const orderBefore = item.orderId ? this.getOrder(item.orderId) : null;
    const recipient = item.recipientAddress ?? orderBefore?.recipientAddress ?? this.config.recipientAddress;
    if (!recipient) throw new AdaPayError(409, "Ukjent mottakeradresse for saken");
    if (returnAddress === recipient) throw new AdaPayError(400, "Returadressen kan ikke være butikkens egen mottakeradresse");
    const chain = await this.#chainPayments(recipient, Math.min(Date.parse(item.paidAt), orderBefore ? Date.parse(orderBefore.createdAt) : Infinity));
    let minimum: bigint;
    try {
      minimum = await this.config.verifier.minPaymentLovelace();
    } catch {
      throw new AdaPayError(503, "Får ikke sjekket kjeden akkurat nå. Prøv igjen.");
    }
    // Alt herfra er synkront, og lageret låser innbetalingene atomisk.
    const quote = this.#refundQuote(item);
    if (typeof quote === "string") throw new AdaPayError(409, quote);
    const order = item.orderId ? this.getOrder(item.orderId) : null;
    const found = quote.sources.map((h) => chain.find((p) => p.txHash === h));
    const needed = order?.minConfirmations ?? this.config.minConfirmations ?? 3;
    if (found.some((p) => !p || p.confirmations < needed)) throw new AdaPayError(409, "Innbetalingen er ikke bekreftet på kjeden nå. Refunder ikke før den er det.");
    const received = found.reduce((sum, p) => sum + p!.lovelace, 0n);
    const verified = quote.rule === "excess" ? received - BigInt(order!.amountLovelace) : received;
    const lovelace = verified < quote.lovelace ? verified : quote.lovelace;
    if (lovelace < minimum) throw new AdaPayError(422, "Beløpet (" + formatAda(lovelace > 0n ? lovelace : 0n) + " ADA) er under Cardanos minste utgang og kan ikke sendes");
    const now = this.#now();
    const refund: Refund = {
      refundId: "rf_" + randomBytes(12).toString("hex"), reviewId, reviewIds: quote.reviewIds, orderId: item.orderId, sourceTxHashes: quote.sources, rule: quote.rule,
      receivedLovelace: received.toString(), refundLovelace: lovelace.toString(), returnAddress, reference: "AP-REFUND-" + randomBytes(5).toString("hex").toUpperCase(),
      ...who, status: "reserved", createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (this.config.refundTtlSeconds ?? 1800) * 1000).toISOString(),
      refundTxHash: null, completedAt: null, simulated: item.simulated || found.some((p) => p!.simulated === true),
    };
    // Ordren lagres uendret for å øke versjonen, så en samtidig godkjenning (også i en annen prosess) avvises.
    const ok = this.config.store.commit({ ...(order ? { order, expectedVersion: order.version } : {}), refund: { record: refund, from: null, at: refund.createdAt } });
    if (!ok) throw new AdaPayError(409, "Det finnes allerede en refusjon, eller saken ble endret i mellomtiden");
    return refund;
  }

  #refund(reviewId: string, refundId: string): Refund {
    const refund = this.config.store.refunds().find((r) => r.refundId === refundId && r.reviewIds.includes(reviewId));
    if (!refund) throw new AdaPayError(404, "Fant ikke refusjonen");
    return refund;
  }

  /** Registrerer transaksjons-ID-en. Kalles etter signering og før submitTx, så en sendt refusjon aldri blir ukjent. */
  async registerRefund(reviewId: string, refundId: string, refundTxHash: string): Promise<Refund> {
    const hash = String(refundTxHash ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new AdaPayError(400, "Transaksjons-ID skal være 64 heksadesimale tegn");
    const refund = this.#refund(reviewId, refundId);
    if (refund.refundTxHash === hash && (refund.status === "submitted" || refund.status === "completed")) return refund;
    if (refund.status !== "reserved") throw new AdaPayError(409, "Refusjonen er " + (refund.status === "cancelled" ? "avbrutt" : "allerede registrert med en annen transaksjon"));
    const { store } = this.config;
    if (this.#now() > Date.parse(refund.expiresAt)) throw new AdaPayError(409, "Reservasjonen er utløpt. Avbryt og start på nytt.");
    if (store.claimedBy(hash) !== undefined || store.reviews().some((r) => r.txHash === hash)) throw new AdaPayError(409, "Transaksjonen er en innbetaling, ikke en refusjon");
    const ok = store.commit({ refund: { record: { ...refund, status: "submitted", refundTxHash: hash }, from: "reserved", at: new Date(this.#now()).toISOString() } });
    if (!ok) throw new AdaPayError(409, "Refusjonen ble endret, eller transaksjonen er brukt på en annen refusjon");
    await this.#verifyRefund(this.#refund(reviewId, refundId)).catch(() => undefined);
    return this.#refund(reviewId, refundId);
  }

  /** Frigir en usendt reservasjon. En registrert transaksjon frigis bare når TTL er ute og kjeden ikke har den. */
  async cancelRefund(reviewId: string, refundId: string, input: DecisionInput): Promise<Refund> {
    const who = this.#decisionInput(input);
    let refund = this.#refund(reviewId, refundId);
    if (refund.status === "submitted") {
      if (this.#now() < Date.parse(refund.expiresAt) + REFUND_RELEASE_GRACE_MS) throw new AdaPayError(409, "Transaksjonen kan fortsatt komme på kjeden. Kan frigis tidligst 10 minutter etter TTL.");
      const chain = await this.#chainPayments(refund.returnAddress, Date.parse(refund.createdAt));
      if (chain.some((p) => p.txHash === refund.refundTxHash)) throw new AdaPayError(409, "Transaksjonen finnes på kjeden. Refusjonen kan ikke avbrytes.");
      refund = this.#refund(reviewId, refundId);
    }
    if (refund.status !== "reserved" && refund.status !== "submitted") throw new AdaPayError(409, "Refusjonen er " + (refund.status === "completed" ? "gjennomført" : "allerede avbrutt"));
    const record: Refund = { ...refund, ...who, status: "cancelled" };
    if (!this.config.store.commit({ refund: { record, from: refund.status, at: new Date(this.#now()).toISOString() } })) throw new AdaPayError(409, "Refusjonen ble endret i mellomtiden");
    return record;
  }

  /** Fullfører refusjonen først når kjeden viser transaksjonen med riktig adresse, beløp og referanse. */
  async #verifyRefund(refund: Refund): Promise<void> {
    const chain = await this.#chainPayments(refund.returnAddress, Date.parse(refund.createdAt));
    const tx = chain.find((p) => p.txHash === refund.refundTxHash);
    const { store } = this.config;
    const order = refund.orderId ? this.getOrder(refund.orderId) : null;
    const needed = order?.minConfirmations ?? this.config.minConfirmations ?? 3;
    if (!tx || tx.confirmations < needed || tx.lovelace < BigInt(refund.refundLovelace) || !tx.messages.join("").includes(refund.reference)) return;
    if (this.#refund(refund.reviewId, refund.refundId).status !== "submitted") return;
    const now = new Date(this.#now()).toISOString();
    const done: Refund = { ...refund, status: "completed", completedAt: now, simulated: refund.simulated || tx.simulated === true };
    const closed = new Set(store.decisions().flatMap((d) => d.closedReviewIds));
    const open = store.reviews().filter((r) => refund.reviewIds.includes(r.reviewId) && !closed.has(r.reviewId));
    let decision: Decision | undefined;
    let next = order;
    if (open.length) {
      const item = open.find((r) => r.reviewId === refund.reviewId) ?? open[0]!;
      decision = {
        reviewId: item.reviewId, closedReviewIds: open.map((r) => r.reviewId), orderId: refund.orderId, action: "rejected",
        reviewer: refund.reviewer, note: ("Refundert: " + refund.note).slice(0, 500), role: refund.role, decidedAt: now, originalReason: item.reason,
        txHash: item.txHash, usedTxHashes: [], expectedLovelace: item.expectedLovelace, receivedLovelace: refund.receivedLovelace, simulated: done.simulated,
      };
      // Ordren avsluttes bare når ingen andre åpne penger ligger igjen på den.
      const others = store.reviews().some((r) => r.orderId === refund.orderId && !closed.has(r.reviewId) && !refund.reviewIds.includes(r.reviewId) && !r.reasons.includes("duplicate_tx"));
      if (order && order.status !== "paid" && !others) next = { ...order, status: "rejected", resolution: "rejected" };
    }
    const deliveries = this.#delivery("whd_" + refund.refundId.slice(3) + "_refunded", refund.orderId ?? "", "order.refunded", {
      simulated: done.simulated,
      order: next && { orderId: next.orderId, productId: next.productId, amountNok: next.amountNok, status: next.status, reviewReason: next.reviewReason },
      refund: done, review: null, receipt: null,
    });
    const change = next && next !== order ? { order: next, expectedVersion: order!.version } : {};
    if (store.commit({ ...change, decision, refund: { record: done, from: "submitted", at: now }, deliveries })) void this.deliverDue();
  }

  /** Sjekker innsendte refusjoner mot kjeden. */
  async checkRefunds(): Promise<void> {
    for (const r of this.config.store.refunds()) {
      if (r.status === "submitted") await this.#verifyRefund(r).catch((e) => console.error("AdaPay refusjonssjekk feilet:", (e as Error).message));
    }
  }

  /** Sender forfalte webhooks. Minst-en-gang-levering: mottaker dedupliserer på deliveryId. */
  deliverDue(): Promise<void> {
    // Køes noe mens en runde pågår, tas det med i en ny runde.
    this.#deliverAgain = true;
    this.#delivering ??= (async () => {
      while (this.#deliverAgain) {
        this.#deliverAgain = false;
        await this.#deliver();
      }
    })().finally(() => { this.#delivering = undefined; });
    return this.#delivering;
  }

  async #deliver(): Promise<void> {
    const { store, webhook, retryDelaysMs = [1000, 5000, 30_000, 120_000, 600_000, 3_600_000] } = this.config;
    if (!webhook) return;
    for (const d of store.dueDeliveries(this.#now())) {
      if (!store.leaseDelivery(d.deliveryId, this.#now(), 60_000)) continue;
      const timestamp = Math.floor(this.#now() / 1000);
      let error: string | null = null;
      try {
        const res = await this.#fetch(d.url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "content-type": "application/json",
            "x-adapay-signature": signWebhookPayload(webhook.secret, d.body, timestamp),
            "x-adapay-timestamp": String(timestamp),
            "x-adapay-delivery-id": d.deliveryId,
            "x-adapay-event": d.event,
          },
          body: d.body,
        });
        await res.body?.cancel();
        if (!res.ok) error = "HTTP " + res.status;
      } catch (e) {
        error = (e as Error).message;
      }
      const attempts = d.attempts + 1;
      const delay = retryDelaysMs[attempts - 1];
      store.updateDelivery({ ...d, attempts, lastError: error, state: error === null ? "delivered" : delay === undefined ? "failed" : "queued", nextAttemptAt: this.#now() + (error === null ? 0 : (delay ?? 0)) });
    }
  }

  /** Server-side polling av overvåkede ordrer og webhook-kø. */
  start(intervalMs = 15_000): void {
    this.#stopped = false;
    const tick = async () => {
      this.archiveExpired();
      const addresses = new Map<string, { open: boolean; newestExpiry: number }>();
      for (const o of this.config.store.list()) {
        if (!this.#watched(o)) continue;
        const a = addresses.get(o.recipientAddress) ?? { open: false, newestExpiry: 0 };
        addresses.set(o.recipientAddress, { open: a.open || OPEN.has(o.status), newestExpiry: Math.max(a.newestExpiry, Date.parse(o.expiresAt)) });
      }
      for (const [address, { open, newestExpiry }] of addresses) {
        if (this.#stopped) return;
        const last = this.#scannedAt.get(address);
        if (!open && last !== undefined && this.#now() - last < this.#idleInterval(newestExpiry)) continue;
        // Feil mot kjeden stopper ikke de andre adressene; neste runde prøver igjen.
        await this.#scanAddress(address, false).catch((e) => console.error("AdaPay sjekk feilet:", (e as Error).message));
      }
      await this.checkRefunds();
      await this.deliverDue().catch((e) => console.error("AdaPay webhook feilet:", (e as Error).message));
      if (!this.#stopped) this.#timer = setTimeout(tick, intervalMs);
    };
    clearTimeout(this.#timer);
    this.#timer = setTimeout(tick, intervalMs);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await Promise.allSettled([...this.#scans.values(), this.#delivering]);
  }
}
