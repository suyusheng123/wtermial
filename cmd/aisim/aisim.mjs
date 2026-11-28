// Load simulator for WTerm: behaves like an Ink-based AI CLI (Claude Code,
// Gemini CLI) while it works. It keeps a ~200 MB JS heap alive, redraws a
// dynamic region (spinner, status, input box) ~12 times a second the way
// Ink's log-update does (erase every line, write them all again) and now
// and then streams a paragraph of answer text above it.
//   node aisim.mjs [seconds] [heapMB]
// Variants (env): AISIM_STILL no redraws, AISIM_FROZEN identical frames,
// AISIM_ASCII ascii spinner, AISIM_PLAIN ascii only, AISIM_NORULE,
// AISIM_NODIM, AISIM_NOERASE, AISIM_SHOWCURSOR.
const E = process.env;
const seconds = Number(process.argv[2] ?? 60);
const heapMB = Number(process.argv[3] ?? 200);

// Live heap of small objects, like a long chat session's state.
const heap = [];
for (let i = 0; i < heapMB * 1024 * 4; i++) heap.push({ i, s: 'x'.repeat(200), t: Date.now() });
setInterval(() => {
  // Churn: replace some objects so the GC has work, as a real app does.
  for (let k = 0; k < 2000; k++) heap[(Math.random() * heap.length) | 0] = { s: 'y'.repeat(200), t: Date.now() };
}, 100);

const cols = process.stdout.columns || 120;
const spin = E.AISIM_ASCII ? ['|', '/', '-', '+'] : ['✻', '✶', '✳', '✢', '·', '✢', '✳', '✶'];
const words = 'the terminal renders streaming output while the model is thinking about how to refactor this module safely'.split(' ');
let frame = 0;
let prevLines = 0;
const t0 = Date.now();

const rule = () => (E.AISIM_NORULE ? '' : (E.AISIM_NODIM ? '' : '\x1b[2m') + '─'.repeat(cols - 1) + '\x1b[0m');
function region() {
  const f = E.AISIM_FROZEN ? 0 : frame;
  const s = spin[f % spin.length];
  const secs = E.AISIM_FROZEN ? 7 : ((Date.now() - t0) / 1000) | 0;
  return [
    `\x1b[38;5;174m${s} Thinking…\x1b[0m \x1b[2m(${secs}s · ↑ ${(f * 37) % 9000} tokens · esc to interrupt)\x1b[0m`,
    '',
    rule(),
    '> \x1b[7m \x1b[27m',
    rule(),
    '  \x1b[2m? for shortcuts\x1b[0m' + ' '.repeat(Math.max(0, cols - 40)) + '\x1b[2mcontext left: 81%\x1b[0m',
  ];
}

function draw(streamed = '') {
  let out = '';
  // log-update: erase the previous frame line by line, then write it again.
  if (E.AISIM_NOERASE) out += prevLines > 1 ? `\x1b[${prevLines - 1}A` : '';
  else for (let i = 0; i < prevLines; i++) out += '\x1b[2K' + (i < prevLines - 1 ? '\x1b[1A' : '');
  out += '\r';
  if (streamed) out += streamed + '\n';
  const lines = region();
  out += lines.join('\n');
  prevLines = lines.length;
  if (E.AISIM_PLAIN) out = out.replace(/[^\x1b\r\n\x20-\x7e]/g, '*');
  process.stdout.write(out);
}

if (!E.AISIM_SHOWCURSOR) process.stdout.write('\x1b[?25l');
const timer = setInterval(() => {
  if (E.AISIM_STILL) return;
  frame++;
  let streamed = '';
  if (frame % 6 === 0 && !E.AISIM_FROZEN) {
    const n = 12 + (frame % 20);
    const para = Array.from({ length: n }, (_, i) => words[(frame + i) % words.length]).join(' ');
    streamed = '\x1b[37m● \x1b[0m' + para;
  }
  draw(streamed);
}, 80);

setTimeout(() => {
  clearInterval(timer);
  process.stdout.write('\x1b[?25h\n');
  process.exit(0);
}, seconds * 1000);
