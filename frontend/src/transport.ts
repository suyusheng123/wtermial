// Binary WebSocket carrying all terminal I/O. Frame layout (see internal/proto):
//   [sessionID u32 LE][type u8][payload]

import type { ShellEvent } from './integration';

const S_DATA = 1;
const S_EXIT = 2;
const S_EVENT = 3;

const C_INPUT = 1;
const C_RESIZE = 2;
const C_ACK = 3;
const C_VISIBILITY = 4;
const C_SHIFT_ENTER = 5;
const C_ATTACH = 6;
const C_CMDLINE = 7;

export interface SessionHandlers {
  data(d: Uint8Array): void;
  exit(code: number): void;
  event(ev: ShellEvent): void;
}

export type FrameObserver = (sid: number, bytes: number) => void;

export class Transport {
  private ws!: WebSocket;
  private handlers = new Map<number, SessionHandlers>();
  private enc = new TextEncoder();
  private dec = new TextDecoder();
  private observers = new Set<FrameObserver>();
  onClose?: () => void;

  /** Unique per page load; the backend routes a session's frames only to its owner. */
  readonly clientId = crypto.randomUUID();

  connect(url: string, token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `${url}?token=${encodeURIComponent(token)}&client=${encodeURIComponent(this.clientId)}`,
      );
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('pty websocket failed'));
      ws.onclose = () => this.onClose?.();
      ws.onmessage = (ev) => this.dispatch(ev.data as ArrayBuffer);
      this.ws = ws;
    });
  }

  private dispatch(buf: ArrayBuffer) {
    if (buf.byteLength < 5) return;
    const dv = new DataView(buf);
    const sid = dv.getUint32(0, true);
    const typ = dv.getUint8(4);
    const h = this.handlers.get(sid);
    if (typ === S_DATA) {
      const payload = new Uint8Array(buf, 5);
      if (this.observers.size) for (const o of this.observers) o(sid, payload.length);
      h?.data(payload);
    } else if (typ === S_EVENT) {
      try {
        h?.event(JSON.parse(this.dec.decode(new Uint8Array(buf, 5))) as ShellEvent);
      } catch {
        /* malformed event */
      }
    } else if (typ === S_EXIT) {
      h?.exit(buf.byteLength >= 9 ? dv.getUint32(5, true) : 0);
      this.handlers.delete(sid);
    }
  }

  register(sid: number, h: SessionHandlers) {
    this.handlers.set(sid, h);
  }

  unregister(sid: number) {
    this.handlers.delete(sid);
  }

  observe(o: FrameObserver): () => void {
    this.observers.add(o);
    return () => this.observers.delete(o);
  }

  private send(sid: number, typ: number, payload?: Uint8Array) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const n = payload ? payload.length : 0;
    const b = new Uint8Array(5 + n);
    new DataView(b.buffer).setUint32(0, sid, true);
    b[4] = typ;
    if (payload) b.set(payload, 5);
    this.ws.send(b);
  }

  input(sid: number, s: string) {
    this.send(sid, C_INPUT, this.enc.encode(s));
  }

  inputBinary(sid: number, s: string) {
    // xterm's onBinary delivers a byte string (each char is one byte).
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
    this.send(sid, C_INPUT, b);
  }

  resize(sid: number, cols: number, rows: number) {
    const p = new Uint8Array(4);
    const dv = new DataView(p.buffer);
    dv.setUint16(0, cols, true);
    dv.setUint16(2, rows, true);
    this.send(sid, C_RESIZE, p);
  }

  ack(sid: number, n: number) {
    const p = new Uint8Array(4);
    new DataView(p.buffer).setUint32(0, n, true);
    this.send(sid, C_ACK, p);
  }

  visibility(sid: number, visible: boolean) {
    this.send(sid, C_VISIBILITY, new Uint8Array([visible ? 1 : 0]));
  }

  shiftEnter(sid: number) {
    this.send(sid, C_SHIFT_ENTER);
  }

  attach(sid: number) {
    this.send(sid, C_ATTACH);
  }

  /** Report the line typed at a cmd.exe prompt (cmd cannot report it). */
  commandLine(sid: number, line: string) {
    this.send(sid, C_CMDLINE, this.enc.encode(line));
  }
}
