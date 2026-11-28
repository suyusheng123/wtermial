import { WebglAddon } from '@xterm/addon-webgl';
import type { TermView } from './termView';

// Chromium caps live WebGL contexts (~16 per page). Only the most recently
// shown terminals keep a WebGL renderer; the rest fall back to the (paused,
// because hidden) DOM renderer and get WebGL back when shown again.
// Each context holds a glyph atlas and GPU buffers, so a terminal that stays
// hidden for a while gives its context back even when the pool is not full.
const HIDDEN_RELEASE_MS = 90_000;

export type RendererMode = 'auto' | 'webgl' | 'dom';

/** What the terminals currently draw with, for the settings window. */
export let rendererStatus = 'WebGL';

/**
 * Name of the GPU if it is virtual or software-emulated (VMs, remote
 * desktops, no driver), else null. There WebGL is drawn by the CPU and
 * costs several times more than xterm's DOM renderer - most of all for the
 * redraw-in-place output of AI CLIs (spinner and status lines).
 */
export function virtualGpu(): string | null {
  try {
    const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
    if (!gl) return 'no WebGL';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /vmware|virtualbox|vbox|parallels|qxl|virtio|hyper-v|microsoft basic render|basic render driver|swiftshader|llvmpipe|softpipe|warp|citrix|remotefx|red hat/i.test(name) ? name : null;
  } catch {
    return null;
  }
}

export class WebglPool {
  private lru: TermView[] = [];
  private lastShown = new Map<TermView, number>();
  private failed = false; // WebGL could not be created at all
  private off = false; // DOM renderer chosen (setting or virtual GPU)
  /** Why the DOM renderer is used ("" = WebGL is in use). */
  reason = '';

  constructor(private max = 6) {
    setInterval(() => this.sweep(), 30_000);
  }

  /** Apply the renderer setting; returns whether WebGL is now in use. */
  configure(mode: RendererMode): boolean {
    const vgpu = mode === 'auto' ? virtualGpu() : null;
    this.off = mode === 'dom' || !!vgpu;
    this.reason = mode === 'dom' ? '设置为 DOM' : vgpu ? `虚拟/软件显卡（${vgpu}）` : '';
    if (this.off) for (const v of [...this.lru]) this.release(v);
    rendererStatus = this.off ? `DOM（${this.reason}）` : 'WebGL（显卡加速）';
    return this.enabled;
  }

  get enabled() {
    return !this.off && !this.failed;
  }

  acquire(v: TermView) {
    if (!this.enabled) return;
    this.lastShown.set(v, performance.now());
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
      this.failed = true;
      this.reason = 'WebGL 不可用';
      rendererStatus = 'DOM（WebGL 不可用）';
    }
  }

  /** Marks a terminal as just hidden (its idle clock starts now). */
  hidden(v: TermView) {
    if (this.lastShown.has(v)) this.lastShown.set(v, performance.now());
  }

  release(v: TermView) {
    const i = this.lru.indexOf(v);
    if (i >= 0) this.lru.splice(i, 1);
    this.lastShown.delete(v);
    if (v.webgl) {
      try {
        v.webgl.dispose();
      } catch {
        /* already gone */
      }
      v.webgl = undefined;
    }
  }

  private sweep() {
    const now = performance.now();
    for (const v of [...this.lru]) {
      if (!v.visible && now - (this.lastShown.get(v) ?? 0) > HIDDEN_RELEASE_MS) this.release(v);
    }
  }

  get size() {
    return this.lru.length;
  }
}
