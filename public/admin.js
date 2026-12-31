import { api, connect, Player, lyricIndex, esc, fmt, SOURCE_NAMES } from '/common.js';

const $ = (id) => document.getElementById(id);
// 输入框按回车触发按钮。用 addEventListener、不返回值，避免把其他按键也取消掉；输入法选词时的回车不算
function onEnter(inputId, buttonId) {
  $(inputId).addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $(buttonId).click(); }
  });
}
const GATE = [['#fff', '#222', '#ccc'], ['#222', '#fff'], ['#e53935', '#fff'], ['#1e63d6', '#fff'], ['#f6c700', '#222'], ['#23a047', '#fff'], ['#f28a1a', '#fff'], ['#f27aa6', '#fff']];

function toast(text, kind = '') {
  const d = document.createElement('div');
  d.className = 'toast ' + kind;
  d.textContent = text;
  $('toasts').append(d);
  setTimeout(() => d.remove(), 4000);
}
async function call(path, body, okMsg) {
  try {
    const r = await api(path, body);
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast(e.message, 'fail');
    throw e;
  }
}

// ---------------- 实时状态 ----------------
const player = new Player();
player.onBlocked = () => toast('浏览器拦住了开闸，点一下页面', 'fail');
document.addEventListener('click', () => player.enabled && player.audio.paused && !store.state?.playback?.paused && player.tryPlay());
$('localPlay').checked = localStorage.localPlay === '1';

let curUid = null;
const store = connect({
  state(st) {
    renderNow(st);
    renderQueue(st);
    if ($('localPlay').checked) player.sync(st);
  },
  lyrics() { renderLyrics(true); },
  room: renderRoom,
  control(c) { player.control(c, store.state); },
  toast(t) { toast(t.text, t.kind === 'fail' ? 'fail' : ''); },
  auth(a) { applyLogin(a); },
  import(j) { renderImport(j); },
  favorites() { loadFavs(); },
  danmaku(d) {
    const log = $('dmLog');
    const div = document.createElement('div');
    div.innerHTML = `<b>${esc(d.name)}</b>：${esc(d.text)}`;
    log.prepend(div);
    while (log.children.length > 80) log.lastChild.remove();
  },
});
player.setEnabled($('localPlay').checked);
$('localPlay').onchange = (e) => {
  localStorage.localPlay = e.target.checked ? '1' : '0';
  player.setEnabled(e.target.checked, store.state);
};

function renderRoom(r) {
  $('roomDot').className = 'dot ' + r.status;
  $('roomMsg').textContent = r.status === 'connected' ? `${r.title || ''}  ${r.message.replace('已连接', '').trim()}` : r.message || '';
  $('roomBtn').textContent = r.status === 'idle' || r.status === 'error' ? '连接' : '断开';
  $('roomBtn').classList.toggle('primary', r.status === 'idle' || r.status === 'error');
  if (r.roomId && !$('roomInput').value) $('roomInput').value = r.shortId || r.roomId;
}
$('roomBtn').onclick = () => {
  const st = store.room?.status;
  if (st === 'connected' || st === 'connecting') call('/api/room/disconnect', {});
  else call('/api/room/connect', { roomId: $('roomInput').value });
};
onEnter('roomInput', 'roomBtn');

function renderNow(st) {
  const cur = st.current;
  $('btnToggle').textContent = st.playback?.paused ? '▶ 继续' : '⏸ 暂停';
  if (document.activeElement !== $('vol')) $('vol').value = st.playback?.volume ?? 0.8;
  updateFavBtn();
  if ((cur?.uid || null) === curUid) return;
  curUid = cur?.uid || null;
  if (!cur) {
    $('nowCover').removeAttribute('src');
    $('nowTitle').textContent = '赛道空着';
    $('nowArtist').textContent = '';
    $('nowSrc').textContent = '—';
    $('nowReq').textContent = '';
    return;
  }
  $('nowCover').src = cur.song.cover || '';
  $('nowTitle').textContent = cur.song.title;
  $('nowTitle').title = cur.song.title;
  $('nowArtist').textContent = cur.song.artist;
  $('nowSrc').textContent = SOURCE_NAMES[cur.song.source] + (cur.song.album ? ' · ' + cur.song.album : '');
  $('nowReq').textContent = cur.idle ? '自主训练' : `${cur.requester?.guard ? '👑 ' : ''}训练员 ${cur.requester?.name}`;
}

