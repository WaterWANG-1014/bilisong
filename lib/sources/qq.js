// QQ 音乐：搜索 / 播放地址 / 歌词 / 扫码登录
import { config, saveConfig } from '../store.js';
import { UA, parseCookie, mergeCookie, setCookiesFrom, fetchJSON, fetchT, decodeEntities } from '../util.js';

const MUSICU = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const REFERER = 'https://y.qq.com/';

function auth() {
  const c = parseCookie(config.cookies.qq);
  const uin = String(c.uin || c.qqmusic_uin || c.wxuin || c.p_uin || '0').replace(/^o0*/, '').replace(/\D/g, '') || '0';
  const key = c.qqmusic_key || c.qm_keyst || '';
  return { uin, key, loggedIn: uin !== '0' && !!key, cookie: config.cookies.qq };
}

async function musicu(body) {
  const a = auth();
  body.comm = { ct: 24, cv: 0, format: 'json', uin: a.uin, ...(a.key ? { authst: a.key } : {}), ...(body.comm || {}) };
  return fetchJSON(MUSICU, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: REFERER, 'User-Agent': UA, Cookie: a.cookie || '' },
    body: JSON.stringify(body),
  });
}

function cover(albumMid, size = 500) {
  return albumMid ? `https://y.gtimg.cn/music/photo_new/T002R${size}x${size}M000${albumMid}.jpg` : '';
}

function normalize(t) {
  return {
    source: 'qq',
    id: t.mid,
    title: decodeEntities(t.name || t.title || ''),
    subtitle: decodeEntities(t.subtitle || ''),
    artist: (t.singer || []).map((s) => s.name).join(' / '),
    album: t.album?.name || '',
    cover: cover(t.album?.mid),
    duration: t.interval || 0,
    vip: !!(t.pay && (t.pay.pay_play || t.pay.payplay)),
    extra: { mediaMid: t.file?.media_mid || t.mid },
  };
}

export async function search(keyword, limit = 10) {
  // 1) 完整搜索接口（需要登录态，否则常返回空）
  if (auth().loggedIn) {
    try {
      const d = await musicu({
        comm: { ct: '19', cv: '1859' },
        req: {
          method: 'DoSearchForQQMusicDesktop',
          module: 'music.search.SearchCgiService',
          param: { grp: 1, num_per_page: limit, page_num: 1, query: keyword, search_type: 0 },
        },
      });
      const list = d?.req?.data?.body?.song?.list || [];
      if (list.length) return list.map(normalize);
    } catch {}
  }
  // 2) 回退：联想搜索 + 批量取歌曲详情（匿名可用，结果较少）
  const sb = await fetchJSON(
    `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?format=json&key=${encodeURIComponent(keyword)}`,
    { headers: { Referer: REFERER, 'User-Agent': UA } },
  );
  const mids = (sb?.data?.song?.itemlist || []).map((x) => x.mid).slice(0, limit);
  return details(mids);
}

export async function details(mids) {
  if (!mids.length) return [];
  const body = {};
  mids.forEach((mid, i) => {
    body['s' + i] = { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_mid: mid } };
  });
  const d = await musicu(body);
  return mids.map((_, i) => d['s' + i]?.data?.track_info).filter((t) => t && t.mid).map(normalize);
}

export async function getById(mid) {
  const [s] = await details([mid]);
  if (!s) throw new Error('QQ音乐找不到这首歌：' + mid);
  return s;
}

export async function getUrl(song) {
  const a = auth();
  const media = song.extra?.mediaMid || song.id;
  const files = [`M800${media}.mp3`, `M500${media}.mp3`, `C400${media}.m4a`];
  const d = await musicu({
    req_1: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid: '10000',
        songmid: files.map(() => song.id),
        songtype: files.map(() => 0),
        filename: files,
        uin: a.uin,
        loginflag: 1,
        platform: '20',
      },
    },
  });
  const data = d?.req_1?.data;
  const info = (data?.midurlinfo || []).find((x) => x.purl);
  if (!info) {
    throw new Error(a.loggedIn ? 'QQ音乐没有返回播放地址（可能需要绿钻或登录已过期）' : 'QQ音乐需要登录才能播放，请在控制台登录');
  }
  const host = (data.sip || []).find((s) => s.startsWith('https')) || data.sip?.[0] || 'https://isure.stream.qqmusic.qq.com/';
  return { url: host + info.purl, headers: { Referer: REFERER } };
}

