import nodeCrypto from 'node:crypto';
// B站视频作为音源：BV号/链接直接点歌、搜索、扫码登录、buvid 管理
import { config, saveConfig } from '../store.js';
import { UA, parseCookie, mergeCookie, setCookiesFrom, fetchJSON, fetchT, stripTags } from '../util.js';
import { signQuery, getNav } from '../wbi.js';

const HEAD = () => ({ 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: config.cookies.bilibili || '' });

/** 确保 Cookie 里有 buvid3（B站很多接口没有它会返回 -352/-412） */
export async function ensureBuvid() {
  const c = parseCookie(config.cookies.bilibili);
  if (c.buvid3) return c.buvid3;
  const d = await fetchJSON('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'User-Agent': UA } });
  const b3 = d?.data?.b_3;
  if (b3) {
    config.cookies.bilibili = mergeCookie(config.cookies.bilibili, { buvid3: b3, buvid4: d.data.b_4 });
    saveConfig();
  }
  return b3 || '';
}

export function parseBvid(text = '') {
  const m = String(text).match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : null;
}

function fmtDur(s) {
  if (typeof s === 'number') return s;
  const parts = String(s || '0').split(':').map(Number);
  return parts.reduce((a, b) => a * 60 + b, 0);
}

export async function getById(id) {
  const [bvid, pageStr] = String(id).split('_');
  await ensureBuvid();
  const d = await fetchJSON(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { headers: HEAD() });
  if (d.code !== 0) throw new Error('B站视频获取失败：' + d.message);
  const v = d.data;
  const page = v.pages?.[(Number(pageStr) || 1) - 1] || v.pages?.[0];
  return {
    source: 'bilibili',
    id: pageStr ? `${bvid}_${pageStr}` : bvid,
    title: v.title + (v.pages?.length > 1 && page?.part ? ` · ${page.part}` : ''),
    subtitle: '',
    artist: v.owner?.name || '',
    album: 'B站视频',
    cover: (v.pic || '').replace(/^http:/, 'https:'),
    duration: page?.duration || v.duration || 0,
    vip: false,
    extra: { bvid, cid: page?.cid || v.cid },
  };
}

export async function search(keyword, limit = 10) {
  await ensureBuvid();
  const bv = parseBvid(keyword);
  if (bv) return [await getById(bv)];
  const q = await signQuery({ search_type: 'video', keyword, page: 1, page_size: limit }, config.cookies.bilibili);
  const d = await fetchJSON(`https://api.bilibili.com/x/web-interface/wbi/search/type?${q}`, { headers: HEAD() });
  if (d.code !== 0) throw new Error('B站搜索失败：' + d.message);
  return (d.data?.result || []).slice(0, limit).map((v) => ({
    source: 'bilibili',
    id: v.bvid,
    title: stripTags(v.title),
    subtitle: '',
    artist: v.author,
    album: 'B站视频',
    cover: (v.pic?.startsWith('//') ? 'https:' + v.pic : v.pic || '').replace(/^http:/, 'https:'),
    duration: fmtDur(v.duration),
    vip: false,
    extra: { bvid: v.bvid },
  }));
}

export async function getUrl(song) {
  let { bvid, cid } = song.extra || {};
  if (!cid) {
    const full = await getById(song.id);
    ({ bvid, cid } = full.extra);
  }
  const q = await signQuery({ bvid, cid, fnval: 16, fnver: 0, fourk: 0 }, config.cookies.bilibili);
  const d = await fetchJSON(`https://api.bilibili.com/x/player/wbi/playurl?${q}`, { headers: HEAD() });
  if (d.code !== 0) throw new Error('B站取流失败：' + d.message);
  const dash = d.data?.dash;
  const audios = [...(dash?.audio || []), ...(dash?.flac?.audio ? [dash.flac.audio] : [])].filter(Boolean);
  audios.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
  const a = audios.find((x) => !/flac/i.test(x.codecs || '')) || audios[0];
  const url = a?.baseUrl || a?.base_url || d.data?.durl?.[0]?.url;
  if (!url) throw new Error('B站没有可用的音频流');
  return { url, headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': UA } };
}

export async function getLyrics() {
  return { lrc: '', trans: '', roma: '' };
}

export async function status() {
  try {
    const nav = await getNav(config.cookies.bilibili);
    if (nav?.data?.isLogin) return { loggedIn: true, nick: nav.data.uname, uid: nav.data.mid };
  } catch {}
  return { loggedIn: false };
}

// ---------------- 登录续期 ----------------
// B站网页登录：服务端会在 cookie/info 里提示需要刷新；用登录时拿到的 refresh_token 换一套新 Cookie。
const BILI_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`;

export function correspondPath(ts = Date.now()) {
  return nodeCrypto
    .publicEncrypt({ key: BILI_PUBKEY, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(`refresh_${ts}`))
    .toString('hex');
}

/** 每 6 小时问一次服务端是否需要刷新 */
export function refreshDue() {
  if (!parseCookie(config.cookies.bilibili).SESSDATA) return false;
  return Date.now() - (config.auth.bilibili?.checkedAt || 0) > 6 * 3600e3;
}

export async function refresh() {
  const ck = config.cookies.bilibili;
  const c = parseCookie(ck);
  if (!c.SESSDATA) return { ok: false, message: '未登录' };
  const hdr = { 'User-Agent': UA, Cookie: ck, Referer: 'https://www.bilibili.com/' };
  const info = await fetchJSON(`https://passport.bilibili.com/x/passport-login/web/cookie/info?csrf=${c.bili_jct || ''}`, { headers: hdr });
  config.auth.bilibili = { ...config.auth.bilibili, checkedAt: Date.now() };
  saveConfig();
  if (info.code === -101 || info.code === -400) return { ok: false, code: info.code, message: '登录已失效，需要重新扫码' };
  if (info.code !== 0) return { ok: false, code: info.code, message: info.message };
  if (!info.data?.refresh) return { ok: true, skipped: true, message: '暂不需要刷新' };

  const oldToken = config.auth.bilibili?.refresh_token;
  if (!oldToken) return { ok: false, message: 'B站要求刷新登录，但没有 refresh_token，请重新扫码（或粘贴 Cookie 时附上 ac_time_value）' };
  const html = await (await fetchT(`https://www.bilibili.com/correspond/1/${correspondPath(info.data.timestamp || Date.now())}`, { headers: hdr })).text();
  const refreshCsrf = html.match(/<div id="1-name">([^<]+)<\/div>/)?.[1];
  if (!refreshCsrf) return { ok: false, message: '获取 refresh_csrf 失败' };
  const res = await fetchT('https://passport.bilibili.com/x/passport-login/web/cookie/refresh', {
    method: 'POST',
    headers: { ...hdr, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: c.bili_jct || '', refresh_csrf: refreshCsrf, source: 'main_web', refresh_token: oldToken }),
  });
  const got = setCookiesFrom(res);
  const d = await res.json().catch(() => ({}));
  if (d.code !== 0 || !got.SESSDATA) return { ok: false, code: d.code, message: `刷新失败：${d.message || d.code}` };
  const keep = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];
  config.cookies.bilibili = mergeCookie(ck, Object.fromEntries(keep.filter((k) => got[k]).map((k) => [k, got[k]])));
  config.auth.bilibili = { ...config.auth.bilibili, refresh_token: d.data.refresh_token, refreshedAt: Date.now() };
  saveConfig();
  // 用新 Cookie 确认，让旧 refresh_token 作废（失败不影响新 Cookie 使用）
  try {
    await fetchT('https://passport.bilibili.com/x/passport-login/web/confirm/refresh', {
      method: 'POST',
      headers: { 'User-Agent': UA, Cookie: config.cookies.bilibili, 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://www.bilibili.com/' },
      body: new URLSearchParams({ csrf: got.bili_jct || c.bili_jct || '', refresh_token: oldToken }),
    });
  } catch {}
  return { ok: true, message: '已刷新登录' };
}

