import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import type { TermView } from './termView';

const HIGHLIGHT_LIMIT = 1000;

const DECORATIONS = {
  matchBackground: '#4d3d0f',
  matchBorder: '#a16207',
  matchOverviewRuler: '#facc15',
  activeMatchBackground: '#b45309',
  activeMatchBorder: '#fbbf24',
  activeMatchColorOverviewRuler: '#f97316',
};

const addons = new WeakMap<TermView, SearchAddon>();

/** The search addon is loaded lazily, the first time a tab is searched. */
function addonFor(v: TermView): SearchAddon {
  let a = addons.get(v);
  if (!a) {
    a = new SearchAddon({ highlightLimit: HIGHLIGHT_LIMIT });
    v.term.loadAddon(a);
    addons.set(v, a);
  }
  return a;
}

/**
 * Find-in-scrollback bar (Ctrl+Shift+F). Highlights every match, shows
 * "i/n", supports case / whole word / regex. Enter = next, Shift+Enter =
 * previous, Esc closes and returns focus to the terminal.
 */
export class SearchBar {
  readonly el: HTMLDivElement;
  private input: HTMLInputElement;
  private count: HTMLSpanElement;
  private toggles: Record<'caseSensitive' | 'wholeWord' | 'regex', HTMLButtonElement>;
  private view?: TermView;
  private sub?: { dispose(): void };
  private timer = 0;
  private lastResult = { index: -1, count: 0 };

  constructor(host: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'searchbar';
    this.el.hidden = true;
    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.placeholder = '在滚动区中查找';
    this.input.spellcheck = false;
    this.count = document.createElement('span');
    this.count.className = 'count';
    const mk = (text: string, title: string, cls = 'toggle') => {
      const b = document.createElement('button');
      b.className = cls;
      b.textContent = text;
      b.title = title;
      b.tabIndex = -1;
      return b;
    };
    this.toggles = {
      caseSensitive: mk('Aa', '区分大小写 (Alt+C)'),
      wholeWord: mk('ab', '全字匹配 (Alt+W)'),
      regex: mk('.*', '正则表达式 (Alt+R)'),
    };
    const prev = mk('↑', '上一个 (Shift+Enter)', 'nav');
    const next = mk('↓', '下一个 (Enter)', 'nav');
    const close = mk('×', '关闭 (Esc)', 'nav');
    this.el.append(this.input, ...Object.values(this.toggles), this.count, prev, next, close);
    host.appendChild(this.el);

    for (const [key, b] of Object.entries(this.toggles)) {
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => this.flip(key as keyof typeof this.toggles));
    }
    for (const b of [prev, next, close]) b.addEventListener('mousedown', (e) => e.preventDefault());
    prev.addEventListener('click', () => this.find(-1));
    next.addEventListener('click', () => this.find(1));
    close.addEventListener('click', () => this.close());
    this.input.addEventListener('input', () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.find(1, true), 80);
    });
    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        this.find(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'F3') {
        e.preventDefault();
        this.find(e.shiftKey ? -1 : 1);
      } else if (e.altKey && ['c', 'w', 'r'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        this.flip(({ c: 'caseSensitive', w: 'wholeWord', r: 'regex' } as const)[e.key.toLowerCase() as 'c' | 'w' | 'r']);
      }
    });
  }

  get isOpen() {
    return !this.el.hidden;
  }

  /** Open for a view; selected text (single line) becomes the query. */
  open(v: TermView) {
    this.attach(v);
    const sel = v.term.getSelection();
    if (sel && !sel.includes('\n') && sel.length < 200) this.input.value = sel;
    this.el.hidden = false;
    this.input.focus();
    this.input.select();
    if (this.input.value) this.find(1, true);
  }

  close() {
    if (this.el.hidden) return;
    this.el.hidden = true;
    if (this.view) {
      addons.get(this.view)?.clearDecorations();
      this.view.term.focus();
    }
  }

  /** The active tab changed while the bar is open: search there instead. */
  switchTo(v: TermView) {
    if (!this.isOpen || v === this.view) return;
    if (this.view) addons.get(this.view)?.clearDecorations();
    this.attach(v);
    if (this.input.value) this.find(1, true);
  }

  /** F3 / Shift+F3 from the terminal. */
  findFrom(v: TermView, dir: 1 | -1) {
    if (!this.input.value) return this.open(v);
    this.attach(v);
    if (this.el.hidden) this.el.hidden = false;
    this.find(dir);
  }

  get result() {
    return this.lastResult;
  }

  private attach(v: TermView) {
    if (this.view === v) return;
    this.sub?.dispose();
    this.view = v;
    this.sub = addonFor(v).onDidChangeResults(({ resultIndex, resultCount }) => {
      this.lastResult = { index: resultIndex, count: resultCount };
      this.renderCount();
    });
  }

  private flip(key: keyof typeof this.toggles) {
    this.toggles[key].classList.toggle('on');
    this.find(1, true);
  }

  private options(incremental: boolean): ISearchOptions {
    return {
      caseSensitive: this.toggles.caseSensitive.classList.contains('on'),
      wholeWord: this.toggles.wholeWord.classList.contains('on'),
      regex: this.toggles.regex.classList.contains('on'),
      incremental,
      decorations: DECORATIONS,
    };
  }

  private find(dir: 1 | -1, incremental = false) {
    if (!this.view) return;
    const a = addonFor(this.view);
    const q = this.input.value;
    this.input.classList.remove('invalid');
    if (!q) {
      a.clearDecorations();
      this.lastResult = { index: -1, count: 0 };
      this.renderCount();
      return;
    }
    const opts = this.options(incremental);
    if (opts.regex) {
      try {
        new RegExp(q);
      } catch {
        this.input.classList.add('invalid');
        a.clearDecorations();
        this.count.textContent = '正则无效';
        return;
      }
    }
    const found = dir > 0 ? a.findNext(q, opts) : a.findPrevious(q, opts);
    if (!found) {
      this.lastResult = { index: -1, count: 0 };
      this.renderCount();
    }
  }

  private renderCount() {
    const { index, count } = this.lastResult;
    let text: string;
    if (!this.input.value) text = '';
    else if (count === 0) text = '无结果';
    else if (count >= HIGHLIGHT_LIMIT) text = index >= 0 ? `${index + 1}/${HIGHLIGHT_LIMIT}+` : `${HIGHLIGHT_LIMIT}+`;
    else text = index >= 0 ? `${index + 1}/${count}` : `${count}`;
    this.count.textContent = text;
    this.el.classList.toggle('empty', !!this.input.value && count === 0);
  }
}
