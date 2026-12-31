// 主播批量导入：歌单链接（QQ音乐 / 网易云 / B站收藏夹·合集）或一行一首的歌名列表
// 导入到「自主训练」歌单、收藏曲目，或直接排进出走表。同一时间只跑一个导入任务，进度通过 SSE 推给控制台
import { sources, SOURCE_NAMES } from './sources/index.js';
import { parseBvid } from './sources/bilibili.js';
import { UA, fetchT } from './util.js';
import * as core from './core.js';

const MAX_SONGS = 1000;   // 一次最多导入多少首
const MAX_LINES = 300;    // 歌名列表一次最多多少行（每行都要搜索，比较慢）

const TARGET_NAMES = { idle: '自主训练', queue: '出走表', fav: '收藏曲目' };
let job = null;           // 当前/上一次任务
let seq = 0;

const SHORT_HOSTS = ['163cn.tv', 'c6.y.qq.com', 'c.y.qq.com', 'b23.tv', 'bili2233.cn'];
const OK_HOSTS = [/(^|\.)music\.163\.com$/, /(^|\.)y\.qq\.com$/, /(^|\.)bilibili\.com$/, ...SHORT_HOSTS.map((h) => new RegExp('^' + h.replace(/\./g, '\\.') + '$'))];
const okHost = (h) => OK_HOSTS.some((r) => r.test(h));

/** 短链接（App 分享出来的）展开成真正的地址。只跟随这几个平台自己的域名 */
async function expand(url) {
  let u = new URL(url);
  for (let i = 0; i < 5 && SHORT_HOSTS.includes(u.hostname); i++) {
    const res = await fetchT(u.href, { redirect: 'manual', headers: { 'User-Agent': UA } }, 8000);
    const loc = res.headers.get('location');
    if (!loc) break;
    const nu = new URL(loc, u);
    if (!/^https?:$/.test(nu.protocol) || !okHost(nu.hostname)) throw new Error('短链接指向了不认识的网站');
    u = nu;
  }
  return u.href;
}

