const statusNode = document.querySelector('#status');
const runButton = document.querySelector('#run');
const loadLatestButton = document.querySelector('#load-latest');
const symbolInput = document.querySelector('#symbol');
const startDateInput = document.querySelector('#start-date');
const endDateInput = document.querySelector('#end-date');
const datalist = document.querySelector('#symbols');
const showSignals = document.querySelector('#show-signals');
const showRemoved = document.querySelector('#show-removed');
const showNumbers = document.querySelector('#show-numbers');
const chartNode = document.querySelector('#chart');

let pyodide;
let manifest;
let chart;
let resizeObserver;
let currentResult;
let currentFullResult;
let currentCalculationKey;
const onlinePayloads = new Map();
const nameLookupCache = new Map();
const failedOnlineInputs = new Set();
const datalistKeys = new Set();
let jsonpSequence = 0;

const EASTMONEY_MARKETS = ['105', '106', '107'];
const EASTMONEY_URL = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
const EASTMONEY_SUGGEST_URL = 'https://searchapi.eastmoney.com/api/suggest/get';
const EASTMONEY_SUGGEST_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8';
const SINA_URL = 'https://stock.finance.sina.com.cn/usstock/api/jsonp.php';
const SINA_CN_URL = 'https://quotes.sina.cn/cn/api/jsonp_v2.php';
const IFZQ_HK_URL = 'https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get';
const SMARTBOX_URL = 'https://smartbox.gtimg.cn/s3/';
const MARKET_CACHE_PREFIX = 's1demo:eastmoney-market:';
const KLINE_ROWS = 351;

// 4-5 digit inputs are Hong Kong codes; 6-digit inputs are mapped by exchange
// code ranges. BJ shares now use 92xxxx (formerly 43/83/87/88xxxx).
const CN_SUFFIX_KINDS = { SH: 'sh', SZ: 'sz', BJ: 'bj', HK: 'hk' };
const BJ_CODE_RE = /^(43|83|87|88|92)\d{4}$/;
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const SAMPLE_CN_SYMBOLS = [
  { kind: 'sh', code: '600519', name: '贵州茅台' },
  { kind: 'sz', code: '000001', name: '平安银行' },
  { kind: 'sz', code: '300750', name: '宁德时代' },
  { kind: 'sh', code: '513130', name: '恒生科技ETF华泰柏瑞' },
  { kind: 'sh', code: '510300', name: '沪深300ETF' },
  { kind: 'bj', code: '920002', name: '万达轴承' },
  { kind: 'hk', code: '00700', name: '腾讯控股' },
  { kind: 'hk', code: '09988', name: '阿里巴巴-W' },
];

function setStatus(message, error = false) {
  statusNode.textContent = message;
  statusNode.classList.toggle('error', error);
}

function shardFor(symbol) {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(symbol)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return ((crc ^ 0xffffffff) >>> 0) % manifest.shards;
}

function requestJsonp(request, timeoutMs = 12000, charset = 'gbk') {
  return new Promise((resolve, reject) => {
    const callbackName = `__s1demo_jsonp_${Date.now()}_${jsonpSequence += 1}`;
    const usesCallbackPath = typeof request === 'function';
    const url = usesCallbackPath ? request(callbackName) : request;
    if (!usesCallbackPath) url.searchParams.set('cb', callbackName);
    url.searchParams.set('_', String(Date.now()));
    const script = document.createElement('script');
    let settled = false;
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('在线行情请求超时'));
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      script.remove();
      delete window[callbackName];
    }

    window[callbackName] = payload => {
      cleanup();
      resolve(payload);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error('在线行情接口连接失败'));
    };
    script.src = url.toString();
    script.referrerPolicy = 'no-referrer-when-downgrade';
    script.charset = charset;
    document.head.append(script);
  });
}

// Some endpoints answer with `name = data;` (a global variable assignment)
// instead of a callback invocation. An accessor property captures the value
// at assignment time, which keeps those JSONP-style endpoints usable from a
// script tag without any CORS headers.
function requestJsonpVar(url, varName, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let settled = false;
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('在线行情请求超时'));
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      delete window[varName];
      script.remove();
    }

    Object.defineProperty(window, varName, {
      configurable: true,
      set(value) {
        cleanup();
        resolve(value);
      },
      get() {
        return undefined;
      },
    });
    script.onerror = () => {
      cleanup();
      reject(new Error('在线行情接口连接失败'));
    };
    script.src = url.toString();
    script.referrerPolicy = 'no-referrer-when-downgrade';
    script.charset = 'gbk';
    document.head.append(script);
  });
}

