import { Attention, CreateSession, CloseSession, LogTuiEdit, OpenConfig, SystemNotify } from '../wailsjs/go/main/App';
import { ClipboardGetText, ClipboardSetText } from '../wailsjs/runtime/runtime';
import { TermView, type ViewEnv } from './termView';
import type { Transport } from './transport';
import { WebglPool, type RendererMode } from './webglPool';
import { BackgroundWriter } from './bgWriter';
import type { StatusBar } from './statusbar';
import { SearchBar } from './searchBar';
import { Palette } from './palette';
import { Completer } from './completer';
import { settings } from './settings';
import { ContextMenu, SelectionMenu, type MenuItem } from './menus';
import { deleteSelectionInTui, describeCursor, programOwnsInput, tuiLog, tuiSelectionPlausible } from './tuiEdit';

export interface ShellInfo {
  id: string;
  name: string;
  kind: string; // "powershell" | "cmd" | "bash" | "" (no integration)
}

const MAX_AWAKE_VIEWS = 20;

// ---- pane tree ----------------------------------------------------------

interface Leaf {
  kind: 'leaf';
  view: TermView;
  shell: ShellInfo;
  el: HTMLDivElement;
  parent?: Split;
}

interface Split {
  kind: 'split';
  dir: 'row' | 'col'; // row: side by side, col: stacked
  a: Node;
  b: Node;
  ratio: number; // share of a
  el: HTMLDivElement;
  parent?: Split;
}

type Node = Leaf | Split;

export type Zone = 'left' | 'right' | 'top' | 'bottom';

type DragSource = { kind: 'tab'; tab: Tab } | { kind: 'pane'; leaf: Leaf };

/**
 * Mouse drag of a tab header or a pane handle.
 * - over the tab strip: reorder the tab / detach the pane into a new tab;
 * - over a pane of the active tab: dock beside it (left/right/top/bottom).
 * Esc cancels. A plain click (no movement) does nothing special.
 */
class DragController {
  private src?: DragSource;
  private startX = 0;
  private startY = 0;
  private active = false;
  private ghost: HTMLDivElement;
  private marker: HTMLDivElement;
  private overlay: HTMLDivElement;
  private target?: { kind: 'strip'; index: number } | { kind: 'pane'; leaf: Leaf; zone: Zone };

  constructor(
    private tm: TabManager,
    private tabsEl: HTMLElement,
  ) {
    this.ghost = document.createElement('div');
    this.ghost.className = 'drag-ghost';
    this.marker = document.createElement('div');
    this.marker.className = 'tab-drop-marker';
    this.overlay = document.createElement('div');
    this.overlay.className = 'pane-drop-overlay';
    document.body.append(this.ghost, this.marker, this.overlay);
    this.hideAll();
  }

  /**
   * threshold: pixels to move before a drag starts (0 for pane handles).
   * onClick runs when the button is released without dragging.
   */
  begin(ev: MouseEvent, src: DragSource, threshold = 6, onClick?: () => void) {
    this.src = src;
    this.startX = ev.clientX;
    this.startY = ev.clientY;
    this.active = false;
    const move = (e: MouseEvent) => this.move(e, threshold);
    const up = (e: MouseEvent) => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      document.removeEventListener('keydown', key, true);
      const dragged = this.active;
      if (dragged) this.drop(e);
      this.end();
      if (!dragged && !cancelled) onClick?.();
    };
    let cancelled = false;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.target = undefined;
        cancelled = true;
        up(new MouseEvent('mouseup'));
      }
    };
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
    document.addEventListener('keydown', key, true);
  }

  private move(e: MouseEvent, threshold: number) {
    if (!this.src) return;
    if (!this.active) {
      if (Math.hypot(e.clientX - this.startX, e.clientY - this.startY) < Math.max(threshold, 1)) return;
      this.active = true;
      document.body.classList.add('dragging');
      this.ghost.textContent =
        this.src.kind === 'tab' ? (this.src.tab.label.textContent ?? '') : `${this.src.leaf.view.shellName} 窗格`;
      this.ghost.hidden = false;
    }
    e.preventDefault();
    this.ghost.style.left = `${e.clientX + 12}px`;
    this.ghost.style.top = `${e.clientY + 10}px`;
    this.target = this.findTarget(e.clientX, e.clientY);
    this.showTarget();
  }

  private findTarget(x: number, y: number): typeof this.target {
    const strip = this.tabsEl.getBoundingClientRect();
    if (y >= strip.top && y <= strip.bottom + 4) {
      let index = this.tm.tabs.length;
      for (let i = 0; i < this.tm.tabs.length; i++) {
        const r = this.tm.tabs[i].el.getBoundingClientRect();
        if (x < r.left + r.width / 2) {
          index = i;
          break;
        }
      }
      // A single-pane tab has nothing to detach.
      if (this.src?.kind === 'pane' && this.tm.active && this.tm.active.leaves().length < 2) return undefined;
      return { kind: 'strip', index };
    }
    const leaf = this.tm.leafAt(x, y);
    if (!leaf) return undefined;
    if (this.src?.kind === 'tab' && this.src.tab === this.tm.active) return undefined; // into itself
    if (this.src?.kind === 'pane' && this.src.leaf === leaf) return undefined;
    const r = leaf.el.getBoundingClientRect();
    const dl = (x - r.left) / r.width;
    const dr = (r.right - x) / r.width;
    const dt = (y - r.top) / r.height;
    const db = (r.bottom - y) / r.height;
    const m = Math.min(dl, dr, dt, db);
    const zone: Zone = m === dl ? 'left' : m === dr ? 'right' : m === dt ? 'top' : 'bottom';
    return { kind: 'pane', leaf, zone };
  }

  private showTarget() {
    const t = this.target;
    this.marker.hidden = true;
    this.overlay.hidden = true;
    if (!t) return;
    if (t.kind === 'strip') {
      const tabs = this.tm.tabs;
      const strip = this.tabsEl.getBoundingClientRect();
      const x = t.index < tabs.length ? tabs[t.index].el.getBoundingClientRect().left : (tabs[tabs.length - 1]?.el.getBoundingClientRect().right ?? strip.left);
      Object.assign(this.marker.style, { left: `${x - 1}px`, top: `${strip.top + 4}px`, height: `${strip.height - 8}px` });
      this.marker.hidden = false;
      return;
    }
    const r = t.leaf.el.getBoundingClientRect();
    const half = { left: [r.left, r.top, r.width / 2, r.height], right: [r.left + r.width / 2, r.top, r.width / 2, r.height], top: [r.left, r.top, r.width, r.height / 2], bottom: [r.left, r.top + r.height / 2, r.width, r.height / 2] }[t.zone];
    Object.assign(this.overlay.style, { left: `${half[0]}px`, top: `${half[1]}px`, width: `${half[2]}px`, height: `${half[3]}px` });
    this.overlay.hidden = false;
  }

  private drop(_e: MouseEvent) {
    const t = this.target;
    const s = this.src;
    if (!t || !s) return;
    if (t.kind === 'strip') {
      if (s.kind === 'tab') this.tm.moveTab(s.tab, t.index);
      else this.tm.paneToNewTab(s.leaf, t.index);
    } else if (s.kind === 'tab') {
      this.tm.mergeTabInto(s.tab, t.leaf, t.zone);
    } else {
      this.tm.movePane(s.leaf, t.leaf, t.zone);
    }
  }

  private end() {
    this.src = undefined;
    this.target = undefined;
    this.active = false;
    document.body.classList.remove('dragging');
    this.hideAll();
  }

  private hideAll() {
    this.ghost.hidden = true;
    this.marker.hidden = true;
    this.overlay.hidden = true;
  }
}