$('btnToggle').onclick = () => call('/api/control', { action: 'toggle' });
$('btnSkip').onclick = () => call('/api/control', { action: 'skip' });
$('btnFav').onclick = async () => {
  const song = store.state?.current?.song;
  if (!song) return;
  if (isFav(song)) {
    if (!confirm(`把《${song.title}》移出收藏？`)) return;
    await call('/api/favorites/remove', { source: song.source, id: song.id }, `已移出收藏：${song.title}`);
  } else await call('/api/favorites/add', { song }, `已收藏：${song.title}`);
  loadFavs();
};
$('vol').oninput = (e) => call('/api/control', { action: 'volume', value: Number(e.target.value) });
let seeking = false;
$('seek').oninput = () => { seeking = true; };
$('seek').onchange = (e) => { seeking = false; call('/api/control', { action: 'seek', value: Number(e.target.value) }); };

// ---------------- 歌词 ----------------
let lyIdx = -2;
function renderLyrics(rebuild) {
  const L = store.lyrics || { lines: [] };
  const box = $('lyrics');
  if (rebuild) {
    lyIdx = -2;
    box.innerHTML = L.lines.length
      ? L.lines.map((l, i) => `<div class="ly" data-i="${i}" data-t="${l.t}">${esc(l.text) || '&nbsp;'}${l.trans ? `<div class="t">${esc(l.trans)}</div>` : ''}</div>`).join('')
      : `<div class="empty-list">${store.state?.current ? (store.state.current.song.source === 'bilibili' ? 'B站视频没有歌词' : '暂无歌词') : ''}</div>`;
    const info = L.translating ? '翻译中…' : L.source === 'ai' ? '自动翻译' : L.source === 'platform' ? '平台翻译' : L.lines.length ? '无翻译' : '';
    $('lyState').textContent = info + (L.matched ? ` · 匹配自${SOURCE_NAMES[L.matched.source]}《${L.matched.title}》` : '');
    $('lyOff').textContent = (L.offset > 0 ? '+' : '') + (L.offset || 0).toFixed(1) + 's';
  }
}
$('lyrics').onclick = (e) => {
  const el = e.target.closest('.ly');
  if (el) call('/api/control', { action: 'seek', value: Number(el.dataset.t) });
};
$('lyMinus').onclick = () => call('/api/lyrics/offset', { delta: -0.5 });
$('lyPlus').onclick = () => call('/api/lyrics/offset', { delta: 0.5 });
$('lyOff').onclick = () => call('/api/lyrics/offset', { delta: 0, absolute: true });
$('btnTrans').onclick = () => call('/api/lyrics/translate', {}, '开始翻译');