function normalizeProviderSymbol(symbol) {
  return symbol.replaceAll('_', '.');
}

function parseCodeInput(raw) {
  const match = /^(\d{3,6})(?:\.(SH|SZ|BJ|HK))?$/.exec(raw);
  if (!match) return null;
  const [, digits, suffix] = match;
  if (suffix) return { code: digits, kind: CN_SUFFIX_KINDS[suffix] };
  if (digits.length <= 5) return { code: digits.padStart(5, '0'), kind: 'hk' };
  if (BJ_CODE_RE.test(digits)) return { code: digits, kind: 'bj' };
  if (/^[569]/.test(digits)) return { code: digits, kind: 'sh' };
  if (/^[023]/.test(digits)) return { code: digits, kind: 'sz' };
  if (/^11\d{4}$/.test(digits)) return { code: digits, kind: 'sh' };
  if (/^1[2568]\d{4}$/.test(digits)) return { code: digits, kind: 'sz' };
  return null;
}

function canonicalCnKey(kind, code) {
  const padded = kind === 'hk' ? code.padStart(5, '0') : code;
  return `${padded}.${kind.toUpperCase()}`;
}

function secidFor(kind, code) {
  if (kind === 'sh') return `1.${code}`;
  if (kind === 'sz' || kind === 'bj') return `0.${code}`;
  if (kind === 'hk') return `116.${code.padStart(5, '0')}`;
  return null;
}

function kindFromQuoteID(quoteid) {
  const [market, code] = String(quoteid).split('.');
  if (market === '1') return 'sh';
  if (market === '116') return 'hk';
  if (market === '0') return BJ_CODE_RE.test(code) ? 'bj' : 'sz';
  return 'us';
}

function parseEastmoneyPayload(response, symbol, market) {
  const data = response?.data;
  const klines = data?.klines;
  if (!Array.isArray(klines) || klines.length < 20) return null;

  const rows = klines.map(value => String(value).split(','));
  const parsed = rows.map(columns => ({
    date: columns[0],
    open: Number(columns[1]),
    close: Number(columns[2]),
    high: Number(columns[3]),
    low: Number(columns[4]),
    volume: Number(columns[5]),
    amount: Number(columns[6]),
    turnoverRate: Number(columns[10]),
  })).filter(row => (
    /^\d{4}-\d{2}-\d{2}$/.test(row.date)
    && [row.open, row.close, row.high, row.low, row.volume].every(Number.isFinite)
  )).sort((left, right) => left.date.localeCompare(right.date));
  if (parsed.length < 20) return null;

  const firstDate = new Date(`${parsed[0].date}T00:00:00Z`);
  const dayOffsets = parsed.map(row => (
    Math.round((new Date(`${row.date}T00:00:00Z`) - firstDate) / 86400000)
  ));
  return {
    payload: {
      s: parsed[0].date,
      d: dayOffsets,
      o: parsed.map(row => row.open),
      h: parsed.map(row => row.high),
      l: parsed.map(row => row.low),
      c: parsed.map(row => row.close),
      v: parsed.map(row => Math.max(0, Math.round(row.volume))),
      a: parsed.map(row => (Number.isFinite(row.amount) ? row.amount : 0)),
      t: parsed.map(row => (Number.isFinite(row.turnoverRate) ? row.turnoverRate : 0)),
    },
    market,
    name: data.name || symbol,
    latest: parsed.at(-1).date,
    source: 'eastmoney',
    sourceLabel: '东方财富在线行情',
    missingTurnoverRows: 0,
  };
}

