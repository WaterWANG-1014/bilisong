import * as qq from './qq.js';
import * as netease from './netease.js';
import * as bilibili from './bilibili.js';

export const sources = { qq, netease, bilibili };
export const SOURCE_NAMES = { qq: 'QQ音乐', netease: '网易云', bilibili: 'B站' };

/** 弹幕里的平台别名 */
export const SOURCE_ALIAS = {
  qq: 'qq', 'qq音乐': 'qq', 'q音': 'qq', tx: 'qq',
  wy: 'netease', '网易': 'netease', '网易云': 'netease', '163': 'netease', ne: 'netease',
  b: 'bilibili', 'b站': 'bilibili', bili: 'bilibili', bilibili: 'bilibili', '视频': 'bilibili',
};
