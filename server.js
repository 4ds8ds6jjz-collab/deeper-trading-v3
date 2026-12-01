

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// ========================================
// SERVER CONFIGURATION
// ========================================

const PORT = Number(process.env.PORT) || 3000;

const SERVER_CONFIG = {
  requestTimeout: 15000,
  maxRequestBody: 100000,
  cacheMaxEntries: 500,
  defaultCacheDuration: 30000,
  userAgent: "DTI-V6/1.0"
};

// ========================================
// MARKET SYMBOLS
// ========================================

const SYMBOLS = Object.freeze({
  BTCUSDT: "BTC-USD",
  ETHUSDT: "ETH-USD",
  PAXGUSDT: "PAXG-USD"
});

// ========================================
// TIMEFRAME DEFINITIONS
// ========================================

const TIMEFRAMES = Object.freeze({
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "6h": 21600,
  "1d": 86400
});

// Higher timeframe context
const HIGHER_TIMEFRAMES = Object.freeze({
  "1m": "15m",
  "5m": "1h",
  "15m": "1h",
  "1h": "4h",
  "4h": "1d",
  "6h": "1d",
  "1d": "1d"
});

// Lower timeframe validation
const VALIDATION_TIMEFRAMES = Object.freeze({
  "1m": "1m",
  "5m": "1m",
  "15m": "5m",
  "1h": "5m",
  "4h": "15m",
  "6h": "15m",
  "1d": "1h"
});

// ========================================
// TRADING CONFIGURATION
// ========================================

const CONFIG = Object.freeze({
  riskPerTrade: 0.01,

  feeRate: 0.0005,
  slippageRate: 0.0002,

  initialCapital: 10000,

  // Legacy RR values retained for compatibility.
  // Dynamic targets will be implemented separately.
  target1RR: 1.5,
  target2RR: 3,

  cacheDuration: 30000,

  // Data quality
  minCandles: 60,

  // Risk limits
  maxRiskPerTrade: 0.02
});

// ========================================
// MARKET DATA CACHE
// ========================================

const cache = new Map();
const cacheInflight = new Map();

// ========================================
// APPLICATION STORAGE
// ========================================

const signals = new Map();
const pendingSetups = new Map();
const pendingAlertState = new Map();

const backtestJobs = new Map();
const paperTrades = new Map();

let backtestRunning = false;

// ========================================
// COMMON UTILITIES
// ========================================

function now() {
  return Math.floor(Date.now() / 1000);
}

function round(value, decimals = 2) {
  if (!Number.isFinite(value)) {
    return null;
  }

  return Number(value.toFixed(decimals));
}

function average(values) {
  if (
    !Array.isArray(values) ||
    values.length === 0
  ) {
    return 0;
  }

  const validValues = values.filter(
    Number.isFinite
  );

  if (!validValues.length) {
    return 0;
  }

  return validValues.reduce(
    (sum, value) => sum + value,
    0
  ) / validValues.length;
}

function sleep(ms) {
  return new Promise(
    resolve => setTimeout(resolve, ms)
  );
}

// ========================================
// JSON RESPONSE
// ========================================

function json(res, data, status = 200) {
  if (res.writableEnded) {
    return;
  }

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });

  res.end(JSON.stringify(data));
}

// ========================================
// REQUEST BODY
// ========================================

async function readBody(req) {
  let body = "";

  for await (const chunk of req) {
    body += chunk;

    if (
      Buffer.byteLength(body, "utf8") >
      SERVER_CONFIG.maxRequestBody
    ) {
      throw new Error("Request too large");
    }
  }

  if (!body.trim()) {
    return {};
  }

  try {
    const parsed = JSON.parse(body);

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new Error("Invalid request body");
    }

    return parsed;
  } catch {
    throw new Error("Invalid JSON request body");
  }
}

// ========================================
// SELECTION VALIDATION
// ========================================

function validateSelection(symbol, interval, mode) {
  if (!Object.hasOwn(SYMBOLS, symbol)) {
    throw new Error("Unsupported symbol");
  }

  if (!Object.hasOwn(TIMEFRAMES, interval)) {
    throw new Error("Unsupported timeframe");
  }

  if (
    mode &&
    !["BEST_SETUP", "TRADE_NOW"].includes(mode)
  ) {
    throw new Error("Unsupported trading mode");
  }

  return true;
}

// ========================================
// TIMEFRAME RELATIONSHIP VALIDATION
// ========================================

function validateTimeframeConfig() {
  for (const timeframe of Object.keys(TIMEFRAMES)) {
    const higher = HIGHER_TIMEFRAMES[timeframe];
    const validation = VALIDATION_TIMEFRAMES[timeframe];

    if (!TIMEFRAMES[higher]) {
      throw new Error(
        `Invalid higher timeframe mapping: ${timeframe}`
      );
    }

    if (!TIMEFRAMES[validation]) {
      throw new Error(
        `Invalid validation timeframe mapping: ${timeframe}`
      );
    }
  }

  return true;
}

validateTimeframeConfig();

// ========================================
// HTTP DATA FETCHING
// ========================================

async function fetchJSON(url, options = {}) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    SERVER_CONFIG.requestTimeout
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": SERVER_CONFIG.userAgent,
        ...(options.headers || {})
      }
    });

    if (!response.ok) {
      throw new Error(
        `Data provider returned HTTP ${response.status}`
      );
    }

    return await response.json();

  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Market data request timed out");
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

// ========================================
// CACHE MANAGEMENT
// ========================================

function cleanCache() {
  const currentTime = Date.now();

  for (const [key, entry] of cache.entries()) {
    if (
      currentTime - entry.time >= entry.ttl
    ) {
      cache.delete(key);
    }
  }

  while (
    cache.size >= SERVER_CONFIG.cacheMaxEntries
  ) {
    const oldestKey = cache.keys().next().value;

    if (oldestKey === undefined) {
      break;
    }

    cache.delete(oldestKey);
  }
}

// ========================================
// SMART CACHE + REQUEST DEDUPLICATION
// ========================================

async function cached(
  key,
  ttl,
  loader
) {
  const existing = cache.get(key);

  if (
    existing &&
    Date.now() - existing.time < existing.ttl
  ) {
    // Move accessed item to latest position
    cache.delete(key);
    cache.set(key, existing);

    return existing.value;
  }

  // Prevent duplicate simultaneous API requests
  if (cacheInflight.has(key)) {
    return cacheInflight.get(key);
  }

  const request = (async () => {
    try {
      const value = await loader();

      if (value === undefined) {
        throw new Error("Cache loader returned undefined");
      }

      cleanCache();

      cache.set(key, {
        time: Date.now(),
        ttl: Math.max(0, ttl),
        value
      });

      return value;

    } finally {
      cacheInflight.delete(key);
    }
  })();

  cacheInflight.set(key, request);

  return request;
}


// ========================================
// MARKET DATA ENGINE
// ========================================

const MARKET_DATA_CONFIG = Object.freeze({
  maxBatchCandles: 250,
  maxCandles: 18000,
  minCandles: 50,
  paginationDelay: 350,
  normalCacheTTL: 30000,
  historicalCacheTTL: 60000
});

function normalizeCandleLimit(limit = 250) {
  const parsed = Number(limit);

  if (!Number.isFinite(parsed)) {
    return 250;
  }

  return Math.max(
    MARKET_DATA_CONFIG.minCandles,
    Math.min(
      MARKET_DATA_CONFIG.maxCandles,
      Math.floor(parsed)
    )
  );
}

function validateCandle(candle, base, currentTime) {
  if (!candle || typeof candle !== "object") {
    return false;
  }

  const values = [
    candle.time,
    candle.open,
    candle.high,
    candle.low,
    candle.close,
    candle.volume
  ];

  if (!values.every(Number.isFinite)) {
    return false;
  }

  if (
    !Number.isSafeInteger(candle.time) ||
    candle.time <= 0 ||
    candle.time % base !== 0
  ) {
    return false;
  }

  if (
    candle.time + base > currentTime ||
    candle.low <= 0 ||
    candle.high < candle.low ||
    candle.open < candle.low ||
    candle.open > candle.high ||
    candle.close < candle.low ||
    candle.close > candle.high ||
    candle.volume < 0
  ) {
    return false;
  }

  return true;
}

function aggregateCandles(candles, duration, base) {
  if (
    !Array.isArray(candles) ||
    !Number.isFinite(duration) ||
    !Number.isFinite(base) ||
    duration <= 0 ||
    base <= 0 ||
    duration < base ||
    duration % base !== 0
  ) {
    throw new Error("Invalid candle aggregation settings");
  }

  const expectedCount = duration / base;
  const groups = new Map();

  const sorted = [...candles].sort(
    (a, b) => a.time - b.time
  );

  for (const candle of sorted) {
    const time =
      Math.floor(candle.time / duration) * duration;

    let group = groups.get(time);

    if (!group) {
      group = {
        time,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
        count: 1,
        lastTime: candle.time
      };

      groups.set(time, group);
      continue;
    }

    // Prevent duplicate or out-of-order base candles.
    if (candle.time <= group.lastTime) {
      continue;
    }

    group.high = Math.max(
      group.high,
      candle.high
    );

    group.low = Math.min(
      group.low,
      candle.low
    );

    group.close = candle.close;
    group.volume += candle.volume;
    group.count++;
    group.lastTime = candle.time;
  }

  return [...groups.values()]
    .filter(group => {
      return (
        group.count === expectedCount &&
        group.lastTime ===
          group.time + duration - base
      );
    })
    .map(({ count, lastTime, ...candle }) => candle)
    .sort((a, b) => a.time - b.time);
}

async function fetchCandles(
  symbol,
  interval,
  limit = 250
) {
  validateSelection(symbol, interval);

  limit = normalizeCandleLimit(limit);

  const duration = TIMEFRAMES[interval];

  const supportedBases = [
    60,
    300,
    900,
    3600,
    21600,
    86400
  ];

  const base = supportedBases
    .filter(value =>
      value <= duration &&
      duration % value === 0
    )
    .at(-1);

  if (!base) {
    throw new Error(
      `Unsupported candle duration: ${interval}`
    );
  }

  const product = SYMBOLS[symbol];

  const required =
    Math.ceil(limit * duration / base) + 10;

  const collected = new Map();

  let end =
    Math.floor(now() / base) * base;

  const batches = Math.ceil(
    required / MARKET_DATA_CONFIG.maxBatchCandles
  ) + 2;

  for (let i = 0; i < batches; i++) {
    const start =
      end -
      MARKET_DATA_CONFIG.maxBatchCandles * base;

    const query = new URLSearchParams({
      granularity: String(base),
      start: new Date(start * 1000).toISOString(),
      end: new Date(end * 1000).toISOString()
    });

    const url =
      `https://api.exchange.coinbase.com/products/` +
      `${product}/candles?${query}`;

    const data = await fetchJSON(url);

    if (!Array.isArray(data)) {
      throw new Error(
        "Invalid Coinbase candle response"
      );
    }

    const currentTime = now();
    let added = 0;

    for (const row of data) {
      if (!Array.isArray(row) || row.length < 6) {
        continue;
      }

      const candle = {
        time: Number(row[0]),
        low: Number(row[1]),
        high: Number(row[2]),
        open: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5])
      };

      if (
        !validateCandle(
          candle,
          base,
          currentTime
        )
      ) {
        continue;
      }

      if (!collected.has(candle.time)) {
        collected.set(candle.time, candle);
        added++;
      }
    }

    if (collected.size >= required) {
      break;
    }

    // Stop if the provider returns no new historical data.
    if (added === 0) {
      break;
    }

    end = start;

    if (i < batches - 1) {
      await sleep(
        MARKET_DATA_CONFIG.paginationDelay
      );
    }
  }

  let candles = [...collected.values()]
    .sort((a, b) => a.time - b.time);

  if (duration !== base) {
    candles = aggregateCandles(
      candles,
      duration,
      base
    );
  }

  if (candles.length === 0) {
    throw new Error(
      `No valid ${interval} candles available for ${symbol}`
    );
  }

  return candles.slice(-limit);
}

async function getCandles(
  symbol,
  interval,
  limit = 250
) {
  validateSelection(symbol, interval);

  limit = normalizeCandleLimit(limit);

  const ttl =
    limit > 500
      ? MARKET_DATA_CONFIG.historicalCacheTTL
      : MARKET_DATA_CONFIG.normalCacheTTL;

  return cached(
    `candles:${symbol}:${interval}:${limit}`,
    ttl,
    () => fetchCandles(
      symbol,
      interval,
      limit
    )
  );
}

async function getTicker(symbol) {
  if (!Object.hasOwn(SYMBOLS, symbol)) {
    throw new Error("Unsupported trading symbol");
  }

  const data = await cached(
    `ticker:${symbol}`,
    5000,
    () => fetchJSON(
      `https://api.exchange.coinbase.com/products/` +
      `${SYMBOLS[symbol]}/ticker`
    )
  );

  const price = Number(data.price);

  if (
    !Number.isFinite(price) ||
    price <= 0
  ) {
    throw new Error("Live price unavailable");
  }

  return price;
}


 // ========================================
 // TECHNICAL INDICATORS
 // ========================================

function validNumberArray(values) {
  return (
    Array.isArray(values) &&
    values.every(Number.isFinite)
  );
}

function ema(values, period) {
  if (
    !validNumberArray(values) ||
    !Number.isInteger(period) ||
    period < 1 ||
    values.length < period
  ) {
    return null;
  }

  let result = average(
    values.slice(0, period)
  );

  const multiplier = 2 / (period + 1);

  for (let i = period; i < values.length; i++) {
    result =
      values[i] * multiplier +
      result * (1 - multiplier);
  }

  return Number.isFinite(result)
    ? result
    : null;
}

function rsi(values, period = 14) {
  if (
    !validNumberArray(values) ||
    !Number.isInteger(period) ||
    period < 2 ||
    values.length <= period
  ) {
    return null;
  }

  let gain = 0;
  let loss = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }

  gain /= period;
  loss /= period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    gain =
      (gain * (period - 1) +
        Math.max(change, 0)) / period;

    loss =
      (loss * (period - 1) +
        Math.max(-change, 0)) / period;
  }

  if (gain === 0 && loss === 0) {
    return 50;
  }

  if (loss === 0) {
    return 100;
  }

  if (gain === 0) {
    return 0;
  }

  const result =
    100 - 100 / (1 + gain / loss);

  return Number.isFinite(result)
    ? result
    : null;
}

