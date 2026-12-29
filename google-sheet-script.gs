/**
 * Grand Ledger: Google Sheets backend
 *
 * Tabs it keeps (created automatically):
 *   Items         one row per card/box: id, portfolio, name, code, notes, productId, manualPrice
 *   Transactions  one row per purchase or sale: id, itemId, type (buy/sell), qty, price (each), date
 *   Portfolios    the list of portfolio names
 *   Catalog, CatalogSets   every One Piece product on TCGplayer with its market price,
 *                 sent once a day by GitHub from tcgcsv.com (a free daily copy of TCGplayer's prices)
 *   PriceHistory  one market price per day for each product your items are linked to;
 *                 the site's Market Value chart is drawn from it
 * An older "Cards" tab (one row per copy) is converted by the site the first time it loads,
 * then renamed to "Old Cards (backup)". Nothing in it is deleted.
 *
 * ONE-TIME SETUP (about 5 minutes)
 *  1. Create a new Google Sheet (type sheets.new in the address bar). Name it "TCG Ledger".
 *  2. In the sheet: Extensions > Apps Script. Delete the code that's there,
 *     paste this whole file in, and click Save (the disk icon).
 *  3. Click Deploy > New deployment. Click the gear next to "Select type" and pick "Web app".
 *       Execute as:      Me
 *       Who has access:  Anyone
 *     Click Deploy, then Authorize access and pick your Google account.
 *     If Google says the app isn't verified: Advanced > Go to (project name) > Allow.
 *  4. Copy the "Web app" URL (it ends in /exec) and paste it into API_URL near the
 *     top of the <script> in index.html.
 *  5. For prices: Project Settings (gear) > Script Properties > add PRICE_KEY with a long made-up key,
 *     then save the same key on GitHub: Settings > Secrets and variables > Actions > PRICE_KEY.
 *
 * CHANGING THIS SCRIPT LATER
 *  Paste the new code, Save, then Deploy > Manage deployments > pencil icon >
 *  Version: New version > Deploy. The URL stays the same.
 */

const ITEMS_SHEET = 'Items';
const TX_SHEET = 'Transactions';
const PORTFOLIOS_SHEET = 'Portfolios';
const LEGACY_SHEET = 'Cards';
const LEGACY_BACKUP_NAME = 'Old Cards (backup)';
const ITEM_HEADERS = ['id', 'portfolio', 'name', 'code', 'notes', 'productId', 'manualPrice'];
const TX_HEADERS = ['id', 'itemId', 'type', 'qty', 'price', 'date'];
const PORTFOLIO_HEADERS = ['name'];
const DEFAULT_PORTFOLIO = 'Main';
const MAX_NAME = 40;

/* ---------- Passcode ----------
 * Set it in Apps Script: Project Settings (gear icon) > Script Properties > Add script property,
 * name PASSCODE, value your passcode. With no PASSCODE set, the sheet is open to anyone with the link.
 * Your cards are only sent to, and changed by, someone who sends the right passcode.
 * The TCGplayer card list stays open: it's public data. */

function passcodeOn_() {
  return !!PropertiesService.getScriptProperties().getProperty('PASSCODE');
}

function checkKey_(key) {
  const pass = PropertiesService.getScriptProperties().getProperty('PASSCODE');
  if (!pass) return true;
  return String(key === null || key === undefined ? '' : key).trim() === String(pass).trim();
}

function lockedResponse_() {
  return respond_({ ok: false, locked: true, error: 'Wrong or missing passcode.' });
}

function stateResponse_() {
  const state = readState_();
  if (!state.items.length) {
    const legacy = readLegacyCards_();
    if (legacy.length) state.legacyCards = legacy;
  }
  attachPrices_(state);
  attachPriceHistory_(state);
  return respond_(state);
}

