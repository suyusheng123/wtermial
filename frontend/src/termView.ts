import { Terminal } from '@xterm/xterm';
import { settings } from './settings';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import type { WebglAddon } from '@xterm/addon-webgl';
import { BrowserOpenURL } from '../wailsjs/runtime/runtime';
import type { Transport } from './transport';
import type { WebglPool } from './webglPool';
import type { BackgroundWriter, BgTarget } from './bgWriter';
import { Integration } from './integration';
import type { Completer } from './completer';

export const HIBERNATED_SCROLLBACK = 2000;

/**
 * While WTerm is not the foreground window, visible terminals draw output
 * every BLURRED_FRAME_MS instead of every frame: streaming output (Claude
 * Code working in the background) then costs a fraction of the CPU.
 */
const BLURRED_FRAME_MS = 100;
let blurred = !document.hasFocus();
let blurOverride: boolean | null = null;
window.addEventListener('blur', () => (blurred = true));
window.addEventListener('focus', () => (blurred = false));
const windowBlurred = () => blurOverride ?? blurred;
/** Tests: force the focused (false) or unfocused (true) behavior; null = real focus. */
export function setBlurOverride(v: boolean | null) {
  blurOverride = v;
}

/** OSC 9;4 progress (ConEmu / Windows Terminal): 0 none, 1 normal, 2 error, 3 busy, 4 paused. */
export interface Progress {
  state: number;
  pct: number;
}

export interface ViewEnv {
  transport: Transport;
  pool: WebglPool;
  buildNumber: number;
  /** Font size in effect (settings + Ctrl+=/- zoom). */
  fontSize(): number;
  /** Program asked for attention: BEL, or OSC 9 / OSC 777 with a message. */
  onNotify(v: TermView, kind: 'bell' | 'message', title: string, body: string): void;
  onProgress(v: TermView): void;
  onFocus(v: TermView): void;
  onCommandDone(v: TermView, cmd: string, exit: number | null, durMs: number): void;
  /** Return true when the key was consumed by an app shortcut. */
  onKey(ev: KeyboardEvent, v: TermView): boolean;
  onTitle(v: TermView): void;
  onActivity(v: TermView): void;
  onExit(v: TermView, code: number): void;
  /** Shell-integration state changed (cwd, running command, exit code). */
  onState(v: TermView): void;
  bg: BackgroundWriter;
}

/** One terminal tab: an xterm instance bound to a backend session. */
export class TermView implements BgTarget {
  readonly term: Terminal;
  readonly el: HTMLDivElement;
  readonly fit = new FitAddon();
  webgl?: WebglAddon;
  sid = 0;
  visible = false;
  title = '';
  exited = false;
  lastActive = performance.now();
  bgPending: Uint8Array[] = [];
  bgQueued = false;
  readonly integ: Integration;
  completer?: Completer;
  progress: Progress = { state: 0, pct: 0 };
  hibernated = false;
  private resizeTimer = 0;
  private lastSize = '';
  private unsubSettings: () => void;
  private resizeObs: ResizeObserver;

