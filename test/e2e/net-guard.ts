// Nettsperre for simulert E2E: Node-prosessen får bare koble til 127.0.0.1/localhost.
// Lastes med --import i "test:e2e" og importeres av offline.ts. Forsøk stoppes straks og gir exit 1,
// også når koden under test fanger feilen (som verifierError).
import net from "node:net";

const LOCAL = new Set(["127.0.0.1", "localhost", "::1"]);
const blocked: string[] = [];

function check(host: string): void {
  if (LOCAL.has(host)) return;
  blocked.push(host);
  throw new Error("Simulert E2E: ekstern nettverkstilkobling stoppet: " + host);
}

const connect = net.Socket.prototype.connect as (...args: any[]) => net.Socket;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === "object") {
    if (!first.path) check(first.host ?? "localhost");
  } else if (typeof first === "number") check(typeof args[1] === "string" ? args[1] : "localhost");
  return connect.apply(this, args);
} as typeof net.Socket.prototype.connect;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  check(new URL(input instanceof Request ? input.url : input).hostname.replace(/^\[|\]$/g, ""));
  return realFetch(input, init);
};

process.on("exit", () => {
  if (!blocked.length) return;
  process.stderr.write("Simulert E2E prøvde å nå eksterne verter: " + [...new Set(blocked)].join(", ") + "\n");
  process.exitCode = 1;
});
