import type { IDecoration, IMarker, Terminal } from '@xterm/xterm';

/** Event sent by the backend's shell-integration tracker. */
export interface ShellEvent {
  k: 'cwd' | 'prompt' | 'input' | 'running' | 'done' | 'idle';
  cwd?: string;
  cmd?: string;
  exit?: number | null;
  durMs?: number;
}

export type Phase = '' | 'prompt' | 'input' | 'running';

interface Block {
  marker: IMarker;
  deco?: IDecoration;
  exit?: number | null;
  done: boolean;
  cmd: string;
  /** Column where the prompt ends and the typed command begins. */
  inputX: number;
  /** Prompt text at mark time (used to re-find the line if content shifts). */
  prompt: string;
  startedAt: number;
  durMs: number;
}

/** A command in this tab's scrollback (for the palette). */
export interface BlockInfo {
  index: number;
  cmd: string;
  exit: number | null | undefined; // undefined = still running
  startedAt: number;
  durMs: number;
  line: number;
}

const MAX_BLOCKS = 2000;
const SETTLE_MS = 40;

/**
 * Tracks shell state (cwd, running command, exit codes) and marks each
 * command's prompt line in the buffer.
 *
 * ConPTY forwards integration markers immediately but renders the text
 * around them on its next frame, so the marker for a prompt is placed once
 * the output has settled after the "input" event (or on the first key the
 * user types), not at the moment the event arrives.
 */
export class Integration {
  phase: Phase = '';
  cwd = '';
  cmd = '';
  startedAt = 0;
  lastExit: number | null | undefined = undefined; // undefined = nothing ran yet
  lastDurMs = 0;
  /** Title set by the running program (e.g. Claude Code), if any. */
  programTitle = '';
  enabled = false;
  /** Number of commands started in this session. */
  runs = 0;

  private blocks: Block[] = [];
  private pendingMark = false;
  private settleTimer = 0;
  private markInFlight = false;
  /** Output arrived after the "input" event (the prompt text itself). */
  private promptSeen = false;
  /** "done" that arrived while the block's marker was still being placed. */
  private deferredDone?: { exit: number | null; durMs: number };

  constructor(
    private term: Terminal,
    private onChange: () => void,
  ) {}

  handle(ev: ShellEvent) {
    this.enabled = true;
    switch (ev.k) {
      case 'cwd':
        this.cwd = ev.cwd ?? '';
        break;
      case 'prompt':
        this.phase = 'prompt';
        break;
      case 'input':
        this.phase = 'input';
        this.pendingMark = true;
        this.promptSeen = false;
        // The bundled ConPTY delivers the prompt text before this marker, so
        // once everything received so far is drawn the cursor already sits at
        // the end of the prompt: mark right away. Windows 10's own ConPTY
        // sends the marker first; then the cursor line is still empty and we
        // wait for the prompt text (settle timer / first keystroke).
        this.term.write('', () => {
          if (!this.pendingMark) return;
          const buf = this.term.buffer.active;
          const before = buf.getLine(buf.baseY + buf.cursorY)?.translateToString(false, 0, buf.cursorX) ?? '';
          if (before.trim()) {
            this.promptSeen = true;
            this.markNow();
          } else {
            this.scheduleSettle();
          }
        });
        break;
      case 'running':
        // The backend reports Enter immediately (cmd text unknown yet) and
        // again when the shell's marker arrives with the command text.
        if (this.phase !== 'running') {
          this.markNow(); // in case the user hit Enter before the output settled
          this.runs++;
          this.phase = 'running';
          this.startedAt = Date.now();
          this.programTitle = '';
        }
        this.cmd = ev.cmd || this.cmd;
        if (!this.markInFlight) {
          const b = this.blocks[this.blocks.length - 1];
          if (b && !b.done) {
            b.cmd = this.cmd;
            b.startedAt = this.startedAt;
          }
        }
        break;
      case 'idle': // Enter on an empty line / Ctrl+C: nothing ran
        this.phase = '';
        this.cmd = '';
        this.programTitle = '';
        break;
      case 'done': {
        this.phase = '';
        this.lastExit = ev.exit ?? null;
        this.lastDurMs = ev.durMs ?? 0;
        this.cmd = '';
        this.programTitle = '';
        if (this.markInFlight) {
          this.deferredDone = { exit: this.lastExit, durMs: this.lastDurMs };
        } else {
          const b = this.blocks[this.blocks.length - 1];
          if (b && !b.done) this.finishBlock(b, this.lastExit, this.lastDurMs);
        }
        // Keep gutter marks honest if ConPTY shifted content meanwhile.
        this.term.write('', () => this.resolveAll());
        break;
      }
    }
    this.onChange();
  }

