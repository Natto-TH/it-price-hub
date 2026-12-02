// ======================================================================
//  IT Price Hub — บอทอัปเดตราคาอัตโนมัติ
//  ดึงราคาจากทุกร้าน → คำนวณราคากลาง → บันทึก data/prices.json + data/history.json
//
//  npm run update                     อัปเดตราคาทั้งหมด
//  npm run test-url -- <ลิงก์สินค้า>     ทดสอบดึงราคาจากลิงก์เดียว (ไม่บันทึกไฟล์)
// ======================================================================
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import robotsParser from 'robots-parser';

// ---------- ตั้งค่า ----------
const SCHEDULE = 'อัปเดตอัตโนมัติวันละ 3 รอบ (ประมาณ 08:00 · 14:00 · 20:00 น.)'; // แก้ให้ตรงกับ cron ใน workflow
const DELAY_MS = 3000;              // พักระหว่างหน้าในร้านเดียวกัน ไม่ให้เป็นภาระเว็บร้าน
const TIMEOUT_MS = 30000;
const STALE_DAYS = 3;               // ดึงไม่สำเร็จติดกันเกิน 3 วัน → ไม่นับในราคากลาง
const OUTLIER = [0.6, 1.6];         // ต่ำกว่า 60% หรือสูงกว่า 160% ของค่ามัธยฐาน = ราคาผิดปกติ
const PRICE_RANGE = [50, 2_000_000];
const HISTORY_DAYS = 365, TREND_DAYS = 30;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NOW = new Date().toISOString();
const DATA = new URL('../data/', import.meta.url);

// ---------- ตัวช่วยทั่วไป ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9ก-๙]/g, '');
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const daysSince = iso => (Date.now() - new Date(iso)) / 864e5;
const baht = n => '฿' + n.toLocaleString('th-TH');
const bkkDate = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(d);
const bkkTime = d => d.toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' });

async function readJSON(file, fallback) {
  try { return JSON.parse(await readFile(new URL(file, DATA), 'utf8')); }
  catch (e) {
    if (fallback !== undefined) return fallback;
    throw new Error(`อ่านไฟล์ data/${file} ไม่ได้ — ${e.message}`);
  }
}
const writeJSON = (file, data, pretty = true) =>
  writeFile(new URL(file, DATA), JSON.stringify(data, null, pretty ? 2 : 0) + '\n');

// "฿16,990.00" / "16,990 บาท" → 16990
function toPrice(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, '').match(/\d+(?:\.\d+)?/)?.[0]);
  return n >= PRICE_RANGE[0] && n <= PRICE_RANGE[1] ? Math.round(n * 100) / 100 : null;
}

// สถานะสต็อกทุกรูปแบบ → in / out / preorder / unknown
function stock(s) {
  s = String(s ?? '').toLowerCase();
  if (['in', 'out', 'preorder'].includes(s)) return s;
  if (/outofstock|out of stock|soldout|sold out|discontinued|unavailable|\boos\b/.test(s)) return 'out';
  if (/preorder|pre-order|presale|backorder|pending/.test(s)) return 'preorder';
  if (/instock|in stock|limitedavailability|onlineonly|instoreonly|available/.test(s)) return 'in';
  return 'unknown';
}

// ---------- วิธีอ่านราคา (ลองตามลำดับ) ----------
// 1) selector ที่ตั้งเองใน stores.json
function fromCss($, store) {
  if (!store.selector) return null;
  const el = $(store.selector).first();
  const price = toPrice(el.attr('content') ?? el.attr('data-price') ?? el.text());
  return price ? { price } : null;
}

