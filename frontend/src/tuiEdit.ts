// Deleting a selection inside a program's own input box (Claude Code, other
// AI CLIs, any readline-style prompt) where the terminal does not know the
// input text. It edits the way a user would, closed-loop:
//   1. arrow keys move the program's cursor to the end of the selection,
//      checking the screen after each batch until it is exactly there;
//   2. Backspace until the cursor reaches the selection start.
// The text before the selection does not change while deleting, so its
// screen position is a reliable stop: it never deletes too much. When the
// cursor cannot reach the selection (it is in output, not in the input),
// nothing is deleted.
import type { Terminal } from '@xterm/xterm';

interface Pos {
  x: number; // column
  y: number; // absolute buffer row
}

const cmp = (a: Pos, b: Pos) => a.y - b.y || a.x - b.x;

/** Steps of the last edits, for diagnosing programs that behave unexpectedly. */
export const tuiLog: string[] = [];
const log = (s: string) => {
  tuiLog.push(s);
  if (tuiLog.length > 200) tuiLog.splice(0, tuiLog.length - 200);
};
const ps = (p: Pos | null) => (p ? `${p.x},${p.y}` : 'null');

/** Cursor facts for diagnostics: real cursor, hidden flag, inverse cells near rows. */
export function describeCursor(t: Terminal, from: number, to: number) {
  const b = t.buffer.active;
  const cell = b.getNullCell();
  const inverse: string[] = [];
  for (let y = Math.max(0, from); y <= Math.min(b.length - 1, to); y++) {
    const line = b.getLine(y);
    if (!line) continue;
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x, cell);
      if (c?.isInverse()) inverse.push(`${x},${y}:${JSON.stringify(c.getChars())}`);
    }
  }
  return { real: ps(realCursor(t)), hidden: cursorHidden(t), inverse: inverse.slice(0, 40) };
}

/** Rows above/below the cursor a selection may be on (the input box). */
const NEAR_ROWS = 40;

function realCursor(t: Terminal): Pos {
  const b = t.buffer.active;
  return { x: b.cursorX, y: b.baseY + b.cursorY };
}

/** Whether the program hid the terminal cursor (DECTCEM, CSI ?25l). */
function cursorHidden(t: Terminal): boolean {
  const core = (t as unknown as { _core?: { coreService?: { isCursorHidden?: boolean } } })._core;
  return !!core?.coreService?.isCursorHidden;
}

/**
 * Where the program's text cursor is. Ink-based CLIs (Claude Code, Gemini
 * CLI, ...) hide the terminal cursor and draw their own as one inverse cell;
 * the real cursor then sits below their output and never moves. near: the
 * rows to look in (around the selection). null = no single cursor visible.
 */
function cursor(t: Terminal, near: { from: number; to: number; hint?: Pos }): Pos | null {
  const real = realCursor(t);
  if (!cursorHidden(t)) return real;
  const b = t.buffer.active;
  const cell = b.getNullCell();
  const found: Pos[] = [];
  // Only the live screen: a program can redraw nothing else, and frames
  // that scrolled into the scrollback (a tall input box redrawn again and
  // again) still show old copies of its cursor.
  const from = Math.max(b.baseY, near.from);
  const to = Math.min(b.baseY + t.rows - 1, near.to);
  for (let y = from; y <= to; y++) {
    const line = b.getLine(y);
    if (!line) continue;
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x, cell);
      if (!c || !c.isInverse() || c.getWidth() === 0) continue;
      // One inverse character, not a highlighted word or bar.
      const prev = x > 0 ? line.getCell(x - 1)?.isInverse() : 0;
      const next = line.getCell(x + Math.max(1, c.getWidth()))?.isInverse();
      if (!prev && !next) found.push({ x, y });
    }
  }
  // Claude Code also parks the (hidden) real cursor on its drawn one: that
  // settles it when other inverse cells are on screen.
  const onReal = found.find((p) => cmp(p, real) === 0);
  if (onReal) return onReal;
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    // Several: the one closest to where we expect it (the last position, or
    // the selection). Moving it is checked on screen, so a wrong pick only
    // means "cannot reach", never a wrong deletion.
    const h = near.hint ?? real;
    const dist = (p: Pos) => Math.abs(p.y - h.y) * 1000 + Math.abs(p.x - h.x);
    return found.reduce((best, p) => (dist(p) < dist(best) ? p : best));
  }
  // None drawn: the real cursor, if it is near the selection at all.
  return real.y >= near.from && real.y <= near.to ? real : null;
}