/** 从一段文字里认出歌单。认不出返回 null */
export async function detect(text = '') {
  const m = String(text).match(/https?:\/\/[^\s"'<>，。]+/);
  if (!m) return null;
  let url;
  try { url = new URL(m[0]); } catch { return null; }
  if (!okHost(url.hostname)) return null;
  if (SHORT_HOSTS.includes(url.hostname)) url = new URL(await expand(url.href));
  const h = url.hostname, full = decodeURIComponent(url.href);
  const q = (k) => url.searchParams.get(k) || (full.match(new RegExp('[?&#]' + k + '=(\\d+)')) || [])[1];
  if (/music\.163\.com$/.test(h)) {
    const id = /playlist/.test(full) ? q('id') || (full.match(/playlist\/(\d+)/) || [])[1] : null;
    if (id) return { kind: 'netease', id };
  }
  if (/y\.qq\.com$/.test(h)) {
    const id = (full.match(/playlist\/(\d+)/) || [])[1] || (/taoge|playlist|details/.test(full) && (q('id') || q('disstid')));
    if (id) return { kind: 'qq', id };
  }
  if (/bilibili\.com$/.test(h)) {
    const ml = (full.match(/\bml(\d+)/) || [])[1];
    const fid = q('fid');
    const sid = q('sid') || (full.match(/\/lists\/(\d+)/) || [])[1];
    const mid = (full.match(/space\.bilibili\.com\/(\d+)/) || [])[1];
    if (ml) return { kind: 'favlist', id: ml };
    if (fid) return { kind: 'favlist', id: fid };
    if (sid && mid && !/type=series/.test(full)) return { kind: 'season', id: sid, mid };
  }
  return null;
}

/** 一行一首：「歌名」「歌名 - 歌手」「歌名$歌手」「BV号」，也认网易云/QQ 导出的「歌名 - 歌手1/歌手2」 */
export function parseLines(text = '') {
  const out = [];
  for (let line of String(text).split(/\r?\n/)) {
    line = line.replace(/^\s*(\d+[.、)）]\s*|[-*•·]\s+)/, '').trim();   // 去掉序号、列表符号
    if (/https?:\/\//.test(line)) { const bv = parseBvid(line); if (bv) out.push(bv); continue; }   // 视频链接只取 BV 号
    if (!line || line.length > 120) continue;
    if (parseBvid(line) || /[$＄]/.test(line)) { out.push(line); continue; }
    const m = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    out.push(m ? `${m[1].trim()}$${m[2].trim()}` : line);
  }
  return [...new Set(out)];
}

function publicJob() {
  if (!job) return null;
  const { id, status, name, total, done, added, skipped, failed, target, message, startedAt, finishedAt } = job;
  return { id, status, name, total, done, added, skipped, failed: failed.slice(0, 100), failedCount: failed.length, target, message, startedAt, finishedAt };
}
function emit() { core.bus.emit('event', { type: 'import', data: publicJob() }); }
export function status() { return publicJob(); }
export function cancel() {
  if (job?.status === 'running') { job.cancel = true; job.message = '正在停止…'; emit(); }
  return publicJob();
}

/** 开始导入。text：歌单链接或歌名列表；target：idle | queue | fav；replace：先清空再导入；source：歌名列表优先搜哪个平台 */
export async function start({ text = '', target = 'idle', replace = false, source = null } = {}) {
  if (job?.status === 'running') throw new Error('上一批还没导完，先等它结束或点「停止」');
  if (!['idle', 'queue', 'fav'].includes(target)) target = 'idle';
  if (source && !Object.hasOwn(sources, source)) source = null;
  text = String(text).slice(0, 50_000);
  const list = await detect(text).catch((e) => { throw new Error('链接打不开：' + e.message); });
  // b23.tv 之类的短链接先展开，展开后是单个视频的，按 BV 号导入
  if (!list) text = (await Promise.all(String(text).split(/\r?\n/).map(async (l) => {
    const m = l.match(/https?:\/\/(b23\.tv|bili2233\.cn)\/[^\s]+/);
    return m ? await expand(m[0]).catch(() => l) : l;
  }))).join('\n');
  const lines = list ? [] : parseLines(text);
  if (!list && !lines.length) throw new Error('没认出歌单链接，也没有歌名。链接支持 QQ音乐/网易云歌单、B站收藏夹/合集；歌名一行一首');
  if (lines.length > MAX_LINES) throw new Error(`一次最多 ${MAX_LINES} 行，现在有 ${lines.length} 行，分几次导吧`);
  job = { id: ++seq, status: 'running', name: '', total: lines.length, done: 0, added: 0, skipped: 0, failed: [], target, message: list ? '正在读取歌单…' : '正在搜歌…', startedAt: Date.now(), cancel: false };
  emit();
  run(job, list, lines, { target, replace, source }).catch((e) => {
    job.status = 'error'; job.message = e.message; job.finishedAt = Date.now(); emit();
  });
  return publicJob();
}

async function run(j, list, lines, { target, replace, source }) {
  let songs = [];
  if (list) {
    let r;
    if (list.kind === 'netease') r = await sources.netease.playlist(list.id, MAX_SONGS);
    else if (list.kind === 'qq') r = await sources.qq.playlist(list.id, MAX_SONGS);
    else if (list.kind === 'favlist') r = await sources.bilibili.favlist(list.id, MAX_SONGS);
    else r = await sources.bilibili.season(list.mid, list.id, MAX_SONGS);
    j.name = `${list.kind === 'favlist' ? 'B站收藏夹' : list.kind === 'season' ? 'B站合集' : SOURCE_NAMES[list.kind] + '歌单'}「${r.name}」`;
    if (!r.songs.length) throw new Error(j.name + ' 里没有能导入的歌（可能是私密的，或者需要先登录这个平台）');
    songs = r.songs;
    j.total = songs.length; j.done = songs.length;
    if (r.total > songs.length) j.message = `歌单共 ${r.total} 首，一次最多导入 ${MAX_SONGS} 首`;
  } else {
    // 歌名列表：两首两首地搜，避免被平台限流
    j.name = `歌名列表（${lines.length} 行）`;
    const found = new Array(lines.length);
    let next = 0;
    const worker = async () => {
      while (next < lines.length && !j.cancel) {
        const i = next++;
        try {
          found[i] = (await core.findSong(lines[i], { source, maxDuration: 0 })).song;
        } catch (e) {
          j.failed.push({ line: lines[i], reason: e.message });
        }
        j.done++; j.message = `搜歌中 ${j.done}/${lines.length}`; emit();
      }
    };
    await Promise.all([worker(), worker()]);
    songs = found.filter(Boolean);
  }
  if (j.cancel) { j.status = 'cancelled'; j.message = '已停止，没有导入'; j.finishedAt = Date.now(); emit(); return; }
  const r = target === 'queue' ? core.enqueueMany(songs, { replace }) : target === 'fav' ? core.addFavoritesMany(songs, { replace }) : core.addIdleMany(songs, { replace });
  j.added = r.added; j.skipped = r.skipped;
  j.status = 'done';
  j.message = `导入了 ${r.added} 首${r.skipped ? `，${r.skipped} 首已经在里面了` : ''}${j.failed.length ? `，${j.failed.length} 首没找到` : ''}`;
  j.finishedAt = Date.now();
  core.toast('ok', `${j.name} 导入${TARGET_NAMES[target]} ${r.added} 首`, { adminOnly: true });
  emit();
}