// 2) JSON-LD (schema.org/Product) — ร้านส่วนใหญ่ใส่ไว้ให้ Google อ่าน แม่นที่สุด
function fromJsonLd($) {
  const products = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const type = [].concat(node['@type'] ?? []).join(' ');
    if (/(^|\s)Product(\s|$)/.test(type) && node.offers) { products.push(node); return; }
    walk(node['@graph']); walk(node.mainEntity); walk(node.hasVariant);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { walk(JSON.parse($(el).html())); } catch { /* JSON เสีย ข้ามไป */ }
  });
  const p = products[0];
  if (!p) return null;
  const offers = [].concat(p.offers).flatMap(o => (o?.offers ? [o, ...[].concat(o.offers)] : [o]))
    .map(o => ({ price: toPrice(o?.price ?? o?.lowPrice ?? o?.priceSpecification?.price), availability: o?.availability, currency: o?.priceCurrency }))
    .filter(o => o.price && (!o.currency || o.currency === 'THB'));
  if (!offers.length) return null;
  const inStock = offers.filter(o => stock(o.availability) !== 'out');
  const pick = (inStock.length ? inStock : offers).sort((a, b) => a.price - b.price)[0];
  return { price: pick.price, availability: pick.availability, name: typeof p.name === 'string' ? p.name : null };
}

// 3) meta tag / microdata
function fromMeta($) {
  const attr = (sel, name = 'content') => $(sel).first().attr(name);
  const price = toPrice(attr('meta[property="product:price:amount"]') ?? attr('meta[property="og:price:amount"]'))
    ?? toPrice(attr('[itemprop="price"]') ?? $('[itemprop="price"]').first().text());
  if (!price) return null;
  const availability = attr('meta[property="product:availability"]') ?? attr('meta[property="og:availability"]')
    ?? attr('[itemprop="availability"]') ?? attr('[itemprop="availability"]', 'href');
  return { price, availability };
}

// 4) เดาจาก element ที่มีคำว่า price (ใช้เมื่อวิธีอื่นไม่เจอ — ถ้าผิด ให้ตั้ง selector แทน)
function guessPrice($) {
  const SKIP = /old|before|regular|compare|strike|original|install|month|save|range|filter|slider/i;
  let found = null;
  $('[class*="price" i], [id*="price" i]').each((_, el) => {
    const $el = $(el);
    if (SKIP.test(`${$el.attr('class') ?? ''} ${$el.attr('id') ?? ''}`)) return;
    if ($el.closest('del, s, strike, header, footer, nav').length) return;
    const text = $el.text().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 30) return;
    const price = toPrice(text);
    if (price) { found = { price }; return false; }
  });
  return found;
}

function extract(html, store) {
  const $ = cheerio.load(html);
  const css = fromCss($, store), ld = fromJsonLd($), meta = fromMeta($);
  let hit = css ? { ...css, method: 'css' } : ld ? { ...ld, method: 'json-ld' } : meta ? { ...meta, method: 'meta' } : null;
  if (!hit) { const g = guessPrice($); if (g) hit = { ...g, method: 'guess' }; }
  const title = String(ld?.name || $('meta[property="og:title"]').attr('content') || $('h1').first().text() || $('title').text())
    .replace(/\s+/g, ' ').trim().slice(0, 150);
  if (!hit) return { title };
  let availability = stock(hit.availability ?? ld?.availability ?? meta?.availability);
  if (store.oos && $(store.oos).length) availability = 'out';
  return { title, price: hit.price, availability, method: hit.method };
}