function parseSinaPayload(rows, symbol) {
  if (!Array.isArray(rows) || rows.length < 20) return null;
  const parsed = rows.map(row => ({
    date: String(row.d || ''),
    open: Number(row.o),
    close: Number(row.c),
    high: Number(row.h),
    low: Number(row.l),
    volume: Number(row.v),
    amount: Number(row.a),
  })).filter(row => (
    /^\d{4}-\d{2}-\d{2}$/.test(row.date)
    && [row.open, row.close, row.high, row.low, row.volume].every(Number.isFinite)
  )).sort((left, right) => left.date.localeCompare(right.date)).slice(-KLINE_ROWS);
  if (parsed.length < 20) return null;

  const firstDate = new Date(`${parsed[0].date}T00:00:00Z`);
  return {
    payload: {
      s: parsed[0].date,
      d: parsed.map(row => (
        Math.round((new Date(`${row.date}T00:00:00Z`) - firstDate) / 86400000)
      )),
      o: parsed.map(row => row.open),
      h: parsed.map(row => row.high),
      l: parsed.map(row => row.low),
      c: parsed.map(row => row.close),
      v: parsed.map(row => Math.max(0, Math.round(row.volume))),
      a: parsed.map(row => (Number.isFinite(row.amount) ? row.amount : 0)),
      t: parsed.map(() => 0),
    },
    market: '',
    name: symbol,
    latest: parsed.at(-1).date,
    source: 'sina',
    sourceLabel: '新浪在线行情',
    missingTurnoverRows: parsed.length,
  };
}

