import { renderShortcuts } from './shortcuts';
import { rendererStatus } from './webglPool';
import { GetLogDirs, ListFonts, OpenConfig, OpenLogDir, OpenPanicDir, ResetConfig, SaveConfig, SystemNotify, Uninstall, UninstallInfo } from '../wailsjs/go/main/App';
import { BUILTIN_THEMES, resolveTheme, settings, type Settings } from './settings';
import type { ShellInfo } from './tabs';

type Section = 'look' | 'terminal' | 'completion' | 'notify' | 'keys' | 'advanced';

const SECTIONS: [Section, string][] = [
  ['look', '外观'],
  ['terminal', '终端'],
  ['completion', '补全'],
  ['notify', '通知'],
  ['keys', '快捷键'],
  ['advanced', '高级'],
];

const THEME_NAMES: Record<string, string> = { dark: '深色', light: '浅色', contrast: '高对比' };

/** Fonts with Chinese glyphs, by (English) family name. */
const CJK = /yahei|hei|song|sun|kai|fang|dengxian|deng|sarasa|noto sans (cjk|sc)|source han|wenquanyi|微软|宋|黑|楷|仿|等线|更纱|思源/i;

/** Default fallbacks kept after the chosen fonts. */
const FALLBACK = ['Consolas', 'monospace'];

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

