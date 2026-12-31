// 网易云音乐：搜索 / 播放地址 / 歌词（含翻译、罗马音）/ 扫码登录
import crypto from 'node:crypto';
import { config, saveConfig } from '../store.js';
import { UA, parseCookie, mergeCookie, setCookiesFrom, fetchJSON, fetchT } from '../util.js';

const BASE = 'https://music.163.com';
const PRESET_KEY = '0CoJUm6Qyw8W8jud';
const IV = '0102030405060708';
const MODULUS =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';

function aes(text, key) {
  const c = crypto.createCipheriv('aes-128-cbc', key, IV);
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}
function modPow(b, e, m) {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
function rsa(text) {
  const m = BigInt('0x' + Buffer.from([...text].reverse().join('')).toString('hex'));
  return modPow(m, 0x10001n, BigInt('0x' + MODULUS)).toString(16).padStart(256, '0');
}
function weapiBody(obj) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const sec = Array.from(crypto.randomBytes(16), (b) => chars[b % chars.length]).join('');
  return new URLSearchParams({ params: aes(aes(JSON.stringify(obj), PRESET_KEY), sec), encSecKey: rsa(sec) });
}

function cookie() {
  return mergeCookie(config.cookies.netease, { os: 'pc', appver: '3.0.18' });
}

async function weapi(path, data = {}, { raw = false, cookieOverride } = {}) {
  const ck = cookieOverride ?? cookie();
  const csrf = parseCookie(ck).__csrf || '';
  const res = await fetchT(`${BASE}/weapi${path}?csrf_token=${csrf}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: BASE + '/',
      Origin: BASE,
      'User-Agent': UA,
      Cookie: ck,
    },
    body: weapiBody({ ...data, csrf_token: csrf }),
  });
  if (raw) return res;
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('网易云接口异常：' + text.slice(0, 100));
  }
}

function normalize(s) {
  const al = s.al || s.album || {};
  const ar = s.ar || s.artists || [];
  return {
    source: 'netease',
    id: String(s.id),
    title: s.name,
    subtitle: (s.tns || s.alia || s.alias || [])[0] || '',
    artist: ar.map((a) => a.name.trim()).join(' / '),
    album: al.name || '',
    cover: al.picUrl ? al.picUrl.replace(/^http:/, 'https:') + '?param=500y500' : '',
    duration: Math.round((s.dt || s.duration || 0) / 1000),
    vip: s.fee === 1 || s.fee === 4,
    extra: {},
  };
}

export async function search(keyword, limit = 10) {
  let d = await weapi('/cloudsearch/get/web', { s: keyword, type: 1, limit, offset: 0, total: true }).catch(() => null);
  let songs = d?.result?.songs;
  if (!songs) {
    d = await fetchJSON(`${BASE}/api/cloudsearch/pc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA, Cookie: cookie() },
      body: new URLSearchParams({ s: keyword, type: '1', limit: String(limit), offset: '0' }),
    });
    songs = d?.result?.songs || [];
  }
  return songs.map(normalize);
}

export async function getById(id) {
  const d = await weapi('/v3/song/detail', { c: JSON.stringify([{ id: Number(id) }]) });
  const s = d?.songs?.[0];
  if (!s) throw new Error('网易云找不到这首歌：' + id);
  return normalize(s);
}

export async function getUrl(song) {
  const d = await weapi('/song/enhance/player/url/v1', {
    ids: JSON.stringify([Number(song.id)]),
    level: 'exhigh',
    encodeType: 'aac',
  });
  const item = d?.data?.[0];
  if (!item?.url) {
    const loggedIn = !!parseCookie(config.cookies.netease).MUSIC_U;
    throw new Error(loggedIn ? '网易云没有返回播放地址（可能需要黑胶VIP或无版权）' : '网易云需要登录才能播放，请在控制台登录');
  }
  if (item.freeTrialInfo) {
    // 只有试听片段时也照样播放，但提示一下
    console.warn(`[网易云] ${song.title} 只能试听片段（需要VIP）`);
  }
  return { url: item.url.replace(/^http:/, 'https:'), headers: {} };
}

export async function getLyrics(song) {
  const d = await fetchJSON(`${BASE}/api/song/lyric?id=${song.id}&lv=-1&tv=-1&rv=-1&kv=-1`, {
    headers: { 'User-Agent': UA, Cookie: cookie(), Referer: BASE + '/' },
  });
  return { lrc: d?.lrc?.lyric || '', trans: d?.tlyric?.lyric || '', roma: d?.romalrc?.lyric || '' };
}

