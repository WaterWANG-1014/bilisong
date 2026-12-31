// 点歌机服务器：控制台 + OBS 展示页 + API + 音频代理
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { config, saveConfig, patchConfig, DATA_DIR } from './lib/store.js';
import { sources, SOURCE_NAMES } from './lib/sources/index.js';
import { Danmaku } from './lib/danmaku.js';
import * as core from './lib/core.js';
import * as authKeeper from './lib/auth.js';
import { PROVIDERS, testTranslate } from './lib/translate.js';
import { state } from './lib/store.js';
import * as importer from './lib/importer.js';
import { parseCookie, fetchT } from './lib/util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');
const PORT = Number(process.env.PORT || config.port || 5180);
const HOST = process.env.HOST || config.host || '127.0.0.1';

const danmaku = new Danmaku();
core.setAnchorGetter(() => danmaku.anchorUid);
danmaku.on('status', (s) => core.bus.emit('event', { type: 'room', data: s }));
danmaku.on('danmaku', (m) => {
  core.bus.emit('event', { type: 'danmaku', data: { text: m.text, name: m.user.name, guard: m.user.guard } });
  core.handleDanmaku(m).catch((e) => console.warn('[点歌] ' + e.message));
});

// ---------------- 小工具 ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json' };

const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end(body);
}
const MAX_BODY = 1024 * 1024;
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) { const e = new Error('请求太大'); e.status = 413; throw e; }
    chunks.push(c);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  if (!s) return {};
  try { return JSON.parse(s); } catch { return {}; }
}
const CUSTOM = path.join(DATA_DIR, 'custom');
try { fs.mkdirSync(CUSTOM, { recursive: true, mode: 0o700 }); } catch {}
function serveFile(res, file, base = PUBLIC) {
  const p = path.normalize(path.join(base, file));
  if (!p.startsWith(base + path.sep)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(p, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(p)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ...SEC_HEADERS,
      // 只允许被自己的页面嵌入（控制台里的 OBS 预览），防止别的网站把控制台套进 iframe 骗点击
      'Content-Security-Policy': "frame-ancestors 'self'",
    });
    res.end(buf);
  });
}

function publicConfig() {
  const { cookies, auth, accessKey, translate, ...rest } = config;
  return {
    ...rest,
    // API Key 只回传末 4 位
    translate: {
      ...translate,
      providers: Object.fromEntries(Object.entries(translate.providers || {}).map(([k, v]) => [k, { ...v, apiKey: v.apiKey ? '••••' + v.apiKey.slice(-4) : '' }])),
      presets: PROVIDERS,
    },
    // 局域网模式下，OBS 链接需要带上访问密钥（能调到这里的已经通过了密钥校验）
    lanKey: LAN_MODE ? config.accessKey : undefined,
  };
}

async function loginStatus() {
  return authKeeper.checkAll({ refresh: false });
}

// ---------------- SSE ----------------
const clients = new Set();
core.bus.on('event', (ev) => {
  const line = `event: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`;
  for (const c of clients) c.write(line);
});
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 20000);

// 图片代理只允许这些域名（用于封面取色；避免成为开放代理）
const IMG_HOSTS = [/\.gtimg\.cn$/, /\.music\.126\.net$/, /\.hdslb\.com$/, /\.qpic\.cn$/];

