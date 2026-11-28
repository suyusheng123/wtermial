// End-to-end checks of shell integration in the real window. Started with
// WTERM_STRESS='{"selftest":true}' (results go to WTERM_STRESS_OUT).
import { GetConfig, GetEndpoint, ResetConfig, SearchHistory, Stats, ToolPath, WriteConfigForTest } from '../wailsjs/go/main/App';
import { ClipboardGetText } from '../wailsjs/runtime/runtime';
import { settings } from './settings';
import type { TabManager } from './tabs';
import type { TermView } from './termView';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, cond: () => boolean, ms = 15000) {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
}

function pressEnter(v: TermView) {
  const ta = v.term.textarea!;
  ta.focus();
  ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
}

/** Type a command like a user and wait for it to finish. */
async function runCmd(v: TermView, line: string) {
  await until('prompt before ' + line, () => v.integ.phase === 'input');
  const blocksBefore = v.integ.blockCount;
  const runs = v.integ.runs;
  v.term.input(line, true);
  await sleep(60); // let the echo render (cmd reads the line from screen)
  pressEnter(v);
  // Wait for this command's own start, then for the next prompt.
  await until('running ' + line, () => v.integ.runs > runs, 10000);
  await until('done ' + line, () => v.integ.phase === 'input', 20000);
  await sleep(120); // marker settles after output
  return { exit: v.integ.lastExit, blocks: v.integ.blockCount - blocksBefore };
}

function label(tabs: TabManager, v: TermView) {
  return tabs.tabs.find((t) => t.view === v)?.el.querySelector('.label')?.textContent ?? '';
}

export async function selftest(tabs: TabManager) {
  const results: Record<string, unknown> = {};
  const fails: string[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    results[name] = ok ? 'ok' : { fail: detail };
    if (!ok) fails.push(name);
  };
  const sb = () => document.getElementById('statusbar')!.textContent ?? '';

  // --- PowerShell -------------------------------------------------------
  const ps = await tabs.newTab('powershell');
  await until('ps prompt', () => ps.integ.phase === 'input', 20000);
  check('ps.cwd', /^[A-Z]:\\/i.test(ps.integ.cwd), ps.integ.cwd);
  check('ps.label.home', label(tabs, ps) === '~', label(tabs, ps));
  let r = await runCmd(ps, 'cd $env:TEMP');
  check('ps.cd.exit0', r.exit === 0, r);
  check('ps.cd.cwd', /temp$/i.test(ps.integ.cwd), ps.integ.cwd);
  check('ps.label.folder', /^temp$/i.test(label(tabs, ps)), label(tabs, ps));
  r = await runCmd(ps, 'cmd /c exit 4');
  check('ps.exit4', r.exit === 4, r);
  check('ps.status.fail', sb().includes('✗ 4'), sb());
  r = await runCmd(ps, 'Write-Output "中文 ok"');
  check('ps.exit0', r.exit === 0, r);
  check('ps.blocks', ps.integ.blockCount >= 3, ps.integ.blockCount);
  // Every mark must sit on a prompt line ("PS C:\...> cmd").
  const psLines = ps.integ.blockLines();
  check('ps.blocks.onPrompt', psLines.length > 0 && psLines.every((l) => /^PS [A-Z]:\\/i.test(l)), psLines);

  // Running label + status while a command is in progress.
  await until('ps prompt', () => ps.integ.phase === 'input');
  ps.term.input('Start-Sleep -Milliseconds 1500', true);
  pressEnter(ps);
  await until('ps running', () => ps.integ.phase === 'running');
  // Enter marks it running at once; the command name follows with the shell's marker.
  await until('ps label', () => label(tabs, ps) === 'Start-Sleep', 1200).catch(() => undefined);
  check('ps.label.running', label(tabs, ps) === 'Start-Sleep', label(tabs, ps));
  check('ps.status.running', sb().includes('▶ Start-Sleep'), sb());
  await until('ps sleep done', () => ps.integ.phase === 'input', 10000);

  // Jump to previous command scrolls the viewport.
  // Output must come from the shell: writing into xterm directly would put
  // it out of sync with ConPTY's screen.
  await runCmd(ps, '1..60 | ForEach-Object { "filler $_" }');
  const bottom = ps.term.buffer.active.viewportY;
  ps.integ.jump(-1);
  check('ps.jump', ps.term.buffer.active.viewportY < bottom, { bottom, now: ps.term.buffer.active.viewportY });
  ps.term.scrollToBottom();

  // Multi-line paste at the prompt asks first.
  await until('ps prompt before paste', () => ps.integ.phase === 'input');
  const dt = new DataTransfer();
  dt.setData('text/plain', 'echo one\necho two\n');
  const pev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  ps.term.textarea!.dispatchEvent(pev);
  await sleep(50);
  const modal = document.querySelector('.modal');
  check('paste.guard', !!modal, {
    phase: ps.integ.phase,
    prevented: pev.defaultPrevented,
    data: pev.clipboardData?.getData('text/plain'),
  });
  (document.querySelector('.modal-actions button') as HTMLButtonElement | null)?.click(); // cancel
  check('paste.cancelled', !document.querySelector('.modal'));

  // --- cmd --------------------------------------------------------------
  const cmd = await tabs.newTab('cmd');
  await until('cmd prompt', () => cmd.integ.phase === 'input', 10000);
  r = await runCmd(cmd, 'echo selftest-cmd-line');
  check('cmd.done', r.exit === null, r);
  check('cmd.status', sb().includes('上条命令'), sb());
  r = await runCmd(cmd, 'dir /b');
  const cmdLines = cmd.integ.blockLines();
  check('cmd.blocks.onPrompt', cmdLines.length >= 2 && cmdLines.every((l) => /^[A-Z]:\\.*>/i.test(l)), cmdLines);

  // --- Git Bash (optional) -----------------------------------------------
  if (tabs.shellList.some((s) => s.id === 'gitbash')) {
    const gb = await tabs.newTab('gitbash');
    await until('bash prompt', () => gb.integ.phase === 'input', 30000);
    r = await runCmd(gb, 'false');
    check('bash.exit1', r.exit === 1, r);
  }

  // --- history ------------------------------------------------------------
  await sleep(300);
  const hist = (await SearchHistory({ text: 'selftest-cmd', cwd: '', failedOnly: false, since: 0, limit: 10 })) ?? [];
  check('history.cmd', hist.some((e) => e.command === 'echo selftest-cmd-line' && e.shell === 'cmd'), hist);
  const failed = (await SearchHistory({ text: '', cwd: '', failedOnly: true, since: 0, limit: 10 })) ?? [];
  check('history.failed', failed.some((e) => e.command === 'cmd /c exit 4' && e.exitCode === 4), failed);
  const zh = (await SearchHistory({ text: '中文', cwd: '', failedOnly: false, since: 0, limit: 10 })) ?? [];
  check('history.chinese', zh.some((e) => e.command === 'Write-Output "中文 ok"'), zh);

  await m3(tabs, ps, cmd, check);
  results['m4'] = await m4(tabs, ps, cmd, check);
  await m5(tabs, ps, cmd, check);
  await m6(tabs, ps, cmd, check);
  await m7(tabs, ps, check);
  await m8(tabs, cmd, check);

  return { passed: fails.length === 0, fails, results };
}

