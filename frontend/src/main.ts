import '@xterm/xterm/css/xterm.css';
import './style.css';
import { CloseAllSessions, CrashReports, GetEndpoint, ListShells, LogFrontend, OpenPanicDir, ReportStress, StressConfig } from '../wailsjs/go/main/App';
import { Transport } from './transport';
import { TabManager, toast } from './tabs';
import { applyUiTheme, settings } from './settings';
import { SettingsWindow } from './settingsWindow';
import { ShortcutsPanel } from './shortcuts';
import { EventsOn } from '../wailsjs/runtime/runtime';
import { StatusBar } from './statusbar';
import { setBlurOverride } from './termView';
import { selftest } from './selftest';
import { stress, profile, measureFps, measureEcho, type StressOptions } from './stress';

async function main() {
  const [ep, shells] = await Promise.all([GetEndpoint(), ListShells(), settings.load()]);
  applyUiTheme(settings.theme);
  if (settings.error) toast(`设置文件有误，已使用上次有效的设置：${settings.error}`, undefined, 8000);
  settings.onChange((_, err, source) => {
    applyUiTheme(settings.theme);
    // Changes from the settings window show their own status there.
    if (source === 'file') toast(err ? `设置文件有误，未应用：${err}` : '设置文件已更新', undefined, err ? 8000 : 2000);
  });
  const transport = new Transport();
  await transport.connect(ep.url, ep.token);
  // Best effort on unload; the backend also reaps a client's sessions a few
  // seconds after its socket closes.
  window.addEventListener('pagehide', () => void CloseAllSessions(transport.clientId));

  const tabs = new TabManager(
    transport,
    shells.map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
    ep.buildNumber,
    document.getElementById('tabs')!,
    document.getElementById('terms')!,
    new StatusBar(document.getElementById('statusbar')!),
  );

  transport.onClose = () => {
    document.body.classList.add('disconnected');
  };

  // New-tab button and shell picker.
  const menu = document.getElementById('shell-menu')!;
  for (const [i, s] of tabs.shellList.entries()) {
    const item = document.createElement('button');
    item.textContent = s.name;
    if (i < 9) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = `Ctrl+Shift+${i + 1}`;
      item.appendChild(hint);
    }
    item.addEventListener('click', () => {
      menu.hidden = true;
      void tabs.newTab(s.id);
    });
    menu.appendChild(item);
  }
  const sep = document.createElement('div');
  sep.className = 'menu-sep';
  const settingsItem = document.createElement('button');
  settingsItem.textContent = '设置…';
  const hint = document.createElement('span');
  hint.className = 'hint';
  hint.textContent = 'Ctrl+,';
  settingsItem.appendChild(hint);
  const settingsWin = new SettingsWindow(tabs.shellList, ep.conptyInfo);
  tabs.openSettings = () => settingsWin.open();
  const shortcuts = new ShortcutsPanel(() => tabs.active?.view.term.focus());
  tabs.openShortcuts = () => shortcuts.open();
  // A Windows notification was clicked: show the pane it came from.
  try {
    EventsOn('notify:activate', (args: string) => tabs.activateSid(Number(args)));
  } catch {
    /* no Wails runtime (plain browser) */
  }
  document.addEventListener('wterm:settings-closed', () => tabs.active?.view.term.focus());
  settingsItem.addEventListener('click', () => {
    menu.hidden = true;
    settingsWin.open();
  });
  // Toolbar buttons (also a way in when an IME swallows a shortcut).
  const keep = (e: MouseEvent) => e.preventDefault(); // don't steal focus from the terminal
  for (const id of ['tb-search', 'tb-history', 'tb-keys', 'tb-settings']) document.getElementById(id)!.addEventListener('mousedown', keep);
  document.getElementById('tb-search')!.addEventListener('click', () => tabs.active && tabs.search.open(tabs.active.view));
  document.getElementById('tb-history')!.addEventListener('click', () => {
    const v = tabs.active?.view;
    if (v) tabs.palette.open(v, 'all', v.integ.phase === 'input' ? v.integ.currentInput() : '');
  });
  document.getElementById('tb-settings')!.addEventListener('click', () => settingsWin.open());
  document.getElementById('tb-keys')!.addEventListener('click', () => shortcuts.open());
  const conptyInfo = document.createElement('div');
  conptyInfo.className = 'menu-info';
  conptyInfo.textContent = `ConPTY：${ep.conptyInfo}`;
  conptyInfo.title = '在设置里用 "conpty": "system" 改用 Windows 自带的版本（重启生效）';
  menu.append(sep, settingsItem, conptyInfo);
  document.getElementById('new-tab')!.addEventListener('click', () => void tabs.newTab());
  const menuBtn = document.getElementById('shell-menu-btn')!;
  menuBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    menu.style.left = `${Math.max(0, Math.min(menuBtn.offsetLeft, window.innerWidth - 250))}px`;
    menu.hidden = !menu.hidden;
  });
  menuBtn.addEventListener('mousedown', (ev) => ev.stopPropagation());
  document.addEventListener('mousedown', (ev) => {
    if (!menu.hidden && !(ev.target instanceof Node && menu.contains(ev.target))) menu.hidden = true;
  });
  // Horizontal wheel scrolling of the tab strip.
  const strip = document.getElementById('tabs')!;
  strip.addEventListener('wheel', (ev) => {
    if (ev.deltaY) {
      strip.scrollLeft += ev.deltaY;
      ev.preventDefault();
    }
  });

  // Debug / benchmark hooks.
  (window as unknown as Record<string, unknown>).__wterm = {
    tabs,
    transport,
    stress: (o?: StressOptions) => stress(tabs, transport, o),
    fps: (s = 3) => measureFps(s),
    echo: () => measureEcho(transport, tabs.active!.view.sid),
  };

  await tabs.newTab();

  const stressCfg = await StressConfig();
  if (stressCfg) {
    let result: unknown;
    try {
      const cfg = JSON.parse(stressCfg) as StressOptions & { selftest?: boolean };
      const p = cfg as unknown as { profile?: boolean; tabs?: number; rate?: number; seconds?: number; idle?: boolean; hidden?: boolean; blur?: boolean; jsprofile?: boolean; trimEcho?: boolean; use?: number; run?: string; diag?: boolean; dom?: boolean; edit?: string; select?: string; wait?: number; steps?: { keys?: string; wait?: number }[]; via?: string; paste?: boolean; selectEnd?: string; uninstallUi?: { keep?: boolean; go?: boolean } };
      // Test runs must not depend on whether the test window got focus.
      setBlurOverride(!!p.blur);
      result = cfg.selftest ? await selftest(tabs) : p.profile ? await profile(tabs, transport, p) : await stress(tabs, transport, cfg);
    } catch (e) {
      // Last screen lines of every tab, to see what went wrong.
      const screens = tabs.tabs.map((t) => {
        const b = t.view.term.buffer.active;
        const lines: string[] = [];
        for (let y = Math.max(0, b.baseY + b.cursorY - 6); y <= b.baseY + b.cursorY; y++) {
          lines.push(b.getLine(y)?.translateToString(true) ?? '');
        }
        return { shell: t.view.shellKind, phase: t.view.integ.phase, lines };
      });
      result = { error: String(e), screens };
    }
    await ReportStress(JSON.stringify(result, null, 2));
  }
}

