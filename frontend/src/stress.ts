// Multi-session stress harness. Run from devtools (or the in-app browser in
// `wails dev`):  await __wterm.stress({ total: 30, flood: 5, seconds: 5 })
import { Stats, ToolPath } from '../wailsjs/go/main/App';
import type { TabManager } from './tabs';
import type { TermView } from './termView';
import { tuiLog } from './tuiEdit';
import type { Transport } from './transport';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface StressOptions {
  total?: number; // sessions to open
  flood?: number; // how many of them stream output continuously
  seconds?: number; // measurement window per scenario
  shell?: string; // shell for the bulk sessions
  cleanup?: boolean; // close the stress tabs afterwards
  rainbow?: boolean; // flood with thousands of distinct colors (atlas worst case)
}

function pct(sorted: number[], p: number) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Frame rate and worst frame gap of the page over `seconds`. */
export async function measureFps(seconds: number) {
  const gaps: number[] = [];
  let last = performance.now();
  const end = last + seconds * 1000;
  await new Promise<void>((resolve) => {
    const tick = (t: number) => {
      gaps.push(t - last);
      last = t;
      if (t < end) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  gaps.sort((a, b) => a - b);
  return {
    fps: round(gaps.length / seconds),
    p95FrameMs: round(pct(gaps, 0.95)),
    maxFrameMs: round(gaps[gaps.length - 1]),
    over50ms: gaps.filter((g) => g > 50).length,
  };
}

/** Keystroke -> echo frame round trip through WS, Go, ConPTY and the shell. */
export async function measureEcho(t: Transport, sid: number, samples = 40) {
  const res: number[] = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const got = new Promise<number>((resolve) => {
      const off = t.observe((s) => {
        if (s === sid) {
          off();
          resolve(performance.now() - t0);
        }
      });
      setTimeout(() => {
        off();
        resolve(NaN);
      }, 2000);
    });
    t.input(sid, 'x');
    const d = await got;
    if (!Number.isNaN(d)) res.push(d);
    t.input(sid, '\x7f');
    await sleep(40);
  }
  res.sort((a, b) => a - b);
  return { samples: res.length, p50: round(pct(res, 0.5)), p95: round(pct(res, 0.95)), max: round(res[res.length - 1]) };
}

/** Time from opening a tab until its first output frame (prompt). */
async function timeNewTab(tabs: TabManager, t: Transport, shell?: string) {
  const t0 = performance.now();
  let firstSid = 0;
  let resolveFirst!: (ms: number) => void;
  const first = new Promise<number>((r) => (resolveFirst = r));
  const off = t.observe((s) => {
    if (firstSid && s === firstSid) {
      off();
      resolveFirst(performance.now() - t0);
    }
  });
  const view = await tabs.newTab(shell);
  firstSid = view.sid;
  const ms = await Promise.race([first, sleep(5000).then(() => NaN)]);
  off();
  return { view, ms: round(ms) };
}

/**
 * Realistic load for CPU profiling from outside: `tabs` cmd tabs, the visible
 * one streaming `rate` bytes/s (Claude Code-like) for `seconds`, then quit.
 */
export async function profile(tabs: TabManager, t: Transport, o: { tabs?: number; rate?: number; seconds?: number; idle?: boolean; hidden?: boolean; jsprofile?: boolean; trimEcho?: boolean; use?: number; run?: string; diag?: boolean; dom?: boolean; edit?: string; select?: string; wait?: number; steps?: { keys?: string; wait?: number }[]; via?: string; paste?: boolean; selectEnd?: string; uninstallUi?: { keep?: boolean; go?: boolean } }) {
  if (o.uninstallUi) {
    // Drive Settings → 高级 → 卸载… like a user; click "卸载并退出" just
    // after reporting (WTerm quits right away).
    const btn = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);
    await sleep(1500);
    tabs.openSettings();
    await sleep(800);
    btn(document, '高级')?.click();
    await sleep(500);
    btn(document, '卸载…')?.click();
    await sleep(2000);
    const panel = document.querySelector('.uninstall-panel') as HTMLElement | null;
    if (o.uninstallUi.keep) panel?.querySelector<HTMLInputElement>('.uninstall-opt input')?.click();
    await sleep(200);
    const text = panel?.innerText ?? 'no panel';
    const go = panel && btn(panel, '卸载并退出');
    if (go && o.uninstallUi.go) {
      go.click(); // starts the cleanup; WTerm quits ~0.4 s later
      await sleep(150);
    }
    return { panel: text, goEnabled: !!go && !go.disabled };
  }
  if (o.run) {
    // Run a program (e.g. the AI CLI simulator) in the default tab and wait.
    const v = tabs.active!.view;
    await sleep(1500);
    if (o.dom) {
      // Experiment: DOM renderer instead of WebGL for every terminal.
      (tabs as unknown as { pool: { configure(m: string): boolean } }).pool.configure('dom');
    }
    t.input(v.sid, o.run + '\r');
    if (o.edit) {
      // Delete a selection inside the program's input box (e.g. Claude Code)
      // and record every step. Never sends Enter.
      await sleep((o.wait ?? 12) * 1000);
      const screen = () => {
        const b = v.term.buffer.active;
        const out: string[] = [];
        for (let y = b.baseY; y < b.baseY + v.term.rows; y++) out.push(`${y}: ${b.getLine(y)?.translateToString(true) ?? ''}`);
        return out.filter((l) => !/^\d+: $/.test(l));
      };
      // Scripted keys to get past first-run dialogs; screens after each.
      const steps: string[][] = [];
      for (const st of o.steps ?? []) {
        let got = 0;
        const off = t.observe((sid, n) => sid === v.sid && (got += n));
        if (st.keys) t.input(v.sid, st.keys);
        await sleep((st.wait ?? 3) * 1000);
        off();
        steps.push([`sent ${JSON.stringify(st.keys ?? "")} sid ${v.sid}, got ${got} bytes, phase ${v.integ.phase}`, ...screen().slice(-14)]);
      }
      const before = screen();
      if (o.paste) v.term.paste(o.edit);
      else if (o.edit.includes('\n')) {
        // Typed lines with Shift+Enter between them (ESC CR: a newline in Claude Code).
        const lines = o.edit.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]) v.term.input(lines[i], true);
          await sleep(250);
          if (i < lines.length - 1) t.input(v.sid, '\x1b\r');
          await sleep(250);
        }
      } else v.term.input(o.edit, true);
      await sleep(1500);
      const typed = screen();
      // Find the typed text on screen and select the word in the middle.
      const b = v.term.buffer.active;
      const word = o.select ?? 'wonderful ';
      let found: { x: number; y: number; cells: number } | null = null;
      for (let y = b.length - 1; y >= 0 && !found; y--) {
        const line = b.getLine(y);
        const s = line?.translateToString(false) ?? '';
        const i = s.indexOf(word);
        if (!line || i < 0) continue;
        // Columns whose text prefix matches: exact even with empty cells.
        let x0 = -1;
        let x1 = -1;
        for (let x = 0; x <= line.length; x++) {
          const pre = line.translateToString(false, 0, x);
          if (x0 < 0 && pre === s.slice(0, i)) x0 = x;
          if (x1 < 0 && pre === s.slice(0, i + word.length)) x1 = x;
        }
        found = { x: x0, y, cells: x1 - x0 };
      }
      tuiLog.length = 0;
      let ok: boolean | string = 'not found';
      const facts: Record<string, unknown> = {};
      if (found) {
        const core = (v.term as unknown as { _core: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } } } } })._core;
        const cell = core._renderService.dimensions.css.cell;
        const screenEl = v.term.element!.querySelector('.xterm-screen') as HTMLElement;
        const r = screenEl.getBoundingClientRect();
        const at = (x: number, y: number) => ({
          clientX: r.left + x * cell.width + 1,
          clientY: r.top + (y - v.term.buffer.active.viewportY + 0.5) * cell.height,
        });
        facts.mouseTracking = v.term.modes.mouseTrackingMode;
        facts.buffer = v.term.buffer.active.type;
        // End of the range: after the word, or after `selectEnd` rows later.
        let end = { x: found.x + found.cells, y: found.y };
        if (o.selectEnd) {
          for (let y = found.y; y < b.length; y++) {
            const line = b.getLine(y);
            const s2 = line?.translateToString(false) ?? '';
            const j = s2.indexOf(o.selectEnd, y === found.y ? found.x : 0);
            if (!line || j < 0) continue;
            let x1 = -1;
            for (let x = 0; x <= line.length && x1 < 0; x++) if (line.translateToString(false, 0, x) === s2.slice(0, j + o.selectEnd.length)) x1 = x;
            end = { x: x1, y };
            break;
          }
        }
        if (!o.via || o.via === 'api') {
          v.term.select(found.x, found.y, (end.y - found.y) * v.term.cols + (end.x - found.x));
          facts.selected = v.term.getSelection();
        } else {
          // A real mouse drag over the range, as the user does (to the last
          // character's cell: mouse selections include the cell under it).
          const a = at(found.x, found.y);
          const z = at(end.x - 1, end.y);
          screenEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, buttons: 1, ...a }));
          for (let i = 1; i <= 8; i++) {
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, button: 0, buttons: 1, clientX: a.clientX + ((z.clientX - a.clientX) * i) / 8, clientY: a.clientY + ((z.clientY - a.clientY) * i) / 8 }));
            await sleep(30);
          }
          document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, ...z }));
          screenEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, ...z }));
        }
        facts.selectedNow = v.term.getSelection();
        await sleep(2000); // the user looks; Claude Code keeps redrawing
        facts.selectedAfter2s = v.term.getSelection();
        const menu = document.querySelector('.sel-menu') as HTMLElement | null;
        facts.menu = menu && !menu.hidden ? [...menu.querySelectorAll('button')].map((x) => x.textContent) : 'hidden';
        if (o.via === 'menu') {
          const btn = [...document.querySelectorAll<HTMLButtonElement>('.sel-menu button')].find((x) => x.textContent === '删除');
          facts.clicked = !!btn;
          if (btn) {
            btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            btn.click();
          }
        } else if (o.via === 'key') {
          const ta = v.term.textarea!;
          ta.focus();
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8, bubbles: true, cancelable: true }));
        } else {
          ok = await tabs.deleteSelectionTui(v);
        }
        await sleep(3500);
        if (o.via) ok = o.via;
      }
      const after = screen();
      // Leave the program: clear our text, then Ctrl+C twice.
      t.input(v.sid, '\x7f'.repeat(60));
      await sleep(500);
      t.input(v.sid, '\x03');
      await sleep(300);
      t.input(v.sid, '\x03');
      await sleep(2000);
      return { found, ok, facts, log: [...tuiLog], steps, before, typed, after };
    }
    if (o.jsprofile) {
      await sleep(15000);
      return await sampleSelf(20);
    }
    if (o.diag) {
      // Which DOM nodes change while the program redraws, and how many frames.
      await sleep(15000);
      const counts = new Map<string, number>();
      const name = (n: Node) => {
        const e = (n instanceof Element ? n : n.parentElement) as Element | null;
        if (!e) return '?';
        let path = '';
        for (let x: Element | null = e, i = 0; x && i < 4; x = x.parentElement, i++) {
          path = `${x.tagName.toLowerCase()}${x.className && typeof x.className === 'string' ? '.' + x.className.split(' ')[0] : ''}${path ? '>' + path : ''}`;
        }
        return path;
      };
      const mo = new MutationObserver((list) => {
        for (const m of list) {
          const k = `${m.type}${m.attributeName ? '[' + m.attributeName + ']' : ''} ${name(m.target)}`;
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
      });
      mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      let bytes = 0;
      let msgs = 0;
      const sample: string[] = [];
      const off = t.observe((sid, n) => {
        if (sid !== v.sid) return;
        bytes += n;
        msgs++;
      });
      // A few raw chunks, to see what ConPTY sends for one redraw.
      const chunks: string[] = [];
      const orig = v.writeChunk.bind(v);
      v.writeChunk = (d: Uint8Array, done?: () => void) => {
        if (chunks.length < 6) chunks.push(JSON.stringify(new TextDecoder().decode(d)));
        orig(d, done);
      };
      let renders = 0;
      const sub = v.term.onRender(() => renders++);
      const fps = await measureFps(10);
      off();
      sub.dispose();
      v.writeChunk = orig;
      mo.disconnect();
      const b = v.term.buffer.active;
      for (let y = b.baseY; y < b.baseY + v.term.rows; y++) sample.push(b.getLine(y)?.translateToString(true) ?? '');
      return {
        fps,
        bytesPerSec: Math.round(bytes / 10),
        msgsPerSec: msgs / 10,
        rendersPerSec: renders / 10,
        chunks,
        mutationsPer10s: [...counts].sort((x, y) => y[1] - x[1]).slice(0, 10),
        screen: sample.filter((l) => l).slice(-12),
      };
    }
    await sleep((o.seconds ?? 60) * 1000);
    return { ran: o.run };
  }
  if (o.use) {
    // Someone working: a command or some typing in the PowerShell tab every
    // few seconds, two more tabs in the background.
    const ps = tabs.active!.view;
    await tabs.newTab('cmd');
    await tabs.newTab('powershell');
    tabs.activateView(ps);
    const end = performance.now() + o.use * 1000;
    const echo: number[] = [];
    for (let i = 0; performance.now() < end; i++) {
      if (i % 2 === 0) t.input(ps.sid, 'Get-ChildItem $env:windir | Select-Object -First 15\r');
      else {
        const e = await measureEcho(t, ps.sid, 3);
        echo.push(e.max);
      }
      await sleep(4000);
    }
    echo.sort((a, b) => a - b);
    return { echoMaxMs: echo };
  }
  if (o.trimEcho) {
    // Keystroke echo in the default (PowerShell) tab: fresh, then after its
    // memory was trimmed for being idle (backend TrimIdle = 20s).
    const sid = tabs.active!.view.sid;
    await sleep(3000);
    const fresh = await measureEcho(t, sid, 10);
    await sleep(35000);
    const first = await measureEcho(t, sid, 1);
    const after = await measureEcho(t, sid, 10);
    return { fresh, firstAfterTrim: first, afterTrim: after };
  }
  const floodPath = await ToolPath('flood');
  const views: TermView[] = [];
  for (let i = 0; i < (o.tabs ?? 3); i++) views.push(await tabs.newTab('cmd'));
  await sleep(1500);
  const v = views[views.length - 1];
  tabs.activateView(v);
  if (!o.idle) t.input(v.sid, `"${floodPath}" -rate ${o.rate ?? 40000} -seconds ${o.seconds ?? 40}\r`);
  if (o.hidden) tabs.activateView(views[0]); // stream into a background tab: parse cost only
  if (!o.jsprofile) {
    await sleep((o.seconds ?? 40) * 1000);
    return { profiled: true };
  }
  await sleep(4000);
  return await sampleSelf(Math.min(20, (o.seconds ?? 40) - 8));
}