// ร้านที่ใช้ Shopify อ่านราคาจาก /products/xxx.js ได้ตรง ๆ (ราคาเป็นสตางค์)
async function fromShopify(url) {
  const u = new URL(url);
  const variant = u.searchParams.get('variant');
  const res = await fetch(`${u.origin}${u.pathname.replace(/\/$/, '')}.js`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  const d = await res.json();
  const vs = d.variants ?? [];
  const v = vs.find(x => String(x.id) === variant) ?? vs.filter(x => x.available).sort((a, b) => a.price - b.price)[0] ?? vs[0];
  const price = v && toPrice(v.price / 100);
  if (!price) return null;
  return { price, availability: v.available ? 'in' : 'out', method: 'shopify',
           title: d.title + (v.title && v.title !== 'Default Title' ? ` — ${v.title}` : '') };
}

// ---------- ดึงหน้าเว็บ ----------
async function fetchHTML(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'th-TH,th;q=0.9,en;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { html: await res.text(), finalUrl: res.url };
}

let browserP = null;   // เปิดเบราว์เซอร์จำลองเฉพาะตอนจำเป็น (เว็บที่โหลดราคาด้วย JavaScript)
async function renderHTML(url, store) {
  browserP ??= import('playwright').then(({ chromium }) => chromium.launch());
  let browser;
  try { browser = await browserP; }
  catch (e) { throw new Error('เปิดเบราว์เซอร์จำลองไม่ได้ (รัน npx playwright install chromium ก่อน): ' + e.message); }
  const page = await browser.newPage({ userAgent: UA, locale: 'th-TH' });
  try {
    await page.route('**/*', r => (['image', 'media', 'font'].includes(r.request().resourceType()) ? r.abort() : r.continue()));
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
    await page.waitForSelector(store.selector || 'script[type="application/ld+json"], [itemprop="price"], meta[property="product:price:amount"]',
      { state: 'attached', timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2000);
    return { html: await page.content(), finalUrl: page.url() };
  } finally {
    await page.close();
  }
}
async function closeBrowser() {
  if (!browserP) return;
  const b = await browserP.catch(() => null);
  await b?.close();
}

const robotsCache = new Map();
async function robotsAllows(url) {
  const { origin } = new URL(url);
  if (!robotsCache.has(origin)) robotsCache.set(origin,
    fetch(`${origin}/robots.txt`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) })
      .then(r => (r.ok ? r.text() : '')).catch(() => '')
      .then(txt => robotsParser(`${origin}/robots.txt`, txt)));
  return (await robotsCache.get(origin)).isAllowed(url, UA) !== false;
}

// ตรวจว่าหน้าเว็บเป็นรุ่นที่ต้องการจริง (กันลิงก์เปลี่ยนไปเป็นสินค้าอื่น/หน้ารวมสินค้า)
function looksRight(p, title, url) {
  let hay = title ?? '';
  try { hay += ' ' + decodeURIComponent(url); } catch { hay += ' ' + url; }
  hay = norm(hay);
  const must = (p.must ?? String(p.q || p.name || '').split(/\s+/).filter(t => /\d/.test(t))).map(norm).filter(Boolean);
  const exclude = (p.exclude ?? []).map(norm).filter(Boolean);
  if (exclude.some(t => hay.includes(t))) return false;
  return !title || must.every(t => hay.includes(t));
}

async function scrapeOne(product, sid, store, url) {
  const base = { store: sid, url, checkedAt: NOW };
  if (store.scrape === false) return { ...base, linkOnly: true };
  try {
    if (!(await robotsAllows(url))) throw new Error('robots.txt ของร้านไม่อนุญาตให้บอทเข้าหน้านี้');
    let r = null, finalUrl = url, fetchErr = null;
    if (store.platform === 'shopify') r = await fromShopify(url).catch(() => null);
    if (!r && store.render !== true) {
      try { const pg = await fetchHTML(url); finalUrl = pg.finalUrl; r = extract(pg.html, store); }
      catch (e) { fetchErr = e; }
    }
    if (/HTTP (404|410)/.test(fetchErr?.message)) throw new Error('ไม่พบหน้าสินค้า (ลิงก์อาจเปลี่ยนหรือเลิกขายแล้ว)');
    if (!r?.price && store.render !== false) {
      const pg = await renderHTML(url, store);
      finalUrl = pg.finalUrl;
      r = extract(pg.html, store);
      if (r.price) r.method += '+browser';
    }
    if (!r?.price) throw fetchErr ?? new Error('ไม่พบราคาในหน้าเว็บ — ลองตั้ง "selector" ของร้านนี้ใน stores.json');
    if (!looksRight(product, r.title, finalUrl))
      return { ...base, ok: false, status: 'mismatch', title: r.title, error: `หน้าเว็บอาจไม่ใช่สินค้านี้: "${r.title}"` };
    return { ...base, ok: true, price: r.price, availability: r.availability, title: r.title, method: r.method };
  } catch (e) {
    return { ...base, ok: false, error: String(e?.message ?? e).slice(0, 200) };
  }
}

