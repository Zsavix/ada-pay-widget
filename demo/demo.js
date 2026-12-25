const byId = (id) => document.getElementById(id);
const make = (tag, text, cls) => { const n = document.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; };

async function init() {
  const config = await (await fetch("/demo/config")).json();
  byId("address-warning").hidden = !config.placeholderAddress;
  for (const p of config.products) {
    const card = make("article");
    const button = make("button", "Kjøp");
    button.type = "button";
    button.dataset.product = p.id;
    button.setAttribute("aria-label", "Kjøp " + p.name);
    button.addEventListener("click", () => {
      const checkout = byId("checkout");
      checkout.hidden = false;
      const { element } = window.AdaPayWidget.mount(checkout, { productId: p.id, apiBase: "", simulateUrl: "/demo/simulate/:orderId", pollMs: 1500 });
      if (config.placeholderAddress) element.setAttribute("wallet-warning", "Demo-adressen har ingen nøkkel: signerer du med en ekte Preprod-lommebok, er test-ADA-en tapt.");
      checkout.scrollIntoView({ block: "start" });
    });
    card.append(make("h2", p.name), make("p", p.description), make("strong", p.amountNok + " kr"), button);
    byId("products").append(card);
  }
  poll();
}

async function poll() {
  try {
    const entries = await (await fetch("/demo/webhook-log")).json();
    byId("empty").hidden = entries.length > 0;
    byId("log").replaceChildren(...entries.map((e) => {
      const li = make("li");
      li.dataset.order = e.orderId;
      li.append(make("b", e.verified ? "✓ Signatur verifisert" : "✗ Ugyldig", e.verified ? "ok" : "bad"),
        make("span", e.event + (e.reason ? " (" + e.reason + ")" : "") + (e.amountNok === null ? "" : " · " + e.amountNok + " kr") + (e.simulated ? " · simulert" : "") + " · " + new Date(e.receivedAt).toLocaleTimeString("nb-NO")),
        make("code", e.orderId ?? "ukjent ordre · tx " + e.txHash));
      return li;
    }));
    await review();
  } catch { /* serveren kan være stoppet */ }
  setTimeout(poll, 1500);
}

const REASONS = { underpayment: "Underbetaling", overpayment: "Overbetaling", late_payment: "Sen betaling", missing_reference: "Mangler referanse", duplicate_tx: "Transaksjon brukt to ganger", split_payment: "Delt betaling", after_duplicate: "Betaling etter flagget duplikat" };
const ada = (v) => (BigInt(v) / 1000000n) + "." + String(BigInt(v) % 1000000n).padStart(6, "0") + " tADA";
const time = (iso) => new Date(iso).toLocaleString("nb-NO");

const drafts = new Map();
let rendered = "";

const STATUS = { reserved: "Reservert", submitted: "Sendt, venter på kjeden", completed: "Refundert", cancelled: "Avbrutt" };

