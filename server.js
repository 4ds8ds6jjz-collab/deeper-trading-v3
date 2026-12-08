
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
  userAgent: "DTI-V6/2.0"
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
  "1m": ["5m", "15m", "1h"],
  "5m": ["15m", "1h"],
  "15m": ["1h", "4h"],
  "1h": ["4h", "1d"],
  "4h": ["1d"],
  "6h": ["1d"],
  "1d": []
});

// Mutual entry confirmation
const ENTRY_CONFIRMATION = Object.freeze({
  entryTimeframes: ["5m", "1m"],
  requireSameDirection: true,
  allowSingleTimeframeEntry: false,
  disagreementAction: "WAIT",
  equalVotesAction: "WAIT"
});

// Lower timeframe validation
const VALIDATION_TIMEFRAMES = Object.freeze({
  "5m": "1m",
  "1m": "5m",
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

  // Dynamic risk/reward targets
  target1RR: 1,
  target2RR: 2,
  target3RR: 3,
  target4RR: 4,

  cacheDuration: 30000,

  // Data quality
  minCandles: 60,

  // Risk limits
  maxRiskPerTrade: 0.02,

  // Strategy voting
  majorityVoting: true,
  equalVotesAction: "WAIT",
  independentStrategySignals: true,

  // Momentum detection
  explosiveMoveDetection: true,
  explosiveMoveMinATR: 2,

  // Stop loss
  swingBasedStopLoss: true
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

// Independent strategy signal tracking
const strategySignals = new Map();
const strategyVotes = new Map();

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

  let parsed;

  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Invalid JSON request body");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed)
  ) {
    throw new Error("Invalid request body");
  }

  return parsed;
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

    if (!Array.isArray(higher)) {
      throw new Error(
        `Invalid higher timeframe array: ${timeframe}`
      );
    }

    for (const higherTimeframe of higher) {
      if (
        !Object.hasOwn(TIMEFRAMES, higherTimeframe) ||
        TIMEFRAMES[higherTimeframe] <= TIMEFRAMES[timeframe]
      ) {
        throw new Error(
          `Invalid higher timeframe mapping: ${timeframe} -> ${higherTimeframe}`
        );
      }
    }

    if (
      !validation ||
      !Object.hasOwn(TIMEFRAMES, validation)
    ) {
      throw new Error(
        `Invalid validation timeframe mapping: ${timeframe}`
      );
    }
  }

  if (
    ENTRY_CONFIRMATION.requireSameDirection !== true ||
    ENTRY_CONFIRMATION.allowSingleTimeframeEntry !== false ||
    !ENTRY_CONFIRMATION.entryTimeframes.every(
      timeframe => Object.hasOwn(TIMEFRAMES, timeframe)
    )
  ) {
    throw new Error(
      "Invalid entry confirmation configuration"
    );
  }

  if (
    ENTRY_CONFIRMATION.entryTimeframes.length !== 2 ||
    !ENTRY_CONFIRMATION.entryTimeframes.includes("5m") ||
    !ENTRY_CONFIRMATION.entryTimeframes.includes("1m")
  ) {
    throw new Error(
      "5m and 1m confirmation must both be enabled"
    );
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

  const closes = candles.map(c => c.close);

  if (!validNumberArray(closes)) {
    return "UNAVAILABLE";
  }

  const fast = ema(closes, 20);
  const slow = ema(closes, 50);

  if (!Number.isFinite(fast) || !Number.isFinite(slow)) {
    return "UNAVAILABLE";
  }

  if (fast > slow) return "BULLISH";
  if (fast < slow) return "BEARISH";

  return "NEUTRAL";
}


// ========================================
// TECHNICAL INTELLIGENCE LANE
// ========================================

