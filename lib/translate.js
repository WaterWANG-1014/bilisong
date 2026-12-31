// 歌词机器翻译（平台没有官方翻译时使用）
// 支持国内大模型（DeepSeek / 通义千问 / Kimi / 智谱 / 豆包，都是 OpenAI 兼容接口）和 Claude。
import Anthropic from '@anthropic-ai/sdk';
import { config, saveConfig, cacheGet, cacheSet } from './store.js';
import { fetchT } from './util.js';

/** 预设：地址和默认模型。模型名平台会更新，控制台里可以改。 */
export const PROVIDERS = {
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', console: 'https://platform.deepseek.com/api_keys' },
  qwen: { name: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', console: 'https://bailian.console.aliyun.com/' },
  kimi: { name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', console: 'https://platform.moonshot.cn/console/api-keys' },
  zhipu: { name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', console: 'https://open.bigmodel.cn/usercenter/apikeys' },
  doubao: { name: '豆包（火山方舟）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: '', console: 'https://console.volcengine.com/ark' },
  custom: { name: '其他（OpenAI 兼容接口）', baseUrl: '', model: '' },
  claude: { name: 'Claude（国内网络一般连不上）', baseUrl: '', model: 'claude-opus-5-5' },
};

// 旧版配置只有 Claude：没填过 key 的直接换成 DeepSeek
(() => {
  const t = config.translate;
  if (!t.providers) {
    t.providers = {};
    if (t.apiKey || (t.model && t.model !== 'claude-opus-5-5')) t.providers.claude = { apiKey: t.apiKey || '', model: t.model || '' };
    if (t.provider === 'claude' && !t.apiKey) t.provider = 'deepseek';
    delete t.apiKey;
    delete t.model;
    saveConfig();
  }
  if (!Object.hasOwn(PROVIDERS, t.provider)) { t.provider = 'deepseek'; saveConfig(); }
  for (const k of Object.keys(t.providers)) if (!Object.hasOwn(PROVIDERS, k)) delete t.providers[k];
})();

/** 当前平台的有效设置（预设 + 用户填的） */
export function providerSettings(name = config.translate.provider) {
  const preset = Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : PROVIDERS.custom;
  const mine = config.translate.providers?.[name] || {};
  return {
    name,
    apiKey: mine.apiKey || '',
    model: mine.model || preset.model,
    baseUrl: (mine.baseUrl || preset.baseUrl || '').replace(/\/+$/, ''),
  };
}

function buildPrompt(target) {
  return (
    `你是专业的歌词译者，把歌词翻译成自然、押韵感好、适合在直播间字幕上显示的${target}。` +
    '保持每一行独立翻译，不合并、不拆分、不加解释。拟声词、口号、人名、马娘名字按通行中文译名或保留原文。' +
    '只输出译文，每行格式为：编号<TAB>译文，编号与输入一致，行数与输入完全相同。'
  );
}

let claudeClient = null;
let claudeKey = null;
async function askClaude(s, system, user) {
  if (!claudeClient || claudeKey !== s.apiKey) {
    // 没填 key 时由 SDK 自动读取 ANTHROPIC_API_KEY 或 `ant auth login` 的登录态
    claudeClient = new Anthropic(s.apiKey ? { apiKey: s.apiKey } : {});
    claudeKey = s.apiKey;
  }
  const response = await claudeClient.beta.messages.create({
    model: s.model || 'claude-opus-5-5',
    max_tokens: 16000,
    output_config: { effort: 'low' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages: [{ role: 'user', content: user }],
  });
  if (response.stop_reason === 'refusal') throw new Error('翻译请求被拒绝');
  return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

/** OpenAI 兼容的 /chat/completions（国内几家都支持） */
async function askOpenAICompatible(s, system, user) {
  if (!s.baseUrl) throw new Error('没填接口地址');
  if (!/^https?:\/\//i.test(s.baseUrl)) throw new Error('接口地址要以 https:// 开头');
  if (!s.apiKey) throw new Error('没填 API Key');
  if (!s.model) throw new Error(s.name === 'doubao' ? '豆包要填模型 ID（方舟控制台里的模型名或接入点 ID）' : '没填模型');
  const res = await fetchT(`${s.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.apiKey}` },
    body: JSON.stringify({
      model: s.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0.3,
      max_tokens: 4096,
      stream: false,
    }),
  }, 90000);
  const text = await res.text();
  let d = {};
  try { d = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = d?.error?.message || d?.message || text.slice(0, 120);
    if (res.status === 401 || res.status === 403) throw new Error('API Key 不对或没有权限：' + msg);
    if (res.status === 402 || /balance|余额|quota|欠费|insufficient/i.test(msg)) throw new Error('账户余额不足：' + msg);
    if (res.status === 404 || /model/i.test(msg)) throw new Error('模型名可能不对：' + msg);
    if (res.status === 429) throw new Error('请求太频繁，稍后再试：' + msg);
    throw new Error(`接口返回 ${res.status}：${msg}`);
  }
  const content = d?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('接口没有返回译文');
  return content;
}

async function ask(system, user) {
  const s = providerSettings();
  return s.name === 'claude' ? askClaude(s, system, user) : askOpenAICompatible(s, system, user);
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

    const text = await ask(
      buildPrompt(config.translate.target || '简体中文'),
      `歌曲：${meta.title || '未知'}${meta.artist ? ' - ' + meta.artist : ''}\n共 ${src.length} 行：\n\n${src.join('\n')}`,
    );
    const map = {};
    for (const row of text.split(/\r?\n/)) {
      const m = row.match(/^\s*(\d+)\s*[\t|｜:：.、]\s*(.*)$/);
      if (m) map[Number(m[1])] = m[2].trim();
    }
    const out = lines.map((l) => ({ ...l }));
    let got = 0;
    idx.forEach((lineIdx, k) => {
      if (map[k + 1]) { out[lineIdx].trans = map[k + 1]; got++; }
    });
    if (!got) throw new Error('没解析出译文，可以换个模型试试');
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

/** 控制台「测试」按钮：翻一句短歌词看看配置是否可用 */
export async function testTranslate() {
  const started = Date.now();
  const text = await ask(buildPrompt(config.translate.target || '简体中文'), '歌曲：测试\n共 1 行：\n\n1\t夢を駆けるよ どこまでも');
  const m = text.match(/^\s*1\s*[\t|｜:：.、]\s*(.*)$/m);
  return { ok: true, result: (m ? m[1] : text).trim().slice(0, 80), ms: Date.now() - started };
}

export function translateAvailable() {
  const t = config.translate;
  if (!t.enabled) return false;
  if (t.provider === 'claude') return true; // Claude 没填 key 时可能用电脑上的登录态
  return !!providerSettings().apiKey;
}
