// Multi-session stress harness. Run from devtools (or the in-app browser in
// `wails dev`):  await __wterm.stress({ total: 30, flood: 5, seconds: 5 })
import { Stats, ToolPath } from '../wailsjs/go/main/App';
import type { TabManager } from './tabs';
import type { TermView } from './termView';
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
