// 精确点歌：「歌名$歌手」「歌名$」的解析和匹配打分

/** 解析关键词。没有 $ 时返回 null（走普通搜索）。只有第一个 $ 是分隔符 */
export function parseExact(keyword = '') {
  const m = String(keyword).match(/^(.*?)\s*[$＄]\s*(.*)$/);
  if (!m) return null;
  const title = m[1].trim();
  const artist = m[2].trim();
  if (!title) return null;
  return { title, artist };
}

/** 统一大小写/全半角，去掉空格和常见标点 */
export function norm(s = '') {
  return String(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s'"`~!@#%^&*_=+|\\/:;,.?·•・～〜\-—–…！？。，、；：“”‘’「」『』【】〈〉《》()（）\[\]{}]+/g, '');
}

/** 去掉括号里的备注：(Game Size) （Live） [feat. xx] 【中字】 */
export function stripNotes(s = '') {
  return String(s).replace(/[(（\[【][^)）\]】]*[)）\]】]/g, ' ').replace(/\s+/g, ' ').trim();
}

// 用户没主动要的话，这些版本往后排
const VARIANT = /伴奏|纯音乐|inst(rumental)?|off ?vocal|karaoke|カラオケ|翻唱|cover|live|现场|dj|remix|piano|钢琴|八音盒|music ?box|铃声|片段|cut|加速|降调|升调|慢速|0\.\d+x/i;

function splitArtists(s = '') {
  return String(s).split(/\s*[/／,，、&＆]\s*|\s+feat\.?\s+|\s+x\s+/i).map(norm).filter(Boolean);
}

/**
 * 给一首搜索结果打分；对不上返回 -1。
 * 分数越高越好：歌名完全一致 > 去掉括号备注后一致；歌手对上加分；不想要的版本扣分。
 */
export function scoreSong(song, want, query = '') {
  const isVideo = song.source === 'bilibili';
  const wantT = norm(want.title);
  const wantA = norm(want.artist);
  if (!wantT) return -1;
  const title = norm(song.title);
  const bare = norm(stripNotes(song.title));
  const full = norm(`${song.title} ${song.subtitle || ''}`);

  let score = 0;
  if (isVideo) {
    // B站视频标题很乱：包含歌名就算
    if (!full.includes(wantT)) return -1;
    score += 40;
  } else if (title === wantT) score += 100;
  else if (bare === wantT) score += 80;
  else return -1;

  if (wantA) {
    const artists = splitArtists(song.artist);
    // 写了多位歌手（A & B / A、B）的，每一位都要对上
    let total = 0;
    for (const w of splitArtists(want.artist)) {
      const hit = artists.some((a) => a === w) ? 30
        : artists.some((a) => a.includes(w) || (a.length >= 2 && w.includes(a))) ? 20
        : isVideo && full.includes(w) ? 15
        : 0;
      if (!hit) return -1;
      total = Math.max(total, hit);
    }
    score += total;
  }

  const variantText = `${song.title} ${song.subtitle || ''}`;
  if (VARIANT.test(variantText) && !VARIANT.test(query)) score -= 50;
  if (song.vip) score -= 1; // 同分时优先非会员歌
  return score;
}

/** 从搜索结果里挑出对得上的，按分数从高到低 */
export function rankExact(list, want, query = '') {
  return list
    .map((song, i) => ({ song, score: scoreSong(song, want, query), i }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.song);
}

// ---------- 收藏曲目匹配 ----------
// 点歌关键词先跟收藏比：对上了就直接用收藏的版本，不去平台搜。
// 只认「对得上」的，不做模糊包含（不然「青空」会撞上一堆标题里带青空的视频）。

/** B站视频标题里书名号/引号里的通常就是歌名 */
function bracketTitles(t = '') {
  return [...String(t).matchAll(/[『「《【]([^』」》】]{1,40})[』」》】]/g)].map((m) => m[1]);
}

/** 一首收藏能被叫出来的名字（已规范化）：歌名、去掉括号备注的歌名、别名，B站视频再加书名号里的 */
function favNames(fav) {
  const names = [fav.title, stripNotes(fav.title), ...(fav.aliases || [])];
  if (fav.source === 'bilibili') names.push(...bracketTitles(fav.title));
  return [...new Set(names.map(norm).filter(Boolean))];
}

function looseScore(fav, keyword) {
  const kw = norm(keyword);
  if (!kw) return -1;
  const names = favNames(fav);
  const aliasSet = new Set((fav.aliases || []).map(norm).filter(Boolean));
  const artists = [...new Set([norm(fav.artist), ...splitArtists(fav.artist)].filter((a) => a.length >= 1))];
  let best = -1;
  for (const n of names) {
    if (kw === n) best = Math.max(best, aliasSet.has(n) ? 105 : 100);
    // 「歌名 歌手」「歌手 歌名」：剩下的部分要是歌手名（或歌手名的一段，至少 2 个字）
    for (const a of artists) {
      if (kw === n + a || kw === a + n) best = Math.max(best, 110);
      else if (kw.length > n.length + 1) {
        const rest = kw.startsWith(n) ? kw.slice(n.length) : kw.endsWith(n) ? kw.slice(0, -n.length) : '';
        if (rest.length >= 2 && a.includes(rest)) best = Math.max(best, 106);
      }
    }
  }
  return best;
}

function exactScore(fav, want, keyword) {
  let s = scoreSong(fav, want, keyword);
  // 别名对上歌名部分也算（「点歌 马儿跳$」→ うまぴょい伝説）
  if (s < 0 && (fav.aliases || []).some((a) => norm(a) === norm(want.title))) s = scoreSong({ ...fav, title: want.title }, want, keyword);
  return s;
}

/**
 * 在收藏里找关键词对应的歌，按匹配程度从好到差返回（可能为空）。
 * source：限定平台（弹幕里写了「点歌 qq xxx」时）
 */
export function matchFavorites(favs = [], keyword = '', { source = null } = {}) {
  const exact = parseExact(keyword);
  return favs
    .filter((f) => !source || f.source === source)
    .map((fav, i) => ({ fav, i, score: exact ? exactScore(fav, exact, keyword) : looseScore(fav, keyword) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || (b.fav.hits || 0) - (a.fav.hits || 0) || a.i - b.i)
    .map((x) => x.fav);
}