function atr(candles, period = 14) {
  if (
    !Array.isArray(candles) ||
    !Number.isInteger(period) ||
    period < 1 ||
    candles.length < period + 1
  ) {
    return null;
  }

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    if (
      !current ||
      !previous ||
      ![
        current.high,
        current.low,
        previous.close
      ].every(Number.isFinite)
    ) {
      return null;
    }

    const trueRange = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    if (!Number.isFinite(trueRange)) {
      return null;
    }

    ranges.push(trueRange);
  }

  let result = average(
    ranges.slice(0, period)
  );

  for (let i = period; i < ranges.length; i++) {
    result =
      (result * (period - 1) + ranges[i]) /
      period;
  }

  return Number.isFinite(result)
    ? result
    : null;
}

function findSwings(candles, strength = 2) {
  const highs = [];
  const lows = [];

  if (
    !Array.isArray(candles) ||
    !Number.isInteger(strength) ||
    strength < 1 ||
    candles.length < strength * 2 + 1
  ) {
    return { highs, lows };
  }

  for (
    let i = strength;
    i < candles.length - strength;
    i++
  ) {
    const candle = candles[i];

    if (
      !candle ||
      !Number.isFinite(candle.high) ||
      !Number.isFinite(candle.low)
    ) {
      continue;
    }

    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= strength; j++) {
      const left = candles[i - j];
      const right = candles[i + j];

      if (
        !left ||
        !right ||
        !Number.isFinite(left.high) ||
        !Number.isFinite(right.high) ||
        !Number.isFinite(left.low) ||
        !Number.isFinite(right.low)
      ) {
        isHigh = false;
        isLow = false;
        break;
      }

      if (
        candle.high <= left.high ||
        candle.high <= right.high
      ) {
        isHigh = false;
      }

      if (
        candle.low >= left.low ||
        candle.low >= right.low
      ) {
        isLow = false;
      }
    }

    const confirmationCandle = candles[i + strength];

    if (isHigh) {
      highs.push({
        time: candle.time,
        price: candle.high,
        index: i,
        confirmationTime: confirmationCandle.time
      });
    }

    if (isLow) {
      lows.push({
        time: candle.time,
        price: candle.low,
        index: i,
        confirmationTime: confirmationCandle.time
      });
    }
  }

  return { highs, lows };
}

function findFVG(candles) {
  const gaps = [];

  if (
    !Array.isArray(candles) ||
    candles.length < 3
  ) {
    return gaps;
  }

  for (let i = 2; i < candles.length; i++) {
    const first = candles[i - 2];
    const middle = candles[i - 1];
    const third = candles[i];

    if (
      !first ||
      !middle ||
      !third ||
      ![
        first.high,
        first.low,
        middle.open,
        middle.close,
        third.high,
        third.low
      ].every(Number.isFinite)
    ) {
      continue;
    }

    const middleRange =
      middle.high - middle.low;

    const middleBody =
      Math.abs(middle.close - middle.open);

    const displacementRatio =
      middleRange > 0
        ? middleBody / middleRange
        : 0;

    // Bullish Fair Value Gap
    if (third.low > first.high) {
      const low = first.high;
      const high = third.low;

      gaps.push({
        direction: "LONG",
        low,
        high,
        midpoint: (low + high) / 2,
        size: high - low,
        time: third.time,
        displacementRatio,
        quality:
          middle.close > middle.open &&
          displacementRatio >= 0.5
            ? "STRONG"
            : "NORMAL",
        status: "UNMITIGATED"
      });
    }

    // Bearish Fair Value Gap
    if (third.high < first.low) {
      const low = third.high;
      const high = first.low;

      gaps.push({
        direction: "SHORT",
        low,
        high,
        midpoint: (low + high) / 2,
        size: high - low,
        time: third.time,
        displacementRatio,
        quality:
          middle.close < middle.open &&
          displacementRatio >= 0.5
            ? "STRONG"
            : "NORMAL",
        status: "UNMITIGATED"
      });
    }
  }

  return gaps.slice(-5);
}

function getValidationStatus(
  setupCandles,
  validationCandles,
  direction
) {
  if (
    !Array.isArray(setupCandles) ||
    !Array.isArray(validationCandles) ||
    setupCandles.length < 20 ||
    validationCandles.length < 20
  ) {
    return {
      status: "INSUFFICIENT_DATA",
      valid: false,
      reason: "Insufficient validation candles"
    };
  }

  if (
    direction !== "LONG" &&
    direction !== "SHORT"
  ) {
    return {
      status: "INVALID_DIRECTION",
      valid: false,
      reason: "Unknown signal direction"
    };
  }

  const setupLast =
    setupCandles[setupCandles.length - 1];

  const latest =
    validationCandles[validationCandles.length - 1];

  const previous =
    validationCandles[validationCandles.length - 2];

  if (
    !setupLast ||
    !latest ||
    !previous ||
    !Number.isFinite(setupLast.time) ||
    !Number.isFinite(latest.close) ||
    !Number.isFinite(previous.close)
  ) {
    return {
      status: "INVALID_DATA",
      valid: false,
      reason: "Invalid setup or validation candle"
    };
  }

  // Only use structure confirmed before the setup formed.
  const historicalCandles =
    validationCandles.filter(
      candle => candle.time <= setupLast.time
    );

  if (historicalCandles.length < 5) {
    return {
      status: "NO_STRUCTURE",
      valid: false,
      reason: "Insufficient pre-setup validation structure"
    };
  }

  const swings = findSwings(
    historicalCandles,
    2
  );

  let reference = null;

  if (direction === "LONG") {
    reference = swings.lows.at(-1);
  } else {
    reference = swings.highs.at(-1);
  }

  if (!reference) {
    return {
      status: "NO_STRUCTURE",
      valid: false,
      reason: "No confirmed pre-setup swing available"
    };
  }

  const broken =
    direction === "LONG"
      ? latest.close < reference.price
      : latest.close > reference.price;

  const previousBroken =
    direction === "LONG"
      ? previous.close < reference.price
      : previous.close > reference.price;

  return {
    status: broken
      ? "STRUCTURE_BROKEN"
      : "STRUCTURE_INTACT",

    valid: !broken,

    referenceLevel: reference.price,

    referenceTime: reference.time,

    confirmationTime: reference.confirmationTime,

    validationClose: latest.close,

    previousClose: previous.close,

    breakDetected: broken,

    reason: broken
      ? direction === "LONG"
        ? "Bearish close below pre-setup validation swing low"
        : "Bullish close above pre-setup validation swing high"
      : direction === "LONG"
        ? "Pre-setup bullish validation structure remains intact"
        : "Pre-setup bearish validation structure remains intact"
  };
}

function higherBias(candles) {
  if (
    !Array.isArray(candles) ||
    candles.length < 50
  ) {
    return "UNAVAILABLE";
  }

  const closes = candles.map(
    candle => candle.close
  );

  if (!validNumberArray(closes)) {
    return "UNAVAILABLE";
  }

  const fast = ema(closes, 20);
  const slow = ema(closes, 50);

  if (
    !Number.isFinite(fast) ||
    !Number.isFinite(slow)
  ) {
    return "UNAVAILABLE";
  }

  if (fast > slow) {
    return "BULLISH";
  }

  if (fast < slow) {
    return "BEARISH";
  }

  return "NEUTRAL";
}



// ========================================

// TECHNICAL INTELLIGENCE LANE

// ========================================

function technicalAnalysis(candles, htfBias) {

  if (

    !Array.isArray(candles) ||

    candles.length < 60

  ) {

    throw new Error("Insufficient technical data");

  }

  // Validate incoming OHLCV data.

  for (const candle of candles) {

    if (

      !candle ||

      ![

        candle.time,

        candle.open,

        candle.high,

        candle.low,

        candle.close,

        candle.volume

      ].every(Number.isFinite) ||

      candle.low <= 0 ||

      candle.high < candle.low ||

      candle.open < candle.low ||

      candle.open > candle.high ||

      candle.close < candle.low ||

      candle.close > candle.high ||

      candle.volume < 0

    ) {

      throw new Error("Invalid technical candle data");

    }

  }

  const latest = candles.at(-1);

  const previous = candles.at(-2);

  const closes = candles.map(c => c.close);

  // ----------------------------------------

  // TREND AND MOMENTUM INDICATORS

  // ----------------------------------------

  const ema9 = ema(closes, 9);

  const ema20 = ema(closes, 20);

  const ema50 = ema(closes, 50);

  const ema200 = ema(closes, 200);

  const rsi14 = rsi(closes, 14);

  const atr14 = atr(candles, 14);

  if (

    !Number.isFinite(ema9) ||

    !Number.isFinite(ema20) ||

    !Number.isFinite(ema50) ||

    !Number.isFinite(rsi14) ||

    !Number.isFinite(atr14) ||

    atr14 <= 0

  ) {

    throw new Error("Invalid technical indicator data");

  }

  const trendBias =

    ema20 > ema50

      ? "BULLISH"

      : ema20 < ema50

        ? "BEARISH"

        : "NEUTRAL";

  const longTermBias =

    Number.isFinite(ema200)

      ? latest.close > ema200

        ? "BULLISH"

        : latest.close < ema200

          ? "BEARISH"

          : "NEUTRAL"

      : "UNAVAILABLE";

  // ----------------------------------------

  // LOCAL SUPPORT AND RESISTANCE

  // ----------------------------------------

  const recent = candles.slice(-21, -1);

  const resistance = Math.max(

    ...recent.map(c => c.high)

  );

  const support = Math.min(

    ...recent.map(c => c.low)

  );

  const averageVolume = average(

    recent.map(c => c.volume)

  );

  const volumeRatio =

    averageVolume > 0

      ? latest.volume / averageVolume

      : null;

  // ----------------------------------------

  // CANDLE STRUCTURE

  // ----------------------------------------

  const body = Math.abs(

    latest.close - latest.open

  );

  const candleRange =

    latest.high - latest.low;

  const upperWick =

    latest.high -

    Math.max(latest.open, latest.close);

  const lowerWick =

    Math.min(latest.open, latest.close) -

    latest.low;

  const bodyRatio =

    candleRange > 0

      ? body / candleRange

      : 0;

  const bullishCandle =

    latest.close > latest.open;

  const bearishCandle =

    latest.close < latest.open;

  // ----------------------------------------

  // MARKET STRUCTURE

  // ----------------------------------------

  // Exclude the latest candle so a developing

  // structure cannot confirm itself.

  const structureCandles = candles.slice(-80, -1);

  const swings = findSwings(

    structureCandles,

    2

  );

  const lastHigh = swings.highs.at(-1);

  const priorHigh = swings.highs.at(-2);

  const lastLow = swings.lows.at(-1);

  const priorLow = swings.lows.at(-2);

  let structure = "RANGING";

  if (

    lastHigh &&

    priorHigh &&

    lastLow &&

    priorLow

  ) {

    if (

      lastHigh.price > priorHigh.price &&

      lastLow.price > priorLow.price

    ) {

      structure = "BULLISH";

    } else if (

      lastHigh.price < priorHigh.price &&

      lastLow.price < priorLow.price

    ) {

      structure = "BEARISH";

    }

  }

  // ----------------------------------------

  // BREAK OF STRUCTURE

  // ----------------------------------------

  const bullishBOS =

    !!lastHigh &&

    previous.close <= lastHigh.price &&

    latest.close > lastHigh.price;

  const bearishBOS =

    !!lastLow &&

    previous.close >= lastLow.price &&

    latest.close < lastLow.price;

  // CHOCH is an early structural warning.

  // It is not final trade confirmation.

  const bullishCHOCH =

    structure === "BEARISH" &&

    bullishBOS;

  const bearishCHOCH =

    structure === "BULLISH" &&

    bearishBOS;

  // ----------------------------------------

  // LIQUIDITY REACTION

  // ----------------------------------------

  // These are local range liquidity reactions.

  // The dedicated liquidity engine will later

  // identify equal highs/lows and HTF liquidity.

  const bullishSweep =

    latest.low < support &&

    latest.close > support;

  const bearishSweep =

    latest.high > resistance &&

    latest.close < resistance;

  const bullishRejection =

    lowerWick >= Math.max(

      body,

      atr14 * 0.2

    ) &&

    bullishCandle;

  const bearishRejection =

    upperWick >= Math.max(

      body,

      atr14 * 0.2

    ) &&

    bearishCandle;

  // ----------------------------------------

  // DISPLACEMENT AND MOMENTUM

  // ----------------------------------------

  const strongVolume =

    volumeRatio !== null &&

    volumeRatio >= 1.2;

  const bullishMomentum =

    bullishCandle &&

    body >= atr14 * 1.3 &&

    strongVolume;

  const bearishMomentum =

    bearishCandle &&

    body >= atr14 * 1.3 &&

    strongVolume;

  const bullishDisplacement =

    bullishMomentum &&

    latest.close > previous.high;

  const bearishDisplacement =

    bearishMomentum &&

    latest.close < previous.low;

  // ----------------------------------------

  // INDEPENDENT STRATEGY CANDIDATES

  // ----------------------------------------

  const candidates = [];

  function add(direction, type, score, reason) {

    if (

      !["LONG", "SHORT"].includes(direction) ||

      !Number.isFinite(score)

    ) {

      return;

    }

    candidates.push({

      direction,

      type,

      score,

      reason,

      requiresConfirmation: true

    });

  }

  // Reversal: early warning, not a confirmed trade.

  if (

    bullishCHOCH ||

    (bullishSweep && bullishRejection)

  ) {

    add(

      "LONG",

      "REVERSAL",

      bullishCHOCH ? 75 : 72,

      bullishCHOCH

        ? "Bullish CHOCH detected; lower timeframe confirmation required"

        : "Sell-side liquidity reaction with bullish rejection"

    );

  }

  if (

    bearishCHOCH ||

    (bearishSweep && bearishRejection)

  ) {

    add(

      "SHORT",

      "REVERSAL",

      bearishCHOCH ? 75 : 72,

      bearishCHOCH

        ? "Bearish CHOCH detected; lower timeframe confirmation required"

        : "Buy-side liquidity reaction with bearish rejection"

    );

  }

  // Breakout continuation.

  if (

    latest.close > resistance &&

    previous.close <= resistance &&

    strongVolume &&

    bullishDisplacement

  ) {

    add(

      "LONG",

      "BREAKOUT",

      82,

      "Resistance breakout with bullish displacement and volume"

    );

  }

  if (

    latest.close < support &&

    previous.close >= support &&

    strongVolume &&

    bearishDisplacement

  ) {

    add(

      "SHORT",

      "BREAKOUT",

      82,

      "Support breakdown with bearish displacement and volume"

    );

  }

  // Trend pullback.

  if (

    ema20 > ema50 &&

    latest.low <= ema20 + atr14 * 0.25 &&

    latest.close > ema20 &&

    bullishCandle &&

    rsi14 > 50

  ) {

    add(

      "LONG",

      "PULLBACK",

      70,

      "Bullish EMA trend with price reclaiming EMA20"

    );

  }

  if (

    ema20 < ema50 &&

    latest.high >= ema20 - atr14 * 0.25 &&

    latest.close < ema20 &&

    bearishCandle &&

    rsi14 < 50

  ) {

    add(

      "SHORT",

      "PULLBACK",

      70,

      "Bearish EMA trend with price rejecting EMA20"

    );

  }

  // Independent momentum continuation.

  if (bullishDisplacement) {

    add(

      "LONG",

      "MOMENTUM",

      75,

      "Strong bullish displacement beyond previous candle high"

    );

  }

  if (bearishDisplacement) {

    add(

      "SHORT",

      "MOMENTUM",

      75,

      "Strong bearish displacement beyond previous candle low"

    );

  }

  // ----------------------------------------

  // HIGHER TIMEFRAME CONTEXT

  // ----------------------------------------

  const validHTFBias = [

    "BULLISH",

    "BEARISH",

    "NEUTRAL",

    "UNAVAILABLE"

  ].includes(htfBias)

    ? htfBias

    : "UNAVAILABLE";

  for (const candidate of candidates) {

    const aligned =

      (

        candidate.direction === "LONG" &&

        validHTFBias === "BULLISH"

      ) ||

      (

        candidate.direction === "SHORT" &&

        validHTFBias === "BEARISH"

      );

    const conflicting =

      (

        candidate.direction === "LONG" &&

        validHTFBias === "BEARISH"

      ) ||

      (

        candidate.direction === "SHORT" &&

        validHTFBias === "BULLISH"

      );

    if (aligned) {

      candidate.score += 8;

      candidate.htfAlignment = "ALIGNED";

    } else if (conflicting) {

      // HTF conflict reduces confidence but does

      // not cancel a genuine reversal candidate.

      candidate.score -= 5;

      candidate.htfAlignment = "CONFLICTING";

    } else {

      candidate.htfAlignment = "NEUTRAL";

    }

    candidate.score = Math.max(

      0,

      Math.min(100, candidate.score)

    );

  }

  candidates.sort(

    (a, b) => b.score - a.score

  );

  // ----------------------------------------

  // FINAL TECHNICAL INTELLIGENCE OUTPUT

  // ----------------------------------------

  return {

    status: "AVAILABLE",

    price: latest.close,

    candleTime: latest.time,

    ema9,

    ema20,

    ema50,

    ema200,

    rsi: rsi14,

    atr: atr14,

    support,

    resistance,

    volumeRatio,

    candleBodyRatio: bodyRatio,

    candleRange,

    structure,

    higherTimeframeBias: validHTFBias,

    longTermBias,

    bullishBOS,

    bearishBOS,

    bullishCHOCH,

    bearishCHOCH,

    bullishSweep,

    bearishSweep,

    bullishMomentum,

    bearishMomentum,

    bullishDisplacement,

    bearishDisplacement,

    bullishRejection,

    bearishRejection,

    structureSwings: {

      highs: swings.highs,

      lows: swings.lows

    },

    fairValueGaps: findFVG(

      candles.slice(-50)

    ),

    candidates,

    bias: trendBias

  };

}


