// YouTube 中转采集 (GitHub Actions 海外 runner 执行, Node 22 内置 fetch, 零依赖)
// 三种模式(MODE 环境变量), 各写独立文件, 服务端按需读取:
//   trending(默认): 分类热门榜            -> data/youtube.json          配额 ≈ 分类数 单位/次
//   watch:          对标频道 uploads 列表 -> data/youtube_watch.json    配额 ≈ 频道数 + 2~4 单位/次 (每30分钟)
//   rising:         近12小时发布·按播放量 -> data/youtube_rising.json   配额 ≈ 600 单位/次 (每3小时一次, 约4800/天)
// 公共环境变量: YOUTUBE_API_KEY (仓库 Secrets), YOUTUBE_REGION (仓库 Variables, 默认 US)
// watch 模式频道来源: RADAR_WATCH_URL (雷达公开接口 /api/watch/youtube-channels), 缺省回退仓库文件 data/watch_youtube.json
import fs from 'node:fs';

const KEY = process.env.YOUTUBE_API_KEY;
const REGION = process.env.YOUTUBE_REGION || 'US';
const MODE = process.env.MODE || 'trending';
if (!KEY) {
  console.error('缺少 YOUTUBE_API_KEY：请在仓库 Settings → Secrets and variables → Actions 添加');
  process.exit(1);
}

// 综合热门榜长期被游戏实况/音乐/预告片占满, 对复刻参考价值低; 改为按分类抓取。分类ID见 developers.google.com/youtube/v3/docs/videoCategories
const CATEGORIES = {
  1: '影视', 2: '汽车', 10: '音乐', 15: '宠物', 17: '体育', 19: '旅行', 20: '游戏',
  22: '生活', 23: '搞笑', 24: '娱乐', 25: '资讯', 26: '时尚美妆', 27: '知识', 28: '数码',
  30: '电影', 31: '动漫', 34: '纪录片', 43: '综艺', 44: '预告片',
};
const DEFAULT_CATEGORIES = ['22', '23', '24', '26', '15', '19']; // 生活 搞笑 娱乐 时尚美妆 宠物 旅行
// 观察期新增: 知识(27) 数码(28)。只加进 trending 分类榜, 不动 rising —— rising 每分类 100 单位/次,
// 加两类会让每轮 +200 单位(约 +1600/天), 会把免费额度从 ~7200 推到 ~8800/天, 观察期没必要冒这个险。
const TRENDING_OBSERVE_CATEGORIES = ['27', '28'];
const catsFrom = (env, fallback) => {
  const ids = (env || '').split(',').map(s => s.trim()).filter(s => CATEGORIES[s]);
  return ids.length ? ids : fallback;
};
const RISING_WINDOW_HOURS = 12;
const WATCH_MAX_CHANNELS = 40;
const WATCH_MAX_AGE_HOURS = 72;

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isoDur = s => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s || '');
  return m ? num(m[1]) * 3600 + num(m[2]) * 60 + num(m[3]) : 0;
};
const API = 'https://www.googleapis.com/youtube/v3';

async function apiCall(endpoint, params) {
  const u = new URL(API + '/' + endpoint);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('key', KEY);
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
  return j;
}
// videos.list 统一结构(part=snippet,contentDetails,statistics; 每次最多50个id, 1 单位)
function normVideo(it, source) {
  const sn = it.snippet || {}, st = it.statistics || {}, cd = it.contentDetails || {};
  return {
    id: it.id, platform: 'youtube',
    title: sn.title || '', author: sn.channelTitle || '', authorId: sn.channelId || '',
    duration: isoDur(cd.duration),
    view: num(st.viewCount), like: num(st.likeCount),
    coin: 0, favorite: 0, share: 0, reply: num(st.commentCount), danmaku: 0,
    pubdate: sn.publishedAt || '',
    url: 'https://www.youtube.com/watch?v=' + it.id,
    cover: ((sn.thumbnails || {}).medium || (sn.thumbnails || {}).default || {}).url || '',
    tname: CATEGORIES[sn.categoryId] || sn.categoryId || '', source,
  };
}
async function fetchVideosByIds(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await apiCall('videos', { part: 'snippet,contentDetails,statistics', id: ids.slice(i, i + 50).join(','), maxResults: '50' });
    for (const it of j.items || []) out.push(it);
  }
  return out;
}
function write(file, obj) {
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}