/** Same checksum as cmd/tuiedit. */
function tuiSum(s: string) {
  let n = 0;
  for (const c of s) n = (n * 31 + c.codePointAt(0)!) % 1000003;
  return n;
}

/** M8: deleting a selection inside a running program's input box (AI CLIs). */
async function m8(tabs: TabManager, cmd: TermView, check: (n: string, ok: boolean, d?: unknown) => void) {
  await m8run(tabs, cmd, check, "tui", "");
  await m8run(tabs, cmd, check, "tuiInk", " -ink"); // hidden cursor, drawn by the program (Claude Code)
  // Ink-like input reading: several keys in one read are dropped as "text".
  await m8run(tabs, cmd, check, "tuiChunky", " -ink -chunky");
  // Slow redraw: a key arriving before the previous one is drawn is lost.
  await m8run(tabs, cmd, check, "tuiLossy", " -ink -lossy");
}

async function m8run(tabs: TabManager, cmd: TermView, check0: (n: string, ok: boolean, d?: unknown) => void, prefix: string, args: string) {
  const check = (n: string, ok: boolean, d?: unknown) => check0(n.replace(/^tui/, prefix), ok, d);
  const tool = await ToolPath('tuiedit');
  if (!tool) {
    check('tui.tool', false, 'build/tools/tuiedit.exe missing');
    return;
  }
  tabs.activateView(cmd);
  await until('cmd prompt', () => cmd.integ.phase === 'input');
  cmd.term.input(`"${tool}"${args}`, true);
  await sleep(60);
  pressEnter(cmd);
  const t = cmd.term;
  const screen = () => {
    const b = t.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? '');
    return out;
  };
  const status = () => screen().filter((l) => l.startsWith('len=')).pop() ?? '';
  const want = (s: string) => `len=${[...s].length} sum=${tuiSum(s)}`;
  const boxRow = () => screen().map((l, i) => (l.startsWith('> ') ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
  const setText = async (s: string) => {
    t.input('\x0c', true); // tuiedit: Ctrl+L clears the input
    await sleep(100);
    await until('cleared', () => status() === want(''), 4000).catch(() => undefined);
    t.input(s, true);
    await until('typed', () => status() === want(s), 4000).catch(() => undefined);
  };
  await until('editor up', () => status() === want(''), 8000).catch(() => undefined);
  check('tui.running', cmd.integ.phase !== 'input' && status() === want(''), { phase: cmd.integ.phase, status: status() });

  // Single row, cursor at the end.
  await setText('hello wonderful world');
  let row = boxRow();
  t.select(2 + 6, row, 10); // "wonderful "
  let ok = await tabs.deleteSelectionTui(cmd);
  await until('deleted', () => status() === want('hello world'), 3000).catch(() => undefined);
  check('tui.delete', ok && status() === want('hello world'), { ok, status: status(), row: screen()[row] });

  // Cursor in the middle, selection to the right of it, via the Delete key.
  for (let i = 0; i < 8; i++) {
    t.input('\x1b[D', true); // one key per read, as typing does
    await sleep(60); // slower than the slowest redraw we simulate
  }
  await sleep(200); // cursor after "hel"
  row = boxRow();
  t.select(2 + 6, row, 5); // "world"
  key(t.textarea!, 'Delete');
  await until('deleted right', () => status() === want('hello '), 3000).catch(() => undefined);
  check('tui.deleteKey', status() === want('hello '), status());
  await sleep(1000); // the key handler's edit finishes its last screen check

  // Wide characters count as one character each.
  await setText('你好世界 abc');
  row = boxRow();
  t.select(2 + 4, row, 4); // "世界"
  ok = await tabs.deleteSelectionTui(cmd);
  await until('cjk', () => status() === want('你好 abc'), 3000).catch(() => undefined);
  check('tui.cjk', ok && status() === want('你好 abc'), { ok, status: status() });

  // Across wrapped rows (the editor wraps at 40 columns).
  const long = Array.from({ length: 100 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
  await setText(long);
  row = boxRow();
  t.select(2 + 30, row, t.cols - 32 + 12); // chars 30..49: end of row 1 + start of row 2
  ok = await tabs.deleteSelectionTui(cmd);
  const expect = long.slice(0, 30) + long.slice(50);
  await until('multirow', () => status() === want(expect), 4000).catch(() => undefined);
  check('tui.multiRow', ok && status() === want(expect), { ok, status: status(), want: want(expect) });

  // A selection in the output (above the input box) is not deleted.
  await setText('keep me');
  row = boxRow();
  t.select(0, row - 1, 6);
  ok = await tabs.deleteSelectionTui(cmd);
  await sleep(300);
  check('tui.outputReadOnly', !ok && status() === want('keep me'), { ok, status: status() });
  // ...and the cursor is back where it was (the end): typing appends.
  t.input('X', true);
  await until('restored', () => status() === want('keep meX'), 3000).catch(() => undefined);
  check('tui.cursorRestored', status() === want('keep meX'), status());

  t.input('\x03', true);
  await until('editor quit', () => cmd.integ.phase === 'input', 8000).catch(() => undefined);
}

function key(target: HTMLElement, k: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) {
  const code = k.length === 1 ? (/\d/.test(k) ? `Digit${k}` : `Key${k.toUpperCase()}`) : k;
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: k,
      code,
      ctrlKey: !!mods.ctrl,
      shiftKey: !!mods.shift,
      altKey: !!mods.alt,
      keyCode:
        ({ Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 } as Record<string, number>)[k] ??
        (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0),
      bubbles: true,
      cancelable: true,
    }),
  );
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

/** M3: scrollback search, history palette, command blocks. */
async function m3(tabs: TabManager, ps: TermView, cmd: TermView, check: (n: string, ok: boolean, d?: unknown) => void) {
  // --- scrollback search ---------------------------------------------------
  tabs.activateView(ps);
  await runCmd(ps, 'Write-Output m3-needle-A; Write-Output m3-needle-B; Write-Output M3-NEEDLE-C');
  key(ps.term.textarea!, 'F', { ctrl: true, shift: true });
  check('search.open', tabs.search.isOpen);
  const si = $<HTMLInputElement>('.searchbar input');
  const setQuery = async (q: string) => {
    si.value = q;
    si.dispatchEvent(new Event('input'));
    await sleep(250);
  };
  await setQuery('m3-needle');
  // 3 on the command line + 3 in the output, case-insensitive.
  check('search.count.ci', tabs.search.result.count === 6, tabs.search.result);
  const toggles = document.querySelectorAll<HTMLButtonElement>('.searchbar .toggle');
  toggles[0].click(); // Aa
  await sleep(200);
  check('search.count.case', tabs.search.result.count === 4, tabs.search.result);
  toggles[0].click();
  toggles[2].click(); // regex
  await setQuery('needle-[ab]');
  check('search.regex', tabs.search.result.count === 4, tabs.search.result);
  await setQuery('needle-[');
  check('search.regex.invalid', si.classList.contains('invalid'));
  toggles[2].click();
  key(si, 'Escape');
  check('search.closed', !tabs.search.isOpen && document.activeElement === ps.term.textarea);

  // --- palette: Ctrl+Shift+H prefilled with the typed text, insert replaces it ----
  await until('ps prompt', () => ps.integ.phase === 'input');
  ps.term.input('Write-Out', true);
  await sleep(150);
  key(ps.term.textarea!, 'H', { ctrl: true, shift: true });
  check('palette.ctrlShiftH.open', tabs.palette.isOpen);
  const pi = $<HTMLInputElement>('.palette input');
  check('palette.prefill', pi.value === 'Write-Out', pi.value);
  pi.value = '中文';
  pi.dispatchEvent(new Event('input'));
  await sleep(300);
  check('palette.result', tabs.palette.shown[0]?.cmd === 'Write-Output "中文 ok"', tabs.palette.shown.slice(0, 3));
  key(pi, 'Enter');
  await sleep(400);
  check('palette.insert', ps.integ.currentInput() === 'Write-Output "中文 ok"', ps.integ.currentInput());
  pressEnter(ps);
  await until('inserted ran', () => ps.integ.phase === 'running' || ps.integ.lastExit === 0);
  await until('inserted done', () => ps.integ.phase === 'input');
  check('palette.insert.ran', ps.integ.lastExit === 0, ps.integ.lastExit);

  // Shift+Enter runs directly.
  await sleep(150);
  key(ps.term.textarea!, 'H', { ctrl: true, shift: true });
  pi.value = 'exit 4';
  pi.dispatchEvent(new Event('input'));
  await sleep(300);
  key(pi, 'Enter', { shift: true });
  await until('shift-enter ran', () => ps.integ.phase === 'running', 5000).catch(() => undefined);
  await until('shift-enter done', () => ps.integ.phase === 'input', 10000);
  check('palette.run', ps.integ.lastExit === 4, ps.integ.lastExit);

  // --- palette: this tab's commands, failed filter, copy output -------------
  await sleep(200);
  key(ps.term.textarea!, 'O', { ctrl: true, shift: true });
  pi.value = 'm3-needle';
  pi.dispatchEvent(new Event('input'));
  await sleep(100);
  const row = tabs.palette.shown[0];
  check('tab.list', row?.cmd.startsWith('Write-Output m3-needle-A') && row.exit === 0, tabs.palette.shown);
  key(pi, 'c', { ctrl: true });
  await sleep(150);
  const clip = await ClipboardGetText().catch(() => '');
  const direct = row?.block !== undefined ? ps.integ.blockOutput(row.block) : '(no block)';
  const buf = ps.term.buffer.active;
  const blocks = ps.integ.listBlocks().slice(-6);
  const from = Math.max(0, (blocks[3]?.line ?? 0) - 4);
  const dump: string[] = [];
  for (let y = from; y < Math.min(buf.length, from + 40); y++) dump.push(`${y}: ${buf.getLine(y)?.translateToString(true)}`);
  check('tab.blockOutput', direct === 'm3-needle-A\nm3-needle-B\nM3-NEEDLE-C', {
    direct,
    blocks: blocks.map((b) => `${b.line} ${b.cmd}`),
    dump,
  });
  check('tab.copyOutput', clip === direct, { clip, direct });
  pi.value = '';
  pi.dispatchEvent(new Event('input'));
  key(pi, 'f', { alt: true });
  await sleep(100);
  const failedRows = tabs.palette.shown;
  check(
    'tab.failedOnly',
    failedRows.length >= 2 && failedRows.every((r) => typeof r.exit === 'number' && r.exit !== 0),
    failedRows,
  );
  key(pi, 'f', { alt: true });
  key(pi, 'Escape');
  check('palette.closed', !tabs.palette.isOpen);

  // --- Ctrl+R passes through while a program runs ----------------------------
  // The program reads one key (like Claude Code would read Ctrl+R itself),
  // so the ^R is consumed by it and does not leak into PSReadLine afterwards.
  await until('ps prompt', () => ps.integ.phase === 'input');
  const runs = ps.integ.runs;
  ps.term.input('$k = [Console]::ReadKey($true); "got key " + [int]$k.KeyChar', true);
  pressEnter(ps);
  await until('program started', () => ps.integ.runs > runs);
  await sleep(300); // let ReadKey start waiting
  const wasRunning = ps.integ.phase === 'running';
  key(ps.term.textarea!, 'r', { ctrl: true });
  await until('program got ^R', () => ps.integ.phase === 'input', 5000).catch(() => undefined);
  const b = ps.term.buffer.active;
  const gotKey = [-3, -2, -1].some((d) => b.getLine(b.baseY + b.cursorY + d)?.translateToString(true) === 'got key 18');
  check('ctrlR.passthrough', wasRunning && !tabs.palette.isOpen && gotKey, {
    wasRunning,
    open: tabs.palette.isOpen,
    phase: ps.integ.phase,
    exit: ps.integ.lastExit,
    screen: [-3, -2, -1, 0].map((d) => b.getLine(b.baseY + b.cursorY + d)?.translateToString(true)),
  });
  if (tabs.palette.isOpen) key($<HTMLInputElement>('.palette input'), 'Escape');
  await until('program done', () => ps.integ.phase === 'input', 10000);

  // --- insert into cmd and bash ------------------------------------------------
  tabs.activateView(cmd);
  await until('cmd prompt', () => cmd.integ.phase === 'input');
  cmd.term.input('garbage', true);
  await sleep(150);
  key(cmd.term.textarea!, 'H', { ctrl: true, shift: true });
  pi.value = 'selftest-cmd';
  pi.dispatchEvent(new Event('input'));
  await sleep(300);
  key(pi, 'Enter');
  await sleep(400);
  check('cmd.insert', cmd.integ.readInputLine() === 'echo selftest-cmd-line', cmd.integ.readInputLine());
  cmd.term.input('\x1b[1;5F\x1b[1;5H', false);

  const gbTab = tabs.tabs.find((t) => t.view.shellKind === 'bash');
  if (gbTab) {
    const gb = gbTab.view;
    tabs.activateView(gb);
    await until('bash prompt', () => gb.integ.phase === 'input');
    gb.term.input('junk', true);
    await sleep(150);
    key(gb.term.textarea!, 'H', { ctrl: true, shift: true });
    pi.value = 'selftest-cmd';
    pi.dispatchEvent(new Event('input'));
    await sleep(300);
    key(pi, 'Enter');
    await sleep(400);
    check('bash.insert', gb.integ.currentInput() === 'echo selftest-cmd-line', gb.integ.currentInput());
  }
}

/** M4: inline completion and history prediction. */
async function m4(tabs: TabManager, ps: TermView, cmd: TermView, check: (n: string, ok: boolean, d?: unknown) => void) {
  const lat: number[] = [];
  const clear = (v: TermView) => v.term.input(v.shellKind === 'bash' ? '\x05\x15' : '\x1b[1;5F\x1b[1;5H', false);
  const typeIn = async (v: TermView, s: string) => {
    for (const ch of s) {
      v.term.input(ch, true);
      await sleep(25);
    }
  };
  const popupWith = async (v: TermView, text: string, what: string) => {
    await until(what, () => !!v.completer?.settled && !!v.completer.shown.some((i) => i.text === text), 5000).catch(
      () => undefined,
    );
    lat.push(v.completer?.lastMs ?? NaN);
    return !!v.completer?.shown.some((i) => i.text === text);
  };
  const input = (v: TermView) => v.integ.inputState()?.text ?? '';
  const settle = () => sleep(250);

  // --- default: no list while typing, ↑ browses shell history, Ctrl+Space opens it ---
  tabs.activateView(ps);
  await until('ps prompt', () => ps.integ.phase === 'input');
  clear(ps);
  await settle();
  await typeIn(ps, 'git ch');
  await sleep(400);
  check('cpl.noAutoPopup', !ps.completer?.isOpen);
  key(ps.term.textarea!, ' ', { ctrl: true });
  check('cpl.ctrlSpace', await popupWith(ps, 'checkout', 'ctrl+space popup'), ps.completer?.shown);
  key(ps.term.textarea!, 'Escape');
  clear(ps);
  await settle();
  key(ps.term.textarea!, 'ArrowUp'); // goes to PSReadLine: recalls the last command
  await sleep(400);
  {
    const b = ps.term.buffer.active;
    check('cpl.arrowUpIsHistory', !ps.completer?.isOpen && input(ps) !== '', {
      input: input(ps),
      line: b.getLine(b.baseY + b.cursorY)?.translateToString(true),
      state: ps.integ.inputState(),
      phase: ps.integ.phase,
    });
  }
  clear(ps);
  await settle();
  // The rest of M4 exercises the list while typing.
  settings.override({ completion: { ...settings.current.completion, autoPopup: true } });

  // --- PowerShell: spec subcommands, Tab / ↓ ------------------------------------
  await until('ps prompt', () => ps.integ.phase === 'input');
  clear(ps);
  await settle();
  await typeIn(ps, 'git ch');
  const shown = await popupWith(ps, 'checkout', 'git ch popup');
  check('cpl.ps.git', shown && !!ps.completer?.shown.some((i) => i.text === 'cherry-pick'), ps.completer?.shown);
  key(ps.term.textarea!, 'ArrowDown');
  key(ps.term.textarea!, 'Tab');
  await settle();
  check('cpl.ps.accept2nd', input(ps) === 'git cherry-pick ', input(ps));
  clear(ps);
  await settle();

  // --- folders: plain, then quoted with a space; cursor stays inside quotes ----------
  await runCmd(ps, String.raw`New-Item -ItemType Directory -Force 'wterm-cpl-test\sub dir' | Out-Null`);
  await typeIn(ps, 'cd wterm-cpl');
  check('cpl.dir.popup', await popupWith(ps, 'wterm-cpl-test\\', 'dir popup'), ps.completer?.shown);
  key(ps.term.textarea!, 'Tab');
  check('cpl.dir.next', await popupWith(ps, "'wterm-cpl-test\\sub dir\\'", 'subdir popup'), ps.completer?.shown);
  key(ps.term.textarea!, 'Tab');
  await settle();
  const st = ps.integ.inputState();
  check('cpl.dir.quoted', st?.text === "cd 'wterm-cpl-test\\sub dir\\'" && st.atEnd === false, st);
  pressEnter(ps);
  await until('cd done', () => /sub dir$/.test(ps.integ.cwd), 8000).catch(() => undefined);
  check('cpl.dir.cd', /wterm-cpl-test\\sub dir$/.test(ps.integ.cwd), ps.integ.cwd);
  await runCmd(ps, 'cd $env:TEMP');

  // --- Tab pressed before the list caught up with fast typing -----------------------
  await typeIn(ps, 'cd wterm');
  await popupWith(ps, 'wterm-cpl-test\\', 'fast popup');
  ps.term.input('-c', true);
  key(ps.term.textarea!, 'Tab'); // list is stale right now
  await sleep(400);
  check('cpl.fastTab', input(ps) === 'cd wterm-cpl-test\\', input(ps));
  clear(ps);
  await settle();

  // --- history prediction (ghost text) -------------------------------------------
  await typeIn(ps, 'Write-Output m3');
  await until('ghost', () => !!ps.completer?.settled && !!ps.completer.ghostText, 5000).catch(() => undefined);
  check('cpl.ghost', ps.completer?.ghostText.startsWith('-needle-A') ?? false, ps.completer?.ghostText);
  key(ps.term.textarea!, 'ArrowRight', { ctrl: true }); // one word
  await settle();
  check('cpl.ghost.word', input(ps) === 'Write-Output m3-needle-A;', input(ps));
  await until('ghost rest', () => !!ps.completer?.settled && !!ps.completer.ghostText, 3000).catch(() => undefined);
  key(ps.term.textarea!, 'ArrowRight'); // the rest
  await settle();
  check('cpl.ghost.all', input(ps) === 'Write-Output m3-needle-A; Write-Output m3-needle-B; Write-Output M3-NEEDLE-C', input(ps));
  clear(ps);
  await settle();

  // --- Esc dismisses for the current word -------------------------------------------
  await typeIn(ps, 'git c');
  await popupWith(ps, 'commit', 'git c popup');
  key(ps.term.textarea!, 'Escape');
  await typeIn(ps, 'o');
  await settle();
  check('cpl.esc', !ps.completer?.isOpen, ps.completer?.shown);
  clear(ps);
  await settle();

  // --- PowerShell TabExpansion2 for cmdlet parameters --------------------------------
  await typeIn(ps, 'Get-ChildItem -Rec');
  check('cpl.pwsh.param', await popupWith(ps, '-Recurse', 'param popup'), ps.completer?.shown);
  clear(ps);
  await settle();

  // --- nothing while a command runs ---------------------------------------------------
  ps.term.input('Start-Sleep -Milliseconds 1500', true);
  pressEnter(ps);
  await until('sleep running', () => ps.integ.phase === 'running');
  ps.completer?.schedule(0);
  await sleep(100);
  check('cpl.notWhileRunning', !ps.completer?.isOpen && !ps.completer?.ghostText);
  await until('sleep done', () => ps.integ.phase === 'input', 8000);

  // --- cmd and bash -------------------------------------------------------------------
  tabs.activateView(cmd);
  await until('cmd prompt', () => cmd.integ.phase === 'input');
  await typeIn(cmd, 'git sw');
  check('cpl.cmd.git', await popupWith(cmd, 'switch', 'cmd popup'), cmd.completer?.shown);
  key(cmd.term.textarea!, 'Tab');
  await settle();
  check('cpl.cmd.accept', input(cmd) === 'git switch ', input(cmd));
  clear(cmd);

  const gbTab = tabs.tabs.find((t) => t.view.shellKind === 'bash');
  if (gbTab) {
    const gb = gbTab.view;
    tabs.activateView(gb);
    await until('bash prompt', () => gb.integ.phase === 'input');
    clear(gb);
    await settle();
    await typeIn(gb, 'git ch');
    check('cpl.bash.git', await popupWith(gb, 'checkout', 'bash popup'), gb.completer?.shown);
    key(gb.term.textarea!, 'Tab');
    await settle();
    check('cpl.bash.accept', input(gb) === 'git checkout ', input(gb));
    clear(gb);
  }

  const ok = lat.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
  return { latencyMs: { n: ok.length, p50: ok[ok.length >> 1], max: ok[ok.length - 1] } };
}

/** M5: settings, themes, split panes, notifications. */
async function m5(tabs: TabManager, ps: TermView, cmd: TermView, check: (n: string, ok: boolean, d?: unknown) => void) {
  // --- bundled ConPTY is active: OpenConsole.exe hosts the consoles ----------------
  const ep = await GetEndpoint();
  const st = (await Stats()) as { mem: { conhosts: number } };
  check('conpty.bundled', ep.conpty === 'bundled' && ep.buildNumber >= 21376 && st.mem.conhosts > 0, {
    conpty: ep.conpty,
    build: ep.buildNumber,
    conhosts: st.mem.conhosts,
  });

  const original = { ...settings.current };
  const cssVar = (n: string) => document.documentElement.style.getPropertyValue(n).trim();

  // --- themes apply to terminals and chrome ---------------------------------------
  tabs.activateView(ps);
  await until('ps prompt', () => ps.integ.phase === 'input');
  settings.override({ theme: 'light' });
  await sleep(100);
  check('theme.light.term', ps.term.options.theme?.background === '#fafafa', ps.term.options.theme?.background);
  check('theme.light.ui', cssVar('--bg') === '#fafafa', cssVar('--bg'));
  settings.override({ theme: 'mine', themes: { mine: { background: '#102030', red: '#ff0000', 'ui.accent': '#00ff00' } } });
  await sleep(100);
  check(
    'theme.custom',
    ps.term.options.theme?.background === '#102030' && ps.term.options.theme?.red === '#ff0000' && cssVar('--accent') === '#00ff00',
    { bg: ps.term.options.theme?.background, accent: cssVar('--accent') },
  );
  settings.override({ theme: 'dark', themes: {} });

  // --- live reload: edit the file on disk, the watcher pushes it to the UI ----------
  await WriteConfigForTest(JSON.stringify({ theme: 'contrast', fontSize: 15 }));
  await until('config event', () => settings.current.theme === 'contrast', 5000).catch(() => undefined);
  await sleep(100);
  check('config.liveReload', ps.term.options.theme?.background === '#000000' && ps.term.options.fontSize === 15, {
    theme: settings.current.theme,
    font: ps.term.options.fontSize,
  });
  await WriteConfigForTest('{"theme": ');
  await until('config error', () => settings.error !== '', 5000).catch(() => undefined);
  check('config.badEditKeepsLast', settings.error !== '' && settings.current.theme === 'contrast', settings.error);
  await WriteConfigForTest(JSON.stringify({}));
  await until('config reset', () => settings.current.theme === 'dark' && settings.error === '', 5000).catch(() => undefined);
  check('config.reset', settings.current.fontSize === 14 && ps.term.options.fontSize === 14);

  // --- completion can be turned off -------------------------------------------------
  settings.override({ completion: { enabled: false, ghost: false } as typeof original.completion });
  ps.term.input('git ch', true);
  await sleep(500);
  check('settings.completionOff', !ps.completer?.isOpen && !ps.completer?.ghostText);
  ps.term.input('\x1b[1;5F\x1b[1;5H', false);
  settings.override({ completion: original.completion });
  await sleep(200);

  // --- split panes ------------------------------------------------------------------
  const tab = tabs.find(ps)!;
  await tabs.split('row');
  const right = tab.focused;
  check('split.row', tab.leaves().length === 2 && right !== ps && tab.body.querySelector('.split.row') !== null);
  await until('right prompt', () => right.integ.phase === 'input', 20000).catch(() => undefined);
  check('split.cwd', right.integ.cwd.toLowerCase() === ps.integ.cwd.toLowerCase(), { left: ps.integ.cwd, right: right.integ.cwd });
  const wL = ps.el.parentElement!.clientWidth;
  const wR = right.el.parentElement!.clientWidth;
  check('split.sizes', Math.abs(wL - wR) < 12 && right.cols > 10, { wL, wR, cols: right.cols });
  key(right.term.textarea!, 'ArrowLeft', { alt: true });
  check('split.focusLeft', tab.focused === ps, tab.focused === right ? 'right' : 'other');
  key(ps.term.textarea!, 'ArrowRight', { alt: true });
  check('split.focusRight', tab.focused === right);
  await tabs.split('col');
  const bottom = tab.focused;
  check('split.col', tab.leaves().length === 3 && tab.body.querySelector('.split.col') !== null);
  await until('bottom prompt', () => bottom.integ.phase === 'input', 20000).catch(() => undefined);
  key(bottom.term.textarea!, 'ArrowUp', { alt: true });
  check('split.focusUp', tab.focused === right);
  tabs.closePane(bottom);
  tabs.closePane(right);
  await sleep(200);
  check('split.closed', tab.leaves().length === 1 && tab.focused === ps && !tab.body.querySelector('.split'), tab.leaves().length);
  check('split.fullWidth', Math.abs(ps.el.parentElement!.clientWidth - tab.body.clientWidth) < 4);

  // --- notifications from a background tab --------------------------------------------
  tabs.activateView(cmd);
  await sleep(200);
  const psTab = tabs.find(ps)!;
  const runHidden = async (line: string) => {
    await until('ps prompt', () => ps.integ.phase === 'input', 10000);
    const runs = ps.integ.runs;
    ps.term.input(line + '\r', true);
    await until('ps ran', () => ps.integ.runs > runs, 10000);
    await until('ps done', () => ps.integ.phase === 'input', 15000);
    await sleep(300);
  };
  const esc = '$([char]27)';
  const bel = '$([char]7)';
  psTab.el.classList.remove('attention');
  await runHidden(`[Console]::Write("${esc}]9;wterm-notify-test${bel}")`);
  const toasted = [...document.querySelectorAll('.toast')].some((t) => t.textContent?.includes('wterm-notify-test'));
  check('notify.osc9', psTab.el.classList.contains('attention'), { toasted });
  results5.toastSeen = toasted;

  await runHidden(`[Console]::Write("${esc}]9;4;1;40${bel}")`);
  check('notify.progress', psTab.progressEl.dataset.state === '1' && psTab.progressEl.style.width === '40%', {
    state: psTab.progressEl.dataset.state,
    width: psTab.progressEl.style.width,
  });
  await runHidden(`[Console]::Write("${esc}]9;4;0;0${bel}")`);
  check('notify.progressCleared', psTab.progressEl.dataset.state === '0');

  psTab.el.classList.remove('attention');
  await runHidden(`[Console]::Write("${bel}")`);
  check('notify.bell', psTab.el.classList.contains('attention'));

  psTab.el.classList.remove('attention');
  settings.override({ notifications: { ...original.notifications, longCommandSeconds: 1 } });
  await runHidden('Start-Sleep -Milliseconds 1300');
  check('notify.longCommand', psTab.el.classList.contains('attention'));
  settings.override({ notifications: original.notifications });

  tabs.activateView(ps);
  check('notify.clearedOnActivate', !psTab.el.classList.contains('attention'));
}

const results5: { toastSeen?: boolean } = {};

/** Fixes from user feedback: keys, Git Bash paths, drag layout, settings window. */
async function m6(tabs: TabManager, ps: TermView, cmd: TermView, check: (n: string, ok: boolean, d?: unknown) => void) {
  const input = (v: TermView) => v.integ.inputState()?.text ?? '';
  const BS = String.fromCharCode(92); // backslash

  // --- Ctrl+F opens find (IMEs may swallow Ctrl+Shift+F) ------------------------
  tabs.activateView(ps);
  await until('ps prompt', () => ps.integ.phase === 'input');
  key(ps.term.textarea!, 'f', { ctrl: true });
  check('keys.ctrlF.search', tabs.search.isOpen);
  key($<HTMLInputElement>('.searchbar input'), 'Escape');

  // --- Ctrl+R stays with the shell --------------------------------------------------
  tabs.activateView(cmd);
  await until('cmd prompt', () => cmd.integ.phase === 'input');
  cmd.term.textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', ctrlKey: true, bubbles: true, cancelable: true }));
  check('keys.ctrlR.shell', !tabs.palette.isOpen);
  cmd.term.input('\x1b[1;5F\x1b[1;5H', false);

  // --- Git Bash: Windows paths are quoted on Enter and on paste -----------------------
  const gbTab = tabs.tabs.find((t) => t.view.shellKind === 'bash');
  if (gbTab) {
    const gb = gbTab.view;
    tabs.activateView(gb);
    await until('bash prompt', () => gb.integ.phase === 'input');
    gb.term.input('\x05\x15', false);
    await sleep(200);
    gb.term.input(['cd C:', 'Windows', 'System32'].join(BS), true);
    await sleep(200);
    pressEnter(gb);
    await until('bash cd', () => /System32$/i.test(gb.integ.cwd), 8000).catch(() => undefined);
    check('bash.cdWindowsPath', /^C:\/Windows\/System32$/i.test(gb.integ.cwd), gb.integ.cwd);
    await until('bash prompt', () => gb.integ.phase === 'input');
    gb.term.input('cd C:' + BS + 'Program Files', true);
    await sleep(200);
    const seenBeforeEnter = { input: gb.integ.currentInput(), state: gb.integ.inputState(), phase: gb.integ.phase };
    pressEnter(gb);
    await until('bash cd spaces', () => /Program Files$/i.test(gb.integ.cwd), 8000).catch(() => undefined);
    check('bash.cdPathWithSpaces', /^C:\/Program Files$/i.test(gb.integ.cwd), { cwd: gb.integ.cwd, seenBeforeEnter });
    await until('bash prompt', () => gb.integ.phase === 'input');
    await sleep(200);
    const pasted = ['C:', 'Program Files', 'Git'].join(BS);
    const dt = new DataTransfer();
    dt.setData('text/plain', pasted);
    gb.term.textarea!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await sleep(300);
    check('bash.pasteQuoted', input(gb) === `'${pasted}'`, input(gb));
    gb.term.input('\x05\x15', false);
  }

  // --- drag layout ---------------------------------------------------------------------
  tabs.activateView(ps);
  const tab = tabs.find(ps)!;
  const count0 = tabs.tabs.length;
  await tabs.split('row');
  const right = tab.focused;
  await until('right prompt', () => right.integ.phase === 'input', 20000).catch(() => undefined);
  // Move the right pane above the left one: the layout becomes a column.
  tabs.movePane(tab.leafOf(right)!, tab.leafOf(ps)!, 'top');
  await sleep(150);
  const col = tab.body.querySelector('.split.col');
  check('drag.movePane', !!col && col.firstElementChild === tab.leafOf(right)!.el);
  check('drag.movePane.alive', right.term.element?.isConnected === true && right.visible);
  // Pane -> a tab of its own.
  tabs.paneToNewTab(tab.leafOf(right)!, tabs.tabs.length);
  check('drag.paneToTab', tabs.tabs.length === count0 + 1 && tab.leaves().length === 1 && tabs.active?.view === right);
  // Real mouse drag: the new tab's header onto the right half of ps's pane.
  tabs.activateView(ps);
  await sleep(150);
  const src = tabs.find(right)!;
  const hr = src.el.getBoundingClientRect();
  const pr = tab.leafOf(ps)!.el.getBoundingClientRect();
  const mouse = (type: string, x: number, y: number, target: EventTarget = document) =>
    target.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true }));
  mouse('mousedown', hr.left + 10, hr.top + 10, src.el);
  mouse('mousemove', hr.left + 40, hr.top + 40);
  mouse('mousemove', pr.right - 20, pr.top + pr.height / 2);
  const overlayShown = !$<HTMLDivElement>('.pane-drop-overlay').hidden;
  mouse('mouseup', pr.right - 20, pr.top + pr.height / 2);
  await sleep(200);
  check('drag.tabIntoPane', overlayShown && tabs.tabs.length === count0 && tab.leaves().length === 2 && !!tab.body.querySelector('.split.row'), {
    overlayShown,
    tabs: tabs.tabs.length,
    panes: tab.leaves().length,
  });
  // Real mouse drag to reorder: ps's tab to the end of the strip.
  const order0 = tabs.tabs.indexOf(tab);
  const last = tabs.tabs[tabs.tabs.length - 1].el.getBoundingClientRect();
  const tr = tab.el.getBoundingClientRect();
  mouse('mousedown', tr.left + 10, tr.top + 10, tab.el);
  mouse('mousemove', tr.left + 30, tr.top + 10);
  mouse('mousemove', last.right - 2, last.top + 10);
  mouse('mouseup', last.right - 2, last.top + 10);
  await sleep(100);
  check('drag.reorder', tabs.tabs.indexOf(tab) === tabs.tabs.length - 1 && order0 !== tabs.tabs.length - 1, {
    from: order0,
    to: tabs.tabs.indexOf(tab),
  });
  tabs.closePane(right);
  await sleep(200);

  // --- settings window --------------------------------------------------------------
  tabs.activateView(ps);
  key(ps.term.textarea!, ',', { ctrl: true });
  const win = $<HTMLDivElement>('.settings-overlay');
  check('settings.open', !win.hidden);
  await until('fonts listed', () => (win.querySelector('select') as HTMLSelectElement | null)?.disabled === false, 5000).catch(() => undefined);
  const fontSel = win.querySelector('select') as HTMLSelectElement;
  check('settings.fonts', fontSel.options.length > 2 && [...fontSel.options].some((o) => o.value === 'Consolas'), fontSel.options.length);
  const plus = [...win.querySelectorAll('.stepper button')].find((b) => b.textContent === '+') as HTMLButtonElement;
  const size0 = settings.current.fontSize;
  plus.click();
  await until('saved', () => settings.current.fontSize === size0 + 1, 3000).catch(() => undefined);
  const onDisk = (await GetConfig()).config.fontSize;
  check('settings.fontSize', ps.term.options.fontSize === size0 + 1 && onDisk === size0 + 1, { term: ps.term.options.fontSize, onDisk });
  (win.querySelectorAll('.theme-card')[1] as HTMLButtonElement).click(); // light
  await until('theme saved', () => settings.current.theme === 'light', 3000).catch(() => undefined);
  check('settings.theme', ps.term.options.theme?.background === '#fafafa' && (await GetConfig()).config.theme === 'light');
  (win.querySelector('.settings-nav button[data-id="completion"]') as HTMLButtonElement).click();
  check('settings.autoPopupShown', win.querySelectorAll('.switch input').length >= 3);
  key(win.querySelector('.settings') as HTMLElement, 'Escape');
  check('settings.closed', win.hidden);
  const reset = await ResetConfig();
  settings.applySaved(reset);
  check('settings.reset', reset.config.fontSize === 14 && reset.config.theme === 'dark' && reset.config.completion.enabled);
}

