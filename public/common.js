// 控制台与展示页共用：API、SSE、播放器、歌词定位
export async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

export function esc(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

export const SOURCE_NAMES = { qq: 'QQ音乐', netease: '网易云', bilibili: 'B站' };

/** 订阅服务器事件，返回一个可读的 store */
export function connect(handlers = {}) {
  const store = { state: null, lyrics: { lines: [] }, room: null, progress: { position: 0, duration: 0 }, progressAt: performance.now() };
  let es;
  const open = () => {
    es = new EventSource('/api/events');
    const on = (type, fn) => es.addEventListener(type, (e) => fn(JSON.parse(e.data)));
    on('state', (d) => {
      store.state = d;
      if (d.progress && d.progress.itemUid !== store.progress.itemUid) setProgress(d.progress);
      handlers.state?.(d, store);
    });
    on('progress', (d) => { setProgress(d); handlers.progress?.(d, store); });
    on('lyrics', (d) => { store.lyrics = d; handlers.lyrics?.(d, store); });
    on('room', (d) => { store.room = d; handlers.room?.(d, store); });
    on('toast', (d) => handlers.toast?.(d, store));
    on('control', (d) => handlers.control?.(d, store));
    on('danmaku', (d) => handlers.danmaku?.(d, store));
    on('auth', (d) => handlers.auth?.(d, store));
    on('import', (d) => handlers.import?.(d, store));
    on('favorites', (d) => handlers.favorites?.(d, store));
    es.onerror = () => { es.close(); setTimeout(open, 2000); };
  };
  const setProgress = (p) => { store.progress = p; store.progressAt = performance.now(); };
  store.position = () => {
    const p = store.progress;
    const paused = store.state?.playback?.paused || p.paused;
    const pos = p.position + (paused || !store.state?.current ? 0 : (performance.now() - store.progressAt) / 1000);
    return Math.min(pos, p.duration || store.state?.current?.song?.duration || pos);
  };
  open();
  return store;
}

/** 当前歌词行下标 */
export function lyricIndex(lines, pos) {
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= pos + 0.15) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * 音频播放器：跟随服务器的「当前歌曲」播放，并上报进度。
 * 同一时间只应该有一个页面开启播放（OBS 展示页 ?audio=1 或控制台勾选「本页播放」）。
 */
export class Player {
  constructor() {
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.loaded = null;
    this.enabled = false;
    this.lastReport = 0;
    this.onBlocked = null;
    this.audio.addEventListener('timeupdate', () => this.report());
    this.audio.addEventListener('pause', () => this.report(true));
    this.audio.addEventListener('play', () => this.report(true));
    this.audio.addEventListener('ended', () => this.enabled && this.loaded && api('/api/player/ended', { itemUid: this.loaded }));
    this.audio.addEventListener('error', () => {
      if (!this.enabled || !this.loaded || !this.audio.src) return;
      api('/api/player/error', { itemUid: this.loaded, message: this.audio.error?.message || 'media error' }).catch(() => {});
    });
  }
  report(force) {
    if (!this.enabled || !this.loaded) return;
    const now = Date.now();
    if (!force && now - this.lastReport < 1000) return;
    this.lastReport = now;
    api('/api/player/report', { itemUid: this.loaded, position: this.audio.currentTime, duration: this.audio.duration || 0, paused: this.audio.paused }).catch(() => {});
  }
  setEnabled(on, state) {
    this.enabled = on;
    if (!on) { this.audio.pause(); this.audio.removeAttribute('src'); this.loaded = null; }
    else if (state) this.sync(state);
  }
  async tryPlay() {
    try { await this.audio.play(); } catch (e) { if (e.name === 'NotAllowedError') this.onBlocked?.(); }
  }
  sync(state) {
    if (!this.enabled) return;
    const cur = state.current;
    this.audio.volume = state.playback?.volume ?? 0.8;
    if (!cur) { this.audio.pause(); this.audio.removeAttribute('src'); this.loaded = null; return; }
    if (cur.uid !== this.loaded) {
      this.loaded = cur.uid;
      this.audio.src = '/api/stream/' + cur.uid;
    }
    if (state.playback?.paused) this.audio.pause();
    else if (this.audio.paused) this.tryPlay();
  }
  control(c, state) {
    if (!this.enabled) return;
    if (c.action === 'volume') this.audio.volume = c.volume;
    if (c.action === 'pause') this.audio.pause();
    if (c.action === 'resume') this.tryPlay();
    if (c.action === 'toggle') c.paused ? this.audio.pause() : this.tryPlay();
    if (c.action === 'seek') this.audio.currentTime = Number(c.value) || 0;
    if (c.action === 'reload' && c.itemUid === this.loaded) {
      const t = this.audio.currentTime;
      this.audio.src = '/api/stream/' + this.loaded + '?r=' + Date.now();
      this.audio.currentTime = t;
      this.tryPlay();
    }
  }
}