// ========================================
// MARKET FLOW INTELLIGENCE LANE
// ========================================

async function flowAnalysis(symbol) {
  try {
    if (!Object.hasOwn(SYMBOLS, symbol)) {
      throw new Error("Unsupported trading symbol");
    }

    const book = await cached(
      `book:${symbol}`,
      10000,
      () => fetchJSON(
        `https://api.exchange.coinbase.com/products/` +
        `${SYMBOLS[symbol]}/book?level=2`
      )
    );

    if (
      !book ||
      !Array.isArray(book.bids) ||
      !Array.isArray(book.asks) ||
      !book.bids.length ||
      !book.asks.length
    ) {
      throw new Error("Order book unavailable");
    }

    function normalizeLevels(levels) {
      return levels
        .map(row => ({
          price: Number(row?.[0]),
          quantity: Number(row?.[1])
        }))
        .filter(row =>
          Number.isFinite(row.price) &&
          Number.isFinite(row.quantity) &&
          row.price > 0 &&
          row.quantity > 0
        )
        .sort((a, b) => b.price - a.price);
    }

    const bids = normalizeLevels(book.bids);
    const asks = normalizeLevels(book.asks)
      .sort((a, b) => a.price - b.price);

    if (!bids.length || !asks.length) {
      throw new Error("No valid order book levels");
    }

    const bestBid = bids[0].price;
    const bestAsk = asks[0].price;

    if (
      bestBid <= 0 ||
      bestAsk <= 0 ||
      bestAsk <= bestBid
    ) {
      throw new Error("Invalid or crossed order book");
    }

    const mid = (bestBid + bestAsk) / 2;

    if (!Number.isFinite(mid) || mid <= 0) {
      throw new Error("Invalid order book midpoint");
    }

    // Compare displayed liquidity within 0.5%
    // of the current midpoint.

    const bidLevels = bids.filter(
      row => row.price >= mid * 0.995
    );

    const askLevels = asks.filter(
      row => row.price <= mid * 1.005
    );

    const bidLiquidity = bidLevels.reduce(
      (sum, row) =>
        sum + row.price * row.quantity,
      0
    );

    const askLiquidity = askLevels.reduce(
      (sum, row) =>
        sum + row.price * row.quantity,
      0
    );

    const total = bidLiquidity + askLiquidity;

    if (
      !Number.isFinite(total) ||
      total <= 0
    ) {
      throw new Error("Invalid order book liquidity");
    }

    const imbalance =
      (bidLiquidity - askLiquidity) / total;

    const spreadPercent =
      (bestAsk - bestBid) / mid * 100;

    if (
      !Number.isFinite(imbalance) ||
      !Number.isFinite(spreadPercent)
    ) {
      throw new Error("Invalid order book metrics");
    }

    return {
      status: "AVAILABLE",
      source: "Coinbase spot order book",

      bias:
        imbalance > 0.15
          ? "BULLISH"
          : imbalance < -0.15
            ? "BEARISH"
            : "NEUTRAL",

      imbalance: round(imbalance * 100),

      bidLiquidity: round(bidLiquidity),
      askLiquidity: round(askLiquidity),

      spreadPercent: round(
        spreadPercent,
        4
      ),

      bestBid: round(bestBid),
      bestAsk: round(bestAsk),
      midpoint: round(mid),

      bidLevels: bidLevels.length,
      askLevels: askLevels.length,

      updatedAt: now(),

      note:
        "Displayed liquidity snapshot, not executed order flow"
    };

  } catch (error) {
    return {
      status: "UNAVAILABLE",
      bias: "UNKNOWN",
      reason: error.message
    };
  }
}


// ========================================
// NEWS INTELLIGENCE LANE
// ========================================

async function newsAnalysis(symbol) {
  const keywords = {
    BTCUSDT: "Bitcoin",
    ETHUSDT: "Ethereum",
    PAXGUSDT: "Gold PAX Gold"
  };

  const keyword = keywords[symbol];

  if (!keyword) {
    return {
      status: "UNAVAILABLE",
      bias: "UNKNOWN",
      articles: [],
      reason: "Unsupported trading symbol"
    };
  }

  try {
    return await cached(
      `news:${symbol}`,
      300000,
      async () => {
        const query = new URLSearchParams({
          query: keyword,
          mode: "ArtList",
          maxrecords: "10",
          format: "json",
          sort: "DateDesc",
          timespan: "24h"
        });

        const data = await fetchJSON(
          `https://api.gdeltproject.org/api/v2/doc/doc?${query}`
        );

        const rawArticles =
          Array.isArray(data.articles)
            ? data.articles
            : [];

        const articles = rawArticles
          .filter(article =>
            article &&
            typeof article.title === "string" &&
            article.title.trim().length > 0
          )
          .map(article => ({
            title: article.title.trim().slice(0, 500),

            url:
              typeof article.url === "string" &&
              /^https?:\/\//i.test(article.url)
                ? article.url
                : null,

            source:
              typeof article.domain === "string"
                ? article.domain
                : null,

            publishedAt:
              typeof article.seendate === "string"
                ? article.seendate
                : null
          }))
          .slice(0, 10);

        return {
          status: articles.length
            ? "CONTEXT_ONLY"
            : "UNAVAILABLE",

          bias: "UNKNOWN",

          articles,

          updatedAt: now(),

          note:
            "News headlines are context only; directional sentiment is not verified"
        };
      }
    );

  } catch (error) {
    return {
      status: "UNAVAILABLE",
      bias: "UNKNOWN",
      articles: [],
      reason: error.message
    };
  }
}


// ========================================
// MACRO INTELLIGENCE LANE
// ========================================

async function macroAnalysis() {
  const apiKey = process.env.FRED_API_KEY;

  if (!apiKey) {
    return {
      status: "UNAVAILABLE",
      bias: "UNKNOWN",
      indicators: [],
      reason: "FRED_API_KEY not configured"
    };
  }

  try {
    return await cached(
      "macro",
      3600000,
      async () => {

        async function series(seriesId) {
          const query = new URLSearchParams({
            series_id: seriesId,
            api_key: apiKey,
            file_type: "json",
            sort_order: "desc",
            limit: "10"
          });

          const data = await fetchJSON(
            `https://api.stlouisfed.org/fred/series/observations?${query}`
          );

          if (!Array.isArray(data.observations)) {
            throw new Error(
              `Invalid FRED response for ${seriesId}`
            );
          }

          return data.observations
            .filter(item =>
              item &&
              item.value !== "." &&
              Number.isFinite(Number(item.value))
            )
            .map(item => ({
              date: item.date,
              value: Number(item.value)
            }))
            .slice(0, 2);
        }

        const definitions = [
          {
            id: "DFF",
            name: "Federal Funds Rate"
          },
          {
            id: "DGS10",
            name: "US 10-Year Yield"
          },
          {
            id: "DTWEXBGS",
            name: "US Dollar Index"
          }
        ];

        // One failed series must not destroy
        // the successful observations from others.

        const results = await Promise.allSettled(
          definitions.map(item => series(item.id))
        );

        const indicators = results.map(
          (result, index) => ({
            name: definitions[index].name,

            observations:
              result.status === "fulfilled"
                ? result.value
                : [],

            status:
              result.status === "fulfilled"
                ? result.value.length
                  ? "AVAILABLE"
                  : "NO_DATA"
                : "UNAVAILABLE"
          })
        );

        const available = indicators.filter(
          item =>
            item.status === "AVAILABLE"
        );

        return {
          status: available.length
            ? "CONTEXT_ONLY"
            : "UNAVAILABLE",

          bias: "UNKNOWN",

          indicators,

          updatedAt: now(),

          note:
            "Macro observations may be delayed; no automatic directional trading bias is inferred"
        };
      }
    );

  } catch (error) {
    return {
      status: "UNAVAILABLE",
      bias: "UNKNOWN",
      indicators: [],
      reason: error.message
    };
  }
}



// ========================================
// RISK MANAGEMENT + PENDING SETUP ENGINE
// ========================================

const PENDING_SETUP_CONFIG = Object.freeze({
  maxAgeMs: 60 * 60 * 1000,
  maxSetups: 500,
  swingStrength: 2,
  retestAtrTolerance: 0.20,
  stopAtrBuffer: 0.20,
  minRiskAtr: 0.25,
  maxRiskAtr: 4,
  minimumTargetRisk: 0.75
});

function riskRound(value) {
  return Number(Number(value).toFixed(6));
}

function getSetupExpiry(setup) {
  return (
    Number.isFinite(setup.createdAt) &&
    now() - setup.createdAt > PENDING_SETUP_CONFIG.maxAgeMs
  );
}

function cancelPendingSetup(setup, reason) {
  setup.stage = "CANCELLED";
  setup.cancelReason = reason;
  setup.cancelledAt = now();
  return setup;
}

function getStructureLevels(candles, direction, entry) {
  if (!Array.isArray(candles) || candles.length < 20) {
    return [];
  }

  const swings = findSwings(
    candles.slice(0, -1),
    PENDING_SETUP_CONFIG.swingStrength
  );

  const source = direction === "LONG"
    ? swings.highs
    : swings.lows;

  return source
    .map(s => s.price)
    .filter(price =>
      Number.isFinite(price) &&
      (
        direction === "LONG"
          ? price > entry
          : price < entry
      )
    )
    .sort((a, b) =>
      direction === "LONG" ? a - b : b - a
    )
    .filter((price, index, array) =>
      index === 0 ||
      Math.abs(price - array[index - 1]) >
        Math.abs(entry) * 0.0005
    );
}