/** A tab: its header in the tab strip and a tree of terminal panes. */
export class Tab {
  readonly el: HTMLDivElement;
  readonly label: HTMLSpanElement;
  readonly progressEl: HTMLDivElement;
  readonly body: HTMLDivElement;
  root!: Node;
  focused!: TermView;
  activity = false;

  constructor(public shell: ShellInfo) {
    this.el = document.createElement('div');
    this.el.className = 'tab';
    this.label = document.createElement('span');
    this.label.className = 'label';
    this.progressEl = document.createElement('div');
    this.progressEl.className = 'tab-progress';
    this.body = document.createElement('div');
    this.body.className = 'tab-body';
  }

  /** The focused pane's terminal (single-pane tabs: the terminal). */
  get view(): TermView {
    return this.focused;
  }

  leaves(n: Node = this.root, out: Leaf[] = []): Leaf[] {
    if (n.kind === 'leaf') out.push(n);
    else {
      this.leaves(n.a, out);
      this.leaves(n.b, out);
    }
    return out;
  }

  views(): TermView[] {
    return this.leaves().map((l) => l.view);
  }

  leafOf(v: TermView): Leaf | undefined {
    return this.leaves().find((l) => l.view === v);
  }
}

function sizeNode(n: Node, share: number) {
  n.el.style.flex = `${share} 1 0`;
}

// ---- manager --------------------------------------------------------------

export class TabManager {
  tabs: Tab[] = [];
  active?: Tab;
  private pool = new WebglPool(8);
  private fontDelta = 0; // Ctrl+= / Ctrl+- zoom on top of settings.fontSize
  private env: ViewEnv;
  private windowFocused = document.hasFocus();
  readonly search: SearchBar;
  readonly palette: Palette;
  readonly drag: DragController;
  readonly selectionMenu = new SelectionMenu();
  readonly contextMenu = new ContextMenu();
  /** Opens the settings window (set by main). */
  openSettings: () => void = () => void OpenConfig();
  /** Opens the shortcut reference (set by main). */
  openShortcuts: () => void = () => undefined;

  constructor(
    private transport: Transport,
    private shells: ShellInfo[],
    buildNumber: number,
    private tabsEl: HTMLElement,
    private termsEl: HTMLElement,
    private status: StatusBar,
  ) {
    this.env = {
      transport,
      pool: this.pool,
      buildNumber,
      fontSize: () => Math.max(6, Math.min(48, settings.current.fontSize + this.fontDelta)),
      onKey: (ev, v) => this.onKey(ev, v),
      onTitle: (v) => this.refresh(v),
      onActivity: (v) => this.markActivity(v),
      onExit: (v, code) => this.onExit(v, code),
      onState: (v) => this.refresh(v),
      onNotify: (v, kind, title, body) => this.notify(v, kind, title, body),
      onProgress: (v) => this.renderProgress(this.find(v)),
      onFocus: (v) => this.setFocused(v),
      onCommandDone: (v, cmd, exit, durMs) => this.commandDone(v, cmd, exit, durMs),
      bg: new BackgroundWriter(),
    };
    // Renderer: WebGL normally, DOM on virtual GPUs or when chosen.
    let mode = settings.current.renderer as RendererMode;
    this.pool.configure(mode);
    settings.onChange(() => {
      if (settings.current.renderer === mode) return;
      mode = settings.current.renderer as RendererMode;
      if (this.pool.configure(mode)) for (const v of this.allViews()) if (v.visible) this.pool.acquire(v);
    });
    this.drag = new DragController(this, tabsEl);
    this.search = new SearchBar(termsEl);
    this.palette = new Palette({
      insert: (v, text, run) => this.insertCommand(v, text, run),
      copy: copyText,
      toast,
    });
    window.addEventListener('focus', () => (this.windowFocused = true));
    window.addEventListener('blur', () => (this.windowFocused = false));
    // Keys pressed while focus is outside a terminal (e.g. after clicking the
    // tab bar) still trigger shortcuts, then focus returns to the terminal.
    document.addEventListener('keydown', (ev) => {
      if (ev.target instanceof HTMLElement && ev.target.closest('.xterm')) return;
      if (this.active && this.onKey(ev, this.active.view)) return;
      this.active?.view.term.focus();
    });
  }

  get shellList() {
    return this.shells;
  }

  /** Shell for new tabs: settings.defaultShell when it exists. */
  private defaultShell(): ShellInfo {
    return this.shells.find((s) => s.id === settings.current.defaultShell) ?? this.shells[0];
  }

  find(v: TermView): Tab | undefined {
    return this.tabs.find((t) => t.leafOf(v));
  }

  allViews(): TermView[] {
    return this.tabs.flatMap((t) => t.views());
  }

  // ---- tabs -----------------------------------------------------------------

