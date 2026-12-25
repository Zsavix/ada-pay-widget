import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
rmSync("dist", { recursive: true, force: true });
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], { stdio: "inherit" });
await build({ entryPoints: ["src/widget/index.ts"], outfile: "dist/widget/ada-pay-widget.js", bundle: true, format: "iife", globalName: "AdaPayWidget", platform: "browser", target: "es2022", minify: true, legalComments: "inline" });
console.log("Bygget dist/sdk og dist/widget/ada-pay-widget.js");