function tick() {
  const st = store.state;
  if (st?.current) {
    const pos = store.position();
    const dur = store.progress.duration || st.current.song.duration || 0;
    $('posT').textContent = fmt(pos);
    $('durT').textContent = fmt(dur);
    if (!seeking) { $('seek').max = dur || 100; $('seek').value = pos; }
    const lines = store.lyrics?.lines || [];
    const i = lyricIndex(lines, pos + (store.lyrics?.offset || 0));
    if (i !== lyIdx) {
      lyIdx = i;
      const box = $('lyrics');
      box.querySelector('.ly.on')?.classList.remove('on');
      const el = box.querySelector(`.ly[data-i="${i}"]`);
      if (el) {
        el.classList.add('on');
        box.scrollTop = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
      }
    }
  } else {
    $('posT').textContent = $('durT').textContent = '0:00';
    $('seek').value = 0;
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// ---------------- 队列 ----------------
function songRow(s, sub, acts, lead = '') {
  return `<div class="item">${lead}<img referrerpolicy="no-referrer" src="${esc(s.cover || '')}" onerror="this.removeAttribute('src')">
    <div class="info"><div class="name" title="${esc(s.title)}">${esc(s.title)}${s.vip ? '<span class="vip">VIP</span>' : ''}</div><div class="sub">${sub}</div></div>
    <div class="acts">${acts}</div></div>`;
}
function renderQueue(st) {
  const q = st.queue || [];
  $('qCount').textContent = `${q.length} 首`;
  $('queue').innerHTML = q.length
    ? q.map((it, i) => {
        const g = GATE[i % 8];
        const r = it.requester || {};
        const lead = `<span class="num" style="background:${g[0]};color:${g[1]};${g[2] ? 'border:1px solid ' + g[2] : ''}">${i + 1}</span>`;
        return songRow(
          it.song,
          `${esc(it.song.artist)} · ${fmt(it.song.duration)} · <b>${r.guard ? '👑' : ''}${esc(r.name || '')}</b>${it.priority ? ' · 优先' : ''}${it.fav ? ' · <span class="fav-mark">★收藏版</span>' : ''}`,
          `${favBtn(it.song, `data-uid="${it.uid}"`)}
           <button class="small" data-act="play" data-uid="${it.uid}" title="马上出闸">▶</button>
           <button class="small" data-act="top" data-uid="${it.uid}" title="排到 1 号闸门">⤒</button>
           <button class="small" data-act="up" data-uid="${it.uid}" data-i="${i}" title="上移">↑</button>
           <button class="small" data-act="down" data-uid="${it.uid}" data-i="${i}" title="下移">↓</button>
           <button class="small danger" data-act="del" data-uid="${it.uid}" title="退赛">✕</button>`,
          lead,
        );
      }).join('')
    : '<div class="empty-list">还没有人报名</div>';
}
$('queue').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const { act, uid } = b.dataset;
  const i = Number(b.dataset.i);
  if (act === 'play') call('/api/queue/play', { uid });
  if (act === 'top') call('/api/queue/move', { uid, to: 0 });
  if (act === 'up') call('/api/queue/move', { uid, to: i - 1 });
  if (act === 'down') call('/api/queue/move', { uid, to: i + 1 });
  if (act === 'del') call('/api/queue/remove', { uid });
  if (act === 'fav') toggleFav(store.state?.queue?.find((x) => x.uid === uid)?.song);
};
$('btnClear').onclick = () => confirm('清空整张出走表？') && call('/api/queue/clear', {});

// 模拟弹幕
$('tdSend').onclick = () => {
  const text = $('tdText').value.trim();
  if (!text) return;
  call('/api/test-danmaku', { text, name: $('tdName').value, guard: $('tdGuard').checked ? 3 : 0 });
  const div = document.createElement('div');
  div.innerHTML = `<b>${esc($('tdName').value)}</b>（试跑）：${esc(text)}`;
  $('dmLog').prepend(div);
};
onEnter('tdText', 'tdSend');

// ---------------- 标签页 ----------------
document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'idle') loadIdle();
    if (b.dataset.tab === 'fav') loadFavs();
    if (b.dataset.tab === 'login') renderLogin();
    if (b.dataset.tab === 'obs') updateObs();
  };
});

// 搜索
let results = [];
$('sGo').onclick = async () => {
  const q = $('sQ').value.trim();
  if (!q) return;
  $('sRes').innerHTML = '<div class="empty-list">找歌中…</div>';
  try {
    results = await api(`/api/search?source=${$('sSource').value}&q=${encodeURIComponent(q)}`);
  } catch (e) {
    $('sRes').innerHTML = `<div class="empty-list">${esc(e.message)}</div>`;
    return;
  }
  $('sRes').innerHTML = results.length
    ? results.map((s, i) => songRow(s, `${esc(s.artist)} · ${fmt(s.duration)}${s.album ? ' · ' + esc(s.album) : ''}`,
        `<button class="small primary" data-act="add" data-i="${i}">报名</button>
         <button class="small" data-act="top" data-i="${i}" title="排到 1 号闸门">插队</button>
         <button class="small" data-act="idle" data-i="${i}" title="加入自主训练曲目">＋训练</button>
         ${favBtn(s, `data-i="${i}"`)}`)).join('')
    : '<div class="empty-list">没有结果</div>';
};
onEnter('sQ', 'sGo');
$('sRes').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const song = results[Number(b.dataset.i)];
  if (b.dataset.act === 'add') call('/api/queue/add', { song }, `已报名：${song.title}`);
  if (b.dataset.act === 'top') call('/api/queue/add', { song, top: true }, `已排进 1 号闸门：${song.title}`);
  if (b.dataset.act === 'idle') call('/api/idle/add', { song }, `已加入自主训练：${song.title}`);
  if (b.dataset.act === 'fav') toggleFav(song);
};

