import {
  enforceTransceiverPcmu,
  forcePcmuOnlySdp,
  RAW_MODEM_AUDIO_CONSTRAINTS,
} from './sdp-pcmu.js';

/**
 * DialupRTC WebRTC G.711 PCMU Transport (with Cloudflare Realtime TURN)
 */
export class RealtimeKitPcmuTransport {
  constructor(cfg, cbs) {
    this.cfg = cfg;
    this.cbs = cbs;
    this.pc = null;
    this.ws = null;
    this.pendingRemoteCandidates = [];
    this.remoteDescSet = false;
  }

  async connect(localModemTxStream) {
    this.cbs.onStateChange('connecting');

    const txTrack = localModemTxStream.getAudioTracks()[0];
    if (txTrack && txTrack.applyConstraints) {
      try {
        await txTrack.applyConstraints(RAW_MODEM_AUDIO_CONSTRAINTS);
      } catch {
        // Synthetic MediaStreamAudioDestinationNode tracks are already raw
      }
    }

    if (
      this.cfg.signalingUrl.startsWith('http://') ||
      this.cfg.signalingUrl.startsWith('https://')
    ) {
      this.initPeerConnection(
        localModemTxStream,
        txTrack,
        this.cfg.iceServers ?? [{ urls: 'stun:stun.cloudflare.com:3478' }],
        false
      );
      await this.negotiateCloudflareRealtimeHttp();
    } else {
      await this.negotiateWebSocket(localModemTxStream, txTrack);
    }
  }

