// 点歌机核心：队列、播放状态、弹幕指令、歌词加载
import { EventEmitter } from 'node:events';
import { config, state, saveState, saveFavorites } from './store.js';
import { sources, SOURCE_ALIAS, SOURCE_NAMES } from './sources/index.js';
import { parseBvid } from './sources/bilibili.js';
import { mergeLyrics, needsTranslation } from './lyrics.js';
import { translateLines, translateAvailable } from './translate.js';
import { uid } from './util.js';
import { parseExact, rankExact, matchFavorites } from './match.js';

export const bus = new EventEmitter();
bus.setMaxListeners(100);

const urlCache = new Map(); // itemUid -> {url, headers, at}
const cooldown = new Map(); // userUid -> timestamp
let lyrics = { itemUid: null, lines: [], translating: false, translated: false, source: '', offset: 0, matched: null };
let progress = { itemUid: null, position: 0, duration: 0, at: Date.now() };
const playback = { paused: false, volume: config.player.volume ?? 0.8 };

function broadcast(type, data) {
  bus.emit('event', { type, data });
}
export function toast(kind, text, extra = {}) {
  broadcast('toast', { kind, text, ...extra, at: Date.now() });
  console.log(`[${kind}] ${text}`);
}

export function publicState() {
  return {
    current: state.current,
    queue: state.queue,
    idleCount: state.idleList.length,
    playback,
    progress,
  };
}
function emitState() {
  saveState();
  broadcast('state', publicState());
}

export function getLyrics() {
  return lyrics;
}
export function getIdleList() {
  return state.idleList;
}
export function getHistory() {
  return state.history;
}

// ---------- 解析与取流 ----------
export async function resolveUrl(item, force = false) {
  const c = urlCache.get(item.uid);
  if (!force && c && Date.now() - c.at < 8 * 60_000) return c;
  const src = sources[item.song.source];
  const r = await src.getUrl(item.song);
  const v = { ...r, at: Date.now() };
  urlCache.set(item.uid, v);
  return v;
}

/**
 * 按关键词找一首能播放的歌。关键词带 $ 时走精确匹配（歌名$歌手 / 歌名$）。
 * 先看收藏曲目：对上了就用收藏的版本；收藏的放不了（下架、会员到期）再去平台搜。
 */
export async function findSong(keyword, { source = null, maxDuration = config.rules.maxDurationSec, favorites = config.rules.preferFavorites !== false } = {}) {
  const bv = parseBvid(keyword);
  if (bv) return { song: await sources.bilibili.getById(bv) };
  const errors = [];
  if (favorites) {
    for (const fav of matchFavorites(state.favorites, keyword, { source }).slice(0, 3)) {
      if (maxDuration && fav.duration > maxDuration) continue;
      const song = plainSong(fav);
      try {
        const url = await sources[song.source].getUrl(song);
        fav.hits = (fav.hits || 0) + 1;
        fav.lastHitAt = Date.now();
        saveFavorites();
        return { song, url, fav: true };
      } catch (e) {
        errors.push(`收藏的《${song.title}》放不了：${e.message}`);
        toast('fail', `收藏的《${song.title}》（${SOURCE_NAMES[song.source]}）放不了，改去平台搜：${e.message.slice(0, 60)}`, { adminOnly: true });
      }
    }
  }
  const exact = parseExact(keyword);
  const query = exact ? `${exact.title} ${exact.artist}`.trim() : keyword;
  const order = source ? [source] : config.rules.sourceOrder.filter((s) => sources[s]);
  for (const s of order) {
    let list = [];
    try {
      list = await sources[s].search(query, exact ? 15 : 6);
      // 带了歌手但搜不到完全对上的，再只用歌名搜一次（有的平台歌名+歌手一起搜反而不准）
      if (exact && exact.artist && !rankExact(list, exact, query).length) list = await sources[s].search(exact.title, 15);
    } catch (e) {
      errors.push(`${SOURCE_NAMES[s]}：${e.message}`);
      continue;
    }
    if (exact) {
      list = rankExact(list, exact, query);
      if (!list.length) { errors.push(`${SOURCE_NAMES[s]}：没有完全对上的`); continue; }
    }
    for (const song of list.slice(0, 3)) {
      if (maxDuration && song.duration > maxDuration) continue;
      try {
        const r = await sources[s].getUrl(song);
        return { song, url: r };
      } catch (e) {
        errors.push(`${SOURCE_NAMES[s]}：${e.message}`);
        break; // 同一平台的第一首就拿不到地址，大概率是登录/会员问题，换平台
      }
    }
  }
  throw new Error(errors.length ? errors[errors.length - 1] : '没有找到这首歌');
}

