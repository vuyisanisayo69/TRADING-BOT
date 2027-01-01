import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAuth, type AuthRequest } from '../middleware/auth.ts';
import {
  getMt5BridgeByTokenHash,
  getMt5BridgeByUserId,
  getOrCreateUser,
  revokeMt5BridgeToken,
  updateMt5BridgeProfile,
  upsertMt5BridgeRecord,
} from '../db/repository.ts';
import type { MT5AccountProfile, MT5DemoBridgeStatus, TimeframeCode } from '../types/trading.ts';
import { DEFAULT_MT5_PROFILE } from '../types/trading.ts';
import type { ActivePosition } from '../components/PositionsAndOrders.tsx';

export interface Mt5CandlePayload {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Mt5SymbolQuote {
  bid: number;
  ask: number;
  spreadPoints: number;
  timestamp: number;
}

interface LiveMt5FeedEntry {
  lastHeartbeatAt: number;
  eaReportedAccount: MT5DemoBridgeStatus['eaReportedAccount'];
  eaReportedPositions: ActivePosition[];
  eaReportedSymbols: Record<string, Mt5SymbolQuote>;
  dashboardSymbol: string;
  eaReportedCandles: Record<TimeframeCode, Mt5CandlePayload[]>;
}

interface CachedTokenEntry {
  uid: string;
  userId: number;
  tokenHash: string;
  profile: MT5AccountProfile;
  bridgeTokenPreview: string;
  cachedAt: number;
}

interface RateLimitBucket {
  count: number;
  windowStart: number;
}

export const HEARTBEAT_TTL_MS = 15_000;
export const TOKEN_CACHE_TTL_MS = 60_000;
export const MAX_CANDLES_PER_TF = 200;
export const MAX_SYMBOLS = 25;
export const MAX_POSITIONS = 100;

const HEARTBEAT_LIMIT_MAX = 10;
const HEARTBEAT_LIMIT_WINDOW_MS = 10_000;
const INVALID_AUTH_LIMIT_MAX = 30;
const INVALID_AUTH_LIMIT_WINDOW_MS = 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const TIMEFRAMES: TimeframeCode[] = ['M1', 'M5', 'M15', 'H1', 'H4'];
const SYMBOL_KEY_REGEX = /^[A-Z0-9._/\-]{2,24}$/i;
const BRIDGE_TOKEN_PREFIX = 'apex_mt5_demo_';

// Volatile in-memory caches (never stored in Firestore or PostgreSQL)
const liveFeedsByUid = new Map<string, LiveMt5FeedEntry>();
const tokenCache = new Map<string, CachedTokenEntry>();
const heartbeatBuckets = new Map<string, RateLimitBucket>();
const invalidAuthBuckets = new Map<string, RateLimitBucket>();

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function freshMt5Candles(): Record<TimeframeCode, Mt5CandlePayload[]> {
  return { M1: [], M5: [], M15: [], H1: [], H4: [] };
}

export function generateBridgeToken(): string {
  return `${BRIDGE_TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
}

export function hashBridgeToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function safeEqualTokenHash(aHex: string, bHex: string): boolean {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) {
    return false;
  }
  if (!/^[a-f0-9]+$/i.test(aHex) || !/^[a-f0-9]+$/i.test(bHex)) {
    return false;
  }
  const bufA = Buffer.from(aHex, 'hex');
  const bufB = Buffer.from(bHex, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function validateMt5Candles(input: unknown): Record<TimeframeCode, Mt5CandlePayload[]> {
  const result = freshMt5Candles();
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return result;
  }

  for (const tf of TIMEFRAMES) {
    const rows = (input as Record<string, unknown>)[tf];
    if (!Array.isArray(rows)) continue;

    // Deduplicate by timestamp (latest bar update wins) and enforce strict numeric OHLC checks
    const byTime = new Map<number, Mt5CandlePayload>();
    for (const raw of rows.slice(-MAX_CANDLES_PER_TF * 2)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;

      if (
        !isPositiveFiniteNumber(row.time) ||
        !isPositiveFiniteNumber(row.open) ||
        !isPositiveFiniteNumber(row.high) ||
        !isPositiveFiniteNumber(row.low) ||
        !isPositiveFiniteNumber(row.close) ||
        !isNonNegativeFiniteNumber(row.volume)
      ) {
        continue;
      }

      if (
        row.high < Math.max(row.open, row.close, row.low) ||
        row.low > Math.min(row.open, row.close, row.high)
      ) {
        continue;
      }

      byTime.set(row.time, {
        time: row.time,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume,
      });
    }

    result[tf] = Array.from(byTime.values())
      .sort((a, b) => a.time - b.time)
      .slice(-MAX_CANDLES_PER_TF);
  }

  return result;
}

export function validateMt5Symbols(input: unknown, now = Date.now()): Record<string, Mt5SymbolQuote> {
  const result: Record<string, Mt5SymbolQuote> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return result;
  }

  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(input as Record<string, unknown>)) {
    if (count >= MAX_SYMBOLS) break;
    const key = rawKey.trim();
    if (!SYMBOL_KEY_REGEX.test(key)) continue;
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const val = rawVal as Record<string, unknown>;

    if (!isPositiveFiniteNumber(val.bid) || !isPositiveFiniteNumber(val.ask)) continue;
    if (val.ask < val.bid) continue;
    const spreadPoints = isNonNegativeFiniteNumber(val.spreadPoints) ? val.spreadPoints : 0;
    const timestamp = isPositiveFiniteNumber(val.timestamp) ? val.timestamp : now;

    result[key] = {
      bid: val.bid,
      ask: val.ask,
      spreadPoints,
      timestamp,
    };
    count += 1;
  }

  return result;
}

export function validateMt5Positions(input: unknown): ActivePosition[] {
  if (!Array.isArray(input)) return [];
  const result: ActivePosition[] = [];

  for (const raw of input.slice(0, MAX_POSITIONS)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const p = raw as Record<string, unknown>;
    const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim().slice(0, 64) : null;
    const symbol =
      typeof p.symbol === 'string' && SYMBOL_KEY_REGEX.test(p.symbol.trim())
        ? p.symbol.trim()
        : null;
    const side = p.side === 'LONG' || p.side === 'SHORT' ? p.side : null;

    if (
      !id ||
      !symbol ||
      !side ||
      !isPositiveFiniteNumber(p.lots) ||
      !isPositiveFiniteNumber(p.entryPrice)
    ) {
      continue;
    }

    const stopLoss = isNonNegativeFiniteNumber(p.stopLoss) ? p.stopLoss : 0;
    const takeProfit = isNonNegativeFiniteNumber(p.takeProfit) ? p.takeProfit : 0;
    const openTime = isPositiveFiniteNumber(p.openTime) ? p.openTime : Date.now();

    result.push({
      id,
      symbol,
      side,
      lots: p.lots,
      entryPrice: p.entryPrice,
      stopLoss,
      takeProfit,
      openTime,
      ...(typeof p.breakevenMoved === 'boolean' ? { breakevenMoved: p.breakevenMoved } : {}),
      ...(isNonNegativeFiniteNumber(p.scaleInsCount) ? { scaleInsCount: p.scaleInsCount } : {}),
      ...(typeof p.unrealizedPnL === 'number' && Number.isFinite(p.unrealizedPnL)
        ? { unrealizedPnL: p.unrealizedPnL }
        : {}),
      ...(typeof p.currentPrice === 'number' && Number.isFinite(p.currentPrice)
        ? { currentPrice: p.currentPrice }
        : {}),
      ...(typeof p.ticketId === 'string' ? { ticketId: p.ticketId.slice(0, 40) } : {}),
    } as ActivePosition);
  }

  return result;
}

export function checkRateLimit(
  buckets: Map<string, RateLimitBucket>,
  key: string,
  maxRequests: number,
  windowMs: number,
  now = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  const existing = buckets.get(key);
  if (!existing || now - existing.windowStart >= windowMs) {
    buckets.set(key, { count: 1, windowStart: now });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (existing.count >= maxRequests) {
    const remainingMs = Math.max(0, windowMs - (now - existing.windowStart));
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(remainingMs / 1000)) };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function isFeedFresh(lastHeartbeatAt: number | null, now = Date.now()): boolean {
  return Boolean(lastHeartbeatAt && now - lastHeartbeatAt <= HEARTBEAT_TTL_MS);
}

function normalizeProfile(raw: unknown): MT5AccountProfile {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const lev = Number(obj.leverage);
  return {
    accountLabel: String(obj.accountLabel || DEFAULT_MT5_PROFILE.accountLabel).slice(0, 80),
    brokerName: String(obj.brokerName || '').slice(0, 80),
    brokerServer: String(obj.brokerServer || '').slice(0, 120),
    demoAccountNumber: String(obj.demoAccountNumber || '').slice(0, 40),
    accountCurrency: String(obj.accountCurrency || 'USD').slice(0, 10),
    leverage: Number.isFinite(lev) ? Math.max(1, Math.min(2000, Math.round(lev))) : 100,
  };
}

function sanitizeDashboardSymbol(raw: unknown): string {
  const val = typeof raw === 'string' ? raw.trim() : '';
  return SYMBOL_KEY_REGEX.test(val) ? val : 'XAU/USD';
}

function getClientIp(req: { ip?: string; socket?: { remoteAddress?: string } }): string {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function getBaseUrl(req: { headers: Record<string, unknown>; protocol?: string }): string {
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = typeof rawProto === 'string' ? rawProto.split(',')[0].trim() : req.protocol || 'http';
  const host = typeof req.headers.host === 'string' ? req.headers.host : 'localhost:3000';
  return `${proto}://${host}`;
}

function invalidateTokenCacheForUid(uid: string) {
  for (const [hash, entry] of tokenCache.entries()) {
    if (entry.uid === uid) {
      tokenCache.delete(hash);
    }
  }
}

function buildPublicStatus(params: {
  profile: MT5AccountProfile;
  bridgeTokenPreview?: string;
  revoked: boolean;
  feed: LiveMt5FeedEntry | undefined;
  baseUrl: string;
}): MT5DemoBridgeStatus {
  const { profile, bridgeTokenPreview, revoked, feed, baseUrl } = params;
  const fresh = Boolean(feed && !revoked && isFeedFresh(feed.lastHeartbeatAt));
  const configured = Boolean(
    !revoked && (profile.brokerName.trim() || profile.demoAccountNumber.trim())
  );

  const status: MT5DemoBridgeStatus['status'] = fresh
    ? 'CONNECTED_DEMO'
    : configured
    ? 'AWAITING_EA_HEARTBEAT'
    : 'DISCONNECTED';

  return {
    configured,
    connected: fresh,
    status,
    liveTradingEnabled: false,
    lastHeartbeatAt: feed && !revoked ? feed.lastHeartbeatAt : null,
    bridgeEndpoint: `${baseUrl}/api/mt5-demo/heartbeat`,
    profile,
    eaReportedAccount: fresh && feed ? feed.eaReportedAccount : null,
    eaReportedPositions: fresh && feed ? feed.eaReportedPositions : [],
    eaReportedSymbols: fresh && feed ? feed.eaReportedSymbols : {},
    dashboardSymbol: feed && !revoked ? feed.dashboardSymbol : 'XAU/USD',
    eaReportedCandles: fresh && feed ? feed.eaReportedCandles : freshMt5Candles(),
    bridgeTokenPreview: revoked
      ? 'Token revoked — rotate to reconnect'
      : bridgeTokenPreview || 'Not configured yet',
    statusMessage: fresh
      ? `Connected to MT5 Demo EA (${profile.brokerServer || 'Demo Server'}). Live trading remains disabled.`
      : revoked
      ? 'EA bridge token revoked. Save profile and rotate token to reconnect.'
      : configured
      ? 'Profile saved. Awaiting live heartbeat POST from your local MetaTrader 5 Demo EA.'
      : 'Disconnected. No MetaTrader 5 Demo EA heartbeat detected.',
  };
}

// Periodically evict stale in-memory feed snapshots, token cache entries, and expired rate-limit windows
const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [uid, feed] of liveFeedsByUid.entries()) {
    if (now - feed.lastHeartbeatAt > HEARTBEAT_TTL_MS * 4) {
      liveFeedsByUid.delete(uid);
    }
  }
  for (const [hash, entry] of tokenCache.entries()) {
    if (now - entry.cachedAt > TOKEN_CACHE_TTL_MS) {
      tokenCache.delete(hash);
    }
  }
  for (const [key, bucket] of heartbeatBuckets.entries()) {
    if (now - bucket.windowStart > HEARTBEAT_LIMIT_WINDOW_MS * 2) {
      heartbeatBuckets.delete(key);
    }
  }
  for (const [key, bucket] of invalidAuthBuckets.entries()) {
    if (now - bucket.windowStart > INVALID_AUTH_LIMIT_WINDOW_MS * 2) {
      invalidAuthBuckets.delete(key);
    }
  }
}, SWEEP_INTERVAL_MS);
sweepTimer.unref?.();