function createLevels(
  direction,
  entry,
  technical,
  type,
  context = {}
) {
  if (
    !["LONG", "SHORT"].includes(direction) ||
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !technical ||
    !Number.isFinite(technical.atr) ||
    technical.atr <= 0
  ) {
    return null;
  }

  const isLong = direction === "LONG";
  const volatility = technical.atr;

  let stopLoss = context.stopLossOverride;

  if (!Number.isFinite(stopLoss)) {
    const structuralLevel = isLong
      ? technical.support
      : technical.resistance;

    if (
      Number.isFinite(structuralLevel) &&
      (
        isLong
          ? structuralLevel < entry
          : structuralLevel > entry
      )
    ) {
      stopLoss = isLong
        ? structuralLevel -
          volatility * PENDING_SETUP_CONFIG.stopAtrBuffer
        : structuralLevel +
          volatility * PENDING_SETUP_CONFIG.stopAtrBuffer;
    } else {
      stopLoss = isLong
        ? entry - volatility * 1.5
        : entry + volatility * 1.5;
    }
  }

  if (
    !Number.isFinite(stopLoss) ||
    stopLoss <= 0 ||
    (isLong && stopLoss >= entry) ||
    (!isLong && stopLoss <= entry)
  ) {
    return null;
  }

  const risk = Math.abs(entry - stopLoss);

  if (
    risk < volatility * PENDING_SETUP_CONFIG.minRiskAtr ||
    risk > volatility * PENDING_SETUP_CONFIG.maxRiskAtr
  ) {
    return null;
  }

  // Structural target levels
  const structuralTargets = getStructureLevels(
    context.candles,
    direction,
    entry
  ).filter(level =>
    Math.abs(level - entry) >=
      risk * PENDING_SETUP_CONFIG.minimumTargetRisk
  );

  const fallbackTargets = [
    1.5,
    2.5,
    3.5,
    5
  ].map(multiplier =>
    isLong
      ? entry + risk * multiplier
      : entry - risk * multiplier
  );

  const targets = [];

  for (let i = 0; i < 4; i++) {
    const structuralTarget = structuralTargets[i];

    const fallbackTarget = fallbackTargets[i];

    let target = structuralTarget;

    if (!Number.isFinite(target)) {
      target = fallbackTarget;
    }

    if (
      !Number.isFinite(target) ||
      target <= 0 ||
      (isLong && target <= entry) ||
      (!isLong && target >= entry)
    ) {
      continue;
    }

    targets.push({
      price: riskRound(target),
      rr: riskRound(Math.abs(target - entry) / risk),
      source: Number.isFinite(structuralTarget)
        ? "STRUCTURE"
        : "RISK_FALLBACK"
    });
  }

  if (targets.length < 2) {
    return null;
  }

  return {
    entry: riskRound(entry),
    stopLoss: riskRound(stopLoss),

    takeProfit1: targets[0].price,
    takeProfit2: targets[1].price,
    takeProfit3: targets[2]?.price ?? null,
    takeProfit4: targets[3]?.price ?? null,

    targetDetails: targets,

    riskReward: targets[1].rr,
    riskDistance: riskRound(risk),

    stopSource: Number.isFinite(context.stopLossOverride)
      ? "STRUCTURAL_SWING"
      : "TECHNICAL_STRUCTURE",

    targetSource: structuralTargets.length
      ? "STRUCTURE_WITH_FALLBACK"
      : "RISK_FALLBACK"
  };
}


// ========================================
// 15M SETUP DETECTION
// ========================================

function detectPendingSetupTrigger(
  candles,
  technical,
  htfBias
) {
  if (
    !Array.isArray(candles) ||
    candles.length < 60 ||
    !technical ||
    !Number.isFinite(technical.atr) ||
    technical.atr <= 0
  ) {
    return null;
  }

  const latest = candles.at(-1);
  const previous = candles.at(-2);

  if (!latest || !previous) {
    return null;
  }

  const common = {
    candleTime: latest.time,
    confirmAfterTime: latest.time + 900,
    referenceBias: htfBias,
    createdAt: now()
  };

  // 1. Liquidity sweep
  // Sweep direction is not forced by HTF bias.
  // A valid reversal can happen against the higher trend.

  if (technical.bullishSweep) {
    return {
      ...common,
      direction: "LONG",
      setupType: "LIQUIDITY_SWEEP",
      stage: "SWEEP_DETECTED",
      triggerPrice: latest.low,
      invalidationPrice: latest.low,
      referenceLevel: technical.support
    };
  }

  if (technical.bearishSweep) {
    return {
      ...common,
      direction: "SHORT",
      setupType: "LIQUIDITY_SWEEP",
      stage: "SWEEP_DETECTED",
      triggerPrice: latest.high,
      invalidationPrice: latest.high,
      referenceLevel: technical.resistance
    };
  }

  // 2. Consolidation breakout

  const recent = candles.slice(-14, -2);

  if (recent.length < 10) {
    return null;
  }

  const baseHigh = Math.max(
    ...recent.map(c => c.high)
  );

  const baseLow = Math.min(
    ...recent.map(c => c.low)
  );

  const compactBase =
    baseHigh - baseLow <= technical.atr * 3;

  const bullishBreakout =
    compactBase &&
    previous.close <= baseHigh &&
    latest.close > baseHigh &&
    latest.close > latest.open &&
    latest.close > previous.high;

  const bearishBreakout =
    compactBase &&
    previous.close >= baseLow &&
    latest.close < baseLow &&
    latest.close < latest.open &&
    latest.close < previous.low;

  if (bullishBreakout) {
    return {
      ...common,
      direction: "LONG",
      setupType: "TREND_CONTINUATION",
      stage: "BREAKOUT_DETECTED",
      triggerPrice: baseHigh,
      invalidationPrice: baseLow,
      referenceLevel: baseHigh
    };
  }

  if (bearishBreakout) {
    return {
      ...common,
      direction: "SHORT",
      setupType: "TREND_CONTINUATION",
      stage: "BREAKOUT_DETECTED",
      triggerPrice: baseLow,
      invalidationPrice: baseHigh,
      referenceLevel: baseLow
    };
  }

  return null;
}


// ========================================
// 5M STRUCTURE CONFIRMATION
// ========================================

function confirmPendingStructure(setup, candles) {
  if (
    !setup ||
    !Array.isArray(candles) ||
    candles.length < 30
  ) {
    return null;
  }

  if (getSetupExpiry(setup)) {
    return cancelPendingSetup(setup, "SETUP_EXPIRED");
  }

  const latest = candles.at(-1);
  const previous = candles.at(-2);
  const volatility = atr(candles);

  if (
    !latest ||
    !previous ||
    !Number.isFinite(volatility) ||
    volatility <= 0
  ) {
    return setup;
  }

  // Invalidation of original liquidity sweep / breakout

  if (
    Number.isFinite(setup.invalidationPrice)
  ) {
    if (
      setup.direction === "LONG" &&
      latest.close < setup.invalidationPrice
    ) {
      return cancelPendingSetup(
        setup,
        "BULLISH_SETUP_INVALIDATED"
      );
    }

    if (
      setup.direction === "SHORT" &&
      latest.close > setup.invalidationPrice
    ) {
      return cancelPendingSetup(
        setup,
        "BEARISH_SETUP_INVALIDATED"
      );
    }
  }

  // Wait for the 15M setup candle to complete.

  if (
    latest.time < setup.confirmAfterTime
  ) {
    return setup;
  }

  const swings = findSwings(
    candles.slice(0, -1),
    PENDING_SETUP_CONFIG.swingStrength
  );

  // Sweep -> 5M BOS

  if (setup.stage === "SWEEP_DETECTED") {
    if (setup.direction === "LONG") {
      const swing = swings.highs
        .filter(s =>
          s.confirmationTime >= setup.confirmAfterTime &&
          s.confirmationTime < latest.time
        )
        .at(-1);

      if (
        swing &&
        previous.close <= swing.price &&
        latest.close > swing.price &&
        latest.close > latest.open
      ) {
        setup.stage = "BOS_CONFIRMED";
        setup.brokenLevel = swing.price;
        setup.bosTime = latest.time;
      }
    }

    if (setup.direction === "SHORT") {
      const swing = swings.lows
        .filter(s =>
          s.confirmationTime >= setup.confirmAfterTime &&
          s.confirmationTime < latest.time
        )
        .at(-1);

      if (
        swing &&
        previous.close >= swing.price &&
        latest.close < swing.price &&
        latest.close < latest.open
      ) {
        setup.stage = "BOS_CONFIRMED";
        setup.brokenLevel = swing.price;
        setup.bosTime = latest.time;
      }
    }

    return setup;
  }

  // Breakout confirmation must be followed by a later retest.

  if (setup.stage === "BREAKOUT_DETECTED") {
    if (latest.time <= setup.confirmAfterTime) {
      return setup;
    }

    const level = setup.triggerPrice;
    const tolerance = volatility *
      PENDING_SETUP_CONFIG.retestAtrTolerance;

    if (setup.direction === "LONG") {
      const retest =
        latest.low <= level + tolerance &&
        latest.close > level &&
        latest.close > latest.open;

      if (retest) {
        setup.stage = "PULLBACK_CONFIRMED";
        setup.brokenLevel = level;
        setup.pullbackTime = latest.time;
        setup.entryReference = latest.close;
      }
    }

    if (setup.direction === "SHORT") {
      const retest =
        latest.high >= level - tolerance &&
        latest.close < level &&
        latest.close < latest.open;

      if (retest) {
        setup.stage = "PULLBACK_CONFIRMED";
        setup.brokenLevel = level;
        setup.pullbackTime = latest.time;
        setup.entryReference = latest.close;
      }
    }

    return setup;
  }

  // BOS -> subsequent 5M pullback retest

  if (setup.stage === "BOS_CONFIRMED") {
    if (latest.time <= setup.bosTime) {
      return setup;
    }

    const level = setup.brokenLevel;
    const tolerance = volatility *
      PENDING_SETUP_CONFIG.retestAtrTolerance;

    if (setup.direction === "LONG") {
      const retest =
        latest.low <= level + tolerance &&
        latest.close > level &&
        latest.close > latest.open;

      if (retest) {
        setup.stage = "PULLBACK_CONFIRMED";
        setup.pullbackTime = latest.time;
        setup.entryReference = latest.close;
      }
    }

    if (setup.direction === "SHORT") {
      const retest =
        latest.high >= level - tolerance &&
        latest.close < level &&
        latest.close < latest.open;

      if (retest) {
        setup.stage = "PULLBACK_CONFIRMED";
        setup.pullbackTime = latest.time;
        setup.entryReference = latest.close;
      }
    }
  }

  return setup;
}


// ========================================
// 1M ENTRY VALIDATION
// ========================================

function validatePendingEntry(
  setup,
  fiveCandles,
  oneMinuteCandles
) {
  if (
    !setup ||
    setup.stage !== "PULLBACK_CONFIRMED" ||
    !Array.isArray(fiveCandles) ||
    !Array.isArray(oneMinuteCandles) ||
    fiveCandles.length < 30 ||
    oneMinuteCandles.length < 30
  ) {
    return setup;
  }

  if (getSetupExpiry(setup)) {
    return cancelPendingSetup(setup, "SETUP_EXPIRED");
  }

  const latest = oneMinuteCandles.at(-1);
  const previous = oneMinuteCandles.at(-2);

  const validationSwings = findSwings(
    oneMinuteCandles.slice(0, -1),
    PENDING_SETUP_CONFIG.swingStrength
  );

  const stopSwings = findSwings(
    fiveCandles.slice(0, -1),
    PENDING_SETUP_CONFIG.swingStrength
  );

  const atr5 = atr(fiveCandles);

  if (
    !latest ||
    !previous ||
    !Number.isFinite(atr5) ||
    atr5 <= 0
  ) {
    return setup;
  }

  // 1M confirmation must happen after 5M pullback.

  if (latest.time <= setup.pullbackTime) {
    return setup;
  }

  let entryConfirmed = false;
  let stopLoss = null;

  if (setup.direction === "LONG") {
    const swingHigh = validationSwings.highs
      .filter(s =>
        s.confirmationTime < latest.time &&
        s.time >= setup.pullbackTime
      )
      .at(-1);

    const swingLow = stopSwings.lows
      .filter(s =>
        s.confirmationTime <= setup.pullbackTime
      )
      .at(-1);

    if (!swingHigh || !swingLow) {
      return setup;
    }

    entryConfirmed =
      previous.close <= swingHigh.price &&
      latest.close > swingHigh.price &&
      latest.close > latest.open;

    stopLoss =
      swingLow.price -
      atr5 * PENDING_SETUP_CONFIG.stopAtrBuffer;

    if (
      !entryConfirmed ||
      stopLoss <= 0 ||
      stopLoss >= latest.close
    ) {
      return setup;
    }
  }

  if (setup.direction === "SHORT") {
    const swingLow = validationSwings.lows
      .filter(s =>
        s.confirmationTime < latest.time &&
        s.time >= setup.pullbackTime
      )
      .at(-1);

    const swingHigh = stopSwings.highs
      .filter(s =>
        s.confirmationTime <= setup.pullbackTime
      )
      .at(-1);

    if (!swingLow || !swingHigh) {
      return setup;
    }

    entryConfirmed =
      previous.close >= swingLow.price &&
      latest.close < swingLow.price &&
      latest.close < latest.open;

    stopLoss =
      swingHigh.price +
      atr5 * PENDING_SETUP_CONFIG.stopAtrBuffer;

    if (
      !entryConfirmed ||
      stopLoss <= latest.close
    ) {
      return setup;
    }
  }

  if (!entryConfirmed) {
    return setup;
  }

  const entry = latest.close;

  const technical5 = technicalAnalysis(
    fiveCandles,
    setup.higherTimeframeBias || "NEUTRAL"
  );

  const levels = createLevels(
    setup.direction,
    entry,
    technical5,
    setup.setupType,
    {
      candles: fiveCandles,
      stopLossOverride: stopLoss
    }
  );

  if (!levels) {
    setup.lastValidationFailure =
      "INVALID_RISK_OR_TARGET_STRUCTURE";

    return setup;
  }

  setup.stage = "ENTRY_CONFIRMED";

  setup.entry = levels.entry;
  setup.stopLoss = levels.stopLoss;

  setup.takeProfit1 = levels.takeProfit1;
  setup.takeProfit2 = levels.takeProfit2;
  setup.takeProfit3 = levels.takeProfit3;
  setup.takeProfit4 = levels.takeProfit4;

  setup.targetDetails = levels.targetDetails;
  setup.riskReward = levels.riskReward;
  setup.riskDistance = levels.riskDistance;

  setup.stopSource = levels.stopSource;
  setup.targetSource = levels.targetSource;

  setup.validationTimeframe = "1m";
  setup.validationTime = latest.time;
  setup.confirmedAt = now();

  return setup;
}