  constructor(
    host: HTMLElement,
    private env: ViewEnv,
    public shellName: string,
    public shellKind: string,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'term';
    host.appendChild(this.el);
    const s = settings.current;
    this.term = new Terminal({
      allowProposedApi: true,
      fontFamily: s.fontFamily,
      fontSize: env.fontSize(),
      lineHeight: s.lineHeight,
      cursorBlink: s.cursorBlink,
      cursorStyle: s.cursorStyle as 'bar' | 'block' | 'underline',
      scrollback: s.scrollback,
      theme: settings.theme.term,
      // Tell xterm it talks to ConPTY so reflow/wrapping match conhost.
      windowsPty: { backend: 'conpty', buildNumber: env.buildNumber },
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      smoothScrollDuration: 0,
      fastScrollModifier: 'alt',
      minimumContrastRatio: 1,
      overviewRulerWidth: 6, // command marks next to the scrollbar
    });
    this.integ = new Integration(this.term, () => env.onState(this));
    this.term.loadAddon(this.fit);
    const u11 = new Unicode11Addon();
    this.term.loadAddon(u11);
    this.term.unicode.activeVersion = '11';
    this.term.loadAddon(
      new WebLinksAddon((ev, uri) => {
        if (ev.ctrlKey) BrowserOpenURL(uri);
      }),
    );
    this.term.attachCustomKeyEventHandler((ev) => !env.onKey(ev, this));
    this.term.onData((d) => {
      if (!this.sid) return;
      this.integ.onUserInput();
      this.completer?.noteInput(d);
      env.transport.input(this.sid, d);
    });
    this.term.onBinary((d) => this.sid && env.transport.inputBinary(this.sid, d));
    this.term.onResize(({ cols, rows }) => {
      if (this.sid) env.transport.resize(this.sid, cols, rows);
      this.integ.onResize();
    });
    this.term.onTitleChange((t) => {
      this.title = t;
      this.integ.onTitle(t);
      env.onTitle(this);
    });
    this.term.onBell(() => env.onNotify(this, 'bell', '', ''));
    // OSC 9: "9;<message>" notification (Claude Code's iterm2 channel),
    // "9;4;<state>;<pct>" progress, "9;9;<cwd>" (ignored, we have our own).
    this.term.parser.registerOscHandler(9, (data) => {
      if (data.startsWith('4;')) {
        const [, st, pct] = data.split(';');
        this.progress = { state: Number(st) || 0, pct: Math.max(0, Math.min(100, Number(pct) || 0)) };
        env.onProgress(this);
        return true;
      }
      if (data.startsWith('9;')) return true;
      if (data) env.onNotify(this, 'message', '', data);
      return true;
    });
    // OSC 777;notify;<title>;<body> (rxvt / VTE style).
    this.term.parser.registerOscHandler(777, (data) => {
      const [kind, title = '', ...rest] = data.split(';');
      if (kind === 'notify') env.onNotify(this, 'message', title, rest.join(';'));
      return true;
    });
    this.term.onSelectionChange(() => {
      if (settings.current.copyOnSelect && this.term.hasSelection()) {
        void navigator.clipboard?.writeText(this.term.getSelection()).catch(() => undefined);
      }
    });
    this.term.textarea?.addEventListener('focus', () => env.onFocus(this));
    this.unsubSettings = settings.onChange(() => this.applySettings());
    this.resizeObs = new ResizeObserver(() => this.scheduleFit());
    this.resizeObs.observe(this.el);
  }

  /** Apply the current settings (theme, font, cursor, scrollback). */
  applySettings() {
    const s = settings.current;
    const o = this.term.options;
    o.theme = settings.theme.term;
    o.fontFamily = s.fontFamily;
    o.lineHeight = s.lineHeight;
    o.cursorBlink = s.cursorBlink;
    o.cursorStyle = s.cursorStyle as 'bar' | 'block' | 'underline';
    if (!this.hibernated) o.scrollback = s.scrollback;
    this.setFontSize(this.env.fontSize());
  }

  /** Must be called while the element is visible so xterm can measure glyphs. */
  open() {
    this.visible = true;
    this.el.classList.add('active');
    this.term.open(this.el);
    this.fit.fit();
    this.upgradeRendererSoon();
  }

  get cols() {
    return this.term.cols;
  }
  get rows() {
    return this.term.rows;
  }

  bind(sid: number) {
    this.sid = sid;
    const t = this.env.transport;
    t.register(sid, {
      data: (d) => this.write(d),
      exit: (code) => {
        this.exited = true;
        this.env.onExit(this, code);
      },
      event: (ev) => {
        this.flushHeld(); // events follow the output they describe
        const cmd = this.integ.cmd; // cleared by "done"
        this.integ.handle(ev);
        if (ev.k === 'done') this.env.onCommandDone(this, cmd, ev.exit ?? null, ev.durMs ?? 0);
      },
    });
    t.visibility(sid, this.visible);
    t.resize(sid, this.term.cols, this.term.rows);
    t.attach(sid);
  }