function buildEastmoneyKlineUrl(secid) {
  const url = new URL(EASTMONEY_URL);
  url.searchParams.set('secid', secid);
  url.searchParams.set('klt', '101');
  url.searchParams.set('fqt', '0');
  url.searchParams.set('lmt', String(KLINE_ROWS));
  url.searchParams.set('end', '20500101');
  url.searchParams.set('fields1', 'f1,f2,f3,f4,f5,f6');
  url.searchParams.set('fields2', 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61');
  return url;
}

async function fetchEastmoneyKline(secid, displaySymbol, attempts = 2) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await new Promise(resolve => window.setTimeout(resolve, 900));
    try {
      const response = await requestJsonp(buildEastmoneyKlineUrl(secid), 12000, 'utf-8');
      const result = parseEastmoneyPayload(response, displaySymbol || secid, secid);
      if (result) return result;
      lastError = new Error(`在线行情没有找到 ${displaySymbol || secid}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function fetchEastmoneyMarket(symbol, market) {
  return fetchEastmoneyKline(
    `${market}.${normalizeProviderSymbol(symbol)}`,
    symbol,
    1,
  );
}

async function fetchSinaSymbol(symbol) {
  const response = await requestJsonp(callbackName => (
    new URL(`${SINA_URL}/${callbackName}/US_MinKService.getDailyK?symbol=${encodeURIComponent(normalizeProviderSymbol(symbol))}`)
  ));
  const result = parseSinaPayload(response, symbol);
  if (!result) throw new Error(`新浪在线行情没有找到 ${symbol}`);
  return result;
}

// A股备源：新浪日K（JSONP 回调名在路径中），只有 OHLCV，没有成交额和换手率。
async function fetchSinaCnKline(kind, code) {
  const symbol = `${kind}${code}`;
  const rows = await requestJsonp(callbackName => new URL(
    `${SINA_CN_URL}/${encodeURIComponent(callbackName)}/CN_MarketDataService.getKLineData`
    + `?symbol=${symbol}&scale=240&ma=no&datalen=${KLINE_ROWS}`
  ));
  if (!Array.isArray(rows) || rows.length < 20) return null;
  const parsed = rows.map(row => ({
    date: String(row.day || ''),
    open: Number(row.open),
    close: Number(row.close),
    high: Number(row.high),
    low: Number(row.low),
    volume: Number(row.volume),
  })).filter(row => (
    /^\d{4}-\d{2}-\d{2}$/.test(row.date)
    && [row.open, row.close, row.high, row.low, row.volume].every(Number.isFinite)
  )).sort((left, right) => left.date.localeCompare(right.date)).slice(-KLINE_ROWS);
  if (parsed.length < 20) return null;

  const firstDate = new Date(`${parsed[0].date}T00:00:00Z`);
  return {
    payload: {
      s: parsed[0].date,
      d: parsed.map(row => (
        Math.round((new Date(`${row.date}T00:00:00Z`) - firstDate) / 86400000)
      )),
      o: parsed.map(row => row.open),
      h: parsed.map(row => row.high),
      l: parsed.map(row => row.low),
      c: parsed.map(row => row.close),
      v: parsed.map(row => Math.max(0, Math.round(row.volume))),
      a: parsed.map(() => 0),
      t: parsed.map(() => 0),
    },
    market: symbol,
    name: '',
    latest: parsed.at(-1).date,
    source: 'sina-cn',
    sourceLabel: '新浪在线行情',
    missingTurnoverRows: parsed.length,
  };
}

// 港股备源：腾讯 ifzq 日K。返回行格式为 [date, open, close, high, low,
// volume, 分红信息, 换手率, 成交额(万元)]，且只有前复权数据。
async function fetchIfzqHkKline(code) {
  const padded = code.padStart(5, '0');
  const varName = `__s1demo_ifzq_${jsonpSequence += 1}`;
  const url = new URL(IFZQ_HK_URL);
  url.searchParams.set('_var', varName);
  url.searchParams.set('param', `hk${padded},day,,,${KLINE_ROWS},qfq`);
  const response = await requestJsonpVar(url, varName);
  const block = response?.data?.[`hk${padded}`] || {};
  const rows = Array.isArray(block.day) && block.day.length ? block.day : block.qfqday;
  if (!Array.isArray(rows) || rows.length < 20) return null;
  const parsed = rows.filter(Array.isArray).map(row => ({
    date: String(row[0] || ''),
    open: Number(row[1]),
    close: Number(row[2]),
    high: Number(row[3]),
    low: Number(row[4]),
    volume: Number(row[5]),
    turnoverRate: Number(row[7]),
    amount: Number(row[8]) * 10000,
  })).filter(row => (
    /^\d{4}-\d{2}-\d{2}$/.test(row.date)
    && [row.open, row.close, row.high, row.low, row.volume].every(Number.isFinite)
  )).sort((left, right) => left.date.localeCompare(right.date)).slice(-KLINE_ROWS);
  if (parsed.length < 20) return null;

  const firstDate = new Date(`${parsed[0].date}T00:00:00Z`);
  const missingTurnover = parsed.filter(row => !Number.isFinite(row.turnoverRate)).length;
  return {
    payload: {
      s: parsed[0].date,
      d: parsed.map(row => (
        Math.round((new Date(`${row.date}T00:00:00Z`) - firstDate) / 86400000)
      )),
      o: parsed.map(row => row.open),
      h: parsed.map(row => row.high),
      l: parsed.map(row => row.low),
      c: parsed.map(row => row.close),
      v: parsed.map(row => Math.max(0, Math.round(row.volume))),
      a: parsed.map(row => (Number.isFinite(row.amount) ? row.amount : 0)),
      t: parsed.map(row => (Number.isFinite(row.turnoverRate) ? row.turnoverRate : 0)),
    },
    market: `116.${padded}`,
    name: '',
    latest: parsed.at(-1).date,
    source: 'ifzq',
    sourceLabel: '腾讯在线行情(前复权)',
    missingTurnoverRows: missingTurnover,
  };
}

function candidateFromSuggest(row) {
  const quoteid = String(row.QuoteID);
  const code = String(row.Code);
  return {
    kind: kindFromQuoteID(quoteid),
    code,
    name: row.Name || '',
    quoteid,
  };
}

async function suggestLookup(query) {
  const url = new URL(EASTMONEY_SUGGEST_URL);
  url.searchParams.set('input', query);
  url.searchParams.set('type', '14');
  url.searchParams.set('token', EASTMONEY_SUGGEST_TOKEN);
  url.searchParams.set('count', '10');
  const response = await requestJsonp(url, 12000, 'utf-8');
  const rows = response?.QuotationCodeTable?.Data;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter(row => row?.QuoteID && row?.Code)
    .filter(row => row.SecurityTypeName !== '板块' && row.SecurityTypeName !== '指数')
    .map(candidateFromSuggest);
}

// 备源：腾讯 smartbox，GBK 编码，格式为 `v_hint="sh~600519~贵州茅台~gzmt~GP^..."`。
async function smartboxLookup(query) {
  const url = new URL(SMARTBOX_URL);
  url.searchParams.set('v', '2');
  url.searchParams.set('q', query);
  url.searchParams.set('t', 'all');
  const response = await requestJsonpVar(url, 'v_hint');
  const hint = String(response ?? '');
  if (!hint || hint === 'N') return [];
  return hint.split('^').map(record => {
    const fields = record.split('~');
    const kind = { sh: 'sh', sz: 'sz', hk: 'hk' }[(fields[0] || '').toLowerCase()];
    const rawCode = String(fields[1] || '');
    if (!kind || !/^\d{4,6}$/.test(rawCode)) return null;
    if (kind === 'hk') {
      if (rawCode.length > 5) return null;
      return { kind, code: rawCode.padStart(5, '0'), name: fields[2] || '', quoteid: secidFor('hk', rawCode) };
    }
    if (rawCode.length !== 6) return null;
    return { kind, code: rawCode, name: fields[2] || '', quoteid: secidFor(kind, rawCode) };
  }).filter(Boolean);
}

async function lookupNameCandidates(query) {
  const cached = nameLookupCache.get(query);
  if (cached) return cached;
  let candidates = [];
  try {
    candidates = await suggestLookup(query);
  } catch (_error) {
    candidates = [];
  }
  if (!candidates.length) {
    try {
      candidates = await smartboxLookup(query);
    } catch (_error) {
      candidates = [];
    }
  }
  nameLookupCache.set(query, candidates);
  return candidates;
}

function addSymbolOptions(candidates) {
  const fragment = document.createDocumentFragment();
  for (const candidate of candidates) {
    const key = candidate.kind === 'us'
      ? candidate.code
      : canonicalCnKey(candidate.kind, candidate.code);
    if (!key || datalistKeys.has(key)) continue;
    datalistKeys.add(key);
    const option = document.createElement('option');
    option.value = key;
    option.textContent = candidate.name || key;
    fragment.append(option);
  }
  if (fragment.childElementCount) datalist.append(fragment);
}

async function fetchCnHkCandidate(candidate) {
  const key = canonicalCnKey(candidate.kind, candidate.code);
  let result = null;
  try {
    result = await fetchEastmoneyKline(candidate.quoteid, key);
  } catch (_error) {
    result = null;
  }
  if (!result && (candidate.kind === 'sh' || candidate.kind === 'sz')) {
    try {
      result = await fetchSinaCnKline(candidate.kind, candidate.code);
    } catch (_error) {
      result = null;
    }
  }
  if (!result && candidate.kind === 'hk') {
    try {
      result = await fetchIfzqHkKline(candidate.code);
    } catch (_error) {
      result = null;
    }
  }
  if (!result) throw new Error(`在线行情没有找到 ${key}${candidate.name ? ` (${candidate.name})` : ''}`);
  result.canonicalKey = key;
  if (!result.name) result.name = candidate.name;
  onlinePayloads.set(key, result);
  return result;
}

async function fetchUsSymbol(symbol) {
  let cachedMarket = null;
  try {
    cachedMarket = localStorage.getItem(`${MARKET_CACHE_PREFIX}${symbol}`);
  } catch (_error) {
    // Private browsing can disable persistent storage; market probing still works.
  }
  const markets = [cachedMarket, ...EASTMONEY_MARKETS]
    .filter((value, index, values) => value && values.indexOf(value) === index);
  let lastError = null;
  for (const market of markets) {
    try {
      const result = await fetchEastmoneyMarket(symbol, market);
      if (!result) continue;
      try {
        localStorage.setItem(`${MARKET_CACHE_PREFIX}${symbol}`, market);
      } catch (_error) {
        // The in-memory result remains usable when localStorage is unavailable.
      }
      result.canonicalKey = symbol;
      onlinePayloads.set(symbol, result);
      return result;
    } catch (error) {
      lastError = error;
      break;
    }
  }
  const result = await fetchSinaSymbol(symbol);
  result.canonicalKey = symbol;
  onlinePayloads.set(symbol, result);
  return result;
}

async function fetchLatestForInput(input) {
  const raw = input.trim().toUpperCase();
  if (!raw) throw new Error('请输入股票代码或名称');
  const digits = parseCodeInput(raw);
  if (digits) {
    return fetchCnHkCandidate({ ...digits, name: '', quoteid: secidFor(digits.kind, digits.code) });
  }
  const looksLikeCode = /^[A-Z0-9._^-]+$/.test(raw);
  if (looksLikeCode) {
    try {
      return await fetchUsSymbol(raw);
    } catch (usError) {
      // Pinyin abbreviations of A股/港股 codes also look like plain codes;
      // fall back to name search before giving up.
      const candidates = await lookupNameCandidates(raw).catch(() => []);
      if (!candidates.length) throw usError;
      addSymbolOptions(candidates);
      return fetchAnyCandidate(candidates[0]);
    }
  }
  const candidates = await lookupNameCandidates(raw);
  if (!candidates.length) throw new Error(`没有找到名称匹配「${raw}」的股票，可输入完整代码`);
  addSymbolOptions(candidates);
  return fetchAnyCandidate(candidates[0]);
}

async function fetchAnyCandidate(candidate) {
  if (candidate.kind === 'us') {
    try {
      const result = await fetchEastmoneyKline(candidate.quoteid, candidate.code, 1);
      result.canonicalKey = candidate.code;
      if (!result.name) result.name = candidate.name;
      onlinePayloads.set(result.canonicalKey, result);
      return result;
    } catch (_error) {
      const result = await fetchSinaSymbol(candidate.code);
      result.canonicalKey = candidate.code;
      onlinePayloads.set(result.canonicalKey, result);
      return result;
    }
  }
  return fetchCnHkCandidate(candidate);
}

function mergeEmbeddedTurnover(result, embeddedPayload) {
  const embeddedDates = payloadDates(embeddedPayload);
  const embeddedTurnover = new Map(
    embeddedDates.map((date, index) => [date, Number(embeddedPayload.t[index])]),
  );
  const onlineDates = payloadDates(result.payload);
  let missing = 0;
  result.payload.t = onlineDates.map((date, index) => {
    const value = embeddedTurnover.get(date);
    if (Number.isFinite(value)) return value;
    missing += 1;
    return Number(result.payload.t[index]) || 0;
  });
  return { ...result, missingTurnoverRows: missing };
}

function findOnlinePayload(raw) {
  if (!raw) return null;
  if (onlinePayloads.has(raw)) return onlinePayloads.get(raw);
  const digits = parseCodeInput(raw);
  if (digits) {
    const key = canonicalCnKey(digits.kind, digits.code);
    if (onlinePayloads.has(key)) return onlinePayloads.get(key);
  }
  // 名称输入（如「腾讯」）的行情按解析出的代码键（如 00700.HK）缓存。
  const candidates = nameLookupCache.get(raw);
  if (candidates?.length) {
    const candidate = candidates[0];
    const key = candidate.kind === 'us'
      ? candidate.code
      : canonicalCnKey(candidate.kind, candidate.code);
    if (key && onlinePayloads.has(key)) return onlinePayloads.get(key);
  }
  return null;
}

async function loadSymbol(symbol) {
  const shard = shardFor(symbol).toString(16).padStart(2, '0');
  const response = await fetch(`./data/shards/${shard}.json.gz`);
  if (!response.ok) throw new Error(`数据分片加载失败: HTTP ${response.status}`);
  if (!globalThis.DecompressionStream) throw new Error('当前浏览器不支持 gzip 解压，请使用新版 Chrome、Edge、Firefox 或 Safari');
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
  const payload = JSON.parse(await new Response(stream).text());
  if (!payload[symbol]) throw new Error(`没有找到 ${symbol}`);
  return payload[symbol];
}

function trimPayload(payload, endDate) {
  const start = new Date(`${payload.s}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  let count = 0;
  while (count < payload.d.length) {
    const current = new Date(start);
    current.setUTCDate(current.getUTCDate() + payload.d[count]);
    if (current > end) break;
    count += 1;
  }
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.slice(0, count) : value,
  ]));
}

