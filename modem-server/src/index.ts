import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  generateCloudflareIceServers,
  isCloudflareTurnConfigured,
} from './cloudflare-turn.ts';
import { WebRtcPcmuSession } from './webrtc-pcmu-peer.ts';

/**
 * Cyberia WebRTC G.711 PCMU Modem Server
 *
 * Listens on PORT (default 8788, alongside Wrangler dev on 8787) and bridges
 * real browser WebRTC G.711 PCMU (PT 0) audio calls into Cyberia (/nuts/ws?raw=1).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.resolve(__dirname, '../.env'));

function loadDotEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

const PORT = Number(process.env.PORT ?? 8788);
const CYBERIA_WS_URL = process.env.CYBERIA_WS_URL ?? 'ws://127.0.0.1:8787/nuts/ws?raw=1';
const PHY_TYPE = Number(process.env.DIALUP_PHY ?? 0);
const TARGET_BPS = Number(process.env.DIALUP_BPS ?? 33600);

function setCorsHeaders(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

const httpServer = http.createServer(async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'cyberia-webrtc-modem-server',
        cyberiaWsUrl: CYBERIA_WS_URL,
        cloudflareTurnConfigured: isCloudflareTurnConfigured(),
        endpoints: ['/signal', '/api/ice-servers', '/health'],
      })
    );
    return;
  }

  if (req.url === '/api/ice-servers') {
    const ice = await generateCloudflareIceServers();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ice));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Cyberia WebRTC PCMU Modem Server. Endpoints: ws:///signal, GET /api/ice-servers, GET /health\n');
});

const wss = new WebSocketServer({ server: httpServer });
let nextSessionId = 1;

wss.on('connection', async (ws: WebSocket, req) => {
  const id = nextSessionId++;
  const urlPath = (req.url ?? '/signal').split('?')[0];
  if (urlPath !== '/signal') {
    ws.close(1008, 'Use /signal for WebRTC PCMU signaling');
    return;
  }

  console.log(`[RTC #${id}] Signaling WebSocket connected`);
  const iceConfig = await generateCloudflareIceServers();
  if (iceConfig.warning) {
    console.warn(`[RTC #${id}] TURN warning: ${iceConfig.warning}`);
  } else {
    console.log(`[RTC #${id}] ICE provider: ${iceConfig.provider} (turnEnabled=${iceConfig.turnEnabled})`);
  }

  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type: 'ice-servers', ...iceConfig }));
  }

  let rtcSession: WebRtcPcmuSession | null = null;
  const pendingCandidates: Array<{
    candidate?: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }> = [];

  ws.on('message', async (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'offer' && typeof msg.sdp === 'string') {
      try {
        rtcSession?.close();
        const phyType = typeof msg.phyType === 'number' ? msg.phyType : PHY_TYPE;
        const targetBitRate = typeof msg.targetBitRate === 'number' ? msg.targetBitRate : TARGET_BPS;
        const enablePstn = msg.enablePstn !== false;
        const forceRelay = Boolean(msg.forceRelay && iceConfig.turnEnabled);

        rtcSession = new WebRtcPcmuSession({
          phyType,
          targetBitRate,
          enablePstn,
          cyberiaWsUrl: CYBERIA_WS_URL,
          iceServers: iceConfig.iceServers,
          forceRelay,
          onIceCandidate: (candidate) => {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify({ type: 'ice', candidate }));
            }
          },
          onLog: (line) => console.log(`[RTC #${id}] ${line}`),
          onStatus: (status) => {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify({ type: 'server-status', status }));
            }
          },
        });

        const answerSdp = await rtcSession.handleOffer(msg.sdp);
        for (const c of pendingCandidates) {
          await rtcSession.addRemoteIceCandidate(c);
        }
        pendingCandidates.length = 0;

        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'answer',
              sdp: answerSdp,
              turnEnabled: iceConfig.turnEnabled,
              provider: iceConfig.provider,
            })
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[RTC #${id}] Offer handling failed:`, err);
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message }));
        }
      }
    } else if (msg.type === 'ice' && msg.candidate) {
      if (rtcSession) await rtcSession.addRemoteIceCandidate(msg.candidate);
      else pendingCandidates.push(msg.candidate);
    }
  });

  ws.on('close', () => {
    console.log(`[RTC #${id}] Signaling disconnected -> closing WebRTC PCMU session`);
    rtcSession?.close();
    rtcSession = null;
  });
});

httpServer.listen(PORT, () => {
  console.log(`Cyberia WebRTC PCMU Modem Server listening on http://127.0.0.1:${PORT}`);
  console.log(`  - WebRTC G.711 PCMU Signaling : ws://127.0.0.1:${PORT}/signal`);
  console.log(`  - Cyberia Talker Target       : ${CYBERIA_WS_URL}`);
  console.log(`  - Cloudflare TURN ICE API     : ${isCloudflareTurnConfigured() ? 'ENABLED' : 'STUN fallback (set CLOUDFLARE_TURN_KEY_ID & CLOUDFLARE_TURN_API_TOKEN in modem-server/.env)'}`);
  if (isCloudflareTurnConfigured()) {
    void generateCloudflareIceServers();
  }
});