function doGet(e) {
  try {
    const action = e && e.parameter ? e.parameter.action : '';
    if (action === 'catalog') {
      return respond_(readCatalog_());
    }
    if (action === 'status') {
      return respond_({
        ok: true,
        passcodeOn: passcodeOn_(),
        catalogUpdatedAt: PropertiesService.getScriptProperties().getProperty('catalogUpdatedAt') || '',
        priceError: PropertiesService.getScriptProperties().getProperty('priceError') || ''
      });
    }
    // Your cards are only read with a passcode, which the site sends by POST (never in the address).
    if (passcodeOn_()) return lockedResponse_();
    return stateResponse_();
  } catch (err) {
    return respond_({ ok: false, error: errorText_(err) });
  }
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return respond_({ ok: false, error: 'That request could not be read.' });
  }
  if (body.action === 'importCatalog') {
    try {
      return respond_(importCatalog_(body));
    } catch (err) {
      return respond_({ ok: false, error: errorText_(err) });
    }
  }
  if (!checkKey_(body.key)) return lockedResponse_();
  if (body.action === 'getState') {
    try {
      return stateResponse_();
    } catch (err) {
      return respond_({ ok: false, error: errorText_(err) });
    }
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    return respond_({ ok: false, error: 'The sheet is busy. Try again in a moment.' });
  }
  try {
    const state = readState_();
    applyAction_(state, body);
    finalize_(state);
    writeState_(state);
    if (body.archiveLegacy) archiveLegacy_();
    attachPrices_(state);
    attachPriceHistory_(state);
    return respond_(state);
  } catch (err) {
    return respond_({ ok: false, error: errorText_(err) });
  } finally {
    lock.releaseLock();
  }
}

function applyAction_(state, body) {
  const action = String(body.action || '');

  if (action === 'upsertItems') {
    (body.items || []).forEach(raw => {
      const item = cleanItem_(raw);
      const i = state.items.findIndex(x => x.id === item.id);
      if (i >= 0) state.items[i] = item;
      else state.items.push(item);
    });
  } else if (action === 'deleteItems') {
    const ids = new Set((body.ids || []).map(String));
    state.items = state.items.filter(x => !ids.has(x.id));
  } else if (action === 'addPortfolio') {
    addPortfolio_(state, body.name);
  } else if (action === 'renamePortfolio') {
    const from = findPortfolio_(state, body.from);
    const to = cleanName_(body.to);
    if (!from) throw new Error('Portfolio not found: ' + body.from);
    if (!to) throw new Error('The new portfolio name is empty.');
    const clash = findPortfolio_(state, to);
    if (clash && clash !== from) throw new Error('A portfolio named "' + to + '" already exists.');
    state.portfolios = state.portfolios.map(p => (p === from ? to : p));
    state.items.forEach(x => {
      if (x.portfolio === from) x.portfolio = to;
    });
  } else if (action === 'deletePortfolio') {
    const name = findPortfolio_(state, body.name);
    if (name) {
      state.portfolios = state.portfolios.filter(p => p !== name);
      state.items = state.items.filter(x => x.portfolio !== name);
    }
  } else if (action === 'replacePortfolio') {
    const name = addPortfolio_(state, body.name);
    const incoming = (body.items || []).map(raw => Object.assign(cleanItem_(raw), { portfolio: name }));
    state.items = state.items.filter(x => x.portfolio !== name).concat(incoming);
  } else if (action === 'replaceAll') {
    state.portfolios = [];
    (body.portfolios || []).forEach(n => {
      if (cleanName_(n)) addPortfolio_(state, n);
    });
    state.items = (body.items || []).map(cleanItem_);
  } else {
    throw new Error('Unknown action: ' + action + '. If you just updated the site, update this script too.');
  }
}

// Every item must point at a listed portfolio, and there is always at least one portfolio.
function finalize_(state) {
  state.items.forEach(x => {
    x.portfolio = findPortfolio_(state, x.portfolio) || addPortfolio_(state, x.portfolio);
  });
  if (state.portfolios.length === 0) state.portfolios.push(DEFAULT_PORTFOLIO);
}

