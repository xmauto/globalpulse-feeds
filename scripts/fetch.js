/* GlobalPulse 资讯源抓取（GitHub Actions 墙外执行）
   1) 抓境外/中文媒体自有 RSS —— 链接即原文；
   2) 抓 Google 新闻检索，并在服务端把 news.google.com 跳转解析成媒体原文地址；
   3) 输出 out/<category>.json，页面经 jsDelivr 读取。 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'out');
const PER_FEED = 40;
const PER_CAT = 400;
const TIMEOUT = 15000;
const RESOLVE_TIMEOUT = 12000;
const RESOLVE_CONCURRENCY = 8;
const RESOLVE_BUDGET = 400;   // 单次运行最多解析的谷歌链接数
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}
function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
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
function isSearchUrl(u) {
  return /(?:^|\/\/)(?:[\w-]+\.)?bing\.com\/search/i.test(u) ||
         /(?:^|\/\/)(?:[\w-]+\.)?google\.[a-z.]{2,6}\/search/i.test(u);
}
function cleanLink(u) {
  let url = String(u || '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  if (isSearchUrl(url)) return '';
  try {
    const x = new URL(url);
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'spm', 'from'].forEach(k => x.searchParams.delete(k));
    url = x.toString();
  } catch (e) { return ''; }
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
    if (!link) continue;
    const desc = stripTags(pickTag(blk, 'description') || pickTag(blk, 'summary') || pickTag(blk, 'content'));
    const dateRaw = pickTag(blk, 'pubDate') || pickTag(blk, 'published') || pickTag(blk, 'updated') || pickTag(blk, 'dc:date');
    const ts = dateRaw ? Date.parse(dateRaw) : NaN;
    const srcName = stripTags(pickTag(blk, 'source'));
    items.push({
      title: title.slice(0, 220),
      link: link.trim(),
      desc: desc.slice(0, 240),
      pubDate: Number.isFinite(ts) ? ts : 0,
      publisher: srcName,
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
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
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

/* 把 news.google.com 跳转解析成媒体原文：抓文章页，从 data-n-au 或首个外部链接提取 */
const resolveDebug = [];
async function resolveGoogleLink(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RESOLVE_TIMEOUT);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    });
    if (!res.ok) {
      if (resolveDebug.length < 5) resolveDebug.push({ url: url.slice(0, 60), status: res.status, note: 'not ok' });
      return '';
    }
    const html = await res.text();
    if (resolveDebug.length < 5 && !/data-n-au/.test(html)) {
      resolveDebug.push({
        url: url.slice(0, 60), status: res.status, len: html.length,
        hasNau: /data-n-au/.test(html), hasGart: /garturlres/.test(html),
        head: html.replace(/\s+/g, ' ').slice(0, 220),
      });
    }
    let m = /data-n-au="([^"]+)"/.exec(html);
    if (!m) m = /<a[^>]+href="(https?:\/\/(?!news\.google|www\.google|accounts\.google|policies\.google|support\.google|myaccount\.google)[^"]+)"/i.exec(html);
    if (!m) m = /\["garturlres","((?:[^"\\]|\\.)+)"/.exec(html);
    if (!m) return '';
    const cand = m[1].replace(/\\u003d/g, '=').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
    return cleanLink(cand);
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBatch(items, budget) {
  const targets = items.filter(it => /news\.google\.com/i.test(it.link)).slice(0, budget);
  let done = 0, ok = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const it = targets[cursor++];
      const real = await resolveGoogleLink(it.link);
      done++;
      if (real) { it.link = real; ok++; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, targets.length) }, worker));
  return { done, ok, total: targets.length };
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}]/gu, '').slice(0, 60);
}

(async () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(ROOT, 'feeds.json'), 'utf8'));
  const report = [];
  const byCat = Object.create(null);

  const results = await Promise.allSettled(feeds.map(feed => fetchFeed(feed)));

  results.forEach((r, i) => {
    const feed = feeds[i];
    if (r.status === 'fulfilled') {
      const items = r.value;
      (byCat[feed.category] || (byCat[feed.category] = [])).push(
        ...items.map(it => ({ ...it, source: it.publisher || feed.name }))
      );
      report.push({ name: feed.name, category: feed.category, ok: true, count: items.length });
    } else {
      report.push({ name: feed.name, category: feed.category, ok: false, count: 0, error: String((r.reason && r.reason.message) || r.reason).slice(0, 80) });
    }
  });

  // 统一解析谷歌跳转
  const allItems = Object.values(byCat).flat();
  const rs = await resolveBatch(allItems, RESOLVE_BUDGET);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const generated = new Date().toISOString();
  const counts = {};
  let dropped = 0;

  Object.keys(byCat).forEach(cat => {
    const seen = new Set();
    const list = byCat[cat].filter(it => {
      it.link = cleanLink(it.link);
      if (!it.link || /news\.google\.com/i.test(it.link)) { dropped++; return false; }  // 仍是谷歌跳转/搜索页 → 丢弃
      const k = normKey(it.link) || normKey(it.title);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0)).slice(0, PER_CAT);

    counts[cat] = list.length;
    fs.writeFileSync(path.join(OUT_DIR, cat + '.json'), JSON.stringify({
      generated, category: cat, count: list.length,
      items: list.map(it => ({ title: it.title, link: it.link, desc: it.desc, pubDate: it.pubDate, source: it.source })),
    }, null, 0));
  });

  const okCount = report.filter(r => r.ok).length;
  fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify({
    generated,
    feedsTotal: feeds.length,
    feedsOk: okCount,
    counts,
    resolveDebug,
    googleResolved: rs.ok,
    googleTried: rs.total,
    droppedNoLink: dropped,
    feeds: report,
  }, null, 1));

  console.log(`源：${okCount}/${feeds.length} 成功`);
  console.log(`分类：${JSON.stringify(counts)}`);
  console.log(`谷歌链接解析：${rs.ok}/${rs.done} 成功；丢弃无有效链接 ${dropped} 条`);
  report.filter(r => !r.ok).forEach(r => console.log(`  失败 ${r.name} → ${r.error}`));
})();
