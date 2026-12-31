// LRC 解析与原文/翻译/罗马音合并
import { decodeEntities } from './util.js';

const TIME_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** 解析 LRC，返回 [{t: 秒, text}]，按时间排序 */
export function parseLrc(lrc = '') {
  const out = [];
  let offset = 0;
  for (const raw of decodeEntities(lrc).split(/\r?\n/)) {
    const off = raw.match(/^\[offset:\s*(-?\d+)\]/i);
    if (off) { offset = Number(off[1]) / 1000; continue; }
    const times = [...raw.matchAll(TIME_RE)];
    if (!times.length) continue;
    const text = raw.replace(TIME_RE, '').trim();
    for (const m of times) {
      const ms = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
      out.push({ t: Number(m[1]) * 60 + Number(m[2]) + ms / 1000 - offset, text });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function isJunk(text) {
  // 网易云/QQ 常见的 "作词 : xxx" 等信息行和翻译占位符
  return !text || text === '//' || /^(作词|作曲|编曲|制作人|混音|母带|和声|吉他|贝斯|鼓|弦乐|录音|出品|发行|监制|策划)\s*[:：]/.test(text) || /^(词|曲)\s*[:：]/.test(text);
}

/** 合并原文和翻译（按时间戳对齐，容差 0.3s） */
export function mergeLyrics(lrc, transLrc = '', romaLrc = '') {
  const main = parseLrc(lrc);
  const trans = parseLrc(transLrc);
  const roma = parseLrc(romaLrc);
  const pick = (arr, t) => {
    let best = null;
    for (const x of arr) {
      if (Math.abs(x.t - t) < 0.3) { best = x; break; }
      if (x.t > t + 0.3) break;
    }
    return best && !isJunk(best.text) ? best.text : '';
  };
  const lines = [];
  for (const l of main) {
    const meta = /^(作词|作曲|编曲|词|曲)\s*[:：]/.test(l.text);
    lines.push({
      t: Math.max(0, Math.round(l.t * 1000) / 1000),
      text: l.text,
      trans: meta ? '' : pick(trans, l.t),
      roma: meta ? '' : pick(roma, l.t),
      meta: meta || undefined,
    });
  }
  // 去掉连续空行
  return lines.filter((l, i) => l.text || (lines[i - 1] && lines[i - 1].text));
}

/** 是否需要机器翻译：有实际歌词行，但大多数没有翻译，且不是中文歌 */
export function needsTranslation(lines) {
  const real = lines.filter((l) => l.text && !l.meta);
  if (real.length < 3) return false;
  const translated = real.filter((l) => l.trans).length;
  if (translated / real.length > 0.5) return false;
  const all = real.map((l) => l.text).join('');
  const kana = (all.match(/[\u3040-\u30ff]/g) || []).length;
  const hangul = (all.match(/[\uac00-\ud7af]/g) || []).length;
  const latin = (all.match(/[a-zA-Z]/g) || []).length;
  const han = (all.match(/[\u4e00-\u9fff]/g) || []).length;
  // 有假名/韩文就是外语；纯拉丁字母多于汉字也是外语
  return kana > 5 || hangul > 5 || latin > han * 2;
}