interface ProfilerTrace {
  frames: { name: string; line?: number; column?: number; resourceId?: number }[];
  resources: string[];
  stacks: { frameId: number; parentId?: number }[];
  samples: { stackId?: number; timestamp: number }[];
}

/** JS Self-Profiling (needs the Document-Policy header): main-thread self time by function. */
async function sampleSelf(seconds: number) {
  const P = (window as unknown as { Profiler?: new (o: object) => { stop(): Promise<ProfilerTrace> } }).Profiler;
  if (!P) return { error: 'Profiler API unavailable' };
  const p = new P({ sampleInterval: 5, maxBufferSize: 200000 });
  await sleep(seconds * 1000);
  const tr = await p.stop();
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  let busy = 0;
  for (const s of tr.samples) {
    if (s.stackId === undefined) continue;
    busy++;
    const seen = new Set<string>();
    let id: number | undefined = s.stackId;
    let first = true;
    while (id !== undefined) {
      const st: { frameId: number; parentId?: number } = tr.stacks[id];
      const f = tr.frames[st.frameId];
      const res = f.resourceId !== undefined ? tr.resources[f.resourceId].split('/').pop() : '';
      const key = `${f.name || '(anon)'} ${res}:${f.line ?? ''}:${f.column ?? ''}`;
      if (first) self.set(key, (self.get(key) ?? 0) + 1);
      if (!seen.has(key)) total.set(key, (total.get(key) ?? 0) + 1);
      seen.add(key);
      first = false;
      id = st.parentId;
    }
  }
  const n = tr.samples.length || 1;
  const top = (m: Map<string, number>) =>
    [...m].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, c]) => `${((c / n) * 100).toFixed(2)}% ${k}`);
  return { samples: n, busyPct: round((busy / n) * 100), self: top(self), inclusive: top(total) };
}