// ---------- 队列 ----------
function makeItem(song, requester, extra = {}) {
  return { uid: uid(), song, requester, addedAt: Date.now(), ...extra };
}

export function enqueue(song, requester = { uid: 'host', name: '主播', isAnchor: true }, { url, top = false, fav = false } = {}) {
  const item = makeItem(song, requester, fav ? { fav: true } : {});
  if (url) urlCache.set(item.uid, { ...url, at: Date.now() });
  const prio = top || (config.rules.guardPriority && requester.guard > 0);
  if (top) state.queue.unshift(item);
  else if (prio) {
    // 舰长插队：排在已有的舰长点歌后面、普通点歌前面
    let i = 0;
    while (i < state.queue.length && state.queue[i].requester?.guard > 0) i++;
    item.priority = true;
    state.queue.splice(i, 0, item);
  } else state.queue.push(item);
  emitState();
  if (!state.current) next();
  return item;
}

export function removeItem(itemUid) {
  const i = state.queue.findIndex((x) => x.uid === itemUid);
  if (i >= 0) state.queue.splice(i, 1);
  emitState();
}
export function moveItem(itemUid, to) {
  const i = state.queue.findIndex((x) => x.uid === itemUid);
  if (i < 0) return;
  const [it] = state.queue.splice(i, 1);
  state.queue.splice(Math.max(0, Math.min(to, state.queue.length)), 0, it);
  emitState();
}
export function clearQueue() {
  state.queue = [];
  emitState();
}
export function playNow(itemUid) {
  const i = state.queue.findIndex((x) => x.uid === itemUid);
  if (i < 0) return;
  const [it] = state.queue.splice(i, 1);
  state.queue.unshift(it);
  next();
}

export function addIdle(song) {
  if (!state.idleList.some((s) => s.source === song.source && s.id === song.id)) state.idleList.push(song);
  emitState();
}
export function removeIdle(source, id) {
  state.idleList = state.idleList.filter((s) => !(s.source === source && s.id === id));
  emitState();
}
export function clearIdle() {
  state.idleList = [];
  emitState();
}
const sameSong = (a, b) => a.source === b.source && a.id === b.id;
const validSong = (s) => s && Object.hasOwn(sources, s.source) && s.id && s.title;
/** 批量加入自主训练歌单（已存在的跳过） */
export function addIdleMany(songs, { replace = false } = {}) {
  if (replace) { state.idleList = []; idleCursor = 0; }
  let added = 0, skipped = 0;
  for (const song of songs) {
    if (!validSong(song) || state.idleList.some((s) => sameSong(s, song))) { skipped++; continue; }
    state.idleList.push(song); added++;
  }
  emitState();
  return { added, skipped };
}
/** 批量排进出走表（以主播名义；已在队列里的跳过） */
export function enqueueMany(songs, { replace = false } = {}) {
  if (replace) state.queue = [];
  const host = { uid: 'host', name: '主播', isAnchor: true };
  let added = 0, skipped = 0;
  for (const song of songs) {
    if (!validSong(song) || state.queue.some((x) => sameSong(x.song, song))) { skipped++; continue; }
    state.queue.push(makeItem(song, host)); added++;
  }
  emitState();
  if (added && !state.current) next();
  return { added, skipped };
}

