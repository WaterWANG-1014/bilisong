// 登录保活：定时续期各平台登录，失效时通知控制台（只发给控制台，不会出现在直播画面上）
import { config } from './store.js';
import { sources, SOURCE_NAMES } from './sources/index.js';
import { parseCookie } from './util.js';
import { bus } from './core.js';

const CHECK_EVERY = 30 * 60e3; // 30 分钟检查一次
const WARN_BEFORE = 24 * 3600e3; // 24 小时内过期就提醒

const MAIN_KEY = { qq: ['qqmusic_key', 'qm_keyst'], netease: ['MUSIC_U'], bilibili: ['SESSDATA'] };
function hasCredential(src) {
  const c = parseCookie(config.cookies[src]);
  return MAIN_KEY[src].some((k) => c[k]);
}

const state = {}; // src -> { loggedIn, nick, message, expiresAt, refresh: {ok,message,at}, alert }
let running = null;

function alertFor(src, s) {
  const name = SOURCE_NAMES[src];
  if (hasCredential(src) && !s.loggedIn) return `${name}的登录过期了，重新扫码才能继续出赛`;
  if (s.loggedIn && s.expiresAt && s.expiresAt - Date.now() < WARN_BEFORE) {
    const h = Math.max(0, Math.round((s.expiresAt - Date.now()) / 3600e3));
    return `${name}的登录 ${h} 小时后过期，自动续期没成功，赛前最好重新扫码`;
  }
  return '';
}

async function checkOne(src, { refresh, force }) {
  const mod = sources[src];
  const prev = state[src];
  let r = hasCredential(src) ? prev?.refresh || null : null; // 退出登录后清掉旧的续期记录
  if (refresh && hasCredential(src) && mod.refresh && (force || mod.refreshDue?.())) {
    try {
      r = { ...(await mod.refresh()), at: Date.now() };
    } catch (e) {
      r = { ok: false, message: e.message, at: Date.now() };
    }
    if (!r.skipped) console.log(`[登录] ${SOURCE_NAMES[src]}续期：${r.message}`);
  }
  let s;
  try {
    s = await mod.status();
  } catch (e) {
    s = { loggedIn: false, message: e.message };
  }
  const out = { ...s, refresh: r };
  out.alert = alertFor(src, out);
  state[src] = out;
  // 原本登录着、现在掉了：弹一次提示
  if (prev?.loggedIn && !out.loggedIn) {
    bus.emit('event', { type: 'toast', data: { text: `${SOURCE_NAMES[src]}登录失效了`, kind: 'fail', adminOnly: true } });
  }
  return out;
}

/** 检查（并按需续期）所有平台。refresh=false 只查状态；force=true 无视间隔立即续期 */
export async function checkAll({ refresh = true, force = false } = {}) {
  if (running) return running;
  running = (async () => {
    await Promise.all(Object.keys(sources).map((k) => checkOne(k, { refresh, force })));
    bus.emit('event', { type: 'auth', data: getState() });
    return getState();
  })().finally(() => { running = null; });
  return running;
}

export function getState() {
  // 不把任何凭证返回给前端，只给状态
  const out = {};
  for (const [k, s] of Object.entries(state)) {
    out[k] = {
      loggedIn: !!s.loggedIn,
      nick: s.nick || '',
      uin: s.uin,
      message: s.message || '',
      expiresAt: s.expiresAt || null,
      canRefresh: s.canRefresh,
      refresh: s.refresh ? { ok: s.refresh.ok, message: s.refresh.message, at: s.refresh.at } : null,
      alert: s.alert || '',
    };
  }
  return out;
}

export function startKeepAlive() {
  setTimeout(() => checkAll().catch(() => {}), 3000);
  setInterval(() => checkAll().catch(() => {}), CHECK_EVERY).unref();
}