// ========================================
// MULTI-TIMEFRAME BIAS
// ========================================

function getPendingEngineBias(daily, fourHour, oneHour) {
  const values = [
    higherBias(daily),
    higherBias(fourHour),
    higherBias(oneHour)
  ];

  const bullish = values.filter(
    value => value === "BULLISH"
  ).length;

  const bearish = values.filter(
    value => value === "BEARISH"
  ).length;

  if (bullish > bearish) return "BULLISH";
  if (bearish > bullish) return "BEARISH";

  return "NEUTRAL";
}


// ========================================
// MAIN PENDING SETUP ENGINE
// ========================================

async function updatePendingSetupEngine(symbol) {
  const [
    dailyCandles,
    fourHourCandles,
    oneHourCandles,
    fifteenCandles,
    fiveCandles,
    oneMinuteCandles
  ] = await Promise.all([
    getCandles(symbol, "1d", 120),
    getCandles(symbol, "4h", 120),
    getCandles(symbol, "1h", 120),
    getCandles(symbol, "15m", 120),
    getCandles(symbol, "5m", 120),
    getCandles(symbol, "1m", 120)
  ]);

  if (
    !Array.isArray(fifteenCandles) ||
    !Array.isArray(fiveCandles) ||
    !Array.isArray(oneMinuteCandles) ||
    fifteenCandles.length < 60 ||
    fiveCandles.length < 30 ||
    oneMinuteCandles.length < 30
  ) {
    return [];
  }

  const bias = getPendingEngineBias(
    dailyCandles,
    fourHourCandles,
    oneHourCandles
  );

  // 15M setup detection.
  // HTF bias is context, not an absolute direction filter.

  const technical15 = technicalAnalysis(
    fifteenCandles,
    bias
  );

  const trigger = detectPendingSetupTrigger(
    fifteenCandles,
    technical15,
    bias
  );

  if (trigger) {
    const key =
      `${symbol}:${trigger.setupType}:${trigger.direction}:${trigger.candleTime}`;

    if (!pendingSetups.has(key)) {
      pendingSetups.set(key, {
        ...trigger,
        symbol,
        higherTimeframeBias: bias,
        createdAt: now()
      });
    }
  }

  // Update existing setups.

  for (const [key, setup] of pendingSetups.entries()) {
    if (setup.symbol !== symbol) {
      continue;
    }

    if (
      setup.stage === "ENTRY_CONFIRMED" ||
      setup.stage === "CANCELLED"
    ) {
      continue;
    }

    if (getSetupExpiry(setup)) {
      cancelPendingSetup(setup, "SETUP_EXPIRED");
      pendingSetups.set(key, setup);
      continue;
    }

    if (
      setup.stage === "SWEEP_DETECTED" ||
      setup.stage === "BREAKOUT_DETECTED" ||
      setup.stage === "BOS_CONFIRMED"
    ) {
      confirmPendingStructure(
        setup,
        fiveCandles
      );
    }

    if (setup.stage === "PULLBACK_CONFIRMED") {
      validatePendingEntry(
        setup,
        fiveCandles,
        oneMinuteCandles
      );
    }

    pendingSetups.set(key, setup);
  }

  // Keep storage bounded.

  while (pendingSetups.size > PENDING_SETUP_CONFIG.maxSetups) {
    const oldestKey = pendingSetups.keys().next().value;
    pendingSetups.delete(oldestKey);
  }

  return [...pendingSetups.values()].filter(
    setup =>
      setup.symbol === symbol &&
      setup.stage !== "CANCELLED"
  );
}

// ========================================
// ADVANCE OPPORTUNITY PLANNING
// ========================================

function buildScenarios(technical, price) {
  const volatility = technical.atr;

  function scenario(direction, trigger, type) {
    const levels = createLevels(
      direction,
      trigger,
      technical,
      type
    );

    if (!levels) {
      return null;
    }

    return {
      direction,
      type,
      status: "AWAITING_CONFIRMATION",
      trigger: round(trigger, 6),
      entryZoneLow: round(
        trigger - volatility * 0.15,
        6
      ),
      entryZoneHigh: round(
        trigger + volatility * 0.15,
        6
      ),
      ...levels,
      distancePercent: round(
        Math.abs(trigger - price) / price * 100
      ),
      condition: direction === "LONG"
        ? "Wait for bullish confirmation at trigger"
        : "Wait for bearish confirmation at trigger"
    };
  }

  return [
    scenario(
      "LONG",
      technical.resistance + volatility * 0.1,
      "BREAKOUT"
    ),
    scenario(
      "SHORT",
      technical.support - volatility * 0.1,
      "BREAKOUT"
    ),
    scenario(
      technical.bias === "BULLISH"
        ? "LONG"
        : "SHORT",
      technical.ema20,
      "PULLBACK"
    )
  ].filter(Boolean);
}

// ========================================
// COMBINED DECISION ENGINE
// ========================================

function buildIndependentStrategies(candles, technical) {
  if (!Array.isArray(candles) || candles.length < 50) {
    return [];
  }

  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  const price = last.close;
  const atrValue = technical.atr;
  const rsiValue = technical.rsi;
  const ema20 = technical.ema20;
  const ema50 = technical.ema50;

  if (
    !Number.isFinite(price) ||
    !Number.isFinite(atrValue) ||
    atrValue <= 0
  ) {
    return [];
  }

  const signals = [];

  function addSignal(strategy, direction, reason, score) {
    signals.push({
      strategy,
      direction,
      reason,
      score,
      entry: price,
      timeframeStatus: "SETUP_DETECTED",
      confirmationRequired: true
    });
  }

  // 1. EMA TREND
  if (
    Number.isFinite(ema20) &&
    Number.isFinite(ema50)
  ) {
    if (price > ema20 && ema20 > ema50) {
      addSignal(
        "EMA_TREND",
        "LONG",
        "Price and EMA alignment bullish",
        70
      );
    }

    if (price < ema20 && ema20 < ema50) {
      addSignal(
        "EMA_TREND",
        "SHORT",
        "Price and EMA alignment bearish",
        70
      );
    }
  }

  // 2. RSI REVERSAL
  if (Number.isFinite(rsiValue)) {
    if (rsiValue <= 30) {
      addSignal(
        "RSI_REVERSAL",
        "LONG",
        "RSI oversold condition",
        65
      );
    }

    if (rsiValue >= 70) {
      addSignal(
        "RSI_REVERSAL",
        "SHORT",
        "RSI overbought condition",
        65
      );
    }
  }

  // 3. MOMENTUM
  if (Number.isFinite(previous.close)) {
    if (
      price > previous.close &&
      last.close > last.open
    ) {
      addSignal(
        "MOMENTUM",
        "LONG",
        "Bullish candle momentum",
        60
      );
    }

    if (
      price < previous.close &&
      last.close < last.open
    ) {
      addSignal(
        "MOMENTUM",
        "SHORT",
        "Bearish candle momentum",
        60
      );
    }
  }

  // 4. SUPPORT / RESISTANCE BREAKOUT
  const resistance = technical.resistance;
  const support = technical.support;

  if (
    Number.isFinite(resistance) &&
    previous.close <= resistance &&
    price > resistance
  ) {
    addSignal(
      "RESISTANCE_BREAKOUT",
      "LONG",
      "Price crossed above resistance",
      75
    );
  }

  if (
    Number.isFinite(support) &&
    previous.close >= support &&
    price < support
  ) {
    addSignal(
      "SUPPORT_BREAKDOWN",
      "SHORT",
      "Price crossed below support",
      75
    );
  }

  return signals;
}

async function buildMultiTimeframeAnalysis(symbol) {
  const timeframes = ["1d", "4h", "1h", "15m", "5m"];

  const higherTimeframes = {
    "1d": "1d",
    "4h": "1d",
    "1h": "4h",
    "15m": "1h",
    "5m": "1h"
  };

  const results = await Promise.all(
    timeframes.map(async interval => {
      try {
        const candles = await getCandles(
          symbol,
          interval,
          250
        );

        return [interval, candles];
      } catch (error) {
        return [interval, null];
      }
    })
  );

  const candleMap = Object.fromEntries(results);
  const analysis = {};

  for (const interval of timeframes) {
    const candles = candleMap[interval];

    if (!candles || candles.length < 50) {
      analysis[interval] = {
        status: "DATA_UNAVAILABLE",
        strategies: []
      };
      continue;
    }

    try {
      const higherInterval = higherTimeframes[interval];
      const higherCandles =
        candleMap[higherInterval] || candles;

      const technical = technicalAnalysis(
        candles,
        higherBias(higherCandles)
      );

      analysis[interval] = {
        status: "AVAILABLE",
        marketBias: technical.bias,
        marketStructure: technical.structure,
        strategies: buildIndependentStrategies(
          candles,
          technical
        )
      };
    } catch (error) {
      analysis[interval] = {
        status: "ANALYSIS_ERROR",
        strategies: []
      };
    }
  }

  return analysis;
}

function buildConfluenceSummary(multiTimeframe) {
  const longFactors = [];
  const shortFactors = [];

  const marketBiases = {};

  for (const [timeframe, data] of Object.entries(multiTimeframe)) {
    marketBiases[timeframe] =
      data.status === "AVAILABLE"
        ? data.marketBias
        : "UNAVAILABLE";

    if (data.status !== "AVAILABLE") continue;

    if (data.marketBias === "BULLISH") {
      longFactors.push(`${timeframe} bullish`);
    }

    if (data.marketBias === "BEARISH") {
      shortFactors.push(`${timeframe} bearish`);
    }
  }

  return {
    longFactors,
    shortFactors,
    marketBiases
  };
}
function multiTimeframeGate(confluence, interval, direction) {
  const requiredTimeframes = {
    "1m": ["1d", "4h", "1h"],
    "5m": ["1d", "4h", "1h"],
    "15m": ["1d", "4h", "1h"],
    "1h": ["1d", "4h"],
    "4h": ["1d"],
    "6h": ["1d"],
    "1d": []
  };

  const required = requiredTimeframes[interval] || [];
  const biases = confluence?.marketBiases || {};

  if (!required.length) {
    return { allowed: true, reason: null };
  }

  const available = required
    .map(timeframe => biases[timeframe])
    .filter(bias =>
      bias === "BULLISH" || bias === "BEARISH"
    );

  if (!available.length) {
    return {
      allowed: false,
      reason: "Higher timeframe data unavailable"
    };
  }

  const hasBullish = available.includes("BULLISH");
  const hasBearish = available.includes("BEARISH");

  if (hasBullish && hasBearish) {
    return {
      allowed: false,
      reason: "Higher timeframe trend conflict"
    };
  }

  if (direction === "LONG" && hasBearish) {
    return {
      allowed: false,
      reason: "LONG blocked: higher timeframe bearish"
    };
  }

  if (direction === "SHORT" && hasBullish) {
    return {
      allowed: false,
      reason: "SHORT blocked: higher timeframe bullish"
    };
  }

  const aligned = direction === "LONG"
    ? hasBullish
    : hasBearish;

  if (!aligned) {
    return {
      allowed: false,
      reason: "No aligned higher timeframe trend"
    };
  }

  return { allowed: true, reason: null };
}

function decide(
  technical,
  flow,
  price,
  mode,
  confluence = null,
  interval = null
) {
  const scenarios = buildScenarios(
    technical,
    price
  );

  const candidates = technical.candidates.map(
    candidate => ({ ...candidate })
  );

  for (const candidate of candidates) {
    if (flow.status === "AVAILABLE") {
      const aligned =
        (
          candidate.direction === "LONG" &&
          flow.bias === "BULLISH"
        ) ||
        (
          candidate.direction === "SHORT" &&
          flow.bias === "BEARISH"
        );

      const opposed =
        (
          candidate.direction === "LONG" &&
          flow.bias === "BEARISH"
        ) ||
        (
          candidate.direction === "SHORT" &&
          flow.bias === "BULLISH"
        );

      if (aligned) {
        candidate.score += 5;
      }

      if (opposed) {
        candidate.score -= 15;
      }
    }
  }

    let mtfBlockedReason = null;

  if (confluence && interval) {
    const originalCandidateCount = candidates.length;

    const eligibleCandidates = candidates.filter(
      candidate => {
        const gate = multiTimeframeGate(
          confluence,
          interval,
          candidate.direction
        );

        if (!gate.allowed) {
          mtfBlockedReason = gate.reason;
        }

        return gate.allowed;
      }
    );

    candidates.splice(
      0,
      candidates.length,
      ...eligibleCandidates
    );

    if (originalCandidateCount > 0 && candidates.length === 0) {
      mtfBlockedReason =
        mtfBlockedReason ||
        "No candidate aligned with higher timeframe";
    } else {
      mtfBlockedReason = null;
    }
  }

  candidates.sort(
    (a, b) => b.score - a.score
  );

  const best = candidates[0];

  const opposite = best
    ? candidates.find(
      item => item.direction !== best.direction
    )
    : null;

  const threshold =
    mode === "BEST_SETUP" ? 80 : 70;

 let reason =
  mtfBlockedReason ||
  "No confirmed technical opportunity";

  if (
    best &&
    opposite &&
    best.score - opposite.score < 15
  ) {
    reason = "Conflicting technical strategies";
  } else if (best && best.score >= threshold) {
    const distance = Math.abs(
      price - technical.price
    );

    if (distance > technical.atr * 0.75) {
      reason = "Price moved too far from confirmation";
    } else {
      const levels = createLevels(
        best.direction,
        price,
        technical,
        best.type
      );

      if (levels) {
        return {
          direction: best.direction,
          setupType: best.type,
          score: Math.min(best.score, 100),
          reason: best.reason,
          ...levels,
          scenarios
        };
      }

      reason = "Risk conditions are not acceptable";
    }
  } else if (best) {
    reason = "Candidate below confirmation threshold";
  }

  return {
    direction: "WAIT",
    setupType: null,
    score: null,
    entry: null,
    stopLoss: null,
    takeProfit1: null,
    takeProfit2: null,
    riskReward: null,
    reason,
    scenarios
  };
}

