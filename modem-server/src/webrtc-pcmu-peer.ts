import {
  RTCPeerConnection,
  MediaStreamTrack,
  RTCRtpCodecParameters,
  RtpPacket,
  RtpHeader,
  RTCSessionDescription,
  RTCIceCandidate,
} from 'werift';
import {
  toWeriftIceServers,
  type IceServerEntry,
} from './cloudflare-turn.ts';
import {
  CyberiaModemSession,
  type ServerModemStatus,
} from './cyberia-modem-session.ts';

export interface WebRtcPeerOptions {
  phyType: number;
  targetBitRate: number;
  enablePstn: boolean;
  cyberiaWsUrl: string;
  iceServers: IceServerEntry[];
  forceRelay?: boolean;
  onIceCandidate: (candidate: {
    candidate: string;
    sdpMid?: string;
    sdpMLineIndex?: number;
  }) => void;
  onLog: (msg: string) => void;
  onStatus?: (status: ServerModemStatus) => void;
}

const PCMU_SAMPLES_PER_20MS = 160;
const PCMU_PT = 0;

export class WebRtcPcmuSession {
  private readonly opts: WebRtcPeerOptions;
  private pc: RTCPeerConnection | null = null;
  private localTrack: MediaStreamTrack | null = null;
  private modem: CyberiaModemSession | null = null;

  private pacerTimer: NodeJS.Timeout | null = null;
  private pacerStarted = false;
  private nextTickMs = 0;

  private txSeq = Math.floor(Math.random() * 0xffff);
  private txTimestamp = Math.floor(Math.random() * 0xffffffff) >>> 0;
  private readonly txSsrc = (0x43594252 ^ Math.floor(Math.random() * 0xffff)) >>> 0;
  private txPackets = 0;

  private lastRxSeq: number | null = null;
  private rxPackets = 0;
  private rxLostPackets = 0;

  constructor(opts: WebRtcPeerOptions) {
    this.opts = opts;
  }

  async handleOffer(offerSdp: string): Promise<string> {
    const t0 = performance.now();
    const pcmuCodec = new RTCRtpCodecParameters({
      mimeType: 'audio/PCMU',
      clockRate: 8000,
      channels: 1,
      payloadType: PCMU_PT,
    });

    const weriftIce =
      this.opts.iceServers.length > 0
        ? toWeriftIceServers(this.opts.iceServers, Boolean(this.opts.forceRelay))
        : [];
    this.pc = new RTCPeerConnection({
      codecs: {
        audio: [pcmuCodec],
        video: [],
      },
      iceServers: weriftIce,
      iceTransportPolicy: this.opts.forceRelay ? 'relay' : 'all',
      iceAdditionalHostAddresses: this.opts.forceRelay ? undefined : ['127.0.0.1'],
      iceUseDefaultStunServer: false,
    });

    this.modem = new CyberiaModemSession({
      phyType: this.opts.phyType,
      targetBitRate: this.opts.targetBitRate,
      enablePstn: this.opts.enablePstn,
      cyberiaWsUrl: this.opts.cyberiaWsUrl,
      onLog: this.opts.onLog,
      onStatus: this.opts.onStatus,
    });
    await this.modem.start();

    this.pc.onIceCandidate.subscribe((cand) => {
      if (!cand || !cand.candidate) return;
      this.opts.onIceCandidate({
        candidate: cand.candidate,
        sdpMid: cand.sdpMid,
        sdpMLineIndex: cand.sdpMLineIndex,
      });
    });

    this.pc.connectionStateChange.subscribe((state) => {
      this.opts.onLog(`[WEBRTC] PeerConnection state -> ${state}`);
      if (state === 'connected') {
        this.startTxPacer();
      } else if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        this.stopTxPacer();
      }
    });

    this.pc.iceConnectionStateChange.subscribe((state) => {
      this.opts.onLog(`[WEBRTC] ICE state -> ${state}`);
    });

    this.pc.onTrack.subscribe((track) => {
      if (track.kind !== 'audio') return;
      this.opts.onLog('[WEBRTC] Attached inbound browser audio track (PCMU/8000 PT 0)');
      track.onReceiveRtp.subscribe((rtp) => {
        this.handleInboundRtp(rtp);
      });
    });

    await this.pc.setRemoteDescription(new RTCSessionDescription(offerSdp, 'offer'));