  /** Output arrived: postpone placing the prompt marker until it settles. */
  onOutput() {
    if (this.pendingMark) {
      this.promptSeen = true;
      this.scheduleSettle();
    }
  }

  /**
   * The user typed. If the prompt text has arrived, mark now (before the
   * keystroke's echo moves the cursor). If not, the keystroke came before the
   * prompt was drawn (type-ahead): leave it to the settle timer.
   */
  onUserInput() {
    if (this.pendingMark && this.promptSeen) this.markNow();
  }

  onTitle(title: string) {
    if (this.phase === 'running') this.programTitle = title;
  }

  private scheduleSettle() {
    clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => this.markNow(), SETTLE_MS);
  }

  private markNow() {
    if (!this.pendingMark) return;
    this.pendingMark = false;
    clearTimeout(this.settleTimer);
    this.markInFlight = true;
    // Wait for everything already queued to be parsed, then mark the line
    // the cursor (end of the prompt) is on.
    this.term.write('', () => {
      this.markInFlight = false;
      const deferred = this.deferredDone;
      this.deferredDone = undefined;
      const marker = this.term.registerMarker(0);
      if (!marker) return;
      const inputX = this.term.buffer.active.cursorX;
      const prompt = (this.term.buffer.active.getLine(marker.line)?.translateToString(false) ?? '').slice(0, inputX);
      const last = this.blocks[this.blocks.length - 1];
      if (last && !last.done && last.marker.line === marker.line) {
        marker.dispose(); // same prompt (e.g. Ctrl+C on an empty line)
        if (deferred) this.finishBlock(last, deferred.exit, deferred.durMs);
        return;
      }
      const running = this.phase === 'running' || !!deferred;
      const block: Block = {
        marker,
        done: false,
        cmd: running ? this.cmd || '' : '',
        inputX,
        prompt,
        startedAt: running ? this.startedAt : 0,
        durMs: 0,
      };
      this.blocks.push(block);
      this.watchMarker(block);
      if (deferred) this.finishBlock(block, deferred.exit, deferred.durMs);
      while (this.blocks.length > MAX_BLOCKS) {
        const old = this.blocks.shift();
        old?.deco?.dispose();
        old?.marker.dispose();
      }
    });
  }

  /** Drop the block when xterm trims its line from the scrollback. */
  private watchMarker(b: Block) {
    const marker = b.marker;
    marker.onDispose(() => {
      const i = this.blocks.findIndex((x) => x.marker === marker);
      if (i >= 0) {
        this.blocks[i].deco?.dispose();
        this.blocks.splice(i, 1);
      }
    });
  }

  private finishBlock(b: Block, exit: number | null, durMs: number) {
    b.done = true;
    b.exit = exit;
    b.durMs = durMs;
    this.decorate(b);
  }

  private decorate(b: Block) {
    b.deco?.dispose();
    const exit = b.exit ?? null;
    const cls = exit === null ? 'unknown' : exit === 0 ? 'ok' : 'fail';
    const color = exit === null ? '#71717a' : exit === 0 ? '#4ade80' : '#f87171';
    b.deco = this.term.registerDecoration({
      marker: b.marker,
      width: 1,
      overviewRulerOptions: { color, position: 'left' },
    });
    b.deco?.onRender((el) => {
      if (!el.classList.contains('cmd-mark')) el.classList.add('cmd-mark', cls);
    });
  }

  /**
   * Current line of a block's prompt. Windows 10 ConPTY sometimes repaints
   * scrolled regions and drops lines, shifting content under fixed markers.
   * If the marked line no longer holds the block's prompt + command, find
   * the nearest line that does and move the marker (and its gutter mark).
   */
  private resolve(b: Block): number {
    const line = b.marker.line;
    if (line < 0 || !b.cmd) return line;
    const buf = this.term.buffer.active;
    const sig = (b.prompt + b.cmd.split('\n')[0]).slice(0, this.term.cols).trimEnd();
    if (sig.length < 4) return line;
    const matches = (y: number) => buf.getLine(y)?.translateToString(true).startsWith(sig) ?? false;
    if (matches(line)) return line;
    for (let d = 1; d <= 300; d++) {
      for (const y of [line - d, line + d]) {
        if (y >= 0 && y < buf.length && matches(y)) {
          const m = this.term.registerMarker(y - (buf.baseY + buf.cursorY));
          if (!m) return line;
          const old = b.marker;
          b.marker = m;
          this.watchMarker(b);
          old.dispose(); // its onDispose no longer finds the block
          if (b.done) this.decorate(b);
          return m.line;
        }
      }
    }
    return line;
  }

  private resolveAll() {
    for (const b of this.blocks) this.resolve(b);
  }

  /** Scroll to the previous (-1) or next (+1) command relative to the viewport top. */
  jump(dir: -1 | 1) {
    this.resolveAll();
    const top = this.term.buffer.active.viewportY;
    const lines = this.blocks.map((b) => b.marker.line).filter((l) => l >= 0);
    let target: number | undefined;
    if (dir < 0) {
      for (const l of lines) if (l < top) target = l;
    } else {
      target = lines.find((l) => l > top);
    }
    if (target === undefined) {
      if (dir > 0) this.term.scrollToBottom();
      return;
    }
    this.term.scrollToLine(target);
  }

  get blockCount() {
    return this.blocks.length;
  }

  /** Commands in this tab's scrollback, oldest first (empty prompts skipped). */
  listBlocks(): BlockInfo[] {
    this.resolveAll();
    const out: BlockInfo[] = [];
    this.blocks.forEach((b, index) => {
      if (!b.cmd || b.marker.line < 0) return;
      out.push({
        index,
        cmd: b.cmd,
        exit: b.done ? (b.exit ?? null) : undefined,
        startedAt: b.startedAt,
        durMs: b.durMs,
        line: b.marker.line,
      });
    });
    return out;
  }

  scrollToBlock(index: number) {
    const b = this.blocks[index];
    if (!b) return;
    const line = this.resolve(b);
    if (line >= 0) this.term.scrollToLine(line);
  }

  /**
   * Output of a command: the lines after its (possibly wrapped) command line
   * up to the next prompt. Wrapped rows are joined without a newline.
   */
  blockOutput(index: number): string {
    const b = this.blocks[index];
    if (!b) return '';
    this.resolveAll();
    if (b.marker.line < 0) return '';
    const buf = this.term.buffer.active;
    let start = b.marker.line + 1;
    while (buf.getLine(start)?.isWrapped) start++;
    const next = this.blocks.slice(index + 1).find((x) => x.marker.line > b.marker.line);
    const end = next ? next.marker.line - 1 : buf.baseY + buf.cursorY - (b.done ? 1 : 0);
    // A multi-line prompt (oh-my-posh) puts the next marker below its first
    // prompt row; that row is part of the prompt, not the output, but we
    // cannot tell them apart reliably, so trailing blank rows are trimmed.
    const rows: string[] = [];
    for (let y = start; y <= end; y++) {
      const line = buf.getLine(y);
      if (!line) break;
      const text = line.translateToString(true);
      if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
      else rows.push(text);
    }
    while (rows.length && rows[rows.length - 1].trim() === '') rows.pop();
    return rows.join('\n');
  }

  /**
   * The command being typed and the cursor position in it (characters),
   * read from the screen. Null when not at a prompt or the prompt's end
   * column is unknown/invalid.
   */
  inputState(): { text: string; cursor: number; atEnd: boolean } | null {
    const st = this.inputStateRaw();
    if (st || this.phase !== 'input' || this.pendingMark || this.markInFlight) return st;
    // Tracking lost (e.g. PSReadLine erased and redrew the line on resize):
    // re-find the prompt, then try once more.
    this.reanchorInput();
    return this.inputStateRaw();
  }

  private inputStateRaw(): { text: string; cursor: number; atEnd: boolean } | null {
    if (this.phase !== 'input') return null;
    const b = this.blocks[this.blocks.length - 1];
    if (!b || b.done || b.marker.line < 0) return null;
    const buf = this.term.buffer.active;
    if (buf.type !== 'normal') return null;
    const curRow = buf.baseY + buf.cursorY;
    if (curRow < b.marker.line || (curRow === b.marker.line && buf.cursorX < b.inputX)) return null;
    // Rows of the input: the marker row plus wrapped continuation rows.
    let last = b.marker.line;
    while (buf.getLine(last + 1)?.isWrapped) last++;
    if (curRow > last) return null;
    let before = '';
    let after = '';
    for (let y = b.marker.line; y <= last; y++) {
      const line = buf.getLine(y);
      if (!line) return null;
      const from = y === b.marker.line ? b.inputX : 0;
      if (y < curRow) before += line.translateToString(false, from);
      else if (y === curRow) {
        before += line.translateToString(false, from, buf.cursorX);
        after += line.translateToString(false, Math.max(from, buf.cursorX));
      } else after += line.translateToString(false);
    }
    after = after.replace(/\s+$/, '');
    return { text: before + after, cursor: [...before].length, atEnd: after === '' };
  }

  /**
   * If the terminal selection lies entirely inside the command being typed,
   * its character range [start, end) in that command; otherwise null.
   * (xterm selection positions are 0-based [column, buffer row], end exclusive.)
   */
  selectionInInput(): { start: number; end: number; text: string } | null {
    const st = this.inputState();
    const sel = this.term.getSelectionPosition();
    const b = this.blocks[this.blocks.length - 1];
    if (!st || !sel || !b) return null;
    let a = sel.start;
    let z = sel.end;
    if (a.y > z.y || (a.y === z.y && a.x > z.x)) [a, z] = [z, a];
    const s = this.cellToInputIndex(b, a.y, a.x, st.text);
    const e = this.cellToInputIndex(b, z.y, z.x, st.text);
    if (s === null || e === null || e <= s) return null;
    return { start: s, end: e, text: [...st.text].slice(s, e).join('') };
  }

  /** Character index in the input of the cell at (row, col), or null if outside it. */
  private cellToInputIndex(b: Block, row: number, col: number, text: string): number | null {
    const buf = this.term.buffer.active;
    let last = b.marker.line;
    while (buf.getLine(last + 1)?.isWrapped) last++;
    if (row < b.marker.line || row > last) return null;
    if (row === b.marker.line && col < b.inputX) return null;
    let n = 0;
    for (let y = b.marker.line; y < row; y++) {
      n += [...(buf.getLine(y)?.translateToString(false, y === b.marker.line ? b.inputX : 0) ?? '')].length;
    }
    const from = row === b.marker.line ? b.inputX : 0;
    n += [...(buf.getLine(row)?.translateToString(false, from, col) ?? '')].length;
    return Math.min(n, [...text].length); // trailing blank cells: clamp to the text
  }

  /**
   * After a resize ConPTY repaints the screen and the current prompt's line
   * can move (or lose its prompt text). Re-find it so input tracking keeps
   * working: first by the prompt text near the cursor, else the cursor row.
   */
  onResize() {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => this.term.write('', () => this.reanchorInput()), 200);
  }

  private resizeTimer = 0;

  private reanchorInput() {
    if (this.phase !== 'input') return;
    const b = this.blocks[this.blocks.length - 1];
    if (!b || b.done || this.inputStateRaw()) return;
    const buf = this.term.buffer.active;
    const cur = buf.baseY + buf.cursorY;
    let row = -1;
    const prompt = b.prompt.trimEnd();
    if (prompt.trim()) {
      for (let y = cur; y >= Math.max(0, cur - 3); y--) {
        if (buf.getLine(y)?.translateToString(true).startsWith(prompt)) {
          row = y;
          break;
        }
      }
    }
    if (row < 0 && buf.cursorX >= b.inputX) row = cur;
    if (row < 0) return;
    const m = this.term.registerMarker(row - cur);
    if (!m) return;
    const old = b.marker;
    b.marker = m;
    this.watchMarker(b);
    old.dispose();
  }

  /** The text typed at the current prompt (after the prompt's end column). */
  currentInput(): string {
    if (this.phase !== 'input') return '';
    const st = this.inputState();
    if (st) return st.text.trimEnd();
    // Prompt position not known yet (typed very fast, or just resized):
    // take the cursor line after the last prompt sign ("$ ", "> ", "# ").
    const buf = this.term.buffer.active;
    const line = buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true) ?? '';
    const m = /^.*?[$>#] (.*)$/.exec(line);
    return (m ? m[1] : '').trimEnd();
  }

  /** Text of each marked prompt line (diagnostics / self-test). */
  blockLines(): string[] {
    this.resolveAll();
    const buf = this.term.buffer.active;
    return this.blocks.map((b) => buf.getLine(b.marker.line)?.translateToString(true) ?? '');
  }

  /**
   * The command typed at the current prompt, read from the buffer. Used for
   * cmd.exe, which cannot report it; strips the "<cwd>>" prompt.
   */
  readInputLine(): string {
    const buf = this.term.buffer.active;
    let y = buf.baseY + buf.cursorY;
    let text = buf.getLine(y)?.translateToString(true) ?? '';
    while (y > 0 && buf.getLine(y)?.isWrapped) {
      y--;
      text = (buf.getLine(y)?.translateToString(true) ?? '') + text;
    }
    // Following wrapped rows (cursor not at the end of a long line).
    for (let n = buf.baseY + buf.cursorY + 1; buf.getLine(n)?.isWrapped; n++) {
      text += buf.getLine(n)?.translateToString(true) ?? '';
    }
    const prompt = this.cwd ? this.cwd + '>' : '';
    if (prompt && text.toLowerCase().startsWith(prompt.toLowerCase())) return text.slice(prompt.length).trimEnd();
    const i = text.indexOf('>');
    return (i >= 0 ? text.slice(i + 1) : text).trimEnd();
  }

  dispose() {
    clearTimeout(this.settleTimer);
  }
}