// ========================================
// SIGNAL ACCOUNTABILITY
// ========================================

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    return false;
  }

  try {
    await fetchJSON(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: message
        })
      }
    );

    return true;
  } catch {
    return false;
  }
}


async function gradeSignal(signal, candles, livePrice, technical) {
  if (signal.status !== "ACTIVE") {
    return signal;
  }

  const isLong = signal.direction === "LONG";
  const duration = TIMEFRAMES[signal.interval];

  const eligible = candles.filter(
    candle =>
      candle.time >= signal.createdAt &&
      candle.time + duration <= now()
  );

  // Check historical SL / TP first.
  for (const candle of eligible) {
    const stopHit = isLong
      ? candle.low <= signal.stopLoss
      : candle.high >= signal.stopLoss;

    const targetHit = isLong
      ? candle.high >= signal.takeProfit2
      : candle.low <= signal.takeProfit2;

    if (stopHit || targetHit) {
      signal.status = stopHit
        ? "STOP_HIT"
        : "TARGET_HIT";

      signal.closedAt = candle.time + duration;
      return signal;
    }
  }

  // Validate live price.
  const currentPrice = Number(livePrice);

  const validLivePrice =
    Number.isFinite(currentPrice) &&
    currentPrice > 0;

  if (validLivePrice) {
    const stopHit = isLong
      ? currentPrice <= signal.stopLoss
      : currentPrice >= signal.stopLoss;

    const targetHit = isLong
      ? currentPrice >= signal.takeProfit2
      : currentPrice <= signal.takeProfit2;

    if (stopHit || targetHit) {
      signal.status = stopHit
        ? "STOP_HIT"
        : "TARGET_HIT";

      signal.closedAt = now();
      return signal;
    }
  }

    // Validate structure on the designated lower timeframe.
  try {
    const validationInterval =
      VALIDATION_TIMEFRAMES[signal.interval] ||
      signal.interval;

    const validationCandles = await getCandles(
      signal.symbol,
      validationInterval,
      250
    );

    const latestValidation =
      validationCandles.at(-1);

    if (
      latestValidation &&
      latestValidation.time >= signal.createdAt
    ) {
      const validation = getValidationStatus(
        candles,
        validationCandles,
        signal.direction
      );

      signal.validationTimeframe = validationInterval;
      signal.validationStatus = validation.status;
      signal.validationReferenceLevel =
        validation.referenceLevel ?? null;

      if (validation.status === "STRUCTURE_BROKEN") {
        signal.status = "INVALIDATED";
        signal.closedAt = now();
        signal.invalidationReason = validation.reason;
        return signal;
      }
    }
  } catch (error) {
    // If validation data is unavailable, do not invalidate the signal.
  }
    // Expire old signals.
  if (now() >= signal.expiresAt) {
    signal.status = "NO_RESULT";
    signal.closedAt = now();
  }

  return signal;
}
  
function registerSignal(
  symbol,
  interval,
  mode,
  decision,
  candleTime
) {
  const key =
    `${symbol}:${interval}:${mode}:${candleTime}`;

  if (signals.has(key)) {
    return signals.get(key);
  }

  const signal = {
    id: randomUUID(),
    symbol,
    interval,
    mode,
    ...decision,
    createdAt: now(),
    expiresAt: now() + TIMEFRAMES[interval] * 24,
    candleTime,
    status: "ACTIVE",
        entryAlertStatus: "WAITING",
    entryApproachAlertSent: false,
    entryMissedAlertSent: false
  };

  signals.set(key, signal);

  if (signals.size > 2000) {
    const removable = [...signals.entries()]
      .find(([, item]) => item.status !== "ACTIVE");

    if (removable) {
      signals.delete(removable[0]);
    }
  }

  const message =
  `DTI ${signal.direction}\n` +
  `${symbol} | ${interval}\n` +
  `Strategy: ${signal.setupType}\n` +
  `Entry: ${signal.entry}\n` +
  `SL: ${signal.stopLoss}\n` +
  `TP1: ${signal.takeProfit1}\n` +
  `TP2: ${signal.takeProfit2}\n` +
  `Reason: ${signal.reason}`;

queueBrowserAlert(
  `DTI NEW ${signal.direction} SIGNAL`,
  message
);

sendTelegram(message).catch(() => {});
}

// ========================================
// COMPLETE LIVE ANALYSIS
// ========================================

async function analyzeMarket(
  symbol,
  interval,
  mode
) {
  validateSelection(symbol, interval, mode);

  const higherInterval =
    HIGHER_TIMEFRAMES[interval];

  const [
    candles,
    higherCandles,
    price,
    flow,
    news,
    macro
  ] = await Promise.all([
    getCandles(symbol, interval, 250),
    getCandles(symbol, higherInterval, 250),
    getTicker(symbol),
    flowAnalysis(symbol),
    newsAnalysis(symbol),
    macroAnalysis()
  ]);

  const technical = technicalAnalysis(
    candles,
    higherBias(higherCandles)
  );
const independentStrategies =
  buildIndependentStrategies(candles, technical);
  const multiTimeframeAnalysis =
  await buildMultiTimeframeAnalysis(symbol);
  const confluence =
  buildConfluenceSummary(multiTimeframeAnalysis);
  const pendingSetupsForSymbol =
  await updatePendingSetupEngine(symbol);
  for (const signal of signals.values()) {
    if (
      signal.symbol === symbol &&
      signal.interval === interval
    ) {
      const previousStatus = signal.status;

      await gradeSignal(signal, candles, price, technical);
      if (signal.status !== previousStatus) {
        sendTelegram(
          `DTI ${symbol} ${interval}\n` +
          `${signal.direction}: ${signal.status}`
        ).catch(() => {});
      }
    }
  }

    let decision = decide(
    technical,
    flow,
    price,
    mode,
    confluence,
    interval
  );
  let activeSignal = [...signals.values()].find(
    signal =>
      signal.symbol === symbol &&
      signal.interval === interval &&
      signal.mode === mode &&
      signal.status === "ACTIVE"
  );

    if (activeSignal) {
    // Existing active signal takes priority.
    // Do not display a conflicting fresh direction.

    decision = {
      ...decision,
      direction: activeSignal.direction,
      setupType: activeSignal.setupType,
      score: activeSignal.score,
      entry: activeSignal.entry,
      stopLoss: activeSignal.stopLoss,
      takeProfit1: activeSignal.takeProfit1,
      takeProfit2: activeSignal.takeProfit2,
      riskReward: activeSignal.riskReward,
      reason: `Tracking existing ACTIVE ${activeSignal.direction} signal`
    };

  } else if (decision.direction !== "WAIT") {
    const signal = registerSignal(
      symbol,
      interval,
      mode,
      decision,
      technical.candleTime
    );

    if (signal.status === "ACTIVE") {
      activeSignal = signal;
    } else {
      decision = {
        ...decision,
        direction: "WAIT",
        entry: null,
        stopLoss: null,
        takeProfit1: null,
        takeProfit2: null,
        riskReward: null,
        score: null,
        reason: "Signal candle already processed"
      };
    }
  }

  const potentialSetup =
    !activeSignal && decision.direction === "WAIT"
      ? (
          confluence.shortFactors.length > confluence.longFactors.length
            ? decision.scenarios.find(s => s.direction === "SHORT") || null
            : confluence.longFactors.length > confluence.shortFactors.length
              ? decision.scenarios.find(s => s.direction === "LONG") || null
              : null
        )
      : null;

  if (potentialSetup) {
    const alertKey = `${symbol}:${interval}:${mode}`;

    const fingerprint = JSON.stringify([
      potentialSetup.direction,
      potentialSetup.type,
      potentialSetup.trigger,
      potentialSetup.entry,
      potentialSetup.stopLoss,
      potentialSetup.takeProfit1,
      potentialSetup.takeProfit2
    ]);

    if (pendingAlertState.get(alertKey) !== fingerprint) {
      pendingAlertState.set(alertKey, fingerprint);

      const message =
        `⏳ DTI PENDING ENTRY\n\n` +
        `Symbol: ${symbol}\n` +
        `Timeframe: ${interval}\n` +
        `Mode: ${mode}\n` +
        `Direction: ${potentialSetup.direction}\n` +
        `Setup: ${potentialSetup.type}\n\n` +
        `Trigger: ${potentialSetup.trigger}\n` +
        `Entry Zone: ${potentialSetup.entryZoneLow} - ${potentialSetup.entryZoneHigh}\n` +
        `Entry: ${potentialSetup.entry}\n` +
        `Stop Loss: ${potentialSetup.stopLoss}\n` +
        `TP1: ${potentialSetup.takeProfit1}\n` +
        `TP2: ${potentialSetup.takeProfit2}\n` +
        `Risk Reward: ${potentialSetup.riskReward}\n\n` +
        `Condition: ${potentialSetup.condition}\n` +
        `Status: Awaiting Confirmation`;

      sendTelegram(message)
        .then(sent => {
          if (
            !sent &&
            pendingAlertState.get(alertKey) === fingerprint
          ) {
            pendingAlertState.delete(alertKey);
          }
        })
        .catch(() => {
          pendingAlertState.delete(alertKey);
        });
    }
  }

 return {
    symbol,
    interval,
    mode,
    higherInterval,
    price,
    ...decision,
    independentStrategies,
    multiTimeframeAnalysis,
    confluence,
    signalConfidence: decision.score,
    signalQuality: activeSignal
  ? "ACTIVE"
  : decision.direction === "WAIT"
    ? "WAIT"
    : "CANDIDATE",
    marketStructure: technical.structure,
    marketBias: technical.bias,
    activeSignal: activeSignal || null,
    potentialSetup,
    pendingSetups: pendingSetupsForSymbol,
    lanes: {
      technical,
      flow,
      news,
      macro
    },
    candles,
    updatedAt: now(),
    source: "Coinbase spot market",
    note: "Research output, not verified win probability"
  };
}

let signalMonitorRunning = false;



async function monitorActiveSignals() {
  if (signalMonitorRunning) return;

  signalMonitorRunning = true;

  try {
    const activeSignals = [...signals.values()]
      .filter(signal => signal.status === "ACTIVE");

    const groups = new Map();

    for (const signal of activeSignals) {
      const key = `${signal.symbol}:${signal.interval}`;

      if (!groups.has(key)) {
        groups.set(key, []);
      }

      groups.get(key).push(signal);
    }

    for (const group of groups.values()) {
      const first = group[0];

      try {
        const [candles, price] = await Promise.all([
          getCandles(first.symbol, first.interval, 250),
          getTicker(first.symbol)
        ]);

        const currentPrice = Number(price);

        if (
          !Number.isFinite(currentPrice) ||
          currentPrice <= 0
        ) {
          continue;
        }

        for (const signal of group) {
          const previousStatus = signal.status;
          const entry = Number(signal.entry);

          if (
            signal.status === "ACTIVE" &&
            Number.isFinite(entry) &&
            entry > 0
          ) {
            const isLong = signal.direction === "LONG";

            const distance =
              Math.abs(currentPrice - entry) / entry;

            const reached = isLong
              ? currentPrice <= entry
              : currentPrice >= entry;

            const missed = isLong
              ? currentPrice >= entry * 1.005
              : currentPrice <= entry * 0.995;

            const approaching = distance <= 0.0015;

            const alertStatus =
              signal.entryAlertStatus || "WAITING";

            // ENTRY REACHED
            if (
              reached &&
              !["REACHED", "MISSED"].includes(alertStatus)
            ) {
              signal.entryAlertStatus = "REACHED";

              queueBrowserAlert(
                "DTI ENTRY REACHED",
                `${signal.symbol} | ${signal.interval} | ${signal.direction} | Entry: ${entry} | Current: ${currentPrice}`
              );

              sendTelegram(
                `🎯 DTI ENTRY REACHED\n` +
                `${signal.symbol} | ${signal.interval}\n` +
                `${signal.direction}\n` +
                `Entry: ${entry}\n` +
                `Current: ${currentPrice}`
              ).catch(() => {});
            }

            // ENTRY MISSED
            else if (
              missed &&
              !["REACHED", "MISSED"].includes(alertStatus)
            ) {
              signal.entryAlertStatus = "MISSED";

              queueBrowserAlert(
                "DTI ENTRY MISSED",
                `${signal.symbol} | ${signal.interval} | ${signal.direction} | Entry: ${entry} | Current: ${currentPrice}`
              );

              sendTelegram(
                `⚠️ DTI ENTRY MISSED\n` +
                `${signal.symbol} | ${signal.interval}\n` +
                `${signal.direction}\n` +
                `Entry: ${entry}\n` +
                `Current: ${currentPrice}`
              ).catch(() => {});
            }

            // ENTRY APPROACHING
            else if (
              approaching &&
              alertStatus === "WAITING"
            ) {
              signal.entryAlertStatus = "APPROACHING";

              queueBrowserAlert(
                "DTI ENTRY APPROACHING",
                `${signal.symbol} | ${signal.interval} | ${signal.direction} | Entry: ${entry} | Current: ${currentPrice}`
              );

              sendTelegram(
                `🔔 DTI ENTRY APPROACHING\n` +
                `${signal.symbol} | ${signal.interval}\n` +
                `${signal.direction}\n` +
                `Entry: ${entry}\n` +
                `Current: ${currentPrice}`
              ).catch(() => {});
            }
          }

          await gradeSignal(
            signal,
            candles,
            currentPrice,
            null
          );

          if (signal.status !== previousStatus) {
            const message =
              `DTI ${signal.symbol} ${signal.interval}\n` +
              `${signal.direction}: ${signal.status}`;

            queueBrowserAlert(
              `DTI SIGNAL ${signal.status}`,
              message
            );

            sendTelegram(message).catch(() => {});
          }
        }

      } catch (error) {
        // Retry on the next monitoring cycle.
      }
    }

  } finally {
    signalMonitorRunning = false;
  }
}