async function post(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

/** Selger signerer selv i nettleserlommeboken. Serveren reserverer og loggfører. */
async function refund(item, walletKey, button) {
  const draft = drafts.get(item.reviewId);
  const base = "/api/manual-review/" + item.reviewId + "/refund/";
  const out = byId("refund-result");
  button.disabled = true;
  try {
    const wallets = window.AdaPayWidget.findWallets();
    const wallet = wallets.find((w) => w.key === walletKey) ?? wallets[0];
    if (!wallet) throw new Error("Fant ingen CIP-30-lommebok i nettleseren.");
    const prepared = await post(base + "prepare", draft);
    out.textContent = "Reservert. Signer refusjonen i lommeboken …";
    const { txHash } = await window.AdaPayWidget.refundWithWallet({
      wallet,
      refund: prepared,
      protocolParams: async () => (await fetch("/api/protocol-params")).json(),
      register: (hash) => post(base + "confirm", { refundId: prepared.refundId, refundTxHash: hash }),
      cancel: (reason) => post(base + "cancel", { refundId: prepared.refundId, reviewer: draft.reviewer, note: ("Avbrutt: " + reason).slice(0, 500) }),
    });
    out.textContent = "Refusjonen er sendt: " + txHash + ". Venter på bekreftelser.";
  } catch (e) {
    out.textContent = "Refusjon: " + e.message;
  } finally {
    button.disabled = false;
    rendered = "";
  }
}

function refundForm(item) {
  const draft = drafts.get(item.reviewId) ?? { reviewer: "", note: "" };
  draft.returnAddress ??= "";
  drafts.set(item.reviewId, draft);
  const box = make("div", "", "decide");
  if (!item.refundLovelace) {
    box.append(make("span", "Refusjon: " + item.refundBlockedReason));
    return box;
  }
  const input = make("input");
  input.name = "returnAddress";
  input.placeholder = "Returadresse (addr_test1…)";
  input.setAttribute("aria-label", "Returadresse");
  input.value = draft.returnAddress;
  input.addEventListener("input", () => (draft.returnAddress = input.value));
  const select = make("select");
  select.setAttribute("aria-label", "Lommebok for refusjon");
  for (const w of window.AdaPayWidget.findWallets()) {
    const option = make("option", w.name);
    option.value = w.key;
    select.append(option);
  }
  select.hidden = select.options.length < 2;
  const button = make("button", "Refunder " + ada(item.refundLovelace));
  button.type = "button";
  button.dataset.action = "refund";
  button.addEventListener("click", () => void refund(item, select.value, button));
  box.append(input, select, button);
  return box;
}

function field(draft, name, label, max) {
  const input = make("input");
  input.name = name;
  input.placeholder = label;
  input.setAttribute("aria-label", label);
  input.maxLength = max;
  input.value = draft[name];
  input.addEventListener("input", () => (draft[name] = input.value));
  return input;
}

function refundEntry(r) {
  const li = make("li");
  li.dataset.order = r.orderId ?? "";
  li.dataset.status = r.status;
  li.append(make("b", STATUS[r.status], r.status === "completed" ? "ok" : "bad"),
    ...[
      "Ordre: " + (r.orderId ?? "ukjent") + " · sak " + r.reviewId,
      "Beløp: " + ada(r.refundLovelace) + (r.rule === "excess" ? " (overskytende)" : " (alt mottatt)") + (r.simulated ? " · simulert" : ""),
      "Til: " + r.returnAddress,
      "Referanse: " + r.reference,
      ...(r.refundTxHash ? ["Refusjonstx: " + r.refundTxHash] : []),
      ...r.events.map((e) => time(e.at) + " · " + STATUS[e.action] + " · " + e.reviewer + " (" + e.role + "): " + e.note),
    ].map((f) => make("span", f)));
  if (r.status === "reserved" || r.status === "submitted") {
    const draft = drafts.get(r.refundId) ?? { reviewer: "", note: "" };
    drafts.set(r.refundId, draft);
    const cancel = make("button", "Avbryt reservasjon");
    cancel.type = "button";
    cancel.dataset.action = "cancel-refund";
    cancel.addEventListener("click", async () => {
      try {
        await post("/api/manual-review/" + r.reviewId + "/refund/cancel", { refundId: r.refundId, ...draft });
        byId("refund-result").textContent = "Reservasjonen er avbrutt.";
      } catch (e) {
        byId("refund-result").textContent = "Refusjon: " + e.message;
      }
      rendered = "";
    });
    const box = make("div", "", "decide");
    box.append(field(draft, "reviewer", "Behandlet av", 80), field(draft, "note", "Begrunnelse", 500), cancel);
    li.append(box);
  }
  return li;
}

async function decide(item, action, buttons) {
  const draft = drafts.get(item.reviewId);
  buttons.forEach((b) => (b.disabled = true));
  let message;
  try {
    const res = await fetch("/api/manual-review/" + item.reviewId + "/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) });
    const data = await res.json();
    if (!res.ok) message = "Avgjørelsen ble ikke lagret: " + data.error;
    else if (data.order?.receipt && action === "approve") {
      message = "Godkjent ✓ Kvittering " + data.order.receipt.receiptId + " er utstedt. ";
      const link = make("a", "Vis kvittering");
      link.href = "/api/orders/" + data.order.orderId + "/receipt.html";
      link.target = "_blank";
      link.rel = "noopener";
      byId("review-result").replaceChildren(message, link);
      return;
    } else message = "Avvist. Saken er lukket uten kvittering.";
  } catch {
    message = "Fikk ikke svar. Sjekk revisjonsloggen før du prøver igjen.";
  } finally {
    rendered = "";
  }
  byId("review-result").textContent = message;
}

function actions(item) {
  const draft = drafts.get(item.reviewId) ?? { reviewer: "", note: "" };
  drafts.set(item.reviewId, draft);
  const box = make("div", "", "decide");
  const approve = make("button", "Godkjenn");
  const reject = make("button", "Avvis");
  approve.type = reject.type = "button";
  approve.dataset.action = "approve";
  reject.dataset.action = "reject";
  approve.disabled = !item.approvable;
  approve.addEventListener("click", () => void decide(item, "approve", [approve, reject]));
  reject.addEventListener("click", () => void decide(item, "reject", [approve, reject]));
  box.append(field(draft, "reviewer", "Behandlet av", 80), field(draft, "note", "Begrunnelse", 500), approve, reject);
  if (item.blockedReason) box.append(make("span", item.blockedReason));
  return box;
}

async function review() {
  const response = await fetch("/api/manual-review");
  if (!response.ok) return;
  const { items, decisions, refundable, refunds } = await response.json();
  // Tegn bare på nytt ved endring, så det du skriver i feltene blir stående.
  const wallets = window.AdaPayWidget.findWallets().map((w) => w.key);
  const signature = JSON.stringify([items, decisions, refundable, refunds, wallets]);
  if (signature === rendered) return;
  rendered = signature;
  byId("refundable-title").hidden = refundable.length === 0;
  byId("refundable-list").replaceChildren(...refundable.map((r) => {
    const li = make("li");
    li.dataset.order = r.orderId ?? "";
    li.dataset.tx = r.txHash;
    const draft = drafts.get(r.reviewId) ?? { reviewer: "", note: "", returnAddress: "" };
    drafts.set(r.reviewId, draft);
    const who = make("div", "", "decide");
    who.append(field(draft, "reviewer", "Behandlet av", 80), field(draft, "note", "Begrunnelse", 500));
    li.append(make("b", REASONS[r.reason] ?? r.reason, "bad"), make("span", "Ordre: " + (r.orderId ?? "ukjent")), who, refundForm(r));
    return li;
  }));
  byId("refunds-empty").hidden = refunds.length > 0;
  byId("refund-list").replaceChildren(...refunds.slice().reverse().map(refundEntry));
  byId("history-empty").hidden = decisions.length > 0;
  byId("history-list").replaceChildren(...decisions.slice().reverse().map((d) => {
    const li = make("li");
    li.dataset.order = d.orderId ?? "";
    li.dataset.action = d.action;
    li.append(make("b", d.action === "approved" ? "Godkjent" : "Avvist", d.action === "approved" ? "ok" : "bad"),
      ...[
        "Ordre: " + (d.orderId ?? "ukjent"),
        "Sak: " + d.reviewId + " · " + (REASONS[d.originalReason] ?? d.originalReason),
        "Transaksjon: " + d.txHash + (d.simulated ? " (simulert)" : ""),
        "Mottatt: " + ada(d.receivedLovelace),
        "Av: " + d.reviewer + " (" + d.role + ") · " + time(d.decidedAt),
        "Begrunnelse: " + d.note,
      ].map((f) => make("span", f)));
    return li;
  }));
  byId("review-empty").hidden = items.length > 0;
  byId("review-list").replaceChildren(...items.slice().reverse().map((r) => {
    const li = make("li");
    li.dataset.order = r.orderId ?? "";
    li.dataset.reason = r.reason;
    li.dataset.tx = r.txHash;
    const facts = [
      "Ordre: " + (r.orderId ?? "ukjent"),
      "Transaksjon: " + r.txHash + (r.simulated ? " (simulert)" : ""),
      "I transaksjonen: " + ada(r.txLovelace) + (r.expectedLovelace ? " · forventet " + ada(r.expectedLovelace) : ""),
    ];
    if (r.missingLovelace !== "0") facts.push("Mangler: " + ada(r.missingLovelace));
    if (r.overpaidLovelace !== "0") facts.push("For mye: " + ada(r.overpaidLovelace));
    if (r.expiresAt) facts.push("Frist: " + time(r.expiresAt) + " · betalt: " + time(r.paidAt));
    if (r.claimedByOrderId) facts.push("Tilhører allerede: " + r.claimedByOrderId);
    if (r.buyerClaim) facts.push("Oppgitt av kjøper, ikke bevist");
    li.append(make("b", REASONS[r.reason] ?? r.reason, "bad"), ...facts.map((f) => make("span", f)), actions(r), refundForm(r));
    return li;
  }));
}

init();