export async function getLyrics(song) {
  // 新接口（网页版在用）：带翻译。罗马音是加密的 QRC 格式，不取
  try {
    const d = await musicu({
      req: {
        module: 'music.musichallSong.PlayLyricInfo',
        method: 'GetPlayLyricInfo',
        param: { songMID: song.id, trans: 1, roma: 0, crypt: 0, qrc: 0, lrc_t: 0, trans_t: 0, roma_t: 0, type: 0 },
      },
    });
    const x = d?.req?.code === 0 ? d.req.data || {} : null;
    const b64 = (v) => (v ? decodeEntities(Buffer.from(v, 'base64').toString('utf8')) : '');
    if (x && x.lyric) return { lrc: b64(x.lyric), trans: b64(x.trans), roma: '' };
  } catch {}
  // 旧接口：部分歌没有翻译
  const d = await fetchJSON(
    `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${song.id}&g_tk=5381&format=json&inCharset=utf8&outCharset=utf-8&nobase64=1`,
    { headers: { Referer: REFERER, 'User-Agent': UA, Cookie: config.cookies.qq || '' } },
  );
  const dec = (s) => {
    if (!s) return '';
    if (!s.includes('[') && /^[A-Za-z0-9+/=\s]+$/.test(s)) return Buffer.from(s, 'base64').toString('utf8');
    return s;
  };
  return { lrc: dec(d.lyric), trans: dec(d.trans), roma: '' };
}

export async function status() {
  const a = auth();
  if (!a.loggedIn) return { loggedIn: false };
  const exp = expiresAt();
  if (exp && Date.now() > exp) return { loggedIn: false, expired: true, message: '登录已过期，请重新扫码', expiresAt: exp };
  let nick = '';
  try {
    const d = await fetchJSON(
      `https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?format=json&cid=205360838&userid=${a.uin}&reqfrom=1`,
      { headers: { Referer: REFERER, 'User-Agent': UA, Cookie: a.cookie } },
    );
    nick = d?.data?.creator?.nick || '';
  } catch {}
  return { loggedIn: true, uin: a.uin, nick, expiresAt: exp || null, canRefresh: !!refreshCreds().refresh_token };
}

// ---------------- 登录续期 ----------------
// QQ 音乐的 musickey 有效期较短（通常几天）。登录时会拿到 refresh_key / refresh_token，
// 用它们调用 music.login.LoginServer.Login 换一个新的 musickey。
function refreshCreds() {
  const st = config.auth.qq || {};
  const c = parseCookie(config.cookies.qq);
  return {
    refresh_key: st.refresh_key || c.psrf_qqrefresh_key || '',
    refresh_token: st.refresh_token || c.psrf_qqrefresh_token || '',
    loginType: st.loginType || Number(c.tmeLoginType) || 2,
  };
}
function expiresAt() {
  const st = config.auth.qq || {};
  if (st.createdAt && st.expiresIn) return st.createdAt + st.expiresIn * 1000;
  const c = parseCookie(config.cookies.qq);
  const created = Number(c.psrf_musickey_createtime) * 1000;
  return created ? created + 3 * 86400 * 1000 : 0; // 网页 Cookie 没写有效期，按 3 天估计
}
function saveKey(data, cookiesFromRes = {}) {
  const key = data.musickey;
  const uin = String(data.musicid || data.str_musicid || auth().uin);
  config.cookies.qq = mergeCookie(config.cookies.qq, { ...cookiesFromRes, uin, qqmusic_key: key, qm_keyst: key });
  config.auth.qq = {
    ...config.auth.qq,
    refresh_key: data.refresh_key || config.auth.qq?.refresh_key || '',
    refresh_token: data.refresh_token || config.auth.qq?.refresh_token || '',
    loginType: data.loginType || config.auth.qq?.loginType || 2,
    createdAt: data.musickeyCreateTime ? Number(data.musickeyCreateTime) * 1000 : Date.now(),
    expiresIn: Number(data.keyExpiresIn) || 0,
    refreshedAt: Date.now(),
  };
  saveConfig();
}