// ---------- รวมผลกับรอบก่อน & คำนวณราคากลาง ----------
function mergeOffer(r, old) {
  const same = old && old.url === r.url;
  if (r.ok) {
    const changed = same && old.price != null && old.price !== r.price;
    return { ...r, lastOk: NOW,
      prevPrice: changed ? old.price : same ? old.prevPrice ?? null : null,
      changedAt: changed ? NOW : same ? old.changedAt ?? null : null };
  }
  // ดึงรอบนี้ไม่สำเร็จ → เก็บราคาล่าสุดไว้ (เกิน STALE_DAYS จะถูกติดป้าย "ข้อมูลเก่า")
  if (!r.linkOnly && same && old.price != null)
    return { ...old, ok: false, status: r.status ?? null, error: r.error, checkedAt: NOW };
  return r;
}

function summarize(offers) {
  for (const o of offers) {
    o.stale = o.price != null && daysSince(o.lastOk) > STALE_DAYS;
    o.outlier = false;
    o.vsMedian = null;
    o.use = o.price != null && !o.stale && o.status !== 'mismatch' && o.availability !== 'out';
  }
  let pool = offers.filter(o => o.use);
  const oosOnly = pool.length === 0;
  if (oosOnly) pool = offers.filter(o => o.price != null && !o.stale && o.status !== 'mismatch');
  if (pool.length >= 3) {   // ต้องมีอย่างน้อย 3 ร้านถึงจะรู้ว่าราคาไหนผิดปกติ
    const m0 = median(pool.map(o => o.price));
    pool = pool.filter(o => {
      o.outlier = o.price < m0 * OUTLIER[0] || o.price > m0 * OUTLIER[1];
      if (o.outlier) o.use = false;
      return !o.outlier;
    });
  }
  if (!pool.length) return null;
  const prices = pool.map(o => o.price);
  const med = Math.round(median(prices)), min = Math.min(...prices), max = Math.max(...prices);
  for (const o of offers) if (o.price != null) o.vsMedian = +((o.price - med) / med).toFixed(4);
  return { median: med, min, max, avg: Math.round(prices.reduce((a, b) => a + b, 0) / prices.length),
           count: prices.length, spread: +((max - min) / med).toFixed(4), oosOnly };
}

