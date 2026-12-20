#!/usr/bin/env node
/**
 * 「从部署到使用」服务端全流程校验（真 Go 进程 + 真 Edge 浏览器）。
 *
 * 与 fnos_deploy_check.mjs 的分工：
 *   - fnos_deploy_check.mjs：包/签名/清单 + 生命周期脚本（mock docker）。
 *   - 本脚本：2.1.7 整改后用户第一次打开到日常使用的完整路径 ——
 *       全新数据目录首启（默认启用登录保护、尚无凭据）
 *       → 浏览器首次创建管理员账号（校验/提交/自动登录）
 *       → 登录态下全功能使用（首页/详情/阅读/进度/收藏/书架/搜索/漫画库/设置/上传/备份导出）
 *       → 登录保护日常操作（关闭/重开/改密/登出/重新登录/旧会话失效）
 *       → 进程重启后的数据与会话持久化
 *       → 模拟 2.1.6 升级数据目录（缺 authEnabled 键 / 显式 false / 旧凭据旧会话）兼容
 *
 * 用法：node tools/full_flow_check.mjs [--keep] [--no-browser]
 */
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { py } from './lib/py.mjs';

const ROOT = path.resolve('.');
const SERVER_DIR = path.join(ROOT, 'app', 'server-go');
const WEB_DIST = path.join(ROOT, 'app', 'web', 'dist');
const GO = process.env.GO_EXE || 'go';
const BIN = path.join(os.tmpdir(), 'fakenews-ff.exe');
const PORT = 14260;
const BASE = `http://127.0.0.1:${PORT}`;
const CDP_PORT = 9361;
const EDGE = process.env.EDGE || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));
const ARGV = process.argv.slice(2);
const KEEP = ARGV.includes('--keep');
const NO_BROWSER = ARGV.includes('--no-browser');

const TMP = os.tmpdir();
const FIXTURES = path.join(TMP, 'fc-ff-fixtures');
const LIB = path.join(TMP, 'fc-ff-lib');
const UPLOAD_DIR = path.join(TMP, 'fc-ff-upload');
const DATA = path.join(TMP, 'fc-ff-data');
const SNAP = path.join(TMP, 'fc-ff-snap');
const AUX = {
  A: path.join(TMP, 'fc-ff-data-A'),
  A2: path.join(TMP, 'fc-ff-data-A2'),
  B: path.join(TMP, 'fc-ff-data-B'),
  C: path.join(TMP, 'fc-ff-data-C'),
};
const AUX_PORTS = { A: 14261, A2: 14264, B: 14262, C: 14263 };
const VERSION = (/^\s*version\s*=\s*(\S+)/m.exec(fs.readFileSync(path.join(ROOT, 'manifest'), 'utf8')) ?? [])[1] ?? '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));

/* ============================================================
 * 断言框架
 * ============================================================ */