// ---------- trending ----------
async function runTrending() {
  const cats = catsFrom(process.env.YOUTUBE_CATEGORIES, [...DEFAULT_CATEGORIES, ...TRENDING_OBSERVE_CATEGORIES]);
  const items = [], seen = new Set();
  for (const categoryId of cats) {
    try {
      const j = await apiCall('videos', { part: 'snippet,contentDetails,statistics', chart: 'mostPopular', regionCode: REGION, videoCategoryId: categoryId, maxResults: '50' });
      let added = 0;
      for (const it of j.items || []) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        items.push(normVideo(it, '分类榜·' + (CATEGORIES[categoryId] || categoryId)));
        added++;
      }
      console.log(`分类 ${categoryId} ${CATEGORIES[categoryId]}: 新增 ${added} 条`);
    } catch (e) { console.error(`YouTube API 错误(分类 ${categoryId}):`, e.message); }
  }
  write('data/youtube.json', { ts: new Date().toISOString(), region: REGION, categories: cats, items });
  console.log(`已写入 data/youtube.json: ${items.length} 条 (region=${REGION}, 分类=${cats.join(',')})`);
}

// ---------- watch: 对标频道 uploads ----------
async function runWatch() {
  let channels = [];
  const url = process.env.RADAR_WATCH_URL;
  if (url) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      channels = (await r.json()).channels || [];
    } catch (e) { console.error('读取雷达对标频道失败:', e.message, '-> 回退仓库文件'); }
  }
  if (!channels.length) {
    try { channels = JSON.parse(fs.readFileSync('data/watch_youtube.json', 'utf8')).channels || []; } catch {}
  }
  channels = channels.filter(c => /^UC[A-Za-z0-9_-]{20,24}$/.test(String(c.channelId || ''))).slice(0, WATCH_MAX_CHANNELS);
  if (!channels.length) {
    console.log('没有对标频道(雷达未关注 YouTube 账号, 且 data/watch_youtube.json 不存在), 跳过');
    write('data/youtube_watch.json', { ts: new Date().toISOString(), channels: 0, items: [] });
    return;
  }
  const since = Date.now() - WATCH_MAX_AGE_HOURS * 3600000;
  const pending = new Map(); // videoId -> source
  let ok = 0;
  for (const ch of channels) {
    try {
      const j = await apiCall('playlistItems', { part: 'snippet,contentDetails', playlistId: 'UU' + ch.channelId.slice(2), maxResults: '8' });
      ok++;
      for (const it of j.items || []) {
        const vid = (it.contentDetails || {}).videoId;
        const pub = new Date((it.snippet || {}).publishedAt || 0).getTime();
        if (vid && pub >= since && !pending.has(vid)) pending.set(vid, '关注:' + ((it.snippet || {}).channelTitle || ch.name || ch.channelId));
      }
    } catch (e) { console.error(`频道 ${ch.name || ch.channelId} uploads 失败:`, e.message); }
  }
  const ids = [...pending.keys()];
  const details = ids.length ? await fetchVideosByIds(ids) : [];
  const items = details.map(it => normVideo(it, pending.get(it.id) || '关注:' + ((it.snippet || {}).channelTitle || '')));
  write('data/youtube_watch.json', { ts: new Date().toISOString(), channels: channels.length, items });
  console.log(`已写入 data/youtube_watch.json: ${items.length} 条 (频道 ${ok}/${channels.length}, 近${WATCH_MAX_AGE_HOURS}小时)`);
}

