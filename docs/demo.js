// Static sandbox: answers the widget's API calls in the browser. Nothing leaves the page.
// The rules mirror the server in src/sdk/service.ts in simplified form. This file is not the server.
(() => {
  const ADDRESS = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
  const RETURN_ADDRESS = "addr_test1vqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygxrcya6";
  const RATE = "2.50";
  const PRODUCTS = [
    { id: "stl-pakke", name: "3D-print STL-pakke", amountNok: 49 },
    { id: "pdf-guide", name: "PDF-guide", amountNok: 99 },
    { id: "bedriftsmal", name: "Komplett bedriftsmal", amountNok: 199 },
  ];
  const BASE = "./mock";
  const orders = new Map(), receipts = new Map(), cases = [], events = [], claimed = new Map();
  const byId = (id) => document.getElementById(id);
  const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = (r) => JSON.stringify(Object.keys(r).filter((k) => k !== "sha256").sort().map((k) => [k, r[k]]));
  const ada = (v) => (BigInt(v) / 1000000n) + "." + String(BigInt(v) % 1000000n).padStart(6, "0");
  const emit = (event, order) => { events.unshift(event + " · " + order.orderId + " · " + order.productName); render(); };

  function createOrder(productId) {
    const product = PRODUCTS.find((p) => p.id === productId);
    if (!product) throw [404, "Unknown product"];
    const now = Date.now();
    const lovelace = String(Math.round((product.amountNok / Number(RATE)) * 1e6));
    const order = {
      orderId: "ord_" + hex(16), reference: "AP-" + hex(5).toUpperCase(), productId, productName: product.name, amountNok: product.amountNok,
      rate: { adaNok: RATE, source: "fixed demo rate", fetchedAt: new Date(now).toISOString() }, amountLovelace: lovelace,
      recipientAddress: ADDRESS, dedicatedAddress: false, network: "preprod", createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 900000).toISOString(),
      minConfirmations: 3, status: "pending", txHash: null, confirmations: 0, paidLovelace: "0", reviewReason: null, missingLovelace: "0", overpaidLovelace: "0",
      paidAt: null, simulated: false, receipt: null, paymentUri: "web+cardano:" + ADDRESS + "?amount=" + ada(lovelace),
    };
    orders.set(order.orderId, order);
    return order;
  }

  async function markPaid(order, manualApproval) {
    order.status = "paid";
    const body = {
      receiptId: "KV-" + (await sha256(order.orderId)).slice(0, 12).toUpperCase(), orderId: order.orderId, productName: order.productName,
      merchantName: "ROSÅSEN AS — Testnett-demo", amountNok: order.amountNok, adaNokRate: order.rate.adaNok, rateSource: order.rate.source,
      rateFetchedAt: order.rate.fetchedAt, paidLovelace: order.paidLovelace, txHash: order.txHash, confirmations: order.confirmations,
      network: "preprod", simulated: true, issuedAt: new Date().toISOString(), ...(manualApproval ? { manualApproval } : {}),
    };
    order.receipt = { ...body, sha256: await sha256(canonical(body)) };
    receipts.set(order.receipt.receiptId, order.receipt);
    emit("order.paid", order);
  }

  async function refresh(order) {
    if (order.status === "confirming") {
      order.confirmations = Math.min(3, 1 + Math.floor((Date.now() - order.seenAt) / 1500));
      if (order.confirmations >= 3 && !order.settling) {
        order.settling = true;
        await markPaid(order);
      }
    } else if (order.status === "pending" && Date.now() > Date.parse(order.expiresAt)) order.status = "expired";
    return { ...order, serverTime: new Date().toISOString() };
  }

  function openCase(order, reason, txHash, lovelace) {
    const expected = BigInt(order.amountLovelace);
    Object.assign(order, {
      status: reason === "underpayment" ? "underpaid" : "manual_review", reviewReason: reason, txHash, confirmations: 3, simulated: true,
      paidLovelace: String(lovelace), paidAt: new Date(reason === "late_payment" ? Date.parse(order.expiresAt) + 1000 : Date.now()).toISOString(),
      missingLovelace: String(expected > lovelace ? expected - lovelace : 0n), overpaidLovelace: String(lovelace > expected ? lovelace - expected : 0n),
    });
    cases.push({ order, reason, refundDue: null });
    emit(reason === "underpayment" ? "order.underpaid" : "order.manual_review", order);
  }

  function simulate(order, scenario) {
    if (order.status !== "pending") throw [409, "Order already has a payment"];
    const amount = BigInt(order.amountLovelace), txHash = hex(32);
    if (scenario === "duplicate") {
      const used = [...claimed.keys()].find((h) => claimed.get(h) !== order.orderId);
      if (!used) throw [409, "Simulate a payment on another order first, so there is a transaction to reuse"];
      return openCase(order, "duplicate_tx", used, amount);
    }
    claimed.set(txHash, order.orderId);
    if (scenario === "exact") {
      Object.assign(order, { status: "confirming", txHash, confirmations: 1, paidLovelace: order.amountLovelace, paidAt: new Date().toISOString(), simulated: true, seenAt: Date.now() });
      return;
    }
    const table = { underpaid: ["underpayment", amount / 2n], overpaid: ["overpayment", amount + 5000000n], late: ["late_payment", amount], missing_reference: ["missing_reference", amount] };
    if (!table[scenario]) throw [400, "Unknown scenario"];
    openCase(order, table[scenario][0], txHash, table[scenario][1]);
  }

  async function route(path, body) {
    let m;
    if (path === "/api/orders" && body) return { ...createOrder(body.productId), serverTime: new Date().toISOString() };
    if (path === "/api/protocol-params") throw [503, "Static demo: transaction submission is disabled"];
    if (path === "/api/receipts/verify") {
      const known = receipts.get(body.receiptId);
      return { valid: !!known && known.sha256 === body.sha256 && (await sha256(canonical(body))) === body.sha256 };
    }
    if ((m = /^\/(api\/orders|simulate)\/(ord_[0-9a-f]{32})(?:\/(status|claim))?$/.exec(path))) {
      const order = orders.get(m[2]);
      if (!order) throw [404, "Unknown order"];
      if (m[1] === "simulate") { simulate(order, body.scenario || "exact"); return { simulated: true }; }
      if (m[3] === "claim") {
        const owner = claimed.get(body.txHash);
        if (!owner || owner === order.orderId) throw [404, "Transaction not found on the recipient address"];
        openCase(order, "duplicate_tx", body.txHash, BigInt(order.amountLovelace));
      }
      return refresh(order);
    }
    throw [404, "Not available in the static demo"];
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    if (!url.startsWith(BASE + "/")) return realFetch(input, init);
    const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    try { return reply(await route(url.slice(BASE.length), init.body ? JSON.parse(init.body) : undefined)); }
    catch (e) { return Array.isArray(e) ? reply({ error: e[1] }, e[0]) : reply({ error: String(e) }, 500); }
  };

  // Receipt links point at server routes; build the files in the page instead.
  document.addEventListener("click", (event) => {
    const link = event.composedPath().find((n) => n.tagName === "A" && (n.getAttribute("href") ?? "").startsWith(BASE + "/"));
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute("href");
    const receipt = orders.get(href.split("/")[4])?.receipt;
    if (!receipt) return;
    const html = href.includes("receipt.html");
    const text = html ? "Simulated Preprod receipt (not a sales document)\n\n" + Object.entries(receipt).map(([k, v]) => k + ": " + (typeof v === "object" ? JSON.stringify(v) : v)).join("\n") : JSON.stringify(receipt, null, 2);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: html ? "text/plain;charset=utf-8" : "application/json" }));
    a.download = receipt.receiptId + (html ? ".txt" : ".json");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, true);

  function button(label, action) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", action);
    return b;
  }

  function refund(item) {
    const order = item.order, excess = order.status === "paid";
    const lovelace = excess ? BigInt(order.paidLovelace) - BigInt(order.amountLovelace) : BigInt(order.paidLovelace);
    const reference = "AP-REFUND-" + hex(5).toUpperCase();
    byId("metadata").textContent = JSON.stringify({ 674: { msg: [reference] } }) + "\nRefund " + ada(lovelace) + " tADA to " + RETURN_ADDRESS + "\n(simulated: in a real setup the seller signs this with their own CIP-30 wallet)";
    if (!excess) order.status = "rejected";
    cases.splice(cases.indexOf(item), 1);
    emit("order.refunded", order);
  }

  function render() {
    byId("review-empty").hidden = cases.length > 0;
    byId("review").replaceChildren(...cases.map((item) => {
      const order = item.order, li = document.createElement("li");
      li.textContent = item.reason + " · " + order.orderId + " · received " + ada(order.paidLovelace) + " of " + ada(order.amountLovelace) + " tADA";
      li.append(document.createElement("br"));
      if (order.status === "paid") li.append(button("Refund excess (simulated)", () => refund(item)));
      else {
        if (item.reason !== "underpayment" && item.reason !== "duplicate_tx") li.append(button("Approve", async () => {
          await markPaid(order, { reviewId: "rv_demo", reason: item.reason });
          if (BigInt(order.overpaidLovelace) === 0n) cases.splice(cases.indexOf(item), 1);
          render();
        }));
        li.append(button("Reject", () => { order.status = "rejected"; cases.splice(cases.indexOf(item), 1); emit("order.manual_review_rejected", order); }));
        // A duplicate claim moved no money for this order, so there is nothing to refund.
        if (item.reason !== "duplicate_tx") li.append(button("Refund (simulated)", () => refund(item)));
      }
      return li;
    }));
    byId("log-empty").hidden = events.length > 0;
    byId("log").replaceChildren(...events.slice(0, 20).map((text) => Object.assign(document.createElement("li"), { textContent: text })));
  }

  function select(productId, nav) {
    for (const b of byId("products").children) b.setAttribute("aria-pressed", String(b === nav));
    const { element } = window.AdaPayWidget.mount("#checkout", { productId, apiBase: BASE, simulateUrl: "/simulate/:orderId", pollMs: 1000 });
    element.setAttribute("wallet-warning", "Static demo: nothing is signed or sent. Use the simulate button below.");
  }

  // Show the metadata of the order currently in the widget.
  let shown = "";
  setInterval(() => {
    const reference = document.querySelector("ada-pay-widget")?.shadowRoot?.querySelector('[data-part="reference"]')?.textContent;
    if (reference && reference !== shown) { shown = reference; byId("metadata").textContent = JSON.stringify({ 674: { msg: [reference] } }); }
  }, 300);

  for (const p of PRODUCTS) {
    const b = button(p.name + " · " + p.amountNok + " kr", () => select(p.id, b));
    b.dataset.product = p.id;
    byId("products").append(b);
  }
  select("pdf-guide", byId("products").children[1]);

  // Copy-paste embed builder. Builds text only; nothing is sent anywhere.
  const field = (name) => byId("b-" + name);
  const attr = (v) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let previews = 0, previewTimer = 0;

  function readFields() {
    const id = field("id").value.trim(), title = field("title").value.trim(), label = field("label").value.trim();
    const amount = field("amount").value.trim().replace(",", ".");
    let api;
    try { api = new URL(field("api").value.trim()); } catch { throw "API base URL must be a full URL, for example https://pay.example.com"; }
    if (!/^https?:$/.test(api.protocol) || api.username || api.password || api.search || api.hash) throw "API base URL must be http(s) without credentials, query or fragment";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw "Product ID: 1-64 letters, digits, - or _";
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount) || !(Number(amount) > 0)) throw "Amount must be a positive number with at most two decimals";
    if (!title) throw "Product title is required";
    return { id, title, label, amountNok: Number(amount), theme: field("theme").value, api: api.href.replace(/\/+$/, "") };
  }

  function snippet(v) {
    return [
      '<script src="' + attr(v.api) + '/ada-pay-widget.js"></scr' + 'ipt>',
      "",
      "<ada-pay-widget",
      '  product-id="' + attr(v.id) + '"',
      '  api-base="' + attr(v.api) + '"',
      '  theme="' + v.theme + '"',
      ...(v.label ? ['  button-label="' + attr(v.label) + '"'] : []),
      "></ada-pay-widget>",
      "",
      "<script>",
      "  // UI only. A browser event is not proof of payment: deliver from the signed order.paid webhook.",
      '  document.addEventListener("adapay:paid", (event) => {',
      '    console.log("Paid order", event.detail.orderId);',
      "  });",
      "</scr" + "ipt>",
    ].join("\n");
  }

  function preview(v) {
    const productId = "preview-" + ++previews;
    PRODUCTS.push({ id: productId, name: v.title, amountNok: v.amountNok });
    const element = document.createElement("ada-pay-widget");
    for (const [name, value] of Object.entries({ "api-base": BASE, "poll-ms": "60000", theme: v.theme, "button-label": v.label, "wallet-warning": "Preview only: nothing is signed or sent.", "product-id": productId })) element.setAttribute(name, value);
    field("preview").replaceChildren(element);
  }

  function update() {
    clearTimeout(previewTimer);
    field("copied").textContent = "";
    let v;
    try { v = readFields(); }
    catch (e) {
      field("error").textContent = String(e);
      field("error").hidden = false;
      field("copy").disabled = true;
      field("snippet").textContent = field("product").textContent = "";
      field("preview").replaceChildren();
      return;
    }
    field("error").hidden = true;
    field("copy").disabled = false;
    field("snippet").textContent = snippet(v);
    field("product").textContent = "{ id: " + JSON.stringify(v.id) + ", name: " + JSON.stringify(v.title) + ", amountNok: " + v.amountNok + " }";
    previewTimer = setTimeout(() => preview(v), 300);
  }

  async function copy() {
    const code = field("snippet");
    try {
      await navigator.clipboard.writeText(code.textContent);
      field("copied").textContent = "Copied";
    } catch {
      // Clipboard API missing or blocked (plain HTTP, permissions): select the text and try the old command.
      getSelection().selectAllChildren(code);
      let done = false;
      try { done = document.execCommand("copy"); } catch { /* not allowed */ }
      field("copied").textContent = done ? "Copied" : "Text selected. Press Ctrl+C (Cmd+C on Mac) to copy.";
    }
  }

  for (const name of ["api", "id", "amount", "title", "theme", "label"]) field(name).addEventListener("input", update);
  field("copy").addEventListener("click", copy);
  update();
})();