function visibleResult(result) {
  const startDate = startDateInput.value || manifest.cutoff;
  const visible = items => items.filter(item => item.time >= startDate);
  return {
    bars: visible(result.bars),
    markers: visible(result.markers),
    removedMarkers: visible(result.removedMarkers || []),
    numbers: visible(result.numbers),
    formulaProfile: result.formulaProfile,
  };
}

function render() {
  if (!currentResult) return;
  if (resizeObserver) resizeObserver.disconnect();
  if (chart) chart.remove();
  chart = LightweightCharts.createChart(chartNode, {
    width: chartNode.clientWidth,
    height: chartNode.clientHeight,
    layout: { background: { color: '#ffffff' }, textColor: '#34404c' },
    grid: { vertLines: { color: '#eef1f4' }, horzLines: { color: '#eef1f4' } },
    rightPriceScale: { borderColor: '#dce2e8' },
    timeScale: { borderColor: '#dce2e8', timeVisible: true },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  });
  const candles = chart.addCandlestickSeries({
    upColor: '#00897b', downColor: '#d84343', borderVisible: false,
    wickUpColor: '#00897b', wickDownColor: '#d84343',
  });
  candles.setData(currentResult.bars);
  const markers = [];
  if (showSignals.checked) markers.push(...currentResult.markers);
  if (showRemoved.checked) markers.push(...currentResult.removedMarkers);
  if (showNumbers.checked) markers.push(...currentResult.numbers);
  markers.sort((a, b) => a.time.localeCompare(b.time) || a.text.localeCompare(b.text));
  candles.setMarkers(markers);
  chart.timeScale().fitContent();
  resizeObserver = new ResizeObserver(([entry]) => {
    chart.applyOptions({
      width: entry.contentRect.width,
      height: entry.contentRect.height,
    });
    chart.timeScale().fitContent();
  });
  resizeObserver.observe(chartNode);
}