// ---------- rising: 近 N 小时发布·按播放量 ----------
async function runRising() {
  const cats = catsFrom(process.env.YOUTUBE_RISING_CATEGORIES, DEFAULT_CATEGORIES);
  const publishedAfter = new Date(Date.now() - RISING_WINDOW_HOURS * 3600000).toISOString();
  const pending = new Map();
  let ok = 0;
  for (const categoryId of cats) {
    try {
      const j = await apiCall('search', { part: 'snippet', order: 'viewCount', publishedAfter, type: 'video', videoCategoryId: categoryId, regionCode: REGION, maxResults: '25', safeSearch: 'none' });
      ok++;
      let added = 0;
      for (const it of j.items || []) {
        if (!it.id || !it.id.videoId || pending.has(it.id.videoId)) continue;
        pending.set(it.id.videoId, '上升中·' + (CATEGORIES[categoryId] || categoryId));
        added++;
      }
      console.log(`上升中 分类 ${categoryId} ${CATEGORIES[categoryId]}: ${added} 条`);
    } catch (e) { console.error(`搜索(分类 ${categoryId}) 失败:`, e.message); }
  }
  const ids = [...pending.keys()];
  const details = ids.length ? await fetchVideosByIds(ids) : [];
  // 过滤: 正在直播/预告, 以及超过 30 分钟的长视频(对复刻无参考价值, 且多为直播回放)
  const items = details
    .filter(it => !['live', 'upcoming'].includes((it.snippet || {}).liveBroadcastContent) && isoDur((it.contentDetails || {}).duration) <= 1800)
    .map(it => normVideo(it, pending.get(it.id) || '上升中'));
  write('data/youtube_rising.json', { ts: new Date().toISOString(), region: REGION, windowHours: RISING_WINDOW_HOURS, items });
  console.log(`已写入 data/youtube_rising.json: ${items.length} 条 (近${RISING_WINDOW_HOURS}小时, 分类成功 ${ok}/${cats.length}, 过滤直播/超长 ${details.length - items.length} 条)`);
}

try {
  if (MODE === 'watch') await runWatch();
  else if (MODE === 'rising') await runRising();
  else await runTrending();
} catch (e) {
  console.error('采集失败:', e.message);
  process.exit(1);
}
// YouTube 中转采集 (GitHub Actions 海外 runner 执行, Node 22 内置 fetch, 零依赖)
// 三种模式(MODE 环境变量), 各写独立文件, 服务端按需读取:
//   trending(默认): 分类热门榜            -> data/youtube.json          配额 ≈ 分类数 单位/次
//   watch:          对标频道 uploads 列表 -> data/youtube_watch.json    配额 ≈ 频道数 + 2~4 单位/次 (每30分钟)
//   rising:         近12小时发布·按播放量 -> data/youtube_rising.json   配额 ≈ 600 单位/次 (每3小时一次, 约4800/天)
// 公共环境变量: YOUTUBE_API_KEY (仓库 Secrets), YOUTUBE_REGION (仓库 Variables, 默认 US)
// watch 模式频道来源: RADAR_WATCH_URL (雷达公开接口 /api/watch/youtube-channels), 缺省回退仓库文件 data/watch_youtube.json
import fs from 'node:fs';

const KEY = process.env.YOUTUBE_API_KEY;
const REGION = process.env.YOUTUBE_REGION || 'US';
const MODE = process.env.MODE || 'trending';
if (!KEY) {
  console.error('缺少 YOUTUBE_API_KEY：请在仓库 Settings → Secrets and variables → Actions 添加');
  process.exit(1);
}