setInterval(() => {
  monitorActiveSignals().catch(() => {});
}, 15000);


// ========================================
// RULE-BASED STRATEGY BUILDER
// ========================================

function compileStrategy(text) {
  const input = String(text || "").toLowerCase();

  const direction =
    /\b(short|sell)\b/.test(input)
      ? "SHORT"
      : /\b(long|buy)\b/.test(input)
        ? "LONG"
        : null;

  const rsiMatch = input.match(
    /rsi(?:\s*\(\s*14\s*\))?\s*(?:is\s*)?(below|under|above|over|<|>)\s*(\d+(?:\.\d+)?)/i
  );

  const emaMatch = input.match(
    /(?:above|below|holds?|over|under)\s+(?:the\s+)?(\d+)\s*ema/i
  );

  if (!direction || !rsiMatch) {
    throw new Error(
      "Supported example: Buy when RSI(14) is below 30"
    );
  }

  const threshold = Number(rsiMatch[2]);

  if (threshold < 0 || threshold > 100) {
    throw new Error("RSI must be between 0 and 100");
  }

  const emaPeriod = emaMatch
    ? Number(emaMatch[1])
    : null;

  if (
    emaPeriod !== null &&
    ![20, 50, 200].includes(emaPeriod)
  ) {
    throw new Error("Supported EMA periods: 20, 50, 200");
  }

  return {
    id: randomUUID(),
    description: text,
    direction,
    rsiOperator: ["below", "under", "<"]
      .includes(rsiMatch[1]) ? "<" : ">",
    rsiThreshold: threshold,
    emaPeriod,
    emaOperator: emaMatch &&
      ["below", "under"].includes(emaMatch[0].split(" ")[0])
        ? "<"
        : ">",
    stopLossATR: 1.5,
    targetRR: 3,
    note: "Limited RSI/EMA rule parser; review compiled rules"
  };
}

function evaluateCustomStrategy(
  candles,
  strategy
) {
  const closes = candles.map(c => c.close);

  const price = closes.at(-1);
  const value = rsi(closes);
  const volatility = atr(candles);

  if (
    value === null ||
    !Number.isFinite(volatility) ||
    volatility <= 0
  ) {
    return null;
  }

  const rsiPassed = strategy.rsiOperator === "<"
    ? value < strategy.rsiThreshold
    : value > strategy.rsiThreshold;

  if (!rsiPassed) {
    return null;
  }

  if (strategy.emaPeriod) {
    const trendEMA = ema(
      closes,
      strategy.emaPeriod
    );

    if (trendEMA === null) {
      return null;
    }

    const passed = strategy.emaOperator === "<"
      ? price < trendEMA
      : price > trendEMA;

    if (!passed) {
      return null;
    }
  }

  const isLong = strategy.direction === "LONG";
  const risk = volatility * 1.5;

  return {
    direction: strategy.direction,
    setupType: "CUSTOM_RULE",
    entry: price,
    stopLoss: isLong
      ? price - risk
      : price + risk,
    takeProfit1: isLong
      ? price + risk * 1.5
      : price - risk * 1.5,
    takeProfit2: isLong
      ? price + risk * 3
      : price - risk * 3
  };
}

// ========================================
// HISTORICAL BACKTEST ENGINE
// ========================================

function continuousCandles(candles, duration) {
  let start = 0;

  for (let i = 1; i < candles.length; i++) {
    if (
      candles[i].time - candles[i - 1].time
      !== duration
    ) {
      start = i;
    }
  }

  return candles.slice(start);
}

function historicalHigherBias(
  candles,
  duration,
  analysisTime
) {
  let left = 0;
  let right = candles.length;

  while (left < right) {
    const middle = Math.floor(
      (left + right) / 2
    );

    if (
      candles[middle].time + duration <= analysisTime
    ) {
      left = middle + 1;
    } else {
      right = middle;
    }
  }

  return higherBias(
    candles.slice(Math.max(0, left - 200), left)
  );
}

function openBacktestTrade(
  signal,
  candle,
  capital
) {
  const isLong = signal.direction === "LONG";

  const entry = candle.open *
    (
      isLong
        ? 1 + CONFIG.slippageRate
        : 1 - CONFIG.slippageRate
    );

  const stopLoss = signal.stopLoss;

  if (
    stopLoss <= 0 ||
    (isLong && entry <= stopLoss) ||
    (!isLong && entry >= stopLoss)
  ) {
    return null;
  }

  const risk = Math.abs(entry - stopLoss);

  const estimatedExit = stopLoss *
    (
      isLong
        ? 1 - CONFIG.slippageRate
        : 1 + CONFIG.slippageRate
    );

  const estimatedCost =
    Math.abs(entry - estimatedExit) +
    (entry + estimatedExit) * CONFIG.feeRate;

  const quantity = Math.min(
    capital * CONFIG.riskPerTrade / estimatedCost,
    capital / (entry * (1 + CONFIG.feeRate))
  );

  const target = isLong
    ? entry + risk * 3
    : entry - risk * 3;

  if (
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    target <= 0
  ) {
    return null;
  }

  return {
    direction: signal.direction,
    setupType: signal.setupType,
    entry,
    stopLoss,
    takeProfit2: target,
    quantity,
    entryTime: candle.time,
    entryFee: entry * quantity * CONFIG.feeRate
  };
}

function closeBacktestTrade(
  trade,
  exitPrice,
  exitTime,
  reason
) {
  const isLong = trade.direction === "LONG";

  const executionPrice = exitPrice *
    (
      isLong
        ? 1 - CONFIG.slippageRate
        : 1 + CONFIG.slippageRate
    );

  const grossPnL = isLong
    ? (executionPrice - trade.entry) * trade.quantity
    : (trade.entry - executionPrice) * trade.quantity;

  const totalFees =
    trade.entryFee +
    executionPrice * trade.quantity * CONFIG.feeRate;

  const netPnL = grossPnL - totalFees;

  return {
    ...trade,
    exitPrice: executionPrice,
    exitTime,
    exitReason: reason,
    grossPnL,
    totalFees,
    netPnL,
    result: netPnL > 0
      ? "WIN"
      : netPnL < 0
        ? "LOSS"
        : "BREAKEVEN"
  };
}

function checkBacktestExit(trade, candle) {
  const isLong = trade.direction === "LONG";

  const stopHit = isLong
    ? candle.low <= trade.stopLoss
    : candle.high >= trade.stopLoss;

  const targetHit = isLong
    ? candle.high >= trade.takeProfit2
    : candle.low <= trade.takeProfit2;

  if (stopHit) {
    return {
      price: isLong
        ? Math.min(candle.open, trade.stopLoss)
        : Math.max(candle.open, trade.stopLoss),
      reason: "STOP_LOSS"
    };
  }

  if (targetHit) {
    return {
      price: trade.takeProfit2,
      reason: "TARGET"
    };
  }

  return null;
}

function calculatePerformance(
  trades,
  equityCurve,
  capital
) {
  const wins = trades.filter(t => t.netPnL > 0);
  const losses = trades.filter(t => t.netPnL < 0);

  const profit = wins.reduce(
    (sum, t) => sum + t.netPnL,
    0
  );

  const loss = Math.abs(
    losses.reduce(
      (sum, t) => sum + t.netPnL,
      0
    )
  );

  let peak = CONFIG.initialCapital;
  let maxDrawdown = 0;

  for (const point of equityCurve) {
    peak = Math.max(peak, point.equity);

    maxDrawdown = Math.max(
      maxDrawdown,
      (peak - point.equity) / peak * 100
    );
  }

  const netProfit =
    capital - CONFIG.initialCapital;

  const strategyPerformance = {};

  for (const trade of trades) {
    const type = trade.setupType || "UNKNOWN";

    if (!strategyPerformance[type]) {
      strategyPerformance[type] = {
        totalTrades: 0,
        winningTrades: 0,
        netProfit: 0
      };
    }

    const group = strategyPerformance[type];

    group.totalTrades++;
    group.netProfit += trade.netPnL;

    if (trade.netPnL > 0) {
      group.winningTrades++;
    }
  }

  for (const group of Object.values(strategyPerformance)) {
    group.winRate =
      group.winningTrades / group.totalTrades * 100;
  }

  return {
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    breakevenTrades:
      trades.length - wins.length - losses.length,
    winRate: trades.length
      ? wins.length / trades.length * 100
      : null,
    profitFactor: loss > 0 ? profit / loss : null,
    netProfit,
    returnPercent:
      netProfit / CONFIG.initialCapital * 100,
    maxDrawdown,
    initialCapital: CONFIG.initialCapital,
    finalCapital: capital,
    totalFees: trades.reduce(
      (sum, t) => sum + t.totalFees,
      0
    ),
    expectancy: trades.length
      ? netProfit / trades.length
      : null,
    strategyPerformance
  };
}

async function runBacktest(job) {
  try {
    job.progress = 10;
    job.message = "Downloading historical candles";

    const duration = TIMEFRAMES[job.interval];

    const higherInterval =
      HIGHER_TIMEFRAMES[job.interval];

    const higherDuration =
      TIMEFRAMES[higherInterval];

    const requested = Math.min(
      18000,
      Math.ceil(job.days * 86400 / duration) + 250
    );

    let candles = await getCandles(
      job.symbol,
      job.interval,
      requested
    );

    let higherCandles = await getCandles(
      job.symbol,
      higherInterval,
      Math.ceil(requested * duration / higherDuration)
        + 250
    );

    candles = continuousCandles(
      candles,
      duration
    );

    higherCandles = continuousCandles(
      higherCandles,
      higherDuration
    );

    if (
      candles.length < 252 ||
      higherCandles.length < 50
    ) {
      throw new Error(
        "Insufficient continuous historical data"
      );
    }

    const startIndex = candles.findIndex(
      (candle, index) =>
        index >= 200 &&
        candle.time + duration >=
          higherCandles[49].time + higherDuration
    );

    if (
      startIndex < 0 ||
      startIndex >= candles.length - 1
    ) {
      throw new Error("Historical periods do not overlap");
    }

    job.progress = 40;
    job.message = "Replaying historical market";

    let capital = CONFIG.initialCapital;
    let activeTrade = null;
const diagnostics = {
  evaluatedCandles: 0,
  buySignals: 0,
  sellSignals: 0,
  waitSignals: 0,
  executedTrades: 0,
  rejectedEntries: 0
};
    const trades = [];

    const equityCurve = [{
      time: candles[startIndex - 1].time,
      equity: capital
    }];

    for (
      let i = startIndex;
      i < candles.length;
      i++
    ) {
      const candle = candles[i];

      if (activeTrade) {
        const exit = checkBacktestExit(
          activeTrade,
          candle
        );

        if (exit) {
          const closed = closeBacktestTrade(
            activeTrade,
            exit.price,
            candle.time,
            exit.reason
          );

          capital += closed.netPnL;
          trades.push(closed);
          activeTrade = null;
        }
      }

      let markedEquity = capital;

      if (activeTrade) {
        const sign =
          activeTrade.direction === "LONG" ? 1 : -1;

        markedEquity +=
          sign *
          (candle.close - activeTrade.entry) *
          activeTrade.quantity -
          activeTrade.entryFee -
          candle.close *
          activeTrade.quantity *
          CONFIG.feeRate;
      }

      equityCurve.push({
        time: candle.time,
        equity: markedEquity
      });

      if (capital <= 0) {
        break;
      }

      if (i % 100 === 0) {
        job.progress = Math.min(
          95,
          40 + Math.floor(
            55 * i / candles.length
          )
        );

        await sleep(1);
      }

      if (
        activeTrade ||
        i >= candles.length - 1
      ) {
        continue;
      }

      const window = candles.slice(
        Math.max(0, i - 249),
        i + 1
      );

      let signal;

      if (job.strategy) {
        signal = evaluateCustomStrategy(
          window,
          job.strategy
        );
      } else {
        const bias = historicalHigherBias(
          higherCandles,
          higherDuration,
          candle.time + duration
        );

        const technical = technicalAnalysis(
          window,
          bias
        );

        signal = decide(
          technical,
          {
            status: "UNAVAILABLE",
            bias: "UNKNOWN"
          },
          candle.close,
          job.mode
        );
      }

      diagnostics.evaluatedCandles++;

if (!signal || signal.direction === "WAIT") {
  diagnostics.waitSignals++;
  continue;
}

if (signal.direction === "BUY" || signal.direction === "LONG") {
  diagnostics.buySignals++;
}

if (signal.direction === "SELL" || signal.direction === "SHORT") {
  diagnostics.sellSignals++;
}

activeTrade = openBacktestTrade(
  signal,
  candles[i + 1],
  capital
);

if (activeTrade) {
  diagnostics.executedTrades++;
} else {
  diagnostics.rejectedEntries++;
}
    }

    if (activeTrade) {
      const last = candles.at(-1);

      const closed = closeBacktestTrade(
        activeTrade,
        last.close,
        last.time,
        "END_OF_BACKTEST"
      );

      capital += closed.netPnL;
      trades.push(closed);

      equityCurve.push({
        time: last.time,
        equity: capital
      });
    }

    job.result = {
      symbol: job.symbol,
      interval: job.interval,
      mode: job.mode,
      higherInterval,
      period: {
        start: candles[startIndex].time,
        end: candles.at(-1).time
      },
      settings: CONFIG,
      historicalCandles: candles.length,
      performance: {
  ...calculatePerformance(
    trades,
    equityCurve,
    capital
  ),
  diagnostics: diagnostics
},
      recentTrades: trades.slice(-100),
      equityCurve,
      note:
        "Technical-only historical replay. " +
        "Historical flow, news and macro are not simulated."
    };

    job.status = "COMPLETED";
    job.progress = 100;
    job.message = "Historical backtest completed";
  } catch (error) {
    job.status = "FAILED";
    job.error = error.message;
    job.message = error.message;
  } finally {
    backtestRunning = false;
  }
}