export async function stress(tabs: TabManager, t: Transport, o: StressOptions = {}) {
  const total = o.total ?? 30;
  const floodN = Math.min(o.flood ?? 5, total - 1);
  const seconds = o.seconds ?? 5;
  const shell = o.shell ?? 'cmd';
  const floodPath = await ToolPath('flood');
  if (!floodPath) throw new Error('flood.exe not found (build it into build/tools)');

  const created: TermView[] = [];
  const openMs: number[] = [];
  const before = await Stats();
  for (let i = 0; i < total; i++) {
    const { view, ms } = await timeNewTab(tabs, t, shell);
    created.push(view);
    openMs.push(ms);
  }
  await sleep(1500);
  const quiet = created[created.length - 1];
  tabs.activateView(quiet);
  await sleep(300);
  const idle = await Stats();
  const echoNoLoad = await measureEcho(t, quiet.sid, 20);

  // Count bytes delivered per session while measuring.
  const bytes = new Map<number, number>();
  const offBytes = t.observe((sid, n) => bytes.set(sid, (bytes.get(sid) ?? 0) + n));

  const floods = created.slice(0, floodN);
  const floodArgs = o.rainbow ? ' -rainbow' : '';
  for (const v of floods) t.input(v.sid, `"${floodPath}"${floodArgs}\r`);
  await sleep(1000);

  bytes.clear();
  const tA = performance.now();
  const [fpsIdleTab, echo] = await Promise.all([measureFps(seconds), measureEcho(t, quiet.sid, 40)]);
  const durA = (performance.now() - tA) / 1000;
  const floodBytesA = floods.reduce((s, v) => s + (bytes.get(v.sid) ?? 0), 0);

  // Scenario B: the visible tab itself is flooding.
  tabs.activateView(floods[0]);
  await sleep(500);
  bytes.clear();
  const fpsFloodTab = await measureFps(seconds);
  const visibleBytes = bytes.get(floods[0].sid) ?? 0;
  const floodBytesB = floods.reduce((s, v) => s + (bytes.get(v.sid) ?? 0), 0);

  // Scenario C: switching between tabs (floods still running). "sync" is the
  // blocking work in activate(); "frame" adds the next animation frame.
  // Cold = tab without a live WebGL context; warm = recently shown tab.
  const sw = { cold: { sync: [] as number[], frame: [] as number[] }, warm: { sync: [] as number[], frame: [] as number[] } };
  const order = [...created.slice(6, 14), ...created.slice(10, 14), ...created.slice(10, 14)];
  for (const v of order) {
    const kind = v.webgl ? sw.warm : sw.cold;
    await new Promise((r) => requestAnimationFrame(r)); // start at a frame boundary
    const s0 = performance.now();
    tabs.activateView(v);
    kind.sync.push(performance.now() - s0);
    await new Promise((r) => requestAnimationFrame(r));
    kind.frame.push(performance.now() - s0);
    await sleep(100);
  }
  const summarize = (a: number[]) => {
    a.sort((x, y) => x - y);
    return { n: a.length, p50: round(pct(a, 0.5)), max: round(a[a.length - 1]) };
  };

  const during = await Stats();
  for (const v of floods) t.input(v.sid, '\x03');
  offBytes();
  await sleep(800);

  // New-tab latency with the prewarmed default shell.
  const warm: number[] = [];
  const warmViews: TermView[] = [];
  for (let i = 0; i < 3; i++) {
    const { view, ms } = await timeNewTab(tabs, t);
    warm.push(ms);
    warmViews.push(view);
    await sleep(2500); // let the spare refill
  }

  if (o.cleanup ?? true) {
    for (const v of [...created, ...warmViews]) tabs.closeTab(tabs.tabs.find((x) => x.view === v));
  }
  openMs.sort((a, b) => a - b);
  const mb = (n: number) => round(n / 1048576);
  const overhead = (s: typeof before) => (s.mem.appWS - before.mem.appWS + s.mem.webviewWS - before.mem.webviewWS) / total;
  return {
    config: { total, flood: floodN, seconds, shell, rainbow: !!o.rainbow },
    echoNoLoadMs: echoNoLoad,
    visibleIdleTab_bgFlooding: { ...fpsIdleTab, echoMs: echo },
    visibleFloodingTab: {
      ...fpsFloodTab,
      visibleMBps: round(visibleBytes / 1048576 / seconds),
    },
    floodThroughputMBps: { scenarioA: round(floodBytesA / 1048576 / durA), scenarioB: round(floodBytesB / 1048576 / seconds) },
    tabSwitchMs: {
      cold: { sync: summarize(sw.cold.sync), toFrame: summarize(sw.cold.frame) },
      warm: { sync: summarize(sw.warm.sync), toFrame: summarize(sw.warm.frame) },
    },
    newTabMs: { coldShell: { p50: openMs[openMs.length >> 1], max: openMs[openMs.length - 1] }, prewarmedDefault: warm },
    memoryMB: {
      appWS: mb(during.mem.appWS),
      goHeap: mb(during.mem.goHeap),
      webviewWS: mb(during.mem.webviewWS),
      shellsAndConhostWS: mb(during.mem.shellWS),
      idleTerminalOverheadPerSession: mb(overhead(idle)),
      terminalOverheadPerSessionDuringFlood: mb(overhead(during)),
      jsHeap: mb((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0),
    },
  };
}