// ---------- 收藏曲目 ----------
const FAV_FIELDS = ['aliases', 'addedAt', 'hits', 'lastHitAt'];
/** 收藏里多出来的字段（别名、命中次数）不带进队列 */
function plainSong(fav) {
  const s = { ...fav };
  for (const k of FAV_FIELDS) delete s[k];
  return s;
}
function emitFavorites() {
  saveFavorites();
  broadcast('favorites', { count: state.favorites.length, at: Date.now() });
}
export function getFavorites() {
  return state.favorites;
}
export function cleanAliases(list) {
  const arr = Array.isArray(list) ? list : String(list || '').split(/[,，、\n]+/);
  return [...new Set(arr.map((a) => String(a).trim().slice(0, 40)).filter(Boolean))].slice(0, 20);
}
/** 加入收藏；已经收藏过的返回原来那条 */
export function addFavorite(song, { aliases } = {}) {
  if (!validSong(song)) throw new Error('这首歌的信息不全，收藏不了');
  const old = state.favorites.find((s) => sameSong(s, song));
  if (old) return old;
  const fav = { ...plainSong(song), aliases: cleanAliases(aliases), addedAt: Date.now(), hits: 0 };
  state.favorites.unshift(fav);
  emitFavorites();
  return fav;
}
export function addFavoritesMany(songs, { replace = false } = {}) {
  if (replace) state.favorites = [];
  let added = 0, skipped = 0;
  for (const song of songs) {
    if (!validSong(song) || state.favorites.some((s) => sameSong(s, song))) { skipped++; continue; }
    state.favorites.push({ ...plainSong(song), aliases: [], addedAt: Date.now(), hits: 0 }); added++;
  }
  emitFavorites();
  return { added, skipped };
}
export function removeFavorite(source, id) {
  state.favorites = state.favorites.filter((s) => !(s.source === source && s.id === id));
  emitFavorites();
}
export function setFavoriteAliases(source, id, aliases) {
  const fav = state.favorites.find((s) => s.source === source && s.id === id);
  if (!fav) throw new Error('收藏里没有这首');
  fav.aliases = cleanAliases(aliases);
  emitFavorites();
  return fav;
}
export function clearFavorites() {
  state.favorites = [];
  emitFavorites();
}

let idleCursor = 0;
function pickIdle() {
  if (!state.idleList.length) return null;
  let song;
  if (config.player.idleShuffle && state.idleList.length > 1) {
    const lastId = state.current?.song?.id;
    do song = state.idleList[Math.floor(Math.random() * state.idleList.length)];
    while (song.id === lastId);
  } else song = state.idleList[idleCursor++ % state.idleList.length];
  return makeItem(song, null, { idle: true });
}

export function next(reason = '') {
  if (state.current && !state.current.idle) {
    state.history.unshift({ ...state.current, playedAt: Date.now(), reason });
    state.history = state.history.slice(0, 100);
  }
  if (state.current) urlCache.delete(state.current.uid);
  state.current = state.queue.shift() || pickIdle();
  progress = { itemUid: state.current?.uid || null, position: 0, duration: state.current?.song?.duration || 0, at: Date.now() };
  playback.paused = false;
  emitState();
  broadcast('progress', progress);
  loadLyrics(state.current);
  if (state.current?.requester) toast('play', `《${state.current.song.title}》出闸 · 训练员 ${state.current.requester.name}`);
}

// ---------- 播放器上报 ----------
export function report({ itemUid, position, duration, paused }) {
  if (!state.current || itemUid !== state.current.uid) return;
  progress = { itemUid, position: Number(position) || 0, duration: Number(duration) || progress.duration, at: Date.now() };
  if (typeof paused === 'boolean') playback.paused = paused;
  broadcast('progress', { ...progress, paused: playback.paused });
}
export function ended(itemUid) {
  if (state.current && state.current.uid === itemUid) next('ended');
}
const errorCount = new Map();
export function playerError(itemUid, message) {
  if (!state.current || state.current.uid !== itemUid) return;
  const n = (errorCount.get(itemUid) || 0) + 1;
  errorCount.set(itemUid, n);
  urlCache.delete(itemUid);
  if (n >= 2) {
    toast('fail', `《${state.current.song.title}》出闸失误，跳过`);
    next('error');
  } else {
    broadcast('control', { action: 'reload', itemUid });
  }
}

