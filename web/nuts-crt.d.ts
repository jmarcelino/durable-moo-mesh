export const NUTS_TILDE_TO_ANSI: Readonly<Record<string, string>>;

export interface AnsiSegment {
  text: string;
  classes: string[];
}

export function nutsTildeToAnsi(text: string): string;
export function parseAnsiSegments(input: string): AnsiSegment[];

export class AnsiStreamParser {
  pending: string;
  constructor();
  reset(): void;
  push(chunk: string): { clear: boolean; segments: AnsiSegment[] };
}

export class TransportAdapter {
  readonly name: string;
  state: string;
  constructor(name: string);
  onBytes(cb: (bytes: Uint8Array) => void): () => void;
  onControl(cb: (msg: unknown) => void): () => void;
  onStateChange(cb: (state: string, detail: string) => void): () => void;
  connect(): void;
  disconnect(): void;
  sendBytes(bytes: Uint8Array): boolean;
  sendControl(payload: unknown): boolean | void;
}

export class WebSocketTransport extends TransportAdapter {
  constructor(endpointPath?: string);
}

export class V34ModemAudioWorkletTransport extends TransportAdapter {
  constructor(options?: Record<string, unknown>);
}

export const TransportRegistry: Readonly<{
  websocket: () => WebSocketTransport;
  "v34-audioworklet": (options?: Record<string, unknown>) => V34ModemAudioWorkletTransport;
}>;

export class PacketRadioAudio {
  enabled: boolean;
  unlock(): void;
  setEnabled(on: boolean): void;
  play(kind?: "tx" | "smail" | "join"): void;
}
