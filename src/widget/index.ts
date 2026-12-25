import { qrSvg } from "./qr.js";
import { Cip30Error, findWallets, payWithWallet, type ProtocolParams } from "../sdk/cip30.js";

export { findWallets };
export { refundWithWallet } from "../sdk/refund.js";
import type { PublicOrder, Receipt, ReviewReason } from "../sdk/types.js";

export interface WidgetOptions {
  productId: string;
  /** Adressen til din AdaPay-server. Standard: samme sted som widget-skriptet lastes fra. */
  apiBase?: string;
  /** Kun demo/test: endepunkt som simulerer en innbetaling lokalt. Utelates i butikken. */
  simulateUrl?: string;
  pollMs?: number;
}

type Status = PublicOrder & { verifierError?: string };

const REASONS: Record<ReviewReason, string> = {
  underpayment: "Underbetaling",
  overpayment: "Overbetaling",
  late_payment: "Sen betaling",
  missing_reference: "Mangler referanse",
  duplicate_tx: "Transaksjonen er brukt før",
  split_payment: "Delt betaling",
  after_duplicate: "Betaling etter flagget duplikat",
};
const SCENARIOS = [["underpaid", "For lite"], ["overpaid", "For mye"], ["late", "For sent"], ["missing_reference", "Uten referanse"], ["duplicate", "Samme tx igjen"]] as const;

const scriptSrc = typeof document !== "undefined" ? (document.currentScript as HTMLScriptElement | null)?.src : undefined;
const DEFAULT_BASE = scriptSrc ? new URL(scriptSrc).origin : "";

const CSS = ":host{all:initial;display:block;font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#14212b;text-align:left}" +
  "[hidden]{display:none!important}*{box-sizing:border-box}.card{background:#fff;border:1px solid #d5dee6;border-radius:14px;padding:18px;max-width:420px;margin:0 auto}" +
  ".net{display:inline-block;background:#fff3d6;color:#7a4b00;border-radius:99px;padding:2px 10px;font-size:12px;font-weight:700}" +
  "h2{font-size:18px;margin:10px 0 2px}.nok{font-size:28px;font-weight:750}.ada{font-size:17px;font-weight:600;color:#0b5cab}" +
  ".muted{color:#5b6b79;font-size:12px;overflow-wrap:anywhere}.qr{width:220px;max-width:100%;margin:12px auto;display:block}.qr svg{width:100%;height:auto;display:block}" +
  ".row{display:flex;gap:8px;align-items:center;margin:6px 0}.row code{flex:1;min-width:0;background:#f1f5f8;border-radius:8px;padding:8px;font:12px ui-monospace,Consolas,monospace;overflow-wrap:anywhere}" +
  "button,a.btn{font:600 13px system-ui,sans-serif;border:1px solid #0b5cab;background:#fff;color:#0b5cab;border-radius:8px;padding:8px 12px;cursor:pointer;text-decoration:none;display:inline-block}" +
  "button:focus-visible,a:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}button.primary{background:#0b5cab;color:#fff}" +
  "button.sim{width:100%;border:2px dashed #b45309;color:#7a4b00;background:#fffaf0;margin-top:10px}" +
  ".state{margin-top:12px;padding:10px;border-radius:10px;background:#eef4fa;font-weight:600}.state.paid{background:#e5f6ea;color:#14532d}.state.bad{background:#fdecec;color:#8a1c1c}" +
  "details{margin-top:10px;font-size:13px}summary{cursor:pointer;font-weight:600}.cases{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}input{font:12px ui-monospace,monospace;padding:8px;border:1px solid #b7c4cf;border-radius:8px;flex:1;min-width:0}" +
  ".review{margin-top:10px;border:2px solid #b45309;border-radius:10px;padding:10px;background:#fffaf0}.must{color:#8a1c1c;font-weight:700;font-size:13px}" +
  ".wallet{margin-top:14px;border:2px solid #0b5cab;border-radius:10px;padding:10px}.wallet button.primary{width:100%;font-size:14px}.wallet select{width:100%;margin-bottom:8px;padding:8px;border-radius:8px}button:disabled{opacity:.55;cursor:default}" +
  ".manual{margin-top:14px;border-top:1px solid #d5dee6;padding-top:10px}.limit{background:#fff3d6;color:#7a4b00;border-radius:8px;padding:8px;font-size:13px;font-weight:600;overflow-wrap:anywhere}.note{font-size:13px;margin:8px 0 0;overflow-wrap:anywhere}" +
  ".actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}dl{margin:10px 0;display:grid;grid-template-columns:auto 1fr;gap:4px 10px;font-size:13px}dt{color:#5b6b79}dd{margin:0;overflow-wrap:anywhere}";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: { class?: string; text?: string; [attr: string]: string | undefined } = {}, ...children: Node[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
}

