import { Complete } from '../wailsjs/go/main/App';
import type { complete } from '../wailsjs/go/models';
import type { TermView } from './termView';
import type { Transport } from './transport';
import { settings } from './settings';

type Item = complete.Item;

const ICON: Record<string, string> = {
  subcommand: '›',
  option: '-',
  command: '$',
  dir: '▸',
  file: '·',
  arg: '=',
  param: '=',
};

const VISIBLE_ROWS = 9;

/** Display width in terminal cells (CJK and other wide characters count 2). */
function cellWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    w +=
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1faff) ||
      (c >= 0x20000 && c <= 0x3fffd)
        ? 2
        : 1;
  }
  return w;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/**
 * Inline completion for a terminal tab: a suggestion list under the cursor
 * and a grey history prediction after it. Active only while the shell
 * waits at its prompt (never while a program such as Claude Code runs, and
 * never on the alternate screen).
 *
 * Keys while the list is open: ↑/↓ choose, Tab accepts, Esc closes, Enter
 * runs the line as typed. → / End accept the grey prediction,
 * Ctrl+→ accepts its next word. Ctrl+Space opens the list on demand.
 */
export class Completer {
  private popup: HTMLDivElement;
  private ghostEl: HTMLDivElement;
  private items: Item[] = [];
  private sel = 0;
  private range = { start: 0, end: 0 };
  private ghost = '';
  private open = false;
  private forced = false;
  private lastKey = ''; // line+cursor of the last request
  private retries = 0; // re-asks while PowerShell's helper starts
  private dismissedAt = ''; // line prefix up to the token start when Esc was pressed
  private seq = 0;
  private timer = 0;
  private state: { text: string; cursor: number; atEnd: boolean } | null = null;
  private prevText = '';
  /** The input the current items were computed for. */
  private itemsFor: { text: string; cursor: number } | null = null;
  /** The input the current ghost text extends. */
  private ghostFor = '';
  /** Tab was pressed while the list was stale: accept once fresh. */
  private pendingAccept = false;
  /** → / Ctrl+→ pressed while stale: apply the prediction once fresh. */
  private pendingGhost: '' | 'all' | 'word' = '';
  /**
   * Keystrokes sent to the shell. The screen lags them by the echo round
   * trip, so the line read from the screen is only trusted once output has
   * arrived after the last keystroke.
   */
  private inputSeq = 0;
  private itemsSeq = -1; // inputSeq when itemsFor was read
  private echoPending = false;
  private echoTimer = 0;
  /** Line the shell must show once in-flight input is echoed (null = unknown). */
  private expectText: string | null = null;
  /** Latency of the last completed request (ms), for diagnostics. */
  lastMs = 0;
  enabled = true;

