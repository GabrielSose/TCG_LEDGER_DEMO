// Run by .github/workflows/daily-prices.yml. See that file for when and why.
import { readFile } from 'node:fs/promises';

const TCGCSV = 'https://tcgcsv.com/tcgplayer/68'; // 68 = One Piece Card Game
const HEADERS = { 'User-Agent': 'TCG-Ledger/1.2.0' }; // tcgcsv asks every program to give its name
const TEST_ONLY = process.env.TEST_ONLY === 'true';
const PRICE_KEY = (process.env.PRICE_KEY || '').trim();

const sleep = ms => new Promise(done => setTimeout(done, ms));

// Retries brief outages. A refusal (4xx) is final: asking again wouldn't be welcome.
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    let problem;
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      const text = await res.text();
      if (res.ok) return text;
      problem = new Error(`${url} answered ${res.status}: ${text.slice(0, 200)}`);
      if (res.status < 500) attempt = 3;
    } catch (err) {
      problem = err;
    }
    if (attempt >= 3) throw problem;
    await sleep(5000 * attempt);
  }
}

async function results(url) {
  const list = JSON.parse(await download(url)).results;
  if (!Array.isArray(list)) throw new Error(`${url} did not contain a list.`);
  return list;
}

// The sheet's link is read from index.html, so it only has to be changed in one place.
const page = await readFile('index.html', 'utf8');
const apiUrl = (page.match(/const API_URL = '(https:\/\/script\.google\.com\/[^']+)'/) || [])[1];
if (!apiUrl) throw new Error('Could not find API_URL in index.html.');

const stamp = (await download('https://tcgcsv.com/last-updated.txt')).trim();
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(stamp)) throw new Error(`Not a date: ${stamp.slice(0, 200)}`);
console.log(`Newest prices: ${stamp}`);

const status = await (await fetch(`${apiUrl}?action=status`)).json();
console.log(`Sheet has:     ${status.catalogUpdatedAt || 'nothing yet'}`);

if (!TEST_ONLY && status.catalogUpdatedAt === stamp) {
  console.log('Already up to date.');
} else {
  if (!TEST_ONLY && !PRICE_KEY) throw new Error('The PRICE_KEY secret is missing (Settings > Secrets and variables > Actions).');

  const groups = await results(`${TCGCSV}/groups`);
  const products = [];
  for (const g of groups) {
    const cards = await results(`${TCGCSV}/${g.groupId}/products`);
    const prices = await results(`${TCGCSV}/${g.groupId}/prices`);
    const market = {};
    for (const p of prices) {
      if (p.marketPrice != null && market[p.productId] === undefined) market[p.productId] = p.marketPrice;
    }
    for (const c of cards) {
      const ext = Object.fromEntries((c.extendedData || []).map(d => [d.name, d.value]));
      products.push([
        String(c.productId), String(c.name || ''), String(ext.Number || ''), String(ext.Rarity || ''),
        String(g.groupId), market[c.productId] ?? ''
      ]);
    }
    await sleep(100); // go easy on a free service
  }
  const priced = products.filter(r => r[5] !== '').length;
  console.log(`Downloaded ${products.length} products from ${groups.length} sets, ${priced} with a market price.`);
  if (products.length < 1000 || priced < 1000) throw new Error('The download looks incomplete. Nothing was sent.');

  if (TEST_ONLY) {
    console.log('Test only: nothing was sent to the sheet.');
  } else {
    const sets = groups.map(g => [
      String(g.groupId), String(g.name || ''), String(g.abbreviation || ''), String(g.publishedOn || '').slice(0, 10)
    ]);
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'importCatalog', priceKey: PRICE_KEY, stamp, sets, products })
    });
    const text = await res.text();
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new Error(`The sheet answered ${res.status} with something unreadable.`);
    }
    if (!answer.ok) throw new Error(`The sheet said: ${answer.error}`);
    console.log(`Sheet updated to ${answer.catalogUpdatedAt}.`);
  }
}
