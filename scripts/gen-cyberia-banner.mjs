import { readFileSync, writeFileSync } from "node:fs";

// Use CP437/VT220-safe CYBERIA.ans (100% native adv=500 glyphs in Glass_TTY_VT220.ttf,
// zero missing-glyph fallback width drift on box-drawing or bullet characters).
const asciiAns = readFileSync(new URL("../nuts-wasm/banners/CYBERIA.ans", import.meta.url), "utf8");
const plainTxt = readFileSync(new URL("../nuts-wasm/banners/CYBERIA.txt", import.meta.url), "utf8");

// Keep every line of the Cyberia art + [login now...], moving "Give me a name: "
// to the bottom line so the live terminal cursor sits right next to the prompt.
function prepareBanner(raw, promptLine) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const filtered = lines.filter((line) => !line.includes("Give me a name:"));
  return filtered.join("\r\n") + "\r\n" + promptLine;
}

const preparedAns = prepareBanner(asciiAns, " \x1b[1;32mGive me a name:\x1b[0m ");
const preparedTxt = prepareBanner(plainTxt, " Give me a name: ");

function toCBytes(name, str) {
  const bytes = Buffer.from(str, "utf8");
  const hex = [];
  for (let i = 0; i < bytes.length; i += 16) {
    hex.push(
      "    " +
        Array.from(bytes.subarray(i, i + 16))
          .map((b) => `0x${b.toString(16).padStart(2, "0")}`)
          .join(", "),
    );
  }
  return `static const uint8_t ${name}[${bytes.length}] = {\n${hex.join(",\n")}\n};\n`;
}

const header = `/* Auto-generated from nuts-wasm/banners/CYBERIA-utf8.ans and CYBERIA.txt */\n` +
  `#ifndef CYBERIA_BANNER_H\n#define CYBERIA_BANNER_H\n\n#include <stdint.h>\n\n` +
  toCBytes("CYBERIA_BANNER_UTF8_ANS", preparedAns) + "\n" +
  toCBytes("CYBERIA_BANNER_PLAIN_TXT", preparedTxt) + "\n" +
  `#endif /* CYBERIA_BANNER_H */\n`;

writeFileSync(new URL("../nuts-wasm/cyberia_banner.h", import.meta.url), header, "utf8");
console.log(`Generated nuts-wasm/cyberia_banner.h (${Buffer.byteLength(preparedAns)}B ANSI, ${Buffer.byteLength(preparedTxt)}B plain)`);