export function isAnyMt5EaConnected(): boolean {
  const now = Date.now();
  for (const feed of liveFeedsByUid.values()) {
    if (isFeedFresh(feed.lastHeartbeatAt, now)) {
      return true;
    }
  }
  return false;
}

export const mt5DemoRouter = Router();

mt5DemoRouter.get('/status', requireAuth, async (req: AuthRequest, res) => {
  try {
    const uid = req.user!.uid;
    const email = req.user!.email || 'trader@apex.local';
    const user = await getOrCreateUser(uid, email, req.user!.name);
    const bridge = await getMt5BridgeByUserId(user.id);

    const profile = bridge ? normalizeProfile(bridge.profileJson) : { ...DEFAULT_MT5_PROFILE };
    const feed = liveFeedsByUid.get(uid);

    res.json(
      buildPublicStatus({
        profile,
        bridgeTokenPreview: bridge?.bridgeTokenPreview,
        revoked: Boolean(bridge?.revokedAt),
        feed,
        baseUrl: getBaseUrl(req),
      })
    );
  } catch (error) {
    console.error('MT5 status read failed:', error);
    res.status(503).json({ error: 'MT5 bridge status storage unavailable.' });
  }
});

mt5DemoRouter.post('/config', requireAuth, async (req: AuthRequest, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    if ('brokerPassword' in body || 'password' in body) {
      return res.status(400).json({
        error:
          'Apex Trader AI never accepts or stores MetaTrader account passwords. Use the EA bridge token instead.',
      });
    }

    if (
      body.liveTradingEnabled === true ||
      ['REAL', 'LIVE'].includes(String(body.accountType || '').toUpperCase())
    ) {
      return res.status(403).json({
        error: 'Live broker trading is permanently disabled. Only MT5 Demo is permitted.',
      });
    }

    const uid = req.user!.uid;
    const email = req.user!.email || 'trader@apex.local';
    const user = await getOrCreateUser(uid, email, req.user!.name);
    const existing = await getMt5BridgeByUserId(user.id);
    const profile = normalizeProfile(body);

    const shouldRotate =
      !existing || Boolean(existing.revokedAt) || body.rotateToken === true;

    let issuedToken: string | undefined;
    let bridgeTokenPreview: string;

    if (shouldRotate) {
      issuedToken = generateBridgeToken();
      const tokenHash = hashBridgeToken(issuedToken);
      bridgeTokenPreview = `${issuedToken.slice(0, 18)}...`;

      await upsertMt5BridgeRecord({
        userId: user.id,
        profileJson: profile,
        bridgeTokenHash: tokenHash,
        bridgeTokenPreview,
        clearRevoked: true,
      });

      invalidateTokenCacheForUid(uid);
      if (existing) {
        liveFeedsByUid.delete(uid);
      }
    } else {
      await updateMt5BridgeProfile(user.id, profile);
      bridgeTokenPreview = existing.bridgeTokenPreview;
      // Keep cached profile metadata in sync without invalidating the active token
      for (const entry of tokenCache.values()) {
        if (entry.uid === uid) {
          entry.profile = profile;
        }
      }
    }

    const payload = buildPublicStatus({
      profile,
      bridgeTokenPreview,
      revoked: false,
      feed: liveFeedsByUid.get(uid),
      baseUrl: getBaseUrl(req),
    });

    res.json({
      ...payload,
      ...(issuedToken ? { bridgeToken: issuedToken } : {}),
    });
  } catch (error) {
    console.error('MT5 config save failed:', error);
    res.status(503).json({ error: 'MT5 bridge configuration storage unavailable.' });
  }
});

