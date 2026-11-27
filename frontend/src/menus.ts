// Small floating menus: the selection toolbar and the right-click menu.

export interface MenuItem {
  label: string;
  hint?: string; // shortcut shown on the right
  action?: () => void;
  disabled?: boolean;
  separator?: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** Keep a floating element inside the window. */
function place(node: HTMLElement, x: number, y: number) {
  node.style.left = '0px';
  node.style.top = '0px';
  node.hidden = false;
  const w = node.offsetWidth;
  const h = node.offsetHeight;
  node.style.left = `${Math.max(4, Math.min(x, window.innerWidth - w - 4))}px`;
  node.style.top = `${Math.max(4, Math.min(y, window.innerHeight - h - 4))}px`;
}

/** Right-click menu. */
export class ContextMenu {
  private node = el('div', 'ctx-menu');

  constructor() {
    this.node.hidden = true;
    this.node.setAttribute('role', 'menu');
    document.body.append(this.node);
    const close = (e: Event) => {
      if (!this.node.hidden && !(e.target instanceof Node && this.node.contains(e.target))) this.hide();
    };
    document.addEventListener('mousedown', close, true);
    window.addEventListener('blur', () => this.hide());
    document.addEventListener(
      'keydown',
      (e) => {
        if (!this.node.hidden && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.hide();
        }
      },
      true,
    );
  }

  get isOpen() {
    return !this.node.hidden;
  }

  show(items: MenuItem[], x: number, y: number) {
    this.node.replaceChildren();
    for (const it of items) {
      if (it.separator) {
        this.node.append(el('div', 'ctx-sep'));
        continue;
      }
      const b = el('button', 'ctx-item');
      b.setAttribute('role', 'menuitem');
      b.append(el('span', '', it.label));
      if (it.hint) b.append(el('span', 'ctx-hint', it.hint));
      b.disabled = !!it.disabled;
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep terminal focus
      b.addEventListener('click', () => {
        this.hide();
        it.action?.();
      });
      this.node.append(b);
    }
    place(this.node, x, y);
  }

  hide() {
    this.node.hidden = true;
  }
}

/** Toolbar that appears next to a fresh mouse selection. */
export class SelectionMenu {
  private node = el('div', 'sel-menu');

  constructor() {
    this.node.hidden = true;
    document.body.append(this.node);
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!this.node.hidden && !(e.target instanceof Node && this.node.contains(e.target))) this.hide();
      },
      true,
    );
    document.addEventListener('keydown', () => this.hide(), true);
    window.addEventListener('blur', () => this.hide());
  }

  get isOpen() {
    return !this.node.hidden;
  }

  /** Buttons shown above (or below) the point where the selection ended. */
  show(items: MenuItem[], x: number, y: number) {
    this.node.replaceChildren();
    for (const it of items) {
      if (it.separator) continue;
      const b = el('button', '', it.label);
      if (it.hint) b.title = it.hint;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => {
        this.hide();
        it.action?.();
      });
      this.node.append(b);
    }
    place(this.node, x - 20, y - 44);
    if (this.node.getBoundingClientRect().top < 40) place(this.node, x - 20, y + 16);
  }

  hide() {
    this.node.hidden = true;
  }
}
