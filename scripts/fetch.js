/* GlobalPulse 国际新闻源抓取脚本
   在 GitHub Actions（墙外）每 30 分钟运行一次，把境外 RSS 抓成 JSON，
   页面通过 jsDelivr CDN 读取。链接保留原始文章地址，不经过任何跳转包装。 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'out');
const PER_FEED = 40;      // 每个源最多保留条数
const PER_CAT = 400;      // 每个分类最多保留条数
const TIMEOUT = 15000;
const UA = 'Mozilla/5.0 (compatible; GlobalPulseFeeds/1.0; +https://github.com/xmauto/globalpulse-feeds)';

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

function pickTag(block, tag) {
  const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i').exec(block);
  if (!m) return '';
  let v = m[1];
  const c = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(v);
  if (c) v = c[1];
  return decodeEntities(v).trim();
}

function pickAttr(block, tag, attr) {
  const m = new RegExp('<' + tag + '\\b[^>]*\\b' + attr + '="([^"]+)"', 'i').exec(block);
  return m ? m[1].trim() : '';
}

function cleanLink(u) {
  let url = String(u || '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  // 去掉跟踪参数，保留可用于去重的稳定地址
  try {
    const x = new URL(url);
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'oc', 'ref', 'spm'].forEach(k => x.searchParams.delete(k));
    url = x.toString();
  } catch (e) { return ''; }
  // 排除谷歌跳转包装（页面侧解析不了新式加密编号）
  if (/news\.google\.com/i.test(url)) return '';
  return url;
}

function parseFeed(xml) {
  const items = [];
  const isAtom = /<entry[\s>]/i.test(xml) && !/<item[\s>]/i.test(xml);
  const blockTag = isAtom ? 'entry' : 'item';
  const re = new RegExp('<' + blockTag + '[\\s>]([\\s\\S]*?)<\\/' + blockTag + '>', 'gi');
  let m;
  while ((m = re.exec(xml)) !== null) {
    const blk = m[1];
    const title = stripTags(pickTag(blk, 'title'));
    if (!title) continue;
    let link = isAtom ? pickAttr(blk, 'link', 'href') : pickTag(blk, 'link');
    if (!link) link = pickAttr(blk, 'link', 'href');
    link = cleanLink(link);
    if (!link) continue;
    const desc = stripTags(pickTag(blk, 'description') || pickTag(blk, 'summary') || pickTag(blk, 'content'));
    const dateRaw = pickTag(blk, 'pubDate') || pickTag(blk, 'published') || pickTag(blk, 'updated') || pickTag(blk, 'dc:date');
    const ts = dateRaw ? Date.parse(dateRaw) : NaN;
    items.push({
      title: title.slice(0, 220),
      link,
      desc: desc.slice(0, 240),
      pubDate: Number.isFinite(ts) ? ts : 0,
    });
  }
  return items;
}

async function fetchFeed(feed) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetch(feed.url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const xml = await res.text();
    if (!/<item[\s>]|<entry[\s>]/i.test(xml)) throw new Error('非 RSS 内容');
    const items = parseFeed(xml);
    if (!items.length) throw new Error('解析出 0 条');
    return items.slice(0, PER_FEED);
  } finally {
    clearTimeout(timer);
  }
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}]/gu, '').slice(0, 60);
}

(async () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(ROOT, 'feeds.json'), 'utf8'));
  const byCat = Object.create(null);
  const report = [];

  const results = await Promise.allSettled(
    feeds.map(async (feed) => {
      const items = await fetchFeed(feed);
      return { feed, items };
    })
  );

  results.forEach((r, i) => {
    const feed = feeds[i];
    if (r.status === 'fulfilled') {
      const { items } = r.value;
      (byCat[feed.category] || (byCat[feed.category] = [])).push(
        ...items.map(it => ({ ...it, source: feed.name }))
      );
      report.push({ name: feed.name, category: feed.category, ok: true, count: items.length });
    } else {
      report.push({ name: feed.name, category: feed.category, ok: false, count: 0, error: String(r.reason && r.reason.message || r.reason).slice(0, 80) });
    }
  });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const generated = new Date().toISOString();
  const counts = {};

  Object.keys(byCat).forEach((cat) => {
    const seen = new Set();
    const list = byCat[cat]
      .filter((it) => {
        const k = normKey(it.link) || normKey(it.title);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0))
      .slice(0, PER_CAT);
    counts[cat] = list.length;
    fs.writeFileSync(
      path.join(OUT_DIR, cat + '.json'),
      JSON.stringify({ generated, category: cat, count: list.length, items: list }, null, 0)
    );
  });

  const okCount = report.filter(r => r.ok).length;
  fs.writeFileSync(
    path.join(OUT_DIR, 'index.json'),
    JSON.stringify({
      generated,
      feedsTotal: feeds.length,
      feedsOk: okCount,
      counts,
      feeds: report,
    }, null, 1)
  );

  console.log('完成：' + okCount + '/' + feeds.length + ' 个源成功');
  console.log('分类条数：' + JSON.stringify(counts));
  report.filter(r => !r.ok).forEach(r => console.log('  失败 ' + r.name + ' → ' + r.error));
})();
