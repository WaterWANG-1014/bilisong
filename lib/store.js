// 配置与队列的持久化（data/ 目录下的 JSON 文件）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(here, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
// 登录 Cookie 存在这里：只让当前系统用户能读（Windows 上这两句无效果，靠用户目录权限）
try { fs.chmodSync(DATA_DIR, 0o700); } catch {}
for (const f of ['config.json', 'queue.json', 'favorites.json']) { try { fs.chmodSync(path.join(DATA_DIR, f), 0o600); } catch {} }

const DEFAULT_CONFIG = {
  port: 5180,
  roomId: '',
  autoConnect: true,
  cookies: { qq: '', netease: '', bilibili: '' },
  // 续期用的凭证（refresh_token 等）和上次续期时间，同样只存在本机
  auth: { qq: {}, netease: {}, bilibili: {} },
  rules: {
    prefix: '点歌',
    maxPerUser: 2,
    maxQueue: 30,
    cooldownSec: 0,
    minMedalLevel: 0,
    maxDurationSec: 600,
    guardPriority: true,
    allowRequesterSkip: true,
    allowAdminSkip: true,
    blacklist: [],
    sourceOrder: ['qq', 'netease', 'bilibili'],
    preferFavorites: true, // 点歌时先从收藏曲目里找
  },
  translate: {
    enabled: true,
    provider: 'deepseek', // 见 lib/translate.js 的 PROVIDERS
    target: '简体中文',
    // providers: { deepseek: { apiKey, model, baseUrl }, ... } 首次启动时生成
  },
  player: { volume: 0.8, idleShuffle: true },
};

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue; // 防原型污染
    out[k] = k in base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch {
    return fallback;
  }
}

const timers = {};
function writeJSON(file, data) {
  clearTimeout(timers[file]);
  timers[file] = setTimeout(() => {
    const p = path.join(DATA_DIR, file);
    const text = JSON.stringify(data, null, 2);
    try {
      fs.writeFileSync(p + '.tmp', text, { mode: 0o600 });
      fs.renameSync(p + '.tmp', p);
    } catch {
      // Windows 上文件被杀毒软件等占用时 rename 可能失败，退回直接写
      try { fs.writeFileSync(p, text, { mode: 0o600 }); } catch (e) { console.warn('[保存] ' + e.message); }
    }
  }, 200);
}

export const config = deepMerge(DEFAULT_CONFIG, readJSON('config.json', {}));
export function saveConfig() {
  writeJSON('config.json', config);
}
export function patchConfig(patch) {
  Object.assign(config, deepMerge(config, patch));
  saveConfig();
}

const saved = readJSON('queue.json', {});
export const state = {
  queue: saved.queue || [],
  history: saved.history || [],
  idleList: saved.idleList || [],
  current: saved.current || null,
  // 收藏曲目单独存一个文件，方便备份；点歌时优先用这里的版本
  favorites: readJSON('favorites.json', []),
};
if (!Array.isArray(state.favorites)) state.favorites = [];
export function saveFavorites() {
  writeJSON('favorites.json', state.favorites);
}
export function saveState() {
  writeJSON('queue.json', {
    queue: state.queue,
    history: state.history.slice(0, 100),
    idleList: state.idleList,
    current: state.current,
  });
}

export function cacheGet(name) {
  return readJSON(path.join('cache', name + '.json'), null);
}
export function cacheSet(name, data) {
  fs.mkdirSync(path.join(DATA_DIR, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'cache', name + '.json'), JSON.stringify(data));
}