/** Selection menus, Notepad-style editing, pane close button, shortcut panel. */
async function m7(tabs: TabManager, ps: TermView, check: (n: string, ok: boolean, d?: unknown) => void) {
  const input = () => ps.integ.inputState()?.text ?? '';
  const clear = () => ps.term.input('\x1b[1;5F\x1b[1;5H', false);
  tabs.activateView(ps);
  await until('ps prompt', () => ps.integ.phase === 'input');
  clear();
  await sleep(300);
  const typeLine = async (s: string) => {
    ps.term.input(s, true);
    await until('typed ' + s, () => input() === s, 3000).catch(() => undefined);
  };
  /** Select `len` characters of the command line starting at character `from` (ASCII only). */
  const selectInput = (from: number, len: number) => {
    const buf = ps.term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    const st = ps.integ.inputState();
    if (!st) return;
    const startCol = buf.cursorX - (st.cursor - from);
    ps.term.select(startCol, row, len);
  };

  // The settings checks before this changed the font size (= a resize while
  // this prompt was open): the command line must still be tracked.
  await typeLine('echo hello world');
  check('input.afterResize', ps.integ.inputState()?.text === 'echo hello world', ps.integ.inputState());

  // Delete removes the selected characters, wherever the cursor is.
  selectInput(5, 6); // "hello "
  key(ps.term.textarea!, 'Delete');
  await until('deleted', () => input() === 'echo world', 3000).catch(() => undefined);
  check('edit.delete', input() === 'echo world', input());
  // Typing replaces the selection.
  selectInput(5, 5); // "world"
  key(ps.term.textarea!, 'X');
  ps.term.input('X', true); // the character itself (a real keypress sends it via xterm)
  await until('replaced', () => input() === 'echo X', 3000).catch(() => undefined);
  check('edit.typeReplaces', input() === 'echo X', input());
  // Ctrl+X cuts.
  selectInput(0, 4); // "echo"
  key(ps.term.textarea!, 'x', { ctrl: true });
  await until('cut', () => input() === ' X', 3000).catch(() => undefined);
  const clip = await ClipboardGetText().catch(() => '');
  check('edit.cut', input() === ' X' && clip === 'echo', { input: input(), clip });
  clear();
  await sleep(300);

  // Output stays read-only: Delete with a selection in the output does nothing.
  const buf = ps.term.buffer.active;
  ps.term.select(0, buf.baseY + buf.cursorY - 1, 5);
  await typeLine('keep');
  ps.term.select(0, buf.baseY + buf.cursorY - 1, 5); // re-select output after typing
  const handled = tabs.deleteSelection(ps);
  check('edit.outputReadOnly', !handled && input() === 'keep', { handled, input: input() });
  ps.term.clearSelection();
  clear();
  await sleep(300);

  // Selection toolbar after a mouse selection inside the command line.
  await typeLine('echo menu test');
  selectInput(5, 4);
  const pane = tabs.find(ps)!.leafOf(ps)!.el;
  const r = pane.getBoundingClientRect();
  pane.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true, clientX: r.left + 100, clientY: r.top + 100 }));
  await sleep(100);
  const selMenu = $<HTMLDivElement>('.sel-menu');
  const selLabels = [...selMenu.querySelectorAll('button')].map((b) => b.textContent);
  check('menu.selection', !selMenu.hidden && selLabels.includes('复制') && selLabels.includes('删除'), {
    selLabels,
    sel: ps.term.getSelectionPosition(),
    selText: ps.term.getSelection(),
    inInput: ps.integ.selectionInInput(),
    state: ps.integ.inputState(),
    cursor: [ps.term.buffer.active.cursorX, ps.term.buffer.active.baseY + ps.term.buffer.active.cursorY],
  });
  // Its "删除" button deletes like the Delete key.
  [...selMenu.querySelectorAll('button')].find((b) => b.textContent === '删除')?.click();
  await until('menu delete', () => input() === 'echo  test', 3000).catch(() => undefined);
  check('menu.selection.delete', input() === 'echo  test', input());
  clear();
  await sleep(300);

  // Right-click menu.
  pane.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: r.left + 80, clientY: r.top + 80 }));
  const ctx = $<HTMLDivElement>('.ctx-menu');
  const ctxLabels = [...ctx.querySelectorAll('.ctx-item span:first-child')].map((s) => s.textContent);
  check('menu.context', !ctx.hidden && ['复制', '粘贴', '全选', '查找…', '向右分屏', '快捷键…'].every((l) => ctxLabels.includes(l)), ctxLabels);
  ctx.querySelector<HTMLButtonElement>('.ctx-item:not(:disabled)')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check('menu.context.closed', ctx.hidden);

  // Pane close button.
  const tab = tabs.find(ps)!;
  await tabs.split('row');
  const right = tab.focused;
  await until('right prompt', () => right.integ.phase === 'input', 20000).catch(() => undefined);
  const btn = tab.leafOf(right)!.el.querySelector<HTMLButtonElement>('.pane-close')!;
  const visible = getComputedStyle(btn).display !== 'none';
  btn.click();
  await sleep(200);
  check('pane.closeButton', visible && tab.leaves().length === 1 && tab.focused === ps, { visible, panes: tab.leaves().length });

  // Shortcut reference: Ctrl+Shift+/ opens it, the filter narrows it, Esc closes.
  ps.term.textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: '?', code: 'Slash', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  const sc = $<HTMLDivElement>('.shortcuts-overlay');
  const all = sc.querySelectorAll('.sc-desc').length;
  const filter = sc.querySelector('input') as HTMLInputElement;
  filter.value = '分屏';
  filter.dispatchEvent(new Event('input'));
  const some = sc.querySelectorAll('.sc-desc').length;
  check('shortcuts.panel', !sc.hidden && all > 30 && some > 0 && some < all, { all, some });
  key(filter, 'Escape');
  check('shortcuts.closed', sc.hidden);

  // Ctrl+mouse wheel zooms; Ctrl+= no longer does (it goes to the shell).
  const size0 = ps.term.options.fontSize ?? 14;
  const paneEl = tabs.find(ps)!.leafOf(ps)!.el;
  paneEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
  check('zoom.wheelIn', ps.term.options.fontSize === size0 + 1, ps.term.options.fontSize);
  await sleep(60);
  paneEl.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true }));
  check('zoom.wheelOut', ps.term.options.fontSize === size0, ps.term.options.fontSize);
  key(ps.term.textarea!, '=', { ctrl: true });
  check('zoom.ctrlEqualsNotZoom', ps.term.options.fontSize === size0, ps.term.options.fontSize);
  paneEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
  tabs.zoom(null);
  check('zoom.reset', ps.term.options.fontSize === size0 && tabs.zoomDelta === 0);
  clear();

  // Settings → 通知 has a working test button and the explanation.
  tabs.openSettings();
  const win = $<HTMLDivElement>('.settings-overlay');
  (win.querySelector('.settings-nav button[data-id="notify"]') as HTMLButtonElement).click();
  const testBtn = [...win.querySelectorAll('button')].find((b) => b.textContent === '发送测试通知') as HTMLButtonElement | undefined;
  testBtn?.click(); // automated runs: the backend skips the real toast
  await sleep(300);
  const note = testBtn?.parentElement?.querySelector('.set-hint')?.textContent ?? '';
  check('notify.testButton', !!testBtn && note.startsWith('已发送'), note);
  check('notify.help', (win.querySelector('.set-help')?.textContent ?? '').includes('Claude Code 默认不会发通知'));
  key(win.querySelector('.settings') as HTMLElement, 'Escape');
}