  private write(d: Uint8Array) {
    this.integ.onOutput();
    if (this.visible) {
      if (windowBlurred()) {
        // Nobody is typing here: draw streams at ~10 fps instead of 60.
        this.held.push(d);
        if (!this.heldTimer) this.heldTimer = window.setTimeout(() => this.flushHeld(), BLURRED_FRAME_MS);
        return;
      }
      this.flushHeld();
      this.writeChunk(d);
    } else {
      this.env.bg.push(this, d);
      this.env.onActivity(this);
    }
  }

  private held: Uint8Array[] = [];
  private heldTimer = 0;

  /** Writes output held back while the window was unfocused, in order. */
  flushHeld() {
    if (this.heldTimer) {
      clearTimeout(this.heldTimer);
      this.heldTimer = 0;
    }
    if (!this.held.length) return;
    const list = this.held;
    this.held = [];
    for (const d of list) this.writeChunk(d);
  }

  /** Parse output now; ack once xterm has processed it. */
  writeChunk(d: Uint8Array, done?: () => void) {
    const n = d.length;
    this.term.write(d, () => {
      if (this.sid) this.env.transport.ack(this.sid, n);
      done?.();
    });
  }

  show() {
    if (this.visible) return;
    this.visible = true;
    this.lastActive = performance.now();
    this.el.classList.add('active');
    if (this.hibernated) {
      this.hibernated = false;
      this.term.options.scrollback = settings.current.scrollback;
    }
    // Catch up on output that was still queued for background parsing.
    for (const d of this.env.bg.take(this)) this.writeChunk(d);
    if (this.webgl) this.env.pool.acquire(this); // bump LRU
    else this.upgradeRendererSoon();
    this.fitNow();
    this.completer?.schedule(0); // background output did not refresh the ghost text
    if (this.sid) this.env.transport.visibility(this.sid, true);
  }

  /**
   * Creating a WebGL context costs ~20ms. Show the tab right away with the DOM
   * renderer and switch to WebGL once the first frame is on screen.
   */
  private upgradeRendererSoon() {
    const run = () => {
      if (this.visible && !this.webgl) this.env.pool.acquire(this);
    };
    requestAnimationFrame(() => {
      if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 150 });
      else setTimeout(run, 30);
    });
  }

  hide() {
    if (!this.visible) return;
    this.flushHeld();
    this.visible = false;
    this.lastActive = performance.now();
    this.env.pool.hidden(this);
    this.el.classList.remove('active');
    this.completer?.hideAll();
    if (this.sid) this.env.transport.visibility(this.sid, false);
  }

  /** Drop most of the scrollback for long-idle background tabs. */
  hibernate() {
    this.hibernated = true;
    if (this.term.options.scrollback !== HIBERNATED_SCROLLBACK) {
      this.term.options.scrollback = HIBERNATED_SCROLLBACK;
    }
    this.env.pool.release(this);
  }

  fitNow() {
    if (!this.visible) return;
    const dims = this.fit.proposeDimensions();
    if (!dims || !dims.cols || !dims.rows) return;
    const key = `${dims.cols}x${dims.rows}`;
    if (key === this.lastSize && dims.cols === this.term.cols && dims.rows === this.term.rows) return;
    this.lastSize = key;
    this.term.resize(dims.cols, dims.rows);
  }

  /** Throttled fit for continuous window resizes (50ms, trailing). */
  scheduleFit() {
    if (this.resizeTimer) return;
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = 0;
      this.fitNow();
    }, 50);
  }

  setFontSize(px: number) {
    this.term.options.fontSize = px;
    this.lastSize = '';
    this.fitNow();
  }

  dispose() {
    this.unsubSettings();
    this.resizeObs.disconnect();
    clearTimeout(this.resizeTimer);
    clearTimeout(this.heldTimer);
    this.held = [];
    this.integ.dispose();
    this.completer?.dispose();
    this.env.bg.take(this);
    if (this.sid) this.env.transport.unregister(this.sid);
    this.env.pool.release(this);
    this.term.dispose();
    this.el.remove();
  }
}