// ========================================
// PAPER TRADING
// ========================================

async function openPaperTrade(body) {
  const symbol = String(
    body.symbol || "BTCUSDT"
  ).toUpperCase();

  validateSelection(symbol, "15m");

  const direction = body.direction;

  if (!["LONG", "SHORT"].includes(direction)) {
    throw new Error("Invalid paper trade direction");
  }

  const quantity = Number(body.quantity);
  const stopLoss = Number(body.stopLoss);
  const target = Number(body.target);

  const price = await getTicker(symbol);

  if (
    ![quantity, stopLoss, target].every(Number.isFinite) ||
    quantity <= 0 ||
    stopLoss <= 0 ||
    target <= 0
  ) {
    throw new Error("Invalid paper trade levels");
  }

  const isLong = direction === "LONG";

  if (
    (
      isLong &&
      !(stopLoss < price && target > price)
    ) ||
    (
      !isLong &&
      !(stopLoss > price && target < price)
    )
  ) {
    throw new Error("Invalid stop or target placement");
  }

  const trade = {
    id: randomUUID(),
    symbol,
    direction,
    quantity,
    entry: price,
    stopLoss,
    target,
    status: "OPEN",
    createdAt: now()
  };

  paperTrades.set(trade.id, trade);

  return trade;
}

async function updatePaperTrades() {
  const prices = new Map();

  for (const trade of paperTrades.values()) {
    if (trade.status !== "OPEN") {
      continue;
    }

    try {
      if (!prices.has(trade.symbol)) {
        prices.set(
          trade.symbol,
          await getTicker(trade.symbol)
        );
      }

      const price = prices.get(trade.symbol);

      const isLong = trade.direction === "LONG";

      trade.currentPrice = price;

      trade.pnl = round(
        (
          isLong
            ? price - trade.entry
            : trade.entry - price
        ) * trade.quantity -
        (price + trade.entry) *
        trade.quantity *
        CONFIG.feeRate
      );

      const stopHit = isLong
        ? price <= trade.stopLoss
        : price >= trade.stopLoss;

      const targetHit = isLong
        ? price >= trade.target
        : price <= trade.target;

      if (stopHit || targetHit) {
        trade.status = stopHit
          ? "STOP_HIT"
          : "TARGET_HIT";

        trade.exitPrice = price;
        trade.closedAt = now();
      }
    } catch {
      // Leave the position unchanged if data is unavailable.
    }
  }

  return [...paperTrades.values()];
}

// ========================================
// PERFORMANCE ACCOUNTABILITY
// ========================================

function signalStatistics() {
  const history = [...signals.values()];

  const wins = history.filter(
    signal => signal.status === "TARGET_HIT"
  ).length;

  const losses = history.filter(
    signal => signal.status === "STOP_HIT"
  ).length;

  return {
    totalSignals: history.length,
    targetHits: wins,
    stopHits: losses,
    activeSignals: history.filter(
      signal => signal.status === "ACTIVE"
    ).length,
    noResult: history.filter(
      signal => signal.status === "NO_RESULT"
    ).length,
    resolvedWinRate: wins + losses > 0
      ? wins / (wins + losses) * 100
      : null,
    storage: "SESSION_MEMORY",
    history: history.slice(-200).reverse()
  };
}

// ========================================
// HTTP API ROUTES
// ========================================
// BROWSER ALERT QUEUE
const browserAlertQueue = [];
let browserAlertId = 0;

function queueBrowserAlert(title, message) {
  browserAlertQueue.push({
    id: ++browserAlertId,
    title,
    message,
    timestamp: Date.now()
  });

  if (browserAlertQueue.length > 100) {
    browserAlertQueue.shift();
  }
}
const server = http.createServer(
  async (req, res) => {
    try {
      const url = new URL(
        req.url,
        "http://localhost"
      );

      const route = url.pathname;

      const symbol = String(
        url.searchParams.get("symbol") || "BTCUSDT"
      ).toUpperCase();

      const interval =
        url.searchParams.get("interval") || "15m";

      const mode =
        url.searchParams.get("mode") || "BEST_SETUP";
if (route === "/api/alerts") {
  const after = Number(
    url.searchParams.get("after") || 0
  );

  const alerts = browserAlertQueue.filter(
    alert => alert.id > after
  );

  return json(res, { alerts });
}
      if (route === "/api/health") {
        return json(res, {
          status: "ok",
          app: "Deeper Trading Intelligence V5",
          timestamp: new Date().toISOString()
        });
      }

      if (route === "/api/price") {
        validateSelection(symbol, interval);

        return json(res, {
          symbol,
          price: await getTicker(symbol),
          source: "Coinbase"
        });
      }

      if (route === "/api/candles") {
        validateSelection(symbol, interval);

        const candles = await getCandles(
          symbol,
          interval,
          250
        );

        return json(res, {
          symbol,
          interval,
          candles
        });
      }

      if (route === "/api/analysis") {
        const result = await analyzeMarket(
          symbol,
          interval,
          mode
        );

        return json(res, result);
      }

      if (route === "/api/news") {
        validateSelection(symbol, interval);

        return json(
          res,
          await newsAnalysis(symbol)
        );
      }

      if (route === "/api/macro") {
        return json(
          res,
          await macroAnalysis()
        );
      }

      if (route === "/api/flow") {
        validateSelection(symbol, interval);

        return json(
          res,
          await flowAnalysis(symbol)
        );
      }

      if (route === "/api/signals") {
        return json(res, signalStatistics());
      }

      if (
        route === "/api/strategy/build" &&
        req.method === "POST"
      ) {
        const body = await readBody(req);

        return json(
          res,
          compileStrategy(body.description)
        );
      }

      if (
        route === "/api/backtest/start" &&
        req.method === "POST"
      ) {
        if (backtestRunning) {
          return json(res, {
            error: "Another backtest is running"
          }, 409);
        }

        const body = await readBody(req);

        const selectedSymbol = String(
          body.symbol || symbol
        ).toUpperCase();

        const selectedInterval =
          body.interval || interval;

        const selectedMode =
          body.mode || mode;

        validateSelection(
          selectedSymbol,
          selectedInterval,
          selectedMode
        );

        const days = Math.max(
          1,
          Math.min(180, Number(body.days) || 30)
        );

        const strategy = body.description
          ? compileStrategy(body.description)
          : null;

        const job = {
          jobId: randomUUID(),
          symbol: selectedSymbol,
          interval: selectedInterval,
          mode: selectedMode,
          days,
          strategy,
          status: "RUNNING",
          progress: 0,
          message: "Preparing backtest"
        };

        if (backtestJobs.size >= 10) {
          backtestJobs.delete(
            backtestJobs.keys().next().value
          );
        }

        backtestJobs.set(job.jobId, job);

        backtestRunning = true;

        setImmediate(() => {
          runBacktest(job);
        });

        return json(res, {
          jobId: job.jobId,
          status: job.status,
          progress: 0
        }, 202);
      }

      if (route === "/api/backtest/status") {
        const job = backtestJobs.get(
          url.searchParams.get("jobId")
        );

        if (!job) {
          return json(res, {
            error: "Backtest job not found"
          }, 404);
        }

        return json(res, job);
      }

      if (
        route === "/api/paper/open" &&
        req.method === "POST"
      ) {
        const body = await readBody(req);

        return json(
          res,
          await openPaperTrade(body),
          201
        );
      }

      if (route === "/api/paper/trades") {
        return json(
          res,
          await updatePaperTrades()
        );
      }

      if (route === "/") {
        const file = path.join(
          __dirname,
          "public",
          "index.html"
        );

        const html = await fs.promises.readFile(
          file,
          "utf8"
        );

        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8"
        });

        return res.end(html);
      }

      return json(res, {
        error: "Route not found"
      }, 404);

    } catch (error) {
      console.error(error.message);

      return json(res, {
        status: "error",
        error: error.message
      }, 400);
    }
  }
);
// ========================================
// DTI V6 COMPATIBILITY ENGINE
// ========================================

const originalRequestHandler =
  server.listeners("request")[0];

server.removeAllListeners("request");

async function getLiveChartCandles(symbol, interval) {
  validateSelection(symbol, interval);

  const duration = TIMEFRAMES[interval];

  const candles = await getCandles(
    symbol,
    interval,
    250
  );

  const base = [
    60, 300, 900, 3600, 21600, 86400
  ].filter(value =>
    value <= duration &&
    duration % value === 0
  ).at(-1);

  const timestamp = now();

  const bucket =
    Math.floor(timestamp / duration) * duration;

  try {
    const query = new URLSearchParams({
      granularity: String(base),
      start: new Date(bucket * 1000).toISOString(),
      end: new Date(timestamp * 1000).toISOString()
    });

    const rows = await fetchJSON(
      "https://api.exchange.coinbase.com/products/" +
      SYMBOLS[symbol] +
      "/candles?" +
      query.toString()
    );

    const current = rows.map(row => ({
      time: Number(row[0]),
      low: Number(row[1]),
      high: Number(row[2]),
      open: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5])
    })).filter(c =>
      Object.values(c).every(Number.isFinite) &&
      c.time >= bucket &&
      c.time < bucket + duration
    ).sort((a, b) => a.time - b.time);

    if (!current.length) {
      return candles;
    }

    const price = await getTicker(symbol);

    const live = {
      time: bucket,
      open: current[0].open,
      high: Math.max(
        price,
        ...current.map(c => c.high)
      ),
      low: Math.min(
        price,
        ...current.map(c => c.low)
      ),
      close: price,
      volume: current.reduce(
        (sum, c) => sum + c.volume,
        0
      )
    };

    return [
      ...candles.filter(c => c.time < bucket),
      live
    ];

  } catch (error) {
    console.error(error.message);
    return candles;
  }
}

function legacyDirection(direction) {
  if (direction === "LONG") return "BUY";
  if (direction === "SHORT") return "SELL";
  return "WAIT";
}

function legacyPlan(plan, interval) {
  if (!plan) return null;

  return {
    ...plan,
    direction: legacyDirection(plan.direction),
    expiresAt:
      (now() + TIMEFRAMES[interval] * 12) * 1000,
    distanceToZone: null
  };
}

function compatibleAnalysis(result) {
  const technical = result.lanes.technical;

  const scenarios = result.scenarios || [];

  const longPlan = scenarios.find(
    p => p.direction === "LONG" &&
    p.type === "BREAKOUT"
  );

  const shortPlan = scenarios.find(
    p => p.direction === "SHORT" &&
    p.type === "BREAKOUT"
  );

  const preferredDirection =
    technical.bias === "BULLISH"
      ? "LONG"
      : technical.bias === "BEARISH"
        ? "SHORT"
        : null;

  const potential = scenarios.find(
    p => p.direction === preferredDirection &&
    p.type === "PULLBACK"
  ) || scenarios.find(
    p => p.direction === preferredDirection
  );

  const direction = legacyDirection(
    result.direction
  );

  return {
    ...result,

    originalDirection: result.direction,

    direction,

    status: direction === "WAIT"
      ? "NO TRADE"
      : "CANDIDATE SETUP",

    setupStatus: direction === "WAIT"
      ? "AWAITING_CONFIRMATION"
      : "ACTIVE",

    analysisPrice: technical.price,

    livePriceAvailable: true,

    ema9: technical.ema9,
    ema20: technical.ema20,
    ema50: technical.ema50,
    ema200: technical.ema200,

    rsi: technical.rsi,
    atr: technical.atr,

    volumeRatio: technical.volumeRatio,

    volumeStrength:
      technical.volumeRatio >= 1.2
        ? "HIGH"
        : "NORMAL",

    marketStructure: technical.structure,

    planningBias: technical.bias,

    higherTimeframeBias:
      technical.higherTimeframeBias,

    isSidewaysMarket:
      technical.structure === "RANGING",

    signalConfidence: result.score,

    confidenceLevel: result.score >= 85
      ? "HIGH"
      : result.score >= 70
        ? "MEDIUM"
        : "LOW",

    historicalAccuracy: null,

    riskReward: result.riskReward
      ? `1:${result.riskReward}`
      : null,

    breakoutLevel: technical.resistance,
    breakdownLevel: technical.support,

    buyTrigger: longPlan?.trigger || null,
    sellTrigger: shortPlan?.trigger || null,

    breakoutStatus: technical.bullishBOS
      ? "BULLISH BREAKOUT"
      : technical.bearishBOS
        ? "BEARISH BREAKDOWN"
        : "AWAITING CONFIRMATION",

    longPlan: legacyPlan(
      longPlan,
      result.interval
    ),

    shortPlan: legacyPlan(
      shortPlan,
      result.interval
    ),

    potentialSetup: direction === "WAIT"
      ? legacyPlan(potential, result.interval)
      : null,

    note:
      "Technical confidence is not a verified " +
      "winning probability."
  };
}

server.on("request", async (req, res) => {
  try {
    const url = new URL(
      req.url,
      "http://localhost"
    );

    const symbol = String(
      url.searchParams.get("symbol") || "BTCUSDT"
    ).toUpperCase();

    const interval =
      url.searchParams.get("interval") || "15m";

    const mode =
      url.searchParams.get("mode") || "BEST_SETUP";

    if (url.pathname === "/api/candles") {
      const candles = await getLiveChartCandles(
        symbol,
        interval
      );

      return json(res, {
        symbol,
        interval,
        candles
      });
    }

    if (
      url.pathname === "/api/analysis" &&
      url.searchParams.get("legacy") === "1"
    ) {
      const result = await analyzeMarket(
        symbol,
        interval,
        mode
      );

      return json(
        res,
        compatibleAnalysis(result)
      );
    }

    if (url.pathname === "/api/health") {
      return json(res, {
        status: "ok",
        app: "Deeper Trading Intelligence V6",
        timestamp: new Date().toISOString()
      });
    }

    return originalRequestHandler.call(
      server,
      req,
      res
    );

  } catch (error) {
    return json(res, {
      status: "error",
      error: error.message
    }, 400);
  }
});
// ========================================
// START SERVER
// ========================================

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `DTI V5 running on port ${PORT}`
  );
});
