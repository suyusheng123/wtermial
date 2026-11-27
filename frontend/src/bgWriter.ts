// Feeds output of hidden terminals into xterm in small pieces, one piece in
// flight at a time. xterm parses each write in a task of up to ~12ms; with
// many busy background tabs those tasks queue back to back and delay the
// visible tab's keystroke echo. Small serialized chunks bound every
// background task to ~1ms so input and the visible terminal stay responsive.
// Acks are sent only after parsing, so backpressure reaches the pty.

export const BG_CHUNK = 16 * 1024;

export interface BgTarget {
  bgPending: Uint8Array[];
  bgQueued: boolean;
  writeChunk(d: Uint8Array, done: () => void): void;
}

export class BackgroundWriter {
  private ready: BgTarget[] = [];
  private busy = false;

  push(v: BgTarget, d: Uint8Array) {
    v.bgPending.push(d);
    if (!v.bgQueued) {
      v.bgQueued = true;
      this.ready.push(v);
    }
    this.pump();
  }

  /** Remove a target (it became visible or was disposed). Returns its backlog. */
  take(v: BgTarget): Uint8Array[] {
    const i = this.ready.indexOf(v);
    if (i >= 0) this.ready.splice(i, 1);
    v.bgQueued = false;
    const out = v.bgPending;
    v.bgPending = [];
    return out;
  }

  private pump() {
    if (this.busy) return;
    const v = this.ready.shift();
    if (!v) return;
    const chunk = takeBytes(v.bgPending, BG_CHUNK);
    if (v.bgPending.length) this.ready.push(v);
    else v.bgQueued = false;
    this.busy = true;
    v.writeChunk(chunk, () => {
      this.busy = false;
      this.pump();
    });
  }
}

/** Remove up to max bytes from the front of a chunk list. */
function takeBytes(list: Uint8Array[], max: number): Uint8Array {
  const first = list[0];
  if (first.length > max) {
    list[0] = first.subarray(max);
    return first.subarray(0, max);
  }
  if (first.length === max || list.length === 1) {
    list.shift();
    return first;
  }
  let n = 0;
  let k = 0;
  while (k < list.length && n + list[k].length <= max) n += list[k++].length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const part of list.splice(0, k)) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}