/** Column after the last written cell of a row (0 for an empty row). */
function contentEnd(t: Terminal, y: number): number {
  const line = t.buffer.active.getLine(y);
  if (!line) return 0;
  const cell = t.buffer.active.getNullCell();
  for (let x = line.length - 1; x >= 0; x--) {
    const c = line.getCell(x, cell);
    if (c && c.getChars() !== '' && c.getChars() !== ' ') return x + c.getWidth();
  }
  return 0;
}

/** Characters (not cells: a wide char counts once) shown between a and b. */
function charsBetween(t: Terminal, a: Pos, b: Pos): { n: number; sameRow: boolean } {
  let n = 0;
  for (let y = a.y; y <= b.y; y++) {
    const line = t.buffer.active.getLine(y);
    if (!line) continue;
    const from = y === a.y ? a.x : 0;
    const to = y === b.y ? b.x : contentEnd(t, y);
    let s = to > from ? line.translateToString(false, from, to) : '';
    if (y !== a.y) s = s.replace(/^\s+/, ''); // continuation indent of the input box
    n += [...s].length;
  }
  return { n, sameRow: a.y === b.y };
}

/** The normalized selection, with its end clamped to written cells. */
function selection(t: Terminal): { a: Pos; z: Pos } | null {
  const sel = t.getSelectionPosition();
  if (!sel) return null;
  let a: Pos = { x: sel.start.x, y: sel.start.y };
  let z: Pos = { x: sel.end.x, y: sel.end.y };
  if (cmp(a, z) > 0) [a, z] = [z, a];
  z = { x: Math.min(z.x, contentEnd(t, z.y)), y: z.y };
  // An end in a row's indentation / prompt sign (or an empty row) really
  // means "to the end of the row above".
  while (z.y > a.y && z.x <= firstTextCol(t, z.y)) z = { x: contentEnd(t, z.y - 1), y: z.y - 1 };
  // A start past a row's text (or on an empty row) begins on the next row.
  while (a.y < z.y && a.x >= contentEnd(t, a.y)) a = { x: firstTextCol(t, a.y + 1), y: a.y + 1 };
  // A start in the indentation / prompt sign begins at the first character.
  a = { x: Math.max(a.x, firstTextCol(t, a.y)), y: a.y };
  // A wide character (Chinese, emoji) takes two cells and a cursor can only
  // stand before or after it: snap both ends to whole characters.
  a = { x: charStart(t, a), y: a.y };
  if (charStart(t, z) !== z.x) z = { x: charStart(t, z) + 2, y: z.y }; // end inside one: include it
  return cmp(a, z) < 0 ? { a, z } : null;
}

/** Leading part of an input row that is not text: indentation, a box edge, the prompt sign. */
const LEAD = /^[\s│┃|]*(?:[>❯›»]\s)?\s*/;

/** Column of the first text character of a row (after indentation and a prompt sign). */
function firstTextCol(t: Terminal, y: number): number {
  const line = t.buffer.active.getLine(y);
  if (!line) return 0;
  const lead = LEAD.exec(line.translateToString(false))?.[0].length ?? 0;
  for (let x = 0; x <= line.length; x++) if (line.translateToString(false, 0, x).length >= lead) return x;
  return 0;
}


/**
 * How many characters the program's text holds between a and b, counted
 * from the screen: the characters of each row (without the input box's
 * indentation) plus one per row break - a newline, or the space a word wrap
 * stands in for - except after a row that is filled to the box's width (a
 * wrap inside a word or Chinese text, which uses no character). When in
 * doubt it counts low: deleting one character too few is fixable, one too
 * many is not.
 */
function textChars(t: Terminal, a: Pos, b: Pos): number {
  // The right edge of the box's text: its longest text row nearby, if that
  // reaches the window's edge (otherwise no row was wrapped for width).
  let edge = 0;
  for (let y = Math.max(0, a.y - 10); y <= b.y + 10; y++) {
    if (!/^[\s─━-]*$/.test(t.buffer.active.getLine(y)?.translateToString(true) ?? '')) edge = Math.max(edge, contentEnd(t, y));
  }
  const full = (y: number) => edge >= t.cols - 4 && contentEnd(t, y) >= edge - 1;
  let n = 0;
  for (let y = a.y; y <= b.y; y++) {
    const line = t.buffer.active.getLine(y);
    if (!line) continue;
    const from = y === a.y ? a.x : firstTextCol(t, y);
    const to = y === b.y ? b.x : contentEnd(t, y);
    if (to > from) n += [...line.translateToString(false, from, to)].length;
    if (y < b.y && !full(y)) n += 1;
  }
  return n;
}

/** Non-whitespace characters shown between a and b (a before b). */
function visibleBetween(t: Terminal, a: Pos, b: Pos): number {
  let n = 0;
  for (let y = a.y; y <= b.y; y++) {
    const line = t.buffer.active.getLine(y);
    if (!line) continue;
    const s = line.translateToString(true, y === a.y ? a.x : 0, y === b.y ? b.x : undefined);
    n += [...s.replace(/\s+/g, '')].length;
  }
  return n;
}