function cleanName_(raw) {
  return String(raw === null || raw === undefined ? '' : raw).trim().slice(0, MAX_NAME);
}

function findPortfolio_(state, raw) {
  const wanted = cleanName_(raw).toLowerCase();
  if (!wanted) return null;
  return state.portfolios.find(p => p.toLowerCase() === wanted) || null;
}

function addPortfolio_(state, raw) {
  const name = cleanName_(raw) || DEFAULT_PORTFOLIO;
  const existing = findPortfolio_(state, name);
  if (existing) return existing;
  state.portfolios.push(name);
  return name;
}

function cleanDate_(value) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  }
  const s = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
}

function cleanTx_(raw) {
  raw = raw || {};
  return {
    id: String(raw.id || Utilities.getUuid()),
    qty: Math.max(1, Math.round(Number(raw.qty) || 1)),
    price: Math.max(0, Number(raw.price) || 0),
    date: cleanDate_(raw.date)
  };
}

function cleanItem_(raw) {
  raw = raw || {};
  let manual = raw.manualPrice;
  if (manual === null || manual === undefined || manual === '') {
    manual = '';
  } else {
    manual = Number(manual);
    if (!isFinite(manual) || manual < 0) manual = '';
  }
  return {
    id: String(raw.id || Utilities.getUuid()),
    portfolio: cleanName_(raw.portfolio) || DEFAULT_PORTFOLIO,
    name: String(raw.name || '').trim(),
    code: String(raw.code || '').trim().toUpperCase(),
    notes: String(raw.notes || ''),
    productId: String(raw.productId || '').replace(/\D/g, ''),
    manualPrice: manual,
    purchases: (raw.purchases || []).map(cleanTx_),
    sales: (raw.sales || []).map(cleanTx_)
  };
}

function readState_() {
  const state = { ok: true, portfolios: [], items: [] };
  readRows_(sheet_(PORTFOLIOS_SHEET, PORTFOLIO_HEADERS)).forEach(r => {
    if (cleanName_(r.name)) addPortfolio_(state, r.name);
  });

  const byId = {};
  readRows_(sheet_(ITEMS_SHEET, ITEM_HEADERS)).forEach(r => {
    if (!r.name && !r.code) return;
    const item = cleanItem_(Object.assign({}, r, { id: r.id || 'row-' + r._row }));
    byId[item.id] = item;
    state.items.push(item);
  });

  readRows_(sheet_(TX_SHEET, TX_HEADERS)).forEach(r => {
    const item = byId[String(r.itemId)];
    if (!item) return;
    const tx = cleanTx_(Object.assign({}, r, { id: r.id || 'tx-row-' + r._row }));
    if (String(r.type).toLowerCase() === 'sell') item.sales.push(tx);
    else item.purchases.push(tx);
  });

  finalize_(state);
  return state;
}

function writeState_(state) {
  writeTable_(
    sheet_(ITEMS_SHEET, ITEM_HEADERS),
    ITEM_HEADERS,
    state.items.map(x => ITEM_HEADERS.map(h => x[h])),
    { manualPrice: '0.00' }
  );
  const txRows = [];
  state.items.forEach(x => {
    x.purchases.forEach(t => txRows.push([t.id, x.id, 'buy', t.qty, t.price, t.date]));
    x.sales.forEach(t => txRows.push([t.id, x.id, 'sell', t.qty, t.price, t.date]));
  });
  writeTable_(sheet_(TX_SHEET, TX_HEADERS), TX_HEADERS, txRows, { qty: '0', price: '0.00' });
  writeTable_(
    sheet_(PORTFOLIOS_SHEET, PORTFOLIO_HEADERS),
    PORTFOLIO_HEADERS,
    state.portfolios.map(p => [p]),
    {}
  );
}

// The old one-row-per-copy tab, returned to the site so it can convert it.
function readLegacyCards_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LEGACY_SHEET);
  if (!sh) return [];
  return readRows_(sh)
    .map(r => {
      delete r._row;
      return r;
    })
    .filter(r => r.name || r.code);
}

