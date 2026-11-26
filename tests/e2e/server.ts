import http from 'node:http';
import type { AddressInfo } from 'node:net';

const page = (cookie: string) => `<!doctype html><html><head><title>Test</title>
<script>window.__early = document.cookie;</script></head>
<body><pre id="server">${cookie.replace(/</g, '&lt;')}</pre></body></html>`;

/** Minimal app: /login?u=NAME signs in (HttpOnly sid + readable ui cookie), / echoes the Cookie header. */
export function startServer(): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const cookie = req.headers.cookie ?? '';
    if (url.pathname === '/login') {
      const u = url.searchParams.get('u') ?? 'anon';
      res.setHeader('Set-Cookie', [`sid=${u}; Path=/; HttpOnly`, `ui=${u}; Path=/`]);
      const next = url.searchParams.get('next');
      if (next) {
        res.writeHead(302, { Location: next });
        res.end();
        return;
      }
      res.setHeader('content-type', 'text/plain');
      res.end('ok');
      return;
    }
    if (url.pathname === '/bench') {
      res.setHeader('content-type', 'text/html');
      res.end(BENCH_PAGE);
      return;
    }
    if (url.pathname === '/track') {
      // Like an analytics endpoint: re-sends the same cookie on every hit.
      res.setHeader('Set-Cookie', ['_track=same; Path=/']);
      res.setHeader('content-type', 'text/plain');
      res.end('ok');
      return;
    }
    if (url.pathname === '/whoami') {
      res.setHeader('content-type', 'text/plain');
      res.end(cookie);
      return;
    }
    res.setHeader('content-type', 'text/html');
    const delay = Number(url.searchParams.get('delay') ?? 0);
    setTimeout(() => res.end(page(cookie)), delay);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, close: () => server.close() })),
  );
}

/**
 * Perf bench (tests/e2e/perf.spec.ts): fixed workloads that hit everything SessionStack patches.
 * `window.runBench()` resolves to the best-of-N time in ms for each workload.
 */
const BENCH_PAGE = `<!doctype html><html><head><title>Bench</title></head><body><div id="box"></div>
<iframe src="/?frame=1"></iframe><iframe src="/?frame=2"></iframe><iframe src="/?frame=3"></iframe><iframe src="/?frame=4"></iframe><iframe src="/?frame=5"></iframe>
<script>
const box = document.getElementById('box');
for (let i = 0; i < 50; i++) box.appendChild(document.createElement('span'));
const spans = [...box.children];
const work = {
  async dom() {
    for (let i = 0; i < 300; i++) {
      for (const s of spans) s.textContent = String(i);
      const el = document.createElement('div');
      box.appendChild(el);
      el.remove();
      await Promise.resolve();
    }
  },
  date() {
    let x = 0;
    for (let i = 0; i < 20000; i++) {
      const d = new Date();
      x += d.getHours() + d.getMinutes() + d.getDate() + Date.now() % 2;
      if (i % 50 === 0) x += d.toLocaleTimeString().length;
      if (i % 100 === 0) x += d.toString().length;
    }
    return x;
  },
  storage() {
    let x = 0;
    for (let r = 0; r < 20; r++) for (let i = 0; i < localStorage.length; i++) x += localStorage.getItem(localStorage.key(i)).length;
    return x;
  },
  cookie() {
    let x = 0;
    for (let i = 0; i < 500; i++) {
      x += document.cookie.length;
      if (i % 5 === 0) document.cookie = 'bench' + (i % 10) + '=' + i + '; Path=/';
    }
    return x;
  },
  async net() {
    await Promise.all(Array.from({ length: 100 }, () => fetch('/track').then((r) => r.text())));
  },
};
// A typical animated page: every frame touches the DOM, reads the clock, a cookie and storage.
window.animate = (ms) => new Promise((done) => {
  const end = performance.now() + ms;
  let spent = 0;
  let frames = 0;
  const tick = (t) => {
    const start = performance.now();
    for (const s of spans) s.textContent = String(Math.round(t));
    box.style.transform = 'translateX(' + (t % 100) + 'px)';
    const d = new Date();
    box.dataset.t = d.getHours() + ':' + d.getMinutes() + ' ' + d.toLocaleTimeString() + document.cookie.length + localStorage.getItem('k1');
    spent += performance.now() - start;
    frames++;
    if (performance.now() < end) requestAnimationFrame(tick);
    else done({ frames, usPerFrame: Math.round((spent / frames) * 1000) });
  };
  requestAnimationFrame(tick);
});
window.runBench = async (reps = 5) => {
  localStorage.clear();
  for (let i = 0; i < 500; i++) localStorage.setItem('k' + i, 'v'.repeat(20));
  const out = {};
  for (const [name, fn] of Object.entries(work)) {
    let best = Infinity;
    for (let r = 0; r < (name === 'net' ? 2 : reps); r++) {
      const t = performance.now();
      await fn();
      best = Math.min(best, performance.now() - t);
    }
    out[name] = +best.toFixed(2);
  }
  return out;
};
</script></body></html>`;