/** Column where the character covering p starts (p itself, or one left for the right half of a wide char). */
function charStart(t: Terminal, p: Pos): number {
  const line = t.buffer.active.getLine(p.y);
  const c = line?.getCell(p.x);
  if (p.x > 0 && c && c.getWidth() === 0 && line?.getCell(p.x - 1)?.getWidth() === 2) return p.x - 1;
  return p.x;
}

const around = (s: { a: Pos; z: Pos }) => ({ from: s.a.y - NEAR_ROWS, to: s.z.y + NEAR_ROWS, hint: s.z });

/**
 * Whether a full-screen / Ink-style program owns the screen: it hid the
 * terminal cursor or switched to the alternate buffer. (At a shell prompt
 * the cursor is visible on the normal buffer.)
 */
export function programOwnsInput(t: Terminal): boolean {
  return cursorHidden(t) || t.buffer.active.type === 'alternate';
}

/** Cheap check before trying: a non-empty selection near a visible cursor. */
export function tuiSelectionPlausible(t: Terminal): boolean {
  const s = selection(t);
  if (!s) return false;
  const c = cursor(t, around(s));
  return !!c && s.a.y >= c.y - NEAR_ROWS && s.z.y <= c.y + NEAR_ROWS;
}

/**
 * Resolves once the program has finished redrawing after our keys: output
 * came and then stopped for QUIET_MS (programs often redraw in several
 * pieces while keys are still arriving), or nothing came at all.
 */
const QUIET_MS = 120;
function settle(t: Terminal): Promise<void> {
  return new Promise((resolve) => {
    let quiet = 0;
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(none);
      clearTimeout(limit);
      sub.dispose();
      resolve();
    };
    const sub = t.onWriteParsed(() => {
      clearTimeout(none);
      clearTimeout(quiet);
      quiet = window.setTimeout(done, QUIET_MS);
    });
    const none = window.setTimeout(done, 500); // no redraw: the keys did nothing
    const limit = window.setTimeout(done, 2500);
  });
}

function rowsText(t: Terminal, from: number, to: Pos): string {
  let s = '';
  for (let y = from; y <= to.y; y++) {
    s += (t.buffer.active.getLine(y)?.translateToString(true, 0, y === to.y ? to.x : undefined) ?? '') + '\n';
  }
  return s;
}

/**
 * One key, then wait until the program has acted on it: its cursor moved.
 * Ink apps (Claude Code) compute each key from what they last rendered, so
 * a second key that arrives before the re-render is lost ("lost update");
 * waiting for the cursor makes every key count, on any machine speed.
 * Returns the new position, or null when the cursor did not move in time.
 */
const STEP_TIMEOUT_MS = 700;
function stepKey(t: Terminal, near: { from: number; to: number; hint?: Pos }, key: string, from: Pos, send: (keys: string) => void): Promise<Pos | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (p: Pos | null) => {
      if (done) return;
      done = true;
      sub.dispose();
      clearInterval(poll);
      clearTimeout(limit);
      resolve(p);
    };
    // The key took effect when the cursor moved - or, in an input box that
    // scrolls inside itself, when the text around the cursor changed while
    // the cursor stayed on the same screen cell.
    const was = textNear(t, from);
    const check = () => {
      const now = cursor(t, { ...near, hint: from });
      if (now && (cmp(now, from) !== 0 || textNear(t, from) !== was)) finish(now);
    };
    const sub = t.onWriteParsed(check);
    const poll = window.setInterval(check, 15);
    const limit = window.setTimeout(() => finish(null), STEP_TIMEOUT_MS);
    send(key);
  });
}

/** stepKey, and once more if nothing happened (a slow redraw, not a refusal). */
async function stepKeySure(t: Terminal, near: { from: number; to: number; hint?: Pos }, key: string, from: Pos, send: (keys: string) => void) {
  const before = textNear(t, from);
  const p = await stepKey(t, near, key, from, send);
  if (p) return p;
  // The program may still apply the first key late: look again before resending.
  await settle(t);
  const late = cursor(t, { ...near, hint: from });
  if (late && (cmp(late, from) !== 0 || textNear(t, from) !== before)) return late;
  return stepKey(t, near, key, from, send);
}

/** The rows around a cursor position (the input box), to see whether a key changed them. */
function textNear(t: Terminal, at: Pos): string {
  let s = '';
  for (let y = Math.max(0, at.y - 10); y <= at.y + 3; y++) s += (t.buffer.active.getLine(y)?.translateToString(true) ?? '') + '\n';
  return s;
}