function technicalAnalysis(candles, htfBias = "UNAVAILABLE") {

  if (
    !Array.isArray(candles) ||
    candles.length < 60
  ) {
    throw new Error("Insufficient technical data");
  }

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
  // INDICATORS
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
  // HIGHER TIMEFRAME CONTEXT
  // ----------------------------------------

  const allowedBiases = [
    "BULLISH",
    "BEARISH",
    "NEUTRAL",
    "UNAVAILABLE"
  ];

  let timeframeBiases = {};

  if (
    htfBias &&
    typeof htfBias === "object" &&
    !Array.isArray(htfBias)
  ) {
    for (const [timeframe, bias] of Object.entries(htfBias)) {
      timeframeBiases[timeframe] =
        allowedBiases.includes(bias)
          ? bias
          : "UNAVAILABLE";
    }
  } else {
    timeframeBiases = {
      supplied: allowedBiases.includes(htfBias)
        ? htfBias
        : "UNAVAILABLE"
    };
  }

  const higherBiasValues =
    Object.values(timeframeBiases).filter(
      bias =>
        bias === "BULLISH" ||
        bias === "BEARISH"
    );

  const bullishHTFVotes =
    higherBiasValues.filter(
      bias => bias === "BULLISH"
    ).length;

  const bearishHTFVotes =
    higherBiasValues.filter(
      bias => bias === "BEARISH"
    ).length;

  const validHTFBias =
    bullishHTFVotes > bearishHTFVotes
      ? "BULLISH"
      : bearishHTFVotes > bullishHTFVotes
        ? "BEARISH"
        : "NEUTRAL";

  // ----------------------------------------
  // SUPPORT AND RESISTANCE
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

  const structureCandles =
    candles.slice(-80, -1);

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
  // BOS AND CHOCH
  // ----------------------------------------

  const bullishBOS =
    !!lastHigh &&
    previous.close <= lastHigh.price &&
    latest.close > lastHigh.price;

  const bearishBOS =
    !!lastLow &&
    previous.close >= lastLow.price &&
    latest.close < lastLow.price;

  const bullishCHOCH =
    structure === "BEARISH" &&
    bullishBOS;

  const bearishCHOCH =
    structure === "BULLISH" &&
    bearishBOS;

  // ----------------------------------------
  // LIQUIDITY SWEEPS
  // ----------------------------------------

  const bullishSweep =
    latest.low < support &&
    latest.close > support;

  const bearishSweep =
    latest.high > resistance &&
    latest.close < resistance;

  const bullishRejection =
    lowerWick >= Math.max(body, atr14 * 0.2) &&
    bullishCandle;

  const bearishRejection =
    upperWick >= Math.max(body, atr14 * 0.2) &&
    bearishCandle;

  // ----------------------------------------
  // MOMENTUM AND EXPLOSIVE MOVE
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

  const explosiveMove =
    body >= atr14 * CONFIG.explosiveMoveMinATR;

  const explosiveDirection =
    explosiveMove
      ? bullishCandle
        ? "LONG"
        : bearishCandle
          ? "SHORT"
          : "NEUTRAL"
      : "NONE";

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
      requiresConfirmation: true,
      htfAlignment: "UNAVAILABLE"
    });
  }

  // REVERSAL

  if (
    bullishCHOCH ||
    (bullishSweep && bullishRejection)
  ) {
    add(
      "LONG",
      "REVERSAL",
      bullishCHOCH ? 75 : 72,
      bullishCHOCH
        ? "Bullish CHOCH"
        : "Sell-side liquidity sweep with bullish rejection"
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
        ? "Bearish CHOCH"
        : "Buy-side liquidity sweep with bearish rejection"
    );
  }

  // BREAKOUT

  if (
    latest.close > resistance &&
    previous.close <= resistance &&
    bullishDisplacement
  ) {
    add(
      "LONG",
      "BREAKOUT",
      82,
      "Resistance breakout with bullish displacement"
    );
  }

  if (
    latest.close < support &&
    previous.close >= support &&
    bearishDisplacement
  ) {
    add(
      "SHORT",
      "BREAKOUT",
      82,
      "Support breakdown with bearish displacement"
    );
  }

  // TREND PULLBACK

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
      "Bullish EMA trend with EMA20 reclaim"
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
      "Bearish EMA trend with EMA20 rejection"
    );
  }

  // MOMENTUM

  if (bullishDisplacement) {
    add(
      "LONG",
      "MOMENTUM",
      75,
      "Bullish displacement beyond previous candle high"
    );
  }

  if (bearishDisplacement) {
    add(
      "SHORT",
      "MOMENTUM",
      75,
      "Bearish displacement beyond previous candle low"
    );
  }

  // EXPLOSIVE MOVE CANDIDATE

  if (explosiveDirection === "LONG") {
    add(
      "LONG",
      "EXPLOSIVE_MOVE",
      85,
      "Bullish candle body exceeded configured ATR threshold"
    );
  }

  if (explosiveDirection === "SHORT") {
    add(
      "SHORT",
      "EXPLOSIVE_MOVE",
      85,
      "Bearish candle body exceeded configured ATR threshold"
    );
  }

  // ----------------------------------------
  // HTF ALIGNMENT
  // ----------------------------------------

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
  // STRATEGY VOTE COUNTS
  // ----------------------------------------

  const strategyVotes = {
    LONG: candidates.filter(
      candidate => candidate.direction === "LONG"
    ).length,

    SHORT: candidates.filter(
      candidate => candidate.direction === "SHORT"
    ).length
  };

  const majorityDirection =
    strategyVotes.LONG > strategyVotes.SHORT
      ? "LONG"
      : strategyVotes.SHORT > strategyVotes.LONG
        ? "SHORT"
        : "WAIT";

  // ----------------------------------------
  // FINAL OUTPUT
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
    timeframeBiases,
    higherTimeframeVotes: {
      LONG: bullishHTFVotes,
      SHORT: bearishHTFVotes
    },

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

    explosiveMove,
    explosiveDirection,
    explosiveMoveATR: round(body / atr14, 2),

    structureSwings: {
      highs: swings.highs,
      lows: swings.lows
    },

    fairValueGaps: findFVG(
      candles.slice(-50)
    ),

    candidates,

    strategyVotes,
    majorityDirection,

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

  const minRisk =
    volatility * PENDING_SETUP_CONFIG.minRiskAtr;

  const maxRisk =
    volatility * PENDING_SETUP_CONFIG.maxRiskAtr;

  let stopLoss = null;
  let stopSource = null;

  // ----------------------------------------
  // 1. EXPLICIT STRUCTURAL STOP OVERRIDE
  // ----------------------------------------

  if (context.stopLossOverride !== undefined) {
    const override = context.stopLossOverride;

    if (
      !Number.isFinite(override) ||
      override <= 0 ||
      (isLong && override >= entry) ||
      (!isLong && override <= entry)
    ) {
      return null;
    }

    stopLoss = override;
    stopSource = "STRUCTURAL_OVERRIDE";
  }

  // ----------------------------------------
  // 2. SWING-BASED STOP LOSS
  // ----------------------------------------

  if (
    stopLoss === null &&
    Array.isArray(context.candles) &&
    context.candles.length >= 20
  ) {
    const confirmedCandles =
      context.candles.slice(0, -1);

    const swings = findSwings(
      confirmedCandles,
      PENDING_SETUP_CONFIG.swingStrength
    );

    const swingLevels = isLong
      ? swings.lows
          .filter(s => s.price < entry)
          .sort((a, b) => b.price - a.price)
      : swings.highs
          .filter(s => s.price > entry)
          .sort((a, b) => a.price - b.price);

    for (const swing of swingLevels) {
      const candidateStop = isLong
        ? swing.price -
          volatility * PENDING_SETUP_CONFIG.stopAtrBuffer
        : swing.price +
          volatility * PENDING_SETUP_CONFIG.stopAtrBuffer;

      const candidateRisk =
        Math.abs(entry - candidateStop);

      if (
        candidateStop > 0 &&
        candidateRisk >= minRisk &&
        candidateRisk <= maxRisk
      ) {
        stopLoss = candidateStop;
        stopSource = "STRUCTURAL_SWING";
        break;
      }
    }
  }

  // ----------------------------------------
  // 3. TECHNICAL STRUCTURE FALLBACK
  // ----------------------------------------

  if (stopLoss === null) {
    const structuralLevel = isLong
      ? technical.support
      : technical.resistance;

    if (Number.isFinite(structuralLevel)) {
      const candidateStop = isLong
        ? structuralLevel -
          volatility * PENDING_SETUP_CONFIG.stopAtrBuffer
        : structuralLevel +
          volatility * PENDING_SETUP_CONFIG.stopAtrBuffer;

      const candidateRisk =
        Math.abs(entry - candidateStop);

      if (
        candidateStop > 0 &&
        candidateRisk >= minRisk &&
        candidateRisk <= maxRisk
      ) {
        stopLoss = candidateStop;
        stopSource = "TECHNICAL_STRUCTURE";
      }
    }
  }

  // ----------------------------------------
  // 4. ATR FALLBACK
  // ----------------------------------------

  if (stopLoss === null) {
    stopLoss = isLong
      ? entry - volatility * 1.5
      : entry + volatility * 1.5;

    stopSource = "ATR_FALLBACK";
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
    risk < minRisk ||
    risk > maxRisk
  ) {
    return null;
  }

  // ----------------------------------------
  // 5. FIXED RISK-REWARD TARGETS
  // ----------------------------------------

  const rrMultipliers = [1, 2, 3, 4];

  const targets = rrMultipliers.map(rr => {
    const price = isLong
      ? entry + risk * rr
      : entry - risk * rr;

    return {
      price: riskRound(price),
      rr,
      source: "FIXED_RISK_REWARD"
    };
  });

  if (
    targets.some(target =>
      !Number.isFinite(target.price) ||
      target.price <= 0 ||
      (isLong && target.price <= entry) ||
      (!isLong && target.price >= entry)
    )
  ) {
    return null;
  }

  return {
    entry: riskRound(entry),

    stopLoss: riskRound(stopLoss),

    takeProfit1: targets[0].price,
    takeProfit2: targets[1].price,
    takeProfit3: targets[2].price,
    takeProfit4: targets[3].price,

    targetDetails: targets,

    riskReward: 2,

    riskDistance: riskRound(risk),

    stopSource,

    targetSource: "FIXED_1R_2R_3R_4R"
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

  if (!latest || !previous) return null;

  const common = {
    candleTime: latest.time,
    confirmAfterTime: latest.time + 900,
    referenceBias: htfBias,
    createdAt: now()
  };

  // 1. Liquidity sweep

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

  if (recent.length < 10) return null;

  const baseHigh = Math.max(...recent.map(c => c.high));
  const baseLow = Math.min(...recent.map(c => c.low));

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
    candles.length < 31
  ) {
    return setup;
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

  // Original setup invalidation

  if (Number.isFinite(setup.invalidationPrice)) {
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

  // Wait until the 15M setup candle has completed.

  if (latest.time < setup.confirmAfterTime) {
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

  // Breakout -> subsequent retest

  if (setup.stage === "BREAKOUT_DETECTED") {
    if (latest.time <= setup.confirmAfterTime) {
      return setup;
    }

    const level = setup.triggerPrice;
    const tolerance =
      volatility * PENDING_SETUP_CONFIG.retestAtrTolerance;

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
    const tolerance =
      volatility * PENDING_SETUP_CONFIG.retestAtrTolerance;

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
    fiveCandles.length < 61 ||
    oneMinuteCandles.length < 61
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

  const latestFive =
    closedFiveMinuteCandles.at(-1);

  const latest =
    closedOneMinuteCandles.at(-1);

  const previous =
    closedOneMinuteCandles.at(-2);

  if (
    !latestFive ||
    !latest ||
    !previous ||
    !Number.isFinite(setup.pullbackTime) ||
    latestFive.time <= setup.pullbackTime ||
    latest.time <= setup.pullbackTime
  ) {
    return setup;
  }

  // Both timeframes must independently agree.

  const referenceBias =
    setup.referenceBias || "UNAVAILABLE";

  const technical5 = technicalAnalysis(
    closedFiveMinuteCandles,
    referenceBias
  );

  const technical1 = technicalAnalysis(
    closedOneMinuteCandles,
    referenceBias
  );

  if (!technical5 || !technical1) {
    return setup;
  }

  const fiveMinuteDirection =
    technical5.majorityDirection;

  const oneMinuteDirection =
    technical1.majorityDirection;

  if (
    fiveMinuteDirection !== setup.direction ||
    oneMinuteDirection !== setup.direction
  ) {
    setup.lastValidationFailure =
      "5M_1M_DIRECTION_DISAGREEMENT";

    return setup;
  }

  // Validate candle data.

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
    !Number.isFinite(atr5) ||
    atr5 <= 0
  ) {
    return setup;
  }

  let entryConfirmed = false;
  let stopLoss = null;

  // LONG confirmation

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

  // SHORT confirmation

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

  // Build risk and reward levels.

  const entry = latest.close;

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

  // Mark the setup as entry confirmed.

  Object.assign(setup, {
    stage: "ENTRY_CONFIRMED",
    entryConfirmed: true,
    entryTime: latest.time,
    entry: levels.entry,
    stopLoss: levels.stopLoss,
    takeProfit1: levels.takeProfit1,
    takeProfit2: levels.takeProfit2,
    takeProfit3: levels.takeProfit3,
    takeProfit4: levels.takeProfit4,
    riskDistance: levels.riskDistance,
    riskReward: levels.riskReward,
    levels,
    confirmation: {
      fiveMinuteDirection,
      oneMinuteDirection,
      fiveMinuteMajority: technical5.strategyVotes,
      oneMinuteMajority: technical1.strategyVotes
    },
    lastValidationFailure: null
  });

  return setup;
}


// ========================================
// MULTI-TIMEFRAME BIAS
// ========================================

function getPendingEngineBias(
  daily,
  fourHour,
  oneHour,
  fifteenMinute
) {
  const values = [
    higherBias(daily),
    higherBias(fourHour),
    higherBias(oneHour),
    higherBias(fifteenMinute)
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
// INDEPENDENT STRATEGY VOTE SUMMARY
// ========================================

function getIndependentStrategyVotes(signals) {
  const validSignals = Array.isArray(signals)
    ? signals.filter(signal =>
        signal &&
        ["LONG", "SHORT"].includes(signal.direction) &&
        signal.planStatus === "READY"
      )
    : [];

  const bullish = validSignals.filter(
    signal => signal.direction === "LONG"
  ).length;

  const bearish = validSignals.filter(
    signal => signal.direction === "SHORT"
  ).length;

  let majorityDirection = "WAIT";

  if (bullish > bearish) {
    majorityDirection = "LONG";
  } else if (bearish > bullish) {
    majorityDirection = "SHORT";
  }

  return {
    bullish,
    bearish,
    total: bullish + bearish,
    majorityDirection,
    equalVotes: bullish === bearish
  };
}


// ========================================
// MAIN PENDING SETUP ENGINE
// ========================================

async function updatePendingSetupEngine(symbol) {
  if (!Object.hasOwn(SYMBOLS, symbol)) {
    return [];
  }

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
    dailyCandles.length < 50 ||
    fourHourCandles.length < 50 ||
    oneHourCandles.length < 50 ||
    fifteenCandles.length < 60 ||
    fiveCandles.length < 61 ||
    oneMinuteCandles.length < 61
  ) {
    return [];
  }

  // 1D + 4H + 1H + 15M context

  const bias = getPendingEngineBias(
    dailyCandles,
    fourHourCandles,
    oneHourCandles,
    fifteenCandles
  );

  // 15M setup detection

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
        referenceBias: bias,
        higherTimeframeBias: bias,
        createdAt: now()
      });
    }
  }

  // Update existing setups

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

  // Keep storage bounded

  while (
    pendingSetups.size >
    PENDING_SETUP_CONFIG.maxSetups
  ) {
    const oldestKey =
      pendingSetups.keys().next().value;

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

function buildScenarios(
  technical,
  price,
  candles = []
) {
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
    if (
      !Number.isFinite(trigger) ||
      trigger <= 0
    ) {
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

      condition:
        direction === "LONG"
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
// INDEPENDENT STRATEGY TRADE PLAN
// ========================================

function createIndependentTradePlan(
  candles,
  direction,
  entry,
  technical = null
) {
  if (
    !Array.isArray(candles) ||
    candles.length < 50 ||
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

  const analysis =
    technical || technicalAnalysis(candles);

  if (
    !analysis ||
    !Number.isFinite(analysis.atr) ||
    analysis.atr <= 0
  ) {
    return {
      entry,
      stopLoss: null,
      takeProfit1: null,
      takeProfit2: null,
      takeProfit3: null,
      takeProfit4: null,
      riskReward: null,
      planStatus: "INVALID_TECHNICAL_DATA"
    };
  }

  const levels = createLevels(
    direction,
    entry,
    analysis,
    "INDEPENDENT_STRATEGY",
    { candles }
  );

  if (!levels) {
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

  return {
    ...levels,
    atr: analysis.atr,
    riskReward: "1:4",
    planStatus: "READY"
  };
}


// ========================================
// INDEPENDENT STRATEGIES
// ========================================

function buildIndependentStrategies(
  candles,
  technical
) {
  if (
    !Array.isArray(candles) ||
    candles.length < 50 ||
    !technical
  ) {
    return [];
  }

  const last = candles.at(-1);
  const previous = candles.at(-2);

  if (
    !last ||
    !previous ||
    !Number.isFinite(last.close) ||
    !Number.isFinite(last.open)
  ) {
    return [];
  }

  const price = last.close;
  const atrValue = technical.atr;
  const rsiValue = technical.rsi;
  const ema20 = technical.ema20;
  const ema50 = technical.ema50;

  if (
    !Number.isFinite(atrValue) ||
    atrValue <= 0
  ) {
    return [];
  }

  const signals = [];

  function addSignal(
    strategy,
    direction,
    reason,
    score
  ) {
    const plan = createIndependentTradePlan(
      candles,
      direction,
      price,
      technical
    );

    if (plan.planStatus !== "READY") {
      return;
    }

    signals.push({
      strategy,
      direction,
      reason,
      score,
      entry: price,
      ...plan,
      timeframeStatus: "SETUP_DETECTED",
      confirmationRequired: true
    });
  }

  // 1. EMA TREND

  if (
    Number.isFinite(ema20) &&
    Number.isFinite(ema50)
  ) {
    if (
      price > ema20 &&
      ema20 > ema50
    ) {
      addSignal(
        "EMA_TREND",
        "LONG",
        "Price and EMA alignment bullish",
        70
      );
    }

    if (
      price < ema20 &&
      ema20 < ema50
    ) {
      addSignal(
        "EMA_TREND",
        "SHORT",
        "Price and EMA alignment bearish",
        70
      );
    }
  }

  // 2. RSI REVERSAL
  // RSI extreme alone is not counted as a confirmed signal.

  if (
    Number.isFinite(rsiValue) &&
    Number.isFinite(previous.close)
  ) {
    if (
      rsiValue <= 30 &&
      last.close > last.open &&
      last.close > previous.close
    ) {
      addSignal(
        "RSI_REVERSAL",
        "LONG",
        "Oversold RSI with bullish candle confirmation",
        65
      );
    }

    if (
      rsiValue >= 70 &&
      last.close < last.open &&
      last.close < previous.close
    ) {
      addSignal(
        "RSI_REVERSAL",
        "SHORT",
        "Overbought RSI with bearish candle confirmation",
        65
      );
    }
  }

  // 3. MOMENTUM

  if (
    Number.isFinite(previous.close) &&
    Number.isFinite(last.open)
  ) {
    const body = Math.abs(last.close - last.open);

    if (
      last.close > previous.close &&
      last.close > last.open &&
      body >= atrValue * 0.5
    ) {
      addSignal(
        "MOMENTUM",
        "LONG",
        "Strong bullish candle momentum",
        65
      );
    }

    if (
      last.close < previous.close &&
      last.close < last.open &&
      body >= atrValue * 0.5
    ) {
      addSignal(
        "MOMENTUM",
        "SHORT",
        "Strong bearish candle momentum",
        65
      );
    }
  }

  // 4. RESISTANCE BREAKOUT

  const resistance = technical.resistance;

  if (
    Number.isFinite(resistance) &&
    previous.close <= resistance &&
    price > resistance &&
    price > last.open
  ) {
    addSignal(
      "RESISTANCE_BREAKOUT",
      "LONG",
      "Price closed above resistance",
      75
    );
  }

  // 5. SUPPORT BREAKDOWN

  const support = technical.support;

  if (
    Number.isFinite(support) &&
    previous.close >= support &&
    price < support &&
    price < last.open
  ) {
    addSignal(
      "SUPPORT_BREAKDOWN",
      "SHORT",
      "Price closed below support",
      75
    );
  }

  // 6. LIQUIDITY SWEEP

  if (
    technical.bullishSweep &&
    last.close > last.open
  ) {
    addSignal(
      "LIQUIDITY_SWEEP",
      "LONG",
      "Bullish liquidity sweep with recovery",
      75
    );
  }

  if (
    technical.bearishSweep &&
    last.close < last.open
  ) {
    addSignal(
      "LIQUIDITY_SWEEP",
      "SHORT",
      "Bearish liquidity sweep with rejection",
      75
    );
  }

  // 7. PRICE ACTION REJECTION

  if (
    technical.rejection === "BULLISH" &&
    last.close > last.open
  ) {
    addSignal(
      "PRICE_ACTION_REJECTION",
      "LONG",
      "Bullish price action rejection",
      65
    );
  }

  if (
    technical.rejection === "BEARISH" &&
    last.close < last.open
  ) {
    addSignal(
      "PRICE_ACTION_REJECTION",
      "SHORT",
      "Bearish price action rejection",
      65
    );
  }

  // 8. EMA PULLBACK

  if (
    Number.isFinite(ema20) &&
    Number.isFinite(ema50)
  ) {
    const nearEMA =
      Math.abs(last.low - ema20) <= atrValue * 0.25 ||
      Math.abs(last.high - ema20) <= atrValue * 0.25;

    if (
      nearEMA &&
      price > ema20 &&
      ema20 > ema50 &&
      last.close > last.open
    ) {
      addSignal(
        "EMA_PULLBACK",
        "LONG",
        "Bullish pullback near EMA20",
        65
      );
    }

    if (
      nearEMA &&
      price < ema20 &&
      ema20 < ema50 &&
      last.close < last.open
    ) {
      addSignal(
        "EMA_PULLBACK",
        "SHORT",
        "Bearish pullback near EMA20",
        65
      );
    }
  }

  return signals;
}


// ========================================
// MULTI-TIMEFRAME ANALYSIS
// ========================================

async function buildMultiTimeframeAnalysis(symbol) {
  if (!Object.hasOwn(SYMBOLS, symbol)) {
    throw new Error("Unsupported trading symbol");
  }

  const timeframes = [
    "1d",
    "4h",
    "1h",
    "15m",
    "5m",
    "1m"
  ];

  const higherTimeframes = {
    "1d": [],
    "4h": ["1d"],
    "1h": ["1d", "4h"],
    "15m": ["1d", "4h", "1h"],
    "5m": ["1d", "4h", "1h", "15m"],
    "1m": ["1d", "4h", "1h", "15m", "5m"]
  };

  const results = await Promise.all(
    timeframes.map(async interval => {
      try {
        const candles = await getCandles(
          symbol,
          interval,
          250
        );

        return [
          interval,
          Array.isArray(candles) ? candles : []
        ];
      } catch (error) {
        return [interval, []];
      }
    })
  );

  const candleMap = Object.fromEntries(results);
  const biasMap = {};
  const analysis = {};

  // Calculate each timeframe bias.

  for (const interval of timeframes) {
    const candles = candleMap[interval];

    biasMap[interval] =
      candles.length >= 50
        ? higherBias(candles)
        : "UNAVAILABLE";
  }

  // Analyze every timeframe using its higher context.

  for (const interval of timeframes) {
    const candles = candleMap[interval];

    if (candles.length < 60) {
      analysis[interval] = {
        status: "DATA_UNAVAILABLE",
        marketBias: biasMap[interval],
        higherTimeframeBiases: {},
        strategies: [],
        strategyVotes: {
          bullish: 0,
          bearish: 0,
          total: 0,
          majorityDirection: "WAIT",
          equalVotes: true
        },
        majorityDirection: "WAIT"
      };

      continue;
    }

    try {
      const higherBiases = {};

      for (const higherInterval of higherTimeframes[interval]) {
        higherBiases[higherInterval] =
          biasMap[higherInterval] || "UNAVAILABLE";
      }

      const technical = technicalAnalysis(
        candles,
        higherBiases
      );

      const strategies = buildIndependentStrategies(
        candles,
        technical
      );

      const strategyVotes =
        getIndependentStrategyVotes(strategies);

      analysis[interval] = {
        status: "AVAILABLE",
        marketBias: technical.bias,
        marketStructure: technical.structure,
        higherTimeframeBiases: higherBiases,
        technical,
        strategies,
        strategyVotes,
        majorityDirection:
          strategyVotes.majorityDirection
      };
    } catch (error) {
      analysis[interval] = {
        status: "ANALYSIS_ERROR",
        marketBias: biasMap[interval],
        strategies: [],
        strategyVotes: {
          bullish: 0,
          bearish: 0,
          total: 0,
          majorityDirection: "WAIT",
          equalVotes: true
        },
        majorityDirection: "WAIT"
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
      data?.status === "AVAILABLE"
        ? data.marketBias
        : "UNAVAILABLE";

    if (data?.status !== "AVAILABLE") {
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
    "1m": ["1d", "4h", "1h", "15m", "5m"],
    "5m": ["1d", "4h", "1h", "15m"],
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
    bullishCount,
    bearishCount,
    availableTimeframes: available.length,

    reason: aligned
      ? "Higher timeframe aligned"
      : context === "MIXED"
        ? "Higher timeframe mixed or unavailable"
        : "Counter-trend opportunity: confirmation required"
  };
}


// ========================================
// CENTRAL STRATEGY VOTING
// ========================================

function calculateCentralStrategyVotes(signals) {
  const validSignals = Array.isArray(signals)
    ? signals.filter(signal =>
        signal &&
        ["LONG", "SHORT"].includes(signal.direction) &&
        Number.isFinite(signal.score)
      )
    : [];

  const longSignals = validSignals.filter(
    signal => signal.direction === "LONG"
  );

  const shortSignals = validSignals.filter(
    signal => signal.direction === "SHORT"
  );

  const bullish = longSignals.length;
  const bearish = shortSignals.length;

  let majorityDirection = "WAIT";

  if (bullish > bearish) {
    majorityDirection = "LONG";
  } else if (bearish > bullish) {
    majorityDirection = "SHORT";
  }

  return {
    bullish,
    bearish,
    total: validSignals.length,
    majorityDirection,
    equalVotes: bullish === bearish,
    longStrategies: longSignals.map(s => s.strategy),
    shortStrategies: shortSignals.map(s => s.strategy)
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
  independentStrategies = [],
  multiTimeframeAnalysis = null
) {
  const waitResponse = (
    reason,
    extra = {}
  ) => ({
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
    strategyVotes: null,
    scenarios: [],
    ...extra
  });

  if (
    !Object.hasOwn(SYMBOLS, symbol) ||
    !technical ||
    !Number.isFinite(price) ||
    price <= 0 ||
    !Number.isFinite(technical.atr) ||
    technical.atr <= 0 ||
    !Array.isArray(candles) ||
    candles.length < 50
  ) {
    return waitResponse("Market data unavailable");
  }

  // ------------------------------------
  // 1. Validate 5M and 1M agreement
  // ------------------------------------

  if (
    !multiTimeframeAnalysis ||
    !multiTimeframeAnalysis["5m"] ||
    !multiTimeframeAnalysis["1m"] ||
    multiTimeframeAnalysis["5m"].status !== "AVAILABLE" ||
    multiTimeframeAnalysis["1m"].status !== "AVAILABLE"
  ) {
    return waitResponse(
      "Mandatory 5M and 1M confirmation unavailable"
    );
  }

  const fiveMinuteDirection =
    multiTimeframeAnalysis["5m"].majorityDirection;

  const oneMinuteDirection =
    multiTimeframeAnalysis["1m"].majorityDirection;

  if (
    !["LONG", "SHORT"].includes(fiveMinuteDirection) ||
    !["LONG", "SHORT"].includes(oneMinuteDirection)
  ) {
    return waitResponse(
      "5M or 1M has no confirmed majority direction",
      {
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        }
      }
    );
  }

  if (fiveMinuteDirection !== oneMinuteDirection) {
    return waitResponse(
      "5M and 1M direction disagreement",
      {
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        }
      }
    );
  }

  // ------------------------------------
  // 2. Validate independent strategies
  // ------------------------------------

  const strategySignals =
    Array.isArray(independentStrategies)
      ? independentStrategies.filter(signal =>
          signal &&
          ["LONG", "SHORT"].includes(signal.direction) &&
          Number.isFinite(signal.score) &&
          signal.planStatus === "READY"
        )
      : [];

  const strategyVotes =
    calculateCentralStrategyVotes(strategySignals);

  if (strategyVotes.equalVotes) {
    return waitResponse(
      "Independent strategy votes are equal",
      {
        strategyVotes,
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        }
      }
    );
  }

  const majorityDirection =
    strategyVotes.majorityDirection;

  if (
    majorityDirection !== fiveMinuteDirection ||
    majorityDirection !== oneMinuteDirection
  ) {
    return waitResponse(
      "Strategy majority does not match 5M and 1M confirmation",
      {
        strategyVotes,
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        }
      }
    );
  }

  // ------------------------------------
  // 3. Build scenarios
  // ------------------------------------

  const scenarios = buildScenarios(
    technical,
    price,
    candles
  );

  // ------------------------------------
  // 4. Combine technical candidates
  //    with independent strategy signals
  // ------------------------------------

  const technicalCandidates =
    Array.isArray(technical.candidates)
      ? technical.candidates.filter(candidate =>
          candidate &&
          ["LONG", "SHORT"].includes(candidate.direction) &&
          Number.isFinite(candidate.score)
        )
      : [];

  const matchingTechnicalCandidates =
    technicalCandidates
      .filter(candidate =>
        candidate.direction === majorityDirection
      )
      .map(candidate => ({
        ...candidate,
        score: Math.max(
          0,
          Math.min(candidate.score, 100)
        )
      }));

  const matchingStrategyCandidates =
    strategySignals
      .filter(signal =>
        signal.direction === majorityDirection
      )
      .map(signal => ({
        ...signal,
        type: signal.strategy,
        score: Math.max(
          0,
          Math.min(signal.score, 100)
        )
      }));

  const candidates = [
    ...matchingTechnicalCandidates,
    ...matchingStrategyCandidates
  ];

  if (!candidates.length) {
    return waitResponse(
      "No valid candidate in majority direction",
      { strategyVotes }
    );
  }

  // ------------------------------------
  // 5. Higher timeframe context
  // ------------------------------------

  const gate = multiTimeframeGate(
    confluence,
    interval,
    majorityDirection
  );

  // ------------------------------------
  // 6. Supporting evidence
  // ------------------------------------

  for (const candidate of candidates) {
    candidate.originalScore = candidate.score;

    candidate.strategyAgreement =
      strategyVotes.bullish +
      strategyVotes.bearish;

    candidate.higherTimeframeContext =
      gate.context;

    candidate.higherTimeframeAligned =
      gate.aligned;

    // HTF alignment supports but does not
    // automatically block counter-trend setups.

    if (gate.aligned) {
      candidate.score += 5;
    } else {
      candidate.score -= 3;
    }

    // Market flow is supporting evidence only.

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

    candidate.score = Math.max(
      0,
      Math.min(candidate.score, 100)
    );
  }

  candidates.sort(
    (a, b) => b.score - a.score
  );

  const best = candidates[0];

  // ------------------------------------
  // 7. Confidence classification
  // ------------------------------------

  const threshold =
    mode === "BEST_SETUP" ? 80 : 70;

  if (!best || best.score < threshold) {
    return waitResponse(
      "Candidate below confirmation threshold",
      {
        strategyVotes,
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        },
        scenarios
      }
    );
  }

  // ------------------------------------
  // 8. Prevent late entries
  // ------------------------------------

  const referencePrice =
    Number.isFinite(technical.price)
      ? technical.price
      : price;

  const distance = Math.abs(
    price - referencePrice
  );

  if (distance > technical.atr * 0.75) {
    return waitResponse(
      "Price moved too far from confirmation",
      {
        strategyVotes,
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        },
        scenarios
      }
    );
  }

  // ------------------------------------
  // 9. Generate structural trade levels
  // ------------------------------------

  const levels = createLevels(
    majorityDirection,
    price,
    technical,
    best.type || best.strategy || "TECHNICAL_SETUP",
    { candles }
  );

  if (!levels) {
    return waitResponse(
      "Risk conditions are not acceptable",
      {
        strategyVotes,
        confirmation: {
          fiveMinuteDirection,
          oneMinuteDirection
        },
        scenarios
      }
    );
  }

  // ------------------------------------
  // 10. Final directional validation
  // ------------------------------------

  const validLevels =
    majorityDirection === "LONG"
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
    return waitResponse(
      "Invalid stop-loss or target ordering",
      { strategyVotes, scenarios }
    );
  }

  // ------------------------------------
  // 11. Final decision
  // ------------------------------------

  return {
    direction: majorityDirection,

    setupType:
      best.type ||
      best.strategy ||
      "TECHNICAL_SETUP",

    score: best.score,

    reason: best.reason ||
      "Independent strategy majority confirmed",

    higherTimeframeContext: gate.context,
    higherTimeframeAligned: gate.aligned,

    strategyVotes,

    confirmation: {
      fiveMinuteDirection,
      oneMinuteDirection,
      sameDirection: true
    },

    confidence:
      best.score >= 85
        ? "STRONG"
        : "MIDDLE",

    ...levels,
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
          text: String(message).slice(0, 4096)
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
    !["LONG", "SHORT"].includes(signal.direction) ||
    !Number.isFinite(price) ||
    price <= 0
  ) {
    return signal;
  }

  const isLong = signal.direction === "LONG";

  if (
    !Number.isFinite(signal.stopLoss) ||
    signal.stopLoss <= 0
  ) {
    return signal;
  }

  const stopHit = isLong
    ? price <= signal.stopLoss
    : price >= signal.stopLoss;

  if (stopHit) {
    signal.status = "STOP_HIT";
    signal.closedAt = timestamp;
    signal.closedPrice = signal.stopLoss;
    return signal;
  }

  const targets = [
    ["TP1", signal.takeProfit1],
    ["TP2", signal.takeProfit2],
    ["TP3", signal.takeProfit3],
    ["TP4", signal.takeProfit4]
  ];

  signal.targetProgress =
    signal.targetProgress || {};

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

    if (reached && !signal.targetProgress[name]) {
      signal.targetProgress[name] = {
        reached: true,
        price: target,
        time: timestamp
      };
    }
  }

  if (signal.targetProgress.TP2?.reached) {
    signal.status = "TARGET_HIT";
    signal.closedAt = timestamp;
    signal.closedPrice = signal.takeProfit2;
  }

  return signal;
}


// ========================================
// HISTORICAL CANDLE TARGET TRACKING
// ========================================

function updateSignalCandleProgress(
  signal,
  candle,
  timestamp
) {
  if (
    !signal ||
    !candle ||
    !["LONG", "SHORT"].includes(signal.direction) ||
    !Number.isFinite(candle.high) ||
    !Number.isFinite(candle.low)
  ) {
    return signal;
  }

  const isLong = signal.direction === "LONG";

  // SL always gets priority when both SL and TP
  // are touched inside the same observed candle.

  const stopHit = isLong
    ? candle.low <= signal.stopLoss
    : candle.high >= signal.stopLoss;

  if (stopHit) {
    signal.status = "STOP_HIT";
    signal.closedAt = timestamp;
    signal.closedPrice = signal.stopLoss;
    return signal;
  }

  const targets = [
    ["TP1", signal.takeProfit1],
    ["TP2", signal.takeProfit2],
    ["TP3", signal.takeProfit3],
    ["TP4", signal.takeProfit4]
  ];

  signal.targetProgress =
    signal.targetProgress || {};

  for (const [name, target] of targets) {
    if (
      !Number.isFinite(target) ||
      target <= 0
    ) {
      continue;
    }

    const reached = isLong
      ? candle.high >= target
      : candle.low <= target;

    if (reached && !signal.targetProgress[name]) {
      signal.targetProgress[name] = {
        reached: true,
        price: target,
        time: timestamp
      };
    }
  }

  // Preserve existing TP2 terminal outcome.

  if (signal.targetProgress.TP2?.reached) {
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
    duration <= 0 ||
    !["LONG", "SHORT"].includes(signal.direction)
  ) {
    return signal;
  }

  const currentTimeMs = now();
  const currentTimeSeconds = currentTimeMs / 1000;

  const createdAtSeconds =
    Number.isFinite(signal.createdAtSeconds)
      ? signal.createdAtSeconds
      : (
          Number.isFinite(signal.createdAt)
            ? signal.createdAt / 1000
            : NaN
        );

  if (
    !Number.isFinite(createdAtSeconds) ||
    createdAtSeconds <= 0 ||
    !Number.isFinite(signal.stopLoss) ||
    signal.stopLoss <= 0
  ) {
    return signal;
  }

  // ========================================
  // 1. HISTORICAL CANDLE VALIDATION
  // ========================================

  const eligible = Array.isArray(candles)
    ? candles
        .filter(candle =>
          candle &&
          Number.isFinite(candle.time) &&
          Number.isFinite(candle.high) &&
          Number.isFinite(candle.low) &&
          Number.isFinite(candle.close) &&
          candle.high >= candle.low &&
          candle.close <= candle.high &&
          candle.close >= candle.low &&
          candle.time >= createdAtSeconds &&
          candle.time + duration <= currentTimeSeconds
        )
        .sort((a, b) => a.time - b.time)
    : [];

  for (const candle of eligible) {
    updateSignalCandleProgress(
      signal,
      candle,
      candle.time + duration
    );

    if (signal.status !== "ACTIVE") {
      return signal;
    }
  }

  // ========================================
  // 2. LIVE PRICE VALIDATION
  // ========================================

  const currentPrice = Number(livePrice);

  if (
    Number.isFinite(currentPrice) &&
    currentPrice > 0
  ) {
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

    const validationDuration =
      TIMEFRAMES[validationInterval];

    if (
      Number.isFinite(validationDuration) &&
      validationDuration > 0
    ) {
      const validationCandles = await getCandles(
        signal.symbol,
        validationInterval,
        250
      );

      // Only completed validation candles.

      const completedValidationCandles =
        Array.isArray(validationCandles)
          ? validationCandles
              .filter(candle =>
                candle &&
                Number.isFinite(candle.time) &&
                Number.isFinite(candle.high) &&
                Number.isFinite(candle.low) &&
                Number.isFinite(candle.close) &&
                candle.high >= candle.low &&
                candle.close <= candle.high &&
                candle.close >= candle.low &&
                candle.time >= createdAtSeconds &&
                candle.time + validationDuration <= currentTimeSeconds
              )
              .sort((a, b) => a.time - b.time)
          : [];

      if (completedValidationCandles.length > 0) {
        const validation = getValidationStatus(
          candles,
          completedValidationCandles,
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
              validation.reason || "Lower timeframe structure broken";

            return signal;
          }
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
    !Object.hasOwn(SYMBOLS, symbol) ||
    !TIMEFRAMES[interval] ||
    !decision ||
    !["LONG", "SHORT"].includes(decision.direction) ||
    !Number.isFinite(decision.entry) ||
    decision.entry <= 0 ||
    !Number.isFinite(decision.stopLoss) ||
    decision.stopLoss <= 0 ||
    !Number.isFinite(candleTime)
  ) {
    return null;
  }

  const isLong = decision.direction === "LONG";

  // Validate SL direction.

  if (
    (isLong && decision.stopLoss >= decision.entry) ||
    (!isLong && decision.stopLoss <= decision.entry)
  ) {
    return null;
  }

  const targetValues = [
    decision.takeProfit1,
    decision.takeProfit2,
    decision.takeProfit3,
    decision.takeProfit4
  ];

  // All four targets must be valid and correctly ordered.

  if (
    targetValues.some(target =>
      !Number.isFinite(target) ||
      target <= 0
    )
  ) {
    return null;
  }

  for (let i = 0; i < targetValues.length; i++) {
    const target = targetValues[i];

    if (
      (isLong && target <= decision.entry) ||
      (!isLong && target >= decision.entry)
    ) {
      return null;
    }

    if (i > 0) {
      const previous = targetValues[i - 1];

      if (
        (isLong && target <= previous) ||
        (!isLong && target >= previous)
      ) {
        return null;
      }
    }
  }

  const dedupeKey =
    `${symbol}:${interval}:${mode}:` +
    `${decision.strategy || decision.setupType || "MAIN"}:` +
    `${candleTime}`;

  if (signals.has(dedupeKey)) {
    return signals.get(dedupeKey);
  }

  const createdAt = now();
  const duration = TIMEFRAMES[interval];

  const signal = {
    ...decision,

    id: randomUUID(),

    symbol,
    interval,
    mode,

    createdAt,
    createdAtSeconds: createdAt / 1000,

    // Expire after 24 candles.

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

  // ========================================
  // BOUND SIGNAL STORAGE
  // ========================================

  while (signals.size > 2000) {
    const inactiveEntry = [...signals.entries()]
      .find(([, item]) => item.status !== "ACTIVE");

    if (inactiveEntry) {
      signals.delete(inactiveEntry[0]);
      continue;
    }

    // Hard storage limit if every signal is active.

    const oldestEntry = signals.keys().next().value;

    if (oldestEntry !== undefined) {
      signals.delete(oldestEntry);
    } else {
      break;
    }
  }

  // ========================================
  // SIGNAL ALERT
  // ========================================

  const message =
    `DTI ${signal.direction}\n` +
    `${symbol} | ${interval}\n` +
    `Strategy: ${signal.setupType || signal.strategy || "MAIN"}\n` +
    `Entry: ${signal.entry}\n` +
    `SL: ${signal.stopLoss}\n` +
    `TP1: ${signal.takeProfit1}\n` +
    `TP2: ${signal.takeProfit2}\n` +
    `TP3: ${signal.takeProfit3}\n` +
    `TP4: ${signal.takeProfit4}\n` +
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

  // ----------------------------------------
  // 1. HIGHER TIMEFRAME CONFIGURATION
  // ----------------------------------------

  const higherIntervals =
    HIGHER_TIMEFRAMES[interval];

  if (!Array.isArray(higherIntervals)) {
    throw new Error(
      `Invalid higher timeframe configuration: ${interval}`
    );
  }

  // ----------------------------------------
  // 2. MARKET DATA
  // ----------------------------------------

  const [
    candles,
    higherCandleResults,
    price,
    flow,
    news,
    macro
  ] = await Promise.all([
    getCandles(symbol, interval, 250),

    Promise.all(
      higherIntervals.map(async timeframe => ({
        timeframe,
        candles: await getCandles(
          symbol,
          timeframe,
          250
        )
      }))
    ),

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
  // 3. HIGHER TIMEFRAME BIAS
  // ----------------------------------------

  const higherBiases = {};

  for (const item of higherCandleResults) {
    higherBiases[item.timeframe] =
      Array.isArray(item.candles) &&
      item.candles.length >= 50
        ? higherBias(item.candles)
        : "UNAVAILABLE";
  }

  const technical = technicalAnalysis(
    candles,
    higherBiases
  );

  if (
    !technical ||
    !Number.isFinite(technical.atr) ||
    technical.atr <= 0
  ) {
    throw new Error(
      "Technical analysis returned invalid market data"
    );
  }

  // ----------------------------------------
  // 4. INDEPENDENT STRATEGY ANALYSIS
  // ----------------------------------------

  const independentStrategies =
    buildIndependentStrategies(
      candles,
      technical
    );

  const validIndependentStrategies =
    Array.isArray(independentStrategies)
      ? independentStrategies.filter(strategy =>
          strategy &&
          ["LONG", "SHORT"].includes(strategy.direction) &&
          strategy.planStatus === "READY" &&
          Number.isFinite(strategy.entry) &&
          Number.isFinite(strategy.stopLoss) &&
          Number.isFinite(strategy.takeProfit1) &&
          Number.isFinite(strategy.takeProfit2) &&
          Number.isFinite(strategy.takeProfit3) &&
          Number.isFinite(strategy.takeProfit4)
        )
      : [];

  // Do not register independent strategies here.
  // They must first pass the central decision engine,
  // including mandatory 5m + 1m confirmation.

  // ----------------------------------------
  // 5. MULTI-TIMEFRAME INTELLIGENCE
  // ----------------------------------------

  const multiTimeframeAnalysis =
    await buildMultiTimeframeAnalysis(symbol);

  if (
    !multiTimeframeAnalysis ||
    !multiTimeframeAnalysis["5m"] ||
    !multiTimeframeAnalysis["1m"]
  ) {
    throw new Error(
      "Required 5m and 1m analysis is unavailable"
    );
  }

  const confluence =
    buildConfluenceSummary(
      multiTimeframeAnalysis
    );

  // ----------------------------------------
  // 6. PENDING SETUP ENGINE
  // ----------------------------------------

  const pendingSetupsForSymbol =
    await updatePendingSetupEngine(symbol);

  // ----------------------------------------
  // 7. UPDATE EXISTING SIGNALS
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
  // 8. CENTRAL DECISION ENGINE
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
    validIndependentStrategies,
    multiTimeframeAnalysis
  );

  // ----------------------------------------
  // 9. FIND EXISTING ACTIVE MAIN SIGNAL
  // ----------------------------------------

  let activeSignal = [...signals.values()].find(
    signal =>
      signal.symbol === symbol &&
      signal.interval === interval &&
      signal.mode === mode &&
      signal.status === "ACTIVE" &&
      !signal.strategy
  );

  // An existing active main signal has priority.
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
    // 10. REGISTER CONFIRMED MAIN SIGNAL
    // --------------------------------------

    const signalCandleTime =
      Number.isFinite(technical.candleTime)
        ? technical.candleTime
        : candles[candles.length - 1].time;

    const signal = registerSignal(
      symbol,
      interval,
      mode,
      decision,
      signalCandleTime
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
          "Signal could not be registered"
      };
    }
  }

  // ----------------------------------------
  // 11. POTENTIAL SETUP DISPLAY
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
    const longCount =
      confluence.longFactors.length;

    const shortCount =
      confluence.shortFactors.length;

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

  // ----------------------------------------
  // 12. FINAL RESPONSE
  // ----------------------------------------

  return {
    symbol,
    interval,
    mode,

    higherInterval:
      higherIntervals[0] || null,

    higherIntervals,

    higherBiases,

    price,

    ...decision,

    independentStrategies:
      validIndependentStrategies,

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
// ENTRY ALERT ENGINE
// ========================================

function monitorSignalEntry(
  signal,
  currentPrice
) {
  if (
    !signal ||
    signal.status !== "ACTIVE" ||
    !["LONG", "SHORT"].includes(signal.direction)
  ) {
    return;
  }

  const entry = Number(signal.entry);
  const price = Number(currentPrice);

  if (
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !Number.isFinite(price) ||
    price <= 0
  ) {
    return;
  }

  const isLong = signal.direction === "LONG";

  const distance =
    Math.abs(price - entry) / entry;

  const reached = isLong
    ? price <= entry &&
      price >= entry * 0.995
    : price >= entry &&
      price <= entry * 1.005;

  const missed = isLong
    ? price >= entry * 1.005 ||
      price < entry * 0.995
    : price <= entry * 0.995 ||
      price > entry * 1.005;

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
      `Current: ${price}`;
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
      `Current: ${price}`;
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
      `Current: ${price}`;
  }

  if (!title) return;

  queueBrowserAlert(title, message);

  sendTelegram(
    `${title}\n${message}`
  ).catch(() => {});
}


// ========================================
// ACTIVE SIGNAL MONITOR
// ========================================

let signalMonitorRunning = false;

async function monitorActiveSignals() {
  if (signalMonitorRunning) return;

  signalMonitorRunning = true;

  try {
    const activeSignals = [
      ...signals.values()
    ].filter(signal =>
      signal &&
      signal.status === "ACTIVE"
    );

    // Group signals by symbol and timeframe.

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

          // 1. GRADE SIGNAL

          await gradeSignalSafely(
            signal,
            candles,
            currentPrice,
            null
          );

          // 2. STATUS CHANGE ALERT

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

          // Do not send entry alerts for closed signals.

          if (signal.status !== "ACTIVE") {
            continue;
          }

          // 3. ENTRY ALERTS

          monitorSignalEntry(
            signal,
            currentPrice
          );

          // 4. TARGET PROGRESS ALERT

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

  const rsiValue = rsi(closes);

  const volatility = atr(candles);

  if (
    !Number.isFinite(rsiValue) ||
    !Number.isFinite(volatility) ||
    volatility <= 0
  ) {
    return null;
  }

  // RSI condition

  const rsiPassed =
    strategy.rsiOperator === "<"
      ? rsiValue < strategy.rsiThreshold
      : rsiValue > strategy.rsiThreshold;

  if (!rsiPassed) {
    return null;
  }

  // Optional EMA condition

  let trendEMA = null;

  if (strategy.emaPeriod) {
    if (closes.length < strategy.emaPeriod) {
      return null;
    }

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

  // Swing-based stop loss with ATR fallback.
  // Targets are fixed at 1R, 2R, 3R and 4R.

  const levels = createLevels(
    strategy.direction,
    price,
    {
      atr: volatility
    },
    "CUSTOM_RULE",
    {
      candles
    }
  );

  if (!levels) {
    return null;
  }

  return {
    direction: strategy.direction,

    setupType: "CUSTOM_RULE",

    entry: levels.entry,

    stopLoss: levels.stopLoss,

    takeProfit1: levels.takeProfit1,
    takeProfit2: levels.takeProfit2,
    takeProfit3: levels.takeProfit3,
    takeProfit4: levels.takeProfit4,

    targetDetails: levels.targetDetails,

    riskReward: levels.riskReward,
    riskDistance: levels.riskDistance,

    stopSource: levels.stopSource,

    planStatus: "READY",

    indicators: {
      rsi: rsiValue,
      emaPeriod: strategy.emaPeriod,
      emaValue: trendEMA,
      atr: volatility
    }
  };
}


// ========================================
// HISTORICAL DATA CONTINUITY
// ========================================

function continuousCandles(candles, duration) {
  if (
    !Array.isArray(candles) ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    return [];
  }

  const sorted = candles
    .filter(c => {
      if (!c) return false;

      const time = Number(c.time);
      const open = Number(c.open);
      const high = Number(c.high);
      const low = Number(c.low);
      const close = Number(c.close);

      return (
        Number.isFinite(time) &&
        Number.isFinite(open) &&
        Number.isFinite(high) &&
        Number.isFinite(low) &&
        Number.isFinite(close) &&
        time >= 0 &&
        open > 0 &&
        high > 0 &&
        low > 0 &&
        close > 0 &&
        high >= Math.max(open, close, low) &&
        low <= Math.min(open, close, high)
      );
    })
    .map(c => ({
      ...c,
      time: Number(c.time),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume) || 0
    }))
    .sort((a, b) => a.time - b.time);

  const unique = [];

  for (const candle of sorted) {
    const previous = unique.at(-1);

    if (previous && previous.time === candle.time) {
      unique[unique.length - 1] = candle;
    } else {
      unique.push(candle);
    }
  }

  if (unique.length < 2) {
    return unique;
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
// HISTORICAL COMPLETED CANDLE WINDOW
// ========================================

function getCompletedHistoricalCandles(
  candles,
  duration,
  analysisTime,
  limit = 250
) {
  if (
    !Array.isArray(candles) ||
    !Number.isFinite(duration) ||
    !Number.isFinite(analysisTime) ||
    !Number.isFinite(limit) ||
    duration <= 0 ||
    limit <= 0
  ) {
    return [];
  }

  let left = 0;
  let right = candles.length;

  while (left < right) {
    const middle = Math.floor((left + right) / 2);

    const closeTime =
      Number(candles[middle].time) + duration;

    if (closeTime <= analysisTime) {
      left = middle + 1;
    } else {
      right = middle;
    }
  }

  return candles.slice(
    Math.max(0, left - Math.floor(limit)),
    left
  );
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
  const completed = getCompletedHistoricalCandles(
    candles,
    duration,
    analysisTime,
    200
  );

  if (completed.length < 50) {
    return "NEUTRAL";
  }

  return higherBias(completed);
}


// ========================================
// HISTORICAL MULTI-TIMEFRAME CONTEXT
// ========================================

function buildHistoricalMultiTimeframeContext(
  historicalData,
  analysisTime
) {
  const timeframes = [
    "1d",
    "4h",
    "1h",
    "15m",
    "5m",
    "1m"
  ];

  const biasMap = {};
  const technicalMap = {};
  const result = {};

  for (const interval of timeframes) {
    const duration = TIMEFRAMES[interval];
    const source = historicalData[interval] || [];

    const completed = getCompletedHistoricalCandles(
      source,
      duration,
      analysisTime,
      250
    );

    if (completed.length < 60) {
      result[interval] = {
        status: "UNAVAILABLE",
        marketBias: "NEUTRAL",
        majorityDirection: "WAIT",
        technical: null,
        strategies: [],
        strategyVotes: {
          long: 0,
          short: 0,
          total: 0,
          direction: "WAIT"
        }
      };

      continue;
    }

    const higherIntervals =
      HIGHER_TIMEFRAMES[interval] || [];

    const higherBiases = {};

    for (const higherInterval of higherIntervals) {
      const higherDuration =
        TIMEFRAMES[higherInterval];

      const higherSource =
        historicalData[higherInterval] || [];

      higherBiases[higherInterval] =
        historicalHigherBias(
          higherSource,
          higherDuration,
          analysisTime
        );
    }

    const technical = technicalAnalysis(
      completed,
      higherBiases
    );

    const strategies = buildIndependentStrategies(
      completed,
      technical
    );

    const validStrategies = strategies.filter(
      signal =>
        signal &&
        ["LONG", "SHORT"].includes(signal.direction) &&
        signal.planStatus === "READY"
    );

    const votes = getIndependentStrategyVotes(
      validStrategies
    );

    const majorityDirection =
      technical.majorityDirection || "WAIT";

    biasMap[interval] =
      technical.bias || "NEUTRAL";

    technicalMap[interval] = technical;

    result[interval] = {
      status: "AVAILABLE",
      marketBias: technical.bias || "NEUTRAL",
      majorityDirection,
      technical,
      strategies: validStrategies,
      strategyVotes: votes
    };
  }

  return {
    ...result,
    biasMap,
    technicalMap
  };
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

  const isLong = signal.direction === "LONG";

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

  // Entry is always the next candle open.
  const entry = candleOpen * (
    isLong
      ? 1 + CONFIG.slippageRate
      : 1 - CONFIG.slippageRate
  );

  // Preserve the original structural stop.
  const stopLoss = Number(signal.stopLoss);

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
    !Number.isFinite(risk) ||
    risk <= 0
  ) {
    return null;
  }

  // Position sizing includes estimated stop execution
  // slippage and entry/exit fees.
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

  // Recalculate all targets from actual execution risk.
  // This preserves exact 1R / 2R / 3R / 4R levels.
  const directionMultiplier = isLong ? 1 : -1;

  const takeProfit1 =
    entry + directionMultiplier * risk;

  const takeProfit2 =
    entry + directionMultiplier * risk * 2;

  const takeProfit3 =
    entry + directionMultiplier * risk * 3;

  const takeProfit4 =
    entry + directionMultiplier * risk * 4;

  const targets = [
    takeProfit1,
    takeProfit2,
    takeProfit3,
    takeProfit4
  ];

  if (
    targets.some(
      target =>
        !Number.isFinite(target) ||
        target <= 0
    ) ||
    !targets.every(
      (target, index) =>
        index === 0 ||
        (
          isLong
            ? target > targets[index - 1]
            : target < targets[index - 1]
        )
    )
  ) {
    return null;
  }

  return {
    direction: signal.direction,

    strategy: signal.strategy || null,

    setupType:
      signal.setupType ||
      signal.strategy ||
      signal.type ||
      "UNKNOWN",

    entry,
    stopLoss,

    takeProfit1,
    takeProfit2,
    takeProfit3,
    takeProfit4,

    quantity,
    remainingQuantity: quantity,

    realizedGrossPnL: 0,
    realizedFees: 0,
    realizedNetPnL: 0,

    targetsHit: {
      tp1: false,
      tp2: false,
      tp3: false,
      tp4: false
    },

    riskDistance: risk,
    riskReward: 2,

    entryTime: candle.time,

    entryFee:
      entry * quantity * CONFIG.feeRate
  };
}


// ========================================
// BACKTEST PARTIAL EXIT
// ========================================

function closeBacktestPartial(
  trade,
  exitPrice,
  exitTime,
  reason,
  closeQuantity
) {
  if (
    !trade ||
    !Number.isFinite(Number(exitPrice)) ||
    Number(exitPrice) <= 0
  ) {
    return null;
  }

  const remaining = Number(
    trade.remainingQuantity ?? trade.quantity
  );

  const quantityToClose = Math.min(
    remaining,
    Number(closeQuantity)
  );

  if (
    !Number.isFinite(quantityToClose) ||
    quantityToClose <= 0 ||
    !Number.isFinite(Number(trade.quantity)) ||
    trade.quantity <= 0
  ) {
    return null;
  }

  const isLong = trade.direction === "LONG";

  const executionPrice =
    Number(exitPrice) * (
      isLong
        ? 1 - CONFIG.slippageRate
        : 1 + CONFIG.slippageRate
    );

  const grossPnL = isLong
    ? (executionPrice - trade.entry) * quantityToClose
    : (trade.entry - executionPrice) * quantityToClose;

  const allocatedEntryFee =
    trade.entryFee *
    (quantityToClose / trade.quantity);

  const exitFee =
    executionPrice *
    quantityToClose *
    CONFIG.feeRate;

  const totalFees =
    allocatedEntryFee + exitFee;

  const netPnL =
    grossPnL - totalFees;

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


// ========================================
// BACKTEST COMPLETE EXIT
// ========================================

function closeBacktestTrade(
  trade,
  exitPrice,
  exitTime,
  reason
) {
  if (!trade) {
    return null;
  }

  const remainingQuantity = Number(
    trade.remainingQuantity ?? trade.quantity
  );

  if (remainingQuantity <= 0) {
    return null;
  }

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

    finalPartialNetPnL:
      finalPartial.netPnL,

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
  if (
    !trade ||
    !candle ||
    !Number.isFinite(Number(candle.high)) ||
    !Number.isFinite(Number(candle.low))
  ) {
    return null;
  }

  const isLong = trade.direction === "LONG";

  const stopHit = isLong
    ? candle.low <= trade.stopLoss
    : candle.high >= trade.stopLoss;

  if (stopHit) {
    return {
      price: isLong
        ? Math.min(candle.open, trade.stopLoss)
        : Math.max(candle.open, trade.stopLoss),
      reason: "STOP_LOSS"
    };
  }

  const targets = [
    { key: "tp1", price: trade.takeProfit1 },
    { key: "tp2", price: trade.takeProfit2 },
    { key: "tp3", price: trade.takeProfit3 },
    { key: "tp4", price: trade.takeProfit4 }
  ];

  for (const target of targets) {
    if (trade.targetsHit?.[target.key]) {
      continue;
    }

    const reached = isLong
      ? candle.high >= target.price
      : candle.low <= target.price;

    if (reached) {
      return {
        price: target.price,
        reason: target.key.toUpperCase()
      };
    }
  }

  return null;
}


// ========================================
// BACKTEST TRADE MANAGEMENT
// TP1-TP3 = 25% EACH
// TP4 = REMAINING QUANTITY
// STOP LOSS FIRST
// ========================================

function manageBacktestTrade(
  trade,
  candle
) {
  if (!trade || !candle) {
    return {
      closed: null,
      partials: []
    };
  }

  const isLong = trade.direction === "LONG";

  const stopHit = isLong
    ? candle.low <= trade.stopLoss
    : candle.high >= trade.stopLoss;

  if (stopHit) {
    const stopPrice = isLong
      ? Math.min(candle.open, trade.stopLoss)
      : Math.max(candle.open, trade.stopLoss);

    return {
      closed: closeBacktestTrade(
        trade,
        stopPrice,
        candle.time,
        "STOP_LOSS"
      ),
      partials: []
    };
  }

  const partials = [];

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

    const reached = isLong
      ? candle.high >= target.price
      : candle.low <= target.price;

    if (!reached) {
      continue;
    }

    trade.targetsHit[target.key] = true;

    if (target.key === "tp4") {
      const closed = closeBacktestTrade(
        trade,
        target.price,
        candle.time,
        "TP4"
      );

      return {
        closed,
        partials
      };
    }

    const partial = closeBacktestPartial(
      trade,
      target.price,
      candle.time,
      target.key.toUpperCase(),
      trade.quantity * 0.25
    );

    if (partial) {
      partials.push(partial);
    }
  }

  return {
    closed: null,
    partials
  };
}


// ========================================
// PERFORMANCE CALCULATION
// ========================================

function calculatePerformance(
  trades,
  equityCurve,
  capital,
  initialCapital = CONFIG.initialCapital
) {
  const validTrades = Array.isArray(trades)
    ? trades.filter(
        trade => Number.isFinite(Number(trade.netPnL))
      )
    : [];

  const wins = validTrades.filter(
    trade => trade.netPnL > 0
  );

  const losses = validTrades.filter(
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

  let peak = initialCapital;
  let maxDrawdown = 0;

  for (const point of equityCurve || []) {
    if (!Number.isFinite(Number(point.equity))) {
      continue;
    }

    peak = Math.max(peak, point.equity);

    if (peak > 0) {
      maxDrawdown = Math.max(
        maxDrawdown,
        (peak - point.equity) / peak * 100
      );
    }
  }

  const netProfit =
    capital - initialCapital;

  const strategyPerformance = {};

  for (const trade of validTrades) {
    const type =
      trade.setupType || "UNKNOWN";

    if (!strategyPerformance[type]) {
      strategyPerformance[type] = {
        totalTrades: 0,
        winningTrades: 0,
        losingTrades: 0,
        breakevenTrades: 0,
        netProfit: 0
      };
    }

    const group = strategyPerformance[type];

    group.totalTrades++;
    group.netProfit += trade.netPnL;

    if (trade.netPnL > 0) {
      group.winningTrades++;
    } else if (trade.netPnL < 0) {
      group.losingTrades++;
    } else {
      group.breakevenTrades++;
    }
  }

  for (const group of Object.values(strategyPerformance)) {
    group.winRate =
      group.totalTrades > 0
        ? group.winningTrades /
          group.totalTrades * 100
        : null;
  }

  return {
    totalTrades: validTrades.length,

    winningTrades: wins.length,
    losingTrades: losses.length,

    breakevenTrades:
      validTrades.length - wins.length - losses.length,

    winRate:
      validTrades.length > 0
        ? wins.length / validTrades.length * 100
        : null,

    profitFactor:
      loss > 0
        ? profit / loss
        : profit > 0
          ? null
          : 0,

    grossProfit: profit,
    grossLoss: loss,

    netProfit,

    returnPercent:
      initialCapital > 0
        ? netProfit / initialCapital * 100
        : 0,

    maxDrawdown,

    initialCapital,
    finalCapital: capital,

    totalFees: validTrades.reduce(
      (sum, trade) => sum + (trade.totalFees || 0),
      0
    ),

    expectancy:
      validTrades.length > 0
        ? netProfit / validTrades.length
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
    job.message = "Preparing historical market data";

    const duration = TIMEFRAMES[job.interval];

    const higherIntervals =
      HIGHER_TIMEFRAMES[job.interval];

    if (
      !duration ||
      !Array.isArray(higherIntervals) ||
      !Object.hasOwn(SYMBOLS, job.symbol) ||
      !Number.isFinite(Number(job.days)) ||
      Number(job.days) <= 0
    ) {
      throw new Error(
        "Invalid backtest symbol, timeframe or period"
      );
    }

    const requested = Math.min(
      18000,
      Math.ceil(Number(job.days) * 86400 / duration) + 250
    );

    // Fixed confirmation/context timeframes are always
    // included because 5m and 1m confirmation is mandatory.
    
const requiredIntervals = [
  ...new Set([
    job.interval,
    ...higherIntervals,
    "1d",
    "4h",
    "1h",
    "15m",
    "5m",
    "1m"
  ])
];

    job.progress = 10;
    job.message = "Downloading historical candles";

    const historicalData = {};

    const fetchResults = await Promise.all(
      requiredIntervals.map(async interval => {
        const intervalDuration = TIMEFRAMES[interval];

        if (!intervalDuration) {
          throw new Error(
            `Unsupported historical timeframe: ${interval}`
          );
        }

        const intervalRequested = Math.min(
          18000,
          Math.ceil(
            Number(job.days) * 86400 / intervalDuration
          ) + 250
        );

        const raw = await getCandles(
          job.symbol,
          interval,
          intervalRequested
        );

        return {
          interval,
          candles: continuousCandles(
            raw,
            intervalDuration
          )
        };
      })
    );

    for (const result of fetchResults) {
      historicalData[result.interval] = result.candles;
    }

    const candles =
      historicalData[job.interval] || [];

    if (candles.length < 252) {
      throw new Error(
        "Insufficient continuous backtest candles"
      );
    }

    for (const interval of ["1m", "5m"]) {
      if (
        !historicalData[interval] ||
        historicalData[interval].length < 60
      ) {
        throw new Error(
          `Insufficient ${interval} confirmation history`
        );
      }
    }

    for (const interval of ["1d", "4h", "1h", "15m"]) {
      if (
        !historicalData[interval] ||
        historicalData[interval].length < 50
      ) {
        throw new Error(
          `Insufficient ${interval} historical context`
        );
      }
    }

    // Find the earliest point at which:
    // 1. Base timeframe has 200 candles.
    // 2. 1m and 5m both have at least 60 completed candles.
    // 3. Higher timeframe context has enough completed history.

    const firstUsableTimes = [];

    for (const interval of ["1m", "5m"]) {
      const source = historicalData[interval];
      const intervalDuration = TIMEFRAMES[interval];

      firstUsableTimes.push(
        source[59].time + intervalDuration
      );
    }

    for (const interval of ["1d", "4h", "1h", "15m"]) {
      const source = historicalData[interval];
      const intervalDuration = TIMEFRAMES[interval];

      firstUsableTimes.push(
        source[49].time + intervalDuration
      );
    }

    const firstEntryContextTime =
      Math.max(...firstUsableTimes);

    const startIndex = candles.findIndex(
      (candle, index) =>
        index >= 200 &&
        candle.time + duration >= firstEntryContextTime
    );

    if (
      startIndex < 0 ||
      startIndex >= candles.length - 1
    ) {
      throw new Error(
        "Historical data does not overlap across required timeframes"
      );
    }

    job.progress = 35;
    job.message = "Replaying historical market";

    const initialBacktestCapital =
      Number(CONFIG.initialCapital);

    if (
      !Number.isFinite(initialBacktestCapital) ||
      initialBacktestCapital <= 0
    ) {
      throw new Error("Invalid initial backtest capital");
    }

    let capital = initialBacktestCapital;
    let activeTrade = null;

    const trades = [];

    const independentActiveTrades = new Map();
    const independentTrades = [];

    const independentCapital = new Map();
    const independentDiagnostics = {};
    const independentEquityCurves = new Map();

    const independentStrategyNames = new Set();

    const diagnostics = {
      evaluatedCandles: 0,
      buySignals: 0,
      sellSignals: 0,
      waitSignals: 0,
      executedTrades: 0,
      rejectedEntries: 0
    };

    const equityCurve = [{
      time: candles[startIndex - 1].time,
      equity: capital
    }];

    const ensureIndependentStrategy = strategyName => {
      if (
        typeof strategyName !== "string" ||
        !strategyName.trim()
      ) {
        return false;
      }

      if (independentStrategyNames.has(strategyName)) {
        return true;
      }

      independentStrategyNames.add(strategyName);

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

      independentEquityCurves.set(
        strategyName,
        [{
          time: candles[startIndex - 1].time,
          equity: initialBacktestCapital
        }]
      );

      return true;
    };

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

    for (let i = startIndex; i < candles.length; i++) {
      const candle = candles[i];

      // ========================================
      // 1. MANAGE INDEPENDENT STRATEGY TRADES
      // ========================================

      for (const [strategyName, trade] of independentActiveTrades) {
        const management = manageBacktestTrade(
          trade,
          candle
        );

        for (const partial of management.partials) {
          independentCapital.set(
            strategyName,
            independentCapital.get(strategyName) +
            partial.netPnL
          );
        }

        if (management.closed) {
          const closed = management.closed;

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

          independentActiveTrades.delete(strategyName);
        }
      }

      // ========================================
      // 2. MANAGE MAIN TRADE
      // ========================================

      if (activeTrade) {
        const management = manageBacktestTrade(
          activeTrade,
          candle
        );

        for (const partial of management.partials) {
          capital += partial.netPnL;
        }

        if (management.closed) {
          capital += management.closed.finalPartialNetPnL;
          trades.push(management.closed);
          activeTrade = null;
        }
      }

      // ========================================
      // 3. MARK TO MARKET MAIN EQUITY
      // ========================================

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

      equityCurve.push({
        time: candle.time,
        equity: markedEquity
      });

      // ========================================
      // 4. MARK TO MARKET INDEPENDENT EQUITY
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

        independentEquityCurves
          .get(strategyName)
          .push({
            time: candle.time,
            equity: strategyEquity
          });
      }

      if (capital <= 0) {
        activeTrade = null;
      }

      // ========================================
      // 5. PROGRESS UPDATE
      // ========================================

      if (i % 100 === 0) {
        job.progress = Math.min(
          95,
          35 + Math.floor(
            60 * (i - startIndex) /
            Math.max(1, candles.length - startIndex)
          )
        );

        await sleep(1);
      }

      if (i >= candles.length - 1) {
        continue;
      }

      // ========================================
      // 6. HISTORICAL ANALYSIS WINDOW
      // ========================================

      const window = candles.slice(
        Math.max(0, i - 249),
        i + 1
      );

      const analysisTime =
        candle.time + duration;

      // Build only from candles fully closed
      // at or before the analysis timestamp.
      const multiTimeframeAnalysis =
        buildHistoricalMultiTimeframeContext(
          historicalData,
          analysisTime
        );

      const confirmation5 =
        multiTimeframeAnalysis["5m"];

      const confirmation1 =
        multiTimeframeAnalysis["1m"];

      const confirmationReady =
        confirmation5?.status === "AVAILABLE" &&
        confirmation1?.status === "AVAILABLE" &&
        ["LONG", "SHORT"].includes(
          confirmation5.majorityDirection
        ) &&
        confirmation5.majorityDirection ===
          confirmation1.majorityDirection;

      // ========================================
      // 7. CUSTOM STRATEGY OR NORMAL ANALYSIS
      // ========================================

      let signal = null;

      const technical = technicalAnalysis(
        window,
        multiTimeframeAnalysis.biasMap || {}
      );

      const strategySignals =
        buildIndependentStrategies(
          window,
          technical
        );

      // ========================================
      // 8. INDEPENDENT STRATEGY BACKTEST
      // ========================================

      if (confirmationReady && !job.strategy) {
        for (const strategySignal of strategySignals) {
          const strategyName =
            strategySignal.strategy;

          if (
            !strategyName ||
            !["LONG", "SHORT"].includes(strategySignal.direction) ||
            strategySignal.planStatus !== "READY"
          ) {
            continue;
          }

          ensureIndependentStrategy(strategyName);

          const stats =
            independentDiagnostics[strategyName];

          stats.evaluated++;

          if (
            strategySignal.direction !==
            confirmation5.majorityDirection
          ) {
            continue;
          }

          if (
            independentActiveTrades.has(strategyName)
          ) {
            continue;
          }

          stats.signals++;

          const independentSignal = {
            ...strategySignal,

            symbol: job.symbol,
            interval: job.interval,
            mode: job.mode,

            strategy: strategyName,
            setupType: strategyName
          };

          const trade = openBacktestTrade(
            independentSignal,
            candles[i + 1],
            independentCapital.get(strategyName)
          );

          if (trade) {
            independentActiveTrades.set(
              strategyName,
              trade
            );

            stats.executed++;
          } else {
            stats.rejected++;
          }
        }
      }

      // ========================================
      // 9. CENTRAL DECISION ENGINE
      // ========================================

      if (job.strategy) {
        const customSignal =
          evaluateCustomStrategy(
            window,
            job.strategy
          );

        if (
          confirmationReady &&
          customSignal &&
          customSignal.planStatus === "READY" &&
          customSignal.direction ===
            confirmation5.majorityDirection
        ) {
          signal = customSignal;
        }
      } else {
        signal = decide(
          job.symbol,
          job.interval,
          job.mode,
          window,
          technical,
          historicalFlow,
          candle.close,
          historicalConfluence,
          strategySignals,
          multiTimeframeAnalysis
        );
      }

      diagnostics.evaluatedCandles++;

      if (
        !signal ||
        !["LONG", "SHORT"].includes(signal.direction)
      ) {
        diagnostics.waitSignals++;
        continue;
      }

      if (signal.direction === "LONG") {
        diagnostics.buySignals++;
      } else {
        diagnostics.sellSignals++;
      }

      // ========================================
      // 10. EXECUTE ON NEXT CANDLE OPEN
      // ========================================

      if (!activeTrade && capital > 0) {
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
    }

    // ========================================
    // 11. CLOSE REMAINING MAIN TRADE
    // ========================================

    const lastCandle = candles.at(-1);

    if (activeTrade) {
      const closed = closeBacktestTrade(
        activeTrade,
        lastCandle.close,
        lastCandle.time,
        "END_OF_BACKTEST"
      );

      if (closed) {
        capital += closed.finalPartialNetPnL;
        trades.push(closed);
      }

      activeTrade = null;
    }

    // ========================================
    // 12. CLOSE REMAINING INDEPENDENT TRADES
    // ========================================

    for (const [strategyName, trade] of independentActiveTrades) {
      const closed = closeBacktestTrade(
        trade,
        lastCandle.close,
        lastCandle.time,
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
    // 13. FINAL EQUITY CURVE UPDATE
    // ========================================

    const lastMainPoint =
      equityCurve[equityCurve.length - 1];

    if (lastMainPoint) {
      lastMainPoint.equity = capital;
    }

    for (const strategyName of independentStrategyNames) {
      const finalCapital =
        independentCapital.get(strategyName);

      const curve =
        independentEquityCurves.get(strategyName);

      if (!curve || curve.length === 0) {
        continue;
      }

      const lastPoint = curve[curve.length - 1];

      if (lastPoint.time === lastCandle.time) {
        lastPoint.equity = finalCapital;
      } else {
        curve.push({
          time: lastCandle.time,
          equity: finalCapital
        });
      }
    }

    // ========================================
    // 14. INDEPENDENT STRATEGY PERFORMANCE
    // ========================================

    const independentPerformance = {};

    for (const strategyName of independentStrategyNames) {
      const strategyTradeHistory =
        independentTrades.filter(
          trade => trade.strategy === strategyName
        );

      independentPerformance[strategyName] =
        calculatePerformance(
          strategyTradeHistory,
          independentEquityCurves.get(strategyName),
          independentCapital.get(strategyName),
          initialBacktestCapital
        );
    }

    // ========================================
    // 15. MAIN PERFORMANCE
    // ========================================

    const performance = calculatePerformance(
      trades,
      equityCurve,
      capital,
      initialBacktestCapital
    );

    // ========================================
    // 16. FINAL RESULT
    // ========================================

    job.result = {
      symbol: job.symbol,
      interval: job.interval,
      mode: job.mode,

      higherInterval:
        higherIntervals[0] || null,

      higherIntervals,

      confirmationTimeframes: ["5m", "1m"],

      period: {
        start: candles[startIndex].time,
        end: lastCandle.time
      },

      settings: {
        ...CONFIG
      },

      historicalCandles: candles.length,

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

      recentTrades: trades.slice(-100),

      equityCurve,

      note:
        "Historical technical replay using completed candles. " +
        "Trades execute on the next candle open. " +
        "Both 5m and 1m directional confirmation are mandatory. " +
        "TP1, TP2 and TP3 close 25% each; TP4 closes the remainder. " +
        "Same-candle stop/target ambiguity uses conservative " +
        "stop-first execution. Historical flow, news and macro " +
        "data are not simulated."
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


function calculatePaperPnL(trade, exitPrice) {
  if (
    !trade ||
    !Number.isFinite(Number(exitPrice)) ||
    exitPrice <= 0
  ) {
    throw new Error("Invalid paper trade exit price");
  }

  const isLong = trade.direction === "LONG";

  const executionPrice =
    Number(exitPrice) *
    (isLong
      ? 1 - CONFIG.slippageRate
      : 1 + CONFIG.slippageRate);

  const grossPnL = isLong
    ? (executionPrice - trade.entry) * trade.quantity
    : (trade.entry - executionPrice) * trade.quantity;

  const entryFee =
    trade.entry * trade.quantity * CONFIG.feeRate;

  const exitFee =
    executionPrice * trade.quantity * CONFIG.feeRate;

  return {
    executionPrice: round(executionPrice),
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

  if (!["LONG", "SHORT"].includes(direction)) {
    throw new Error("Direction must be LONG or SHORT");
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
    throw new Error("Invalid paper trade quantity or levels");
  }

  const openTrades = [...paperTrades.values()].filter(
    trade => trade.status === "OPEN"
  );

  if (openTrades.length >= 500) {
    throw new Error("Maximum open paper trades reached");
  }

  const marketPrice = Number(await getTicker(symbol));

  if (
    !Number.isFinite(marketPrice) ||
    marketPrice <= 0
  ) {
    throw new Error("Unable to obtain a valid market price");
  }

  const isLong = direction === "LONG";

  // Simulate entry slippage.
  const entry = marketPrice * (
    isLong
      ? 1 + CONFIG.slippageRate
      : 1 - CONFIG.slippageRate
  );

  if (
    isLong
      ? !(stopLoss < entry && target > entry)
      : !(stopLoss > entry && target < entry)
  ) {
    throw new Error(
      "Stop loss and target are on the wrong side of entry"
    );
  }

  const riskDistance = Math.abs(entry - stopLoss);
  const rewardDistance = Math.abs(target - entry);

  const riskReward = rewardDistance / riskDistance;

  if (
    !Number.isFinite(riskReward) ||
    riskReward <= 0
  ) {
    throw new Error("Invalid paper trade risk/reward");
  }

  const trade = {
    id: randomUUID(),

    symbol,
    direction,
    quantity,

    entry: round(entry),
    marketEntryPrice: round(marketPrice),

    stopLoss,
    target,

    riskDistance: round(riskDistance),
    riskReward: round(riskReward),

    currentPrice: marketPrice,

    grossPnL: 0,
    totalFees: 0,
    pnl: 0,

    status: "OPEN",

    createdAt: now()
  };

  paperTrades.set(trade.id, trade);

  queueBrowserAlert(
    "DTI PAPER TRADE OPENED",
    `${symbol} | ${direction}\n` +
    `Entry: ${trade.entry}\n` +
    `SL: ${stopLoss}\n` +
    `Target: ${target}`
  );

  return trade;
}

// ========================================
// UPDATE PAPER TRADES
// ========================================


async function updatePaperTrades() {
  const openTrades = [...paperTrades.values()].filter(
    trade => trade.status === "OPEN"
  );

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
        prices.set(symbol, await promise);
      }
    )
  );

  for (const trade of openTrades) {
    const price = prices.get(trade.symbol);

    if (
      !Number.isFinite(price) ||
      price <= 0
    ) {
      continue;
    }

    const isLong = trade.direction === "LONG";

    trade.currentPrice = price;

    const pnlData = calculatePaperPnL(
      trade,
      price
    );

    trade.grossPnL = pnlData.grossPnL;
    trade.totalFees = pnlData.totalFees;
    trade.pnl = pnlData.netPnL;

    const stopHit = isLong
      ? price <= trade.stopLoss
      : price >= trade.stopLoss;

    const targetHit = isLong
      ? price >= trade.target
      : price <= trade.target;

    if (!stopHit && !targetHit) {
      continue;
    }

    // Stop loss takes priority.
    trade.status = stopHit
      ? "STOP_HIT"
      : "TARGET_HIT";

    trade.exitPrice = pnlData.executionPrice;
    trade.closedAt = now();

    trade.exitReason = stopHit
      ? "STOP_LOSS"
      : "TARGET";

    const message =
      `DTI PAPER TRADE ${trade.status}\n` +
      `${trade.symbol} | ${trade.direction}\n` +
      `Entry: ${trade.entry}\n` +
      `Exit: ${trade.exitPrice}\n` +
      `Gross P&L: ${trade.grossPnL}\n` +
      `Fees: ${trade.totalFees}\n` +
      `Net P&L: ${trade.pnl}`;

    queueBrowserAlert(
      `PAPER TRADE ${trade.status}`,
      message
    );

    sendTelegram(message).catch(() => {});
  }

  return [...paperTrades.values()];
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
      signal.strategy ||
      signal.setupType ||
      signal.type ||
      "UNKNOWN";

    if (!strategyPerformance[strategy]) {
      strategyPerformance[strategy] = {
        totalSignals: 0,
        targetHits: 0,
        stopHits: 0,
        activeSignals: 0,
        noResult: 0,
        winRate: null
      };
    }

    const group =
      strategyPerformance[strategy];

    group.totalSignals++;

    switch (signal.status) {
      case "TARGET_HIT":
        group.targetHits++;
        break;

      case "STOP_HIT":
        group.stopHits++;
        break;

      case "ACTIVE":
        group.activeSignals++;
        break;

      case "NO_RESULT":
        group.noResult++;
        break;
    }
  }

  for (
    const group of Object.values(strategyPerformance)
  ) {
    const totalResolved =
      group.targetHits + group.stopHits;

    group.winRate =
      totalResolved > 0
        ? Number(
            (
              group.targetHits /
              totalResolved *
              100
            ).toFixed(2)
          )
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
        ? Number(
            (
              wins.length /
              resolved *
              100
            ).toFixed(2)
          )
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
  const completedJobs = [
    ...backtestJobs.entries()
  ]
    .filter(
      ([, existingJob]) =>
        existingJob.status !== "RUNNING"
    )
    .sort(
      (a, b) =>
        Number(a[1].createdAt || 0) -
        Number(b[1].createdAt || 0)
    );

  const oldestCompleted =
    completedJobs[0];

  if (oldestCompleted) {
    backtestJobs.delete(
      oldestCompleted[0]
    );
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
        error
      );

      if (!res.headersSent) {
        const statusCode =
          error.statusCode &&
          Number.isInteger(error.statusCode) &&
          error.statusCode >= 400 &&
          error.statusCode <= 599
            ? error.statusCode
            : 500;

        return json(
          res,
          {
            status: "error",
            error:
              statusCode >= 500
                ? "Internal server error"
                : error.message
          },
          statusCode
        );
      }

   
      res.destroy(error);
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
  result.technical ||
  result.lanes?.technical ||
  {};
  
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

    const method = req.method || "GET";

    const symbol = String(
      url.searchParams.get("symbol") || "BTCUSDT"
    ).toUpperCase();

    const interval =
      url.searchParams.get("interval") || "15m";

    const mode =
      url.searchParams.get("mode") || "BEST_SETUP";

    // ------------------------------------
    // LIVE CHART CANDLES
    // ------------------------------------

    if (
      method === "GET" &&
      url.pathname === "/api/candles"
    ) {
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

    // ------------------------------------
    // LEGACY ANALYSIS
    // ------------------------------------

    if (
      method === "GET" &&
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

    // ------------------------------------
    // HEALTH
    // ------------------------------------

    if (
      method === "GET" &&
      url.pathname === "/api/health"
    ) {
      return json(res, {
        status: "ok",
        app: "Deeper Trading Intelligence V6",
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
    // ORIGINAL API HANDLER
    // ------------------------------------

    return await originalRequestHandler.call(
      server,
      req,
      res
    );

  } catch (error) {
    console.error(
      "Compatibility handler error:",
      error
    );

    if (res.headersSent || res.writableEnded) {
      if (!res.destroyed) {
        res.destroy(error);
      }

      return;
    }

    const statusCode =
      error.statusCode &&
      Number.isInteger(error.statusCode) &&
      error.statusCode >= 400 &&
      error.statusCode <= 599
        ? error.statusCode
        : 500;

    return json(
      res,
      {
        status: "error",
        error:
          statusCode >= 500
            ? "Internal server error"
            : error.message
      },
      statusCode
    );
  }
});


// ========================================
// START SERVER
// ========================================

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `DTI V6 running on port ${PORT}`
  );
});