  initPeerConnection(localModemTxStream, txTrack, iceServers, forceRelay) {
    const pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: forceRelay ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
    });
    this.pc = pc;
    this.remoteDescSet = false;
    this.pendingRemoteCandidates = [];

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      this.cbs.onStateChange(st);
      this.cbs.onLog(`[RTC] PeerConnection state -> ${st}`);
      if (st === 'connected') {
        void this.inspectConnectionStats();
      }
    };

    pc.oniceconnectionstatechange = () => {
      this.cbs.onLog(`[RTC] ICE state -> ${pc.iceConnectionState}`);
    };

    pc.ontrack = (evt) => {
      const stream = evt.streams[0] ?? new MediaStream([evt.track]);
      this.cbs.onLog(`[RTC] Remote audio track received (id=${evt.track.id})`);
      this.cbs.onRemoteStream(stream);
    };

    const transceiver = pc.addTransceiver(txTrack, {
      direction: 'sendrecv',
      streams: [localModemTxStream],
    });
    const prefOk = enforceTransceiverPcmu(transceiver);
    this.cbs.onLog(
      `[RTC] Audio transceiver PCMU preference ${
        prefOk ? 'enforced via setCodecPreferences' : 'enforced via SDP munging'
      }`
    );

    return pc;
  }

  async negotiateWebSocket(localModemTxStream, txTrack) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.cfg.signalingUrl);
      this.ws = ws;
      let offerSent = false;
      let settled = false;

      const startOfferWithIce = async (iceServers, turnEnabled, provider) => {
        if (offerSent) return;
        offerSent = true;
        try {
          const useRelay = Boolean(this.cfg.forceRelay && turnEnabled);
          this.cbs.onLog(
            `[ICE] Provider: ${provider} (turn=${turnEnabled}, policy=${useRelay ? 'relay' : 'all'})`
          );
          this.cbs.onIceInfo?.({ provider, turnEnabled });

          const pc = this.initPeerConnection(localModemTxStream, txTrack, iceServers, useRelay);

          pc.onicecandidate = (evt) => {
            if (evt.candidate && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'ice', candidate: evt.candidate.toJSON() }));
            }
          };

          const rawOffer = await pc.createOffer();
          const munged = forcePcmuOnlySdp(rawOffer.sdp ?? '');
          this.cbs.onLog(
            `[SDP] Forced PCMU/8000 (PT ${munged.pcmuPayloadType}); stripped ${munged.strippedCodecs.length} codec(s)${
              munged.strippedCodecs.length > 0 ? ': ' + munged.strippedCodecs.join(', ') : ''
            }`
          );

          let offerSdpToSend = munged.sdp;
          try {
            await pc.setLocalDescription({ type: 'offer', sdp: munged.sdp });
          } catch (sdpErr) {
            this.cbs.onLog(
              `[SDP] Local SDP munge rejected (${sdpErr instanceof Error ? sdpErr.message : String(sdpErr)}), using rawOffer`
            );
            await pc.setLocalDescription(rawOffer);
            offerSdpToSend = forcePcmuOnlySdp(pc.localDescription?.sdp ?? rawOffer.sdp ?? '').sdp;
          }

          ws.send(
            JSON.stringify({
              type: 'offer',
              sessionId: this.cfg.sessionId ?? 'cyberia-dialup',
              sdp: offerSdpToSend,
              phyType: this.cfg.phyType ?? 0,
              targetBitRate: this.cfg.targetBitRate ?? 33600,
              enablePstn: this.cfg.enablePstn !== false,
              forceRelay: useRelay,
            })
          );
          if (!settled) {
            settled = true;
            resolve();
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      };

      let iceWaitTimer = null;

      ws.onopen = () => {
        this.cbs.onLog(`[RTC] Connected to signaling ${this.cfg.signalingUrl}`);
        iceWaitTimer = window.setTimeout(() => {
          void startOfferWithIce(
            this.cfg.iceServers ?? [{ urls: 'stun:stun.cloudflare.com:3478' }],
            false,
            'stun-default'
          );
        }, 1200);
      };

      ws.onerror = () => {
        if (iceWaitTimer !== null) clearTimeout(iceWaitTimer);
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket signaling failed: ${this.cfg.signalingUrl}`));
        }
      };

      ws.onmessage = async (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.type === 'ice-servers') {
          if (iceWaitTimer !== null) {
            clearTimeout(iceWaitTimer);
            iceWaitTimer = null;
          }
          if (msg.warning) this.cbs.onLog(`[TURN] ${msg.warning}`);
          await startOfferWithIce(
            msg.iceServers ?? [{ urls: 'stun:stun.cloudflare.com:3478' }],
            Boolean(msg.turnEnabled),
            msg.provider ?? 'cloudflare'
          );
        } else if (msg.type === 'answer' && msg.sdp && this.pc) {
          const munged = forcePcmuOnlySdp(msg.sdp);
          await this.pc.setRemoteDescription({ type: 'answer', sdp: munged.sdp });
          this.remoteDescSet = true;
          for (const cand of this.pendingRemoteCandidates) {
            await this.pc.addIceCandidate(cand).catch(() => {});
          }
          this.pendingRemoteCandidates = [];
          this.cbs.onLog('[RTC] Applied server PCMU-only SDP answer');
        } else if (msg.type === 'ice' && msg.candidate && this.pc) {
          if (this.remoteDescSet) {
            await this.pc.addIceCandidate(msg.candidate).catch(() => {});
          } else {
            this.pendingRemoteCandidates.push(msg.candidate);
          }
        } else if (msg.type === 'server-status' && msg.status) {
          this.cbs.onServerStatus?.(msg.status);
        } else if (msg.type === 'error') {
          this.cbs.onLog(`[RTC] Server error: ${msg.message}`);
        }
      };
    });
  }

  async negotiateCloudflareRealtimeHttp() {
    if (!this.pc) return;
    const rawOffer = await this.pc.createOffer();
    const munged = forcePcmuOnlySdp(rawOffer.sdp ?? '');
    this.cbs.onLog(
      `[SDP] Forced PCMU/8000 (PT ${munged.pcmuPayloadType}); stripped ${munged.strippedCodecs.length} codec(s)`
    );

    await this.pc.setLocalDescription({ type: 'offer', sdp: munged.sdp });
    await this.waitForIceGatheringComplete(this.pc);

    const localSdp = forcePcmuOnlySdp(this.pc.localDescription?.sdp ?? '').sdp;
    const headers = { 'Content-Type': 'application/json' };
    if (this.cfg.authToken) headers['Authorization'] = `Bearer ${this.cfg.authToken}`;

    const res = await fetch(this.cfg.signalingUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: this.cfg.sessionId,
        sessionDescription: { type: 'offer', sdp: localSdp },
      }),
    });
    if (!res.ok) {
      throw new Error(`RealtimeKit signaling HTTP ${res.status}: ${await res.text()}`);
    }

    const payload = await res.json();
    const answerSdp = payload.sessionDescription?.sdp ?? payload.sdp;
    if (!answerSdp) throw new Error('RealtimeKit signaling response missing answer SDP');

    const mungedAnswer = forcePcmuOnlySdp(answerSdp);
    await this.pc.setRemoteDescription({ type: 'answer', sdp: mungedAnswer.sdp });
    this.cbs.onLog('[RTC] Remote PCMU-only SDP answer applied');
  }

  waitForIceGatheringComplete(pc) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 2500);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(timer);
          resolve();
        }
      };
    });
  }

  async inspectConnectionStats() {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      const codecs = [];
      const localCands = new Map();
      const remoteCands = new Map();
      let activePair = null;

      stats.forEach((report) => {
        if (report.type === 'codec') {
          codecs.push(`${report.mimeType}/${report.clockRate}`);
        } else if (report.type === 'local-candidate') {
          localCands.set(report.id, report);
        } else if (report.type === 'remote-candidate') {
          remoteCands.set(report.id, report);
        } else if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          activePair = report;
        }
      });

      if (codecs.length > 0) this.cbs.onLog(`[RTC] Active codec(s): ${codecs.join(', ')}`);
      if (activePair) {
        const lc = localCands.get(activePair.localCandidateId);
        const rc = remoteCands.get(activePair.remoteCandidateId);
        const pairSummary = `${lc?.candidateType ?? '?'} (${lc?.protocol ?? '?'}) <-> ${rc?.candidateType ?? '?'} (${rc?.protocol ?? '?'})`;
        this.cbs.onLog(`[ICE] Active path: ${pairSummary}`);
        this.cbs.onIceInfo?.({
          provider:
            lc?.candidateType === 'relay' || rc?.candidateType === 'relay'
              ? 'cloudflare-turn-relay'
              : 'direct-ice',
          turnEnabled: lc?.candidateType === 'relay' || rc?.candidateType === 'relay',
          candidatePair: pairSummary,
        });
      }
    } catch {
      // Non-fatal stats error
    }
  }

  close() {
    this.ws?.close();
    this.ws = null;
    this.pc?.close();
    this.pc = null;
    this.cbs.onStateChange('closed');
  }
}