// ---------------- 路由 ----------------
const routes = {
  'GET /api/state': () => ({ ...core.publicState(), lyrics: core.getLyrics(), room: danmaku.info() }),
  'GET /api/config': () => publicConfig(),
  'POST /api/config': (b) => {
    // 只允许改这些项；host/port/登录信息只能通过登录流程或手动编辑 data/config.json 修改
    const ALLOWED = ['roomId', 'autoConnect', 'rules', 'translate', 'player'];
    const patch = Object.fromEntries(Object.entries(b || {}).filter(([k]) => ALLOWED.includes(k)));
    if (patch.translate) {
      const t = patch.translate;
      delete t.presets;
      delete t.apiKey;
      if (t.provider !== undefined && !Object.hasOwn(PROVIDERS, t.provider)) delete t.provider;
      for (const [name, v] of Object.entries(t.providers || {})) {
        if (!Object.hasOwn(PROVIDERS, name) || typeof v !== 'object' || !v) { delete t.providers[name]; continue; }
        // 回传的是打码的 key（没改）就不覆盖
        if (v.apiKey === undefined || String(v.apiKey).startsWith('••••')) delete v.apiKey;
        if (v.baseUrl && !/^https?:\/\//i.test(v.baseUrl)) throw new Error('接口地址要以 https:// 开头');
      }
    }
    patchConfig(patch);
    return publicConfig();
  },
  'GET /api/search': async (_, q) => {
    const src = sources[q.get('source')];
    if (!src) throw new Error('未知平台');
    return src.search(q.get('q') || '', 15);
  },
  'POST /api/queue/add': async (b) => {
    let song = b.song;
    if (!song && b.keyword) song = (await core.findSong(b.keyword, { source: b.source || null, maxDuration: 0 })).song;
    if (!song) throw new Error('缺少歌曲');
    return core.enqueue(song, { uid: 'host', name: b.name || '主播', isAnchor: true }, { top: !!b.top });
  },
  'POST /api/queue/remove': (b) => core.removeItem(b.uid),
  'POST /api/queue/move': (b) => core.moveItem(b.uid, Number(b.to)),
  'POST /api/queue/clear': () => core.clearQueue(),
  'POST /api/queue/play': (b) => core.playNow(b.uid),
  'GET /api/history': () => core.getHistory(),
  'GET /api/idle': () => core.getIdleList(),
  'POST /api/idle/add': (b) => core.addIdle(b.song),
  'POST /api/idle/remove': (b) => core.removeIdle(b.source, b.id),
  'POST /api/idle/clear': () => core.clearIdle(),
  'GET /api/favorites': () => core.getFavorites(),
  'POST /api/favorites/add': (b) => core.addFavorite(b.song, { aliases: b.aliases }),
  'POST /api/favorites/remove': (b) => core.removeFavorite(b.source, b.id),
  'POST /api/favorites/aliases': (b) => core.setFavoriteAliases(b.source, b.id, b.aliases),
  'POST /api/favorites/clear': () => core.clearFavorites(),
  'POST /api/import/start': (b) => importer.start({ text: String(b.text || ''), target: b.target, replace: !!b.replace, source: b.source || null }),
  'POST /api/import/cancel': () => importer.cancel(),
  'GET /api/import/status': () => importer.status() || { status: 'none' },
  'POST /api/control': (b) => core.control(b.action, b.value),
  'POST /api/player/report': (b) => core.report(b),
  'POST /api/player/ended': (b) => core.ended(b.itemUid),
  'POST /api/player/error': (b) => core.playerError(b.itemUid, b.message),
  'POST /api/lyrics/offset': (b) => core.setLyricsOffset(b.delta, b.absolute),
  'POST /api/lyrics/translate': () => { core.translateCurrent(); return { ok: true }; },
  'POST /api/translate/test': () => testTranslate(),
  'POST /api/room/connect': (b) => {
    const room = String(b.roomId || config.roomId || '').trim();
    if (!/^\d+$/.test(room)) throw new Error('请输入直播间号（纯数字）');
    config.roomId = room;
    saveConfig();
    danmaku.start(room);
    authKeeper.checkAll().catch(() => {}); // 开播连房间时顺便检查登录
    return { ok: true };
  },
  'POST /api/room/disconnect': () => { danmaku.stop(); return { ok: true }; },
  'POST /api/test-danmaku': async (b) => {
    const priv = !!b.admin;
    await core.handleDanmaku({ text: String(b.text || ''), user: { uid: 'test:' + (b.name || '测试观众'), name: b.name || '测试观众', guard: Number(b.guard) || 0, isAdmin: priv, medal: null } });
    return { ok: true };
  },
  'GET /api/login/status': () => loginStatus(),
  'POST /api/login/check': () => authKeeper.checkAll({ refresh: true, force: true }),
};

async function handleLogin(method, parts, body, res) {
  // /api/login/:src/qr  |  /api/login/:src/qr/:id  |  /api/login/:src/cookie  |  /api/login/:src/logout
  const [, , , srcName, action, id] = parts;
  const src = sources[srcName];
  if (!src) return send(res, 404, { error: '未知平台' });
  if (action === 'qr' && method === 'POST') {
    const r = await src.qrStart();
    if (r.content && !r.image) r.image = await QRCode.toDataURL(r.content, { margin: 1, width: 240 });
    return send(res, 200, { id: r.id, image: r.image });
  }
  if (action === 'qr' && method === 'GET' && id) {
    const r = await src.qrPoll(id);
    if (r.status === 'success') await authKeeper.checkAll({ refresh: false });
    return send(res, 200, r);
  }
  if (action === 'cookie' && method === 'POST') {
    const ck = String(body.cookie || '').trim();
    const keys = parseCookie(ck);
    if (!Object.keys(keys).length) throw new Error('Cookie 格式不对，应为 a=1; b=2 这种形式');
    config.auth[srcName] = {};
    if (srcName === 'bilibili') {
      // refresh_token 在浏览器 localStorage 的 ac_time_value 里，可以附在 Cookie 后面一起粘贴
      if (keys.ac_time_value) config.auth.bilibili.refresh_token = keys.ac_time_value;
      delete keys.ac_time_value;
      const old = parseCookie(config.cookies.bilibili);
      config.cookies.bilibili = Object.entries({ buvid3: old.buvid3, buvid4: old.buvid4, ...keys }).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
    } else config.cookies[srcName] = ck;
    saveConfig();
    const st = await authKeeper.checkAll({ refresh: false });
    return send(res, 200, st[srcName]);
  }
  if (action === 'logout' && method === 'POST') {
    if (srcName === 'bilibili') {
      const old = parseCookie(config.cookies.bilibili);
      config.cookies.bilibili = old.buvid3 ? `buvid3=${old.buvid3}` : '';
    } else config.cookies[srcName] = '';
    config.auth[srcName] = {};
    saveConfig();
    await authKeeper.checkAll({ refresh: false });
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'not found' });
}