export function control(action, value) {
  if (action === 'skip') return next('skip');
  if (action === 'pause') playback.paused = true;
  if (action === 'resume') playback.paused = false;
  if (action === 'toggle') playback.paused = !playback.paused;
  if (action === 'volume') {
    playback.volume = Math.max(0, Math.min(1, Number(value)));
    config.player.volume = playback.volume;
  }
  broadcast('control', { action, value, paused: playback.paused, volume: playback.volume });
  emitState();
}

// ---------- 歌词 ----------
async function loadLyrics(item) {
  lyrics = { itemUid: item?.uid || null, lines: [], translating: false, translated: false, source: '', offset: 0, matched: null };
  broadcast('lyrics', lyrics);
  if (!item) return;
  try {
    let raw = await sources[item.song.source].getLyrics(item.song);
    if (!raw.lrc && item.song.source === 'bilibili') {
      const m = await matchLyrics(item.song);
      if (m) { raw = m.raw; lyrics.matched = m.song; }
    }
    if (lyrics.itemUid !== item.uid) return;
    lyrics.lines = mergeLyrics(raw.lrc, raw.trans, raw.roma);
    lyrics.source = lyrics.lines.some((l) => l.trans) ? 'platform' : '';
    broadcast('lyrics', lyrics);
    if (translateAvailable() && needsTranslation(lyrics.lines)) await translateCurrent(item);
  } catch (e) {
    console.warn('[歌词] ' + e.message);
  }
}

