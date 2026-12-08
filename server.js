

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

    if (
    !setup ||
    setup.stage !== "PULLBACK_CONFIRMED" ||
    !Array.isArray(fiveCandles) ||
    !Array.isArray(oneMinuteCandles) ||
    fiveCandles.length < 31 ||
    oneMinuteCandles.length < 31
  ) {
    return setup;
  }

  if (getSetupExpiry(setup)) {
    return cancelPendingSetup(setup, "SETUP_EXPIRED");
  }

  // Exclude currently forming candles.
  const closedFiveMinuteCandles =
    fiveCandles.slice(0, -1);

  const closedOneMinuteCandles =
    oneMinuteCandles.slice(0, -1);

  const latest = closedOneMinuteCandles.at(-1);
  const previous = closedOneMinuteCandles.at(-2);

  const validationSwings = findSwings(
    closedOneMinuteCandles.slice(0, -1),
    PENDING_SETUP_CONFIG.swingStrength
  );

  const stopSwings = findSwings(
    closedFiveMinuteCandles,
    PENDING_SETUP_CONFIG.swingStrength
  );

  const atr5 = atr(closedFiveMinuteCandles);

  if (
    !latest ||
    !previous ||
    !Number.isFinite(atr5) ||
    atr5 <= 0
  ) {
    return setup;
  }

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
      if (
    !Number.isFinite(latest.close) ||
    !Number.isFinite(latest.open) ||
    !Number.isFinite(previous.close) ||
    latest.close <= 0 ||
    latest.open <= 0 ||
    previous.close <= 0
  ) {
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
!Number.isFinite(stopLoss) ||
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
  !Number.isFinite(stopLoss) ||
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
  closedFiveMinuteCandles,
    setup.higherTimeframeBias || "NEUTRAL"
  );

  const levels = createLevels(
    setup.direction,
    entry,
    technical5,
    setup.setupType,
    {
      candles: closedFiveMinuteCandles,
      stopLossOverride: stopLoss
    }
  );

  if (
    !levels ||
    !Number.isFinite(levels.entry) ||
    !Number.isFinite(levels.stopLoss) ||
    !Number.isFinite(levels.takeProfit1) ||
    !Number.isFinite(levels.takeProfit2) ||
    !Number.isFinite(levels.takeProfit3) ||
    !Number.isFinite(levels.takeProfit4) ||
    !Number.isFinite(levels.riskDistance) ||
    levels.entry <= 0 ||
    levels.stopLoss <= 0 ||
    levels.riskDistance <= 0
  ) {
    setup.lastValidationFailure =
      "INVALID_RISK_OR_TARGET_STRUCTURE";

    return setup;
  }

  const validLevels =
    setup.direction === "LONG"
      ? levels.stopLoss < levels.entry &&
        levels.takeProfit1 > levels.entry &&
        levels.takeProfit2 > levels.takeProfit1 &&
        levels.takeProfit3 > levels.takeProfit2 &&
        levels.takeProfit4 > levels.takeProfit3
      : levels.stopLoss > levels.entry &&
        levels.takeProfit1 < levels.entry &&
        levels.takeProfit2 < levels.takeProfit1 &&
        levels.takeProfit3 < levels.takeProfit2 &&
        levels.takeProfit4 < levels.takeProfit3;

  if (!validLevels) {
    setup.lastValidationFailure =
      "INVALID_TARGET_ORDER";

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
  const safeGetCandles = async (interval, limit) => {
  try {
    const result = await getCandles(
      symbol,
      interval,
      limit
    );

    return Array.isArray(result)
      ? result
      : [];
  } catch (error) {
    return [];
  }
};

const [
  dailyCandles,
  fourHourCandles,
  oneHourCandles,
  fifteenCandles,
  fiveCandles,
  oneMinuteCandles
] = await Promise.all([
  safeGetCandles("1d", 120),
  safeGetCandles("4h", 120),
  safeGetCandles("1h", 120),
  safeGetCandles("15m", 120),
  safeGetCandles("5m", 120),
  safeGetCandles("1m", 120)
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

function buildScenarios(technical, price, candles = []) {
  if (
    !technical ||
    !Number.isFinite(price) ||
    price <= 0 ||
    !Number.isFinite(technical.atr) ||
    technical.atr <= 0
  ) {
    return [];
  }

  const volatility = technical.atr;

  function scenario(direction, trigger, type) {
    if (!Number.isFinite(trigger) || trigger <= 0) {
      return null;
    }

    const levels = createLevels(
      direction,
      trigger,
      technical,
      type,
      { candles }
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
        ? "Wait for bullish structure confirmation"
        : "Wait for bearish structure confirmation"
    };
  }

  const scenarios = [];

  if (Number.isFinite(technical.resistance)) {
    scenarios.push(
      scenario(
        "LONG",
        technical.resistance + volatility * 0.1,
        "BREAKOUT"
      )
    );
  }

  if (Number.isFinite(technical.support)) {
    scenarios.push(
      scenario(
        "SHORT",
        technical.support - volatility * 0.1,
        "BREAKOUT"
      )
    );
  }

  if (
    technical.bias === "BULLISH" &&
    Number.isFinite(technical.ema20)
  ) {
    scenarios.push(
      scenario(
        "LONG",
        technical.ema20,
        "PULLBACK"
      )
    );
  }

  if (
    technical.bias === "BEARISH" &&
    Number.isFinite(technical.ema20)
  ) {
    scenarios.push(
      scenario(
        "SHORT",
        technical.ema20,
        "PULLBACK"
      )
    );
  }

  return scenarios.filter(Boolean);
}


// ========================================
// INDEPENDENT STRATEGY ENGINE
// ========================================

function createIndependentTradePlan(candles, direction, entry) {
  if (
    !Array.isArray(candles) ||
    candles.length < 15 ||
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !["LONG", "SHORT"].includes(direction)
  ) {
    return {
      entry,
      stopLoss: null,
      takeProfit1: null,
      takeProfit2: null,
      takeProfit3: null,
      takeProfit4: null,
      riskReward: null,
      planStatus: "INVALID"
    };
  }

  // Calculate ATR using the latest 14 candles.
  const recent = candles.slice(-15);
  const trueRanges = [];

  for (let i = 1; i < recent.length; i++) {
    const candle = recent[i];
    const previous = recent[i - 1];

    const high = Number(candle.high);
    const low = Number(candle.low);
    const previousClose = Number(previous.close);

    if (
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(previousClose)
    ) {
      continue;
    }

    trueRanges.push(
      Math.max(
        high - low,
        Math.abs(high - previousClose),
        Math.abs(low - previousClose)
      )
    );
  }

  if (trueRanges.length < 10) {
    return {
      entry,
      stopLoss: null,
      takeProfit1: null,
      takeProfit2: null,
      takeProfit3: null,
      takeProfit4: null,
      riskReward: null,
      planStatus: "INSUFFICIENT_DATA"
    };
  }

  const atr =
    trueRanges.reduce((sum, value) => sum + value, 0) /
    trueRanges.length;

  const risk = atr * 1.5;
  if (!Number.isFinite(risk) || risk <= 0) {
  return {
    entry,
    stopLoss: null,
    takeProfit1: null,
    takeProfit2: null,
    takeProfit3: null,
    takeProfit4: null,
    riskReward: null,
    planStatus: "INVALID_RISK"
  };
}
const stopLoss =
  direction === "LONG"
    ? entry - risk
    : entry + risk;

const targets = [
  entry + (direction === "LONG" ? 1 : -1) * risk,
  entry + (direction === "LONG" ? 1 : -1) * risk * 2,
  entry + (direction === "LONG" ? 1 : -1) * risk * 3,
  entry + (direction === "LONG" ? 1 : -1) * risk * 4
];


if (
  !Number.isFinite(stopLoss) ||
  stopLoss <= 0 ||
  targets.some(
    target =>
      !Number.isFinite(target) ||
      target <= 0 ||
      (direction === "LONG"
        ? target <= entry
        : target >= entry)
  )
) {
  return {
    entry,
    stopLoss: null,
    takeProfit1: null,
    takeProfit2: null,
    takeProfit3: null,
    takeProfit4: null,
    riskReward: null,
    planStatus: "INVALID_LEVELS"
  };
}

return {
  entry,
  stopLoss,
  takeProfit1: targets[0],
  takeProfit2: targets[1],
  takeProfit3: targets[2],
  takeProfit4: targets[3],
  atr,
  riskDistance: risk,
  riskReward: "1:4",
  planStatus: "READY"
};
}

function buildIndependentStrategies(candles, technical) {
  if (
    !Array.isArray(candles) ||
    candles.length < 50 ||
    !technical
  ) {
    return [];
  }

  const last = candles.at(-1);
  const previous = candles.at(-2);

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
      ...createIndependentTradePlan(candles, direction, price),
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

  // 2. RSI EXTREME
  // RSI alone is not sufficient to confirm reversal.

  if (Number.isFinite(rsiValue)) {
    if (rsiValue <= 30) {
      addSignal(
        "RSI_REVERSAL",
        "LONG",
        "RSI oversold: reversal watch",
        55
      );
    }

    if (rsiValue >= 70) {
      addSignal(
        "RSI_REVERSAL",
        "SHORT",
        "RSI overbought: reversal watch",
        55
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
    price > resistance &&
    price > last.open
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
    price < support &&
    price < last.open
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


// ========================================
// MULTI-TIMEFRAME ANALYSIS
// ========================================

async function buildMultiTimeframeAnalysis(symbol) {
  const timeframes = [
    "1d",
    "4h",
    "1h",
    "15m",
    "5m"
  ];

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
      const higherInterval =
        higherTimeframes[interval];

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


// ========================================
// CONFLUENCE SUMMARY
// ========================================

function buildConfluenceSummary(multiTimeframe) {
  const longFactors = [];
  const shortFactors = [];

  const marketBiases = {};

  for (
    const [timeframe, data] of
    Object.entries(multiTimeframe || {})
  ) {
    marketBiases[timeframe] =
      data.status === "AVAILABLE"
        ? data.marketBias
        : "UNAVAILABLE";

    if (data.status !== "AVAILABLE") {
      continue;
    }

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


// ========================================
// FLEXIBLE MULTI-TIMEFRAME GATE
// ========================================

function multiTimeframeGate(
  confluence,
  interval,
  direction
) {
  const biases =
    confluence?.marketBiases || {};

  const requiredTimeframes = {
    "1m": ["1d", "4h", "1h"],
    "5m": ["1d", "4h", "1h"],
    "15m": ["1d", "4h", "1h"],
    "1h": ["1d", "4h"],
    "4h": ["1d"],
    "6h": ["1d"],
    "1d": []
  };

  const required =
    requiredTimeframes[interval] || [];

  const available = required
    .map(timeframe => biases[timeframe])
    .filter(value =>
      value === "BULLISH" ||
      value === "BEARISH"
    );

  const bullishCount = available.filter(
    value => value === "BULLISH"
  ).length;

  const bearishCount = available.filter(
    value => value === "BEARISH"
  ).length;

  let context = "MIXED";

  if (bullishCount > bearishCount) {
    context = "BULLISH";
  } else if (bearishCount > bullishCount) {
    context = "BEARISH";
  }

  const aligned =
    (direction === "LONG" && context === "BULLISH") ||
    (direction === "SHORT" && context === "BEARISH");

  return {
    allowed: true,
    context,
    aligned,

    reason: aligned
      ? "Higher timeframe aligned"
      : context === "MIXED"
        ? "Higher timeframe mixed or unavailable"
        : "Counter-trend opportunity: confirmation required"
  };
}


// ========================================
// CENTRAL DECISION ENGINE
// ========================================

function decide(
  symbol,
  interval,
  mode,
  candles,
  technical,
  flow,
  price,
  confluence,
  independentStrategies = []
) {
  if (
    !technical ||
    !Number.isFinite(price) ||
    price <= 0 ||
    !Number.isFinite(technical.atr) ||
    technical.atr <= 0
  ) {
    return {
      direction: "WAIT",
      setupType: null,
      reason: "Market data unavailable",
      scenarios: []
    };
  }

  const scenarios = buildScenarios(
    technical,
    price,
    candles
  );

  const candidates = Array.isArray(technical.candidates)
    ? technical.candidates.map(candidate => ({
        ...candidate,
        score: Number.isFinite(candidate.score)
          ? candidate.score
          : 0
      }))
    : [];
  const strategySignals = Array.isArray(independentStrategies)
    ? independentStrategies.filter(signal =>
        signal &&
        ["LONG", "SHORT"].includes(signal.direction) &&
        Number.isFinite(signal.score)
      )
    : [];
    // Market flow is supporting evidence only.

  for (const candidate of candidates) {

    const alignedStrategies = strategySignals.filter(
      signal => signal.direction === candidate.direction
    ).length;

    const opposingStrategies = strategySignals.filter(
      signal => signal.direction !== candidate.direction
    ).length;

    candidate.strategyAgreement = alignedStrategies;
    candidate.strategyConflict = opposingStrategies;

    candidate.score += Math.min(alignedStrategies * 2, 6);
    candidate.score -= Math.min(opposingStrategies * 3, 6);

    // Existing flow logic continues here.

 if (
      flow?.status === "AVAILABLE" &&
      ["BULLISH", "BEARISH"].includes(flow.bias)
    ) {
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
        candidate.score -= 10;
      }
    }

    // HTF context never automatically blocks reversal.

    if (confluence && interval) {
      const gate = multiTimeframeGate(
        confluence,
        interval,
        candidate.direction
      );

      candidate.higherTimeframeContext =
        gate.context;

      candidate.higherTimeframeAligned =
        gate.aligned;

      if (!gate.aligned) {
        candidate.score -= 3;
      }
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

  let reason = "No confirmed technical opportunity";

  if (
    best &&
    opposite &&
    best.score - opposite.score < 15
  ) {
    reason = "Conflicting technical strategies";
  } else if (best && best.score >= threshold) {
    const referencePrice =
      Number.isFinite(technical.price)
        ? technical.price
        : price;

    const distance = Math.abs(
      price - referencePrice
    );

    if (distance > technical.atr * 0.75) {
      reason = "Price moved too far from confirmation";
    } else {
      const levels = createLevels(
        best.direction,
        price,
        technical,
        best.type || best.strategy,
        { candles }
      );

      if (levels) {
        return {
          direction: best.direction,

          setupType:
            best.type ||
            best.strategy ||
            "TECHNICAL_SETUP",

          score: Math.min(best.score, 100),
          reason: best.reason,

          higherTimeframeContext:
            best.higherTimeframeContext ||
            "UNAVAILABLE",

          higherTimeframeAligned:
            best.higherTimeframeAligned ?? null,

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
    takeProfit3: null,
    takeProfit4: null,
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
  } catch (error) {
    return false;
  }
}


// ========================================
// SIGNAL TARGET / STOP TRACKING
// ========================================

function updateSignalProgress(signal, price, timestamp) {
  if (
    !signal ||
    !Number.isFinite(price) ||
    price <= 0
  ) {
    return signal;
  }

  const isLong = signal.direction === "LONG";

  const stopHit = isLong
    ? price <= signal.stopLoss
    : price >= signal.stopLoss;

  // Stop takes priority when price crosses SL and TP
  // in the same observed candle.

  if (stopHit) {
    signal.status = "STOP_HIT";
    signal.closedAt = timestamp;
    signal.closedPrice = price;
    return signal;
  }

  const targets = [
    ["TP1", signal.takeProfit1],
    ["TP2", signal.takeProfit2],
    ["TP3", signal.takeProfit3],
    ["TP4", signal.takeProfit4]
  ];

  for (const [name, target] of targets) {
    if (
      !Number.isFinite(target) ||
      target <= 0
    ) {
      continue;
    }

    const reached = isLong
      ? price >= target
      : price <= target;

    if (!reached) {
      continue;
    }

    signal.targetProgress =
      signal.targetProgress || {};

    if (!signal.targetProgress[name]) {
      signal.targetProgress[name] = {
        reached: true,
        price: target,
        time: timestamp
      };
    }
  }

  // Preserve existing TP2-based terminal outcome
  // for compatibility with the current signal system.

  if (signal.targetProgress?.TP2?.reached) {
    signal.status = "TARGET_HIT";
    signal.closedAt = timestamp;
    signal.closedPrice = signal.takeProfit2;
  }

  return signal;
}


// ========================================
// SIGNAL GRADING
// ========================================

async function gradeSignal(
  signal,
  candles,
  livePrice,
  technical
) {
  if (
    !signal ||
    signal.status !== "ACTIVE"
  ) {
    return signal;
  }

  const duration = TIMEFRAMES[signal.interval];

  if (
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    return signal;
  }

  const currentTimeMs = now();
  const currentTimeSeconds = currentTimeMs / 1000;

  // Signal timestamps are milliseconds.
  // Exchange candle timestamps are seconds.

  const createdAtSeconds =
    Number.isFinite(signal.createdAtSeconds)
      ? signal.createdAtSeconds
      : signal.createdAt / 1000;

  // ========================================
  // 1. HISTORICAL CANDLE VALIDATION
  // ========================================

  const eligible = Array.isArray(candles)
    ? candles
        .filter(candle =>
          Number.isFinite(candle.time) &&
          Number.isFinite(candle.high) &&
          Number.isFinite(candle.low) &&
          candle.time >= createdAtSeconds &&
          candle.time + duration <= currentTimeSeconds
        )
        .sort((a, b) => a.time - b.time)
    : [];

for (const candle of eligible) {

  // Check SL first
  const stopHit = signal.direction === "LONG"
    ? candle.low <= signal.stopLoss
    : candle.high >= signal.stopLoss;

  if (stopHit) {
    signal.status = "STOP_HIT";
    signal.closedAt = candle.time + duration;
    signal.closedPrice = signal.stopLoss;
    return signal;
  }

  updateSignalProgress(
    signal,
    candle.close,
    candle.time + duration
  );

  if (signal.status !== "ACTIVE") {
    return signal;
  }

  const targets = [
    ["TP1", signal.takeProfit1],
    ["TP2", signal.takeProfit2],
    ["TP3", signal.takeProfit3],
    ["TP4", signal.takeProfit4]
  ];

  for (const [name, target] of targets) {
    if (
      !Number.isFinite(target) ||
      target <= 0
    ) {
      continue;
    }

    const reached = signal.direction === "LONG"
      ? candle.high >= target
      : candle.low <= target;

    if (reached) {
      signal.targetProgress =
        signal.targetProgress || {};

      if (!signal.targetProgress[name]) {
        signal.targetProgress[name] = {
          reached: true,
          price: target,
          time: candle.time + duration
        };
      }
    }
  }

  if (signal.targetProgress?.TP2?.reached) {
    signal.status = "TARGET_HIT";
    signal.closedAt = candle.time + duration;
    signal.closedPrice = signal.takeProfit2;
    return signal;
  }
}

  // ========================================
  // 2. LIVE PRICE VALIDATION
  // ========================================

// ========================================
// 2. LIVE PRICE VALIDATION
// ========================================

const currentPrice = Number(livePrice);

if (
  Number.isFinite(currentPrice) &&
  currentPrice > 0
) {
  const liveStopHit =
    signal.direction === "LONG"
      ? currentPrice <= signal.stopLoss
      : currentPrice >= signal.stopLoss;

  if (liveStopHit) {
    signal.status = "STOP_HIT";
    signal.closedAt = currentTimeMs;
    signal.closedPrice = signal.stopLoss;
    return signal;
  }

  updateSignalProgress(
    signal,
    currentPrice,
    currentTimeMs
  );

  if (signal.status !== "ACTIVE") {
    return signal;
  }
}

  // ========================================
  // 3. LOWER TIMEFRAME STRUCTURE VALIDATION
  // ========================================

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
      Array.isArray(validationCandles)
        ? validationCandles.at(-1)
        : null;

    if (
      latestValidation &&
      latestValidation.time >= createdAtSeconds
    ) {
      const validation = getValidationStatus(
        candles,
        validationCandles,
        signal.direction
      );

      if (validation) {
        signal.validationTimeframe =
          validationInterval;

        signal.validationStatus =
          validation.status;

        signal.validationReferenceLevel =
          validation.referenceLevel ?? null;

        if (
          validation.status === "STRUCTURE_BROKEN"
        ) {
          signal.status = "INVALIDATED";
          signal.closedAt = currentTimeMs;

          signal.invalidationReason =
            validation.reason;

          return signal;
        }
      }
    }
  } catch (error) {
    // Missing validation data must not
    // automatically invalidate an active signal.
  }
  // ========================================
  // 4. SIGNAL EXPIRY
  // ========================================
  if (
    Number.isFinite(signal.expiresAt) &&
    currentTimeMs >= signal.expiresAt
  ) {
    signal.status = "NO_RESULT";
    signal.closedAt = currentTimeMs;
  }
  return signal;
}
// ========================================
// SIGNAL REGISTRATION
// ========================================
function registerSignal(
  symbol,
  interval,
  mode,
  decision,
  candleTime
) {
  if (
    !symbol ||
    !TIMEFRAMES[interval] ||
    !decision ||
    !["LONG", "SHORT"].includes(decision.direction) ||
    !Number.isFinite(decision.entry) ||
    !Number.isFinite(decision.stopLoss)
  ) {
    return null;
  }
  const dedupeKey =
  `${symbol}:${interval}:${mode}:${decision.strategy || decision.setupType || "MAIN"}:${candleTime}`;
  if (signals.has(dedupeKey)) {
  return signals.get(dedupeKey);
}
  const createdAt = Date.now();
  const duration = TIMEFRAMES[interval];
  const signal = {
    id: randomUUID(),

    ...decision,

    symbol,
    interval,
    mode,

    createdAt,
    createdAtSeconds: createdAt / 1000,

    expiresAt:
      createdAt + duration * 24 * 1000,

    candleTime,

    status: "ACTIVE",

    targetProgress: {},

    entryAlertStatus: "WAITING",
    entryApproachAlertSent: false,
    entryMissedAlertSent: false
  };

  signals.set(dedupeKey, signal);

  // Bound signal storage.

  if (signals.size > 2000) {
    const removable = [...signals.entries()]
      .find(([, item]) =>
        item.status !== "ACTIVE"
      );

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
    `TP3: ${signal.takeProfit3 ?? "N/A"}\n` +
    `TP4: ${signal.takeProfit4 ?? "N/A"}\n` +
    `Reason: ${signal.reason || "Technical setup"}`;

  queueBrowserAlert(
    `DTI NEW ${signal.direction} SIGNAL`,
    message
  );

  sendTelegram(message).catch(() => {});

  return signal;
}


// ========================================
// COMPLETE LIVE ANALYSIS
// ========================================

// Prevent the same signal from being graded simultaneously
// by analyzeMarket() and monitorActiveSignals().
const signalGradeLocks = new WeakSet();

async function gradeSignalSafely(
  signal,
  candles,
  price,
  technical
) {
  if (
    !signal ||
    typeof signal !== "object" ||
    signalGradeLocks.has(signal)
  ) {
    return false;
  }

  signalGradeLocks.add(signal);

  try {
    await gradeSignal(
      signal,
      candles,
      price,
      technical
    );

    return true;
  } finally {
    signalGradeLocks.delete(signal);
  }
}


// ========================================
// ACTIVE SIGNAL DECISION OVERRIDE
// ========================================

function applyActiveSignalDecision(
  decision,
  activeSignal
) {
  if (!activeSignal) return decision;

  return {
    ...decision,

    direction: activeSignal.direction,
    setupType: activeSignal.setupType,
    type: activeSignal.type || activeSignal.setupType,

    score: activeSignal.score,
    entry: activeSignal.entry,
    entryZoneLow: activeSignal.entryZoneLow,
    entryZoneHigh: activeSignal.entryZoneHigh,

    stopLoss: activeSignal.stopLoss,

    takeProfit1: activeSignal.takeProfit1,
    takeProfit2: activeSignal.takeProfit2,
    takeProfit3: activeSignal.takeProfit3,
    takeProfit4: activeSignal.takeProfit4,

    targetDetails: activeSignal.targetDetails,
    targetProgress: activeSignal.targetProgress,

    riskReward: activeSignal.riskReward,
    riskDistance: activeSignal.riskDistance,

    reason:
      `Tracking existing ACTIVE ${activeSignal.direction} signal`
  };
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

  // ----------------------------------------
  // 1. MARKET DATA
  // ----------------------------------------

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

  if (
    !Array.isArray(candles) ||
    candles.length < 60
  ) {
    throw new Error(
      `Insufficient market candles for ${symbol} ${interval}`
    );
  }

  // ----------------------------------------
  // 2. TECHNICAL INTELLIGENCE
  // ----------------------------------------

  const technical = technicalAnalysis(
    candles,
    higherBias(higherCandles)
  );

  const independentStrategies =
    buildIndependentStrategies(
      candles,
      technical
    );
    const validIndependentStrategies =
  independentStrategies.filter(strategy =>
    strategy &&
    ["LONG", "SHORT"].includes(strategy.direction) &&
    strategy.planStatus === "READY" &&
    Number.isFinite(strategy.entry) &&
    Number.isFinite(strategy.stopLoss) &&
    Number.isFinite(strategy.takeProfit1) &&
    Number.isFinite(strategy.takeProfit2) &&
    Number.isFinite(strategy.takeProfit3) &&
    Number.isFinite(strategy.takeProfit4)
  );
// REGISTER INDEPENDENT STRATEGY SIGNALS

const strategyCandleTime =
  candles[candles.length - 1].time;

for (const strategy of validIndependentStrategies) {
  const strategySignal = {
    ...strategy,

    strategy: strategy.strategy,
    setupType: strategy.strategy,

    direction: strategy.direction,
    status: "ACTIVE",

    entry: strategy.entry,
    stopLoss: strategy.stopLoss,

    takeProfit1: strategy.takeProfit1,
    takeProfit2: strategy.takeProfit2,
    takeProfit3: strategy.takeProfit3,
    takeProfit4: strategy.takeProfit4,

    riskReward: strategy.riskReward
  };

  registerSignal(
    symbol,
    interval,
    mode,
    strategySignal,
    strategyCandleTime
  );
}
  // ----------------------------------------
  // 3. MULTI-TIMEFRAME INTELLIGENCE
  // ----------------------------------------

  const multiTimeframeAnalysis =
    await buildMultiTimeframeAnalysis(symbol);

  const confluence =
    buildConfluenceSummary(
      multiTimeframeAnalysis
    );

  // ----------------------------------------
  // 4. PENDING SETUP ENGINE
  // ----------------------------------------

  const pendingSetupsForSymbol =
    await updatePendingSetupEngine(symbol);

  // ----------------------------------------
  // 5. UPDATE EXISTING SIGNALS
  // ----------------------------------------

  for (const signal of signals.values()) {
    if (
      signal.symbol !== symbol ||
      signal.interval !== interval ||
      signal.status !== "ACTIVE"
    ) {
      continue;
    }

    const previousStatus = signal.status;

    await gradeSignalSafely(
      signal,
      candles,
      price,
      technical
    );

    if (signal.status !== previousStatus) {
      const message =
        `DTI ${symbol} ${interval}\n` +
        `${signal.direction}: ${signal.status}`;

      queueBrowserAlert(
        `DTI SIGNAL ${signal.status}`,
        message
      );

      sendTelegram(message).catch(() => {});
    }
  }

  // ----------------------------------------
  // 6. CENTRAL DECISION ENGINE
  // ----------------------------------------

  let decision = decide(
  symbol,
  interval,
  mode,
  candles,
  technical,
  flow,
  price,
  confluence,
  independentStrategies
);
  // ----------------------------------------
  // 7. FIND EXISTING ACTIVE SIGNAL
  // ----------------------------------------

  let activeSignal = [...signals.values()].find(signal =>
  signal.symbol === symbol &&
  signal.interval === interval &&
  signal.mode === mode &&
  signal.status === "ACTIVE" &&
  !signal.strategy
);

  // An existing active signal has priority.
  // A fresh opposite candidate must not replace it.

  if (activeSignal) {
    decision = applyActiveSignalDecision(
      decision,
      activeSignal
    );

  } else if (
    decision.direction !== "WAIT"
  ) {

    // --------------------------------------
    // 8. REGISTER NEW SIGNAL
    // --------------------------------------

    const signal = registerSignal(
      symbol,
      interval,
      mode,
      decision,
      technical.candleTime
    );

    if (
      signal &&
      signal.status === "ACTIVE"
    ) {
      activeSignal = signal;

      decision = applyActiveSignalDecision(
        decision,
        activeSignal
      );

    } else {
      // Do not display an unregistered signal
      // as an active trade.

      decision = {
        ...decision,

        direction: "WAIT",

        entry: null,
        entryZoneLow: null,
        entryZoneHigh: null,

        stopLoss: null,

        takeProfit1: null,
        takeProfit2: null,
        takeProfit3: null,
        takeProfit4: null,

        targetDetails: null,
        targetProgress: null,

        riskReward: null,
        riskDistance: null,

        score: null,

        reason:
          "Signal candle already processed or signal not activated"
      };
    }
  }

  // ----------------------------------------
  // 9. POTENTIAL SETUP DISPLAY
  // ----------------------------------------

  const scenarios = Array.isArray(
    decision.scenarios
  )
    ? decision.scenarios
    : [];

  let potentialSetup = null;

if (
  !activeSignal &&
  decision.direction === "WAIT"
) {
  const longCount = confluence.longFactors.length;
  const shortCount = confluence.shortFactors.length;

  if (shortCount > longCount) {
    potentialSetup =
      scenarios.find(
        setup => setup.direction === "SHORT"
      ) || null;

  } else if (longCount > shortCount) {
    potentialSetup =
      scenarios.find(
        setup => setup.direction === "LONG"
      ) || null;
  }
}

  // Pending setup display is informational.
  // Confirmed pending entries remain managed
  // by updatePendingSetupEngine().

  // ----------------------------------------
  // 10. FINAL RESPONSE
  // ----------------------------------------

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

    signalConfidence:
      activeSignal
        ? activeSignal.score
        : decision.score,

    signalQuality:
      activeSignal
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

    note:
      "Research output, not verified win probability"
  };
}


// ========================================
// ACTIVE SIGNAL MONITOR
// ========================================

let signalMonitorRunning = false;


// ========================================
// ENTRY ALERT ENGINE
// ========================================

function monitorSignalEntry(
  signal,
  currentPrice
) {
  const entry = Number(signal.entry);

  if (
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !Number.isFinite(currentPrice) ||
    currentPrice <= 0
  ) {
    return;
  }

  const isLong =
    signal.direction === "LONG";

  const distance =
    Math.abs(currentPrice - entry) / entry;

  const reached = isLong
  ? currentPrice <= entry &&
    currentPrice >= entry * 0.995
  : currentPrice >= entry &&
    currentPrice <= entry * 1.005;

const missed = isLong
  ? currentPrice >= entry * 1.005 ||
    currentPrice < entry * 0.995
  : currentPrice <= entry * 0.995 ||
    currentPrice > entry * 1.005;

  const approaching =
    distance <= 0.0015;

  const alertStatus =
    signal.entryAlertStatus || "WAITING";

  let title = "";
  let message = "";

  // ENTRY REACHED
  if (
    reached &&
    !["REACHED", "MISSED"].includes(alertStatus)
  ) {
    signal.entryAlertStatus = "REACHED";

    title = "DTI ENTRY REACHED";

    message =
      `${signal.symbol} | ${signal.interval}\n` +
      `${signal.direction}\n` +
      `Entry: ${entry}\n` +
      `Current: ${currentPrice}`;
  }

  // ENTRY MISSED
  else if (
    missed &&
    !["REACHED", "MISSED"].includes(alertStatus)
  ) {
    signal.entryAlertStatus = "MISSED";

    title = "DTI ENTRY MISSED";

    message =
      `${signal.symbol} | ${signal.interval}\n` +
      `${signal.direction}\n` +
      `Entry: ${entry}\n` +
      `Current: ${currentPrice}`;
  }

  // ENTRY APPROACHING
  else if (
    approaching &&
    alertStatus === "WAITING"
  ) {
    signal.entryAlertStatus = "APPROACHING";

    title = "DTI ENTRY APPROACHING";

    message =
      `${signal.symbol} | ${signal.interval}\n` +
      `${signal.direction}\n` +
      `Entry: ${entry}\n` +
      `Current: ${currentPrice}`;
  }

  if (!title) return;

  queueBrowserAlert(
    title,
    message
  );

  sendTelegram(
    `${title}\n${message}`
  ).catch(() => {});
}


// ========================================
// ACTIVE SIGNAL MONITOR
// ========================================

async function monitorActiveSignals() {
  if (signalMonitorRunning) return;

  signalMonitorRunning = true;

  try {
    const activeSignals = [
      ...signals.values()
    ].filter(
      signal => signal.status === "ACTIVE"
    );

    // Group signals by symbol and timeframe.
    // Market data is fetched only once per group.

    const groups = new Map();

    for (const signal of activeSignals) {
      const key =
        `${signal.symbol}:${signal.interval}`;

      if (!groups.has(key)) {
        groups.set(key, []);
      }

      groups.get(key).push(signal);
    }

    for (const group of groups.values()) {
      const first = group[0];

      try {
        const [
          candles,
          price
        ] = await Promise.all([
          getCandles(
            first.symbol,
            first.interval,
            250
          ),

          getTicker(first.symbol)
        ]);

        const currentPrice = Number(price);

        if (
          !Array.isArray(candles) ||
          candles.length < 2 ||
          !Number.isFinite(currentPrice) ||
          currentPrice <= 0
        ) {
          continue;
        }

        for (const signal of group) {
          if (signal.status !== "ACTIVE") {
            continue;
          }

          const previousStatus =
            signal.status;

          const previousProgress =
            JSON.stringify(
              signal.targetProgress || null
            );

          // --------------------------------
          // 1. GRADE SIGNAL FIRST
          // --------------------------------

          await gradeSignalSafely(
            signal,
            candles,
            currentPrice,
            null
          );

          // --------------------------------
          // 2. CHECK STATUS CHANGE
          // --------------------------------

          if (
            signal.status !== previousStatus
          ) {
            const message =
              `DTI ${signal.symbol} ${signal.interval}\n` +
              `${signal.direction}: ${signal.status}`;

            queueBrowserAlert(
              `DTI SIGNAL ${signal.status}`,
              message
            );

            sendTelegram(message).catch(() => {});
          }

          // Do not send entry alerts for a
          // signal that has already closed.

          if (signal.status !== "ACTIVE") {
            continue;
          }

          // --------------------------------
          // 3. ENTRY ALERTS
          // --------------------------------

          monitorSignalEntry(
            signal,
            currentPrice
          );

          // --------------------------------
          // 4. TARGET PROGRESS ALERT
          // --------------------------------

          const currentProgress =
            JSON.stringify(
              signal.targetProgress || null
            );

          if (
            currentProgress !== previousProgress &&
            signal.targetProgress
          ) {
            const progressMessage =
              `DTI TARGET PROGRESS\n` +
              `${signal.symbol} | ${signal.interval}\n` +
              `${signal.direction}\n` +
              `Progress: ${currentProgress}`;

            queueBrowserAlert(
              "DTI TARGET PROGRESS",
              progressMessage
            );

            sendTelegram(
              progressMessage
            ).catch(() => {});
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


// ========================================
// AUTOMATIC SIGNAL MONITORING
// ========================================

setInterval(() => {
  monitorActiveSignals().catch(() => {});
}, 15000);



 // ========================================
 // RULE-BASED STRATEGY BUILDER
 // ========================================

function compileStrategy(text) {
  const original = String(text || "").trim();
  const input = original.toLowerCase();

  if (!original || original.length > 500) {
    throw new Error(
      "Strategy description must contain 1-500 characters"
    );
  }

  const direction =
    /\b(short|sell)\b/.test(input)
      ? "SHORT"
      : /\b(long|buy)\b/.test(input)
        ? "LONG"
        : null;

  const rsiMatch = input.match(
    /\brsi(?:\s*\(\s*14\s*\))?\s*(?:is\s*)?(below|under|above|over|<|>)\s*(\d+(?:\.\d+)?)/i
  );

  const emaMatch = input.match(
    /\b(above|below|holds?|over|under)\s+(?:the\s+)?(\d+)\s*ema\b/i
  );

  if (!direction || !rsiMatch) {
    throw new Error(
      "Supported example: Buy when RSI(14) is below 30"
    );
  }

  const threshold = Number(rsiMatch[2]);

  if (
    !Number.isFinite(threshold) ||
    threshold < 0 ||
    threshold > 100
  ) {
    throw new Error(
      "RSI threshold must be between 0 and 100"
    );
  }

  const emaPeriod = emaMatch
    ? Number(emaMatch[2])
    : null;

  if (
    emaPeriod !== null &&
    ![20, 50, 200].includes(emaPeriod)
  ) {
    throw new Error(
      "Supported EMA periods: 20, 50, 200"
    );
  }

  const rsiOperator = [
    "below",
    "under",
    "<"
  ].includes(rsiMatch[1])
    ? "<"
    : ">";

  const emaOperator = emaMatch
    ? ["below", "under"].includes(
        emaMatch[1]
      )
      ? "<"
      : ">"
    : null;

  return {
    id: randomUUID(),

    description: original,

    direction,

    rsiOperator,
    rsiThreshold: threshold,

    emaPeriod,
    emaOperator,

    stopLossATR: 1.5,

    targetRR: CONFIG.target2RR || 3,

    note:
      "Limited RSI/EMA rule parser. " +
      "Only explicitly supported conditions are evaluated."
  };
}


// ========================================
// CUSTOM STRATEGY EVALUATION
// ========================================

function evaluateCustomStrategy(
  candles,
  strategy
) {
  if (
    !Array.isArray(candles) ||
    candles.length < 30 ||
    !strategy ||
    !["LONG", "SHORT"].includes(strategy.direction)
  ) {
    return null;
  }

  const closes = candles.map(
    candle => Number(candle.close)
  );

  if (
    closes.some(
      value => !Number.isFinite(value) || value <= 0
    )
  ) {
    return null;
  }

  const price = closes.at(-1);

  const value = rsi(closes);

  const volatility = atr(candles);

  if (
    !Number.isFinite(value) ||
    !Number.isFinite(volatility) ||
    volatility <= 0
  ) {
    return null;
  }

  const rsiPassed =
    strategy.rsiOperator === "<"
      ? value < strategy.rsiThreshold
      : value > strategy.rsiThreshold;

  if (!rsiPassed) {
    return null;
  }

  let trendEMA = null;

  if (strategy.emaPeriod) {
    trendEMA = ema(
      closes,
      strategy.emaPeriod
    );

    if (!Number.isFinite(trendEMA)) {
      return null;
    }

    const emaPassed =
      strategy.emaOperator === "<"
        ? price < trendEMA
        : price > trendEMA;

    if (!emaPassed) {
      return null;
    }
  }

  const isLong =
    strategy.direction === "LONG";

  const risk =
    volatility * strategy.stopLossATR;

  if (
    !Number.isFinite(risk) ||
    risk <= 0
  ) {
    return null;
  }

  const targetRR =
    Number(strategy.targetRR) > 0
      ? Number(strategy.targetRR)
      : 3;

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
      ? price + risk * targetRR
      : price - risk * targetRR,

    riskReward: targetRR,

    indicators: {
      rsi: value,
      emaPeriod: strategy.emaPeriod,
      emaValue: trendEMA,
      atr: volatility
    }
  };
}


// ========================================
// HISTORICAL DATA CONTINUITY
// ========================================

function continuousCandles(
  candles,
  duration
) {
  if (
    !Array.isArray(candles) ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    return [];
  }

  const sorted = candles
    .filter(candle =>
      candle &&
      Number.isFinite(Number(candle.time)) &&
      Number.isFinite(Number(candle.open)) &&
      Number.isFinite(Number(candle.high)) &&
      Number.isFinite(Number(candle.low)) &&
      Number.isFinite(Number(candle.close)) &&
      Number(candle.high) >= Number(candle.low)
    )
    .map(candle => ({
      ...candle,
      time: Number(candle.time),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume) || 0
    }))
    .sort((a, b) => a.time - b.time);

  if (sorted.length < 2) {
    return sorted;
  }

  const unique = [];

  for (const candle of sorted) {
    const previous = unique.at(-1);

    if (
      previous &&
      previous.time === candle.time
    ) {
      unique[unique.length - 1] = candle;
      continue;
    }

    unique.push(candle);
  }

  let start = 0;

  for (let i = 1; i < unique.length; i++) {
    if (
      unique[i].time - unique[i - 1].time !== duration
    ) {
      start = i;
    }
  }

  return unique.slice(start);
}


// ========================================
// HISTORICAL HIGHER TIMEFRAME BIAS
// NO FUTURE CANDLE LEAKAGE
// ========================================

function historicalHigherBias(
  candles,
  duration,
  analysisTime
) {
  if (
    !Array.isArray(candles) ||
    !Number.isFinite(duration) ||
    !Number.isFinite(analysisTime)
  ) {
    return "NEUTRAL";
  }

  let left = 0;
  let right = candles.length;

  // Only candles that have completely closed
  // before analysisTime are permitted.

  while (left < right) {
    const middle = Math.floor(
      (left + right) / 2
    );

    const candleCloseTime =
      candles[middle].time + duration;

    if (candleCloseTime <= analysisTime) {
      left = middle + 1;
    } else {
      right = middle;
    }
  }

  const completedCandles =
    candles.slice(
      Math.max(0, left - 200),
      left
    );

  if (completedCandles.length < 50) {
    return "NEUTRAL";
  }

  return higherBias(completedCandles);
}


// ========================================
// BACKTEST TRADE ENTRY
// ========================================

function openBacktestTrade(
  signal,
  candle,
  capital
) {
  if (
    !signal ||
    !candle ||
    !Number.isFinite(capital) ||
    capital <= 0
  ) {
    return null;
  }

  const isLong =
    signal.direction === "LONG";

  if (
    !isLong &&
    signal.direction !== "SHORT"
  ) {
    return null;
  }

  const candleOpen = Number(candle.open);

  if (
    !Number.isFinite(candleOpen) ||
    candleOpen <= 0
  ) {
    return null;
  }

  // Signal is generated from the previous
  // completed candle. Execution is next candle open.

  const entry = candleOpen * (
    isLong
      ? 1 + CONFIG.slippageRate
      : 1 - CONFIG.slippageRate
  );

  let stopLoss = Number(signal.stopLoss);

const isIndependent =
  Boolean(signal.strategy);

const plannedRisk =
  Number(signal.riskDistance);

if (
  isIndependent &&
  Number.isFinite(plannedRisk) &&
  plannedRisk > 0
) {
  stopLoss = isLong
    ? entry - plannedRisk
    : entry + plannedRisk;
}

  if (
    !Number.isFinite(stopLoss) ||
    stopLoss <= 0 ||
    (isLong && entry <= stopLoss) ||
    (!isLong && entry >= stopLoss)
  ) {
    return null;
  }

  const risk =
    Math.abs(entry - stopLoss);

  if (
    !Number.isFinite(risk) ||
    risk <= 0
  ) {
    return null;
  }

  const estimatedExit = stopLoss * (
    isLong
      ? 1 - CONFIG.slippageRate
      : 1 + CONFIG.slippageRate
  );

  const estimatedCost =
    Math.abs(entry - estimatedExit) +
    (entry + estimatedExit) * CONFIG.feeRate;

  if (
    !Number.isFinite(estimatedCost) ||
    estimatedCost <= 0
  ) {
    return null;
  }

  const riskBudget =
    capital * CONFIG.riskPerTrade;

  const riskBasedQuantity =
    riskBudget / estimatedCost;

  const capitalBasedQuantity =
    capital /
    (entry * (1 + CONFIG.feeRate));

  const quantity = Math.min(
    riskBasedQuantity,
    capitalBasedQuantity
  );

  if (
    !Number.isFinite(quantity) ||
    quantity <= 0
  ) {
    return null;
  }

  // Prefer the actual target supplied by the
  // decision engine. Use configured RR only
  // when no valid target is available.

  const suppliedTarget =
    Number(signal.takeProfit2);

  const fallbackRR =
    Number(CONFIG.target2RR) > 0
      ? Number(CONFIG.target2RR)
      : 3;

  const fallbackTarget = isLong
    ? entry + risk * fallbackRR
    : entry - risk * fallbackRR;

  const target =
  isIndependent &&
  Number.isFinite(plannedRisk) &&
  plannedRisk > 0
    ? entry + (isLong ? 1 : -1) * plannedRisk * 2
    : (
        Number.isFinite(suppliedTarget) &&
        suppliedTarget > 0 &&
        (
          isLong
            ? suppliedTarget > entry
            : suppliedTarget < entry
        )
      )
        ? suppliedTarget
        : fallbackTarget;

  if (
    !Number.isFinite(target) ||
    target <= 0
  ) {
    return null;
  }
const normalizeTarget = (value) => {
  const price = Number(value);

  if (
    !Number.isFinite(price) ||
    price <= 0
  ) {
    return null;
  }

  if (
    isLong
      ? price <= entry
      : price >= entry
  ) {
    return null;
  }

  return price;
};

const takeProfit1 = isIndependent && plannedRisk > 0
  ? entry + (isLong ? 1 : -1) * plannedRisk
  : normalizeTarget(signal.takeProfit1);

const takeProfit3 = isIndependent && plannedRisk > 0
  ? entry + (isLong ? 1 : -1) * plannedRisk * 3
  : normalizeTarget(signal.takeProfit3);

const takeProfit4 = isIndependent && plannedRisk > 0
  ? entry + (isLong ? 1 : -1) * plannedRisk * 4
  : normalizeTarget(signal.takeProfit4);
  const targetLevels = [
  takeProfit1,
  target,
  takeProfit3,
  takeProfit4
].filter(Number.isFinite);

const orderedTargets = targetLevels.every(
  (value, index, array) =>
    index === 0 ||
    (
      isLong
        ? value > array[index - 1]
        : value < array[index - 1]
    )
);

if (!orderedTargets) {
  return null;
}
  return {
    direction: signal.direction,

    setupType:
      signal.setupType ||
      signal.type ||
      "UNKNOWN",

    entry,
    stopLoss,

    takeProfit1,
takeProfit2: target,
takeProfit3,
takeProfit4,

    quantity,

remainingQuantity: quantity,

realizedGrossPnL: 0,
realizedFees: 0,

targetsHit: {
  tp1: false,
  tp2: false,
  tp3: false,
  tp4: false
},

riskDistance: risk,
    riskReward:
      Math.abs(target - entry) / risk,

    entryTime: candle.time,

    entryFee:
      entry * quantity * CONFIG.feeRate
  };
}


// ========================================
// BACKTEST TRADE EXIT
// ========================================
function closeBacktestPartial(
  trade,
  exitPrice,
  exitTime,
  reason,
  closeQuantity
) {
  if (!trade || !Number.isFinite(exitPrice) || exitPrice <= 0) {
    return null;
  }

  const remaining =
    Number(trade.remainingQuantity ?? trade.quantity);

  const quantityToClose = Math.min(
    remaining,
    Number(closeQuantity)
  );

  if (
    !Number.isFinite(quantityToClose) ||
    quantityToClose <= 0
  ) {
    return null;
  }

  const isLong = trade.direction === "LONG";

  const executionPrice =
    exitPrice * (
      isLong
        ? 1 - CONFIG.slippageRate
        : 1 + CONFIG.slippageRate
    );

  const grossPnL = isLong
    ? (executionPrice - trade.entry) * quantityToClose
    : (trade.entry - executionPrice) * quantityToClose;

  const allocatedEntryFee =
    trade.entryFee * (quantityToClose / trade.quantity);

  const exitFee =
    executionPrice * quantityToClose * CONFIG.feeRate;

  const totalFees = allocatedEntryFee + exitFee;
  const netPnL = grossPnL - totalFees;

  trade.remainingQuantity = Math.max(
    0,
    remaining - quantityToClose
  );

  trade.realizedGrossPnL =
    (trade.realizedGrossPnL || 0) + grossPnL;

  trade.realizedFees =
    (trade.realizedFees || 0) + totalFees;
trade.realizedNetPnL =
  (trade.realizedNetPnL || 0) + netPnL;
  return {
    quantity: quantityToClose,
    exitPrice: executionPrice,
    exitTime,
    exitReason: reason,
    grossPnL,
    totalFees,
    netPnL
  };
}
function closeBacktestTrade(
  trade,
  exitPrice,
  exitTime,
  reason
) {
  if (!trade) {
    return null;
  }

  const remainingQuantity =
    Number(trade.remainingQuantity ?? trade.quantity);

  // Close only the remaining quantity.
  const finalPartial = closeBacktestPartial(
    trade,
    exitPrice,
    exitTime,
    reason,
    remainingQuantity
  );

  if (!finalPartial) {
    return null;
  }

  const grossPnL =
    trade.realizedGrossPnL || 0;

  const totalFees =
    trade.realizedFees || 0;

  const netPnL =
    grossPnL - totalFees;

  return {
    ...trade,

    exitPrice: finalPartial.exitPrice,
    exitTime,
    exitReason: reason,

    remainingQuantity: 0,

    grossPnL,
totalFees,
netPnL,
finalPartialNetPnL: finalPartial.netPnL,

    result:
      netPnL > 0
        ? "WIN"
        : netPnL < 0
          ? "LOSS"
          : "BREAKEVEN"
  };
}


// ========================================
// BACKTEST INTRABAR EXIT CHECK
// CONSERVATIVE STOP-FIRST RULE
// ========================================

function checkBacktestExit(
  trade,
  candle
) {
  const isLong =
    trade.direction === "LONG";

  const stopHit = isLong
    ? candle.low <= trade.stopLoss
    : candle.high >= trade.stopLoss;

  const targetHit = isLong
    ? candle.high >= trade.takeProfit2
    : candle.low <= trade.takeProfit2;

  // If both levels are touched in the same
  // candle, candle order is unknown.
  // Conservative simulation assumes stop first.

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


// ========================================
// PERFORMANCE CALCULATION
// ========================================

function calculatePerformance(
  trades,
  equityCurve,
  capital
) {
  const wins = trades.filter(
    trade => trade.netPnL > 0
  );

  const losses = trades.filter(
    trade => trade.netPnL < 0
  );

  const profit = wins.reduce(
    (sum, trade) => sum + trade.netPnL,
    0
  );

  const loss = Math.abs(
    losses.reduce(
      (sum, trade) => sum + trade.netPnL,
      0
    )
  );

  let peak = CONFIG.initialCapital;
  let maxDrawdown = 0;

  for (const point of equityCurve) {
    peak = Math.max(
      peak,
      point.equity
    );

    if (peak > 0) {
      maxDrawdown = Math.max(
        maxDrawdown,
        (peak - point.equity) / peak * 100
      );
    }
  }

  const netProfit =
    capital - CONFIG.initialCapital;

  const strategyPerformance = {};

  for (const trade of trades) {
    const type =
      trade.setupType || "UNKNOWN";

    if (!strategyPerformance[type]) {
      strategyPerformance[type] = {
        totalTrades: 0,
        winningTrades: 0,
        losingTrades: 0,
        netProfit: 0
      };
    }

    const group =
      strategyPerformance[type];

    group.totalTrades++;
    group.netProfit += trade.netPnL;

    if (trade.netPnL > 0) {
      group.winningTrades++;
    } else if (trade.netPnL < 0) {
      group.losingTrades++;
    }
  }

  for (
    const group of Object.values(strategyPerformance)
  ) {
    group.winRate =
      group.totalTrades > 0
        ? group.winningTrades /
          group.totalTrades * 100
        : null;
  }

  return {
    totalTrades: trades.length,

    winningTrades: wins.length,
    losingTrades: losses.length,

    breakevenTrades:
      trades.length - wins.length - losses.length,

    winRate:
      trades.length > 0
        ? wins.length / trades.length * 100
        : null,

    profitFactor:
      loss > 0
        ? profit / loss
        : null,

    netProfit,

    returnPercent:
      netProfit /
      CONFIG.initialCapital * 100,

    maxDrawdown,

    initialCapital:
      CONFIG.initialCapital,

    finalCapital: capital,

    totalFees: trades.reduce(
      (sum, trade) => sum + trade.totalFees,
      0
    ),

    expectancy:
      trades.length > 0
        ? netProfit / trades.length
        : null,

    strategyPerformance
  };
}


// ========================================
// HISTORICAL BACKTEST ENGINE
// ========================================

async function runBacktest(job) {
  try {
    job.progress = 5;
    job.message =
      "Preparing historical market data";

    const duration =
      TIMEFRAMES[job.interval];

    const higherInterval =
      HIGHER_TIMEFRAMES[job.interval];

    const higherDuration =
      TIMEFRAMES[higherInterval];

    if (
      !duration ||
      !higherDuration ||
      !Number.isFinite(Number(job.days)) ||
      Number(job.days) <= 0
    ) {
      throw new Error(
        "Invalid backtest timeframe or period"
      );
    }

    const requested = Math.min(
      18000,
      Math.ceil(
        Number(job.days) * 86400 / duration
      ) + 250
    );

    job.progress = 10;
    job.message =
      "Downloading historical candles";

    let candles = await getCandles(
      job.symbol,
      job.interval,
      requested
    );

    let higherCandles = await getCandles(
      job.symbol,
      higherInterval,
      Math.min(
        18000,
        Math.ceil(
          requested * duration / higherDuration
        ) + 250
      )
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

    // Require enough higher timeframe history
    // before beginning the backtest.

    const firstUsableHigherClose =
      higherCandles[49].time + higherDuration;

    const startIndex = candles.findIndex(
      (candle, index) =>
        index >= 200 &&
        candle.time + duration >=
          firstUsableHigherClose
    );

    if (
      startIndex < 0 ||
      startIndex >= candles.length - 1
    ) {
      throw new Error(
        "Historical periods do not overlap"
      );
    }

    job.progress = 35;
    job.message =
      "Replaying historical market";

    let capital =
      CONFIG.initialCapital;
const initialBacktestCapital = capital;
    let activeTrade = null;
    
const independentActiveTrades = new Map();

const independentTrades = [];

const independentCapital = new Map();
const independentDiagnostics = {};
const independentEquityCurves = new Map();

const independentStrategyNames = [
  "EMA_TREND",
  "RSI_REVERSAL",
  "MOMENTUM",
  "RESISTANCE_BREAKOUT",
  "SUPPORT_BREAKDOWN"
];

for (const name of independentStrategyNames) {
  independentCapital.set(name, initialBacktestCapital);

  independentDiagnostics[name] = {
    evaluated: 0,
    signals: 0,
    executed: 0,
    rejected: 0
  };

  independentEquityCurves.set(name, [{
    time: candles[startIndex - 1].time,
    equity: initialBacktestCapital
  }]);
}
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

    // Historical backtest deliberately does not
    // use current live flow, news or macro data.

    const historicalFlow = {
      status: "UNAVAILABLE",
      bias: "UNKNOWN"
    };

    const historicalConfluence = {
      longFactors: [],
      shortFactors: [],
      factors: [],
      bias: "NEUTRAL",
      direction: "NEUTRAL",
      conflict: false
    };

    for (
      let i = startIndex;
      i < candles.length;
      i++
    ) {
      const candle = candles[i];

// ========================================
// INDEPENDENT STRATEGY TRADE MANAGEMENT
// ========================================

for (const [strategyName, trade] of independentActiveTrades) {

  const isLong = trade.direction === "LONG";

  // STOP LOSS ALWAYS HAS PRIORITY
  const stopHit = isLong
    ? candle.low <= trade.stopLoss
    : candle.high >= trade.stopLoss;

  if (stopHit) {

    const stopPrice = isLong
      ? Math.min(candle.open, trade.stopLoss)
      : Math.max(candle.open, trade.stopLoss);

    const closed = closeBacktestTrade(
      trade,
      stopPrice,
      candle.time,
      "STOP_LOSS"
    );

    if (closed) {
      independentCapital.set(
  strategyName,
  independentCapital.get(strategyName) +
  closed.finalPartialNetPnL
);

      independentTrades.push({
        ...closed,
        strategy: strategyName,
        setupType: strategyName
      });
    }

    independentActiveTrades.delete(strategyName);
    continue;
  }

  // CHECK TARGETS IN ORDER
  const targets = [
    { key: "tp1", price: trade.takeProfit1 },
    { key: "tp2", price: trade.takeProfit2 },
    { key: "tp3", price: trade.takeProfit3 },
    { key: "tp4", price: trade.takeProfit4 }
  ];

  for (const target of targets) {

    if (trade.targetsHit[target.key]) {
      continue;
    }

    const targetPrice = Number(target.price);

    if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
      continue;
    }

    const reached = isLong
      ? candle.high >= targetPrice
      : candle.low <= targetPrice;

    if (!reached) {
      continue;
    }

    trade.targetsHit[target.key] = true;

    // TP4 CLOSES THE REMAINING QUANTITY
    if (target.key === "tp4") {

      const closed = closeBacktestTrade(
        trade,
        targetPrice,
        candle.time,
        "TP4"
      );

      if (closed) {
        independentCapital.set(
  strategyName,
  independentCapital.get(strategyName) +
  closed.finalPartialNetPnL
);

        independentTrades.push({
          ...closed,
          strategy: strategyName,
          setupType: strategyName
        });
      }

      independentActiveTrades.delete(strategyName);
break;
    } else {

      // TP1, TP2, TP3 CLOSE 25% EACH
      const partial = closeBacktestPartial(
  trade,
  targetPrice,
  candle.time,
  target.key.toUpperCase(),
  trade.quantity * 0.25
);

if (partial) {
  independentCapital.set(
    strategyName,
    independentCapital.get(strategyName) + partial.netPnL
  );
    }
  }
}

} // CLOSE independentActiveTrades LOOP

// ------------------------------------
// 1. MANAGE

      // ------------------------------------
      // 1. MANAGE OPEN TRADE
      // ------------------------------------

      if (activeTrade) {

  const trade = activeTrade;
  const isLong = trade.direction === "LONG";

  // STOP LOSS FIRST — CONSERVATIVE RULE
  const stopHit = isLong
    ? candle.low <= trade.stopLoss
    : candle.high >= trade.stopLoss;

  if (stopHit) {

    const stopPrice = isLong
      ? Math.min(candle.open, trade.stopLoss)
      : Math.max(candle.open, trade.stopLoss);

    const closed = closeBacktestTrade(
      trade,
      stopPrice,
      candle.time,
      "STOP_LOSS"
    );

    if (closed) {
  capital += closed.finalPartialNetPnL;
  trades.push(closed);
}
    activeTrade = null;
  }

  else {

    const targets = [
      { key: "tp1", price: trade.takeProfit1 },
      { key: "tp2", price: trade.takeProfit2 },
      { key: "tp3", price: trade.takeProfit3 },
      { key: "tp4", price: trade.takeProfit4 }
    ];

    for (const target of targets) {

      if (trade.targetsHit[target.key]) {
        continue;
      }

      const targetPrice = Number(target.price);

      if (
        !Number.isFinite(targetPrice) ||
        targetPrice <= 0
      ) {
        continue;
      }

      const reached = isLong
        ? candle.high >= targetPrice
        : candle.low <= targetPrice;

      if (!reached) {
        continue;
      }

      trade.targetsHit[target.key] = true;

      if (target.key === "tp4") {

        const closed = closeBacktestTrade(
          trade,
          targetPrice,
          candle.time,
          "TP4"
        );

        if (closed) {
          capital += closed.finalPartialNetPnL;
          trades.push(closed);
        }

        activeTrade = null;

      } else {

        const partial = closeBacktestPartial(
  trade,
  targetPrice,
  candle.time,
  target.key.toUpperCase(),
  trade.quantity * 0.25
);

if (partial) {
  capital += partial.netPnL;
}
      }
    }
  }
}

      // ------------------------------------
      // 2. MARK TO MARKET EQUITY
      // ------------------------------------

      let markedEquity = capital;

      if (activeTrade) {
  const sign =
    activeTrade.direction === "LONG" ? 1 : -1;

  const remainingQuantity =
    activeTrade.remainingQuantity;

  const remainingEntryFee =
    activeTrade.entryFee *
    (remainingQuantity / activeTrade.quantity);

  const unrealizedPnL =
    sign *
    (candle.close - activeTrade.entry) *
    remainingQuantity;

  const estimatedExitFee =
    candle.close *
    remainingQuantity *
    CONFIG.feeRate;

  markedEquity +=
    unrealizedPnL -
    remainingEntryFee -
    estimatedExitFee;
}
// ========================================
// INDEPENDENT STRATEGY EQUITY TRACKING
// ========================================

for (const strategyName of independentStrategyNames) {
  let strategyEquity =
    independentCapital.get(strategyName);

  const trade =
    independentActiveTrades.get(strategyName);

  if (trade) {
  const sign =
    trade.direction === "LONG" ? 1 : -1;

  const remainingQuantity =
    trade.remainingQuantity;

  const remainingEntryFee =
    trade.entryFee *
    (remainingQuantity / trade.quantity);

  const unrealizedPnL =
    sign *
    (candle.close - trade.entry) *
    remainingQuantity;

  const estimatedExitFee =
    candle.close *
    remainingQuantity *
    CONFIG.feeRate;

  strategyEquity +=
    unrealizedPnL -
    remainingEntryFee -
    estimatedExitFee;
}

  independentEquityCurves.get(strategyName).push({
    time: candle.time,
    equity: strategyEquity
  });
}
      equityCurve.push({
        time: candle.time,
        equity: markedEquity
      });

 if (capital <= 0) {
  activeTrade = null;
}
      // ------------------------------------
      // 3. PROGRESS UPDATES
      // ------------------------------------

      if (i % 100 === 0) {
        job.progress = Math.min(
          95,
          35 + Math.floor(
            60 * (i - startIndex) /
            Math.max(
              1,
              candles.length - startIndex
            )
          )
        );

        await sleep(1);
      }

      // No overlapping positions.
      // A new signal is evaluated only when
      // there is no active trade.

      if (i >= candles.length - 1) {
  continue;
}

      // ------------------------------------
      // 4. BUILD HISTORICAL CANDLE WINDOW
      // ------------------------------------

      const window = candles.slice(
        Math.max(0, i - 249),
        i + 1
      );

      let signal = null;

      // ------------------------------------
      // 5. CUSTOM STRATEGY
      // ------------------------------------

      if (job.strategy) {
        signal = evaluateCustomStrategy(
          window,
          job.strategy
        );

      } else {

        // ----------------------------------
        // 6. HISTORICAL HTF BIAS
        // ----------------------------------

        const analysisTime =
          candle.time + duration;

        const bias = historicalHigherBias(
          higherCandles,
          higherDuration,
          analysisTime
        );

        // ----------------------------------
        // 7. TECHNICAL ANALYSIS
        // ----------------------------------

        const technical = technicalAnalysis(
          window,
          bias
        );

// ========================================
// INDEPENDENT STRATEGY BACKTEST
// ========================================

const strategySignals = buildIndependentStrategies(
  window,
  technical
);

for (const strategySignal of strategySignals) {

  const strategyName = strategySignal.strategy;

  if (
    !strategyName ||
    !["LONG", "SHORT"].includes(strategySignal.direction) ||
    strategySignal.planStatus !== "READY"
  ) {
    continue;
  }

  if (!independentCapital.has(strategyName)) {
    independentCapital.set(
  strategyName,
  initialBacktestCapital
);

    independentDiagnostics[strategyName] = {
      evaluated: 0,
      signals: 0,
      executed: 0,
      rejected: 0
    };
  }

  const stats = independentDiagnostics[strategyName];

  stats.evaluated++;

  if (independentActiveTrades.has(strategyName)) {
    continue;
  }

  stats.signals++;

  if (i >= candles.length - 1) {
    continue;
  }

  const independentSignal = {
    ...strategySignal,

    symbol: job.symbol,
    interval: job.interval,
    mode: job.mode,

    strategy: strategyName,
    setupType: strategyName,

    entry: strategySignal.entry,
    stopLoss: strategySignal.stopLoss,

    takeProfit1: strategySignal.takeProfit1,
    takeProfit2: strategySignal.takeProfit2,
    takeProfit3: strategySignal.takeProfit3,
    takeProfit4: strategySignal.takeProfit4
  };

  const trade = openBacktestTrade(
    independentSignal,
    candles[i + 1],
    independentCapital.get(strategyName)
  );

  if (trade) {
    independentActiveTrades.set(strategyName, trade);
    stats.executed++;
  } else {
    stats.rejected++;
  }
}

        // ----------------------------------
        // 8. CENTRAL DECISION ENGINE
        // ----------------------------------

        signal = decide(
  job.symbol,
  job.interval,
  job.mode,
  window,
  technical,
  historicalFlow,
  candle.close,
  historicalConfluence,
  strategySignals
);

      diagnostics.evaluatedCandles++;

      if (
        !signal ||
        signal.direction === "WAIT"
      ) {
        diagnostics.waitSignals++;
        continue;
      }

      if (
        signal.direction === "BUY" ||
        signal.direction === "LONG"
      ) {
        diagnostics.buySignals++;
      }

      if (
        signal.direction === "SELL" ||
        signal.direction === "SHORT"
      ) {
        diagnostics.sellSignals++;
      }

      // ------------------------------------
      // 9. EXECUTE ON NEXT CANDLE OPEN
      // ------------------------------------

      if (!activeTrade && i < candles.length - 1) {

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

// CLOSE MAIN HISTORICAL CANDLE LOOP
}
}

// --------------------------------------
// 10. CLOSE REMAINING TRADE

    // --------------------------------------
    // 10. CLOSE REMAINING TRADE
    // --------------------------------------

   if (activeTrade) {
  const last = candles.at(-1);

  const closed = closeBacktestTrade(
    activeTrade,
    last.close,
    last.time,
    "END_OF_BACKTEST"
  );

  if (closed) {
    capital += closed.finalPartialNetPnL;
    trades.push(closed);

    equityCurve.push({
      time: last.time,
      equity: capital
    });
  }
}
// ========================================
// CLOSE REMAINING INDEPENDENT TRADES
// ========================================

const lastIndependentCandle = candles.at(-1);

for (const [strategyName, trade] of independentActiveTrades) {

  const closed = closeBacktestTrade(
    trade,
    lastIndependentCandle.close,
    lastIndependentCandle.time,
    "END_OF_BACKTEST"
  );

  if (closed) {
    independentCapital.set(
      strategyName,
      independentCapital.get(strategyName) +
      closed.finalPartialNetPnL
    );

    independentTrades.push({
      ...closed,
      strategy: strategyName,
      setupType: strategyName
    });
  }
}

independentActiveTrades.clear();

    // ========================================
    // FINAL INDEPENDENT EQUITY UPDATE
    // ========================================

    for (const strategyName of independentStrategyNames) {
      const finalCapital =
        independentCapital.get(strategyName);

      const curve =
        independentEquityCurves.get(strategyName);

      if (curve && curve.length > 0) {
        const lastPoint = curve[curve.length - 1];

        if (lastPoint.time === lastIndependentCandle.time) {
          lastPoint.equity = finalCapital;
        } else {
          curve.push({
            time: lastIndependentCandle.time,
            equity: finalCapital
          });
        }
      }
    }

    // ========================================
    // STRATEGY-WISE PERFORMANCE
    // ========================================

    const independentPerformance = {};

    for (const strategyName of independentCapital.keys()) {
      const strategyTradeHistory =
        independentTrades.filter(
          trade => trade.strategy === strategyName
        );

      const strategyEquity =
        independentEquityCurves.get(strategyName) || [];

      independentPerformance[strategyName] =
        calculatePerformance(
          strategyTradeHistory,
          strategyEquity,
          independentCapital.get(strategyName)
        );
    }

    // --------------------------------------
    // 11. FINAL PERFORMANCE
    // --------------------------------------

    const performance =
      calculatePerformance(
        trades,
        equityCurve,
        capital
      );

    job.result = {
      symbol: job.symbol,

      interval: job.interval,

      mode: job.mode,

      higherInterval,

      period: {
        start: candles[startIndex].time,
        end: candles.at(-1).time
      },

      settings: {
        ...CONFIG
      },

      historicalCandles:
        candles.length,

      performance: {
        ...performance,
        diagnostics
      },
independentStrategyPerformance: {
  diagnostics: independentDiagnostics,
  performance: independentPerformance,
  totalTrades: independentTrades.length,
  recentTrades: independentTrades.slice(-100)
},
      recentTrades:
        trades.slice(-100),

      equityCurve,

      note:
        "Historical technical replay. " +
        "Signals use completed candles and execute " +
        "on the next candle open. Historical flow, " +
        "news and macro are not simulated. " +
        "Same-candle stop/target ambiguity uses " +
        "conservative stop-first execution."
    };

    job.status = "COMPLETED";
    job.progress = 100;

    job.message =
      "Historical backtest completed";

  } catch (error) {
    job.status = "FAILED";

    job.error =
      error.message;

    job.message =
      error.message;

  } finally {
    backtestRunning = false;
  }
}



// ========================================
// PAPER TRADING
// ========================================

function calculatePaperPnL(
  trade,
  exitPrice
) {
  const isLong =
    trade.direction === "LONG";

  const grossPnL = isLong
    ? (exitPrice - trade.entry) * trade.quantity
    : (trade.entry - exitPrice) * trade.quantity;

  const entryFee =
    trade.entry * trade.quantity * CONFIG.feeRate;

  const exitFee =
    exitPrice * trade.quantity * CONFIG.feeRate;

  return {
    grossPnL: round(grossPnL),
    totalFees: round(entryFee + exitFee),
    netPnL: round(grossPnL - entryFee - exitFee)
  };
}


// ========================================
// OPEN PAPER TRADE
// ========================================

async function openPaperTrade(body) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    throw new Error("Invalid paper trade request");
  }

  const symbol = String(
    body.symbol || "BTCUSDT"
  ).toUpperCase();

  validateSelection(symbol, "15m");

  const direction = String(
    body.direction || ""
  ).toUpperCase();

  if (
    !["LONG", "SHORT"].includes(direction)
  ) {
    throw new Error(
      "Direction must be LONG or SHORT"
    );
  }

  const quantity = Number(body.quantity);
  const stopLoss = Number(body.stopLoss);

  const target = Number(
    body.target ?? body.takeProfit2
  );

  if (
    !Number.isFinite(quantity) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(target) ||
    quantity <= 0 ||
    stopLoss <= 0 ||
    target <= 0
  ) {
    throw new Error(
      "Invalid paper trade quantity or levels"
    );
  }

  const price = Number(
    await getTicker(symbol)
  );

  if (
    !Number.isFinite(price) ||
    price <= 0
  ) {
    throw new Error(
      "Unable to obtain a valid market price"
    );
  }

  const isLong =
    direction === "LONG";

  if (
    isLong
      ? !(stopLoss < price && target > price)
      : !(stopLoss > price && target < price)
  ) {
    throw new Error(
      "Stop loss and target are on the wrong side of market price"
    );
  }

  const riskDistance =
    Math.abs(price - stopLoss);

  const rewardDistance =
    Math.abs(target - price);

  const riskReward =
    rewardDistance / riskDistance;

  if (
    !Number.isFinite(riskReward) ||
    riskReward <= 0
  ) {
    throw new Error(
      "Invalid paper trade risk/reward"
    );
  }

  const trade = {
    id: randomUUID(),

    symbol,
    direction,

    quantity,

    entry: price,

    stopLoss,
    target,

    riskDistance,
    riskReward,

    currentPrice: price,

    grossPnL: 0,
    totalFees: 0,
    pnl: 0,

    status: "OPEN",

    createdAt: now()
  };

  paperTrades.set(
    trade.id,
    trade
  );

  queueBrowserAlert(
    "DTI PAPER TRADE OPENED",
    `${symbol} | ${direction}\n` +
    `Entry: ${price}\n` +
    `SL: ${stopLoss}\n` +
    `Target: ${target}`
  );

  return trade;
}


// ========================================
// UPDATE PAPER TRADES
// ========================================

async function updatePaperTrades() {
  const openTrades = [
    ...paperTrades.values()
  ].filter(
    trade => trade.status === "OPEN"
  );

  // Fetch each symbol's ticker only once.
  const pricePromises = new Map();

  for (const trade of openTrades) {
    if (!pricePromises.has(trade.symbol)) {
      pricePromises.set(
        trade.symbol,
        getTicker(trade.symbol)
          .then(Number)
          .catch(() => null)
      );
    }
  }

  const prices = new Map();

  await Promise.all(
    [...pricePromises.entries()].map(
      async ([symbol, promise]) => {
        prices.set(
          symbol,
          await promise
        );
      }
    )
  );

  for (const trade of openTrades) {
    const price =
      prices.get(trade.symbol);

    if (
      !Number.isFinite(price) ||
      price <= 0
    ) {
      continue;
    }

    const isLong =
      trade.direction === "LONG";

    trade.currentPrice = price;

    const pnlData =
      calculatePaperPnL(
        trade,
        price
      );

    trade.grossPnL =
      pnlData.grossPnL;

    trade.totalFees =
      pnlData.totalFees;

    trade.pnl =
      pnlData.netPnL;

    const stopHit = isLong
      ? price <= trade.stopLoss
      : price >= trade.stopLoss;

    const targetHit = isLong
      ? price >= trade.target
      : price <= trade.target;

    if (!stopHit && !targetHit) {
      continue;
    }

    // If both conditions somehow become true,
    // stop loss gets priority.

    trade.status = stopHit
      ? "STOP_HIT"
      : "TARGET_HIT";

    trade.exitPrice = price;

    trade.closedAt = now();

    trade.exitReason = stopHit
      ? "STOP_LOSS"
      : "TARGET";

    const message =
      `DTI PAPER TRADE ${trade.status}\n` +
      `${trade.symbol} | ${trade.direction}\n` +
      `Entry: ${trade.entry}\n` +
      `Exit: ${trade.exitPrice}\n` +
      `Net P&L: ${trade.pnl}`;

    queueBrowserAlert(
      `PAPER TRADE ${trade.status}`,
      message
    );

    sendTelegram(message).catch(() => {});
  }

  return [
    ...paperTrades.values()
  ];
}


// ========================================
// PERFORMANCE ACCOUNTABILITY
// ========================================

function signalStatistics() {
  const history = [
    ...signals.values()
  ];

  const wins = history.filter(
    signal => signal.status === "TARGET_HIT"
  );

  const losses = history.filter(
    signal => signal.status === "STOP_HIT"
  );

  const active = history.filter(
    signal => signal.status === "ACTIVE"
  );

  const noResult = history.filter(
    signal => signal.status === "NO_RESULT"
  );

  const resolved =
    wins.length + losses.length;

  const strategyPerformance = {};

  for (const signal of history) {
    const strategy =
      signal.setupType ||
      signal.type ||
      "UNKNOWN";

    if (!strategyPerformance[strategy]) {
      strategyPerformance[strategy] = {
        totalSignals: 0,
        targetHits: 0,
        stopHits: 0,
        activeSignals: 0,
        winRate: null
      };
    }

    const group =
      strategyPerformance[strategy];

    group.totalSignals++;

    if (signal.status === "TARGET_HIT") {
      group.targetHits++;
    } else if (signal.status === "STOP_HIT") {
      group.stopHits++;
    } else if (signal.status === "ACTIVE") {
      group.activeSignals++;
    }
  }

  for (
    const group of Object.values(strategyPerformance)
  ) {
    const totalResolved =
      group.targetHits + group.stopHits;

    group.winRate =
      totalResolved > 0
        ? group.targetHits / totalResolved * 100
        : null;
  }

  return {
    totalSignals: history.length,

    targetHits: wins.length,
    stopHits: losses.length,

    activeSignals: active.length,
    noResult: noResult.length,

    resolvedSignals: resolved,

    resolvedWinRate:
      resolved > 0
        ? wins.length / resolved * 100
        : null,

    strategyPerformance,

    storage: "SESSION_MEMORY",

    history: history
      .slice(-200)
      .reverse()
  };
}


// ========================================
// BROWSER ALERT QUEUE
// ========================================

const browserAlertQueue = [];

let browserAlertId = 0;

function queueBrowserAlert(
  title,
  message
) {
  const alert = {
    id: ++browserAlertId,

    title: String(title || "DTI ALERT"),

    message: String(message || ""),

    timestamp: Date.now()
  };

  browserAlertQueue.push(alert);

  if (browserAlertQueue.length > 100) {
    browserAlertQueue.splice(
      0,
      browserAlertQueue.length - 100
    );
  }

  return alert;
}


// ========================================
// HTTP API ROUTES
// ========================================

const server = http.createServer(
  async (req, res) => {
    try {
      const url = new URL(
        req.url,
        "http://localhost"
      );

      const route =
        url.pathname;

      const method =
        req.method || "GET";

      const symbol = String(
        url.searchParams.get("symbol") ||
        "BTCUSDT"
      ).toUpperCase();

      const interval =
        url.searchParams.get("interval") ||
        "15m";

      const mode =
        url.searchParams.get("mode") ||
        "BEST_SETUP";


      // ------------------------------------
      // BROWSER ALERTS
      // ------------------------------------

      if (
        route === "/api/alerts" &&
        method === "GET"
      ) {
        const requestedAfter = Number(
          url.searchParams.get("after") || 0
        );

        const after =
          Number.isFinite(requestedAfter) &&
          requestedAfter >= 0
            ? requestedAfter
            : 0;

        const alerts =
          browserAlertQueue.filter(
            alert => alert.id > after
          );

        return json(res, {
          alerts,
          latestId: browserAlertId
        });
      }


      // ------------------------------------
      // HEALTH
      // ------------------------------------

      if (
        route === "/api/health" &&
        method === "GET"
      ) {
        return json(res, {
          status: "ok",

          app: "Deeper Trading Intelligence",

          timestamp: new Date().toISOString(),

          activeSignals: [
            ...signals.values()
          ].filter(
            signal => signal.status === "ACTIVE"
          ).length,

          openPaperTrades: [
            ...paperTrades.values()
          ].filter(
            trade => trade.status === "OPEN"
          ).length,

          backtestRunning
        });
      }


      // ------------------------------------
      // LIVE PRICE
      // ------------------------------------

      if (
        route === "/api/price" &&
        method === "GET"
      ) {
        validateSelection(
          symbol,
          interval
        );

        return json(res, {
          symbol,

          price: await getTicker(symbol),

          source: "Coinbase"
        });
      }


      // ------------------------------------
      // HISTORICAL CANDLES
      // ------------------------------------

      if (
        route === "/api/candles" &&
        method === "GET"
      ) {
        validateSelection(
          symbol,
          interval
        );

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


      // ------------------------------------
      // LIVE ANALYSIS
      // ------------------------------------

      if (
        route === "/api/analysis" &&
        method === "GET"
      ) {
        const result =
          await analyzeMarket(
            symbol,
            interval,
            mode
          );

        return json(res, result);
      }


      // ------------------------------------
      // NEWS
      // ------------------------------------

      if (
        route === "/api/news" &&
        method === "GET"
      ) {
        validateSelection(
          symbol,
          interval
        );

        return json(
          res,
          await newsAnalysis(symbol)
        );
      }


      // ------------------------------------
      // MACRO
      // ------------------------------------

      if (
        route === "/api/macro" &&
        method === "GET"
      ) {
        return json(
          res,
          await macroAnalysis()
        );
      }


      // ------------------------------------
      // MARKET FLOW
      // ------------------------------------

      if (
        route === "/api/flow" &&
        method === "GET"
      ) {
        validateSelection(
          symbol,
          interval
        );

        return json(
          res,
          await flowAnalysis(symbol)
        );
      }


      // ------------------------------------
      // SIGNAL STATISTICS
      // ------------------------------------

      if (
        route === "/api/signals" &&
        method === "GET"
      ) {
        return json(
          res,
          signalStatistics()
        );
      }


      // ------------------------------------
      // BUILD CUSTOM STRATEGY
      // ------------------------------------

      if (
        route === "/api/strategy/build" &&
        method === "POST"
      ) {
        const body =
          await readBody(req);

        return json(
          res,
          compileStrategy(body.description)
        );
      }


      // ------------------------------------
      // START BACKTEST
      // ------------------------------------

      if (
        route === "/api/backtest/start" &&
        method === "POST"
      ) {
        if (backtestRunning) {
          return json(
            res,
            {
              error:
                "Another backtest is already running"
            },
            409
          );
        }

        const body =
          await readBody(req);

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

        const requestedDays =
          Number(body.days);

        const days = Math.max(
          1,
          Math.min(
            180,
            Number.isFinite(requestedDays) &&
            requestedDays > 0
              ? requestedDays
              : 30
          )
        );

        const strategy =
          body.description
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

          message: "Preparing backtest",

          createdAt: now()
        };

        if (backtestJobs.size >= 10) {
          const oldestJobId =
            backtestJobs.keys().next().value;

          if (oldestJobId) {
            backtestJobs.delete(oldestJobId);
          }
        }

        backtestJobs.set(
          job.jobId,
          job
        );

        backtestRunning = true;

        setImmediate(() => {
          runBacktest(job).catch(error => {
            job.status = "FAILED";
            job.error = error.message;
            job.message = error.message;

            backtestRunning = false;
          });
        });

        return json(
          res,
          {
            jobId: job.jobId,
            status: job.status,
            progress: 0
          },
          202
        );
      }


      // ------------------------------------
      // BACKTEST STATUS
      // ------------------------------------

      if (
        route === "/api/backtest/status" &&
        method === "GET"
      ) {
        const jobId =
          url.searchParams.get("jobId");

        const job =
          backtestJobs.get(jobId);

        if (!job) {
          return json(
            res,
            {
              error: "Backtest job not found"
            },
            404
          );
        }

        return json(res, job);
      }


      // ------------------------------------
      // OPEN PAPER TRADE
      // ------------------------------------

      if (
        route === "/api/paper/open" &&
        method === "POST"
      ) {
        const body =
          await readBody(req);

        const trade =
          await openPaperTrade(body);

        return json(
          res,
          trade,
          201
        );
      }


      // ------------------------------------
      // PAPER TRADE MONITOR
      // ------------------------------------

      if (
        route === "/api/paper/trades" &&
        method === "GET"
      ) {
        return json(
          res,
          await updatePaperTrades()
        );
      }


      // ------------------------------------
      // SERVE MAIN WEBSITE
      // ------------------------------------

      if (
        route === "/" &&
        method === "GET"
      ) {
        const file = path.join(
          __dirname,
          "public",
          "index.html"
        );

        const html =
          await fs.promises.readFile(
            file,
            "utf8"
          );

        res.writeHead(200, {
          "Content-Type":
            "text/html; charset=utf-8"
        });

        return res.end(html);
      }


      // ------------------------------------
      // UNKNOWN ROUTE
      // ------------------------------------

      return json(
        res,
        {
          error: "Route not found"
        },
        404
      );

    } catch (error) {
      console.error(
        "API ERROR:",
        error.message
      );

      if (!res.headersSent) {
        return json(
          res,
          {
            status: "error",
            error: error.message
          },
          400
        );
      }

      res.end();
    }
  }
);


// ========================================
// DTI V6 COMPATIBILITY ENGINE
// ========================================

// Preserve the existing HTTP request handler.
// Do not remove unrelated server listeners.
const requestListeners = server.listeners("request");

if (
  requestListeners.length !== 1 ||
  typeof requestListeners[0] !== "function"
) {
  throw new Error(
    "DTI compatibility engine: unexpected request handler configuration"
  );
}

const originalRequestHandler = requestListeners[0];

server.removeListener(
  "request",
  originalRequestHandler
);

async function getLiveChartCandles(symbol, interval) {
  validateSelection(symbol, interval);

  const duration = TIMEFRAMES[interval];

  const candles = await getCandles(
    symbol,
    interval,
    250
  );

  if (!Array.isArray(candles)) {
    throw new Error("Invalid historical candle response");
  }

  const base = [
    60, 300, 900, 3600, 21600, 86400
  ].filter(value =>
    value <= duration &&
    duration % value === 0
  ).at(-1);

  if (!base) {
    return candles;
  }

  // now() returns milliseconds.
// Candle timestamps and timeframe duration use seconds.
const timestampSeconds = Math.floor(now() / 1000);

const bucket =
  Math.floor(timestampSeconds / duration) * duration;
  try {
    const query = new URLSearchParams({
      granularity: String(base),
      start: new Date(bucket * 1000).toISOString(),
      end: new Date(timestampSeconds * 1000).toISOString()
    });

    const rows = await fetchJSON(
      "https://api.exchange.coinbase.com/products/" +
      SYMBOLS[symbol] +
      "/candles?" +
      query.toString()
    );

    if (!Array.isArray(rows)) {
      return candles;
    }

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

    if (!Number.isFinite(price) || price <= 0) {
      return candles;
    }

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
    console.error(
      "Live chart candle error:",
      error.message
    );

    return candles;
  }
}

function legacyDirection(direction) {
  const value = String(direction || "").toUpperCase();

  if (value === "LONG" || value === "BUY") {
    return "BUY";
  }

  if (value === "SHORT" || value === "SELL") {
    return "SELL";
  }

  return "WAIT";
}

function legacyPlan(plan) {
  if (!plan || typeof plan !== "object") {
    return null;
  }

  return {
    ...plan,

    direction: legacyDirection(plan.direction),

    // Preserve genuine expiry only.
    // Never manufacture a new expiry on every API request.
    expiresAt:
      plan.expiresAt ??
      plan.expiry ??
      null,

    distanceToZone:
      Number.isFinite(plan.distanceToZone)
        ? plan.distanceToZone
        : null
  };
}

function compatibleAnalysis(result) {
  if (!result || typeof result !== "object") {
    throw new Error("Invalid analysis response");
  }

  const technical =
    result.lanes?.technical || {};

  const scenarios =
    Array.isArray(result.scenarios)
      ? result.scenarios
      : [];

  const longPlan = scenarios.find(
    p =>
      p.direction === "LONG" &&
      p.type === "BREAKOUT"
  );

  const shortPlan = scenarios.find(
    p =>
      p.direction === "SHORT" &&
      p.type === "BREAKOUT"
  );

  const preferredDirection =
    technical.bias === "BULLISH"
      ? "LONG"
      : technical.bias === "BEARISH"
        ? "SHORT"
        : null;

  const potential = preferredDirection
    ? scenarios.find(
        p =>
          p.direction === preferredDirection &&
          p.type === "PULLBACK"
      ) || scenarios.find(
        p => p.direction === preferredDirection
      )
    : null;

  const direction = legacyDirection(
    result.direction
  );

  const score = Number.isFinite(result.score)
    ? result.score
    : 0;

  const priceAvailable =
    Number.isFinite(technical.price) &&
    technical.price > 0;

  return {
    ...result,

    originalDirection: result.direction,

    direction,

    status:
      direction === "WAIT"
        ? "NO TRADE"
        : "CANDIDATE SETUP",

    // A candidate is not automatically a confirmed entry.
    setupStatus:
      direction === "WAIT"
        ? "AWAITING_CONFIRMATION"
        : "CANDIDATE",

    analysisPrice:
      priceAvailable
        ? technical.price
        : null,

    livePriceAvailable: priceAvailable,

    ema9: technical.ema9 ?? null,
    ema20: technical.ema20 ?? null,
    ema50: technical.ema50 ?? null,
    ema200: technical.ema200 ?? null,

    rsi: technical.rsi ?? null,
    atr: technical.atr ?? null,

    volumeRatio:
      technical.volumeRatio ?? null,

    volumeStrength:
      Number.isFinite(technical.volumeRatio)
        ? technical.volumeRatio >= 1.2
          ? "HIGH"
          : "NORMAL"
        : "UNKNOWN",

    marketStructure:
      technical.structure ?? "UNKNOWN",

    planningBias:
      technical.bias ?? "NEUTRAL",

    higherTimeframeBias:
      technical.higherTimeframeBias ?? "NEUTRAL",

    isSidewaysMarket:
      technical.structure === "RANGING",

    signalConfidence: score,

    confidenceLevel:
      score >= 85
        ? "HIGH"
        : score >= 70
          ? "MEDIUM"
          : "LOW",

    // No verified strategy-specific historical result
    // is fabricated here.
    historicalAccuracy: null,

    riskReward:
      Number.isFinite(result.riskReward)
        ? `1:${result.riskReward}`
        : null,

    breakoutLevel:
      technical.resistance ?? null,

    breakdownLevel:
      technical.support ?? null,

    buyTrigger:
      longPlan?.trigger ?? null,

    sellTrigger:
      shortPlan?.trigger ?? null,

    breakoutStatus:
      technical.bullishBOS
        ? "BULLISH BREAKOUT"
        : technical.bearishBOS
          ? "BEARISH BREAKDOWN"
          : "AWAITING CONFIRMATION",

    longPlan: legacyPlan(longPlan),

    shortPlan: legacyPlan(shortPlan),

    potentialSetup:
      direction === "WAIT"
        ? legacyPlan(potential)
        : null,

    note:
      "Technical confidence is not a verified winning probability. " +
      "Candidate setups require entry confirmation."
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

    return await originalRequestHandler.call(
      server,
      req,
      res
    );

  } catch (error) {
    console.error(
      "Compatibility handler error:",
      error.message
    );

    if (res.headersSent || res.writableEnded) {
      if (!res.destroyed) {
        res.destroy(error);
      }

      return;
    }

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
