import { startDemo } from "./app.js";

const demo = await startDemo();
console.log("ROSÅSEN AS – AdaPay (Preprod) på " + demo.url);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void demo.close().then(() => process.exit(0)));