// 空闲歌单
let idleSongs = [];
async function loadIdle() {
  const list = idleSongs = await api('/api/idle');
  $('idleList').innerHTML = list.length
    ? list.map((s, i) => songRow(s, `${SOURCE_NAMES[s.source]} · ${esc(s.artist)}`, `${favBtn(s, `data-i="${i}"`)}<button class="small danger" data-act="del" data-src="${s.source}" data-id="${esc(s.id)}">✕</button>`)).join('')
    : '<div class="empty-list">还没有训练曲目。在「找歌」里点「＋训练」加，或者用上面的「批量导入歌单」</div>';
}
$('idleList').onclick = async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.act === 'fav') return toggleFav(idleSongs[Number(b.dataset.i)]);
  await call('/api/idle/remove', { source: b.dataset.src, id: b.dataset.id });
  loadIdle();
};

// ---------------- 收藏 ----------------
let favs = [];
let favKeys = new Set();
const songKey = (s) => s ? `${s.source}:${s.id}` : '';
const isFav = (s) => favKeys.has(songKey(s));
function favBtn(s, attrs) {
  const on = isFav(s);
  return `<button class="small fav-btn${on ? ' on' : ''}" data-act="fav" ${attrs} title="${on ? '已收藏，点一下移出' : '收藏：以后有人点这首就用这个版本'}">${on ? '★' : '☆'}</button>`;
}
function updateFavBtn() {
  const song = store.state?.current?.song;
  const on = isFav(song);
  $('btnFav').disabled = !song;
  $('btnFav').textContent = on ? '★ 已收藏' : '☆ 收藏';
  $('btnFav').classList.toggle('fav-on', on);
}
async function toggleFav(song) {
  if (!song) return;
  if (isFav(song)) await call('/api/favorites/remove', { source: song.source, id: song.id }, `已移出收藏：${song.title}`);
  else await call('/api/favorites/add', { song }, `已收藏：${song.title}`);
  await loadFavs();
}
let favLoading = null;
async function loadFavs() {
  // SSE 推送和手动刷新可能同时来，合并成一次
  if (favLoading) return favLoading;
  favLoading = (async () => {
    try {
      favs = await api('/api/favorites');
      favKeys = new Set(favs.map(songKey));
      updateFavBtn();
      renderFavs();
      if (store.state) renderQueue(store.state);
      // 找歌结果、自主训练列表上的星星跟着变
      document.querySelectorAll('.fav-btn').forEach((b) => {
        const s = b.closest('#sRes') ? results[Number(b.dataset.i)] : b.closest('#idleList') ? idleSongs[Number(b.dataset.i)] : null;
        if (!s) return;
        const on = isFav(s);
        b.classList.toggle('on', on);
        b.textContent = on ? '★' : '☆';
      });
    } finally { favLoading = null; }
  })();
  return favLoading;
}
function renderFavs() {
  $('favCount').textContent = `${favs.length} 首`;
  const q = $('favQ').value.trim().toLowerCase();
  const shown = favs.map((s, i) => [s, i]).filter(([s]) => !q || `${s.title} ${s.artist} ${(s.aliases || []).join(' ')}`.toLowerCase().includes(q));
  $('favList').innerHTML = shown.length
    ? shown.map(([s, i]) => songRow(s,
        `${SOURCE_NAMES[s.source]} · ${esc(s.artist)}${s.aliases?.length ? ` · 别名：${s.aliases.map(esc).join('、')}` : ''}${s.hits ? ` · 被点 ${s.hits} 次` : ''}`,
        `<button class="small primary" data-act="add" data-i="${i}" title="以主播名义报名">报名</button>
         <button class="small" data-act="alias" data-i="${i}" title="观众可能怎么叫这首歌，比如中文名、简称">别名</button>
         <button class="small danger" data-act="del" data-i="${i}" title="移出收藏">✕</button>`)).join('')
    : `<div class="empty-list">${favs.length ? '没有对上的' : '还没有收藏。在「找歌」、出走表、正在播放那里点 ☆ 收藏，或者在「自主训练」的「批量导入歌单」里选导入到收藏曲目'}</div>`;
}
$('favQ').oninput = renderFavs;
$('favList').onclick = async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const s = favs[Number(b.dataset.i)];
  if (!s) return;
  if (b.dataset.act === 'add') call('/api/queue/add', { song: s }, `已报名：${s.title}`);
  if (b.dataset.act === 'del') { await call('/api/favorites/remove', { source: s.source, id: s.id }, `已移出收藏：${s.title}`); loadFavs(); }
  if (b.dataset.act === 'alias') {
    const v = prompt(`《${s.title}》的别名，用逗号隔开（观众写这些也能点到这首）`, (s.aliases || []).join('，'));
    if (v === null) return;
    await call('/api/favorites/aliases', { source: s.source, id: s.id, aliases: v }, '别名已保存');
    loadFavs();
  }
};
$('favClear').onclick = async () => { if (confirm('清空全部收藏曲目？')) { await call('/api/favorites/clear', {}); loadFavs(); } };
$('idleClear').onclick = async () => { if (confirm('清空自主训练曲目？')) { await call('/api/idle/clear', {}); loadIdle(); } };
// 批量导入
function renderImport(j) {
  if (!j || j.status === 'none') return;
  const running = j.status === 'running';
  $('impStart').classList.toggle('hidden', running);
  $('impStop').classList.toggle('hidden', !running);
  $('impText').disabled = running;
  $('impMsg').textContent = `${j.name ? j.name + '：' : ''}${j.message || ''}`;
  $('impMsg').className = 'small ' + (j.status === 'error' ? 'err' : 'muted');
  $('impBar').classList.toggle('hidden', !running || !j.total);
  $('impFill').style.width = (j.total ? (j.done / j.total) * 100 : 0) + '%';
  $('impFailed').innerHTML = !running && j.failedCount
    ? `<b>没找到的 ${j.failedCount} 首</b>（可以改写法后重新导入，比如去掉歌手、换个平台）：` + j.failed.map((f) => `<div><span>${esc(f.line)}</span><small>${esc(f.reason)}</small></div>`).join('') + (j.failedCount > j.failed.length ? `<div class="muted">…还有 ${j.failedCount - j.failed.length} 首</div>` : '')
    : '';
  if (j.status === 'done' && j.target === 'idle' && !$('tab-idle').classList.contains('hidden')) loadIdle();
  if (j.status === 'done' && j.target === 'fav') loadFavs();
}
$('impStart').onclick = async () => {
  const text = $('impText').value.trim();
  if (!text) return toast('先粘贴歌单链接或歌名', 'fail');
  const replace = $('impReplace').checked;
  const target = $('impTarget').value;
  if (replace && !confirm(`先清空${{ queue: '出走表', fav: '收藏曲目' }[target] || '自主训练曲目'}再导入？`)) return;
  const r = await call('/api/import/start', { text, target, replace, source: $('impSource').value || null });
  if (r) renderImport(r);
};
$('impStop').onclick = () => call('/api/import/cancel', {}).then(renderImport);
api('/api/import/status').then(renderImport).catch(() => {});
$('idleShuffle').onchange = (e) => call('/api/config', { player: { idleShuffle: e.target.checked } });