// 综合热门榜长期被游戏实况/音乐/预告片占满, 对复刻参考价值低; 改为按分类抓取。分类ID见 developers.google.com/youtube/v3/docs/videoCategories
const CATEGORIES = {
  1: '影视', 2: '汽车', 10: '音乐', 15: '宠物', 17: '体育', 19: '旅行', 20: '游戏',
  22: '生活', 23: '搞笑', 24: '娱乐', 25: '资讯', 26: '时尚美妆', 27: '知识', 28: '数码',
  30: '电影', 31: '动漫', 34: '纪录片', 43: '综艺', 44: '预告片',
};
const DEFAULT_CATEGORIES = ['22', '23', '24', '26', '15', '19']; // 生活 搞笑 娱乐 时尚美妆 宠物 旅行
const catsFrom = (env, fallback) => {
  const ids = (env || '').split(',').map(s => s.trim()).filter(s => CATEGORIES[s]);
  return ids.length ? ids : fallback;
};
const RISING_WINDOW_HOURS = 12;
const WATCH_MAX_CHANNELS = 40;
const WATCH_MAX_AGE_HOURS = 72;

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isoDur = s => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s || '');
  return m ? num(m[1]) * 3600 + num(m[2]) * 60 + num(m[3]) : 0;
};
const API = 'https://www.googleapis.com/youtube/v3';

async function apiCall(endpoint, params) {
  const u = new URL(API + '/' + endpoint);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('key', KEY);
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
  return j;
}
// videos.list 统一结构(part=snippet,contentDetails,statistics; 每次最多50个id, 1 单位)
function normVideo(it, source) {
  const sn = it.snippet || {}, st = it.statistics || {}, cd = it.contentDetails || {};
  return {
    id: it.id, platform: 'youtube',
    title: sn.title || '', author: sn.channelTitle || '', authorId: sn.channelId || '',
    duration: isoDur(cd.duration),
    view: num(st.viewCount), like: num(st.likeCount),
    coin: 0, favorite: 0, share: 0, reply: num(st.commentCount), danmaku: 0,
    pubdate: sn.publishedAt || '',
    url: 'https://www.youtube.com/watch?v=' + it.id,
    cover: ((sn.thumbnails || {}).medium || (sn.thumbnails || {}).default || {}).url || '',
    tname: CATEGORIES[sn.categoryId] || sn.categoryId || '', source,
  };
}
async function fetchVideosByIds(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await apiCall('videos', { part: 'snippet,contentDetails,statistics', id: ids.slice(i, i + 50).join(','), maxResults: '50' });
    for (const it of j.items || []) out.push(it);
  }
  return out;
}
function write(file, obj) {
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}

// ---------- trending ----------
async function runTrending() {
  const cats = catsFrom(process.env.YOUTUBE_CATEGORIES, DEFAULT_CATEGORIES);
  const items = [], seen = new Set();
  for (const categoryId of cats) {
    try {
      const j = await apiCall('videos', { part: 'snippet,contentDetails,statistics', chart: 'mostPopular', regionCode: REGION, videoCategoryId: categoryId, maxResults: '50' });
      let added = 0;
      for (const it of j.items || []) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        items.push(normVideo(it, '分类榜·' + (CATEGORIES[categoryId] || categoryId)));
        added++;
      }
      console.log(`分类 ${categoryId} ${CATEGORIES[categoryId]}: 新增 ${added} 条`);
    } catch (e) { console.error(`YouTube API 错误(分类 ${categoryId}):`, e.message); }
  }
  write('data/youtube.json', { ts: new Date().toISOString(), region: REGION, categories: cats, items });
  console.log(`已写入 data/youtube.json: ${items.length} 条 (region=${REGION}, 分类=${cats.join(',')})`);
}

