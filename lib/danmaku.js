// B站直播弹幕连接（WebSocket 协议 v3，brotli 压缩）
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { config } from './store.js';
import { UA, fetchJSON, parseCookie, sleep } from './util.js';
import { signQuery, getNav } from './wbi.js';
import { ensureBuvid } from './sources/bilibili.js';

const OP = { HEARTBEAT: 2, HEARTBEAT_REPLY: 3, MESSAGE: 5, AUTH: 7, AUTH_REPLY: 8 };

function pack(op, body = '') {
  const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16 + data.length, 0);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(1, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, data]);
}

function unpack(buf, out = []) {
  let off = 0;
  while (off + 16 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const headLen = buf.readUInt16BE(off + 4);
    const ver = buf.readUInt16BE(off + 6);
    const op = buf.readUInt32BE(off + 8);
    const body = buf.subarray(off + headLen, off + len);
    if (op === OP.MESSAGE) {
      if (ver === 2) unpack(zlib.inflateSync(body), out);
      else if (ver === 3) unpack(zlib.brotliDecompressSync(body), out);
      else {
        try { out.push({ op, data: JSON.parse(body.toString('utf8')) }); } catch {}
      }
    } else if (op === OP.HEARTBEAT_REPLY) {
      out.push({ op, popularity: body.length >= 4 ? body.readUInt32BE(0) : 0 });
    } else if (op === OP.AUTH_REPLY) {
      try { out.push({ op, data: JSON.parse(body.toString('utf8')) }); } catch { out.push({ op, data: {} }); }
    }
    off += len;
    if (len === 0) break;
  }
  return out;
}

export class Danmaku extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.status = 'idle'; // idle | connecting | connected | error
    this.message = '';
    this.roomId = 0;
    this.shortId = 0;
    this.title = '';
    this.anchorUid = 0;
    this.popularity = 0;
    this.stopped = true;
    this.hb = null;
  }

  info() {
    return { status: this.status, message: this.message, roomId: this.roomId, shortId: this.shortId, title: this.title, popularity: this.popularity };
  }

  setStatus(status, message = '') {
    this.status = status;
    this.message = message;
    this.emit('status', this.info());
  }

  async start(room) {
    this.stop();
    this.stopped = false;
    this.loop(String(room).trim());
  }

  stop() {
    this.stopped = true;
    clearInterval(this.hb);
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.setStatus('idle');
  }

  async loop(room) {
    let delay = 2000;
    while (!this.stopped) {
      try {
        await this.connectOnce(room);
        delay = 2000;
      } catch (e) {
        if (this.stopped) break;
        this.setStatus('error', e.message);
        console.warn('[弹幕] ' + e.message);
      }
      if (this.stopped) break;
      await sleep(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }

  async connectOnce(room) {
    this.setStatus('connecting', '正在连接直播间 ' + room);
    const buvid = await ensureBuvid();
    const cookie = config.cookies.bilibili || '';
    const headers = { 'User-Agent': UA, Referer: 'https://live.bilibili.com/', Cookie: cookie };
    const init = await fetchJSON(`https://api.live.bilibili.com/room/v1/Room/room_init?id=${room}`, { headers });
    if (init.code !== 0) throw new Error('直播间不存在：' + (init.msg || init.message));
    this.roomId = init.data.room_id;
    this.shortId = init.data.short_id || 0;
    this.anchorUid = init.data.uid;
    try {
      const ri = await fetchJSON(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${this.roomId}`, { headers });
      this.title = ri?.data?.title || '';
    } catch {}

    let uid = 0;
    if (parseCookie(cookie).SESSDATA) {
      try {
        const nav = await getNav(cookie);
        if (nav?.data?.isLogin) uid = nav.data.mid;
      } catch {}
    }

    let host = 'broadcastlv.chat.bilibili.com';
    let port = 443;
    let token = '';
    try {
      const q = await signQuery({ id: this.roomId, type: 0, web_location: '444.8' }, cookie);
      const info = await fetchJSON(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${q}`, { headers });
      if (info.code === 0) {
        token = info.data.token;
        const h = info.data.host_list?.[0];
        if (h) { host = h.host; port = h.wss_port; }
      } else {
        console.warn('[弹幕] getDanmuInfo 失败：', info.code, info.message);
      }
    } catch (e) {
      console.warn('[弹幕] getDanmuInfo 异常：', e.message);
    }

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${host}:${port}/sub`);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let authed = false;
      ws.onopen = () => {
        ws.send(pack(OP.AUTH, { uid, roomid: this.roomId, protover: 3, buvid, platform: 'web', type: 2, key: token }));
      };
      ws.onmessage = (ev) => {
        let packets;
        try {
          packets = unpack(Buffer.from(ev.data));
        } catch (e) {
          return console.warn('[弹幕] 解包失败', e.message);
        }
        for (const p of packets) {
          if (p.op === OP.AUTH_REPLY) {
            if (p.data.code && p.data.code !== 0) {
              ws.close();
              return reject(new Error('弹幕认证失败 code=' + p.data.code));
            }
            authed = true;
            ws.send(pack(OP.HEARTBEAT, '[object Object]'));
            clearInterval(this.hb);
            this.hb = setInterval(() => {
              try { ws.send(pack(OP.HEARTBEAT, '[object Object]')); } catch {}
            }, 30000);
            const masked = !uid;
            this.setStatus('connected', masked ? '已连接（未登录B站：观众名字可能被打码，建议扫码登录）' : '已连接');
          } else if (p.op === OP.HEARTBEAT_REPLY) {
            this.popularity = p.popularity;
          } else if (p.op === OP.MESSAGE) {
            this.handle(p.data);
          }
        }
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearInterval(this.hb);
        this.ws = null;
        if (this.stopped) return resolve();
        if (!authed) return reject(new Error('弹幕服务器连接失败'));
        reject(new Error('弹幕连接断开，正在重连…'));
      };
    });
  }

  handle(msg) {
    const cmd = String(msg.cmd || '').split(':')[0];
    if (cmd === 'DANMU_MSG') {
      const info = msg.info;
      const medal = Array.isArray(info[3]) && info[3].length ? { level: info[3][0], name: info[3][1], anchorUid: info[3][12] || 0 } : null;
      const user = {
        uid: info[2][0],
        name: info[2][1],
        isAdmin: info[2][2] === 1,
        guard: info[7] || 0,
        medal,
      };
      user.isAnchor = user.uid && user.uid === this.anchorUid;
      // 新版协议里 uid 可能为 0，用户信息在 info[0][15].user 里
      const ext = info[0]?.[15]?.user;
      if (ext) {
        user.uid = user.uid || ext.uid;
        user.name = ext.base?.name || user.name;
        user.face = ext.base?.face || '';
      }
      if (!user.uid) user.uid = 'name:' + user.name;
      this.emit('danmaku', { text: String(info[1] || '').trim(), user });
    } else if (cmd === 'SUPER_CHAT_MESSAGE') {
      const d = msg.data;
      this.emit('danmaku', {
        text: String(d.message || '').trim(),
        superChat: d.price,
        user: { uid: d.uid, name: d.user_info?.uname, face: d.user_info?.face, guard: d.user_info?.guard_level || 0, isAdmin: false, medal: d.medal_info ? { level: d.medal_info.medal_level, name: d.medal_info.medal_name } : null },
      });
    }
  }
}
