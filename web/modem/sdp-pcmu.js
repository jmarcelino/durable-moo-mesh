/**
 * Strict WebRTC SDP Munging for DialupRTC / completely-nuts
 *
 * Forces uncompressed G.711 PCMU (8 kHz, 8-bit u-law, payload type 0) on all
 * audio m= sections and strips lossy voice codecs (Opus, G.722, CN, etc.) so
 * QAM/FSK modem waveforms are preserved end-to-end across WebRTC.
 */

export function forcePcmuOnlySdp(rawSdp) {
  const lineEnding = '\r\n';
  const lines = rawSdp.replace(/\r?\n$/, '').split(/\r?\n/);
  const out = [];

  let inAudioSection = false;
  let pcmuPt = '0';
  const strippedCodecs = [];
  const audioLines = [];

  const flushAudioSection = () => {
    if (audioLines.length === 0) return;

    const ptToCodec = new Map();
    for (const line of audioLines) {
      const m = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)\/(\d+)/i);
      if (m) {
        const [, pt, codec, rate] = m;
        ptToCodec.set(pt, `${codec}/${rate}`);
        if (codec.toUpperCase() === 'PCMU' && rate === '8000') {
          pcmuPt = pt;
        }
      }
    }

    for (const [pt, codec] of ptToCodec.entries()) {
      if (pt !== pcmuPt) {
        strippedCodecs.push(`${codec} (PT ${pt})`);
      }
    }

    let hasPcmuRtpmap = false;
    let hasPtime = false;

    for (const line of audioLines) {
      if (line.trim() === '') continue;
      if (line.startsWith('m=audio ')) {
        const parts = line.split(' ');
        const header = parts.slice(0, 3).join(' ');
        out.push(`${header} ${pcmuPt}`);
        continue;
      }

      const rtpmapMatch = line.match(/^a=rtpmap:(\d+)\s+/);
      if (rtpmapMatch) {
        if (rtpmapMatch[1] === pcmuPt) {
          hasPcmuRtpmap = true;
          out.push(line);
        }
        continue;
      }

      const fmtpMatch = line.match(/^a=fmtp:(\d+)\s+/);
      if (fmtpMatch) {
        if (fmtpMatch[1] === pcmuPt) out.push(line);
        continue;
      }

      const rtcpFbMatch = line.match(/^a=rtcp-fb:(\d+)\s+/);
      if (rtcpFbMatch) {
        if (rtcpFbMatch[1] === pcmuPt) out.push(line);
        continue;
      }

      if (line.startsWith('a=ptime:')) {
        hasPtime = true;
        out.push('a=ptime:20');
        continue;
      }

      if (line.startsWith('a=maxptime:')) {
        out.push('a=maxptime:20');
        continue;
      }

      out.push(line);
    }

    if (!hasPcmuRtpmap) {
      out.push(`a=rtpmap:${pcmuPt} PCMU/8000`);
    }
    if (!hasPtime) {
      out.push('a=ptime:20');
      out.push('a=maxptime:20');
    }

    audioLines.length = 0;
  };

  for (const line of lines) {
    if (line.startsWith('m=')) {
      if (inAudioSection) flushAudioSection();
      inAudioSection = line.startsWith('m=audio ');
      if (inAudioSection) audioLines.push(line);
      else out.push(line);
    } else if (inAudioSection) {
      audioLines.push(line);
    } else {
      out.push(line);
    }
  }

  if (inAudioSection) flushAudioSection();

  return {
    sdp: out.join(lineEnding) + lineEnding,
    pcmuPayloadType: pcmuPt,
    strippedCodecs,
  };
}

export const RAW_MODEM_AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 1,
  sampleRate: 48000,
};

export function enforceTransceiverPcmu(transceiver) {
  if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) {
    return false;
  }
  const caps = RTCRtpSender.getCapabilities('audio');
  if (!caps || !caps.codecs) return false;

  const pcmuCodecs = caps.codecs.filter(
    (c) => c.mimeType.toLowerCase() === 'audio/pcmu' && c.clockRate === 8000
  );
  if (pcmuCodecs.length === 0 || !transceiver.setCodecPreferences) {
    return false;
  }
  try {
    transceiver.setCodecPreferences(pcmuCodecs);
    return true;
  } catch {
    return false;
  }
}