    this.localTrack = new MediaStreamTrack({ kind: 'audio' });
    const audioTransceiver = this.pc.getTransceivers().find((t) => t.kind === 'audio');
    if (audioTransceiver) {
      audioTransceiver.direction = 'sendrecv';
      audioTransceiver.sender.replaceTrack(this.localTrack);
    } else {
      this.pc.addTransceiver(this.localTrack, { direction: 'sendrecv' });
    }

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);

    this.opts.onLog(
      `[WEBRTC] Created PCMU-only SDP answer in ${Math.round(performance.now() - t0)} ms (iceServers=${weriftIce.length}, forceRelay=${Boolean(this.opts.forceRelay)})`
    );

    return this.pc.localDescription?.sdp ?? answer.sdp;
  }

  async addRemoteIceCandidate(candidate: {
    candidate?: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }): Promise<void> {
    if (!this.pc || !candidate?.candidate) return;
    try {
      await this.pc.addIceCandidate(
        new RTCIceCandidate({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? undefined,
          sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
        })
      );
    } catch (err) {
      this.opts.onLog(
        `[WEBRTC] Ignored ICE candidate: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private handleInboundRtp(rtp: RtpPacket): void {
    if (!this.modem) return;
    if (!this.pacerStarted) this.startTxPacer();

    const payload = rtp.payload;
    if (!payload || payload.length === 0) return;

    const seq = rtp.header.sequenceNumber;
    if (this.lastRxSeq !== null) {
      const delta = (seq - this.lastRxSeq) & 0xffff;
      if (delta === 0 || delta > 32768) return;
      if (delta > 1 && delta <= 10) {
        const missing = delta - 1;
        this.rxLostPackets += missing;
        this.modem.processRxPcmu(new Uint8Array(missing * PCMU_SAMPLES_PER_20MS).fill(0xff));
      }
    }
    this.lastRxSeq = seq;
    this.rxPackets++;

    this.modem.processRxPcmu(
      new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
    );
  }

  private startTxPacer(): void {
    if (this.pacerStarted || !this.localTrack || !this.modem) return;
    this.pacerStarted = true;
    this.nextTickMs = performance.now();
    this.opts.onLog('[WEBRTC] Started 20 ms G.711 PCMU RTP pacer (160 samples/pkt @ 8 kHz)');

    const tick = () => {
      if (!this.pacerStarted || !this.localTrack || !this.modem) return;

      const now = performance.now();
      let sentThisCycle = 0;
      while (now >= this.nextTickMs && sentThisCycle < 3) {
        const ulaw = this.modem.pullTxPcmu(PCMU_SAMPLES_PER_20MS);
        const pkt = new RtpPacket(
          new RtpHeader({
            version: 2,
            payloadType: PCMU_PT,
            marker: this.txPackets === 0,
            sequenceNumber: this.txSeq,
            timestamp: this.txTimestamp,
            ssrc: this.txSsrc,
          }),
          Buffer.from(ulaw.buffer, ulaw.byteOffset, ulaw.byteLength)
        );
        this.localTrack.writeRtp(pkt);

        this.txSeq = (this.txSeq + 1) & 0xffff;
        this.txTimestamp = (this.txTimestamp + PCMU_SAMPLES_PER_20MS) >>> 0;
        this.txPackets++;
        this.nextTickMs += 20;
        sentThisCycle++;
      }

      if (now - this.nextTickMs > 100) this.nextTickMs = now + 20;
      const delay = Math.max(1, Math.round(this.nextTickMs - performance.now()));
      this.pacerTimer = setTimeout(tick, delay);
    };

    this.pacerTimer = setTimeout(tick, 0);
  }

  private stopTxPacer(): void {
    this.pacerStarted = false;
    if (this.pacerTimer) {
      clearTimeout(this.pacerTimer);
      this.pacerTimer = null;
    }
  }

  close(): void {
    this.stopTxPacer();
    if (this.txPackets > 0 || this.rxPackets > 0) {
      this.opts.onLog(
        `[WEBRTC] Session closed (txPkts=${this.txPackets}, rxPkts=${this.rxPackets}, rxLost=${this.rxLostPackets})`
      );
    }
    this.modem?.stop();
    this.modem = null;
    this.pc?.close();
    this.pc = null;
    this.localTrack = null;
  }
}