// ---------------- 登录 ----------------
const LOGIN_INFO = {
  qq: { name: 'QQ音乐', scan: '用手机 QQ 扫码', cookieHelp: '在浏览器登录 y.qq.com，F12 → 网络，复制任意请求的 Cookie 整段' },
  netease: { name: '网易云音乐', scan: '用网易云音乐 App 扫码', cookieHelp: '在浏览器登录 music.163.com，F12 → 应用 → Cookie，复制 MUSIC_U，写成 MUSIC_U=xxxx' },
  bilibili: { name: 'B站', scan: '用哔哩哔哩 App 扫码', cookieHelp: '在浏览器登录 bilibili.com，F12 复制 Cookie。要自动续期就把本地存储里的 ac_time_value 写成 ; ac_time_value=xxx 接在后面' },
};
let loginState = {};
async function refreshLogin() {
  applyLogin(await api('/api/login/status'));
}
function applyLogin(a) {
  loginState = a;
  $('loginChips').innerHTML = Object.entries(LOGIN_INFO).map(([k, v]) => {
    const s = loginState[k] || {};
    return `<button class="chip ${s.alert ? 'warn' : s.loggedIn ? 'ok' : ''}" data-k="${k}">${v.name} · ${s.loggedIn ? esc(s.nick || '已登录') : s.alert ? '已失效' : '未登录'}</button>`;
  }).join('');
  const alerts = Object.values(loginState).map((s) => s.alert).filter(Boolean);
  $('authAlert').classList.toggle('hidden', !alerts.length);
  $('authAlert').innerHTML = alerts.length
    ? `<div class="msgs">${alerts.map((t) => `<div>${esc(t)}</div>`).join('')}</div><button class="small" id="authGo">去登录</button><button class="small" id="authRetry">重新检查</button>`
    : '';
  if (!document.querySelector('#loginCards .qr:not(.hidden), #loginCards .ck:not(.hidden)')) renderLogin();
}
$('authAlert').onclick = async (e) => {
  if (e.target.id === 'authGo') document.querySelector('.tabs button[data-tab="login"]').click();
  if (e.target.id === 'authRetry') { e.target.disabled = true; await call('/api/login/check', {}).then(applyLogin).catch(() => {}); }
};
function loginMeta(s) {
  const bits = [];
  if (s.loggedIn && s.expiresAt) {
    const h = (s.expiresAt - Date.now()) / 3600e3;
    bits.push(h > 48 ? `约 ${Math.round(h / 24)} 天后过期` : `约 ${Math.max(0, Math.round(h))} 小时后过期`);
  }
  if (s.refresh?.at) bits.push(`上次续期 ${new Date(s.refresh.at).toLocaleString('zh-CN', { hour12: false })}：${s.refresh.message}`);
  else if (s.loggedIn) bits.push('会自动续期');
  if (s.loggedIn && s.canRefresh === false) bits.push('这种登录方式不能自动续期');
  return bits.join(' · ');
}
$('loginChips').onclick = (e) => {
  if (!e.target.closest('.chip')) return;
  document.querySelector('.tabs button[data-tab="login"]').click();
};
function renderLogin() {
  $('loginCards').innerHTML = Object.entries(LOGIN_INFO).map(([k, v]) => {
    const s = loginState[k] || {};
    return `<div class="login-card" id="lc-${k}">
      <div class="head"><b>${v.name}</b><span class="state ${s.loggedIn ? 'ok' : ''}">${s.loggedIn ? '已登录 ' + esc(s.nick || s.uin || '') : esc(s.message || '未登录')}</span>
        <div class="row"><button class="small primary" data-act="qr" data-k="${k}">扫码登录</button>${s.loggedIn ? `<button class="small" data-act="renew" data-k="${k}">立即续期</button>` : ''}<button class="small" data-act="ck" data-k="${k}">粘贴 Cookie</button>${s.loggedIn ? `<button class="small danger" data-act="out" data-k="${k}">退出</button>` : ''}</div></div>
      ${loginMeta(s) || s.alert ? `<div class="meta ${s.alert ? 'bad' : ''}">${esc(s.alert || loginMeta(s))}</div>` : ''}
      <div class="qr hidden"><img><span class="muted small qr-msg">${v.scan}</span></div>
      <div class="ck hidden"><textarea rows="3" placeholder="${esc(v.cookieHelp)}"></textarea><div class="row" style="margin-top:4px"><span class="muted small grow">${esc(v.cookieHelp)}</span><button class="small primary" data-act="save" data-k="${k}">保存</button></div></div>
    </div>`;
  }).join('');
}
let qrTimer = null;
$('loginCards').onclick = async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const k = b.dataset.k;
  const card = $('lc-' + k);
  if (b.dataset.act === 'ck') card.querySelector('.ck').classList.toggle('hidden');
  if (b.dataset.act === 'save') {
    await call(`/api/login/${k}/cookie`, { cookie: card.querySelector('textarea').value });
    await refreshLogin(); renderLogin();
    toast(loginState[k]?.loggedIn ? `${LOGIN_INFO[k].name} 登录成功` : 'Cookie 已保存，但校验未通过', loginState[k]?.loggedIn ? '' : 'fail');
  }
  if (b.dataset.act === 'renew') {
    b.disabled = true;
    const a = await call('/api/login/check', {}).catch(() => null);
    if (a) { applyLogin(a); renderLogin(); const r = a[k]?.refresh; toast(`${LOGIN_INFO[k].name}：${r?.message || (a[k]?.loggedIn ? '登录有效' : '未登录')}`, r && !r.ok ? 'fail' : ''); }
  }
  if (b.dataset.act === 'out') { await call(`/api/login/${k}/logout`, {}); await refreshLogin(); renderLogin(); }
  if (b.dataset.act === 'qr') {
    clearInterval(qrTimer);
    const box = card.querySelector('.qr');
    box.classList.remove('hidden');
    const msg = box.querySelector('.qr-msg');
    msg.textContent = '获取二维码…';
    let r;
    try { r = await api(`/api/login/${k}/qr`, {}); } catch (err) { msg.textContent = err.message; return; }
    box.querySelector('img').src = r.image;
    msg.textContent = LOGIN_INFO[k].scan;
    qrTimer = setInterval(async () => {
      let p;
      try { p = await api(`/api/login/${k}/qr/${encodeURIComponent(r.id)}`); } catch (err) { msg.textContent = err.message; return; }
      msg.textContent = p.message || p.status;
      if (p.status === 'success') {
        clearInterval(qrTimer);
        toast(`${LOGIN_INFO[k].name} 登录成功`);
        await refreshLogin(); renderLogin();
        if (k === 'bilibili' && store.room?.status === 'connected') call('/api/room/connect', { roomId: store.room.roomId });
      }
      if (p.status === 'expired' || p.status === 'error') clearInterval(qrTimer);
    }, 2000);
  }
};