  constructor(
    private v: TermView,
    private transport: Transport,
    private isBlocked: () => boolean,
  ) {
    this.popup = document.createElement('div');
    this.popup.className = 'cpl-popup';
    this.popup.hidden = true;
    this.ghostEl = document.createElement('div');
    this.ghostEl.className = 'cpl-ghost';
    this.ghostEl.hidden = true;
    v.el.append(this.popup, this.ghostEl);
    this.popup.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const row = (e.target as HTMLElement).closest('.cpl-row') as HTMLElement | null;
      if (row) {
        this.sel = Number(row.dataset.i);
        this.accept();
      }
    });
    const t = v.term;
    t.onWriteParsed(() => {
      if (this.echoPending) {
        if (this.expectText === null) {
          this.echoPending = false; // unpredictable key: first output after it counts
        } else if (this.v.integ.inputState()?.text === this.expectText) {
          this.echoPending = false; // the screen shows exactly what the shell has
          this.expectText = null;
        }
      }
      this.scheduleOnOutput();
    });
    t.onCursorMove(() => this.scheduleOnOutput());
    t.onScroll(() => this.hideAll());
    t.onResize(() => this.hideAll());
  }

  get isOpen() {
    return this.open;
  }

  /** Items currently shown (diagnostics / self-test). */
  get shown(): readonly Item[] {
    return this.open ? this.items : [];
  }

  get ghostText() {
    return this.ghostEl.hidden ? '' : this.ghost;
  }

  /**
   * Called for every keystroke (and every accept) sent to the shell.
   * expect: the full line the shell will show afterwards, when known. For
   * plain typing at the end of the line it is derived here.
   */
  noteInput(data = '', expect?: string | null) {
    this.inputSeq++;
    if (expect === undefined) {
      // eslint-disable-next-line no-control-regex
      const printable = data !== '' && !/[\x00-\x1f\x7f]/.test(data);
      const base = this.echoPending ? this.expectText : this.atEndText();
      expect = printable && base !== null ? base + data : null;
    }
    this.expectText = expect;
    this.echoPending = true;
    clearTimeout(this.echoTimer);
    // Fallback: keys that change nothing on screen produce no echo.
    this.echoTimer = window.setTimeout(
      () => {
        this.echoPending = false;
        this.expectText = null;
        this.schedule(0);
      },
      expect === null ? 150 : 500,
    );
  }

  /** Current line text if the cursor is at its end, else null. */
  private atEndText(): string | null {
    const st = this.v.integ.inputState();
    return st && st.atEnd ? st.text : null;
  }

  private send(data: string, expect: string | null) {
    this.noteInput(data, expect);
    this.transport.input(this.v.sid, data);
  }

  schedule(delay = 15) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.update(), delay);
  }

  /**
   * Output arrived or the cursor moved. While a command runs (or the tab is
   * hidden) this fires for every chunk of a stream, so skip the timer churn;
   * the prompt that ends the command is itself output and re-arms us.
   */
  private scheduleOnOutput() {
    if (!this.echoPending && (!this.v.visible || this.v.integ.phase !== 'input')) {
      if (this.open || !this.ghostEl.hidden) this.hideAll();
      return;
    }
    this.schedule();
  }

  hideAll() {
    this.open = false;
    if (!this.popup.hidden) this.popup.hidden = true;
    if (!this.ghostEl.hidden) this.ghostEl.hidden = true;
  }

  private active(): boolean {
    const v = this.v;
    return (
      this.enabled &&
      (settings.current.completion.enabled || settings.current.completion.ghost) &&
      v.visible &&
      v.integ.phase === 'input' &&
      ['powershell', 'cmd', 'bash'].includes(v.shellKind) &&
      v.term.buffer.active.type === 'normal' &&
      v.term.buffer.active.viewportY === v.term.buffer.active.baseY &&
      !this.isBlocked()
    );
  }

  private async update() {
    if (!this.active()) {
      this.state = null;
      this.hideAll();
      return;
    }
    if (this.echoPending) return; // rescheduled when the echo is parsed
    const st = this.v.integ.inputState();
    const seq = this.inputSeq;
    this.state = st;
    // An emptied line ends an Esc dismissal: the next command starts fresh.
    if (st && st.text.trim() === '') this.dismissedAt = '';
    if (!st || (st.text.trim() === '' && !this.forced)) {
      this.items = [];
      this.ghost = '';
      this.hideAll();
      this.lastKey = '';
      return;
    }
    const key = `${st.cursor}\u0000${st.text}`;
    if (key === this.lastKey) {
      this.render(); // just reposition
      return;
    }
    // Until the new answer arrives: if the user typed the prediction's next
    // characters, shrink it instantly (fish-style); otherwise hide it.
    const prev = this.prevText;
    if (this.ghost && st.atEnd && st.text.startsWith(prev) && this.ghost.startsWith(st.text.slice(prev.length))) {
      this.ghost = this.ghost.slice(st.text.length - prev.length);
      this.ghostFor = st.text;
    } else {
      this.ghost = '';
    }
    this.prevText = st.text;
    this.render();
    this.lastKey = key;
    const reqId = ++this.seq;
    const t0 = performance.now();
    let resp: complete.Response;
    try {
      resp = await Complete({ line: st.text, cursor: st.cursor, cwd: this.v.integ.cwd, kind: this.v.shellKind });
    } catch {
      return;
    }
    if (reqId !== this.seq) return; // superseded by a newer request
    this.lastMs = performance.now() - t0;
    const now = this.v.integ.inputState();
    if (!now || now.text !== st.text || now.cursor !== st.cursor || seq !== this.inputSeq) return; // line changed meanwhile
    if (resp.retry && this.retries++ < 8) {
      // PowerShell's helper is still loading: ask again for its real answer.
      this.lastKey = '';
      this.schedule(400);
    } else if (!resp.retry) {
      this.retries = 0;
    }
    this.items = resp.items ?? [];
    this.range = { start: resp.start, end: resp.end };
    this.itemsFor = { text: st.text, cursor: st.cursor };
    this.itemsSeq = seq;
    this.ghost = st.atEnd ? resp.ghost : '';
    this.ghostFor = st.text;
    this.prevText = st.text;
    this.sel = 0;
    const tokenKey = [...st.text].slice(0, resp.start).join('');
    const dismissed = this.dismissedAt !== '' && this.dismissedAt === tokenKey;
    if (!dismissed) this.dismissedAt = '';
    // The list opens by itself only when "autoPopup" is on; otherwise only on
    // Ctrl+Space, so ↑/↓ keep browsing shell history.
    const auto = resp.auto && settings.current.completion.autoPopup && !dismissed;
    this.open = settings.current.completion.enabled && this.items.length > 0 && (this.forced || auto);
    this.forced = false;
    this.render();
    if (this.pendingAccept) {
      this.pendingAccept = false;
      if (this.open) this.accept();
    } else if (this.pendingGhost) {
      const word = this.pendingGhost === 'word';
      this.pendingGhost = '';
      this.acceptGhost(word);
    }
  }

  /**
   * True when the items were computed for exactly what the shell has: no
   * keystroke since, and the screen still shows that line.
   */
  private isFresh(): boolean {
    if (this.echoPending || this.itemsSeq !== this.inputSeq || !this.itemsFor) return false;
    const now = this.v.integ.inputState();
    return !!now && now.text === this.itemsFor.text && now.cursor === this.itemsFor.cursor;
  }

  /** Have the shown items caught up with the screen? (self-test) */
  get settled(): boolean {
    return this.isFresh() && !this.pendingAccept && !this.pendingGhost;
  }

  private cell() {
    const screen = this.v.term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    if (!screen) return null;
    return {
      w: screen.clientWidth / this.v.term.cols,
      h: screen.clientHeight / this.v.term.rows,
      left: screen.offsetLeft,
      top: screen.offsetTop,
    };
  }

  private render() {
    const st = this.state;
    const c = this.cell();
    if (!st || !c) return this.hideAll();
    const buf = this.v.term.buffer.active;
    const cx = buf.cursorX;
    const cy = buf.cursorY;
    const font = `${this.v.term.options.fontSize}px ${this.v.term.options.fontFamily}`;

    // Grey prediction right after the cursor.
    const room = this.v.term.cols - cx;
    if (this.ghost && settings.current.completion.ghost && st.atEnd && room > 1) {
      let g = this.ghost;
      while (cellWidth(g) > room - 1) g = [...g].slice(0, -1).join('');
      this.ghostEl.textContent = g;
      Object.assign(this.ghostEl.style, {
        left: `${c.left + cx * c.w}px`,
        top: `${c.top + cy * c.h}px`,
        height: `${c.h}px`,
        lineHeight: `${c.h}px`,
        font,
      });
      this.ghostEl.hidden = false;
    } else {
      this.ghostEl.hidden = true;
    }

    if (!this.open || !this.items.length) {
      this.popup.hidden = true;
      return;
    }
    // Align the list with the start of the token being completed.
    const typed = [...st.text].slice(this.range.start, st.cursor).join('');
    const col = Math.max(0, cx - cellWidth(typed));
    const rows = this.items
      .map((it, i) => {
        const icon = ICON[it.kind] ?? '·';
        return `<div class="cpl-row${i === this.sel ? ' sel' : ''}" data-i="${i}">
          <span class="cpl-icon k-${it.kind}">${icon}</span>
          <span class="cpl-text">${escapeHtml(it.display || it.text)}</span>
          ${it.desc ? `<span class="cpl-desc">${escapeHtml(it.desc)}</span>` : ''}</div>`;
      })
      .join('');
    this.popup.innerHTML = rows;
    this.popup.style.font = `12.5px ${this.v.term.options.fontFamily}`;
    this.popup.hidden = false;
    const termH = this.v.el.clientHeight;
    const rowH = 24;
    const listH = Math.min(this.items.length, VISIBLE_ROWS) * rowH + 8;
    const below = c.top + (cy + 1) * c.h;
    const top = below + listH > termH && c.top + cy * c.h - listH > 0 ? c.top + cy * c.h - listH : below;
    const maxLeft = Math.max(0, this.v.el.clientWidth - this.popup.offsetWidth - 8);
    Object.assign(this.popup.style, {
      left: `${Math.min(c.left + col * c.w - 6, maxLeft)}px`,
      top: `${top}px`,
      maxHeight: `${VISIBLE_ROWS * rowH + 8}px`,
    });
    (this.popup.children[this.sel] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
  }

  private move(d: number) {
    if (!this.items.length) return;
    const old = this.popup.children[this.sel] as HTMLElement | undefined;
    this.sel = (this.sel + d + this.items.length) % this.items.length;
    old?.classList.remove('sel');
    const cur = this.popup.children[this.sel] as HTMLElement | undefined;
    cur?.classList.add('sel');
    cur?.scrollIntoView({ block: 'nearest' });
  }

  /** Replace the token with the chosen item. */
  accept() {
    const it = this.items[this.sel];
    const st = this.itemsFor;
    if (!it || !st || !this.v.sid || !this.isFresh()) return;
    const back = Math.max(0, st.cursor - this.range.start);
    const fwd = Math.max(0, this.range.end - st.cursor);
    // A quoted directory ends with its closing quote; put the cursor back
    // inside it so typing/completing continues within the quotes while
    // Enter still sees a complete string.
    const quotedDir = it.kind === 'dir' && /['"]$/.test(it.text);
    const keepGoing = it.kind === 'dir' || /[=:\\/]$/.test(it.text);
    const inserted = it.text + (keepGoing ? '' : ' ');
    const chars = [...st.text];
    const expect = chars.slice(0, this.range.start).join('') + inserted + chars.slice(this.range.end).join('');
    this.send('\x1b[3~'.repeat(fwd) + '\x7f'.repeat(back) + inserted + (quotedDir ? '\x1b[D' : ''), expect);
    this.hideAll();
    this.lastKey = '';
    if (keepGoing) this.forcedNext();
  }

  /** After completing a directory, show its contents right away. */
  private forcedNext() {
    this.forced = true;
    this.schedule(60);
  }

  private acceptGhost(wordOnly: boolean) {
    if (!this.ghost || !this.v.sid) return false;
    if (this.echoPending || this.itemsSeq !== this.inputSeq) {
      // Keystrokes still in flight: apply once the screen has caught up.
      this.pendingGhost = wordOnly ? 'word' : 'all';
      this.lastKey = '';
      this.schedule(0);
      return true;
    }
    // Apply only what still extends the line on screen.
    const now = this.v.integ.inputState();
    if (!now || !now.atEnd || !now.text.startsWith(this.ghostFor)) return false;
    const extra = now.text.slice(this.ghostFor.length);
    if (!this.ghost.startsWith(extra)) return false;
    this.ghost = this.ghost.slice(extra.length);
    this.ghostFor = now.text;
    if (!this.ghost) return false;
    let text = this.ghost;
    if (wordOnly) {
      const m = /^\s*\S+/.exec(text);
      text = m ? m[0] : text;
    }
    this.send(text, now.text + text);
    this.ghost = text === this.ghost ? '' : this.ghost.slice(text.length);
    this.ghostEl.hidden = true;
    this.lastKey = '';
    return true;
  }

  /** Keyboard handling; returns true when the key was consumed. */
  handleKey(ev: KeyboardEvent): boolean {
    if (ev.type !== 'keydown' || ev.isComposing) return false;
    const plain = !ev.ctrlKey && !ev.altKey && !ev.metaKey;
    if (ev.ctrlKey && !ev.altKey && (ev.code === 'Space' || ev.key === ' ')) {
      if (!this.active()) return false;
      this.forced = true;
      this.lastKey = '';
      this.schedule(0);
      return true;
    }
    if (this.open && !this.popup.hidden) {
      if (plain && ev.key === 'ArrowDown') return this.move(1), true;
      if (plain && ev.key === 'ArrowUp') return this.move(-1), true;
      if (plain && ev.key === 'PageDown') return this.move(VISIBLE_ROWS - 1), true;
      if (plain && ev.key === 'PageUp') return this.move(-(VISIBLE_ROWS - 1)), true;
      if (ev.key === 'Tab' && !ev.ctrlKey && !ev.altKey) {
        if (ev.shiftKey) this.move(-1);
        else if (this.isFresh()) this.accept();
        else {
          // The list is behind the screen (fast typing): accept as soon as
          // the answer for the current line arrives.
          this.pendingAccept = true;
          this.lastKey = '';
          this.schedule(0);
        }
        return true;
      }
      if (plain && ev.key === 'Escape') {
        const st = this.state;
        this.dismissedAt = st ? [...st.text].slice(0, this.range.start).join('') : '';
        this.open = false;
        this.popup.hidden = true;
        return true;
      }
      if (ev.key === 'Enter') {
        this.hideAll(); // Enter runs the line as typed
        return false;
      }
    }
    if (!this.ghostEl.hidden && this.ghost && this.state?.atEnd) {
      if (plain && !ev.shiftKey && (ev.key === 'ArrowRight' || ev.key === 'End')) return this.acceptGhost(false);
      if (ev.ctrlKey && !ev.altKey && !ev.shiftKey && ev.key === 'ArrowRight') return this.acceptGhost(true);
    }
    return false;
  }

  dispose() {
    clearTimeout(this.timer);
    this.popup.remove();
    this.ghostEl.remove();
  }
}