// ---------- watch: 对标频道 uploads ----------
async function runWatch() {
  let channels = [];
  const url = process.env.RADAR_WATCH_URL;
  if (url) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      channels = (await r.json()).channels || [];
    } catch (e) { console.error('读取雷达对标频道失败:', e.message, '-> 回退仓库文件'); }
  }
  if (!channels.length) {
    try { channels = JSON.parse(fs.readFileSync('data/watch_youtube.json', 'utf8')).channels || []; } catch {}
  }
  channels = channels.filter(c => /^UC[A-Za-z0-9_-]{20,24}$/.test(String(c.channelId || ''))).slice(0, WATCH_MAX_CHANNELS);
  if (!channels.length) {
    console.log('没有对标频道(雷达未关注 YouTube 账号, 且 data/watch_youtube.json 不存在), 跳过');
    write('data/youtube_watch.json', { ts: new Date().toISOString(), channels: 0, items: [] });
    return;
  }
  const since = Date.now() - WATCH_MAX_AGE_HOURS * 3600000;
  const pending = new Map(); // videoId -> source
  let ok = 0;
  for (const ch of channels) {
    try {
      const j = await apiCall('playlistItems', { part: 'snippet,contentDetails', playlistId: 'UU' + ch.channelId.slice(2), maxResults: '8' });
      ok++;
      for (const it of j.items || []) {
        const vid = (it.contentDetails || {}).videoId;
        const pub = new Date((it.snippet || {}).publishedAt || 0).getTime();
        if (vid && pub >= since && !pending.has(vid)) pending.set(vid, '关注:' + ((it.snippet || {}).channelTitle || ch.name || ch.channelId));
      }
    } catch (e) { console.error(`频道 ${ch.name || ch.channelId} uploads 失败:`, e.message); }
  }
  const ids = [...pending.keys()];
  const details = ids.length ? await fetchVideosByIds(ids) : [];
  const items = details.map(it => normVideo(it, pending.get(it.id) || '关注:' + ((it.snippet || {}).channelTitle || '')));
  write('data/youtube_watch.json', { ts: new Date().toISOString(), channels: channels.length, items });
  console.log(`已写入 data/youtube_watch.json: ${items.length} 条 (频道 ${ok}/${channels.length}, 近${WATCH_MAX_AGE_HOURS}小时)`);
}

// ---------- rising: 近 N 小时发布·按播放量 ----------
async function runRising() {
  const cats = catsFrom(process.env.YOUTUBE_RISING_CATEGORIES, DEFAULT_CATEGORIES);
  const publishedAfter = new Date(Date.now() - RISING_WINDOW_HOURS * 3600000).toISOString();
  const pending = new Map();
  let ok = 0;
  for (const categoryId of cats) {
    try {
      const j = await apiCall('search', { part: 'snippet', order: 'viewCount', publishedAfter, type: 'video', videoCategoryId: categoryId, regionCode: REGION, maxResults: '25', safeSearch: 'none' });
      ok++;
      let added = 0;
      for (const it of j.items || []) {
        if (!it.id || !it.id.videoId || pending.has(it.id.videoId)) continue;
        pending.set(it.id.videoId, '上升中·' + (CATEGORIES[categoryId] || categoryId));
        added++;
      }
      console.log(`上升中 分类 ${categoryId} ${CATEGORIES[categoryId]}: ${added} 条`);
    } catch (e) { console.error(`搜索(分类 ${categoryId}) 失败:`, e.message); }
  }
  const ids = [...pending.keys()];
  const details = ids.length ? await fetchVideosByIds(ids) : [];
  // 过滤: 正在直播/预告, 以及超过 30 分钟的长视频(对复刻无参考价值, 且多为直播回放)
  const items = details
    .filter(it => !['live', 'upcoming'].includes((it.snippet || {}).liveBroadcastContent) && isoDur((it.contentDetails || {}).duration) <= 1800)
    .map(it => normVideo(it, pending.get(it.id) || '上升中'));
  write('data/youtube_rising.json', { ts: new Date().toISOString(), region: REGION, windowHours: RISING_WINDOW_HOURS, items });
  console.log(`已写入 data/youtube_rising.json: ${items.length} 条 (近${RISING_WINDOW_HOURS}小时, 分类成功 ${ok}/${cats.length}, 过滤直播/超长 ${details.length - items.length} 条)`);
}

try {
  if (MODE === 'watch') await runWatch();
  else if (MODE === 'rising') await runRising();
  else await runTrending();
} catch (e) {
  console.error('采集失败:', e.message);
  process.exit(1);
}
