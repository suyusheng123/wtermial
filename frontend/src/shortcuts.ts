// The keyboard and mouse reference (Ctrl+Shift+/, ⌨ button, settings).

export const SHORTCUTS: { group: string; items: [string, string][] }[] = [
  {
    group: '标签与窗格',
    items: [
      ['Ctrl+Shift+T', '新建标签（默认 shell）'],
      ['Ctrl+Shift+1 … 9', '用第 n 个 shell 新建标签'],
      ['Ctrl+Shift+W', '关闭当前窗格（只剩一个窗格时关闭标签）'],
      ['Ctrl+Tab / Ctrl+Shift+Tab', '下一个 / 上一个标签'],
      ['Ctrl+PgDn / Ctrl+PgUp', '下一个 / 上一个标签'],
      ['Ctrl+Alt+1 … 9', '跳到第 n 个标签（9 = 最后一个）'],
      ['Alt+Shift+=', '向右分屏'],
      ['Alt+Shift+-', '向下分屏'],
      ['Alt+Shift+D', '按窗格形状自动分屏'],
      ['Alt+← → ↑ ↓', '在窗格之间移动（仅分屏时）'],
      ['鼠标：拖动标签', '调整顺序；拖到终端区域的边上则并入为分屏窗格'],
      ['鼠标：窗格右上角 ⠿', '拖到其他窗格边上重新排布；拖到标签栏成为独立标签'],
      ['鼠标：窗格右上角 ×', '关闭该窗格'],
    ],
  },
  {
    group: '编辑与剪贴板',
    items: [
      ['Ctrl+C', '有选中内容时复制，否则发送中断 (^C)'],
      ['Ctrl+Shift+C', '复制'],
      ['Ctrl+V / Ctrl+Shift+V', '粘贴'],
      ['Delete / Backspace', '删除命令行中选中的文字（像记事本一样）'],
      ['Ctrl+X', '剪切命令行中选中的文字'],
      ['选中后直接输入', '用输入的内容替换命令行中选中的文字'],
      ['Shift+Enter', '程序运行时换行（如 Claude Code），在提示符下相当于回车'],
      ['鼠标：选中文字', '弹出 复制 / 剪切 / 删除 / 查找 小菜单'],
      ['鼠标：右键', '复制、粘贴、全选、查找、分屏、关闭等菜单'],
      ['Ctrl+点击链接', '在浏览器中打开'],
    ],
  },
  {
    group: '查找与历史',
    items: [
      ['Ctrl+F / Ctrl+Shift+F', '在滚动区中查找（全屏程序里的 Ctrl+F 归程序）'],
      ['Enter / Shift+Enter', '查找时：下一个 / 上一个'],
      ['F3 / Shift+F3', '查找栏打开时：下一个 / 上一个'],
      ['Alt+C / Alt+W / Alt+R', '查找时：区分大小写 / 全字匹配 / 正则'],
      ['Ctrl+Shift+H', '命令历史面板（所有标签）'],
      ['Ctrl+Shift+O', '本标签的命令列表：跳转、复制某条命令的输出'],
      ['Ctrl+Shift+↑ / ↓', '跳到上一条 / 下一条命令'],
      ['Ctrl+R', '交给 shell：PowerShell / bash 的反向搜索'],
    ],
  },
  {
    group: '补全',
    items: [
      ['Ctrl+Space', '打开补全列表'],
      ['↑ / ↓', '列表打开时选择；否则翻 shell 历史命令'],
      ['Tab', '列表打开时接受；否则交给 shell'],
      ['Esc', '关闭列表'],
      ['→ 或 End', '接受灰色的历史预测'],
      ['Ctrl+→', '接受历史预测的下一个词'],
    ],
  },
  {
    group: '其他',
    items: [
      ['Ctrl+, ', '设置'],
      ['Ctrl+Shift+/', '本快捷键说明'],
      ['Ctrl+鼠标滚轮', '放大 / 缩小字号（仅本次运行）；右键菜单“重置字号”还原'],
    ],
  },
];

/** Render the reference into container (also used by the settings window). */
export function renderShortcuts(container: HTMLElement, filter = '') {
  container.replaceChildren();
  const f = filter.trim().toLowerCase();
  let shown = 0;
  for (const g of SHORTCUTS) {
    const rows = g.items.filter(([k, d]) => !f || k.toLowerCase().includes(f) || d.toLowerCase().includes(f));
    if (!rows.length) continue;
    const h = document.createElement('h3');
    h.textContent = g.group;
    container.append(h);
    const table = document.createElement('div');
    table.className = 'sc-table';
    for (const [k, d] of rows) {
      const key = document.createElement('div');
      key.className = 'sc-key';
      for (const part of k.split(/( \/ | … )/)) {
        if (part === ' / ' || part === ' … ') {
          key.append(document.createTextNode(part));
          continue;
        }
        const kbd = document.createElement('kbd');
        kbd.textContent = part;
        key.append(kbd);
      }
      const desc = document.createElement('div');
      desc.className = 'sc-desc';
      desc.textContent = d;
      table.append(key, desc);
      shown++;
    }
    container.append(table);
  }
  if (!shown) {
    const empty = document.createElement('div');
    empty.className = 'sc-empty';
    empty.textContent = '没有匹配的快捷键';
    container.append(empty);
  }
}

/** Modal with the reference and a filter box. */
export class ShortcutsPanel {
  private overlay = document.createElement('div');
  private list = document.createElement('div');
  private input = document.createElement('input');

  constructor(private onClose: () => void) {
    this.overlay.className = 'shortcuts-overlay';
    this.overlay.hidden = true;
    const box = document.createElement('div');
    box.className = 'shortcuts';
    const head = document.createElement('div');
    head.className = 'shortcuts-head';
    const title = document.createElement('div');
    title.className = 'shortcuts-title';
    title.textContent = '快捷键';
    this.input.placeholder = '筛选，例如：分屏、复制、Ctrl+F';
    this.input.spellcheck = false;
    const close = document.createElement('button');
    close.className = 'settings-close';
    close.textContent = '×';
    close.title = '关闭 (Esc)';
    close.onclick = () => this.close();
    head.append(title, this.input, close);
    this.list.className = 'shortcuts-list';
    box.append(head, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);
    this.input.addEventListener('input', () => renderShortcuts(this.list, this.input.value));
    this.overlay.addEventListener('mousedown', (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.overlay.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keys typed here are not terminal shortcuts
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
  }

  get isOpen() {
    return !this.overlay.hidden;
  }

  open() {
    this.input.value = '';
    renderShortcuts(this.list);
    this.overlay.hidden = false;
    this.input.focus();
  }

  close() {
    if (this.overlay.hidden) return;
    this.overlay.hidden = true;
    this.onClose();
  }
}