mt5DemoRouter.post('/heartbeat', async (req, res) => {
  const clientIp = getClientIp(req);
  const token =
    typeof req.headers['x-mt5-bridge-token'] === 'string'
      ? req.headers['x-mt5-bridge-token'].trim()
      : '';

  if (!token || !token.startsWith(BRIDGE_TOKEN_PREFIX) || token.length < 32 || token.length > 160) {
    const failLimit = checkRateLimit(
      invalidAuthBuckets,
      clientIp,
      INVALID_AUTH_LIMIT_MAX,
      INVALID_AUTH_LIMIT_WINDOW_MS
    );
    if (!failLimit.allowed) {
      res.setHeader('Retry-After', String(failLimit.retryAfterSec));
      return res.status(429).json({ error: 'Too many invalid authentication attempts.' });
    }
    return res.status(401).json({ error: 'Missing or invalid X-MT5-Bridge-Token header.' });
  }

  const tokenHash = hashBridgeToken(token);
  const hbLimit = checkRateLimit(
    heartbeatBuckets,
    tokenHash,
    HEARTBEAT_LIMIT_MAX,
    HEARTBEAT_LIMIT_WINDOW_MS
  );
  if (!hbLimit.allowed) {
    res.setHeader('Retry-After', String(hbLimit.retryAfterSec));
    return res.status(429).json({ error: 'Heartbeat rate limit exceeded.' });
  }

  try {
    const now = Date.now();
    let cached = tokenCache.get(tokenHash);

    if (cached && now - cached.cachedAt <= TOKEN_CACHE_TTL_MS && safeEqualTokenHash(cached.tokenHash, tokenHash)) {
      // Cache hit
    } else {
      const record = await getMt5BridgeByTokenHash(tokenHash);
      if (!record || !safeEqualTokenHash(record.bridgeTokenHash, tokenHash)) {
        tokenCache.delete(tokenHash);
        const failLimit = checkRateLimit(
          invalidAuthBuckets,
          clientIp,
          INVALID_AUTH_LIMIT_MAX,
          INVALID_AUTH_LIMIT_WINDOW_MS,
          now
        );
        if (!failLimit.allowed) {
          res.setHeader('Retry-After', String(failLimit.retryAfterSec));
          return res.status(429).json({ error: 'Too many invalid authentication attempts.' });
        }
        return res.status(401).json({ error: 'Invalid or revoked MT5 Demo bridge token.' });
      }

      cached = {
        uid: record.uid,
        userId: record.userId,
        tokenHash: record.bridgeTokenHash,
        profile: normalizeProfile(record.profileJson),
        bridgeTokenPreview: record.bridgeTokenPreview,
        cachedAt: now,
      };
      tokenCache.set(tokenHash, cached);
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (String(body.accountType || 'DEMO').toUpperCase() !== 'DEMO') {
      return res.status(403).json({
        error: 'LIVE/REAL MetaTrader accounts are blocked. Only DEMO accounts may connect.',
      });
    }

    const positions = validateMt5Positions(body.positions);
    const symbols = validateMt5Symbols(body.symbols, now);
    const candles = validateMt5Candles(body.candles);
    const dashboardSymbol = sanitizeDashboardSymbol(body.dashboardSymbol);

    liveFeedsByUid.set(cached.uid, {
      lastHeartbeatAt: now,
      eaReportedAccount: {
        balance: typeof body.balance === 'number' && Number.isFinite(body.balance) ? body.balance : null,
        equity: typeof body.equity === 'number' && Number.isFinite(body.equity) ? body.equity : null,
        freeMargin:
          typeof body.freeMargin === 'number' && Number.isFinite(body.freeMargin)
            ? body.freeMargin
            : null,
        marginLevel:
          typeof body.marginLevel === 'number' && Number.isFinite(body.marginLevel)
            ? body.marginLevel
            : null,
        openPositionsCount: positions.length,
        serverTime: typeof body.serverTime === 'string' ? body.serverTime.slice(0, 64) : null,
      },
      eaReportedPositions: positions,
      eaReportedSymbols: symbols,
      dashboardSymbol,
      eaReportedCandles: candles,
    });

    res.json({
      ok: true,
      liveTradingEnabled: false,
      receivedAt: now,
      candleCounts: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, candles[tf].length])),
    });
  } catch (error) {
    console.error('MT5 heartbeat verification failed:', error);
    res.status(503).json({ error: 'MT5 heartbeat authentication storage unavailable.' });
  }
});

mt5DemoRouter.post('/disconnect', requireAuth, async (req: AuthRequest, res) => {
  try {
    const uid = req.user!.uid;
    liveFeedsByUid.delete(uid);
    invalidateTokenCacheForUid(uid);

    let tokenRevoked = false;
    if (req.body?.revokeToken === true) {
      const email = req.user!.email || 'trader@apex.local';
      const user = await getOrCreateUser(uid, email, req.user!.name);
      await revokeMt5BridgeToken(user.id);
      tokenRevoked = true;
    }

    res.json({ disconnected: true, tokenRevoked });
  } catch (error) {
    console.error('MT5 disconnect failed:', error);
    res.status(503).json({ error: 'MT5 bridge disconnect storage unavailable.' });
  }
});