function payloadDates(payload) {
  const start = new Date(`${payload.s}T00:00:00Z`);
  return payload.d.map(offset => {
    const current = new Date(start);
    current.setUTCDate(current.getUTCDate() + offset);
    return current.toISOString().slice(0, 10);
  });
}

function useOnlineDateRange(payload) {
  const dates = payloadDates(payload);
  const latest = dates.at(-1);
  const visibleDays = manifest.visible_trading_days || 251;
  const defaultStart = dates[Math.max(0, dates.length - visibleDays)];
  startDateInput.min = dates[0];
  startDateInput.max = latest;
  startDateInput.value = defaultStart;
  endDateInput.min = dates[0];
  endDateInput.max = latest;
  endDateInput.value = latest;
}

function displaySymbolFor(raw, onlineSource) {
  if (!onlineSource) return raw;
  const key = onlineSource.canonicalKey || raw;
  const name = onlineSource.name && onlineSource.name !== key ? ` ${onlineSource.name}` : '';
  return `${key}${name}`;
}

async function calculate() {
  const raw = symbolInput.value.trim().toUpperCase();
  if (!raw) return setStatus('请输入股票代码或名称', true);
  let onlineSource = findOnlinePayload(raw);
  if (!onlineSource && !manifest.symbols.includes(raw)) {
    if (failedOnlineInputs.has(raw)) {
      return setStatus(`在线行情没有找到 ${raw}，可点击「读取最新行情」重试`, true);
    }
    await fetchLatestAndCalculate();
    return;
  }
  if (startDateInput.value > endDateInput.value) return setStatus('开始日期不能晚于截止日期', true);
  runButton.disabled = true;
  loadLatestButton.disabled = true;
  const sourceKey = onlineSource
    ? `online:${onlineSource.source}:${onlineSource.market}:${onlineSource.latest}`
    : 'embedded';
  const calculationKey = `${raw}:${endDateInput.value}:${sourceKey}`;
  setStatus(`正在计算 ${displaySymbolFor(raw, onlineSource)}...`);
  try {
    if (currentCalculationKey !== calculationKey || !currentFullResult) {
      const sourcePayload = onlineSource?.payload || await loadSymbol(raw);
      const payload = trimPayload(sourcePayload, endDateInput.value);
      if (!payload.d.length) throw new Error('截止日期早于可用行情');
      pyodide.globals.set('payload_json', JSON.stringify(payload));
      const output = await pyodide.runPythonAsync('from s1demo import calculate_json\ncalculate_json(payload_json)');
      currentFullResult = JSON.parse(output);
      currentCalculationKey = calculationKey;
    }
    currentResult = visibleResult(currentFullResult);
    if (!currentResult.bars.length) throw new Error('所选日期范围内没有行情');
    render();
    const actualStart = currentResult.bars[0].time;
    const actualEnd = currentResult.bars.at(-1).time;
    const label = displaySymbolFor(raw, onlineSource);
    const sourceLabel = onlineSource?.sourceLabel || '内置行情';
    const warning = onlineSource?.missingTurnoverRows
      ? ` · ${onlineSource.missingTurnoverRows} 根缺少换手率，IB/E 为近似结果`
      : '';
    setStatus(`${label} · ${currentResult.bars.length} 根 · ${actualStart} 至 ${actualEnd} · ${sourceLabel}${warning}`);
  } catch (error) {
    setStatus(error.message || String(error), true);
  } finally {
    runButton.disabled = false;
    loadLatestButton.disabled = false;
  }
}

