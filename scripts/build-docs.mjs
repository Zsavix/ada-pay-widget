// Copies the built widget into docs/ so GitHub Pages can serve it.
import { copyFileSync } from "node:fs";
copyFileSync(new URL("../dist/widget/ada-pay-widget.js", import.meta.url), new URL("../docs/ada-pay-widget.js", import.meta.url));