// ---------------- 规则 / 翻译 ----------------
let cfg = {};
async function loadConfig() {
  cfg = await api('/api/config');
  const f = $('rulesForm');
  for (const [k, v] of Object.entries(cfg.rules)) {
    const el = f.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = Array.isArray(v) ? v.join(',') : v;
  }
  f.elements.autoConnect.checked = !!cfg.autoConnect;
  const t = $('transForm');
  t.elements.enabled.checked = !!cfg.translate.enabled;
  t.elements.target.value = cfg.translate.target || '';
  $('transProvider').innerHTML = Object.entries(cfg.translate.presets || {}).map(([k, v]) => `<option value="${esc(k)}">${esc(v.name)}</option>`).join('');
  $('transProvider').value = cfg.translate.provider;
  fillTransProvider();
  $('idleShuffle').checked = !!cfg.player?.idleShuffle;
  if (cfg.roomId && !$('roomInput').value) $('roomInput').value = cfg.roomId;
}
$('rulesForm').onsubmit = (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const num = (n) => Number(f[n].value) || 0;
  call('/api/config', {
    autoConnect: f.autoConnect.checked,
    rules: {
      prefix: f.prefix.value.trim() || '点歌',
      maxPerUser: num('maxPerUser'), maxQueue: num('maxQueue') || 30, cooldownSec: num('cooldownSec'),
      minMedalLevel: num('minMedalLevel'), maxDurationSec: num('maxDurationSec'),
      guardPriority: f.guardPriority.checked, preferFavorites: f.preferFavorites.checked, allowRequesterSkip: f.allowRequesterSkip.checked, allowAdminSkip: f.allowAdminSkip.checked,
      sourceOrder: f.sourceOrder.value.split(/[,，\s]+/).filter((x) => ['qq', 'netease', 'bilibili'].includes(x)),
      blacklist: f.blacklist.value.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean),
    },
  }, '规则已保存');
};
// 切换翻译平台时填入这个平台已保存的设置；模型/地址留空表示用默认值
function fillTransProvider() {
  const f = $('transForm').elements;
  const p = f.provider.value;
  const preset = cfg.translate.presets?.[p] || {};
  const mine = cfg.translate.providers?.[p] || {};
  f.apiKey.value = mine.apiKey || '';
  f.model.value = mine.model || '';
  f.model.placeholder = preset.model ? `默认 ${preset.model}` : (p === 'doubao' ? '必填：方舟里的模型 ID 或接入点 ID' : '必填');
  f.baseUrl.value = mine.baseUrl || '';
  f.baseUrl.placeholder = preset.baseUrl ? `默认 ${preset.baseUrl}` : '必填，例如 https://xxx/v1';
  f.apiKey.placeholder = p === 'claude' ? '不填就用电脑上已登录的账号' : '在平台控制台创建';
  $('transKeyHelp').innerHTML = preset.console ? `去 <a href="${esc(preset.console)}" target="_blank" rel="noopener noreferrer">${esc(preset.name)} 控制台</a> 创建 API Key` : '';
  $('transTestMsg').textContent = '';
}
$('transProvider').onchange = fillTransProvider;
function transPayload() {
  const f = $('transForm').elements;
  return {
    translate: {
      enabled: f.enabled.checked,
      provider: f.provider.value,
      target: f.target.value.trim() || '简体中文',
      providers: { [f.provider.value]: { apiKey: f.apiKey.value.trim(), model: f.model.value.trim(), baseUrl: f.baseUrl.value.trim() } },
    },
  };
}
$('transForm').onsubmit = async (e) => {
  e.preventDefault();
  cfg = await call('/api/config', transPayload(), '翻译设置已保存');
  fillTransProvider();
};
$('transTest').onclick = async () => {
  const msg = $('transTestMsg');
  msg.textContent = '测试中…';
  try {
    cfg = await api('/api/config', transPayload()); // 先保存再测
    fillTransProvider();
    const r = await api('/api/translate/test', {});
    msg.textContent = `可以用（${(r.ms / 1000).toFixed(1)} 秒）：${r.result}`;
  } catch (err) {
    msg.textContent = '不行：' + err.message;
  }
};