function archiveLegacy_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(LEGACY_SHEET);
  if (sh && !ss.getSheetByName(LEGACY_BACKUP_NAME)) sh.setName(LEGACY_BACKUP_NAME);
}

/* ---------- TCGplayer catalog & prices (from tcgcsv.com, updated daily ~20:00 UTC) ---------- */

const CATALOG_SHEET = 'Catalog';
const SETS_SHEET = 'CatalogSets';
const HISTORY_SHEET = 'PriceHistory';
const CATALOG_HEADERS = ['productId', 'name', 'number', 'rarity', 'groupId', 'market'];
const SETS_HEADERS = ['groupId', 'name', 'abbreviation', 'publishedOn'];
const HISTORY_HEADERS = ['date', 'productId', 'market'];

/* ---------- Receiving prices ----------
 * GitHub downloads the prices every evening (.github/workflows/daily-prices.yml) and sends them here.
 * This script used to download them itself, but tcgcsv.com kept refusing Google's requests.
 * The job proves itself with its own key: Script Properties > PRICE_KEY, the same value as the
 * PRICE_KEY secret on GitHub. That key can only update prices. It can't read or change your cards. */

// A real tcgcsv stamp looks like 2026-12-14T20:06:31+0000.
function isStamp_(text) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(text || ''));
}

function importCatalog_(body) {
  const props = PropertiesService.getScriptProperties();
  const want = String(props.getProperty('PRICE_KEY') || '').trim();
  if (!want) throw new Error('PRICE_KEY is not set in Script Properties.');
  if (String(body.priceKey || '').trim() !== want) throw new Error('Wrong price key.');

  const stamp = String(body.stamp || '');
  const products = body.products;
  const sets = body.sets;
  if (!isStamp_(stamp)) throw new Error('The prices came without a real date.');
  // A partial list would wipe out good prices, so keep the previous one instead.
  if (!Array.isArray(products) || products.length < 1000 || products.some(r => !Array.isArray(r) || r.length !== CATALOG_HEADERS.length)) {
    throw new Error('The price list looked incomplete. Keeping the previous one.');
  }
  if (!Array.isArray(sets) || !sets.length || sets.some(r => !Array.isArray(r) || r.length !== SETS_HEADERS.length)) {
    throw new Error('The set list looked incomplete. Keeping the previous one.');
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(120000)) throw new Error('The sheet is busy. Try again in a moment.');
  try {
    writeTable_(sheet_(CATALOG_SHEET, CATALOG_HEADERS), CATALOG_HEADERS, products, { market: '0.00' });
    writeTable_(sheet_(SETS_SHEET, SETS_HEADERS), SETS_HEADERS, sets, {});
    recordHistory_(stamp, products);
    props.setProperty('catalogUpdatedAt', stamp);
    props.deleteProperty('priceError');
  } finally {
    lock.releaseLock();
  }
  return { ok: true, catalogUpdatedAt: stamp };
}

// One price per linked product per day, for the site's Market Value chart.
function recordHistory_(stamp, rows) {
  if (!isStamp_(stamp)) return;
  const day = String(stamp).slice(0, 10);
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('historyDay') === day) return;
  const linked = new Set(readRows_(sheet_(ITEMS_SHEET, ITEM_HEADERS)).map(r => String(r.productId || '')).filter(Boolean));
  if (!linked.size) return;
  const out = rows.filter(r => linked.has(String(r[0])) && r[5] !== '').map(r => [day, String(r[0]), r[5]]);
  if (out.length) {
    const sh = sheet_(HISTORY_SHEET, HISTORY_HEADERS);
    const startRow = sh.getLastRow() + 1;
    sh.getRange(startRow, 1, out.length, 2).setNumberFormat('@');
    sh.getRange(startRow, 3, out.length, 1).setNumberFormat('0.00');
    sh.getRange(startRow, 1, out.length, 3).setValues(out);
  }
  props.setProperty('historyDay', day);
}