function ada(lovelace: string): string {
  const v = BigInt(lovelace);
  return (v / 1000000n).toString() + "." + (v % 1000000n).toString().padStart(6, "0");
}

/** Samme kanoniske form som SDK-en bruker på serveren. */
async function hashMatches(receipt: Receipt): Promise<boolean> {
  const r = receipt as unknown as Record<string, unknown>;
  const canonical = JSON.stringify(Object.keys(r).filter((k) => k !== "sha256").sort().map((k) => [k, r[k]]));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("") === receipt.sha256;
}

class AdaPayElement extends HTMLElement {
  static observedAttributes = ["product-id", "api-base"];
  #root: ShadowRoot;
  #card: HTMLDivElement;
  #abort: AbortController | undefined;
  #timers: number[] = [0, 0];
  #order: Status | undefined;
  #clockOffset = 0;
  #announced = "";
  #rendered = "";

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: "open" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    this.#root.adoptedStyleSheets = [sheet];
    this.#card = el("div", { class: "card" });
    this.#root.append(this.#card);
  }
  connectedCallback() { void this.#start(); }
  disconnectedCallback() { this.#stop(); }
  attributeChangedCallback(_name: string, before: string | null, after: string | null) {
    if (before !== null && before !== after && this.isConnected) void this.#start();
  }

  get #base() { return (this.getAttribute("api-base") ?? DEFAULT_BASE).replace(/\/$/, ""); }
  get #storageKey() { return "adapay:" + this.#base + ":" + this.getAttribute("product-id"); }
  #remember(id: string | null) {
    try { if (id) sessionStorage.setItem(this.#storageKey, id); else sessionStorage.removeItem(this.#storageKey); } catch { /* lagring kan være slått av */ }
  }
  #recall(): string | null {
    try { return sessionStorage.getItem(this.#storageKey); } catch { return null; }
  }

  #stop() {
    this.#abort?.abort();
    this.#timers.forEach((t) => clearTimeout(t));
    this.#timers = [0, 0];
  }

  async #api<T>(path: string, signal: AbortSignal, body?: unknown): Promise<T> {
    const res = await fetch(this.#base + path, { signal, method: body === undefined ? "GET" : "POST", headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error ?? "Serveren svarte " + res.status);
    return data as T;
  }

  /** Åpen ordre gjenbrukes ved omlasting; ellers lages en ny. */
  async #start(fresh = false) {
    this.#stop();
    const abort = (this.#abort = new AbortController());
    this.#order = undefined;
    this.#card.replaceChildren(el("p", { text: "Henter pris og kurs …", role: "status" }));
    const productId = this.getAttribute("product-id");
    if (!productId) return this.#fail("Mangler product-id");
    try {
      let order: Status | undefined;
      const saved = fresh ? null : this.#recall();
      if (saved) order = await this.#api<Status>("/api/orders/" + encodeURIComponent(saved), abort.signal).catch(() => undefined);
      if (!order || order.status === "paid" || order.status === "expired" || order.status === "archived" || order.status === "rejected") order = await this.#api<Status>("/api/orders", abort.signal, { productId });
      if (abort.signal.aborted) return;
      this.#remember(order.orderId);
      this.#show(order, abort);
    } catch (e) {
      if (!abort.signal.aborted) this.#fail((e as Error).message);
    }
  }

  #fail(message: string) {
    const retry = el("button", { type: "button", text: "Prøv igjen" });
    retry.addEventListener("click", () => void this.#start(true));
    this.#card.replaceChildren(el("p", { class: "state bad", role: "alert", text: message }), el("div", { class: "actions" }, retry));
  }

  #copyRow(label: string, value: string, part: string) {
    const code = el("code", { text: value, "data-part": part });
    const button = el("button", { type: "button", text: "Kopier", "aria-label": "Kopier " + label });
    button.addEventListener("click", () => {
      const done = () => { button.textContent = "Kopiert ✓"; };
      const select = () => { getSelection()?.selectAllChildren(code); button.textContent = "Merket"; };
      if (navigator.clipboard) navigator.clipboard.writeText(value).then(done, select);
      else select();
    });
    return el("div", {}, el("div", { class: "muted", text: label }), el("div", { class: "row" }, code, button));
  }

  #show(order: Status, abort: AbortController) {
    this.#order = order;
    this.#rendered = "";
    this.#clockOffset = Date.parse(order.serverTime) - Date.now();
    const fetched = new Date(order.rate.fetchedAt).toLocaleString("nb-NO", { timeZone: "Europe/Oslo" });
    const qr = el("div", { class: "qr", "data-part": "qr" });
    // SVG-en lages lokalt av adressen og beløpet; ingen ekstern tjeneste.
    qr.innerHTML = qrSvg(order.paymentUri);
    const countdown = el("strong", { "data-part": "countdown", text: "" });
    const state = el("div", { class: "state", role: "status", "aria-live": "polite", "data-part": "state" });
    const limit = (what: string) => el("p", { class: "limit", "data-part": what + "-limit", text: (what === "qr" ? "QR-koden" : "Lenken") + " tar IKKE med referansen " + order.reference + ". Skriver du den ikke selv i transaksjonsmeldingen, går betalingen til manuell kontroll i stedet for å bli godkjent automatisk." });
    const pay = el("div", { "data-part": "pay" },
      this.#walletBox(order, abort),
      el("div", { class: "manual" }, el("strong", { text: "Alternativ: betal manuelt med lenke eller QR" })),
      limit("qr"),
      qr,
      this.#copyRow("Beløp (tADA)", ada(order.amountLovelace), "amount"),
      this.#copyRow("Mottakeradresse (Preprod)", order.recipientAddress, "address"),
      this.#copyRow("Referanse – MÅ stå i transaksjonsmeldingen", order.reference, "reference"),
      el("p", { class: "muted", text: "Send nøyaktig dette beløpet i én transaksjon fra en Preprod-lommebok." }),
      limit("link"),
      el("p", {}, el("a", { class: "btn", href: order.paymentUri, text: "Åpne lenke i lommebok (uten referanse)" })),
      el("p", {}, document.createTextNode("Tilbudet utløper om "), countdown));
    const act = async (button: HTMLButtonElement, path: string, body: unknown) => {
      button.disabled = true;
      try {
        await this.#api(path, abort.signal, body);
        await this.#refresh(abort);
      } catch (e) {
        state.textContent = (e as Error).message;
      }
      button.disabled = false;
    };
    const tx = el("input", { "data-part": "claim-input", "aria-label": "Transaksjons-ID", placeholder: "64 tegn", maxlength: "64" });
    const claim = el("button", { type: "button", "data-part": "claim", text: "Send til kontroll" });
    claim.addEventListener("click", () => void act(claim, "/api/orders/" + order.orderId + "/claim", { txHash: tx.value }));
    pay.append(el("details", { "data-part": "claim-box" }, el("summary", { text: "Allerede betalt uten referanse?" }), el("div", { class: "row" }, tx, claim)));
    const simulateUrl = this.getAttribute("simulate-url");
    if (simulateUrl) {
      const path = simulateUrl.replace(":orderId", order.orderId);
      const sim = el("button", { type: "button", class: "sim", "data-part": "simulate", text: "Simuler Preprod-bekreftelse (lokal simulering – ingen tADA sendes)" });
      sim.addEventListener("click", () => void act(sim, path, {}));
      const cases = el("div", { class: "cases" });
      for (const [scenario, label] of SCENARIOS) {
        const button = el("button", { type: "button", "data-part": "case-" + scenario, text: label });
        button.addEventListener("click", () => void act(button, path, { scenario }));
        cases.append(button);
      }
      pay.append(sim, el("details", { "data-part": "cases" }, el("summary", { text: "Simuler avvik (lokal simulering)" }), cases));
    }
    this.#card.replaceChildren(
      el("span", { class: "net", text: "PREPROD-TESTNETT" }),
      el("h2", { text: order.productName }),
      el("div", { class: "nok", "data-part": "nok", text: order.amountNok.toLocaleString("nb-NO") + " kr" }),
      el("div", { class: "ada", "data-part": "ada", text: "= " + ada(order.amountLovelace) + " tADA" }),
      el("div", { class: "muted", "data-part": "source", text: "1 ADA = " + Number(order.rate.adaNok).toLocaleString("nb-NO", { maximumFractionDigits: 5 }) + " kr · " + order.rate.source + " · " + fetched }),
      pay,
      state);
    this.#render(order, abort);
    this.#tick(abort);
    this.#schedule(abort);
  }

  /** Sendt fra lommeboken for denne ordren. Huskes så omlasting ikke inviterer til dobbel betaling. */
  #sent(orderId: string, value?: string | null): string | null {
    const key = "adapay:sent:" + orderId;
    try {
      if (value === null) sessionStorage.removeItem(key);
      else if (value !== undefined) sessionStorage.setItem(key, value);
      return sessionStorage.getItem(key);
    } catch { return value ?? null; }
  }

  #walletBox(order: Status, abort: AbortController): HTMLElement {
    const select = el("select", { "data-part": "wallet-select", "aria-label": "Velg lommebok" });
    const button = el("button", { type: "button", class: "primary", "data-part": "wallet-pay", text: "Betal med Cardano-lommebok (CIP-30) — legger inn referansen " + order.reference + " automatisk" });
    const note = el("p", { class: "note", role: "status", "aria-live": "polite", "data-part": "wallet-note" });
    const retry = el("button", { type: "button", "data-part": "wallet-retry", text: "Jeg har sjekket lommeboken – prøv igjen" });
    let busy = false;
    const scan = () => {
      const wallets = findWallets();
      const chosen = select.value;
      select.replaceChildren(...wallets.map((w) => el("option", { value: w.key, text: w.name })));
      if (wallets.some((w) => w.key === chosen)) select.value = chosen;
      select.hidden = wallets.length < 2;
      if (!note.textContent || note.dataset.kind === "scan") {
        note.dataset.kind = "scan";
        note.textContent = wallets.length ? "" : "Fant ingen CIP-30-lommebok i denne nettleseren (f.eks. Eternl eller Lace). Installer en og sett den til Preprod, eller betal manuelt under.";
      }
      return wallets;
    };
    const say = (kind: string, text: string) => { note.dataset.kind = kind; note.textContent = text; };
    const sentState = (value: string) => {
      const [kind, hash] = value.split(":");
      button.disabled = true;
      retry.hidden = kind !== "unknown";
      if (kind === "sent") say("sent", "Sendt fra lommeboken (tx " + hash + "). Venter på at kjeden bekrefter. Ikke betal en gang til.");
      else say("unknown", "Usikkert om transaksjonen ble sendt (tx " + hash + "). Sjekk lommeboken før du prøver igjen, så du ikke betaler to ganger.");
    };
    retry.hidden = true;
    retry.addEventListener("click", () => { this.#sent(order.orderId, null); retry.hidden = true; button.disabled = false; say("scan", ""); scan(); });
    button.addEventListener("click", async () => {
      if (busy || button.disabled) return;
      const wallets = scan();
      const wallet = wallets.find((w) => w.key === select.value) ?? wallets[0];
      if (!wallet) return;
      busy = button.disabled = true;
      const steps = { connecting: "Kobler til lommeboken …", building: "Bygger transaksjonen …", signing: "Signer i lommeboken …", sending: "Sender til Preprod …" };
      try {
        const result = await payWithWallet({ wallet, order, now: () => Date.now() + this.#clockOffset, onStep: (s) => say(s, steps[s]), protocolParams: () => this.#api<ProtocolParams>("/api/protocol-params", abort.signal) });
        this.#sent(order.orderId, "sent:" + result.txHash);
        sentState("sent:" + result.txHash);
        await this.#refresh(abort).catch(() => {});
      } catch (e) {
        if (e instanceof Cip30Error && e.code === "submit_unknown") {
          this.#sent(order.orderId, "unknown:" + e.txHash);
          sentState("unknown:" + e.txHash);
        } else {
          say("error", e instanceof Cip30Error ? e.message : "Kunne ikke betale: " + (e as Error).message);
          button.disabled = false;
        }
      }
      busy = false;
    });
    const warning = this.getAttribute("wallet-warning");
    const box = el("div", { class: "wallet", "data-part": "wallet" }, select, button, ...(warning ? [el("p", { class: "must", text: warning })] : []), note, retry);
    const sent = this.#sent(order.orderId);
    if (sent) sentState(sent);
    scan();
    // Utvidelser kan injisere window.cardano litt etter at siden er lastet.
    for (const delay of [500, 2000]) this.#timers.push(window.setTimeout(() => { if (!abort.signal.aborted && !busy) scan(); }, delay));
    return box;
  }

  #tick(abort: AbortController) {
    const order = this.#order;
    const out = this.#root.querySelector('[data-part="countdown"]');
    if (abort.signal.aborted || !order || !out) return;
    const left = Math.max(0, Math.round((Date.parse(order.expiresAt) - Date.now() - this.#clockOffset) / 1000));
    out.textContent = left ? Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "utløpt – venter på siste sjekk";
    if (this.#root.querySelector('[data-part="pay"]')) this.#timers[0] = window.setTimeout(() => this.#tick(abort), 500);
  }

  #schedule(abort: AbortController) {
    const status = this.#order?.status;
    if (abort.signal.aborted || status === "paid" || status === "rejected") return;
    // Utløpte ordrer og saker til kontroll sjekkes sjeldnere, så sen betaling og selgers avgjørelse vises.
    const slow = status === "expired" || status === "archived" || status === "underpaid" || status === "manual_review" ? 3 : 1;
    clearTimeout(this.#timers[1]);
    this.#timers[1] = window.setTimeout(() => {
      void this.#refresh(abort).catch(() => {
        const state = this.#root.querySelector('[data-part="state"]');
        if (state && !abort.signal.aborted) state.textContent = "Mistet kontakten med serveren. Prøver igjen …";
      }).finally(() => this.#schedule(abort));
    }, (Number(this.getAttribute("poll-ms")) || 4000) * slow);
  }

  async #refresh(abort: AbortController) {
    const id = this.#order?.orderId;
    if (!id) return;
    const next = await this.#api<Status>("/api/orders/" + id + "/status", abort.signal);
    // Et eldre svar skal aldri overskrive en ferdig ordre.
    if (abort.signal.aborted || this.#order?.status === "paid" || this.#order?.status === "rejected") return;
    this.#order = next;
    this.#render(next, abort);
  }

  #render(order: Status, abort: AbortController) {
    const state = this.#root.querySelector<HTMLDivElement>('[data-part="state"]');
    if (!state) return;
    state.dataset.status = order.status;
    const review = order.status === "manual_review" || order.status === "underpaid";
    state.className = "state" + (order.status === "paid" ? " paid" : order.status === "expired" || order.status === "archived" || order.status === "rejected" || review ? " bad" : "");
    const sim = order.simulated ? " (simulert)" : "";
    const text = {
      pending: "Venter på betaling …",
      confirming: "Betaling funnet" + sim + ". Bekreftelser: " + order.confirmations + " av " + order.minConfirmations,
      underpaid: "Delbetalt" + sim + ". Ikke godkjent – til manuell kontroll.",
      manual_review: "Til manuell kontroll" + sim + ". Ikke godkjent.",
      paid: "Betalt ✓" + sim,
      rejected: "Betalingen er avvist eller refundert" + sim + ". Ingen kvittering. Kontakt selger.",
      expired: "Tilbudet er utløpt. Ikke send penger til dette tilbudet.",
      archived: "Tilbudet er utløpt. Ikke send penger til dette tilbudet.",
    }[order.status];
    if (state.textContent !== (order.verifierError ?? text)) state.textContent = order.verifierError ?? text;
    if (order.status === "confirming") this.#root.querySelector<HTMLButtonElement>('[data-part="wallet-pay"]')?.setAttribute("disabled", "");
    if (order.status === "pending" || order.status === "confirming") return;
    // Tegn saken på nytt bare når noe er endret.
    const key = [order.orderId, order.status, order.reviewReason, order.paidLovelace, order.txHash].join("|");
    if (key === this.#rendered) return;
    this.#rendered = key;
    this.#root.querySelector('[data-part="pay"]')?.remove();
    // Saker til kontroll huskes, så kjøperen ser status etter omlasting.
    this.#remember(review ? order.orderId : null);
    this.#root.querySelector('[data-part="review"]')?.remove();
    this.#root.querySelector('[data-part="again"]')?.remove();
    const again = el("button", { type: "button", text: order.status === "expired" || order.status === "archived" ? "Hent ny pris" : "Nytt kjøp" });
    again.addEventListener("click", () => void this.#start(true));
    if (review) this.#card.append(this.#reviewBox(order));
    if (order.receipt) void this.#showReceipt(order.receipt, abort, again);
    else this.#card.append(el("div", { class: "actions", "data-part": "again" }, again));
    if (this.#announced !== order.orderId + order.status) {
      this.#announced = order.orderId + order.status;
      this.dispatchEvent(new CustomEvent("adapay:" + order.status, { bubbles: true, composed: true, detail: { orderId: order.orderId, receipt: order.receipt, reviewReason: order.reviewReason } }));
    }
  }

  #reviewBox(order: Status): HTMLElement {
    const list = el("dl", {});
    const add = (label: string, value: string, part: string) => list.append(el("dt", { text: label }), el("dd", { text: value, "data-part": part }));
    add("Årsak", order.reviewReason ? REASONS[order.reviewReason] : "Ukjent", "reason");
    add("Forventet", ada(order.amountLovelace) + " tADA", "expected");
    add("Mottatt", ada(order.paidLovelace) + " tADA", "received");
    if (order.missingLovelace !== "0") add("Mangler", ada(order.missingLovelace) + " tADA", "missing");
    if (order.overpaidLovelace !== "0") add("For mye", ada(order.overpaidLovelace) + " tADA", "overpaid");
    if (order.reviewReason === "late_payment" && order.paidAt) {
      add("Frist", new Date(order.expiresAt).toLocaleString("nb-NO"), "deadline");
      add("Betalt", new Date(order.paidAt).toLocaleString("nb-NO"), "paid-at");
    }
    if (order.txHash) add(order.simulated ? "Simulert tx" : "Transaksjon", order.txHash, "tx");
    return el("section", { class: "review", "data-part": "review" }, el("strong", { text: "Ikke send mer. Selger må avklare saken." }), list);
  }

  async #showReceipt(receipt: Receipt, abort: AbortController, again: HTMLButtonElement) {
    const url = this.#base + "/api/orders/" + receipt.orderId;
    const verdict = el("div", { class: "state", "data-part": "verify", text: "Verifiserer kvittering …" });
    const list = el("dl", {});
    for (const [k, v] of [["Kvittering", receipt.receiptId], ["Selger", receipt.merchantName], ["Betalt", ada(receipt.paidLovelace) + " tADA"], [receipt.simulated ? "Simulert tx" : "Transaksjon", receipt.txHash], ["SHA-256", receipt.sha256]] as const) list.append(el("dt", { text: k }), el("dd", { text: v }));
    this.#card.append(el("section", { "data-part": "receipt" }, list, verdict, el("div", { class: "actions" },
      el("a", { class: "btn", href: url + "/receipt.html", target: "_blank", rel: "noopener", text: "Vis kvittering" }),
      el("a", { class: "btn", href: url + "/receipt.html?download=1", download: receipt.receiptId + ".html", text: "Last ned HTML" }),
      el("a", { class: "btn", href: url + "/receipt?download=1", download: receipt.receiptId + ".json", text: "Last ned JSON" }),
      again)));
    let ok = false;
    try {
      const server = await this.#api<{ valid: boolean }>("/api/receipts/verify", abort.signal, receipt);
      // crypto.subtle finnes bare på https og localhost.
      ok = server.valid && (!crypto.subtle || (await hashMatches(receipt)));
      verdict.className = "state " + (ok ? "paid" : "bad");
      verdict.textContent = ok ? "Kvittering verifisert ✓ (hash og selgers register)" : "Kvitteringen kunne IKKE verifiseres";
    } catch {
      if (!abort.signal.aborted) verdict.textContent = "Fikk ikke verifisert kvitteringen nå.";
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("ada-pay-widget")) customElements.define("ada-pay-widget", AdaPayElement);

export function mount(container: Element | string, options: WidgetOptions): { element: HTMLElement; destroy(): void } {
  const target = typeof container === "string" ? document.querySelector(container) : container;
  if (!target) throw new Error("Fant ikke containeren");
  const element = document.createElement("ada-pay-widget");
  if (options.apiBase !== undefined) element.setAttribute("api-base", options.apiBase);
  if (options.simulateUrl) element.setAttribute("simulate-url", options.simulateUrl);
  if (options.pollMs) element.setAttribute("poll-ms", String(options.pollMs));
  element.setAttribute("product-id", options.productId);
  target.replaceChildren(element);
  return { element, destroy: () => element.remove() };
}
