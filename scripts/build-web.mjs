import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const output = new URL("dist/web/", root);
await Promise.all([
  mkdir(new URL("assets/", output), { recursive: true }),
  mkdir(new URL("modem/wasm/", output), { recursive: true }),
  mkdir(new URL("modem/worklet/", output), { recursive: true }),
]);
await Promise.all([
  ...["index.html", "style.css", "nuts.html", "nuts-crt.js", "nuts-crt.css", "radio.html", "radio.js", "radio.css"].map((name) =>
    copyFile(new URL(`web/${name}`, root), new URL(name, output)),
  ),
  ...[
    "modem/wasm/dialup_modem.wasm",
    "modem/wasm/dialup_modem.mjs",
    "modem/worklet/modem-worklet.js",
    "modem/sdp-pcmu.js",
    "modem/realtimekit-transport.js",
    "modem/v34-transport.js",
  ].map((rel) => copyFile(new URL(`web/${rel}`, root), new URL(rel, output))),
  copyFile(new URL("../wasm/librio_wasm_bg.wasm", import.meta.resolve("rioterm")), new URL("assets/rioterm.wasm", output)),
  copyFile(new URL("web/fonts/Glass_TTY_VT220.ttf", root), new URL("assets/Glass_TTY_VT220.ttf", output)),
  copyFile(new URL("web/glasstty-LICENSE.txt", root), new URL("assets/glasstty-LICENSE.txt", output)),
  copyFile(new URL("web/rioterm-LICENSE.txt", root), new URL("assets/rioterm-LICENSE.txt", output)),
  copyFile(new URL("web/octicons-LICENSE.txt", root), new URL("assets/octicons-LICENSE.txt", output)),
  build({
    entryPoints: [fileURLToPath(new URL("web/client.ts", root))],
    outfile: fileURLToPath(new URL("assets/client.js", output)),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "eof",
  }),
]);
console.log("Built browser terminal assets in dist/web");