  /** Create a tab (header + body) at index (default: end). It has no panes yet. */
  private makeTab(shell: ShellInfo, index = this.tabs.length): Tab {
    const tab = new Tab(shell);
    const close = document.createElement('button');
    close.className = 'close';
    close.textContent = '×';
    close.title = '关闭 (Ctrl+Shift+W)';
    tab.el.append(tab.label, close, tab.progressEl);
    const before = this.tabs[index]?.el ?? null;
    this.tabsEl.insertBefore(tab.el, before);
    this.termsEl.appendChild(tab.body);
    this.tabs.splice(index, 0, tab);
    tab.el.addEventListener('mousedown', (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        this.closeTab(tab);
      } else if (ev.button === 0 && ev.target !== close) {
        // Activate on release, not on press: dragging a background tab onto
        // the current tab's panes needs the current tab to stay visible.
        this.drag.begin(ev, { kind: 'tab', tab }, 6, () => this.activate(tab));
      }
    });
    close.addEventListener('click', () => this.closeTab(tab));
    return tab;
  }

  async newTab(shellId?: string): Promise<TermView> {
    const shell = this.shells.find((s) => s.id === shellId) ?? this.defaultShell();
    const tab = this.makeTab(shell);

    // Hide the previous tab first, then open the new one visibly so xterm can
    // measure its cell size.
    if (this.active) this.hideTab(this.active);
    this.active = tab;
    tab.el.classList.add('active');
    tab.body.classList.add('active');
    const leaf = this.makeLeaf(tab, shell);
    tab.root = leaf;
    tab.body.appendChild(leaf.el);
    sizeNode(leaf, 1);
    tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    await this.startPane(tab, leaf, '');
    this.hibernateIdle();
    return leaf.view;
  }

  private makeLeaf(tab: Tab, shell: ShellInfo): Leaf {
    const el = document.createElement('div');
    el.className = 'pane';
    const view = new TermView(el, this.env, shell.name, shell.kind);
    const leaf: Leaf = { kind: 'leaf', view, shell, el };
    el.addEventListener('mousedown', () => this.setFocused(view), true);
    // Drag handle (shown on split panes) to move the pane around.
    const handle = document.createElement('div');
    handle.className = 'pane-handle';
    handle.textContent = '⠿';
    handle.title = '拖动以移动此窗格（拖到标签栏则成为新标签）';
    handle.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.drag.begin(ev, { kind: 'pane', leaf }, 0);
    });
    el.appendChild(handle);
    // Close button (shown on split panes); Ctrl+Shift+W does the same.
    const closeBtn = document.createElement('button');
    closeBtn.className = 'pane-close';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭此窗格 (Ctrl+Shift+W)';
    closeBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.closePane(view);
    });
    el.appendChild(closeBtn);
    // Ctrl+mouse wheel: zoom the font (all terminals, this run only).
    el.addEventListener(
      'wheel',
      (ev) => {
        if (!ev.ctrlKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        const now = performance.now();
        if (now - this.lastWheelZoom < 40 || ev.deltaY === 0) return; // one step per notch
        this.lastWheelZoom = now;
        this.zoom(ev.deltaY < 0 ? 1 : -1);
      },
      { capture: true, passive: false },
    );
    // Selection toolbar after a mouse selection; right-click menu.
    el.addEventListener('mouseup', (ev) => {
      if (ev.button !== 0) return;
      setTimeout(() => {
        if (view.term.hasSelection() && view.term.getSelection().trim()) {
          this.selectionMenu.show(this.selectionItems(view), ev.clientX, ev.clientY);
        }
      }, 0);
    });
    el.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      this.selectionMenu.hide();
      this.setFocused(view, true);
      this.contextMenu.show(this.contextItems(view), ev.clientX, ev.clientY);
    });
    view.term.onSelectionChange(() => {
      if (!view.term.hasSelection()) this.selectionMenu.hide();
    });
    tab.focused = view;
    return leaf;
  }

  // ---- menus ------------------------------------------------------------------

  private selectionItems(v: TermView): MenuItem[] {
    const inInput = v.integ.selectionInInput() !== null;
    const items: MenuItem[] = [
      { label: '复制', hint: 'Ctrl+C', action: () => this.copySelection(v) },
    ];
    if (inInput) {
      items.push({ label: '剪切', hint: 'Ctrl+X', action: () => this.deleteSelection(v, true) });
      items.push({ label: '删除', hint: 'Delete', action: () => this.deleteSelection(v) });
    } else if ((v.integ.phase !== 'input' || programOwnsInput(v.term)) && tuiSelectionPlausible(v.term)) {
      items.push({ label: '剪切', hint: 'Ctrl+X', action: () => void this.deleteSelectionTui(v, true) });
      items.push({ label: '删除', hint: 'Delete', action: () => void this.deleteSelectionTui(v) });
      items.push({ label: '在记事本里编辑输入', hint: 'Ctrl+G', action: () => this.editInEditor(v) });
    } else if (v.integ.phase === 'input') {
      items.push({
        label: '插入到命令行',
        hint: '把选中的文字放到光标处',
        action: () => {
          const text = v.term.getSelection().replace(/\r?\n/g, ' ');
          v.term.clearSelection();
          v.term.paste(text);
          v.term.focus();
        },
      });
    }
    items.push({ label: '查找', hint: 'Ctrl+F', action: () => this.search.open(v) });
    return items;
  }

  private contextItems(v: TermView): MenuItem[] {
    const has = v.term.hasSelection();
    const inInput = has && v.integ.selectionInInput() !== null;
    const inTui = has && !inInput && (v.integ.phase !== 'input' || programOwnsInput(v.term)) && tuiSelectionPlausible(v.term);
    const split = (this.find(v)?.leaves().length ?? 1) > 1;
    return [
      { label: '复制', hint: 'Ctrl+C', disabled: !has, action: () => this.copySelection(v) },
      {
        label: '剪切',
        hint: 'Ctrl+X',
        disabled: !inInput && !inTui,
        action: () => (inInput ? this.deleteSelection(v, true) : void this.deleteSelectionTui(v, true)),
      },
      ...(v.integ.phase !== 'input' || programOwnsInput(v.term) ? [{ label: '在记事本里编辑输入', hint: 'Ctrl+G · Claude Code', action: () => this.editInEditor(v) }] : []),
      { label: '粘贴', hint: 'Ctrl+V', action: () => void this.pasteClipboard(v) },
      { label: '全选', action: () => v.term.selectAll() },
      { separator: true, label: '' },
      { label: '查找…', hint: 'Ctrl+F', action: () => this.search.open(v) },
      { label: '命令历史…', hint: 'Ctrl+Shift+H', action: () => this.palette.open(v, 'all', v.integ.phase === 'input' ? v.integ.currentInput() : '') },
      { label: '清除滚动区', action: () => v.term.clear() },
      { label: '重置字号', hint: 'Ctrl+滚轮 缩放', disabled: this.fontDelta === 0, action: () => this.zoom(null) },
      { separator: true, label: '' },
      { label: '向右分屏', hint: 'Alt+Shift+=', action: () => void this.split('row') },
      { label: '向下分屏', hint: 'Alt+Shift+-', action: () => void this.split('col') },
      { label: split ? '关闭窗格' : '关闭标签', hint: 'Ctrl+Shift+W', action: () => this.closePane(v) },
      { separator: true, label: '' },
      { label: '快捷键…', hint: 'Ctrl+Shift+/', action: () => this.openShortcuts() },
      { label: '设置…', hint: 'Ctrl+,', action: () => this.openSettings() },
    ];
  }

  private copySelection(v: TermView) {
    const text = v.term.getSelection();
    if (text) copyText(text);
    v.term.clearSelection();
    v.term.focus();
  }

  private async pasteClipboard(v: TermView) {
    let text = '';
    try {
      text = await ClipboardGetText();
    } catch {
      text = (await navigator.clipboard?.readText().catch(() => '')) ?? '';
    }
    if (!text) return;
    if (v.term.hasSelection()) this.deleteSelection(v);
    if (!(await handlePaste(v, text))) v.term.paste(text);
    v.term.focus();
  }

  // ---- moving panes and tabs ------------------------------------------------

  /** Take node out of its tab's tree (DOM included), without disposing it. */
  private detach(tab: Tab, node: Node) {
    const parent = node.parent;
    node.parent = undefined;
    if (!parent) {
      node.el.remove();
      return;
    }
    const sibling = parent.a === node ? parent.b : parent.a;
    sibling.parent = parent.parent;
    sibling.el.style.flex = parent.el.style.flex;
    parent.el.replaceWith(sibling.el);
    this.replaceChild(tab, parent.parent, parent, sibling);
    node.el.remove();
  }

  /** Put node next to target (zone = which side of target it goes). */
  private insertBeside(tab: Tab, target: Leaf, node: Node, zone: Zone) {
    const dir: 'row' | 'col' = zone === 'left' || zone === 'right' ? 'row' : 'col';
    const first = zone === 'left' || zone === 'top';
    const el = document.createElement('div');
    el.className = `split ${dir}`;
    const split: Split = { kind: 'split', dir, a: first ? node : target, b: first ? target : node, ratio: 0.5, el, parent: target.parent };
    el.style.flex = target.el.style.flex;
    target.el.replaceWith(el);
    const divider = document.createElement('div');
    divider.className = 'divider';
    el.append(split.a.el, divider, split.b.el);
    this.replaceChild(tab, target.parent, target, split);
    split.a.parent = split;
    split.b.parent = split;
    sizeNode(split.a, 0.5);
    sizeNode(split.b, 0.5);
    this.wireDivider(split, divider);
  }

  /** Remove an emptied tab's header and body (its terminals live on elsewhere). */
  private dropTab(tab: Tab) {
    const i = this.tabs.indexOf(tab);
    if (i >= 0) this.tabs.splice(i, 1);
    tab.el.remove();
    tab.body.remove();
    if (this.active === tab) this.active = undefined;
  }

  private afterLayoutChange(tab: Tab, focus: TermView) {
    for (const v of tab.views()) if (tab === this.active) v.show();
    this.setFocused(focus, tab === this.active);
    const multi = tab.leaves().length > 1;
    for (const l of tab.leaves()) l.el.classList.toggle('focused', multi && l.view === tab.focused);
    this.updateLabel(tab);
  }

  /** Reorder: move tab to index in the strip. */
  moveTab(tab: Tab, index: number) {
    const from = this.tabs.indexOf(tab);
    if (from < 0) return;
    this.tabs.splice(from, 1);
    if (index > from) index--;
    index = Math.max(0, Math.min(index, this.tabs.length));
    this.tabs.splice(index, 0, tab);
    this.tabsEl.insertBefore(tab.el, this.tabs[index + 1]?.el ?? null);
  }

  /** Merge every pane of src into the active tab, beside target. */
  mergeTabInto(src: Tab, target: Leaf, zone: Zone) {
    const dst = this.active;
    if (!dst || src === dst) return;
    const root = src.root;
    const focus = src.focused;
    this.detach(src, root);
    this.dropTab(src);
    this.insertBeside(dst, target, root, zone);
    this.afterLayoutChange(dst, focus);
  }

  /** Move one pane beside another pane of the active tab. */
  movePane(leaf: Leaf, target: Leaf, zone: Zone) {
    const tab = this.active;
    if (!tab || leaf === target || !tab.leafOf(leaf.view) || !tab.leafOf(target.view)) return;
    this.detach(tab, leaf);
    this.insertBeside(tab, target, leaf, zone);
    this.afterLayoutChange(tab, leaf.view);
  }

  /** Detach a pane into a tab of its own at index. */
  paneToNewTab(leaf: Leaf, index: number) {
    const from = this.tabs.find((t) => t.leafOf(leaf.view));
    if (!from || from.leaves().length < 2) return;
    const fallback = from.leaves().find((l) => l !== leaf)!.view;
    this.detach(from, leaf);
    if (from.focused === leaf.view) from.focused = fallback;
    this.afterLayoutChange(from, from.focused);
    const tab = this.makeTab(leaf.shell, index);
    tab.root = leaf;
    tab.focused = leaf.view;
    sizeNode(leaf, 1);
    tab.body.appendChild(leaf.el);
    leaf.el.classList.remove('focused');
    this.activate(tab);
    this.updateLabel(tab);
  }

  /** The leaf of the active tab under a point, if any. */
  leafAt(x: number, y: number): Leaf | undefined {
    const el = document.elementFromPoint(x, y)?.closest('.pane');
    return this.active?.leaves().find((l) => l.el === el);
  }

  /** Open the leaf's terminal (it must be in the visible DOM) and start its shell. */
  private async startPane(tab: Tab, leaf: Leaf, dir: string) {
    const view = leaf.view;
    view.open();
    view.completer = new Completer(view, this.transport, () => this.palette.isOpen || this.search.isOpen);
    installPasteGuard(view);
    this.setFocused(view);
    try {
      const info = await CreateSession(this.transport.clientId, leaf.shell.id, view.cols, view.rows, dir);
      view.bind(info.id);
    } catch (e) {
      view.term.write(`\x1b[31m无法启动 ${leaf.shell.name}: ${e}\x1b[0m\r\n`);
    }
    if (this.active === tab && tab.focused === view) view.term.focus();
  }

  private hideTab(tab: Tab) {
    for (const v of tab.views()) v.hide();
    tab.el.classList.remove('active');
    tab.body.classList.remove('active');
  }

  activate(tab: Tab | undefined) {
    if (!tab || tab === this.active) return;
    if (this.active) this.hideTab(this.active);
    this.active = tab;
    tab.el.classList.add('active');
    tab.body.classList.add('active');
    tab.activity = false;
    tab.el.classList.remove('activity', 'attention');
    for (const v of tab.views()) v.show();
    tab.focused.term.focus();
    this.status.render(tab.focused);
    this.search.switchTo(tab.focused);
    this.palette.close(false);
    tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  activateView(v: TermView) {
    const tab = this.find(v);
    this.activate(tab);
    if (tab) this.setFocused(v, true);
  }

  closeTab(tab: Tab | undefined) {
    if (!tab) return;
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    for (const v of tab.views()) {
      if (v.sid && !v.exited) CloseSession(v.sid);
      v.dispose();
    }
    this.tabs.splice(i, 1);
    tab.el.remove();
    tab.body.remove();
    if (tab === this.active) {
      this.active = undefined;
      if (this.tabs.length) this.activate(this.tabs[Math.min(i, this.tabs.length - 1)]);
      else void this.newTab();
    }
  }

  // ---- panes ----------------------------------------------------------------

  setFocused(v: TermView, focusTerm = false) {
    const tab = this.find(v);
    if (!tab) return;
    const changed = tab.focused !== v;
    tab.focused = v;
    const multi = tab.leaves().length > 1;
    for (const l of tab.leaves()) l.el.classList.toggle('focused', multi && l.view === v);
    if (focusTerm) v.term.focus();
    if (changed || focusTerm) {
      this.refresh(v);
      if (tab === this.active) {
        this.status.render(v);
        this.search.switchTo(v);
      }
    }
  }

  /** Split the focused pane; the new pane runs the same shell in the same folder. */
  async split(dir: 'row' | 'col' | 'auto') {
    const tab = this.active;
    if (!tab) return;
    const leaf = tab.leafOf(tab.focused);
    if (!leaf) return;
    if (dir === 'auto') dir = leaf.el.clientWidth >= leaf.el.clientHeight * 1.6 ? 'row' : 'col';
    const fresh = this.makeLeaf(tab, leaf.shell);
    const el = document.createElement('div');
    el.className = `split ${dir}`;
    const node: Split = { kind: 'split', dir, a: leaf, b: fresh, ratio: 0.5, el, parent: leaf.parent };
    // Put the split where the leaf was, then move the leaf into it.
    el.style.flex = leaf.el.style.flex;
    leaf.el.replaceWith(el);
    const divider = document.createElement('div');
    divider.className = 'divider';
    el.append(leaf.el, divider, fresh.el);
    this.replaceChild(tab, leaf.parent, leaf, node);
    leaf.parent = node;
    fresh.parent = node;
    sizeNode(leaf, 0.5);
    sizeNode(fresh, 0.5);
    this.wireDivider(node, divider);
    await this.startPane(tab, fresh, leaf.view.integ.cwd);
  }

  private replaceChild(tab: Tab, parent: Split | undefined, old: Node, now: Node) {
    if (!parent) tab.root = now;
    else if (parent.a === old) parent.a = now;
    else parent.b = now;
  }

  private wireDivider(node: Split, divider: HTMLDivElement) {
    divider.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const rect = node.el.getBoundingClientRect();
      document.body.classList.add(node.dir === 'row' ? 'resizing-row' : 'resizing-col');
      const move = (ev: MouseEvent) => {
        const r =
          node.dir === 'row' ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
        node.ratio = Math.max(0.1, Math.min(0.9, r));
        sizeNode(node.a, node.ratio);
        sizeNode(node.b, 1 - node.ratio);
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('resizing-row', 'resizing-col');
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  /** Close one pane; closing the last pane closes the tab. */
  closePane(v: TermView) {
    const tab = this.find(v);
    const leaf = tab?.leafOf(v);
    if (!tab || !leaf) return;
    const parent = leaf.parent;
    if (!parent) return this.closeTab(tab);
    if (v.sid && !v.exited) CloseSession(v.sid);
    const sibling = parent.a === leaf ? parent.b : parent.a;
    this.detach(tab, leaf);
    v.dispose();
    const next = tab.leaves()[0];
    // Prefer the pane that took the closed one's place.
    const target = sibling.kind === 'leaf' ? sibling : tab.leaves().find((l) => sibling.el.contains(l.el)) ?? next;
    this.setFocused(target.view, tab === this.active);
    if (tab.leaves().length === 1) tab.leaves()[0].el.classList.remove('focused');
  }

  /** Alt+Arrow: move focus to the nearest pane in that direction. */
  private focusDirection(dx: number, dy: number): boolean {
    const tab = this.active;
    if (!tab || tab.leaves().length < 2) return false;
    const cur = tab.leafOf(tab.focused)!.el.getBoundingClientRect();
    const cx = cur.left + cur.width / 2;
    const cy = cur.top + cur.height / 2;
    let best: Leaf | undefined;
    let bestScore = Infinity;
    for (const l of tab.leaves()) {
      if (l.view === tab.focused) continue;
      const r = l.el.getBoundingClientRect();
      // Must lie beyond the current pane's edge in that direction.
      const beyond =
        (dx > 0 && r.left >= cur.right - 2) ||
        (dx < 0 && r.right <= cur.left + 2) ||
        (dy > 0 && r.top >= cur.bottom - 2) ||
        (dy < 0 && r.bottom <= cur.top + 2);
      if (!beyond) continue;
      const ox = r.left + r.width / 2 - cx;
      const oy = r.top + r.height / 2 - cy;
      const score = dx ? Math.abs(ox) + 2 * Math.abs(oy) : Math.abs(oy) + 2 * Math.abs(ox);
      if (score < bestScore) {
        bestScore = score;
        best = l;
      }
    }
    if (best) this.setFocused(best.view, true);
    return true;
  }

  // ---- labels, status, activity, notifications -----------------------------------

  private refresh(v: TermView) {
    const tab = this.find(v);
    if (!tab) return;
    if (tab.focused === v) this.updateLabel(tab);
    if (tab === this.active && tab.focused === v) this.status.render(v);
  }

  /**
   * Running: the program's own title (e.g. Claude Code) or the command name.
   * Idle: the current folder. Without integration: the OSC title.
   */
  private updateLabel(tab: Tab) {
    const v = tab.focused;
    const ig = v.integ;
    let text: string;
    let tip: string;
    if (ig.enabled && ig.phase === 'running' && (ig.programTitle || ig.cmd)) {
      text = ig.programTitle || commandName(ig.cmd);
      tip = `${ig.cmd}\n${ig.cwd}`;
    } else if (ig.enabled && ig.cwd) {
      text = folderName(ig.cwd);
      tip = `${v.shellName}\n${ig.cwd}`;
    } else {
      text = v.title || v.shellName;
      tip = text;
    }
    const panes = tab.leaves().length;
    if (panes > 1) text += ` (${panes})`;
    if (tab.label.textContent !== text) tab.label.textContent = text;
    if (tab.el.title !== tip) tab.el.title = tip;
    tab.el.classList.toggle('running', tab.views().some((x) => x.integ.phase === 'running'));
  }

  private markActivity(v: TermView) {
    const tab = this.find(v);
    if (!tab || tab.activity || tab === this.active) return;
    tab.activity = true;
    tab.el.classList.add('activity');
  }

  /** Is the user looking at this pane right now? */
  private looking(v: TermView): boolean {
    return this.windowFocused && document.hasFocus() && v.visible;
  }

  /** Mark a tab, flash the taskbar and/or show a toast so the user notices v. */
  /**
   * Make the user notice v: mark its tab, and
   * - WTerm focused (another tab is in front): an in-app toast;
   * - WTerm not focused: a Windows notification in the bottom-right corner
   *   (click = bring WTerm forward at this pane), plus a taskbar flash.
   * Windows notifications are rate-limited per pane (one per 8 s).
   */
  private attention(v: TermView, title: string, body: string) {
    const tab = this.find(v);
    if (!tab) return;
    if (tab !== this.active) tab.el.classList.add('attention');
    const n = settings.current.notifications;
    if (this.windowFocused) {
      if (body && tab !== this.active) toast(title ? `${title}: ${body}` : body, () => this.activateView(v), 6000);
      return;
    }
    if (body && n.system) {
      const now = Date.now();
      if (now - (this.lastSystemToast.get(v) ?? 0) > 8000) {
        this.lastSystemToast.set(v, now);
        SystemNotify(title || 'WTerm', body, v.sid).catch((e) => {
          console.warn('windows notification failed', e);
          toast(title ? `${title}: ${body}` : body, () => this.activateView(v), 6000);
        });
      }
    }
    if (n.flashTaskbar) Attention().catch(() => undefined);
  }

  private lastSystemToast = new WeakMap<TermView, number>();

  /** A Windows notification was clicked: show the pane it came from. */
  activateSid(sid: number) {
    const v = this.allViews().find((x) => x.sid === sid);
    if (!v) return;
    this.activateView(v);
    this.find(v)?.el.classList.remove('attention');
  }

  private notify(v: TermView, kind: 'bell' | 'message', title: string, body: string) {
    const n = settings.current.notifications;
    const tab = this.find(v);
    const name = tab?.label.textContent ?? v.shellName;
    if (kind === 'bell') {
      if (!n.bell || this.looking(v)) return;
      this.attention(v, name, '🔔 响铃');
      return;
    }
    if (!n.osc) return;
    // Explicit messages from programs (Claude Code: "needs your input") are
    // shown unless the window has focus and the pane is visible: then the
    // program's own UI already says it.
    if (this.looking(v)) return;
    const text = [title, body].filter(Boolean).join(' — ') || '需要你的注意';
    this.attention(v, name, text);
  }

  /** A long command finished while the user was looking elsewhere. */
  private commandDone(v: TermView, cmd: string, exit: number | null, durMs: number) {
    const secs = settings.current.notifications.longCommandSeconds;
    if (!secs || durMs < secs * 1000 || this.looking(v) || !cmd) return;
    const mark = exit === null ? '■' : exit === 0 ? '✓' : `✗ ${exit}`;
    const name = this.find(v)?.label.textContent ?? v.shellName;
    this.attention(v, name, `${mark} ${commandName(cmd)} 完成（${Math.round(durMs / 1000)} 秒）`);
  }

  private renderProgress(tab?: Tab) {
    if (!tab) return;
    const views = tab.views();
    const v = tab.focused.progress.state ? tab.focused : views.find((x) => x.progress.state);
    const p = v?.progress ?? { state: 0, pct: 0 };
    const el = tab.progressEl;
    el.dataset.state = String(p.state);
    el.style.width = p.state === 3 ? '100%' : `${p.pct}%`;
  }

  private onExit(v: TermView, code: number) {
    const tab = this.find(v);
    if (!tab) return;
    if (code === 0) {
      this.closePane(v);
      return;
    }
    if (tab.leaves().length === 1) tab.el.classList.add('exited');
    v.term.write(`\r\n\x1b[90m[进程已退出，代码 ${code}。按任意键关闭]\x1b[0m`);
    const sub = v.term.onKey(() => {
      sub.dispose();
      this.closePane(v);
    });
  }

  /** Keep at most MAX_AWAKE_VIEWS terminals with full scrollback and renderers. */
  private hibernateIdle() {
    const views = this.allViews();
    if (views.length <= MAX_AWAKE_VIEWS) return;
    const idle = views.filter((v) => !v.visible).sort((a, b) => a.lastActive - b.lastActive);
    for (const v of idle.slice(0, views.length - MAX_AWAKE_VIEWS)) v.hibernate();
  }

  private lastWheelZoom = 0;
  private zoomToast?: HTMLDivElement;

  /** Font zoom for this run: +1/-1 step, or null to reset. */
  zoom(delta: number | null) {
    const base = settings.current.fontSize;
    const next = delta === null ? 0 : this.fontDelta + delta;
    // Keep the effective size within 6..48 so zooming back is always immediate.
    this.fontDelta = Math.max(6 - base, Math.min(48 - base, next));
    for (const v of this.allViews()) v.setFontSize(this.env.fontSize());
    // Brief size indicator (reused while scrolling).
    if (!this.zoomToast?.isConnected) {
      this.zoomToast = document.createElement('div');
      this.zoomToast.className = 'zoom-indicator';
      document.body.append(this.zoomToast);
    }
    const z = this.zoomToast;
    z.textContent = `字号 ${this.env.fontSize()}px${this.fontDelta ? '' : '（默认）'}`;
    z.classList.remove('out');
    clearTimeout(Number(z.dataset.t));
    z.dataset.t = String(window.setTimeout(() => z.classList.add('out'), 900));
  }

  get zoomDelta() {
    return this.fontDelta;
  }

  /**
   * Delete the selected part of the command being typed, the way an editor
   * would: move the shell's cursor to the end of the selection and send one
   * Backspace per character. cut also copies it. Returns false when the
   * selection is not inside the command line (output stays read-only).
   */
  deleteSelection(v: TermView, cut = false): boolean {
    const sel = v.integ.selectionInInput();
    const st = v.integ.inputState();
    if (!sel || !st || !v.sid) return false;
    if (cut) copyText(sel.text);
    const move = sel.end - st.cursor;
    const keys = (move > 0 ? '\x1b[C'.repeat(move) : '\x1b[D'.repeat(-move)) + '\x7f'.repeat(sel.end - sel.start);
    v.term.clearSelection();
    this.selectionMenu.hide();
    v.completer?.noteInput(keys, null);
    this.transport.input(v.sid, keys);
    return true;
  }

  /**
   * Delete a selection inside a running program's input (see tuiEdit.ts);
   * cut also copies it, then types text in its place.
   */
  private lastTuiResult = '';

  /**
   * Claude Code's own way to edit a long prompt: Ctrl+G opens it in the
   * default text editor (Notepad on Windows) and puts the edited text back
   * when the editor closes. Exact for any size, unlike editing by keys.
   */
  private editInEditor(v: TermView) {
    v.term.clearSelection();
    this.selectionMenu.hide();
    if (v.sid) this.transport.input(v.sid, '\x07');
    v.term.focus();
  }

  async deleteSelectionTui(v: TermView, cut = false, then = ''): Promise<boolean> {
    if (!v.sid) return false;
    const sid = v.sid;
    const text = v.term.getSelection();
    this.selectionMenu.hide();
    tuiLog.length = 0;
    const r = await deleteSelectionInTui(v.term, (keys) => this.transport.input(sid, keys));
    this.lastTuiResult = r;
    // Never leave a selection behind that would keep catching Backspace.
    if (r !== 'deleted' && r !== 'partial' && r !== 'busy') v.term.clearSelection();
    void LogTuiEdit(`result ${r}; phase ${v.integ.phase}\n${tuiLog.join('\n')}`);
    if (r === 'unreachable') {
      toast('选中的文字不在当前输入框里，无法删除（输出内容是只读的）');
      return false;
    }
    if (r === 'nocursor') {
      toast('找不到这个程序的输入光标，无法删除选中的文字');
      return false;
    }
    if (r === 'ignored') {
      toast('这个程序没有响应退格键，选中的文字没有删除');
      return false;
    }
    if (r === 'partial') toast('只删除了一部分。可按 Ctrl+_ 撤销；大段修改可按 Ctrl+G 在记事本里编辑（Claude Code）', undefined, 8000);
    if (r !== 'deleted' && r !== 'partial') return false;
    if (cut) copyText(text);
    if (then) this.transport.input(sid, then);
    v.term.focus();
    return true;
  }

  /**
   * Replace whatever is typed at the shell prompt with text (and optionally
   * run it). Returns false when the pane is not at a prompt.
   */
  insertCommand(v: TermView, text: string, run: boolean): boolean {
    if (!v.sid) return false;
    if (v.integ.phase !== 'input') {
      // Not at a shell prompt (a program such as Claude Code is running, or
      // the shell has no integration): type it into whatever has the input.
      v.term.paste(text);
      if (run) this.transport.input(v.sid, '\r');
      v.term.focus();
      return true;
    }
    // Clear the current input line. PSReadLine and cmd: Ctrl+End (delete to
    // end) + Ctrl+Home (delete to start), sent as complete CSI sequences; a
    // lone ESC followed by text could be read by ConPTY as Alt+<key>.
    // readline: Ctrl+E (end) + Ctrl+U (kill to start).
    const clear = v.shellKind === 'bash' ? '\x05\x15' : '\x1b[1;5F\x1b[1;5H';
    this.transport.input(v.sid, clear);
    if (text.includes('\n')) {
      // Multi-line: paste so readline's bracketed paste keeps it together.
      v.term.paste(text);
      if (run) this.transport.input(v.sid, '\r');
    } else {
      this.transport.input(v.sid, text + (run ? '\r' : ''));
    }
    v.term.focus();
    return true;
  }

  private cycle(delta: number) {
    if (!this.active || this.tabs.length < 2) return;
    const i = this.tabs.indexOf(this.active);
    this.activate(this.tabs[(i + delta + this.tabs.length) % this.tabs.length]);
  }

  // ---- keyboard -------------------------------------------------------------

  /** Returns true when the event was consumed by the app. */
  private onKey(ev: KeyboardEvent, v: TermView): boolean {
    if (ev.type !== 'keydown') {
      // Swallow keyup/keypress of combos we handle on keydown.
      return ev.type === 'keypress' && ev.key === 'Enter' && ev.shiftKey;
    }
    const ctrl = ev.ctrlKey && !ev.metaKey;
    const k = ev.key;
    const consume = () => {
      ev.preventDefault();
      ev.stopPropagation();
      return true;
    };

    // Completion list / history prediction get the first look at keys.
    if (v.completer?.handleKey(ev)) return consume();

    // Shift+Enter: newline in Claude Code & co, plain Enter at a bare prompt.
    if (k === 'Enter' && ev.shiftKey && !ctrl && !ev.altKey) {
      if (v.sid) this.transport.shiftEnter(v.sid);
      return consume();
    }
    // cmd.exe cannot report the command line: read it from the screen just
    // before the Enter reaches the shell. xterm then sends the \r as usual.
    if (k === 'Enter' && !ev.shiftKey && !ctrl && !ev.altKey && v.shellKind === 'cmd' && v.integ.phase === 'input') {
      if (v.sid) this.transport.commandLine(v.sid, v.integ.readInputLine());
      return false;
    }
    // Git Bash: unquoted backslashes are escapes, so "cd E:\work\proj" would
    // become "E:workproj". Quote Windows paths before the line runs.
    if (k === 'Enter' && !ev.shiftKey && !ctrl && !ev.altKey && v.shellKind === 'bash' && v.integ.phase === 'input') {
      const line = v.integ.currentInput();
      const fixed = quoteWindowsPaths(line);
      if (v.sid && fixed !== line) {
        this.transport.input(v.sid, '\x05\x15' + fixed + '\r');
        return consume();
      }
      return false;
    }
    // Panes: Alt+Shift+= split right, Alt+Shift+- split down, Alt+Shift+D auto.
    if (ev.altKey && ev.shiftKey && !ctrl) {
      if (ev.code === 'Equal') return void this.split('row'), consume();
      if (ev.code === 'Minus') return void this.split('col'), consume();
      if (ev.code === 'KeyD') return void this.split('auto'), consume();
    }
    // Alt+Arrow moves between panes (only taken when the tab is split).
    if (ev.altKey && !ev.shiftKey && !ctrl && k.startsWith('Arrow')) {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[k];
      if (d && this.focusDirection(d[0], d[1])) return consume();
    }
    // Settings.
    if (ctrl && !ev.shiftKey && !ev.altKey && (k === ',' || ev.code === 'Comma')) {
      this.openSettings();
      return consume();
    }
    // Search in scrollback: Ctrl+Shift+F, or Ctrl+F. (Chinese IMEs such as
    // Microsoft Pinyin use Ctrl+Shift+F for simplified/traditional and never
    // pass it on.) Full-screen programs (vim, less) keep their own Ctrl+F.
    if (ctrl && !ev.altKey && ev.code === 'KeyF' && (ev.shiftKey || v.term.buffer.active.type === 'normal')) {
      this.search.open(v);
      return consume();
    }
    // F3 is "repeat last command" in cmd, so only take it while searching.
    if (k === 'F3' && this.search.isOpen) {
      this.search.findFrom(v, ev.shiftKey ? -1 : 1);
      return consume();
    }
    // History palette: Ctrl+Shift+H. Ctrl+R stays with the shell (PSReadLine
    // and bash reverse search) and with programs such as Claude Code.
    if (ctrl && ev.shiftKey && !ev.altKey && ev.code === 'KeyH') {
      this.palette.open(v, 'all', v.integ.phase === 'input' ? v.integ.currentInput() : '');
      return consume();
    }
    if (ctrl && ev.shiftKey && !ev.altKey && ev.code === 'KeyO') {
      this.palette.open(v, 'tab');
      return consume();
    }
    // Ctrl+Shift+Up/Down: jump between commands.
    if (ctrl && ev.shiftKey && (k === 'ArrowUp' || k === 'ArrowDown')) {
      v.integ.jump(k === 'ArrowUp' ? -1 : 1);
      return consume();
    }

    // Notepad-style editing of the command being typed: with a selection
    // inside it, Delete/Backspace remove it, Ctrl+X cuts it, and typing or
    // pasting replaces it.
    if (v.term.hasSelection() && v.integ.phase === 'input' && !ev.altKey && !ev.metaKey) {
      const isDelete = !ctrl && (k === 'Delete' || k === 'Backspace');
      const isCut = ctrl && !ev.shiftKey && ev.code === 'KeyX';
      const isPaste = ctrl && ev.code === 'KeyV';
      const isTyping = !ctrl && k.length === 1;
      if ((isDelete || isCut || isPaste || isTyping) && this.deleteSelection(v, isCut)) {
        // Delete/cut are complete; typed or pasted text follows as usual.
        if (isDelete || isCut) return consume();
        if (isPaste) return true; // native paste event still fires
        return false;
      }
    }
    // The same inside a running program's input box (Claude Code and other
    // AI CLIs): the program owns the text, so edit it with its own keys.
    const inProgram = v.integ.phase !== 'input' || programOwnsInput(v.term);
    if (v.term.hasSelection() && inProgram && !ev.altKey && !ev.metaKey && !ctrl && (k === 'Delete' || k === 'Backspace') && !tuiSelectionPlausible(v.term)) {
      // Not something we can edit: drop the selection and let the key do
      // what it always does, so Backspace never stops working.
      void LogTuiEdit(`key ${k}: no cursor found; phase ${v.integ.phase} ${JSON.stringify(describeCursor(v.term, 0, v.term.buffer.active.length))}`);
      v.term.clearSelection();
      return true;
    }
    if (v.term.hasSelection() && inProgram && !ev.altKey && !ev.metaKey && tuiSelectionPlausible(v.term)) {
      const isDelete = !ctrl && (k === 'Delete' || k === 'Backspace');
      const isCut = ctrl && !ev.shiftKey && ev.code === 'KeyX';
      const isTyping = !ctrl && k.length === 1;
      const isPaste = ctrl && ev.code === 'KeyV';
      if (isDelete || isCut || isTyping) {
        const sid = v.sid;
        void this.deleteSelectionTui(v, isCut, isTyping ? k : '').then((ok) => {
          // Could not delete it (not in the input box, ...): the key still
          // does its usual job - the selection is gone, nothing gets stuck.
          if (!ok && sid && this.lastTuiResult !== 'busy') this.transport.input(sid, isTyping ? k : k === 'Delete' ? '\x1b[3~' : isCut ? '' : '\x7f');
        });
        return consume();
      }
      if (isPaste) {
        void this.deleteSelectionTui(v).then((ok) => {
          if (ok) void this.pasteClipboard(v);
        });
        return consume();
      }
    }
    // Copy: Ctrl+Shift+C always, Ctrl+C only when there is a selection.
    if (ctrl && (k === 'C' || k === 'c') && (ev.shiftKey || v.term.hasSelection())) {
      const text = v.term.getSelection();
      if (text) copyText(text);
      if (!ev.shiftKey) v.term.clearSelection();
      this.selectionMenu.hide();
      return consume();
    }
    // Paste: let the browser fire a native paste event on xterm's textarea;
    // xterm then applies bracketed paste if the app enabled it.
    if (ctrl && (k === 'v' || k === 'V') && !ev.altKey) {
      return true; // consumed for xterm, default NOT prevented
    }
    // Shortcut reference: Ctrl+Shift+/ (Ctrl+?).
    if (ctrl && ev.shiftKey && !ev.altKey && ev.code === 'Slash') {
      this.openShortcuts();
      return consume();
    }

    if (ctrl && ev.shiftKey) {
      switch (k) {
        case 'T':
        case 't':
          void this.newTab();
          return consume();
        case 'W':
        case 'w':
          this.closePane(v);
          return consume();
      }
      // Ctrl+Shift+1..9: new tab with the n-th shell.
      const n = digit(ev);
      if (n > 0 && n <= this.shells.length) {
        void this.newTab(this.shells[n - 1].id);
        return consume();
      }
    }
    if (ctrl && k === 'Tab') {
      this.cycle(ev.shiftKey ? -1 : 1);
      return consume();
    }
    if (ctrl && !ev.shiftKey && (k === 'PageDown' || k === 'PageUp')) {
      this.cycle(k === 'PageDown' ? 1 : -1);
      return consume();
    }
    // Ctrl+Alt+1..9: jump to tab n.
    if (ctrl && ev.altKey && !ev.shiftKey) {
      const n = digit(ev);
      if (n > 0) {
        this.activate(n === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[n - 1]);
        return consume();
      }
    }
    return false;
  }
}

/**
 * Quote unquoted Windows paths ("E:\work\proj") in a bash command line. For
 * cd/pushd everything after the command is one path (spaces included);
 * elsewhere a path ends at whitespace. Lines with quotes are left alone.
 */
export function quoteWindowsPaths(line: string): string {
  if (!/[A-Za-z]:\\/.test(line) || /['"`$]/.test(line)) return line;
  const q = (p: string) => `'${p}'`;
  const cd = /^(\s*(?:cd|pushd)\s+)([A-Za-z]:\\.*?)(\s*)$/.exec(line);
  if (cd) return cd[1] + q(cd[2]) + cd[3];
  return line.replace(/(^|\s)([A-Za-z]:\\[^\s;|&<>]*)/g, (_, pre: string, p: string) => pre + q(p));
}

/** "C:\Users\me\proj" -> "proj"; the home folder -> "~". */
export function folderName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(trimmed)) return trimmed + '\\';
  const parts = trimmed.split(/[\\/]/);
  const name = parts[parts.length - 1] || cwd;
  if (parts.length === 3 && /^users$/i.test(parts[1])) return '~';
  return name;
}

/** "& 'C:\x\claude.exe' --resume" -> "claude"; "git commit" -> "git". */
export function commandName(cmd: string): string {
  const m = /^\s*(?:&\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
  const first = m ? (m[1] ?? m[2] ?? m[3]) : cmd;
  const base = first.split(/[\\/]/).pop() ?? first;
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/i, '') || cmd;
}

/**
 * Multi-line pastes at a shell prompt run every line immediately; ask first.
 * Inside programs (Claude Code, editors) pastes go straight through.
 */
function installPasteGuard(v: TermView) {
  const ta = v.term.textarea;
  if (!ta) return;
  ta.addEventListener(
    'paste',
    (ev) => {
      const text = ev.clipboardData?.getData('text/plain') ?? '';
      if (!pasteNeedsHandling(v, text)) return; // plain paste: xterm does it
      ev.preventDefault();
      ev.stopImmediatePropagation();
      void handlePaste(v, text);
    },
    true,
  );
}

/** Whether a paste needs special treatment (see handlePaste). */
function pasteNeedsHandling(v: TermView, text: string): boolean {
  if (v.integ.phase !== 'input') return false;
  if (v.shellKind === 'bash' && /^[A-Za-z]:\\[^\r\n'"]*$/.test(text.trim())) return true;
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  return settings.current.pasteWarning && lines.length > 1;
}

/**
 * Paste rules shared by Ctrl+V and the right-click menu. Returns true when
 * the paste was handled here (false: the caller pastes as usual).
 * - Git Bash: a Windows path is quoted (backslashes are escapes in bash).
 * - Several lines at a shell prompt: ask first, each line would run.
 */
async function handlePaste(v: TermView, text: string): Promise<boolean> {
  if (!pasteNeedsHandling(v, text)) return false;
  if (v.shellKind === 'bash' && /^[A-Za-z]:\\[^\r\n'"]*$/.test(text.trim())) {
    v.term.paste(`'${text.trim()}'`);
    return true;
  }
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const ok = await confirmPaste(lines);
  if (ok) v.term.paste(text);
  v.term.focus();
  return true;
}

function confirmPaste(lines: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const box = document.createElement('div');
    box.className = 'modal';
    const h = document.createElement('div');
    h.className = 'modal-title';
    h.textContent = `粘贴 ${lines.length} 行到命令行？每一行都会立即执行。`;
    const pre = document.createElement('pre');
    pre.textContent = lines.slice(0, 12).join('\n') + (lines.length > 12 ? `\n… 还有 ${lines.length - 12} 行` : '');
    const row = document.createElement('div');
    row.className = 'modal-actions';
    const cancel = document.createElement('button');
    cancel.textContent = '取消 (Esc)';
    const ok = document.createElement('button');
    ok.className = 'primary';
    ok.textContent = '粘贴 (Enter)';
    row.append(cancel, ok);
    box.append(h, pre, row);
    overlay.append(box);
    document.body.append(overlay);
    const done = (v: boolean) => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        done(e.key === 'Enter');
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.onclick = () => done(false);
    ok.onclick = () => done(true);
    overlay.onmousedown = (e) => e.target === overlay && done(false);
    ok.focus();
  });
}

function digit(ev: KeyboardEvent): number {
  const m = /^Digit([1-9])$/.exec(ev.code);
  return m ? Number(m[1]) : 0;
}

/** Short message in the bottom-right corner; clickable when onClick is given. */
export function toast(msg: string, onClick?: () => void, ms = 2000, clickHint = '点击切换到该标签') {
  const el = document.createElement('div');
  el.className = 'toast' + (onClick ? ' clickable' : '');
  el.textContent = msg;
  if (onClick) {
    el.title = clickHint;
    el.addEventListener('click', () => {
      onClick();
      el.remove();
    });
  }
  // Stack above existing toasts.
  const others = document.querySelectorAll('.toast').length;
  el.style.bottom = `${34 + others * 40}px`;
  document.body.append(el);
  setTimeout(() => el.classList.add('out'), ms - 400);
  setTimeout(() => el.remove(), ms);
}

function copyText(text: string) {
  const fallback = () => navigator.clipboard?.writeText(text).catch(() => undefined);
  try {
    ClipboardSetText(text).catch(fallback);
  } catch {
    fallback(); // Wails runtime missing (plain browser)
  }
}
