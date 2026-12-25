import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDemo } from "../../demo/app.js";
import { ADDRESS, SECRET } from "../helpers.js";

test("demo-modus nekter å lytte utenfor localhost", async () => {
  await assert.rejects(startDemo({ host: "0.0.0.0", port: 0, env: { DB_PATH: ":memory:" } }), /127\.0\.0\.1/);
});

test("DEMO_MODE=0 krever konfigurasjon og har ingen simulering eller demosider", async () => {
  await assert.rejects(startDemo({ port: 0, env: { DEMO_MODE: "0", DB_PATH: ":memory:" } }), /RECIPIENT_ADDRESS/);
  const app = await startDemo({ port: 0, env: { DEMO_MODE: "0", DB_PATH: ":memory:", RECIPIENT_ADDRESS: ADDRESS, WEBHOOK_SECRET: SECRET, WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  try {
    assert.equal((await fetch(app.url + "/ada-pay-widget.js")).status, 200);
    for (const path of ["/", "/demo/config", "/demo/webhook-log"]) assert.equal((await fetch(app.url + path)).status, 404, path);
    const res = await fetch(app.url + "/demo/simulate/ord_" + "0".repeat(32), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 404);
  } finally {
    await app.close();
  }
});

test("den bygde ESM-pakken kan importeres i ren Node", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const code = "const m = await import('@rosasen/ada-pay'); const t = await import('@rosasen/ada-pay/testing'); console.log(m.formatAda(m.nokToLovelace(13, '1.3')), typeof m.verifyReceipt, typeof t.SimulatedVerifier)";
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: root, encoding: "utf8" }).trim(), "10.000000 function function");
});