/** Uncaught frontend errors go to the runtime log (at most 20 a minute). */
function installErrorLog() {
  let windowStart = 0;
  let count = 0;
  const report = (what: string, err: unknown) => {
    const now = Date.now();
    if (now - windowStart > 60_000) {
      if (count > 20) void LogFrontend('warn', `${count - 20} more errors were not logged`).catch(() => undefined);
      windowStart = now;
      count = 0;
    }
    if (++count > 20) return;
    const text = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
    void LogFrontend('error', `${what}: ${text}`).catch(() => undefined);
  };
  window.addEventListener('error', (e) => report(`uncaught error at ${e.filename}:${e.lineno}:${e.colno}`, e.error ?? e.message));
  window.addEventListener('unhandledrejection', (e) => report('unhandled promise rejection', e.reason));
}

/** Point the user once to the panic reports an earlier run left behind. */
async function announceCrashes() {
  const found = (await CrashReports().catch(() => null)) ?? [];
  if (!found.length) return;
  const name = found[found.length - 1].split(/[\\/]/).pop();
  const msg = found.length > 1 ? `WTerm 之前异常退出过 ${found.length} 次，已保存 panic 日志（最新：${name}）` : `WTerm 上次异常退出，已保存 panic 日志：${name}`;
  toast(msg, () => void OpenPanicDir().catch(() => undefined), 12000, '点击打开 panic 日志目录');
}

installErrorLog();
main()
  .then(announceCrashes)
  .catch((e) => {
    void LogFrontend('error', `startup failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`).catch(() => undefined);
    document.body.innerHTML = `<pre class="fatal">启动失败: ${String(e)}</pre>`;
  });