// ---------------- OBS 链接 ----------------
function updateObs() {
  const f = $('obsForm').elements;
  const p = new URLSearchParams();
  if (cfg.lanKey) p.set('key', cfg.lanKey);
  const sq = f.layout.value === 'square';
  if (!sq) p.set('layout', f.layout.value);
  for (const el of document.querySelectorAll('#obsForm .only-square')) el.classList.toggle('hidden', !sq);
  for (const el of document.querySelectorAll('#obsForm .no-square')) el.classList.toggle('hidden', sq);
  // 切换布局时，队列数跟着换成该布局的默认值（正方形 3，其他 5）
  if (f.layout.dataset.prev !== f.layout.value) {
    if (f.layout.dataset.prev && f.queue.value === (f.layout.dataset.prev === 'square' ? '3' : '5')) f.queue.value = sq ? '3' : '5';
    f.layout.dataset.prev = f.layout.value;
  }
  if (sq && f.size.value !== '420') p.set('size', f.size.value);
  const runner = f.runner.value.trim();
  if (sq && runner) {
    const ok = /^\/custom\/[\w.-]+\.(png|gif|webp)$/i.test(runner);
    f.runner.setCustomValidity(ok ? '' : '格式：/custom/文件名.png（也可以是 .gif / .webp）');
    if (ok) p.set('runner', runner);
  } else f.runner.setCustomValidity('');
  if (f.theme.value !== 'uma') p.set('theme', f.theme.value);
  if (f.accent.value) p.set('accent', f.accent.value);
  if (f.queue.value !== (sq ? '3' : '5')) p.set('queue', f.queue.value);
  if (!sq && f.width.value !== '520') p.set('width', f.width.value);
  if (f.scale.value !== '1') p.set('scale', f.scale.value);
  if (f.align.value !== 'center') p.set('align', f.align.value);
  if (f.audio.checked) p.set('audio', '1');
  if (!f.trans.checked) p.set('trans', '0');
  if (f.roma.checked) p.set('roma', '1');
  if (!f.next.checked) p.set('next', '0');
  if (!f.fill.checked) p.set('fill', '0');
  if (!f.toast.checked) p.set('toast', '0');
  if (f.hideidle.checked) p.set('hideidle', '1');
  const url = `${location.origin}/overlay${p.toString() ? '?' + p : ''}`;
  $('obsUrl').value = url;
  // 预览不出声
  const prev = new URLSearchParams(p);
  prev.delete('audio');
  const src = '/overlay?' + prev;
  if ($('obsPreview').getAttribute('src') !== src) $('obsPreview').src = src;
  fitPreview();
}
// 预览框比画面窄时整体缩小显示，不裁掉右边
function fitPreview() {
  const f = $('obsForm').elements, fr = $('obsPreview'), box = fr.parentElement;
  const sq = f.layout.value === 'square';
  const need = ((sq ? Number(f.size.value) || 420 : Number(f.width.value) || 520) + 64) * (Number(f.scale.value) || 1);
  const k = Math.min(1, box.clientWidth / need);
  fr.style.width = (100 / k) + '%'; fr.style.height = (100 / k) + '%';
  fr.style.transform = `scale(${k})`; fr.style.transformOrigin = '0 0';
}
addEventListener('resize', () => { if (!$('tab-obs').classList.contains('hidden')) fitPreview(); });
$('obsForm').oninput = updateObs;
$('obsCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('obsUrl').value); toast('已复制'); }
  catch { $('obsUrl').select(); document.execCommand('copy'); toast('已复制'); }
};

loadConfig();
loadFavs().catch(() => {});
refreshLogin();
setInterval(refreshLogin, 5 * 60_000);
