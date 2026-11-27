import type { ITheme } from '@xterm/xterm';
import { GetConfig } from '../wailsjs/go/main/App';
import { EventsOn } from '../wailsjs/runtime/runtime';
import type { main } from '../wailsjs/go/models';

export type Settings = main.ConfigInfo['config'];

/** Colors for the app chrome (tab bar, status bar, popups), as CSS variables. */
interface UiColors {
  bg: string;
  bar: string;
  tabHover: string;
  fg: string;
  muted: string;
  accent: string;
  danger: string;
  popup: string;
  border: string;
  sel: string;
}

interface Theme {
  term: ITheme;
  ui: UiColors;
}

const DARK: Theme = {
  term: {
    background: '#18181b',
    foreground: '#e4e4e7',
    cursor: '#e4e4e7',
    cursorAccent: '#18181b',
    selectionBackground: '#3f3f46',
    black: '#27272a',
    red: '#f87171',
    green: '#4ade80',
    yellow: '#facc15',
    blue: '#60a5fa',
    magenta: '#c084fc',
    cyan: '#22d3ee',
    white: '#d4d4d8',
    brightBlack: '#71717a',
    brightRed: '#fca5a5',
    brightGreen: '#86efac',
    brightYellow: '#fde047',
    brightBlue: '#93c5fd',
    brightMagenta: '#d8b4fe',
    brightCyan: '#67e8f9',
    brightWhite: '#fafafa',
  },
  ui: {
    bg: '#18181b',
    bar: '#0f0f11',
    tabHover: '#26262b',
    fg: '#d4d4d8',
    muted: '#71717a',
    accent: '#60a5fa',
    danger: '#f87171',
    popup: '#202024',
    border: '#36363d',
    sel: '#2c3e57',
  },
};

const LIGHT: Theme = {
  term: {
    background: '#fafafa',
    foreground: '#27272a',
    cursor: '#27272a',
    cursorAccent: '#fafafa',
    selectionBackground: '#bfdbfe',
    black: '#27272a',
    red: '#c81e1e',
    green: '#15803d',
    yellow: '#a16207',
    blue: '#1d4ed8',
    magenta: '#9333ea',
    cyan: '#0e7490',
    white: '#a1a1aa',
    brightBlack: '#71717a',
    brightRed: '#dc2626',
    brightGreen: '#16a34a',
    brightYellow: '#ca8a04',
    brightBlue: '#2563eb',
    brightMagenta: '#a855f7',
    brightCyan: '#0891b2',
    brightWhite: '#52525b',
  },
  ui: {
    bg: '#fafafa',
    bar: '#e4e4e7',
    tabHover: '#d4d4d8',
    fg: '#27272a',
    muted: '#71717a',
    accent: '#2563eb',
    danger: '#dc2626',
    popup: '#ffffff',
    border: '#d4d4d8',
    sel: '#dbeafe',
  },
};

const CONTRAST: Theme = {
  term: {
    background: '#000000',
    foreground: '#ffffff',
    cursor: '#ffff00',
    cursorAccent: '#000000',
    selectionBackground: '#1e40af',
    black: '#000000',
    red: '#ff5555',
    green: '#55ff55',
    yellow: '#ffff55',
    blue: '#5599ff',
    magenta: '#ff55ff',
    cyan: '#55ffff',
    white: '#ffffff',
    brightBlack: '#a0a0a0',
    brightRed: '#ff8080',
    brightGreen: '#80ff80',
    brightYellow: '#ffff80',
    brightBlue: '#80b3ff',
    brightMagenta: '#ff80ff',
    brightCyan: '#80ffff',
    brightWhite: '#ffffff',
  },
  ui: {
    bg: '#000000',
    bar: '#000000',
    tabHover: '#1f1f1f',
    fg: '#ffffff',
    muted: '#c0c0c0',
    accent: '#ffff00',
    danger: '#ff5555',
    popup: '#0a0a0a',
    border: '#ffffff',
    sel: '#1e40af',
  },
};

export const BUILTIN_THEMES: Record<string, Theme> = { dark: DARK, light: LIGHT, contrast: CONTRAST };

function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

/**
 * The theme named in settings. A custom theme (settings.themes[name]) lists
 * xterm color keys (background, foreground, red, brightBlue, …) and may set
 * UI keys prefixed "ui." (ui.accent, ui.bar, …); anything missing comes
 * from the built-in dark or light theme, whichever matches its background.
 */
export function resolveTheme(s: Settings): Theme {
  const builtin = BUILTIN_THEMES[s.theme];
  if (builtin) return builtin;
  const custom = (s.themes as Record<string, Record<string, string>> | undefined)?.[s.theme];
  if (!custom) return DARK;
  const base = custom.background && luminance(custom.background) > 0.5 ? LIGHT : DARK;
  const term: ITheme = { ...base.term };
  const ui: UiColors = { ...base.ui };
  for (const [k, v] of Object.entries(custom)) {
    if (k.startsWith('ui.')) (ui as unknown as Record<string, string>)[k.slice(3)] = v;
    else (term as Record<string, string>)[k] = v;
  }
  if (custom.background && !custom['ui.bg']) ui.bg = custom.background;
  if (custom.foreground && !custom['ui.fg']) ui.fg = custom.foreground;
  return { term, ui };
}

/** Apply chrome colors as CSS variables. */
export function applyUiTheme(t: Theme) {
  const r = document.documentElement.style;
  r.setProperty('--bg', t.ui.bg);
  r.setProperty('--bar', t.ui.bar);
  r.setProperty('--tab-hover', t.ui.tabHover);
  r.setProperty('--fg', t.ui.fg);
  r.setProperty('--muted', t.ui.muted);
  r.setProperty('--accent', t.ui.accent);
  r.setProperty('--danger', t.ui.danger);
  r.setProperty('--popup', t.ui.popup);
  r.setProperty('--border', t.ui.border);
  r.setProperty('--sel', t.ui.sel);
  document.documentElement.style.colorScheme = luminance(t.ui.bg) > 0.5 ? 'light' : 'dark';
}

/** Where a settings change came from: startup, an edit of the file, or the settings window. */
export type Source = 'load' | 'file' | 'ui';
type Listener = (s: Settings, error: string, source: Source) => void;

/** Current settings; follows edits to the settings file. */
export class SettingsStore {
  current!: Settings;
  path = '';
  error = '';
  private listeners = new Set<Listener>();

  async load() {
    const info = await GetConfig();
    this.set(info, 'load');
    try {
      EventsOn('config', (info: main.ConfigInfo) => this.set(info, 'file'));
    } catch {
      /* no Wails runtime (plain browser) */
    }
  }

  private set(info: main.ConfigInfo, source: Source) {
    this.current = info.config;
    this.path = info.path || this.path;
    this.error = info.error;
    for (const l of this.listeners) l(this.current, this.error, source);
  }

  /** Settings saved by the settings window (already written to the file). */
  applySaved(info: main.ConfigInfo) {
    this.set(info, 'ui');
  }

  /** Replace settings in memory only (self-test). */
  override(patch: Partial<Settings>) {
    this.set({ config: { ...this.current, ...patch } as Settings, error: '', path: this.path } as main.ConfigInfo, 'ui');
  }

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  get theme() {
    return resolveTheme(this.current);
  }
}

export const settings = new SettingsStore();