async function handleStream(req, res, itemUid) {
  const item = state.current?.uid === itemUid ? state.current : state.queue.find((x) => x.uid === itemUid);
  if (!item) return send(res, 404, { error: '歌曲不在队列中' });
  let target;
  try {
    target = await core.resolveUrl(item);
  } catch (e) {
    return send(res, 502, { error: e.message });
  }
  const headers = { ...target.headers };
  if (req.headers.range) headers.Range = req.headers.range;
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  try {
    let up = await fetch(target.url, { headers, signal: ctrl.signal });
    if (up.status === 403 || up.status === 404) {
      target = await core.resolveUrl(item, true);
      up = await fetch(target.url, { headers: { ...target.headers, ...(req.headers.range ? { Range: req.headers.range } : {}) }, signal: ctrl.signal });
    }
    const out = { 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    for (const h of ['content-type', 'content-length', 'content-range']) {
      const v = up.headers.get(h);
      if (v) out[h] = v;
    }
    if (out['content-type'] === 'video/mp4') out['content-type'] = 'audio/mp4';
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 502, { error: e.message });
    else res.destroy();
  }
}

async function handleImg(res, url) {
  let u;
  try { u = new URL(url); } catch { return send(res, 400, { error: 'bad url' }); }
  const allowed = (x) => /^https?:$/.test(x.protocol) && IMG_HOSTS.some((r) => r.test(x.hostname));
  if (!allowed(u)) return send(res, 403, { error: 'host not allowed' });
  try {
    // 自己处理跳转，每一跳都重新检查域名，避免被跳到别的地址
    let up;
    for (let hop = 0; ; hop++) {
      up = await fetchT(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'manual' }, 10000);
      const loc = up.status >= 300 && up.status < 400 && up.headers.get('location');
      if (!loc) break;
      u = new URL(loc, u);
      if (hop >= 3 || !allowed(u)) return send(res, 403, { error: 'redirect not allowed' });
    }
    const type = up.headers.get('content-type') || 'image/jpeg';
    if (!/^image\//.test(type)) return send(res, 415, { error: 'not an image' });
    const buf = Buffer.from(await up.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return send(res, 413, { error: 'image too large' });
    res.writeHead(up.status, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', ...SEC_HEADERS });
    res.end(buf);
  } catch (e) {
    send(res, 502, { error: e.message });
  }
}

// ---------------- 访问控制 ----------------
// 1) 只接受用本机地址（或局域网模式下的 IP）访问：防 DNS rebinding（恶意域名解析到 127.0.0.1 来读写接口）
// 2) 改动类请求必须是同源的 JSON 请求：防止你浏览的其他网页偷偷调用本机接口（CSRF）
// 3) 局域网模式（host 不是本机地址）下所有请求都要带访问密钥
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LAN_MODE = !LOOPBACK.has(HOST);
if (LAN_MODE && !config.accessKey) {
  config.accessKey = crypto.randomBytes(12).toString('base64url');
  saveConfig();
}
function hostOk(hostHeader = '') {
  let h;
  try { h = new URL('http://' + hostHeader).hostname; } catch { return false; }
  if (LOOPBACK.has(h)) return true;
  if (!LAN_MODE) return false;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith('[') || (config.allowedHosts || []).includes(h);
}
function keyOk(req, u) {
  if (!LAN_MODE) return true;
  const want = Buffer.from(config.accessKey);
  const cookieKey = parseCookie(req.headers.cookie || '').bsk || '';
  const given = Buffer.from(u.searchParams.get('key') || cookieKey);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}
function checkRequest(req, res, u) {
  if (!hostOk(req.headers.host)) return { status: 421, error: 'host not allowed' };
  if (!keyOk(req, u)) return { status: 401, error: '需要访问密钥：用启动窗口里打印的链接打开' };
  if (LAN_MODE && u.searchParams.get('key')) {
    res.setHeader('Set-Cookie', `bsk=${config.accessKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return { status: 403, error: 'cross-site request blocked' };
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      try { if (new URL(origin).host !== req.headers.host) return { status: 403, error: 'cross-origin request blocked' }; }
      catch { return { status: 403, error: 'bad origin' }; }
    } else if (origin === 'null') return { status: 403, error: 'bad origin' };
    // 只收 JSON：浏览器跨站发 JSON 必须先预检，而这里不响应预检，所以跨站请求发不过来
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return { status: 415, error: '只接受 application/json' };
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const denied = checkRequest(req, res, u);
  if (denied) return send(res, denied.status, { error: denied.error });
  try {
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...SEC_HEADERS });
      res.write(`event: state\ndata: ${JSON.stringify(core.publicState())}\n\n`);
      res.write(`event: lyrics\ndata: ${JSON.stringify(core.getLyrics())}\n\n`);
      res.write(`event: room\ndata: ${JSON.stringify(danmaku.info())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (p.startsWith('/api/stream/')) return handleStream(req, res, p.slice('/api/stream/'.length));
    if (p === '/api/img') return handleImg(res, u.searchParams.get('url'));
    if (p.startsWith('/api/login/') && !routes[`${req.method} ${p}`]) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      return await handleLogin(req.method, p.split('/'), body, res);
    }
    const fn = routes[`${req.method} ${p}`];
    if (fn) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const r = await fn(body, u.searchParams);
      return send(res, 200, r ?? { ok: true });
    }
    if (req.method === 'GET') {
      if (p === '/' || p === '/admin') return serveFile(res, 'admin.html');
      if (p === '/overlay') return serveFile(res, 'overlay.html');
      // 主播自己放的图片（比如跑步小人）：data/custom 里，只给图片
      if (p.startsWith('/custom/')) {
        const name = decodeURIComponent(p.slice(8));
        if (!/^[\w.-]+\.(png|gif|webp)$/i.test(name)) return send(res, 404, { error: 'not found' });
        return serveFile(res, name, CUSTOM);
      }
      return serveFile(res, p.slice(1));
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.warn(`[API] ${req.method} ${p}: ${e.message}`);
    if (!res.headersSent) send(res, e.status || 400, { error: e.message });
  }
});

const base = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
function openBrowser(url) {
  if (!process.env.OPEN_BROWSER) return;
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // 多半是已经开着一个了：直接打开它的控制台
    console.log(`端口 ${PORT} 已被占用，点歌机可能已经在运行，正在打开 ${base}/`);
    console.log('如果打不开，是别的程序占了这个端口，可以在 data/config.json 里改 "port"。');
    openBrowser(base + '/' + (LAN_MODE ? `?key=${config.accessKey}` : ''));
    setTimeout(() => process.exit(1), 1500);
    return;
  }
  throw e;
});
server.listen(PORT, HOST, () => {
  console.log('\n点歌机已启动');
  const k = LAN_MODE ? `?key=${config.accessKey}` : '';
  console.log(`   控制台：      ${base}/${k}`);
  console.log(`   OBS 浏览器源：${base}/overlay${k ? k + '&' : '?'}audio=1\n`);
  if (LAN_MODE) console.log(`   局域网模式：监听 ${HOST}，其他设备要用上面带 key 的链接访问。密钥在 data/config.json 的 accessKey，泄露了删掉它重启即可换新。\n`);
  if (process.platform === 'win32') console.log('   关掉这个窗口就会停止点歌机。\n');
  openBrowser(base + '/');
  core.boot();
  authKeeper.startKeepAlive();
  if (config.autoConnect && config.roomId) danmaku.start(config.roomId);
});
