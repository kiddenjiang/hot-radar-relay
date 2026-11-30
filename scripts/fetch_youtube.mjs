// YouTube 热门榜采集 (GitHub Actions 海外 runner 执行, Node 22 内置 fetch, 零依赖)
// 环境变量: YOUTUBE_API_KEY (仓库 Secrets), YOUTUBE_REGION (仓库 Variables, 默认 US),
//           YOUTUBE_CATEGORIES (可选, 逗号分隔的分类ID; 默认抓可复刻品类, 跳过游戏/音乐/影视/新闻/体育)
// 输出: data/youtube.json  {ts, region, items:[统一字段视频]}
import fs from 'node:fs';

const KEY = process.env.YOUTUBE_API_KEY;
const REGION = process.env.YOUTUBE_REGION || 'US';
if (!KEY) {
  console.error('缺少 YOUTUBE_API_KEY：请在仓库 Settings → Secrets and variables → Actions 添加');
  process.exit(1);
}

// 综合热门榜长期被游戏实况/音乐/预告片占满(实测 190 条里 136 条游戏、147 条超 10 分钟), 对复刻参考价值低。
// 改为按分类热门榜抓取; 分类ID见 developers.google.com/youtube/v3/docs/videoCategories
const CATEGORIES = {
  1: '影视', 2: '汽车', 10: '音乐', 15: '宠物', 17: '体育', 19: '旅行', 20: '游戏',
  22: '生活', 23: '搞笑', 24: '娱乐', 25: '资讯', 26: '时尚美妆', 27: '知识', 28: '数码',
  30: '电影', 31: '动漫', 34: '纪录片', 43: '综艺', 44: '预告片',
};
const DEFAULT_CATEGORIES = ['22', '23', '24', '26', '15', '19']; // 生活 搞笑 娱乐 时尚美妆 宠物 旅行
const categoryIds = (process.env.YOUTUBE_CATEGORIES || '').split(',').map(s => s.trim()).filter(s => CATEGORIES[s]);
const cats = categoryIds.length ? categoryIds : DEFAULT_CATEGORIES;

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isoDur = s => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s || '');
  return m ? num(m[1]) * 3600 + num(m[2]) * 60 + num(m[3]) : 0;
};

const items = [];
const seen = new Set();
for (const categoryId of cats) {           // 每个分类 1 次请求(50 条), 配额消耗 = 分类数 单位/次
  const u = new URL('https://www.googleapis.com/youtube/v3/videos');
  u.searchParams.set('part', 'snippet,contentDetails,statistics');
  u.searchParams.set('chart', 'mostPopular');
  u.searchParams.set('regionCode', REGION);
  u.searchParams.set('videoCategoryId', categoryId);
  u.searchParams.set('maxResults', '50');
  u.searchParams.set('key', KEY);
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error(`YouTube API 错误(分类 ${categoryId} ${CATEGORIES[categoryId]}):`, (j.error && j.error.message) || r.status);
    continue;
  }
  let added = 0;
  for (const it of j.items || []) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    const sn = it.snippet || {}, st = it.statistics || {}, cd = it.contentDetails || {};
    items.push({
      id: it.id, platform: 'youtube',
      title: sn.title || '', author: sn.channelTitle || '',
      duration: isoDur(cd.duration),
      view: num(st.viewCount), like: num(st.likeCount),
      coin: 0, favorite: 0, share: 0, reply: num(st.commentCount), danmaku: 0,
      pubdate: sn.publishedAt || '',
      url: 'https://www.youtube.com/watch?v=' + it.id,
      cover: ((sn.thumbnails || {}).medium || (sn.thumbnails || {}).default || {}).url || '',
      tname: CATEGORIES[categoryId] || sn.categoryId || '', source: '分类榜·' + (CATEGORIES[categoryId] || categoryId),
    });
    added++;
  }
  console.log(`分类 ${categoryId} ${CATEGORIES[categoryId]}: 新增 ${added} 条`);
}

fs.mkdirSync('data', { recursive: true });
fs.writeFileSync('data/youtube.json', JSON.stringify({ ts: new Date().toISOString(), region: REGION, categories: cats, items }));
console.log(`已写入 data/youtube.json: ${items.length} 条 (region=${REGION}, 分类=${cats.join(',')})`);