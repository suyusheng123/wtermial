import type { TermView } from './termView';

function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${Math.round(s % 60)}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

/** Bottom bar: shell · cwd on the left, running command / last result on the right. */
export class StatusBar {
  private left: HTMLSpanElement;
  private right: HTMLSpanElement;
  private view?: TermView;
  private ticker = 0;

  constructor(el: HTMLElement) {
    this.left = document.createElement('span');
    this.left.className = 'sb-left';
    this.right = document.createElement('span');
    this.right.className = 'sb-right';
    el.append(this.left, this.right);
  }

  render(v: TermView) {
    this.view = v;
    const ig = v.integ;
    const left = ig.cwd ? `${v.shellName}  ·  ${ig.cwd}` : v.shellName;
    if (this.left.textContent !== left) this.left.textContent = left;

    let right = '';
    let cls = '';
    if (!ig.enabled) {
      right = v.shellKind ? '' : '无 shell 集成';
    } else if (ig.phase === 'running') {
      right = `▶ ${ig.cmd || '运行中'}  ${fmtDur(Date.now() - ig.startedAt)}`;
      cls = 'running';
    } else if (ig.lastExit !== undefined) {
      if (ig.lastExit === null) {
        right = `上条命令 ${fmtDur(ig.lastDurMs)}`;
      } else if (ig.lastExit === 0) {
        right = `✓ 0  ${fmtDur(ig.lastDurMs)}`;
        cls = 'ok';
      } else {
        right = `✗ ${ig.lastExit}  ${fmtDur(ig.lastDurMs)}`;
        cls = 'fail';
      }
    }
    if (this.right.textContent !== right) this.right.textContent = right;
    if (this.right.dataset.state !== cls) this.right.dataset.state = cls;

    // Tick the elapsed time only while the visible tab runs something.
    if (ig.phase === 'running' && !this.ticker) {
      this.ticker = window.setInterval(() => this.view && this.render(this.view), 1000);
    } else if (ig.phase !== 'running' && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = 0;
    }
  }
}
