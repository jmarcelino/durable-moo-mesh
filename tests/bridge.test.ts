import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractMooLoginName,
  formatBridgeEventForMoo,
  formatMooPresenceForNuts,
  formatNutsPresenceForMoo,
  parseMooBridgeCommand,
} from "../src/bridge";

test("parseMooBridgeCommand parses explicit bridge commands and ambient MOO speech", () => {
  assert.deepEqual(parseMooBridgeCommand("@nutswho"), { type: "nutswho", radioOnly: false });
  assert.deepEqual(parseMooBridgeCommand("@radiowho"), { type: "nutswho", radioOnly: true });
  assert.deepEqual(parseMooBridgeCommand("@nuts Ola Aveiro!"), {
    type: "relay",
    targetRoom: "*",
    text: "Ola Aveiro!",
    intercept: true,
  });
  assert.deepEqual(parseMooBridgeCommand("@radio CQ 868MHz"), {
    type: "relay",
    targetRoom: "radio",
    text: "CQ 868MHz",
    intercept: true,
  });
  assert.deepEqual(parseMooBridgeCommand("@smail CT1RCCN Mensagem de teste"), {
    type: "smail",
    targetUser: "CT1RCCN",
    text: "Mensagem de teste",
  });
  assert.deepEqual(parseMooBridgeCommand("\"Hello room"), {
    type: "relay",
    targetRoom: "ua",
    text: "Hello room",
    intercept: false,
  });
  assert.deepEqual(parseMooBridgeCommand("say Bom dia"), {
    type: "relay",
    targetRoom: "ua",
    text: "Bom dia",
    intercept: false,
  });
  assert.deepEqual(parseMooBridgeCommand("look"), { type: "none" });
});

test("extractMooLoginName captures connect/create player names", () => {
  assert.equal(extractMooLoginName("connect wizard"), "wizard");
  assert.equal(extractMooLoginName("co celso secret123"), "celso");
  assert.equal(extractMooLoginName("create Guest1 pass"), "Guest1");
  assert.equal(extractMooLoginName("say connect wizard"), null);
});

test("bridge formatters render LoRa/NUTS events and cross-world presence", () => {
  const loraLine = formatBridgeEventForMoo({
    kind: "say",
    room: "radio",
    client_id: 2,
    sender: "CT1RCCN",
    hw_auth: 1,
    pubkey_fp: "a1b2c3d4e5f60708",
    rssi: -92,
    snr: 8,
    hops: 1,
    text: "CQ RCCN",
  });
  assert.equal(loraLine, "[RCCN/LoRa CT1RCCN (-92dBm, 1h)] CQ RCCN\r\n");

  const nutsPresence = formatNutsPresenceForMoo(
    {
      gatewayOnline: true,
      users: [
        { name: "celso", room: "ua", level: "USER", hw_auth: 0, pubkey_fp: "", rssi: 0, snr: 0, hops: 0 },
        { name: "CT1RCCN", room: "radio", level: "USER", hw_auth: 1, pubkey_fp: "a1b2c3d4", rssi: -92, snr: 8, hops: 1 },
      ],
    },
    false,
  );
  assert.match(nutsPresence, /Gateway \(\/nuts\/mesh\): ONLINE/);
  assert.match(nutsPresence, /\[LoRa\] CT1RCCN in radio \| ATECC608A:a1b2c3d4/);
  assert.match(nutsPresence, /\[NUTS\] celso \(USER\) in ua/);

  const mooPresence = formatMooPresenceForNuts({
    players: [{ name: "wizard", transport: "ws" }],
  });
  assert.match(mooPresence, /LambdaMOO Players/);
  assert.match(mooPresence, /wizard.*\(WS\)/);
});
