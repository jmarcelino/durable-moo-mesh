export interface SdpPcmuResult {
  sdp: string;
  pcmuPayloadType: string;
  strippedCodecs: string[];
}

export function forcePcmuOnlySdp(rawSdp: string): SdpPcmuResult;
export const RAW_MODEM_AUDIO_CONSTRAINTS: MediaTrackConstraints;
export function enforceTransceiverPcmu(transceiver: RTCRtpTransceiver): boolean;
