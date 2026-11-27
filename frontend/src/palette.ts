import { DeleteHistory, SearchHistory } from '../wailsjs/go/main/App';
import type { BlockInfo } from './integration';
import type { TermView } from './termView';

export type Scope = 'all' | 'tab';
type TimeRange = 'any' | 'today' | 'week';

interface Row {
  cmd: string;
  exit: number | null | undefined; // undefined = running
  cwd: string;
  shell: string;
  startedAt: number;
  durMs: number;
  id?: number; // history entry
  block?: number; // block index in the tab
}

export interface PaletteActions {
  /** Put text at the shell prompt (optionally run it). False if not at a prompt. */
  insert(v: TermView, text: string, run: boolean): boolean;
  copy(text: string): void;
  toast(msg: string): void;
}

const MAX_ROWS = 200;

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** Wrap every occurrence of each term in <mark> (case-insensitive). */
export function highlight(text: string, terms: string[]): string {
  if (!terms.length) return escapeHtml(text);
  const lower = text.toLowerCase();
  const marks = new Array<boolean>(text.length).fill(false);
  for (const t of terms) {
    const lt = t.toLowerCase();
    if (!lt) continue;
    for (let i = lower.indexOf(lt); i >= 0; i = lower.indexOf(lt, i + lt.length)) {
      for (let k = i; k < i + lt.length; k++) marks[k] = true;
    }
  }
  let out = '';
  let open = false;
  for (let i = 0; i < text.length; i++) {
    if (marks[i] && !open) {
      out += '<mark>';
      open = true;
    } else if (!marks[i] && open) {
      out += '</mark>';
      open = false;
    }
    out += escapeHtml(text[i]);
  }
  return open ? out + '</mark>' : out;
}

