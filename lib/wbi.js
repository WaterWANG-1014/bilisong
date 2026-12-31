// B站 WBI 签名
import crypto from 'node:crypto';
import { UA, fetchJSON } from './util.js';

const TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];
let cache = { key: '', at: 0 };

export async function getNav(cookie = '') {
  return fetchJSON('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: cookie },
  });
}

async function mixinKey(cookie) {
  if (cache.key && Date.now() - cache.at < 3600_000) return cache.key;
  const nav = await getNav(cookie);
  const img = nav?.data?.wbi_img;
  if (!img) throw new Error('获取 WBI 密钥失败');
  const name = (u) => u.slice(u.lastIndexOf('/') + 1).split('.')[0];
  const raw = name(img.img_url) + name(img.sub_url);
  cache = { key: TAB.map((i) => raw[i]).join('').slice(0, 32), at: Date.now() };
  return cache.key;
}

export async function signQuery(params, cookie = '') {
  const key = await mixinKey(cookie);
  const p = { ...params, wts: Math.round(Date.now() / 1000) };
  const query = Object.keys(p)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  const w_rid = crypto.createHash('md5').update(query + key).digest('hex');
  return `${query}&w_rid=${w_rid}`;
}