async function fetchLatestAndCalculate() {
  const raw = symbolInput.value.trim().toUpperCase();
  if (!raw) {
    setStatus('请输入股票代码或名称', true);
    return false;
  }
  runButton.disabled = true;
  loadLatestButton.disabled = true;
  setStatus(`正在读取 ${raw} 最新行情...`);
  try {
    const result = await fetchLatestForInput(raw);
    failedOnlineInputs.delete(raw);
    if (result.source === 'sina' && manifest.symbols.includes(raw)) {
      try {
        const merged = mergeEmbeddedTurnover(result, await loadSymbol(raw));
        onlinePayloads.set(result.canonicalKey || raw, merged);
        useOnlineDateRange(merged.payload);
      } catch (_error) {
        // Online OHLCV remains usable when the embedded enrichment fails.
        useOnlineDateRange(result.payload);
      }
    } else {
      onlinePayloads.set(result.canonicalKey || raw, result);
      useOnlineDateRange(result.payload);
    }
    currentFullResult = null;
    currentCalculationKey = null;
    await calculate();
    return true;
  } catch (error) {
    failedOnlineInputs.add(raw);
    setStatus(`${error.message || String(error)}，仍可使用内置行情`, true);
    return false;
  } finally {
    runButton.disabled = false;
    loadLatestButton.disabled = false;
  }
}