export function relTime(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function folder(cwd: string) {
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || cwd;
}

/**
 * History palette. "all": every command run in any tab/shell (SQLite FTS).
 * "tab": commands still in this tab's scrollback, with jump / copy output.
 */
export class Palette {
  private overlay: HTMLDivElement;
  private input: HTMLInputElement;
  private scopeBtns: Record<Scope, HTMLButtonElement>;
  private failedBtn: HTMLButtonElement;
  private cwdBtn: HTMLButtonElement;
  private timeBtn: HTMLButtonElement;
  private list: HTMLDivElement;
  private hint: HTMLDivElement;
  private view?: TermView;
  private scope: Scope = 'all';
  private time: TimeRange = 'any';
  private rows: Row[] = [];
  private sel = 0;
  private seq = 0;
  private timer = 0;

  constructor(private actions: PaletteActions) {
    this.overlay = document.createElement('div');
    this.overlay.className = 'palette-overlay';
    this.overlay.hidden = true;
    const box = document.createElement('div');
    box.className = 'palette';
    const top = document.createElement('div');
    top.className = 'palette-top';
    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.spellcheck = false;
    const btn = (text: string, title: string) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.title = title;
      b.tabIndex = -1;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      return b;
    };
    this.scopeBtns = { all: btn('全部历史', 'Tab 切换'), tab: btn('本标签', 'Tab 切换') };
    this.failedBtn = btn('仅失败', 'Alt+F');
    this.cwdBtn = btn('当前目录', 'Alt+D');
    this.timeBtn = btn('全部时间', 'Alt+T');
    const scopes = document.createElement('div');
    scopes.className = 'palette-scopes';
    scopes.append(this.scopeBtns.all, this.scopeBtns.tab);
    const filters = document.createElement('div');
    filters.className = 'palette-filters';
    filters.append(this.failedBtn, this.cwdBtn, this.timeBtn);
    top.append(scopes, this.input, filters);
    this.list = document.createElement('div');
    this.list.className = 'palette-list';
    this.hint = document.createElement('div');
    this.hint.className = 'palette-hint';
    box.append(top, this.list, this.hint);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.scopeBtns.all.onclick = () => this.setScope('all');
    this.scopeBtns.tab.onclick = () => this.setScope('tab');
    this.failedBtn.onclick = () => this.toggle(this.failedBtn);
    this.cwdBtn.onclick = () => this.toggle(this.cwdBtn);
    this.timeBtn.onclick = () => this.cycleTime();
    this.overlay.addEventListener('mousedown', (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.input.addEventListener('input', () => this.refresh());
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    this.list.addEventListener('mousedown', (e) => e.preventDefault());
    this.list.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest('.palette-row') as HTMLElement | null;
      if (!row) return;
      this.sel = Number(row.dataset.i);
      this.accept(false);
    });
  }

  get isOpen() {
    return !this.overlay.hidden;
  }

  open(v: TermView, scope: Scope, query = '') {
    this.view = v;
    this.input.value = query;
    this.overlay.hidden = false;
    this.cwdBtn.disabled = !v.integ.cwd;
    this.setScope(scope);
    this.input.focus();
    this.input.setSelectionRange(query.length, query.length);
  }

  close(refocus = true) {
    if (this.overlay.hidden) return;
    this.overlay.hidden = true;
    this.seq++;
    if (refocus) this.view?.term.focus();
  }

  /** Rows currently shown (self-test / diagnostics). */
  get shown(): readonly Row[] {
    return this.rows;
  }

  private setScope(s: Scope) {
    this.scope = s;
    this.scopeBtns.all.classList.toggle('on', s === 'all');
    this.scopeBtns.tab.classList.toggle('on', s === 'tab');
    this.input.placeholder = s === 'all' ? '搜索所有标签的命令历史' : '搜索本标签中的命令';
    this.hint.textContent =
      s === 'all'
        ? 'Enter 填入命令行 · Shift+Enter 执行 · Ctrl+C 复制 · Shift+Del 删除 · Tab 切换范围 · Esc 关闭'
        : 'Enter 跳转到该命令 · Ctrl+C 复制输出 · Ctrl+Shift+C 复制命令 · Tab 切换范围 · Esc 关闭';
    this.refresh(true);
  }

  private toggle(b: HTMLButtonElement) {
    if (b.disabled) return;
    b.classList.toggle('on');
    this.refresh(true);
  }

  private cycleTime() {
    this.time = this.time === 'any' ? 'today' : this.time === 'today' ? 'week' : 'any';
    this.timeBtn.textContent = { any: '全部时间', today: '今天', week: '最近 7 天' }[this.time];
    this.timeBtn.classList.toggle('on', this.time !== 'any');
    this.refresh(true);
  }

  private since(): number {
    if (this.time === 'today') {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    if (this.time === 'week') return Date.now() - 7 * 86400_000;
    return 0;
  }

  private terms() {
    return this.input.value.split(/\s+/).filter(Boolean);
  }

  private refresh(now = false) {
    clearTimeout(this.timer);
    if (this.scope === 'tab' || now) void this.load();
    else this.timer = window.setTimeout(() => void this.load(), 50);
  }

  private async load() {
    const v = this.view;
    if (!v) return;
    const seq = ++this.seq;
    const failedOnly = this.failedBtn.classList.contains('on');
    const cwd = this.cwdBtn.classList.contains('on') ? v.integ.cwd : '';
    const terms = this.terms();
    let rows: Row[];
    if (this.scope === 'all') {
      const res =
        (await SearchHistory({ text: this.input.value, cwd, failedOnly, since: this.since(), limit: MAX_ROWS }).catch(
          () => null,
        )) ?? [];
      if (seq !== this.seq) return; // a newer query is on its way
      rows = res.map((e) => ({
        cmd: e.command,
        exit: e.exitCode ?? null,
        cwd: e.cwd,
        shell: e.shell,
        startedAt: e.startedAt,
        durMs: e.durationMs,
        id: e.id,
      }));
    } else {
      const since = this.since();
      const lt = terms.map((t) => t.toLowerCase());
      rows = v.integ
        .listBlocks()
        .filter((b: BlockInfo) => {
          const c = b.cmd.toLowerCase();
          if (!lt.every((t) => c.includes(t))) return false;
          if (failedOnly && !(typeof b.exit === 'number' && b.exit !== 0)) return false;
          if (since && b.startedAt < since) return false;
          return true;
        })
        .reverse()
        .slice(0, MAX_ROWS)
        .map((b) => ({ cmd: b.cmd, exit: b.exit, cwd: '', shell: '', startedAt: b.startedAt, durMs: b.durMs, block: b.index }));
    }
    this.rows = rows;
    this.sel = 0;
    this.render(terms);
  }

  private render(terms: string[]) {
    if (!this.rows.length) {
      this.list.innerHTML = `<div class="palette-empty">${
        this.scope === 'tab' && !this.view?.integ.enabled
          ? '此 shell 没有集成，无法识别命令'
          : this.scope === 'all' && !this.input.value && !this.failedBtn.classList.contains('on') && this.time === 'any'
            ? '还没有记录到任何命令。在 PowerShell、cmd 或 Git Bash 标签里执行过的命令会出现在这里。'
            : '没有匹配的命令'
      }</div>`;
      return;
    }
    const now = Date.now();
    const html = this.rows.map((r, i) => {
      const badge =
        r.exit === undefined
          ? '<span class="badge run">运行中</span>'
          : r.exit === null
            ? ''
            : r.exit === 0
              ? '<span class="badge ok">✓</span>'
              : `<span class="badge fail">✗ ${r.exit}</span>`;
      const meta = [r.cwd ? escapeHtml(folder(r.cwd)) : '', relTime(r.startedAt, now)].filter(Boolean).join(' · ');
      return `<div class="palette-row${i === this.sel ? ' sel' : ''}" data-i="${i}" title="${escapeHtml(r.cwd)}">
        <span class="cmd">${highlight(r.cmd.replace(/\n/g, ' ⏎ '), terms)}</span>
        <span class="meta">${meta}</span>${badge}</div>`;
    });
    this.list.innerHTML = html.join('');
  }

  private move(d: number) {
    if (!this.rows.length) return;
    const old = this.list.children[this.sel] as HTMLElement | undefined;
    this.sel = Math.max(0, Math.min(this.rows.length - 1, this.sel + d));
    old?.classList.remove('sel');
    const cur = this.list.children[this.sel] as HTMLElement | undefined;
    cur?.classList.add('sel');
    cur?.scrollIntoView({ block: 'nearest' });
  }

  private accept(run: boolean) {
    const r = this.rows[this.sel];
    const v = this.view;
    if (!r || !v) return;
    if (this.scope === 'tab' && r.block !== undefined && !run) {
      this.close();
      v.integ.scrollToBlock(r.block);
      return;
    }
    this.close();
    if (!this.actions.insert(v, r.cmd, run)) {
      this.actions.copy(r.cmd);
      this.actions.toast('当前不在命令提示符，已复制到剪贴板');
    }
  }

  private onKey(e: KeyboardEvent) {
    e.stopPropagation();
    // Enter/arrows while a Chinese IME is composing belong to the IME.
    if (e.isComposing || e.keyCode === 229) return;
    const k = e.key;
    const done = () => e.preventDefault();
    if (k === 'Escape') return done(), this.close();
    if (k === 'ArrowDown' || (e.ctrlKey && k === 'n')) return done(), this.move(1);
    if (k === 'ArrowUp' || (e.ctrlKey && k === 'p')) return done(), this.move(-1);
    if (k === 'PageDown') return done(), this.move(10);
    if (k === 'PageUp') return done(), this.move(-10);
    if (k === 'Tab') return done(), this.setScope(this.scope === 'all' ? 'tab' : 'all');
    if (k === 'Enter') return done(), this.accept(e.shiftKey && this.scope === 'all');
    if (e.ctrlKey && k === 'r') return done(), this.move(1); // repeated Ctrl+R: next older
    if (e.altKey && /^[fdt]$/i.test(k)) {
      done();
      const key = k.toLowerCase();
      if (key === 'f') this.toggle(this.failedBtn);
      else if (key === 'd') this.toggle(this.cwdBtn);
      else this.cycleTime();
      return;
    }
    const r = this.rows[this.sel];
    if (e.ctrlKey && (k === 'c' || k === 'C') && r && this.input.selectionStart === this.input.selectionEnd) {
      done();
      if (this.scope === 'tab' && r.block !== undefined && !e.shiftKey) {
        const out = this.view?.integ.blockOutput(r.block) ?? '';
        this.actions.copy(out);
        this.actions.toast(`已复制输出（${out.split('\n').length} 行）`);
      } else {
        this.actions.copy(r.cmd);
        this.actions.toast('已复制命令');
      }
      return;
    }
    if (k === 'Delete' && this.scope === 'all' && r?.id !== undefined && (e.shiftKey || this.input.value === '' || e.ctrlKey)) {
      done();
      void DeleteHistory(r.id).then(() => this.load());
    }
  }
}