/** B站视频没有歌词：用清洗后的标题去网易云/QQ音乐找时长接近的同名歌曲歌词 */
export { titleQueries };
export function cleanTitle(t = '') {
  return t
    .replace(/【[^】]*】|\[[^\]]*\]|「|」|『|』|《|》/g, ' ')
    .replace(/[(（][^)）]*(MV|PV|cover|翻唱|中字|字幕|完整|官方|伴奏|vocal|ver|size|live)[^)）]*[)）]/gi, ' ')
    .replace(/\b(MV|PV|4K|1080P|60fps|HD|Hi-?Res|cover|full|ver\.?)\b/gi, ' ')
    .replace(/无损|中日双语|中日字幕|中文字幕|中字|熟肉|完整版|官方|翻唱|动态鼓谱|鼓谱|伴奏|但是.*$|，.*$/g, ' ')
    .replace(/赛马娘|ウマ娘|Uma ?Musume|Pretty ?Derby|プリティーダービー/gi, ' ')
    .replace(/[|｜/／\-—_~·•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function titleQueries(title = '') {
  const qs = [];
  // 书名号/引号里的通常就是歌名
  for (const m of title.matchAll(/[『「《]([^』」》]{2,40})[』」》]/g)) qs.push(m[1]);
  const cleaned = cleanTitle(title)
    .replace(/第[一二三四五六七八九十\d]+季|主题曲|片头曲|片尾曲|插曲|角色歌|高质量|重投版?\d*|\b(OP|ED)\d*\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) qs.push(cleaned);
  // 最长的一段（通常是歌名）
  const longest = cleaned.split(' ').sort((a, b) => b.length - a.length)[0];
  if (longest && longest.length >= 2) qs.push(longest);
  return [...new Set(qs.map((q) => q.trim()).filter(Boolean))].slice(0, 3);
}
async function matchLyrics(song) {
  for (const q of titleQueries(song.title)) {
    for (const name of ['netease', 'qq']) {
      try {
        const list = await sources[name].search(q, 10);
        const hits = list
          .filter((s) => Math.abs((s.duration || 0) - (song.duration || 0)) <= 8)
          .filter((s) => !/piano|inst|off ?vocal|伴奏|纯音乐|music box|八音盒|钢琴/i.test(s.title + ' ' + s.subtitle))
          .slice(0, 3);
        for (const hit of hits) {
          const raw = await sources[name].getLyrics(hit);
          const lines = mergeLyrics(raw.lrc).filter((l) => l.text && !l.meta);
          if (lines.length >= 8) return { raw, song: { source: name, id: hit.id, title: hit.title, artist: hit.artist } };
        }
      } catch {}
    }
  }
  return null;
}

export function setLyricsOffset(delta, absolute) {
  lyrics.offset = Math.round(((absolute ? 0 : lyrics.offset) + Number(delta || 0)) * 10) / 10;
  broadcast('lyrics', lyrics);
  return { offset: lyrics.offset };
}

export async function translateCurrent(item = state.current) {
  if (!item || lyrics.itemUid !== item.uid || !lyrics.lines.length) return;
  lyrics.translating = true;
  broadcast('lyrics', lyrics);
  try {
    const out = await translateLines(`${item.song.source}_${item.song.id}`, lyrics.lines, item.song);
    if (lyrics.itemUid !== item.uid) return;
    lyrics.lines = out;
    lyrics.translated = true;
    lyrics.source = 'ai';
  } catch (e) {
    toast('fail', '歌词翻译失败：' + e.message.slice(0, 80), { adminOnly: true });
  } finally {
    if (lyrics.itemUid === item.uid) {
      lyrics.translating = false;
      broadcast('lyrics', lyrics);
    }
  }
}

// ---------- 弹幕指令 ----------
function isPrivileged(user) {
  return user.isAnchor || user.isAdmin || user.uid === 'host';
}

const searching = new Set();
const MAX_SEARCHING = 3;
const MAX_KEYWORD = 60;

export async function handleDanmaku({ text, user, superChat }) {
  const r = config.rules;
  const prefix = r.prefix || '点歌';
  text = text.replace(/\s+/g, ' ').trim();

  if (/^(切歌|下一首)$/.test(text)) {
    const cur = state.current;
    if (!cur) return;
    const mine = cur.requester && String(cur.requester.uid) === String(user.uid);
    if ((mine && r.allowRequesterSkip) || (isPrivileged(user) && r.allowAdminSkip) || cur.idle && isPrivileged(user)) {
      toast('ok', `《${cur.song.title}》中途退赛（${user.name}）`, { tag: '退赛' });
      next('skip');
    }
    return;
  }
  if (/^(取消点歌|撤销点歌)$/.test(text)) {
    for (let i = state.queue.length - 1; i >= 0; i--) {
      if (String(state.queue[i].requester?.uid) === String(user.uid)) {
        const [it] = state.queue.splice(i, 1);
        toast('ok', `${user.name} 撤回了《${it.song.title}》的出走登记`, { tag: '撤回' });
        emitState();
        return;
      }
    }
    return;
  }
  if (!text.startsWith(prefix)) return;
  let rest = text.slice(prefix.length).trim().slice(0, MAX_KEYWORD);
  if (!rest) return;

  // 平台前缀：点歌 qq 歌名 / 点歌网易 歌名 / 点歌 b站 BV...
  let source = null;
  const m = rest.match(/^(\S+)\s+(.+)$/);
  const head = (m ? m[1] : '').toLowerCase();
  if (m && SOURCE_ALIAS[head]) {
    source = SOURCE_ALIAS[head];
    rest = m[2].trim();
  } else {
    for (const alias of Object.keys(SOURCE_ALIAS).sort((a, b) => b.length - a.length)) {
      if (rest.toLowerCase().startsWith(alias) && rest.length > alias.length && /^[\s:：]/.test(rest.slice(alias.length))) {
        source = SOURCE_ALIAS[alias];
        rest = rest.slice(alias.length).replace(/^[\s:：]+/, '');
        break;
      }
    }
  }

  const fail = (msg) => toast('fail', `${user.name}：${msg}`, { user: user.name });
  const priv = isPrivileged(user);
  if (!priv) {
    if ((r.blacklist || []).some((w) => w && rest.toLowerCase().includes(String(w).toLowerCase()))) return fail('这首不符合出走条件');
    if (state.queue.length >= r.maxQueue) return fail(`出走表满员了（${r.maxQueue} 首）`);
    const mine = state.queue.filter((x) => String(x.requester?.uid) === String(user.uid)).length;
    if (r.maxPerUser > 0 && mine >= r.maxPerUser) return fail(`每位训练员最多同时报名 ${r.maxPerUser} 首`);
    if (r.minMedalLevel > 0 && !superChat) {
      const lvl = user.medal && (!user.medal.anchorUid || user.medal.anchorUid === danmakuAnchor()) ? user.medal.level : 0;
      if (lvl < r.minMedalLevel) return fail(`粉丝牌 ${r.minMedalLevel} 级以上才能报名`);
    }
    const last = cooldown.get(String(user.uid)) || 0;
    if (r.cooldownSec > 0 && Date.now() - last < r.cooldownSec * 1000) {
      return fail(`体力恢复中，${Math.ceil((r.cooldownSec * 1000 - (Date.now() - last)) / 1000)} 秒后再来`);
    }
  }

  // 防刷：同一个人同时只处理一条点歌；全局最多同时找 3 首（每首要请求好几次平台接口，刷太快会被平台风控）
  const key = String(user.uid);
  if (searching.has(key)) return;
  if (!priv && searching.size >= MAX_SEARCHING) return fail('报名处排队中，稍后再来');
  searching.add(key);
  try {
    const { song, url, fav } = await findSong(rest, { source, maxDuration: priv ? 0 : r.maxDurationSec });
    // 屏蔽词也检查实际找到的歌（关键词干净但搜出来的歌名/歌手命中屏蔽词）
    const hay = `${song.title} ${song.subtitle || ''} ${song.artist || ''}`.toLowerCase();
    if (!priv && (r.blacklist || []).some((w) => w && hay.includes(String(w).toLowerCase()))) return fail('这首不符合出走条件');
    if (state.queue.some((x) => x.song.source === song.source && x.song.id === song.id) || (state.current && !state.current.idle && state.current.song.id === song.id)) {
      return fail(`《${song.title}》已经在出走表上了`);
    }
    cooldown.set(String(user.uid), Date.now());
    const item = enqueue(song, { uid: user.uid, name: user.name, face: user.face || '', guard: user.guard || 0, isAdmin: !!user.isAdmin, isAnchor: !!user.isAnchor, superChat: superChat || 0 }, { url, top: !!superChat, fav });
    const pos = state.queue.findIndex((x) => x.uid === item.uid) + 1;
    toast('ok', `${user.name} 报名了《${song.title}》${pos > 0 ? ` · ${pos} 号闸门` : ''}`, { cover: song.cover, user: user.name });
  } catch (e) {
    const ex = parseExact(rest);
    fail(ex ? `赛场上没找到「${ex.title}${ex.artist ? ' · ' + ex.artist : ''}」` : `赛场上没找到「${rest}」`);
    toast('fail', `「${rest}」没找到：${e.message}`, { adminOnly: true });
  } finally {
    searching.delete(key);
  }
}

let anchorGetter = () => 0;
export function setAnchorGetter(fn) {
  anchorGetter = fn;
}
function danmakuAnchor() {
  return anchorGetter();
}

// 启动时：如果上次有正在播的歌，重新加载歌词
export function boot() {
  if (state.current) {
    progress = { itemUid: state.current.uid, position: 0, duration: state.current.song.duration, at: Date.now() };
    loadLyrics(state.current);
  }
}