export async function status() {
  if (!parseCookie(config.cookies.netease).MUSIC_U) return { loggedIn: false };
  try {
    const d = await weapi('/w/nuser/account/get', {});
    if (d?.profile) return { loggedIn: true, nick: d.profile.nickname, vip: d.account?.vipType > 0 };
  } catch {}
  return { loggedIn: false, message: 'Cookie 已失效' };
}

// ---------------- 登录续期 ----------------
// MUSIC_U 本身有效期很长；每天调用一次 token/refresh，让服务端顺延有效期（有新 Cookie 就保存）。
export function refreshDue() {
  if (!parseCookie(config.cookies.netease).MUSIC_U) return false;
  return Date.now() - (config.auth.netease?.refreshedAt || 0) > 24 * 3600e3;
}

export async function refresh() {
  if (!parseCookie(config.cookies.netease).MUSIC_U) return { ok: false, message: '未登录' };
  const res = await weapi('/login/token/refresh', {}, { raw: true });
  const got = setCookiesFrom(res);
  const d = await res.json().catch(() => ({}));
  config.auth.netease = { ...config.auth.netease, refreshedAt: Date.now() };
  if (d.code === 200) {
    const keep = {};
    if (got.MUSIC_U) keep.MUSIC_U = got.MUSIC_U;
    if (got.__csrf) keep.__csrf = got.__csrf;
    if (Object.keys(keep).length) config.cookies.netease = mergeCookie(config.cookies.netease, keep);
    saveConfig();
    return { ok: true, message: '已续期' };
  }
  saveConfig();
  return { ok: false, code: d.code, message: d.code === 301 ? '登录已失效，需要重新扫码' : `续期失败（code ${d.code}）` };
}

// ---------------- 扫码登录（网易云 App 扫码） ----------------
const qrSessions = new Map();

export async function qrStart() {
  const d = await weapi('/login/qrcode/unikey', { type: 1 });
  if (!d?.unikey) throw new Error('获取二维码失败：' + JSON.stringify(d).slice(0, 80));
  const id = Math.random().toString(36).slice(2);
  qrSessions.set(id, d.unikey);
  return { id, content: `https://music.163.com/login?codekey=${d.unikey}` };
}

export async function qrPoll(id) {
  const key = qrSessions.get(id);
  if (!key) return { status: 'expired', message: '二维码已失效' };
  const res = await weapi('/login/qrcode/client/login', { key, type: 1 }, { raw: true });
  const got = setCookiesFrom(res);
  const d = await res.json().catch(() => ({}));
  switch (d.code) {
    case 801: return { status: 'waiting', message: '请用网易云音乐 App 扫码' };
    case 802: return { status: 'scanned', message: `已扫码（${d.nickname || ''}），请在手机上确认` };
    case 800: qrSessions.delete(id); return { status: 'expired', message: '二维码已过期' };
    case 803: {
      qrSessions.delete(id);
      const ck = { ...got, ...parseCookie((d.cookie || '').replace(/;\s*(Max-Age|Expires|Path|Domain|HTTPOnly)[^;]*/gi, '')) };
      if (!ck.MUSIC_U) return { status: 'error', message: '登录成功但没拿到 MUSIC_U，请改用手动粘贴 Cookie' };
      config.cookies.netease = mergeCookie('', { MUSIC_U: ck.MUSIC_U, __csrf: ck.__csrf });
      saveConfig();
      return { status: 'success', message: '登录成功' };
    }
    default:
      return { status: 'error', message: d.message || `网易云返回 ${d.code}（可能需要在 App 中验证，可改用手动粘贴 Cookie）` };
  }
}

/** 读取歌单：返回 { name, songs }。私密歌单需要登录 */
export async function playlist(id, max = 1000) {
  const d = await weapi('/v6/playlist/detail', { id: String(id), n: 100000, s: 0 });
  if (d.code !== 200 || !d.playlist) throw new Error(d.code === 404 || d.code === 401 ? '歌单不存在或是私密歌单' : '网易云歌单读取失败：' + (d.message || d.msg || d.code));
  const ids = (d.playlist.trackIds || []).map((t) => t.id).slice(0, max);
  const songs = [];
  for (let i = 0; i < ids.length; i += 300) {
    const r = await weapi('/v3/song/detail', { c: JSON.stringify(ids.slice(i, i + 300).map((id) => ({ id }))) });
    songs.push(...(r.songs || []).map(normalize));
  }
  return { name: d.playlist.name || '', total: d.playlist.trackCount || ids.length, songs };
}