/** 距离上次拿到 key 超过 12 小时、或 24 小时内要过期，就续期 */
export function refreshDue() {
  const a = auth();
  if (!a.loggedIn) return false;
  const st = config.auth.qq || {};
  const last = st.refreshedAt || st.createdAt || 0;
  const exp = expiresAt();
  return Date.now() - last > 12 * 3600e3 || (exp && exp - Date.now() < 24 * 3600e3);
}

export async function refresh() {
  const a = auth();
  if (!a.loggedIn) return { ok: false, message: '未登录' };
  const cr = refreshCreds();
  if (!cr.refresh_token) return { ok: false, message: '没有续期凭证（粘贴的 Cookie 里缺 psrf_qqrefresh_token），请改用扫码登录' };
  const res = await fetchT(MUSICU, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: REFERER, 'User-Agent': UA, Cookie: a.cookie },
    body: JSON.stringify({
      comm: { ct: 11, cv: 13020508, format: 'json', uin: a.uin, authst: a.key, tmeLoginType: String(cr.loginType) },
      req: {
        module: 'music.login.LoginServer',
        method: 'Login',
        param: { refresh_key: cr.refresh_key, refresh_token: cr.refresh_token, musickey: a.key, musicid: Number(a.uin) },
      },
    }),
  });
  const got = setCookiesFrom(res);
  const d = await res.json().catch(() => ({}));
  const data = d?.req?.data || {};
  if (d?.req?.code === 0 && data.musickey) {
    saveKey(data, got);
    return { ok: true, message: '已续期' };
  }
  const code = d?.req?.code ?? d?.code;
  config.auth.qq = { ...config.auth.qq, refreshedAt: Date.now(), refreshError: `code ${code}` };
  saveConfig();
  return { ok: false, code, message: code === 1000 ? '登录已失效，需要重新扫码' : `续期失败（code ${code}）` };
}

// ---------------- 扫码登录（QQ 手机版扫码） ----------------
function hash33(s, h = 0) {
  for (const c of s) h += (h << 5) + c.charCodeAt(0);
  return h & 0x7fffffff;
}

const qrSessions = new Map();

export async function qrStart() {
  const res = await fetchT(
    `https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=72&v=4&t=${Math.random()}&daid=383&pt_3rd_aid=100497308`,
    { headers: { Referer: 'https://xui.ptlogin2.qq.com/', 'User-Agent': UA } },
  );
  const qrsig = setCookiesFrom(res).qrsig;
  if (!qrsig) throw new Error('获取二维码失败');
  const img = Buffer.from(await res.arrayBuffer()).toString('base64');
  const id = Math.random().toString(36).slice(2);
  qrSessions.set(id, { qrsig, created: Date.now() });
  return { id, image: 'data:image/png;base64,' + img };
}