/** Arrow keys, one confirmed step at a time, until the cursor is at target. */
async function moveTo(t: Terminal, near: { from: number; to: number; hint?: Pos }, target: Pos, send: (keys: string) => void) {
  const seen = new Set<string>();
  let c = cursor(t, near);
  if (!c) return false;
  const limit = 2 * (cmp(c, target) < 0 ? charsBetween(t, c, target) : charsBetween(t, target, c)).n + 20;
  let steps = 0;
  // Only blank space (a wrap, indentation, an empty row's end) between the
  // cursor and the target: as good as being there.
  const sameText = (p: Pos) => (cmp(p, target) < 0 ? visibleBetween(t, p, target) : visibleBetween(t, target, p)) === 0;
  while (cmp(c, target) !== 0) {
    // Back at a spot we already left: the cursor jumps over the target (it
    // is not a place a cursor can stand), so stop instead of swinging.
    if (seen.has(ps(c)) || steps++ > limit) {
      if (sameText(c)) break;
      log(`cannot stand at ${ps(target)} (at ${ps(c)} after ${steps} keys)`);
      return false;
    }
    seen.add(ps(c));
    const right = cmp(c, target) < 0;
    const now: Pos | null = await stepKeySure(t, near, right ? '\x1b[C' : '\x1b[D', c, send);
    if (!now) {
      if (sameText(c)) break;
      log(`no move ${right ? 'right' : 'left'} at ${ps(c)} after ${steps} keys (edge of the input)`);
      return false;
    }
    c = now;
  }
  log(`moved to ${ps(target)} with ${steps} keys`);
  return true;
}

export type TuiEditResult = 'deleted' | 'partial' | 'unreachable' | 'nocursor' | 'ignored' | 'none' | 'busy';

let busy = false;

/**
 * Deletes the selected text from the running program's input. send writes
 * keys to the program. Returns 'unreachable' when the program's cursor
 * could not be brought to the selection, 'nocursor' when its cursor cannot
 * be seen; in both cases nothing was deleted and the cursor is put back.
 * 'ignored': the program did not react to Backspace; 'partial': it stopped
 * reacting part way.
 */
export async function deleteSelectionInTui(t: Terminal, send: (keys: string) => void): Promise<TuiEditResult> {
  const s = selection(t);
  if (busy) return 'busy';
  if (!s) return 'none';
  const near = around(s);
  log(`start: sel ${ps(s.a)}..${ps(s.z)} cursor ${ps(cursor(t, near))} ${JSON.stringify(describeCursor(t, s.a.y - 3, s.z.y + 8))}`);
  if (!cursor(t, near)) return 'nocursor'; // keep the selection, send nothing
  busy = true;
  const t0 = performance.now();
  try {
    const { a, z } = s;
    t.clearSelection();
    // 1. Cursor to the end of the selection.
    const start = cursor(t, near)!;
    if (!(await moveTo(t, near, z, send))) {
      await moveTo(t, near, start, send); // put the cursor back where the user had it
      return cursor(t, near) ? 'unreachable' : 'nocursor';
    }

    // 2. Backspace, one confirmed key at a time. The stop:
    //  - while the screen above the selection stays put: the cursor reaching
    //    the selection's start (exact);
    //  - once the input box has re-wrapped or scrolled inside itself (tall
    //    prompts): the number of characters the selection holds. Nothing on
    //    screen can be trusted to stay put then - repeated text even makes
    //    "the text before the start" ambiguous - but a count cannot drift.
    const top = Math.max(0, a.y - 2);
    const before = rowsText(t, top, a);
    const total = textChars(t, a, z);
    log(`selection holds ${total} characters`);
    let keys = 0;
    let moved = false; // latched: once the screen moved, positions mean nothing
    let c = cursor(t, near)!;
    const atStart = (p: Pos) => {
      moved ||= rowsText(t, top, a) !== before;
      return keys >= total || (!moved && cmp(p, a) <= 0);
    };
    while (!atStart(c)) {
      keys++;
      const now: Pos | null = await stepKeySure(t, near, '\x7f', c, send);
      if (!now) {
        // Only indentation / a prompt sign left before the start: done.
        const blankLeft = !moved && cmp(c, a) > 0 && visibleBetween(t, a, c) === 0;
        log(`backspace had no effect at ${ps(c)} after ${keys} keys${blankLeft ? ' (only blank space left: done)' : ''}`);
        if (blankLeft) break;
        return keys > 1 ? 'partial' : 'ignored';
      }
      c = now;
    }
    log(`deleted with ${keys} of ${total} keys in ${Math.round(performance.now() - t0)} ms${moved ? ' (screen moved: stopped by count)' : ''}`);
    return 'deleted';
  } finally {
    busy = false;
  }
}
