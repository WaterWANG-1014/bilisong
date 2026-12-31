// 歌词机器翻译（平台没有官方翻译时使用 Claude）
import Anthropic from '@anthropic-ai/sdk';
import { config, cacheGet, cacheSet } from './store.js';

let client = null;
let clientKey = null;
function getClient() {
  const key = config.translate.apiKey || '';
  if (!client || clientKey !== key) {
    // 没填 key 时由 SDK 自动读取 ANTHROPIC_API_KEY 或 `ant auth login` 的登录态
    client = new Anthropic(key ? { apiKey: key } : {});
    clientKey = key;
  }
  return client;
}

const pending = new Map();

/**
 * 翻译歌词行。lines: [{text, trans}]，返回新数组（补上 trans 字段）。
 * 结果按 cacheId 缓存到 data/cache，下次点同一首歌不再调用接口。
 */
export async function translateLines(cacheId, lines, meta = {}) {
  const ck = 'trans_' + cacheId.replace(/[^\w-]/g, '_');
  const cached = cacheGet(ck);
  if (cached && cached.length === lines.length) {
    return lines.map((l, i) => ({ ...l, trans: l.trans || cached[i] || '' }));
  }
  if (pending.has(ck)) return pending.get(ck);

  const job = (async () => {
    const idx = [];
    const src = [];
    lines.forEach((l, i) => {
      if (l.text && !l.meta && !l.trans) {
        idx.push(i);
        src.push(`${idx.length}\t${l.text}`);
      }
    });
    if (!src.length) return lines;

    const target = config.translate.target || '简体中文';
    const response = await getClient().beta.messages.create({
      model: config.translate.model || 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system:
        `你是专业的歌词译者，把歌词翻译成自然、押韵感好、适合在直播间字幕上显示的${target}。` +
        '保持每一行独立翻译，不合并、不拆分、不加解释。拟声词、口号、人名、马娘名字按通行中文译名或保留原文。' +
        '只输出译文，每行格式为：编号<TAB>译文，编号与输入一致，行数与输入完全相同。',
      messages: [
        {
          role: 'user',
          content:
            `歌曲：${meta.title || '未知'}${meta.artist ? ' - ' + meta.artist : ''}\n` +
            `共 ${src.length} 行：\n\n${src.join('\n')}`,
        },
      ],
    });
    if (response.stop_reason === 'refusal') throw new Error('翻译请求被拒绝');
    const text = response.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const map = {};
    for (const row of text.split(/\r?\n/)) {
      const m = row.match(/^\s*(\d+)\s*[\t|｜:：.、]\s*(.*)$/);
      if (m) map[Number(m[1])] = m[2].trim();
    }
    const out = lines.map((l) => ({ ...l }));
    idx.forEach((lineIdx, k) => {
      if (map[k + 1]) out[lineIdx].trans = map[k + 1];
    });
    cacheSet(ck, out.map((l) => l.trans || ''));
    return out;
  })();
  pending.set(ck, job);
  try {
    return await job;
  } finally {
    pending.delete(ck);
  }
}

export function translateAvailable() {
  return config.translate.enabled && config.translate.provider === 'claude';
}