let pass = 0;
const failures = [];
const suiteFails = {};
function check(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`);
  } else {
    failures.push(`${name} :: ${extra}`);
    const pfx = name.split(' ')[0];
    suiteFails[pfx] = (suiteFails[pfx] ?? 0) + 1;
    console.log(`  ✗ ${name}  ${extra}`);
  }
}
const section = (t) => console.log(`\n──────── ${t} ────────`);

/* ============================================================
 * 进程管理
 * ============================================================ */
const children = [];
function spawnServer(port, dataDir, bin = BIN) {
  const child = spawn(bin, [], {
    env: {
      ...process.env,
      APP_PORT: String(port),
      COMIC_ROOT: LIB,
      DATA_DIR: dataDir,
      WEB_DIST,
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = fs.createWriteStream(path.join(TMP, `ff-server-${port}.log`), { flags: 'a' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  children.push(child);
  return child;
}
async function killChild(child) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGKILL');
  }
  await sleep(450);
}
async function waitHealth(base = BASE, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  throw new Error(`服务未就绪: ${base}`);
}

/* ============================================================
 * HTTP 会话（手工维护 Cookie）
 * ============================================================ */
class Session {
  constructor(base = BASE) {
    this.base = base;
    this.cookie = '';
    this.lastSetCookies = [];
  }
  async req(p, { method = 'GET', body, headers = {}, raw = false, form } = {}) {
    const h = { ...headers };
    let payload;
    if (form) {
      payload = form;
    } else if (body !== undefined) {
      h['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (this.cookie) h.cookie = this.cookie;
    const r = await fetch(this.base + p, { method, headers: h, body: payload, redirect: 'manual' });
    this.lastSetCookies = r.headers.getSetCookie?.() ?? [];
    for (const sc of this.lastSetCookies) {
      const m = /^fakenews_session=([^;]*)/.exec(sc);
      if (m) this.cookie = m[1] ? `fakenews_session=${m[1]}` : '';
    }
    if (raw) return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()), setCookies: this.lastSetCookies };
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: r.status, json, text, headers: r.headers, setCookies: this.lastSetCookies };
  }
  get(p, o) { return this.req(p, o); }
  post(p, body, o = {}) { return this.req(p, { method: 'POST', body: body ?? {}, ...o }); }
  put(p, body, o = {}) { return this.req(p, { method: 'PUT', body: body ?? {}, ...o }); }
  del(p, o) { return this.req(p, { method: 'DELETE', ...o }); }
}

/* ============================================================
 * CDP（真 Edge）
 * ============================================================ */
function makeCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      return;
    }
    if (m.method === 'Page.frameNavigated' && !m.params.frame.parentId) {
      events.push({ type: 'nav', text: m.params.frame.url });
    } else if (m.method === 'Runtime.exceptionThrown') {
      events.push({ type: 'exception', text: (m.params.exceptionDetails.text ?? '') + ' ' + (m.params.exceptionDetails.exception?.description ?? '').slice(0, 160) });
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      events.push({ type: 'console', text: m.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200) });
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      events.push({ type: 'log', text: `${m.params.entry.text} ${m.params.entry.url ?? ''}`.slice(0, 200) });
    }
  });
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(`${r.exceptionDetails.text ?? 'eval error'} ${r.exceptionDetails.exception?.description ?? ''}`.slice(0, 300));
    }
    return r.result?.value;
  };
  return { ready, send, evaluate, events, close: () => ws.close() };
}

async function waitCdp(port) {
  for (let i = 0; i < 120; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* 未就绪 */ }
    await sleep(200);
  }
  throw new Error('CDP 未就绪');
}

async function waitFor(c, expr, timeout = 12000, label = '') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await c.evaluate(expr)) return true;
    } catch { /* 导航中/上下文切换 */ }
    await sleep(150);
  }
  console.log(`    (等待超时: ${label || expr.slice(0, 70)})`);
  return false;
}
const waitPath = (c, p, timeout = 12000) => waitFor(c, `location.pathname === ${JSON.stringify(p)}`, timeout, `path=${p}`);
const waitText = (c, txt, timeout = 12000) => waitFor(c, `document.body.innerText.includes(${JSON.stringify(txt)})`, timeout, `text=${txt}`);
const pageJson = (c, p) => c.evaluate(`fetch(${JSON.stringify(p)}).then(r => r.json())`);

/** 给受控 React 输入框赋值（走原生 setter + input 事件） */
const setInput = (c, selExpr, value) => c.evaluate(`(() => {
  const el = ${selExpr};
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
const clickSubmit = (c) => c.evaluate(`(() => { const b = document.querySelector('form button[type="submit"]'); if (!b) return false; b.click(); return true; })()`);
const clickByText = (c, sel, txt, exact = false) => c.evaluate(`(() => {
  const els = [...document.querySelectorAll(${JSON.stringify(sel)})];
  const e = els.find((x) => ${exact ? `(x.textContent || '').trim() === ${JSON.stringify(txt)}` : `(x.textContent || '').includes(${JSON.stringify(txt)})`});
  if (!e) return false;
  e.click();
  return true;
})()`);
const authSectionAction = (c, btnText) => c.evaluate(`(() => {
  const sec = [...document.querySelectorAll('section')].find((s) => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
  if (!sec) return false;
  const b = [...sec.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === ${JSON.stringify(btnText)});
  if (!b) return false;
  b.click();
  return true;
})()`);
const authSectionInput = (c, placeholder, value) => c.evaluate(`(() => {
  const sec = [...document.querySelectorAll('section')].find((s) => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
  if (!sec) return false;
  const el = [...sec.querySelectorAll('input')].find((i) => i.placeholder === ${JSON.stringify(placeholder)});
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
const authSectionText = (c) => c.evaluate(
  `(([...document.querySelectorAll('section')].find((s) => (s.querySelector('h2')?.textContent || '').includes('登录保护')) || {}).innerText || '')`,
);

/* ============================================================
 * 清理
 * ============================================================ */
let edge = null;
let cdp = null;
let profileDir = null;
const cleanup = () => {
  try { if (cdp) cdp.close(); } catch { /* ignore */ }
  if (edge?.pid && process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' });
  } else if (edge) {
    try { edge.kill(); } catch { /* ignore */ }
  }
  for (const c of children) {
    if (process.platform === 'win32' && c.pid) spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else { try { c.kill(); } catch { /* ignore */ } }
  }
  if (profileDir) { try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 占用忽略 */ } }
};

/* ============================================================
 * 数据库工具（升级场景）
 * ============================================================ */
function sqlite(dbDir, fn) {
  const p = path.join(dbDir, 'db', 'fakenews-comics.db');
  const db = new DatabaseSync(p);
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    fn(db);
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm']) {
    try { fs.rmSync(p + suffix, { force: true }); } catch { /* ignore */ }
  }
}

/* ============================================================
 * 主流程
 * ============================================================ */
async function main() {
  section('FF0 构建与夹具准备');
  const t0 = Date.now();
  execFileSync(GO, ['build', '-o', BIN, '.'], {
    cwd: SERVER_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOTOOLCHAIN: 'local',
      GOFLAGS: '-buildvcs=false',
      GOPROXY: process.env.GOPROXY || 'https://mirrors.aliyun.com/goproxy/,direct',
      GOSUMDB: 'off',
    },
  });
  console.log(`  二进制 ${(fs.statSync(BIN).size / 1048576).toFixed(1)}MB，构建 ${Date.now() - t0}ms`);
  check('FF0 manifest 版本与前端产物可读', !!VERSION && fs.existsSync(path.join(WEB_DIST, 'index.html')), `v${VERSION}`);

  py(path.join(ROOT, 'tools', 'make_test_data.py'), [FIXTURES], { cwd: ROOT, stdio: 'ignore' });
  for (const d of [LIB, DATA, SNAP, UPLOAD_DIR, ...Object.values(AUX)]) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  fs.cpSync(FIXTURES, LIB, { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  console.log(`  夹具已就绪：${fs.readdirSync(LIB).length} 个条目 → ${LIB}`);

  let child = spawnServer(PORT, DATA);
  await waitHealth();
  check('FF0 全新实例 /api/health 可达', true);
  const hc = spawnSync(BIN, ['-healthcheck'], { env: { ...process.env, APP_PORT: String(PORT) }, timeout: 15000 });
  check('FF0 -healthcheck 对已启动实例返回 0', hc.status === 0, `exit=${hc.status}`);

  /* ============================================================
   * FF1 首启：默认启用登录保护（HTTP 层，未登录）
   * ============================================================ */
  section('FF1 首启默认启用登录保护（未登录 HTTP 层）');
  const anon = new Session();
  // 静态资源放行：登录页必须能加载
  const idx = await anon.get('/', { raw: true });
  const html = idx.buf.toString('utf8');
  check('FF1 首页 HTML 未登录可加载', idx.status === 200 && /<div id="root">/.test(html), `status=${idx.status}`);
  const assetPaths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  let assetBad = [];
  for (const a of assetPaths) {
    const r = await anon.get(a, { raw: true });
    if (r.status !== 200 || r.buf.length < 100) assetBad.push(`${a}:${r.status}`);
  }
  check('FF1 前端 JS/CSS 静态资源未登录可加载', assetPaths.length >= 2 && assetBad.length === 0,
    `assets=${assetPaths.length}${assetBad.length ? ' bad=' + assetBad.join(',') : ''}`);
  const loginHtml = await anon.get('/login', { raw: true });
  check('FF1 /login（SPA 深链）未登录可加载', loginHtml.status === 200 && loginHtml.buf.toString('utf8').includes('<div id="root">'));
  const sw = await anon.get('/sw.js', { raw: true });
  const manifestWeb = await anon.get('/manifest.webmanifest');
  check('FF1 /sw.js 与 /manifest.webmanifest 未登录可加载', sw.status === 200 && manifestWeb.status === 200,
    `sw=${sw.status} manifest=${manifestWeb.status}`);
  const jsAsset = await anon.get(assetPaths.find((a) => a.endsWith('.js')) ?? '/assets/x.js', { raw: true });
  check('FF1 前端包为 2.1.7 版本（含首次设账号表单）', jsAsset.buf.toString('utf8').includes('首次使用 · 创建管理员账号'));

  const health = await anon.get('/api/health');
  check('FF1 /api/health 免登录返回 200', health.status === 200 && health.json?.code === 0, JSON.stringify(health.json?.data ?? {}).slice(0, 80));
  const st0 = await anon.get('/api/auth/status');
  check('FF1 首启：默认启用登录保护且尚无凭据',
    st0.status === 200 && st0.json?.data?.enabled === true && st0.json?.data?.hasCredential === false && st0.json?.data?.authenticated === false,
    JSON.stringify(st0.json?.data));
  check('FF1 未登录不泄漏用户名', st0.json?.data?.username === undefined, `username=${st0.json?.data?.username}`);

  // 受保护 API：未登录全部 401 + 统一信封
  const protectedCalls = [
    ['GET', '/api/comics?pageSize=1'],
    ['GET', '/api/comics/facets'],
    ['GET', '/api/comics/no-such-comic'],
    ['GET', '/api/comics/no-such-comic/cover?w=120'],
    ['GET', '/api/comics/no-such-comic/chapters/c/pages/0?w=120'],
    ['GET', '/api/libraries'],
    ['GET', '/api/libraries/browse'],
    ['GET', '/api/settings'],
    ['GET', '/api/settings/legacy-prefs'],
    ['GET', '/api/about'],
    ['GET', '/api/scan/status'],
    ['GET', '/api/favorites'],
    ['GET', '/api/progress?comicIds=x'],
    ['GET', '/api/history'],
    ['GET', '/api/cache/stats'],
    ['GET', '/api/backup/export'],
    ['POST', '/api/scan'],
    ['POST', '/api/libraries'],
    ['PUT', '/api/settings'],
    ['PUT', '/api/comics/x'],
    ['DELETE', '/api/favorites/x'],
    ['POST', '/api/favorites/x'],
    ['PUT', '/api/progress'],
    ['POST', '/api/backup/import'],
    ['POST', '/api/cache/clear'],
  ];
  let notGated = [];
  for (const [method, p] of protectedCalls) {
    const r = await anon.req(p, { method, body: method === 'GET' || method === 'DELETE' ? undefined : {} });
    if (r.status !== 401 || r.json?.code !== 4010) notGated.push(`${method} ${p} → ${r.status}/${r.json?.code}`);
  }
  check('FF1 全部业务 API 未登录被拦为 401/4010（含页图/封面/上传/删除）', notGated.length === 0,
    notGated.length ? notGated.slice(0, 4).join(' | ') : `${protectedCalls.length} 个接口`);

  // 首次初始化入口的输入校验
  const weak = await anon.put('/api/auth/credentials', { username: 'admin', password: '123' });
  check('FF1 首次设账号拒绝弱口令（<6 位）', weak.status === 400, `${weak.status} ${weak.json?.message}`);
  const tooLong = await anon.put('/api/auth/credentials', { username: 'admin', password: 'x'.repeat(257) });
  check('FF1 首次设账号拒绝超长口令（>256 位）', tooLong.status === 400, `${tooLong.status} ${tooLong.json?.message}`);
  const blankUser = await anon.put('/api/auth/credentials', { username: '   ', password: 'good-pass-1' });
  check('FF1 首次设账号拒绝空用户名', blankUser.status === 400, `${blankUser.status} ${blankUser.json?.message}`);
  const badJson = await anon.req('/api/auth/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: undefined });
  check('FF1 首次设账号拒绝空 body', badJson.status === 400, `${badJson.status} ${badJson.json?.message}`);
  const stStill = await anon.get('/api/auth/status');
  check('FF1 校验失败后仍处于「首启无凭据」', stStill.json?.data?.enabled === true && stStill.json?.data?.hasCredential === false);

  // 首次初始化前：登录请求应提示先设账号，并且不会把 IP 打进限流
  const loginEarly = [];
  for (let i = 0; i < 12; i++) loginEarly.push((await anon.post('/api/auth/login', { username: 'admin', password: 'whatever' })).status);
  check('FF1 无凭据时登录提示先设账号（400，非 401/429）', loginEarly.every((s) => s === 400), loginEarly.join(','));

  // 门禁开启 + 无凭据时，匿名不得关闭登录保护
  const anonDisable = await anon.put('/api/auth/enabled', { enabled: false });
  check('FF1 匿名不能关闭登录保护（401）', anonDisable.status === 401, `${anonDisable.status}`);
  const stAfterDisableTry = await anon.get('/api/auth/status');
  check('FF1 匿名尝试关闭后门禁仍开启', stAfterDisableTry.json?.data?.enabled === true);

  // CSRF 防护：跨站写请求被拒
  const crossOrigin = await anon.put('/api/auth/credentials', { username: 'evil', password: 'evil-pass-1' }, { headers: { origin: 'http://evil.example' } });
  check('FF1 跨站 Origin 写请求被拒（403/4030）', crossOrigin.status === 403 && crossOrigin.json?.code === 4030, `${crossOrigin.status}/${crossOrigin.json?.code}`);
  const crossSite = await anon.put('/api/auth/credentials', { username: 'evil', password: 'evil-pass-1' }, { headers: { 'sec-fetch-site': 'cross-site' } });
  check('FF1 Sec-Fetch-Site: cross-site 写请求被拒', crossSite.status === 403, `${crossSite.status}`);
  const stAfterCsrf = await anon.get('/api/auth/status');
  check('FF1 CSRF 尝试后仍未写入凭据', stAfterCsrf.json?.data?.hasCredential === false);

  /* ============================================================
   * FF2 浏览器首次访问：创建管理员账号
   * ============================================================ */
  let comicId = '';
  if (NO_BROWSER) {
    console.log('  (--no-browser 跳过浏览器段)');
  } else {
    if (!EDGE) throw new Error('未找到 Edge；请设置 EDGE 环境变量或加 --no-browser');
    section('FF2 浏览器首次访问：创建管理员账号（真 Edge）');
    profileDir = fs.mkdtempSync(path.join(TMP, 'edge-ff-'));
    edge = spawn(EDGE, [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--disable-gpu',
      '--window-size=1440,900',
      'about:blank',
    ], { stdio: 'ignore' });
    cdp = makeCdp(await waitCdp(CDP_PORT));
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    await cdp.send('Page.navigate', { url: `${BASE}/` });
    const toLogin = await waitPath(cdp, '/login', 15000);
    check('FF2 未登录访问首页被送到 /login', toLogin, `path=${await cdp.evaluate('location.pathname')}`);

    const setupHeading = await waitText(cdp, '首次使用 · 创建管理员账号', 12000);
    check('FF2 登录页展示「首次使用 · 创建管理员账号」', setupHeading);
    const formShape = await cdp.evaluate(`(() => {
      const users = document.querySelectorAll('input[autocomplete="username"]');
      const pwds = document.querySelectorAll('input[type="password"]');
      const btn = document.querySelector('form button[type="submit"]');
      return { users: users.length, pwds: pwds.length, btn: btn ? btn.textContent.trim() : '', disabled: btn ? btn.disabled : null };
    })()`);
    check('FF2 首次表单含用户名 + 密码 + 确认密码三个输入框',
      formShape.users === 1 && formShape.pwds === 2 && formShape.btn === '创建账号并进入', JSON.stringify(formShape));

    // 客户端校验（不应发请求、不应改变路由）
    await clickSubmit(cdp);
    check('FF2 空表单提交提示「请输入用户名和密码」', await waitText(cdp, '请输入用户名和密码', 4000));
    const pwdSel = (i) => `document.querySelectorAll('input[type="password"]')[${i}]`;
    await setInput(cdp, `document.querySelector('input[autocomplete="username"]')`, 'admin');
    await setInput(cdp, pwdSel(0), '123');
    await setInput(cdp, pwdSel(1), '123');
    await clickSubmit(cdp);
    check('FF2 密码不足 6 位提示「密码至少 6 位」', await waitText(cdp, '密码至少 6 位', 4000));
    await setInput(cdp, pwdSel(0), 'Test-pass-2026');
    await setInput(cdp, pwdSel(1), 'Test-pass-2027');
    await clickSubmit(cdp);
    check('FF2 两次密码不一致提示「两次输入的密码不一致」', await waitText(cdp, '两次输入的密码不一致', 4000));
    check('FF2 校验失败时仍在登录页', (await cdp.evaluate('location.pathname')) === '/login');

    // 正确提交：直接建号并自动登录进入首页
    await setInput(cdp, pwdSel(1), 'Test-pass-2026');
    await clickSubmit(cdp);
    const entered = await waitPath(cdp, '/', 15000);
    check('FF2 创建账号并进入 → 自动登录回到首页', entered, `path=${await cdp.evaluate('location.pathname')}`);
    const homeReady = await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 60000, '首页漫画网格（等首次扫描）');
    check('FF2 首次扫描完成且首页渲染漫画卡', homeReady,
      `cards=${await cdp.evaluate(`document.querySelectorAll('.comic-grid a').length`)}`);

    const authNow = await pageJson(cdp, '/api/auth/status');
    check('FF2 设号后浏览器已是登录态（authenticated/username）',
      authNow?.data?.enabled === true && authNow?.data?.authenticated === true && authNow?.data?.username === 'admin' && authNow?.data?.hasCredential === true,
      JSON.stringify(authNow?.data));
    const cookieVisible = await cdp.evaluate(`document.cookie.includes('fakenews_session')`);
    check('FF2 会话 Cookie 为 HttpOnly（JS 读不到）', cookieVisible === false);

    // 刷新保持登录
    await cdp.send('Page.reload');
    await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 20000, '刷新后首页');
    check('FF2 刷新页面后仍保持登录（不回登录页）',
      (await cdp.evaluate('location.pathname')) === '/' && !(await cdp.evaluate(`document.body.innerText.includes('创建管理员账号')`)));
    // 已登录访问 /login 自动回首页
    await cdp.send('Page.navigate', { url: `${BASE}/login` });
    check('FF2 已登录访问 /login 自动跳回首页', await waitPath(cdp, '/', 10000), `path=${await cdp.evaluate('location.pathname')}`);
    await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 15000, '回首页网格');

    /* ============================================================
     * FF3 登录后全功能使用
     * ============================================================ */
    section('FF3 登录后使用全流程（浏览器 + API）');
    const cardInfo = await cdp.evaluate(`(() => {
      const a = document.querySelector('.comic-grid a');
      const img = a?.querySelector('img');
      return { href: a?.getAttribute('href') || '', title: (a?.textContent || '').trim().slice(0, 80), imgOk: !!img && img.naturalWidth > 0 };
    })()`);
    comicId = (cardInfo.href.match(/\/comic\/([^/?#]+)/) ?? [])[1] ?? '';
    check('FF3 首页封面图加载成功且可解析漫画 id', !!comicId && cardInfo.imgOk, `${comicId} title=${cardInfo.title}`);
    const allImgsOk = await cdp.evaluate(`(() => { const a = [...document.querySelectorAll('.comic-grid img')]; return a.length > 0 && a.every(i => i.naturalWidth > 0); })()`);
    check('FF3 首页所有封面无破图', allImgsOk);

    // 进详情
    await cdp.evaluate(`document.querySelector('.comic-grid a').click()`);
    const detailReady = await waitFor(
      cdp,
      `location.pathname.startsWith('/comic/') && !!document.querySelector('[data-testid="start-reading"]:not([disabled])')`,
      15000,
      '详情页',
    );
    check('FF3 点封面进入详情页且「开始阅读」可点', detailReady, `path=${await cdp.evaluate('location.pathname')}`);

    // 开始阅读
    await cdp.evaluate(`document.querySelector('[data-testid="start-reading"]').click()`);
    const readerReady = await waitFor(cdp, `!!document.querySelector('.anim-reader-in')`, 15000, '阅读器');
    check('FF3 点「开始阅读」进入阅读器', readerReady, `path=${await cdp.evaluate('location.pathname')}`);
    const imgReady = await waitFor(cdp, `(() => { const i = document.querySelector('.anim-reader-in img'); return !!i && i.naturalWidth > 0; })()`, 15000, '正文页图');
    check('FF3 阅读器正文图加载成功', imgReady);
    const pageVal = await cdp.evaluate(`(() => { const i = document.querySelector('input[aria-label="页码"]'); return i ? i.value : ''; })()`);
    const areaRect = await cdp.evaluate(`(() => {
      const r = document.querySelector('.anim-reader-in > div.relative');
      if (!r) return null;
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width * 0.85, y: b.top + b.height * 0.5 };
    })()`);
    let pageAfter = pageVal;
    if (areaRect) {
      for (let i = 0; i < 3 && Number(pageAfter) <= Number(pageVal); i++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: areaRect.x, y: areaRect.y, button: 'left', clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: areaRect.x, y: areaRect.y, button: 'left', clickCount: 1 });
        await sleep(700);
        pageAfter = await cdp.evaluate(`(() => { const i = document.querySelector('input[aria-label="页码"]'); return i ? i.value : ''; })()`);
      }
    }
    check('FF3 阅读器翻页（页码前进）', pageVal !== '' && pageAfter !== '' && Number(pageAfter) > Number(pageVal), `${pageVal} → ${pageAfter}`);

    // 章节抽屉
    await cdp.evaluate(`(() => { const b = document.querySelector('button[aria-label="章节目录"]'); if (b) b.click(); })()`);
    const drawerOk = await waitFor(cdp, `document.querySelector('h2,h3,div') && /章节/.test(document.body.innerText)`, 6000, '章节抽屉');
    check('FF3 章节抽屉可打开', drawerOk);
    await cdp.evaluate(`(() => { const x = document.querySelector('button[aria-label="关闭"]'); if (x) x.click(); })()`);
    await sleep(350);

    // 退出阅读器回详情 + 进度同步
    await cdp.evaluate(`(() => { const b = document.querySelector('button[aria-label="退出阅读"]'); if (b) b.click(); })()`);
    const backDetail = await waitFor(cdp, `location.pathname.startsWith('/comic/') && !document.querySelector('.anim-reader-in')`, 8000, '退出阅读器');
    check('FF3 退出阅读器回到详情页', backDetail, `path=${await cdp.evaluate('location.pathname')}`);
    const progressSynced = await waitFor(cdp, `(() => {
      const b = document.querySelector('[data-testid="start-reading"]');
      const txt = b ? b.textContent || '' : '';
      const pct = Number((txt.match(/(\\d+(?:\\.\\d+)?)%/) || [])[1] || 0);
      const sec = document.body.innerText;
      return pct > 0 || /在读|已读/.test(sec);
    })()`, 8000, '详情页进度同步');
    check('FF3 返回详情页后阅读进度已同步', progressSynced,
      `按钮=${(await cdp.evaluate(`(document.querySelector('[data-testid="start-reading"]')||{}).textContent || ''`)).replace(/\s+/g, ' ').trim()}`);

    // 收藏
    const favClicked = await clickByText(cdp, 'button', '收藏');
    await sleep(900);
    const favText = await cdp.evaluate(`([...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('收藏')) || {}).textContent || ''`);
    check('FF3 详情页可收藏（按钮变为已收藏）', favClicked && favText.includes('已收藏'), favText.trim());

    // 书架
    await cdp.send('Page.navigate', { url: `${BASE}/shelf` });
    const shelfOk = await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 12000, '书架');
    const shelfN = await cdp.evaluate(`document.querySelectorAll('.comic-grid a').length`);
    check('FF3 书架显示已收藏漫画', shelfOk && shelfN >= 1, `items=${shelfN}`);

    // 搜索
    await cdp.send('Page.navigate', { url: `${BASE}/search` });
    await waitFor(cdp, `!!document.querySelector('input')`, 10000, '搜索页');
    const kw = (cardInfo.title || '漫').slice(0, 2);
    await setInput(cdp, `document.querySelector('input')`, kw);
    const searchOk = await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 10000, '搜索结果');
    check('FF3 搜索有关键字命中结果', searchOk, `kw=${kw}`);

    // 漫画库页
    await cdp.send('Page.navigate', { url: `${BASE}/libraries` });
    await waitFor(cdp, `document.body.innerText.includes('漫画库')`, 12000, '漫画库页');
    const libNames = await cdp.evaluate(`fetch('/api/libraries').then(r => r.json()).then(j => (j.data.items || []).map(x => x.name))`);
    const libRendered = libNames.length > 0 && (await cdp.evaluate(`document.body.innerText.includes(${JSON.stringify(libNames[0])})`));
    check('FF3 漫画库页渲染默认库', libRendered, `libs=${JSON.stringify(libNames)}`);

    // 设置页
    await cdp.send('Page.navigate', { url: `${BASE}/settings` });
    await waitText(cdp, '登录保护', 12000);
    const settingsShape = await cdp.evaluate(`(() => {
      const sw = document.querySelector('button[role="switch"][aria-label="启用登录保护"]');
      return { switch: !!sw, checked: sw?.getAttribute('aria-checked'), text: document.body.innerText };
    })()`);
    check('FF3 设置页显示登录保护开关且为开启态', settingsShape.switch && settingsShape.checked === 'true', `aria-checked=${settingsShape.checked}`);
    check('FF3 设置页显示当前用户与版本号',
      settingsShape.text.includes('当前用户 admin') && settingsShape.text.includes('v' + VERSION),
      `version=v${VERSION}`);

    // ---------- API 层：登录态全功能 ----------
    const api = new Session();
    const loginApi = await api.post('/api/auth/login', { username: 'admin', password: 'Test-pass-2026' });
    check('FF3 API 登录成功并下发会话 Cookie', loginApi.status === 200 && api.cookie.startsWith('fakenews_session='), `status=${loginApi.status}`);
    const sc = loginApi.setCookies.find((s) => s.startsWith('fakenews_session=')) ?? '';
    check('FF3 会话 Cookie 带 HttpOnly / SameSite=Lax / Path=/',
      /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc) && /Path=\//.test(sc), sc.replace(/=[^;]+/, '=…').slice(0, 120));

    const list = await api.get('/api/comics?pageSize=100');
    const comicTotal = list.json?.data?.total ?? 0;
    check('FF3 登录态可列出全部漫画（≥8 部）', list.status === 200 && comicTotal >= 8, `total=${comicTotal}`);
    const first = list.json?.data?.items?.[0];
    const det = await api.get(`/api/comics/${encodeURIComponent(comicId)}`);
    const ch0 = det.json?.data?.chapters?.[0];
    check('FF3 漫画详情含章节与页数', det.status === 200 && !!ch0 && (det.json?.data?.chapterCount ?? 0) >= 1,
      `chapters=${det.json?.data?.chapters?.length} pages=${ch0?.pageCount}`);
    const cover = await api.get(`/api/comics/${encodeURIComponent(comicId)}/cover?w=320`, { raw: true });
    check('FF3 封面接口返回 JPEG', cover.status === 200 && cover.buf[0] === 0xff && cover.buf[1] === 0xd8, `${cover.buf.length}B`);
    if (ch0) {
      const pg = await api.get(`/api/comics/${encodeURIComponent(comicId)}/chapters/${encodeURIComponent(ch0.id)}/pages/0?quality=standard&w=720`, { raw: true });
      check('FF3 正文页图接口返回图片字节', pg.status === 200 && pg.buf.length > 200, `status=${pg.status} ${pg.buf.length}B`);
    }
    const facets = await api.get('/api/comics/facets');
    check('FF3 facets 接口可用', facets.status === 200 && typeof facets.json?.data === 'object');

    const favs = await api.get('/api/favorites');
    const favIds = (favs.json?.data?.items ?? favs.json?.data ?? []).map((x) => x.comicId ?? x.id ?? x);
    check('FF3 收藏接口包含刚收藏的漫画', favs.status === 200 && favIds.includes(comicId), `favs=${JSON.stringify(favIds).slice(0, 80)}`);

    const prog = await api.get(`/api/progress?comicIds=${encodeURIComponent(comicId)}`);
    const progItem = (prog.json?.data?.items ?? []).find((x) => x.comicId === comicId);
    check('FF3 进度接口记录了阅读进度', prog.status === 200 && !!progItem, JSON.stringify(progItem ?? {}).slice(0, 100));

    const settings = await api.get('/api/settings');
    const settingsKeys = Object.keys(settings.json?.data ?? {}).sort().join(',');
    check('FF3 设置接口不泄漏凭据（无 auth* 键）',
      settings.status === 200 && !/auth/i.test(settingsKeys) && settingsKeys === 'autoScanIntervalHours,note,thumbnailCacheMB',
      `keys=${settingsKeys}`);
    const about = await api.get('/api/about');
    check('FF3 /api/about 返回版本与目录', about.status === 200 && about.json?.data?.version === VERSION && !!about.json?.data?.comicRoot,
      `version=${about.json?.data?.version}`);
    const backup = await api.get('/api/backup/export');
    const backupStr = JSON.stringify(backup.json ?? {});
    check('FF3 备份导出可用且不泄漏凭据哈希',
      backup.status === 200 && backup.json?.data?.version === 1 &&
      !/authPassHash|authSalt|authUser|authEnabled|fakenews_session/.test(backupStr),
      `progress=${backup.json?.data?.progress?.length} favorites=${backup.json?.data?.favorites?.length}`);
    check('FF3 登录态触发手动扫描返回成功', (await api.post('/api/scan', {})).status === 200);

    // 上传（写库）：建一个章节型临时库 → 上传 cbz → 自动解压入库 → 删除库
    const cbz = fs.readdirSync(LIB).find((n) => n.toLowerCase().endsWith('.cbz'));
    const createLib = await api.post('/api/libraries', { name: '__全流程上传测试库__', type: 'chapter', paths: [UPLOAD_DIR] });
    const upLibId = createLib.json?.data?.id;
    check('FF3 建章节型可写测试库成功', createLib.status === 200 && !!upLibId, `status=${createLib.status}`);
    const anonUpload = await anon.req(`/api/libraries/${upLibId}/upload`, { method: 'POST', form: new FormData() });
    check('FF3 未登录上传被拦（401）', anonUpload.status === 401, `status=${anonUpload.status}`);
    if (upLibId && cbz) {
      await sleep(1000);
      const form = new FormData();
      form.append('files', new Blob([fs.readFileSync(path.join(LIB, cbz))]), cbz);
      const up = await api.req(`/api/libraries/${upLibId}/upload`, { method: 'POST', form });
      const written = up.json?.data?.written ?? 0;
      const folders = up.json?.data?.folders ?? [];
      const folderName = cbz.replace(/\.cbz$/i, '');
      check('FF3 登录态上传 cbz 成功并返回新建目录', up.status === 200 && written >= 1 && folders.includes(folderName),
        `status=${up.status} written=${written} folders=${JSON.stringify(folders)}`);
      check('FF3 上传后压缩包不残留、目录已解压', !fs.existsSync(path.join(UPLOAD_DIR, cbz)) && fs.existsSync(path.join(UPLOAD_DIR, folderName)));
      let upTotal = 0;
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        const ul = await api.get(`/api/comics?libraryId=${encodeURIComponent(upLibId)}&pageSize=10`);
        upTotal = ul.json?.data?.total ?? 0;
        if (upTotal > 0) break;
      }
      check('FF3 上传后自动入库可检索', upTotal >= 1, `total=${upTotal}`);
      const delLib = await api.del(`/api/libraries/${encodeURIComponent(upLibId)}`);
      check('FF3 删除临时库成功', delLib.status === 200, `status=${delLib.status}`);
    }

    /* ============================================================
     * FF4 登录保护日常操作（浏览器 + API）
     * ============================================================ */
    section('FF4 登录保护日常操作：关闭 / 重开 / 改密 / 登出 / 登录');
    await cdp.send('Page.navigate', { url: `${BASE}/settings` });
    await waitText(cdp, '启用登录保护', 12000);

    // 关闭保护
    await cdp.evaluate(`document.querySelector('button[role="switch"][aria-label="启用登录保护"]').click()`);
    const offHint = await waitText(cdp, '关闭时局域网内任何人可直接访问', 8000);
    check('FF4 设置页关闭登录保护后提示生效', offHint);
    const stOff = await pageJson(cdp, '/api/auth/status');
    check('FF4 关闭后状态：enabled=false、会话已清', stOff?.data?.enabled === false && stOff?.data?.authenticated === false,
      JSON.stringify(stOff?.data));
    const anonAfterOff = await anon.get('/api/comics?pageSize=1');
    check('FF4 关闭后未登录也可访问业务接口', anonAfterOff.status === 200, `status=${anonAfterOff.status}`);

    // 门禁关闭后没有会话：匿名不得改密 / 不得重新开门禁（否则局域网内任何人都能把主人锁在外面）
    const anonChangeOff = await anon.put('/api/auth/credentials', { username: 'evil', password: 'evil-pass-1' });
    check('FF4 门禁关闭时匿名改密被拒（401，不再匿名可用）', anonChangeOff.status === 401, `${anonChangeOff.status}`);
    const anonChangeWrong = await anon.put('/api/auth/credentials', { username: 'evil', password: 'evil-pass-1', currentPassword: 'wrong-pass' });
    check('FF4 门禁关闭时改密给错当前密码被拒（400）', anonChangeWrong.status === 400 && /current password/i.test(anonChangeWrong.json?.message ?? ''),
      `${anonChangeWrong.status} ${anonChangeWrong.json?.message}`);
    const anonEnableOff = await anon.put('/api/auth/enabled', { enabled: true });
    check('FF4 门禁关闭时匿名重新开启被拒（401）', anonEnableOff.status === 401, `${anonEnableOff.status}`);
    const anonEnableWrong = await anon.put('/api/auth/enabled', { enabled: true, currentPassword: 'wrong-pass' });
    check('FF4 门禁关闭时重开给错当前密码被拒（400）', anonEnableWrong.status === 400, `${anonEnableWrong.status}`);
    const stStillOff = await anon.get('/api/auth/status');
    check('FF4 上述尝试后门禁仍关闭、凭据未被改',
      stStillOff.json?.data?.enabled === false && stStillOff.json?.data?.hasCredential === true, JSON.stringify(stStillOff.json?.data));
    const anonChangeRight = await anon.put('/api/auth/credentials', { username: 'admin', password: 'Test-pass-2026', currentPassword: 'Test-pass-2026' });
    check('FF4 门禁关闭时带正确当前密码可改密（200）', anonChangeRight.status === 200, `${anonChangeRight.status} ${anonChangeRight.json?.message}`);

    await cdp.send('Page.navigate', { url: `${BASE}/login` });
    check('FF4 关闭保护后访问 /login 自动回首页', await waitPath(cdp, '/', 10000), `path=${await cdp.evaluate('location.pathname')}`);
    await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 12000, '关闭保护后首页');

    // 重新开启保护（已有凭据）：门禁关闭时无会话，界面要求输入当前密码证明身份
    await cdp.send('Page.navigate', { url: `${BASE}/settings` });
    await waitText(cdp, '启用登录保护', 12000);
    await cdp.evaluate(`document.querySelector('button[role="switch"][aria-label="启用登录保护"]').click()`);
    const enablePrompt = await waitFor(cdp, `(() => {
      const sec = [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
      return !!sec && !!sec.querySelector('input[placeholder="当前密码（确认是你本人）"]');
    })()`, 6000, '重开登录保护确认密码框');
    check('FF4 门禁关闭时重开登录保护弹出当前密码确认框', enablePrompt);
    const setEnablePwd = (v) => cdp.evaluate(`(() => {
      const sec = [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
      const el = sec && sec.querySelector('input[placeholder="当前密码（确认是你本人）"]');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(v)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await setEnablePwd('wrong-pass');
    await clickByText(cdp, 'section button', '确认开启', true);
    check('FF4 重开登录保护输入错误当前密码给出提示', await waitText(cdp, '当前密码不正确', 6000));
    await setEnablePwd('Test-pass-2026');
    await clickByText(cdp, 'section button', '确认开启', true);
    const onHint = await waitFor(cdp, `(() => {
      const t = [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').includes('登录保护'))?.innerText || '';
      return t.includes('已开启') && t.includes('当前用户 admin');
    })()`, 8000, '重新开启登录保护');
    check('FF4 重新开启保护成功并保持当前登录态', onHint, (await authSectionText(cdp)).replace(/\n/g, ' | ').slice(0, 100));
    const stOn = await pageJson(cdp, '/api/auth/status');
    check('FF4 重开保护后状态 enabled=true/authenticated=true',
      stOn?.data?.enabled === true && stOn?.data?.authenticated === true && stOn?.data?.username === 'admin',
      JSON.stringify(stOn?.data));
    const anonAfterOn = await anon.get('/api/comics?pageSize=1');
    check('FF4 重开保护后匿名请求重新被拦（401）', anonAfterOn.status === 401, `status=${anonAfterOn.status}`);

    // 修改用户名/密码：校验 + 保存
    const openedEdit = await authSectionAction(cdp, '修改');
    const editForm = await waitFor(cdp, `(() => {
      const sec = [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
      return !!sec && [...sec.querySelectorAll('input')].some(i => i.placeholder === '用户名');
    })()`, 4000, '修改凭据表单');
    check('FF4 设置页可展开「修改用户名 / 密码」表单', openedEdit && editForm);
    const prefilledUser = await cdp.evaluate(`(() => {
      const sec = [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
      return sec ? [...sec.querySelectorAll('input')].find(i => i.placeholder === '用户名')?.value : '';
    })()`);
    check('FF4 修改表单默认带出当前用户名', prefilledUser === 'admin', `value=${prefilledUser}`);

    await authSectionInput(cdp, '用户名', 'admin2');
    await authSectionInput(cdp, '密码（至少 6 位）', 'short');
    await authSectionInput(cdp, '再输一次密码', 'short');
    await authSectionAction(cdp, '保存');
    check('FF4 改密表单校验密码长度', await waitText(cdp, '密码至少 6 位', 4000));
    await authSectionInput(cdp, '密码（至少 6 位）', 'NewPass-2026');
    await authSectionInput(cdp, '再输一次密码', 'NewPass-2027');
    await authSectionAction(cdp, '保存');
    check('FF4 改密表单校验两次输入一致', await waitText(cdp, '两次输入的密码不一致', 4000));
    await authSectionInput(cdp, '再输一次密码', 'NewPass-2026');
    await authSectionAction(cdp, '保存');
    const savedPwd = await waitFor(cdp, `(() => {
      const sec = [...document.querySelectorAll('section')].find(s => (s.querySelector('h2')?.textContent || '').includes('登录保护'));
      return !!sec && ![...sec.querySelectorAll('input')].some(i => i.placeholder === '用户名') && sec.innerText.includes('当前用户 admin2');
    })()`, 8000, '保存新凭据');
    check('FF4 修改用户名/密码成功（当前用户变为 admin2）', savedPwd, (await authSectionText(cdp)).replace(/\n/g, ' | ').slice(0, 100));

    // 旧会话（api 的 cookie）应被改密踢掉；旧密码不能登录；新密码可登录
    const oldSessionStill = await api.get('/api/comics?pageSize=1');
    check('FF4 改密后其它设备的旧会话立刻失效（401）', oldSessionStill.status === 401, `status=${oldSessionStill.status}`);
    const oldPwd = await new Session().post('/api/auth/login', { username: 'admin2', password: 'Test-pass-2026' });
    const oldUser = await new Session().post('/api/auth/login', { username: 'admin', password: 'NewPass-2026' });
    check('FF4 旧用户名或旧密码无法登录', oldPwd.status === 401 && oldUser.status === 401, `${oldPwd.status}/${oldUser.status}`);

    // 退出登录（设置页按钮）
    const loggedOut = await authSectionAction(cdp, '退出');
    check('FF4 设置页点「退出」回到登录页', loggedOut && await waitPath(cdp, '/login', 10000), `path=${await cdp.evaluate('location.pathname')}`);
    const loginHeading = await waitText(cdp, '登录肥牛漫画', 10000);
    const loginShape = await cdp.evaluate(`(() => {
      const users = document.querySelectorAll('input[autocomplete="username"]').length;
      const pwds = document.querySelectorAll('input[type="password"]').length;
      const btn = document.querySelector('form button[type="submit"]');
      return { users, pwds, btn: btn ? btn.textContent.trim() : '', hasConfirm: document.body.innerText.includes('确认密码') };
    })()`);
    check('FF4 普通登录页只要求用户名+密码（非首次设号）',
      loginHeading && loginShape.users === 1 && loginShape.pwds === 1 && loginShape.btn === '登录' && !loginShape.hasConfirm,
      JSON.stringify(loginShape));
    const afterLogoutApi = await pageJson(cdp, '/api/auth/status');
    check('FF4 退出后浏览器会话失效（authenticated=false）',
      afterLogoutApi?.data?.authenticated === false && afterLogoutApi?.data?.enabled === true, JSON.stringify(afterLogoutApi?.data));
    const afterLogoutComics = await pageJson(cdp, '/api/comics?pageSize=1');
    check('FF4 退出后浏览器业务接口被拦（4010）', afterLogoutComics?.code === 4010, `code=${afterLogoutComics?.code}`);
    await cdp.send('Page.navigate', { url: `${BASE}/` });
    check('FF4 退出后直接访问首页被送回 /login', await waitPath(cdp, '/login', 10000), `path=${await cdp.evaluate('location.pathname')}`);

    // 浏览器登录：错误密码 → 提示；正确密码 → 回首页
    await waitFor(cdp, `!!document.querySelector('input[autocomplete="username"]')`, 8000, '登录表单');
    await setInput(cdp, `document.querySelector('input[autocomplete="username"]')`, 'admin2');
    await setInput(cdp, `document.querySelector('input[type="password"]')`, 'wrong-pass');
    await clickSubmit(cdp);
    const wrongShown = await waitFor(cdp, `(() => { const e = document.querySelector('form p.text-red-400, form [class*="text-red"]'); return !!e && (e.textContent || '').trim().length > 0; })()`, 8000, '错误密码提示');
    check('FF4 浏览器输入错误密码给出提示且停留登录页', wrongShown && (await cdp.evaluate('location.pathname')) === '/login',
      `msg=${await cdp.evaluate(`(document.querySelector('form p[class*="text-red"]') || {}).textContent || ''`)}`);
    await setInput(cdp, `document.querySelector('input[type="password"]')`, 'NewPass-2026');
    await clickSubmit(cdp);
    const relogin = await waitPath(cdp, '/', 12000);
    const homeAgain = await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 15000, '重新登录后首页');
    check('FF4 浏览器用新密码登录成功回到首页', relogin && homeAgain, `path=${await cdp.evaluate('location.pathname')}`);
    const statusAfterRelogin = await pageJson(cdp, '/api/auth/status');
    check('FF4 重新登录后当前用户=admin2', statusAfterRelogin?.data?.authenticated === true && statusAfterRelogin?.data?.username === 'admin2',
      JSON.stringify(statusAfterRelogin?.data));
  }

  /* ============================================================
   * FF5 重启持久化
   * ============================================================ */
  section('FF5 重启持久化（数据 / 设置 / 会话）');
  // 用 API 重新走一遍：此时账号是 admin2 / NewPass-2026（若跳过了浏览器段则此处账号仍为初始 admin/Test-pass-2026）
  let USER = 'admin2';
  let PASS = 'NewPass-2026';
  let ctx = new Session();
  let loginCtx = await ctx.post('/api/auth/login', { username: USER, password: PASS });
  if (loginCtx.status !== 200) {
    USER = 'admin';
    PASS = 'Test-pass-2026';
    ctx = new Session();
    loginCtx = await ctx.post('/api/auth/login', { username: USER, password: PASS });
  }
  check('FF5 重启前 API 登录成功', loginCtx.status === 200 && !!ctx.cookie, `user=${USER} status=${loginCtx.status}`);
  const keepCookie = ctx.cookie;
  const beforeRestart = {
    total: (await ctx.get('/api/comics?pageSize=1')).json?.data?.total ?? 0,
    favs: ((await ctx.get('/api/favorites')).json?.data?.items ?? []).length,
    settings: JSON.stringify((await ctx.get('/api/settings')).json?.data ?? {}),
  };
  // 第二个会话：登录后立即退出 —— 验证「退出」在重启后仍然失效
  const tempSess = new Session();
  await tempSess.post('/api/auth/login', { username: USER, password: PASS });
  const tempCookie = tempSess.cookie;
  await tempSess.post('/api/auth/logout');

  // 找到主服务 child 并重启
  const mainChild = children[children.length - 1];
  await killChild(mainChild);
  child = spawnServer(PORT, DATA);
  await waitHealth();
  check('FF5 重启后健康检查可达', true);
  const hc2 = spawnSync(BIN, ['-healthcheck'], { env: { ...process.env, APP_PORT: String(PORT) }, timeout: 15000 });
  check('FF5 重启后 -healthcheck 返回 0', hc2.status === 0, `exit=${hc2.status}`);

  const restored = new Session();
  restored.cookie = keepCookie;
  const afterStatus = await restored.get('/api/auth/status');
  check('FF5 重启后登录保护仍为开启且会话有效（Cookie 持久化在 DB）',
    afterStatus.status === 200 && afterStatus.json?.data?.enabled === true && afterStatus.json?.data?.authenticated === true &&
    afterStatus.json?.data?.username === USER, JSON.stringify(afterStatus.json?.data));
  const afterList = await restored.get('/api/comics?pageSize=1');
  const afterDetail = await restored.get(`/api/comics/${encodeURIComponent(comicId)}`);
  check('FF5 重启后漫画库数据保留', afterList.status === 200 && (afterList.json?.data?.total ?? 0) === beforeRestart.total && beforeRestart.total >= 8,
    `total ${beforeRestart.total}→${afterList.json?.data?.total}`);
  const afterFavs = await restored.get('/api/favorites');
  check('FF5 重启后收藏保留', ((afterFavs.json?.data?.items ?? []).length) === beforeRestart.favs && beforeRestart.favs >= 1,
    `favs=${beforeRestart.favs}→${(afterFavs.json?.data?.items ?? []).length}`);
  const afterSettings = await restored.get('/api/settings');
  check('FF5 重启后设置保留', JSON.stringify(afterSettings.json?.data ?? {}) === beforeRestart.settings);
  const afterProg = await restored.get(`/api/progress?comicIds=${encodeURIComponent(comicId)}`);
  const apItem = (afterProg.json?.data?.items ?? []).find((x) => x.comicId === comicId);
  check('FF5 重启后阅读进度保留', afterProg.status === 200 && !!apItem && !!afterDetail.json?.data?.chapters?.length, JSON.stringify(apItem ?? {}).slice(0, 90));
  const anonAfterRestart = await anon.get('/api/comics?pageSize=1');
  check('FF5 重启后匿名仍被拦（401）', anonAfterRestart.status === 401);

  const staleSess = new Session();
  staleSess.cookie = tempCookie;
  const staleRes = await staleSess.get('/api/comics?pageSize=1');
  check('FF5 重启前退出的会话重启后仍无效（401）', staleRes.status === 401, `status=${staleRes.status}`);

  /* ============================================================
   * FF6 升级兼容（模拟 2.1.6 数据目录）
   * ============================================================ */
  section('FF6 升级兼容（2.1.6 数据目录 → 2.1.7 默认启用登录保护）');
  const srcChild = children[children.length - 1];
  await killChild(srcChild);
  fs.cpSync(DATA, SNAP, { recursive: true });
  // 确保 WAL 已合并到主库文件（否则复制出来的库可能不一致）
  sqlite(SNAP, () => { /* 仅 checkpoint */ });

  const auxServers = {};
  async function startAux(key) {
    const port = AUX_PORTS[key];
    const base = `http://127.0.0.1:${port}`;
    auxServers[key] = spawnServer(port, AUX[key]);
    await waitHealth(base);
    return { base, port };
  }
  async function stopAux(key) {
    if (auxServers[key]) {
      await killChild(auxServers[key]);
      auxServers[key] = null;
    }
  }
  const resetAux = (key) => {
    fs.rmSync(AUX[key], { recursive: true, force: true });
    fs.cpSync(SNAP, AUX[key], { recursive: true });
  };

  // --- 场景 A：旧户从未碰过登录保护（无 authEnabled 键、无凭据）→ 升级后默认开启并要求首次设号，数据不丢
  resetAux('A');
  sqlite(AUX.A, (db) => {
    db.exec("DELETE FROM settings WHERE key IN ('authEnabled','authUser','authSalt','authPassHash')");
    db.exec('DELETE FROM sessions');
  });
  const a = await startAux('A');
  const sA = new Session(a.base);
  const stA0 = await sA.get('/api/auth/status');
  check('FF6A 缺 authEnabled 键 → 默认开启登录保护且无凭据',
    stA0.json?.data?.enabled === true && stA0.json?.data?.hasCredential === false && stA0.json?.data?.authenticated === false,
    JSON.stringify(stA0.json?.data));
  check('FF6A 升级后匿名访问业务接口被拦（401）', (await sA.get('/api/comics?pageSize=1')).status === 401);
  const oldSessA = new Session(a.base);
  oldSessA.cookie = keepCookie;
  check('FF6A 升级后旧会话（已被清空）无效（401）', (await oldSessA.get('/api/comics?pageSize=1')).status === 401);
  const loginA0 = await sA.post('/api/auth/login', { username: USER, password: PASS });
  check('FF6A 尚无凭据时登录提示先设账号（400）', loginA0.status === 400 && /setup/i.test(loginA0.json?.message ?? ''), `${loginA0.status} ${loginA0.json?.message}`);
  const setupA = await sA.put('/api/auth/credentials', { username: 'upgraded', password: 'Upgrade-pass-2026' });
  check('FF6A 升级后可完成首次账号设置并自动登录', setupA.status === 200 && sA.cookie.startsWith('fakenews_session='), `status=${setupA.status}`);
  // 并发首设竞态：同一时刻两个匿名请求都通过「尚无凭据」检查时，只能有一个建号成功
  resetAux('A2');
  sqlite(AUX.A2, (db) => {
    db.exec("DELETE FROM settings WHERE key IN ('authEnabled','authUser','authSalt','authPassHash')");
    db.exec('DELETE FROM sessions');
  });
  const a2 = await startAux('A2');
  const sA2a = new Session(a2.base);
  const sA2b = new Session(a2.base);
  const [raceA, raceB] = await Promise.all([
    sA2a.put('/api/auth/credentials', { username: 'first', password: 'Race-pass-2026' }),
    sA2b.put('/api/auth/credentials', { username: 'second', password: 'Race-pass-2027' }),
  ]);
  const raceStatuses = [raceA.status, raceB.status].sort().join(',');
  const raceLoser = raceA.status === 200 ? raceB : raceA;
  check('FF6A 并发首设只允许一个成功（另一个 401 login required）',
    raceStatuses === '200,401' && /login required/i.test(raceLoser.json?.message ?? ''),
    `${raceA.status}/${raceB.status} ${raceLoser.json?.message}`);
  const raceWin = raceA.status === 200 ? sA2a : sA2b;
  const raceWinUser = raceA.status === 200 ? 'first' : 'second';
  const stRace = await new Session(a2.base).get('/api/auth/status');
  check('FF6A 并发首设后仅赢家可访问、凭据为赢家所设',
    stRace.json?.data?.hasCredential === true && stRace.json?.data?.enabled === true &&
    (await raceWin.get('/api/comics?pageSize=1')).status === 200,
    `winner=${raceWinUser} ${JSON.stringify(stRace.json?.data)}`);
  await stopAux('A2');
  const listA = await sA.get('/api/comics?pageSize=1');
  const favsA = ((await sA.get('/api/favorites')).json?.data?.items ?? []).length;
  check('FF6A 首设账号后旧数据完整（漫画数 / 收藏数不变）',
    listA.status === 200 && (listA.json?.data?.total ?? 0) === beforeRestart.total && favsA === beforeRestart.favs,
    `total=${listA.json?.data?.total} favs=${favsA}`);
  const progA = await sA.get(`/api/progress?comicIds=${encodeURIComponent(comicId)}`);
  const paItem = (progA.json?.data?.items ?? []).find((x) => x.comicId === comicId);
  check('FF6A 升级后阅读进度保留', progA.status === 200 && !!paItem, JSON.stringify(paItem ?? {}).slice(0, 90));
  await stopAux('A');

  // --- 场景 B：2.1.6 用户曾显式关闭登录保护（authEnabled=false）→ 升级后保持关闭，尊重用户选择
  resetAux('B');
  sqlite(AUX.B, (db) => {
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('false', 'authEnabled');
  });
  const b = await startAux('B');
  const sB = new Session(b.base);
  const stB = await sB.get('/api/auth/status');
  check('FF6B 显式 authEnabled=false → 升级后保持关闭',
    stB.json?.data?.enabled === false && stB.json?.data?.hasCredential === true, JSON.stringify(stB.json?.data));
  check('FF6B 关闭保护时匿名访问业务接口免登录（200）', (await sB.get('/api/comics?pageSize=1')).status === 200);
  const loginB = await sB.post('/api/auth/login', { username: USER, password: PASS });
  check('FF6B 关闭保护时登录接口按原语义拒绝（400）', loginB.status === 400 && /not enabled/i.test(loginB.json?.message ?? ''), `${loginB.status} ${loginB.json?.message}`);
  if (cdp) {
    // 浏览器验证：关闭保护时 /login 直接跳回首页，无需登录
    await cdp.send('Page.navigate', { url: `${b.base}/login` });
    const bounced = await waitPath(cdp, '/', 12000);
    const gridB = await waitFor(cdp, `document.querySelectorAll('.comic-grid a').length > 0`, 15000, '关闭保护首页');
    check('FF6B 关闭保护时浏览器访问 /login 自动回首页并可浏览', bounced && gridB, `path=${await cdp.evaluate('location.pathname')}`);
  }
  const reEnable = await sB.put('/api/auth/enabled', { enabled: true, currentPassword: PASS });
  check('FF6B 关闭态下可重新开启保护（已有凭据 + 当前密码）并取得会话',
    reEnable.status === 200 && reEnable.json?.data?.enabled === true && sB.cookie.startsWith('fakenews_session='), `status=${reEnable.status}`);
  check('FF6B 重新开启后匿名请求 401、授权请求 200',
    (await new Session(b.base).get('/api/comics?pageSize=1')).status === 401 && (await sB.get('/api/comics?pageSize=1')).status === 200);
  await stopAux('B');

  // --- 场景 C：2.1.6 已有凭据与旧会话，但缺 authEnabled 键 → 默认开启，旧会话/旧密码仍可用
  resetAux('C');
  sqlite(AUX.C, (db) => {
    db.prepare('DELETE FROM settings WHERE key = ?').run('authEnabled');
  });
  const cf = await startAux('C');
  const sC = new Session(cf.base);
  const stC = await sC.get('/api/auth/status');
  check('FF6C 缺键但已有凭据 → 默认开启且标记 hasCredential',
    stC.json?.data?.enabled === true && stC.json?.data?.hasCredential === true && stC.json?.data?.authenticated === false,
    JSON.stringify(stC.json?.data));
  check('FF6C 匿名访问被拦（401）', (await sC.get('/api/comics?pageSize=1')).status === 401);
  const oldSessC = new Session(cf.base);
  oldSessC.cookie = keepCookie;
  const oldSessComics = await oldSessC.get('/api/comics?pageSize=1');
  check('FF6C 升级前已存在的有效会话继续可用（200）', oldSessComics.status === 200, `status=${oldSessComics.status}`);
  const badC = await sC.post('/api/auth/login', { username: USER, password: 'WrongPass-999' });
  check('FF6C 错误密码仍被拒（401）', badC.status === 401);
  const goodC = await sC.post('/api/auth/login', { username: USER, password: PASS });
  check('FF6C 升级前设的账号密码可正常登录（200）', goodC.status === 200 && sC.cookie.startsWith('fakenews_session='), `${goodC.status}`);
  check('FF6C 登录后可访问旧数据（200）', (await sC.get('/api/comics?pageSize=1')).status === 200);
  await stopAux('C');
}

/* ============================================================
 * 收尾
 * ============================================================ */
const finish = () => {
  cleanup();
  if (!KEEP) {
    for (const d of [FIXTURES, LIB, DATA, SNAP, UPLOAD_DIR, ...Object.values(AUX)]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } else {
    console.log(`\n保留临时目录：${LIB} / ${DATA} / ${SNAP}`);
  }
};

main()
  .then(() => {
    finish();
    console.log('\n' + '='.repeat(66));
    console.log(`从部署到使用全流程校验：通过 ${pass} · 失败 ${failures.length}`);
    if (failures.length) {
      console.log('失败项：');
      for (const f of failures) console.log('  ✗ ' + f);
    }
    console.log('='.repeat(66));
    process.exit(failures.length ? 1 : 0);
  })
  .catch((e) => {
    console.error('\n全流程校验异常：', e.stack || e.message);
    finish();
    process.exit(1);
  });