// ---------- งานหลัก ----------
async function main() {
  const t0 = Date.now();
  const stores = await readJSON('stores.json');
  const { products = [] } = await readJSON('catalog.json');
  const prev = await readJSON('prices.json', {});
  const history = await readJSON('history.json', {});
  const prevOffer = new Map((prev.products ?? []).flatMap(p => (p.offers ?? []).map(o => [`${p.id}|${o.store}`, o])));

  // แบ่งงานตามร้าน: ร้านเดียวกันดึงทีละหน้า (สุภาพ) แต่หลายร้านดึงพร้อมกัน (เร็ว)
  const jobs = {}, ids = new Set();
  for (const p of products) {
    p.id ??= norm(p.name);
    if (ids.has(p.id)) throw new Error(`รหัสสินค้า (id) ซ้ำกัน: "${p.id}" — แก้ใน data/catalog.json`);
    ids.add(p.id);
    for (const [sid, url] of Object.entries(p.links ?? {})) {
      if (stores[sid]) (jobs[sid] ??= []).push({ p, url });
      else console.warn(`⚠️ ไม่รู้จักร้าน "${sid}" (สินค้า ${p.name}) — เพิ่มร้านใน data/stores.json ก่อน`);
    }
  }

  const results = new Map();
  await Promise.all(Object.entries(jobs).map(async ([sid, list]) => {
    for (const [i, { p, url }] of list.entries()) {
      if (i > 0 && stores[sid].scrape !== false) await sleep(DELAY_MS);
      const key = `${p.id}|${sid}`;
      const r = await scrapeOne(p, sid, stores[sid], url);
      results.set(key, mergeOffer(r, prevOffer.get(key)));
      console.log(`${r.linkOnly ? '🔗' : r.ok ? '✅' : '❌'} [${stores[sid].name}] ${p.name} → ${
        r.linkOnly ? 'ลิงก์อ้างอิง' : r.ok ? `${baht(r.price)} (${r.method})` : r.error}`);
    }
  }));
  await closeBrowser();

  const today = bkkDate(new Date(NOW));
  const out = products.map(p => {
    const offers = Object.keys(p.links ?? {}).filter(sid => stores[sid]).map(sid => results.get(`${p.id}|${sid}`));
    const stats = summarize(offers);
    const h = (history[p.id] ??= []);
    if (stats) {
      const point = [today, stats.median, stats.min];
      if (h.at(-1)?.[0] === today) h[h.length - 1] = point; else h.push(point);
      if (h.length > HISTORY_DAYS) h.splice(0, h.length - HISTORY_DAYS);
    }
    return { id: p.id, name: p.name, cat: p.cat, brand: p.brand ?? '', spec: p.spec ?? '', q: p.q ?? p.name,
             msrp: p.msrp ?? null, stats, trend: h.slice(-TREND_DAYS), offers };
  });

  const tracked = out.flatMap(p => p.offers).filter(o => !o.linkOnly);
  const summary = { products: out.length, withMedian: out.filter(p => p.stats).length,
                    links: tracked.length, ok: tracked.filter(o => o.ok).length };
  const publicStores = Object.fromEntries(Object.entries(stores).map(([id, s]) =>
    [id, { name: s.name, type: s.type ?? '', home: s.home, search: s.search ?? null, auto: s.scrape !== false }]));

  await writeJSON('prices.json', { updatedAt: NOW, schedule: SCHEDULE, durationSec: Math.round((Date.now() - t0) / 1000),
                                   summary, stores: publicStores, products: out });
  await writeJSON('history.json', history, false);
  console.log(`\n✔ เสร็จ ${bkkTime(new Date(NOW))} · ดึงสำเร็จ ${summary.ok}/${summary.links} ลิงก์ · มีราคากลาง ${summary.withMedian}/${summary.products} สินค้า`);

  // ตารางสรุปในหน้า GitHub Actions (ดูว่าร้านไหนดึงไม่ได้)
  if (process.env.GITHUB_STEP_SUMMARY) {
    const cell = s => String(s ?? '').replace(/\|/g, '/');
    const rows = out.flatMap(p => p.offers.filter(o => !o.linkOnly).map(o =>
      `| ${cell(p.name)} | ${cell(stores[o.store].name)} | ${o.price != null ? baht(o.price) : '–'} | ${o.ok ? '✅ ' + o.method : '❌ ' + cell(o.error)} |`));
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      `### อัปเดตราคา ${bkkTime(new Date(NOW))}`, `ดึงสำเร็จ ${summary.ok}/${summary.links} ลิงก์`, '',
      '| สินค้า | ร้าน | ราคา | ผล |', '|---|---|---|---|', ...rows, ''].join('\n'));
  }
}

// ---------- โหมดทดสอบลิงก์เดียว ----------
async function testUrl(url, sid) {
  if (!url) return console.log('วิธีใช้: npm run test-url -- <ลิงก์สินค้า> [รหัสร้าน]');
  const stores = await readJSON('stores.json');
  const host = new URL(url).hostname.replace(/^www\./, '');
  sid ??= Object.keys(stores).find(id => {
    const h = new URL(stores[id].home).hostname.replace(/^www\./, '');
    return host === h || host.endsWith('.' + h);
  });
  const store = { ...(stores[sid] ?? {}), scrape: true };
  console.log(`ร้าน: ${store.name ?? 'ไม่อยู่ใน stores.json (ใช้ค่ามาตรฐาน)'}`);
  try {
    const { html } = await fetchHTML(url);
    const $ = cheerio.load(html);
    console.log('ผลแต่ละวิธี (ดึงหน้าเว็บตรง):', { css: fromCss($, store), jsonLd: fromJsonLd($), meta: fromMeta($), guess: guessPrice($) });
  } catch (e) { console.log('ดึงหน้าเว็บตรงไม่ได้:', e.message); }
  console.log('ผลที่บอทจะใช้จริง:', await scrapeOne({ must: [] }, sid ?? '?', store, url));
  await closeBrowser();
}

// ---------- เริ่มทำงาน ----------
const [mode, ...args] = process.argv.slice(2);
if (mode === '--test') await testUrl(...args);
else await main();