async function initialize() {
  const response = await fetch('./data/manifest.json');
  if (!response.ok) throw new Error(`清单加载失败: HTTP ${response.status}`);
  manifest = await response.json();
  startDateInput.min = manifest.cutoff;
  startDateInput.max = manifest.latest;
  startDateInput.value = manifest.cutoff;
  endDateInput.min = manifest.cutoff;
  endDateInput.max = manifest.latest;
  endDateInput.value = manifest.latest;
  datalist.replaceChildren(...manifest.symbols.map(symbol => Object.assign(document.createElement('option'), { value: symbol })));
  datalistKeys.clear();
  manifest.symbols.forEach(symbol => datalistKeys.add(symbol));
  addSymbolOptions(SAMPLE_CN_SYMBOLS);
  pyodide = await loadPyodide();
  await pyodide.loadPackage(['numpy', 'pandas']);
  const files = ['__init__.py', 'runtime.py', 'signals.py', 'indicators.py', 'auxiliary_tree_model.py', 'causal_auxiliary_features.py', 'causal_auxiliary_tree_model.py', 'auxiliary_signals.py', 'futu_metrics.py', 'restricted_s1_formula.py', 'monotonic_zigzag.py', 'zigzag_signals.py'];
  pyodide.FS.mkdirTree('/home/pyodide/s1demo');
  await Promise.all(files.map(async name => {
    const source = await fetch(`./python/s1demo/${name}`).then(fileResponse => {
      if (!fileResponse.ok) throw new Error(`${name} 加载失败`);
      return fileResponse.text();
    });
    pyodide.FS.writeFile(`/home/pyodide/s1demo/${name}`, source);
  }));
  pyodide.runPython("import sys\nsys.path.insert(0, '/home/pyodide')");
  runButton.disabled = false;
  loadLatestButton.disabled = false;
  setStatus(`${manifest.symbols.length.toLocaleString()} 只美股已就绪，另支持 A股/港股 在线行情`);
  await calculate();
}

runButton.addEventListener('click', calculate);
loadLatestButton.addEventListener('click', fetchLatestAndCalculate);
symbolInput.addEventListener('keydown', event => { if (event.key === 'Enter') calculate(); });
endDateInput.addEventListener('change', calculate);
startDateInput.addEventListener('change', calculate);
showSignals.addEventListener('change', render);
showRemoved.addEventListener('change', render);
showNumbers.addEventListener('change', render);
initialize().catch(error => setStatus(error.message || String(error), true));