// ---------------- 扫码登录（B站 App 扫码） ----------------
export async function qrStart() {
  const d = await fetchJSON('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', { headers: { 'User-Agent': UA } });
  if (d.code !== 0) throw new Error('获取二维码失败：' + d.message);
  return { id: d.data.qrcode_key, content: d.data.url };
}

export async function qrPoll(id) {
  const res = await fetchT(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${id}`, { headers: { 'User-Agent': UA } });
  const got = setCookiesFrom(res);
  const d = await res.json();
  const code = d?.data?.code;
  if (code === 86101) return { status: 'waiting', message: '请用哔哩哔哩 App 扫码' };
  if (code === 86090) return { status: 'scanned', message: '已扫码，请在手机上确认' };
  if (code === 86038) return { status: 'expired', message: '二维码已过期' };
  if (code === 0) {
    let ck = got;
    if (!ck.SESSDATA && d.data.url) ck = Object.fromEntries(new URL(d.data.url).searchParams);
    const keep = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];
    config.cookies.bilibili = mergeCookie(config.cookies.bilibili, Object.fromEntries(keep.filter((k) => ck[k]).map((k) => [k, ck[k]])));
    config.auth.bilibili = { refresh_token: d.data.refresh_token || '', refreshedAt: Date.now(), checkedAt: Date.now() };
    saveConfig();
    return { status: 'success', message: '登录成功' };
  }
  return { status: 'error', message: d?.data?.message || d.message };
}

function favMedia(m) {
  return {
    source: 'bilibili',
    id: m.bvid,
    title: stripTags(m.title || ''),
    subtitle: '',
    artist: m.upper?.name || '',
    album: 'B站视频',
    cover: (m.cover || m.pic || '').replace(/^http:/, 'https:'),
    duration: m.duration || 0,
    vip: false,
    extra: { bvid: m.bvid },
  };
}
/** 收藏夹：返回 { name, songs }。私密收藏夹需要登录 */
export async function favlist(mediaId, max = 1000) {
  await ensureBuvid();
  const songs = [];
  let name = '', total = 0;
  for (let pn = 1; songs.length < max && pn <= 60; pn++) {
    const d = await fetchJSON(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${mediaId}&pn=${pn}&ps=20&order=mtime&type=0&platform=web`, { headers: HEAD() });
    if (d.code !== 0) throw new Error(d.code === -403 || d.code === 11010 ? '收藏夹是私密的，登录 B站 后才能读取' : 'B站收藏夹读取失败：' + d.message);
    name = d.data?.info?.title || name;
    total = d.data?.info?.media_count || total;
    // type 2 是视频；失效视频标题是「已失效视频」
    for (const m of d.data?.medias || []) if (m.type === 2 && m.bvid && m.title !== '已失效视频') songs.push(favMedia(m));
    if (!d.data?.has_more) break;
  }
  return { name, total: total || songs.length, songs: songs.slice(0, max) };
}
/** 合集（UP 主空间里的「合集」）：返回 { name, songs } */
export async function season(mid, seasonId, max = 1000) {
  await ensureBuvid();
  const songs = [];
  let name = '', total = 0;
  for (let pn = 1; songs.length < max && pn <= 40; pn++) {
    const d = await fetchJSON(`https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${mid}&season_id=${seasonId}&sort_reverse=false&page_num=${pn}&page_size=30`, { headers: HEAD() });
    if (d.code !== 0) throw new Error('B站合集读取失败：' + d.message);
    name = d.data?.meta?.name || name;
    total = d.data?.page?.total || d.data?.meta?.total || total;
    const list = d.data?.archives || [];
    for (const a of list) songs.push(favMedia({ ...a, cover: a.pic, upper: { name: '' } }));
    if (!list.length || songs.length >= total) break;
  }
  return { name, total: total || songs.length, songs: songs.slice(0, max) };
}
