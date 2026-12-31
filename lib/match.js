// 精确点歌：「歌名$歌手」「歌名$」的解析和匹配打分

/** 解析关键词。没有 $ 时返回 null（走普通搜索） */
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
    const artists = String(song.artist || '').split(/\s*[/／,，、&＆]\s*|\s+feat\.?\s+|\s+x\s+/i).map(norm).filter(Boolean);
    const hit = artists.some((a) => a === wantA) ? 30
      : artists.some((a) => a.includes(wantA) || (a.length >= 2 && wantA.includes(a))) ? 20
      : isVideo && full.includes(wantA) ? 15
      : 0;
    if (!hit) return -1;
    score += hit;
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