function readSets_() {
  const sets = {};
  readRows_(sheet_(SETS_SHEET, SETS_HEADERS)).forEach(r => {
    sets[String(r.groupId)] = [String(r.name || ''), String(r.abbreviation || '')];
  });
  return sets;
}

// The whole card list, for the site's search box. Rows: [productId, name, number, rarity, groupId, market]
function readCatalog_() {
  const sh = sheet_(CATALOG_SHEET, CATALOG_HEADERS);
  const values = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, CATALOG_HEADERS.length).getValues() : [];
  return {
    ok: true,
    updatedAt: PropertiesService.getScriptProperties().getProperty('catalogUpdatedAt') || '',
    sets: readSets_(),
    products: values.map(r => [String(r[0]), String(r[1]), String(r[2]), String(r[3]), String(r[4]), r[5] === '' ? null : Number(r[5])])
  };
}

// Today's price and details for each product the items are linked to.
function attachPrices_(state) {
  state.catalogUpdatedAt = PropertiesService.getScriptProperties().getProperty('catalogUpdatedAt') || '';
  state.catalogStale = false;
  state.products = {};
  const wanted = new Set(state.items.map(x => x.productId).filter(Boolean));
  if (!wanted.size) return;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CATALOG_SHEET);
  if (!sh || sh.getLastRow() < 2) return;
  const sets = readSets_();
  sh.getRange(2, 1, sh.getLastRow() - 1, CATALOG_HEADERS.length).getValues().forEach(r => {
    const id = String(r[0]);
    if (!wanted.has(id)) return;
    const set = sets[String(r[4])] || ['', ''];
    state.products[id] = { name: String(r[1]), number: String(r[2]), rarity: String(r[3]), set: set[0], setCode: set[1], market: r[5] === '' ? null : Number(r[5]) };
  });
}

// Every recorded day's price for each linked product, oldest first: { productId: [{date, market}] }.
function attachPriceHistory_(state) {
  state.priceHistory = {};
  const wanted = new Set(state.items.map(x => x.productId).filter(Boolean));
  if (!wanted.size) return;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(HISTORY_SHEET);
  if (!sh || sh.getLastRow() < 2) return;
  const rows = readRows_(sh);
  rows.forEach(r => {
    const pid = String(r.productId || '');
    const day = cleanDate_(r.date);
    const market = r.market === '' || r.market === null || r.market === undefined ? null : Number(r.market);
    if (!wanted.has(pid) || !day || market === null || !isFinite(market)) return;
    if (!state.priceHistory[pid]) state.priceHistory[pid] = [];
    state.priceHistory[pid].push({ date: day, market: market });
  });
  Object.keys(state.priceHistory).forEach(pid => {
    state.priceHistory[pid].sort((a, b) => a.date.localeCompare(b.date));
  });
}

function sheet_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function readRows_(sh) {
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0].map(h => String(h).trim());
  return values.slice(1).map((row, i) => {
    const obj = { _row: i + 2 };
    headers.forEach((h, j) => {
      if (!h) return;
      obj[h] = row[j] instanceof Date ? cleanDate_(row[j]) : row[j];
    });
    return obj;
  });
}

// formats: { header: numberFormat }. Every other column is plain text, so Sheets
// doesn't turn dates and codes into something else.
function writeTable_(sh, headers, rows, formats) {
  sh.clearContents();
  const all = [headers].concat(rows);
  sh.getRange(1, 1, all.length, headers.length).setNumberFormat('@');
  Object.keys(formats).forEach(h => {
    sh.getRange(1, headers.indexOf(h) + 1, all.length, 1).setNumberFormat(formats[h]);
  });
  sh.getRange(1, 1, all.length, headers.length).setValues(all);
  sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  sh.setFrozenRows(1);
}

// The old evening timer still calls this. GitHub delivers the prices now, so it just switches itself off.
function setupPrices() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'setupPrices')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function respond_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function errorText_(err) {
  return String(err && err.message ? err.message : err);
}