function parseStack(stack: string): string[] {
  return stack
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function quote(f: string) {
  return /^[a-z-]+$/i.test(f) && ['monospace', 'serif', 'sans-serif'].includes(f) ? f : `'${f}'`;
}

/** Monospace check: in a monospace font "iiiii" and "WWWWW" are equally wide.
 *  Fonts the WebView cannot load fall back to serif and fail the test. */
function isMonospace(ctx: CanvasRenderingContext2D, family: string): boolean {
  ctx.font = `20px '${family}', serif`;
  const a = ctx.measureText('iiiiiiii').width;
  const b = ctx.measureText('WWWWWWWW').width;
  const c = ctx.measureText('mmmmmmmm').width;
  return a > 0 && Math.abs(a - b) < 0.5 && Math.abs(a - c) < 0.5;
}

/**
 * The settings window (Ctrl+,). Every change is applied to open terminals
 * and saved to config.json right away; custom theme colors stay in the
 * JSON file ("高级" opens it).
 */
export class SettingsWindow {
  private overlay: HTMLDivElement;
  private body: HTMLDivElement;
  private nav: HTMLDivElement;
  private status: HTMLSpanElement;
  private forceBtn: HTMLButtonElement;
  private section: Section = 'look';
  private monoFonts: string[] = [];
  private cjkFonts: string[] = [];
  private fontsLoaded = false;
  private saveTimer = 0;
  private pending: Partial<Settings> | null = null;

  constructor(
    private shells: ShellInfo[],
    private conptyInfo: string,
  ) {
    this.overlay = h('div', 'settings-overlay');
    this.overlay.hidden = true;
    const box = h('div', 'settings');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '设置');
    const head = h('div', 'settings-head');
    head.append(h('div', 'settings-title', '设置'));
    const close = h('button', 'settings-close', '×');
    close.title = '关闭 (Esc)';
    close.onclick = () => this.close();
    head.append(close);
    this.nav = h('div', 'settings-nav');
    for (const [id, label] of SECTIONS) {
      const b = h('button', '', label);
      b.dataset.id = id;
      b.onclick = () => this.show(id);
      this.nav.append(b);
    }
    this.body = h('div', 'settings-body');
    const foot = h('div', 'settings-foot');
    this.status = h('span', 'settings-status', '修改会立即生效并自动保存');
    this.forceBtn = h('button', 'danger', '仍然保存（覆盖文件）');
    this.forceBtn.hidden = true;
    this.forceBtn.onclick = () => void this.flush(true);
    foot.append(this.status, this.forceBtn);
    const main = h('div', 'settings-main');
    main.append(this.nav, this.body);
    box.append(head, main, foot);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener('mousedown', (e) => {
      if (e.target === this.overlay) this.close();
    });
    // Keys typed here must not reach terminal shortcuts.
    this.overlay.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
    // A change made in the JSON file while the window is open: show it.
    settings.onChange((_, __, source) => {
      if (source === 'file' && this.isOpen) this.render();
    });
  }

  get isOpen() {
    return !this.overlay.hidden;
  }

  open(section?: Section) {
    this.overlay.hidden = false;
    this.show(section ?? this.section);
    if (!this.fontsLoaded) void this.loadFonts();
    (this.nav.querySelector('button.on') as HTMLButtonElement | null)?.focus();
  }

  close() {
    if (this.overlay.hidden) return;
    void this.flush(false);
    this.overlay.hidden = true;
    document.dispatchEvent(new CustomEvent('wterm:settings-closed'));
  }

  private show(s: Section) {
    this.section = s;
    for (const b of this.nav.querySelectorAll('button')) b.classList.toggle('on', b.dataset.id === s);
    this.render();
  }

  private async loadFonts() {
    let all: string[] = [];
    try {
      all = (await ListFonts()) ?? [];
    } catch {
      all = [];
    }
    const ctx = document.createElement('canvas').getContext('2d')!;
    this.monoFonts = all.filter((f) => isMonospace(ctx, f));
    this.cjkFonts = all.filter((f) => CJK.test(f));
    this.fontsLoaded = true;
    if (this.isOpen && this.section === 'look') this.render();
  }

  // ---- saving ---------------------------------------------------------------

  /** Queue a change; text-like inputs debounce, toggles save at once. */
  private change(patch: Partial<Settings>, debounce = false) {
    this.pending = { ...(this.pending ?? {}), ...patch };
    clearTimeout(this.saveTimer);
    if (debounce) this.saveTimer = window.setTimeout(() => void this.flush(false), 350);
    else void this.flush(false);
  }

  private async flush(force: boolean) {
    clearTimeout(this.saveTimer);
    const patch = this.pending;
    if (!patch && !force) return;
    this.pending = null;
    const next = { ...settings.current, ...(patch ?? {}) } as Settings;
    try {
      const info = await SaveConfig(next, force);
      settings.applySaved(info);
      this.forceBtn.hidden = true;
      this.status.classList.remove('error');
      this.status.textContent = '已保存 ✓';
      // Clamped values (e.g. font size 200) come back corrected.
      if (this.isOpen) this.render();
    } catch (e) {
      this.pending = { ...(patch ?? {}), ...(this.pending ?? {}) };
      this.status.classList.add('error');
      this.status.textContent = String(e);
      this.forceBtn.hidden = false;
    }
  }

  // ---- controls -------------------------------------------------------------

  private row(label: string, hint: string, control: HTMLElement): HTMLDivElement {
    const r = h('div', 'set-row');
    const text = h('div', 'set-label');
    text.append(h('div', 'set-name', label));
    if (hint) text.append(h('div', 'set-hint', hint));
    r.append(text, control);
    return r;
  }

  private toggle(value: boolean, onChange: (v: boolean) => void): HTMLLabelElement {
    const l = h('label', 'switch');
    const i = h('input');
    i.type = 'checkbox';
    i.checked = value;
    i.onchange = () => onChange(i.checked);
    l.append(i, h('span', 'slider'));
    return l;
  }

  private select(options: [string, string][], value: string, onChange: (v: string) => void): HTMLSelectElement {
    const s = h('select');
    for (const [v, label] of options) {
      const o = h('option', '', label);
      o.value = v;
      s.append(o);
    }
    if (!options.some(([v]) => v === value)) {
      const o = h('option', '', value || '（未设置）');
      o.value = value;
      s.prepend(o);
    }
    s.value = value;
    s.onchange = () => onChange(s.value);
    return s;
  }

  private segmented(options: [string, string][], value: string, onChange: (v: string) => void): HTMLDivElement {
    const g = h('div', 'segmented');
    for (const [v, label] of options) {
      const b = h('button', v === value ? 'on' : '', label);
      b.onclick = () => {
        for (const x of g.children) x.classList.remove('on');
        b.classList.add('on');
        onChange(v);
      };
      g.append(b);
    }
    return g;
  }

  private number(value: number, min: number, max: number, step: number, onChange: (v: number) => void, unit = '') {
    const w = h('div', 'stepper');
    const minus = h('button', '', '−');
    const i = h('input');
    i.type = 'number';
    i.min = String(min);
    i.max = String(max);
    i.step = String(step);
    i.value = String(value);
    const plus = h('button', '', '+');
    const commit = (v: number, debounce: boolean) => {
      if (Number.isNaN(v)) return;
      v = Math.max(min, Math.min(max, Math.round(v / step) * step));
      i.value = String(+v.toFixed(2));
      onChange(+v.toFixed(2));
      if (!debounce) void this.flush(false);
    };
    minus.onclick = () => commit(Number(i.value) - step, false);
    plus.onclick = () => commit(Number(i.value) + step, false);
    i.oninput = () => {
      const v = Number(i.value);
      if (!Number.isNaN(v) && v >= min && v <= max) commit(v, true);
    };
    i.onchange = () => commit(Number(i.value), false);
    w.append(minus, i, plus);
    if (unit) w.append(h('span', 'unit', unit));
    return w;
  }

  // ---- sections -------------------------------------------------------------

  private render() {
    const s = settings.current;
    const b = this.body;
    b.replaceChildren();
    const title = SECTIONS.find(([id]) => id === this.section)![1];
    b.append(h('h2', '', title));
    switch (this.section) {
      case 'look':
        this.renderLook(s);
        break;
      case 'terminal':
        this.renderTerminal(s);
        break;
      case 'completion':
        b.append(
          this.row('补全列表', '按 Ctrl+Space 列出子命令、参数、路径等；↑↓ 选择，Tab 接受', this.toggle(s.completion.enabled, (v) => this.change({ completion: { ...settings.current.completion, enabled: v } }))),
          this.row('输入时自动弹出列表', '关闭时只在按 Ctrl+Space 时出现，↑↓ 始终用来翻 shell 历史命令', this.toggle(s.completion.autoPopup, (v) => this.change({ completion: { ...settings.current.completion, autoPopup: v } }))),
          this.row('灰色历史预测', '根据历史命令在光标后显示灰字；→ 接受全部，Ctrl+→ 接受一个词', this.toggle(s.completion.ghost, (v) => this.change({ completion: { ...settings.current.completion, ghost: v } }))),
        );
        break;
      case 'notify':
        b.append(
          this.row('程序通知', '程序发出的提醒（如 Claude Code 等待你的输入），通过 OSC 9 / OSC 777', this.toggle(s.notifications.osc, (v) => this.change({ notifications: { ...settings.current.notifications, osc: v } }))),
          this.row('响铃', '后台标签里的程序响铃时提醒', this.toggle(s.notifications.bell, (v) => this.change({ notifications: { ...settings.current.notifications, bell: v } }))),
          this.row('长命令完成提醒', '你在看别处时，运行超过这么久的命令结束会提醒；0 表示关闭', this.number(s.notifications.longCommandSeconds, 0, 3600, 1, (v) => this.change({ notifications: { ...settings.current.notifications, longCommandSeconds: v } }, true), '秒')),
          this.row('Windows 系统通知', 'WTerm 不在前台时，在屏幕右下角弹出通知（也保留在通知中心）；点击回到对应窗格', this.toggle(s.notifications.system, (v) => this.change({ notifications: { ...settings.current.notifications, system: v } }))),
          this.row('任务栏闪烁', '窗口在后台时闪烁任务栏按钮', this.toggle(s.notifications.flashTaskbar, (v) => this.change({ notifications: { ...settings.current.notifications, flashTaskbar: v } }))),
        );
        {
          // Test button: shows a real notification right away.
          const btn = h('button', 'set-button', '发送测试通知');
          const result = h('span', 'set-hint');
          btn.onclick = async () => {
            result.textContent = '发送中…';
            try {
              await SystemNotify('WTerm', '这是一条测试通知。看到它说明 Windows 系统通知工作正常。', 0);
              result.textContent = '已发送，请看屏幕右下角（或通知中心）';
            } catch (e) {
              result.textContent = `发送失败：${e}`;
            }
          };
          const wrap = h('div', 'set-inline');
          wrap.append(result, btn);
          b.append(this.row('测试', '立即弹出一条 Windows 通知，检查是否被系统设置或“专注助手”拦截', wrap));
        }
        {
          // When exactly do notifications appear (answers "why nothing happened").
          const help = h('div', 'set-help');
          help.innerHTML = `
            <div class="set-name">什么时候会通知</div>
            <ul>
              <li>只在你<b>没在看那个窗格</b>时提醒：WTerm 不在前台（切到了别的程序或最小化）时用 Windows 系统通知；WTerm 在前台但那个标签在后台时，用窗口内的小提示。</li>
              <li>触发条件三选一：① 程序发出通知（OSC 9 / OSC 777）；② 程序响铃；③ 一条命令运行超过上面设定的秒数后结束。</li>
              <li><b>Claude Code 默认不会发通知</b>。在 Claude Code 里输入 <code>/config</code>，把通知方式（Notifications）设为 <b>Terminal Bell</b> 或 <b>iTerm2</b>，它等待你输入、或完成一次回答时就会提醒。Claude Code 本身一直在运行，不会触发“长命令结束”。</li>
              <li>同一个窗格 8 秒内最多一条系统通知；Windows 的“专注助手 / 勿扰”开启时系统通知会被静音（仍在通知中心里）。</li>
            </ul>`;
          b.append(help);
        }
        break;
      case 'keys': {
        const list = document.createElement('div');
        list.className = 'shortcuts-list embedded';
        renderShortcuts(list);
        this.body.append(list);
        break;
      }
      case 'advanced':
        this.renderAdvanced();
        break;
    }
  }

  private renderLook(s: Settings) {
    const b = this.body;
    // Theme cards with a color strip.
    const names = [...Object.keys(BUILTIN_THEMES), ...Object.keys((s.themes as Record<string, unknown>) ?? {})];
    const cards = h('div', 'theme-cards');
    for (const name of names) {
      const t = resolveTheme({ ...s, theme: name } as Settings);
      const card = h('button', 'theme-card' + (name === s.theme ? ' on' : ''));
      const sample = h('div', 'theme-sample');
      sample.style.background = String(t.term.background);
      for (const c of ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'] as const) {
        const dot = h('span');
        dot.style.background = String(t.term[c]);
        sample.append(dot);
      }
      const fg = h('div', 'theme-fg', 'Aa');
      fg.style.color = String(t.term.foreground);
      sample.prepend(fg);
      card.append(sample, h('div', 'theme-name', THEME_NAMES[name] ?? name));
      card.onclick = () => {
        this.change({ theme: name });
      };
      cards.append(card);
    }
    b.append(this.row('主题', '自定义主题的颜色在 JSON 文件的 "themes" 里定义（见“高级”）', cards));

    // Fonts: a monospace font for code, a Chinese font for CJK text.
    const stack = parseStack(s.fontFamily);
    const mono = stack[0] ?? 'Consolas';
    const cjk = stack.find((f) => CJK.test(f)) ?? '';
    const setFonts = (m: string, c: string) => {
      const list = [m, c, ...FALLBACK].filter((f, i, a) => f && a.indexOf(f) === i);
      this.change({ fontFamily: list.map(quote).join(', ') });
    };
    const monoOpts: [string, string][] = (this.fontsLoaded ? this.monoFonts : [mono]).map((f) => [f, f]);
    const monoSel = this.select(monoOpts, mono, (v) => setFonts(v, cjk));
    if (!this.fontsLoaded) monoSel.disabled = true;
    monoSel.style.fontFamily = `'${mono}', monospace`;
    const cjkOpts: [string, string][] = [['', '（不指定）'], ...(this.fontsLoaded ? this.cjkFonts : cjk ? [cjk] : []).map((f): [string, string] => [f, f])];
    const cjkSel = this.select(cjkOpts, cjk, (v) => setFonts(mono, v));
    if (!this.fontsLoaded) cjkSel.disabled = true;
    b.append(
      this.row('等宽字体', this.fontsLoaded ? `本机已安装的等宽字体（${this.monoFonts.length} 个）` : '正在读取已安装的字体…', monoSel),
      this.row('中文字体', '中文字符使用的字体', cjkSel),
      this.row('字号', 'Ctrl+= / Ctrl+- 可临时缩放', this.number(s.fontSize, 6, 48, 1, (v) => this.change({ fontSize: v }, true), 'px')),
      this.row('行高', '', this.number(s.lineHeight, 0.8, 2.5, 0.05, (v) => this.change({ lineHeight: v }, true))),
      this.row('光标样式', '', this.segmented([['bar', '竖线'], ['block', '方块'], ['underline', '下划线']], s.cursorStyle, (v) => this.change({ cursorStyle: v }))),
      this.row('光标闪烁', '', this.toggle(s.cursorBlink, (v) => this.change({ cursorBlink: v }))),
    );

    // Live preview in the chosen font and theme.
    const t = resolveTheme(s);
    const pv = h('div', 'font-preview');
    pv.style.fontFamily = s.fontFamily;
    pv.style.fontSize = `${s.fontSize}px`;
    pv.style.lineHeight = String(s.lineHeight);
    pv.style.background = String(t.term.background);
    pv.style.color = String(t.term.foreground);
    const line = (parts: [string, string?][]) => {
      const d = h('div');
      for (const [text, color] of parts) {
        const sp = h('span', '', text);
        if (color) sp.style.color = color;
        d.append(sp);
      }
      pv.append(d);
    };
    line([['PS C:\\Users\\me> '], ['git', String(t.term.yellow)], [' status --short']]);
    line([[' M ', String(t.term.red)], ['src/main.ts']]);
    line([['?? ', String(t.term.green)], ['文档/说明.md  中文与 English 混排 0Oo 1lI']]);
    line([['PS C:\\Users\\me> '], ['▏', String(t.term.cursor)]]);
    b.append(pv);
  }

  private renderTerminal(s: Settings) {
    const shellOpts: [string, string][] = [['', `自动（${this.shells[0]?.name ?? ''}）`], ...this.shells.map((x): [string, string] => [x.id, x.name])];
    this.body.append(
      this.row('默认 shell', '新标签使用的 shell；也决定预先启动哪个 shell（重启后生效）', this.select(shellOpts, s.defaultShell, (v) => this.change({ defaultShell: v }))),
      this.row('回滚行数', '每个终端保留的历史行数，越大越占内存', this.number(s.scrollback, 100, 200000, 1000, (v) => this.change({ scrollback: v }, true), '行')),
      this.row('选中即复制', '用鼠标选中文字后自动复制', this.toggle(s.copyOnSelect, (v) => this.change({ copyOnSelect: v }))),
      this.row('多行粘贴确认', '在命令提示符下粘贴多行时先确认（每行都会立即执行）', this.toggle(s.pasteWarning, (v) => this.change({ pasteWarning: v }))),
      this.row(
        '渲染方式',
        `当前：${rendererStatus}。虚拟机、远程桌面等没有真显卡的环境里 WebGL 由 CPU 模拟，非常耗 CPU（尤其是 Claude Code 这类 AI 工具），"自动"会在这时改用 DOM`,
        this.select([['auto', '自动（推荐）'], ['webgl', 'WebGL（显卡加速）'], ['dom', 'DOM（省 CPU，适合虚拟机）']], s.renderer, (v) => this.change({ renderer: v })),
      ),
      this.row(
        '内存回收',
        '"自动"会把空闲 shell、后台标签页，以及 WTerm 在后台时的界面进程的内存交还给 Windows（前台正在用的 AI 工具不回收，避免拖动窗口时卡顿）；"关闭"则从不回收，任务管理器里的内存数字会更高',
        this.select([['auto', '自动（推荐）'], ['off', '关闭']], s.memoryTrim, (v) => this.change({ memoryTrim: v })),
      ),
      this.row(
        'ConPTY',
        `当前：${this.conptyInfo}。更改后需重启 WTerm`,
        this.select([['bundled', '内置新版（推荐）'], ['system', 'Windows 自带']], s.conpty, (v) => this.change({ conpty: v })),
      ),
    );
  }

  private renderAdvanced() {
    const b = this.body;
    const path = h('code', 'set-path', settings.path);
    b.append(this.row('设置文件', '所有设置都保存在这个 JSON 文件里', path));
    const open = h('button', 'set-button', '用编辑器打开 JSON');
    open.onclick = () => OpenConfig().catch((e) => (this.status.textContent = String(e)));
    b.append(this.row('自定义主题', '在 JSON 的 "themes" 里添加配色，之后可在“外观”里选择', open));
    const reset = h('button', 'set-button danger', '恢复默认设置');
    reset.onclick = async () => {
      if (!confirm('把所有设置恢复为默认值？（自定义主题也会被清除）')) return;
      this.pending = null;
      const info = await ResetConfig().catch((e) => {
        this.status.textContent = String(e);
        return null;
      });
      if (info) {
        settings.applySaved(info);
        this.status.textContent = '已恢复默认设置 ✓';
        this.render();
      }
    };
    b.append(this.row('恢复默认', '', reset));

    // Logs: runtime log (rotated daily / at 10 MB, archived as .gz) and panic reports.
    const s = settings.current;
    b.append(
      this.row(
        '日志级别',
        '运行日志记录的最低级别；日志按天或每满 10 MB 轮转，旧日志压缩到 archive 目录，保留 30 天',
        this.select([['info', '信息（info）'], ['warn', '警告（warn）'], ['error', '错误（error）']], s.logLevel, (v) => this.change({ logLevel: v })),
      ),
    );
    const logPath = h('code', 'set-path', '');
    const openLog = h('button', 'set-button', '打开日志目录');
    openLog.onclick = () => OpenLogDir().catch((e) => (this.status.textContent = String(e)));
    const logBox = h('div', 'set-inline');
    logBox.append(openLog, logPath);
    b.append(this.row('运行日志', 'wterm.log 是当前日志，archive 里是压缩归档', logBox));
    const panicPath = h('code', 'set-path', '');
    const openPanic = h('button', 'set-button', '打开 panic 目录');
    openPanic.onclick = () => OpenPanicDir().catch((e) => (this.status.textContent = String(e)));
    const panicBox = h('div', 'set-inline');
    panicBox.append(openPanic, panicPath);
    b.append(this.row('panic 日志', 'WTerm 崩溃时的错误报告（含所有 goroutine 的调用栈），保留最近 50 份', panicBox));
    void GetLogDirs()
      .then((d) => {
        logPath.textContent = logPath.title = d.log;
        panicPath.textContent = panicPath.title = d.panic;
      })
      .catch(() => undefined);

    // Uninstall: list what goes, then a detached cleanup runs after WTerm quits.
    const un = h('button', 'set-button danger', '卸载…');
    const panel = h('div', 'uninstall-panel');
    panel.hidden = true;
    un.onclick = async () => {
      if (!panel.hidden) {
        panel.hidden = true;
        return;
      }
      panel.replaceChildren(h('div', 'set-hint', '正在统计…'));
      panel.hidden = false;
      const plan = await UninstallInfo().catch((e) => {
        panel.replaceChildren(h('div', 'set-hint', String(e)));
        return null;
      });
      if (plan) this.renderUninstall(panel, plan);
    };
    b.append(this.row('卸载 WTerm', '删除 WTerm 留在这台电脑上的设置、历史、缓存和通知注册，然后退出', un), panel);
  }

  private renderUninstall(panel: HTMLElement, plan: Awaited<ReturnType<typeof UninstallInfo>>) {
    const fmt = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
    const check = (label: string, on: boolean) => {
      const l = h('label', 'uninstall-opt');
      const c = document.createElement('input');
      c.type = 'checkbox';
      c.checked = on;
      l.append(c, document.createTextNode(' ' + label));
      return { l, c };
    };
    const keep = check('保留设置和命令历史（以后重新使用 WTerm 时还在）', false);
    const exe = check('同时删除程序文件', !plan.test);
    const list = h('ul', 'uninstall-list');
    const draw = () => {
      list.replaceChildren();
      for (const it of plan.items ?? []) {
        if (!it.exists || (keep.c.checked && it.user)) continue;
        const li = h('li');
        li.append(h('span', 'uninstall-label', it.label), h('code', 'set-path', it.path), h('span', 'uninstall-size', it.key ? '' : fmt(it.bytes)));
        list.append(li);
      }
      if (exe.c.checked) {
        const li = h('li');
        li.append(h('span', 'uninstall-label', '程序文件'), h('code', 'set-path', plan.exe));
        list.append(li);
      }
    };
    keep.c.onchange = draw;
    exe.c.onchange = draw;
    draw();
    const go = h('button', 'set-button danger', '卸载并退出') as HTMLButtonElement;
    const cancel = h('button', 'set-button', '取消');
    cancel.onclick = () => (panel.hidden = true);
    const msg = h('div', 'set-hint');
    if (plan.others > 0) {
      msg.textContent = `还有 ${plan.others} 个 WTerm 窗口在运行，请先关闭它们。`;
      go.disabled = true;
    } else {
      msg.textContent = '删除后无法恢复。WTerm 会立即退出，清理在几秒内完成。';
    }
    go.onclick = async () => {
      go.disabled = true;
      msg.textContent = '正在卸载，WTerm 即将退出…';
      await Uninstall(keep.c.checked, exe.c.checked).catch((e) => {
        msg.textContent = String(e);
        go.disabled = false;
      });
    };
    const actions = h('div', 'uninstall-actions');
    actions.append(go, cancel);
    panel.replaceChildren(h('div', 'uninstall-title', '将删除：'), list, keep.l, exe.l, msg, actions);
  }
}
