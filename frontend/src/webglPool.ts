import { WebglAddon } from '@xterm/addon-webgl';
import type { TermView } from './termView';

// Chromium caps live WebGL contexts (~16 per page). Only the most recently
// shown terminals keep a WebGL renderer; the rest fall back to the (paused,
// because hidden) DOM renderer and get WebGL back when shown again.
export class WebglPool {
  private lru: TermView[] = [];
  private disabled = false;

  constructor(private max = 6) {}

  acquire(v: TermView) {
    if (this.disabled) return;
    const i = this.lru.indexOf(v);
    if (i >= 0) {
      this.lru.splice(i, 1);
      this.lru.push(v);
      return;
    }
    while (this.lru.length >= this.max) {
      const victim = this.lru.find((x) => !x.visible) ?? this.lru[0];
      this.release(victim);
    }
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => this.release(v));
      v.term.loadAddon(addon);
      v.webgl = addon;
      this.lru.push(v);
    } catch (e) {
      console.warn('WebGL unavailable, using DOM renderer', e);
      this.disabled = true;
    }
  }

  release(v: TermView) {
    const i = this.lru.indexOf(v);
    if (i >= 0) this.lru.splice(i, 1);
    if (v.webgl) {
      try {
        v.webgl.dispose();
      } catch {
        /* already gone */
      }
      v.webgl = undefined;
    }
  }

  get size() {
    return this.lru.length;
  }
}