export async function qrPoll(id) {
  const s = qrSessions.get(id);
  if (!s) return { status: 'expired', message: '二维码已失效' };
  const token = hash33(s.qrsig);
  const url =
    'https://ssl.ptlogin2.qq.com/ptqrlogin?u1=https%3A%2F%2Fgraph.qq.com%2Foauth2.0%2Flogin_jump&ptqrtoken=' + token +
    '&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-' + Date.now() +
    '&js_ver=20102616&js_type=1&pt_uistyle=40&aid=716027609&daid=383&pt_3rd_aid=100497308&has_onekey=1';
  const res = await fetchT(url, { headers: { Cookie: `qrsig=${s.qrsig}`, Referer: 'https://xui.ptlogin2.qq.com/', 'User-Agent': UA } });
  const text = await res.text();
  const m = text.match(/ptuiCB\('(\d+)','\d+','([^']*)','\d+','([^']*)'/);
  if (!m) return { status: 'error', message: text.slice(0, 80) };
  const [, code, redirect, msg] = m;
  if (code === '66') return { status: 'waiting', message: '请用手机 QQ 扫码' };
  if (code === '67') return { status: 'scanned', message: '已扫码，请在手机上确认' };
  if (code === '65') { qrSessions.delete(id); return { status: 'expired', message: '二维码已过期' }; }
  if (code !== '0') return { status: 'error', message: msg };

  qrSessions.delete(id);
  // 1) check_sig 拿到 p_skey
  const sig = await fetchT(redirect, { redirect: 'manual', headers: { 'User-Agent': UA } });
  const ck = setCookiesFrom(sig);
  const pSkey = ck.p_skey;
  if (!pSkey) return { status: 'error', message: '登录成功但未拿到 p_skey' };
  const gtk = hash33(pSkey, 5381);
  // 2) QQ 互联授权拿 code
  const form = new URLSearchParams({
    response_type: 'code',
    client_id: '100497308',
    redirect_uri: 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/',
    scope: 'get_user_info,get_app_friends',
    state: 'state',
    switch: '',
    from_ptlogin: '1',
    src: '1',
    update_auth: '1',
    openapi: '1010_1030',
    g_tk: String(gtk),
    auth_time: String(Date.now()),
    ui: crypto.randomUUID(),
  });
  const authRes = await fetchT('https://graph.qq.com/oauth2.0/authorize', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: Object.entries(ck).map(([k, v]) => `${k}=${v}`).join('; '),
      'User-Agent': UA,
      Referer: 'https://graph.qq.com/',
    },
    body: form,
  });
  const loc = authRes.headers.get('location') || '';
  const codeParam = new URL(loc, 'https://y.qq.com').searchParams.get('code');
  if (!codeParam) return { status: 'error', message: '授权失败，请改用手动粘贴 Cookie' };
  // 3) 用 code 换 QQ 音乐登录态
  const loginRes = await fetchT(MUSICU, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: REFERER, 'User-Agent': UA },
    body: JSON.stringify({
      comm: { g_tk: gtk, platform: 'yqq', ct: 24, cv: 0 },
      req: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code: codeParam } },
    }),
  });
  const got = setCookiesFrom(loginRes);
  const body = await loginRes.json().catch(() => ({}));
  const data = body?.req?.data || {};
  const musicKey = got.qqmusic_key || got.qm_keyst || data.musickey;
  const musicUin = got.uin || data.musicid || data.str_musicid;
  if (!musicKey) return { status: 'error', message: 'QQ音乐登录失败，请改用手动粘贴 Cookie' };
  config.cookies.qq = '';
  config.auth.qq = {};
  saveKey({ ...data, musickey: musicKey, musicid: musicUin, loginType: 2 }, got);
  return { status: 'success', message: '登录成功' };
}

/** 读取歌单：返回 { name, songs } */
export async function playlist(id, max = 1000) {
  const songs = [];
  let name = '', total = 0;
  for (let begin = 0; begin < max; begin += 500) {
    const d = await musicu({
      req: {
        module: 'music.srfDissInfo.aiDissInfo',
        method: 'uniform_get_Dissinfo',
        param: { disstid: Number(id), userinfo: 1, tag: 1, orderlist: 1, song_begin: begin, song_num: 500, onlysonglist: 0, enc_host_uin: '' },
      },
    });
    const x = d?.req?.data;
    if (d?.req?.code !== 0 || !x) throw new Error('QQ音乐歌单读取失败（' + (d?.req?.code ?? '无响应') + '）');
    if (!x.dirinfo?.id && !x.songlist?.length) throw new Error('歌单不存在或是私密歌单');
    name = decodeEntities(x.dirinfo?.title || name);
    total = x.total_song_num || x.songlist_size || total;
    const list = (x.songlist || []).filter((t) => t && t.mid);
    songs.push(...list.map(normalize));
    if (list.length < 500 || songs.length >= total) break;
  }
  return { name, total: total || songs.length, songs: songs.slice(0, max) };
}
