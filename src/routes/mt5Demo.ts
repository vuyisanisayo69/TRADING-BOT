import { Router } from 'express';
import crypto from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { requireAuth, AuthRequest } from '../middleware/auth.ts';
import type { MT5AccountProfile, MT5DemoBridgeStatus, TimeframeCode } from '../types/trading.ts';
import { DEFAULT_MT5_PROFILE } from '../types/trading.ts';

interface CandlePayload {
  time: number; open: number; high: number; low: number; close: number; volume: number;
}
interface BridgeSessionRecord {
  bridgeTokenHash: string;
  profile: MT5AccountProfile;
  lastHeartbeatAt: number | null;
  eaReportedAccount: MT5DemoBridgeStatus['eaReportedAccount'];
  eaReportedPositions: MT5DemoBridgeStatus['eaReportedPositions'];
  eaReportedSymbols: MT5DemoBridgeStatus['eaReportedSymbols'];
  dashboardSymbol: string;
  eaReportedCandles: Record<TimeframeCode, CandlePayload[]>;
}
const db = getFirestore();
const collection = db.collection('mt5DemoBridges');
const HEARTBEAT_TTL_MS = 15_000;
const TIMEFRAMES: TimeframeCode[] = ['M1', 'M5', 'M15', 'H1', 'H4'];
const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const freshCandles = (): Record<TimeframeCode, CandlePayload[]> => ({ M1: [], M5: [], M15: [], H1: [], H4: [] });

function validCandles(input: unknown): Record<TimeframeCode, CandlePayload[]> {
  const result = freshCandles();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
  for (const tf of TIMEFRAMES) {
    const rows = (input as Record<string, unknown>)[tf];
    if (!Array.isArray(rows)) continue;
    result[tf] = rows.slice(-200).filter((row: any) =>
      row && Number.isFinite(Number(row.time)) &&
      Number.isFinite(Number(row.open)) && Number.isFinite(Number(row.high)) &&
      Number.isFinite(Number(row.low)) && Number.isFinite(Number(row.close)) &&
      Number.isFinite(Number(row.volume)) &&
      Number(row.high) >= Math.max(Number(row.open), Number(row.close), Number(row.low)) &&
      Number(row.low) <= Math.min(Number(row.open), Number(row.close), Number(row.high))
    ).map((row: any) => ({
      time: Number(row.time), open: Number(row.open), high: Number(row.high),
      low: Number(row.low), close: Number(row.close), volume: Number(row.volume),
    }));
  }
  return result;
}
function newToken() { return `apex_mt5_demo_${crypto.randomBytes(24).toString('hex')}`; }
function publicStatus(record: any, baseUrl: string): MT5DemoBridgeStatus & { bridgeTokenPreview: string; dashboardSymbol: string; eaReportedCandles: Record<TimeframeCode, CandlePayload[]> } {
  const fresh = Boolean(record.lastHeartbeatAt && Date.now() - record.lastHeartbeatAt <= HEARTBEAT_TTL_MS);
  const configured = Boolean(record.profile?.brokerName?.trim() || record.profile?.demoAccountNumber?.trim());
  return {
    configured, connected: fresh,
    status: fresh ? 'CONNECTED_DEMO' : configured ? 'AWAITING_EA_HEARTBEAT' : 'DISCONNECTED',
    liveTradingEnabled: false, lastHeartbeatAt: record.lastHeartbeatAt || null,
    bridgeEndpoint: `${baseUrl}/api/mt5-demo/heartbeat`,
    profile: record.profile || { ...DEFAULT_MT5_PROFILE },
    eaReportedAccount: fresh ? record.eaReportedAccount || null : null,
    eaReportedPositions: fresh ? record.eaReportedPositions || [] : [],
    eaReportedSymbols: fresh ? record.eaReportedSymbols || {} : {},
    dashboardSymbol: record.dashboardSymbol || 'XAU/USD',
    eaReportedCandles: fresh ? record.eaReportedCandles || freshCandles() : freshCandles(),
    bridgeTokenPreview: record.bridgeTokenPreview || 'Token configured in EA',
    statusMessage: fresh
      ? `Connected to MT5 Demo EA (${record.profile?.brokerServer || 'Demo Server'}). Live trading remains disabled.`
      : configured
      ? 'Profile saved. Awaiting live heartbeat POST from your local MetaTrader 5 Demo EA.'
      : 'Disconnected. No MetaTrader 5 Demo EA heartbeat detected.',
  };
}
function baseUrl(req: any) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  return `${proto}://${req.headers.host || 'localhost:3000'}`;
}
async function getRecord(uid: string) {
  const ref = collection.doc(uid);
  const snap = await ref.get();
  if (snap.exists) return { ref, data: snap.data() as any };
  const token = newToken();
  const data = {
    bridgeTokenHash: hashToken(token), bridgeTokenPreview: `${token.slice(0, 18)}...`,
    profile: { ...DEFAULT_MT5_PROFILE }, lastHeartbeatAt: null,
    eaReportedAccount: null, eaReportedPositions: [], eaReportedSymbols: {},
    dashboardSymbol: 'XAU/USD', eaReportedCandles: freshCandles(),
  };
  await ref.create(data);
  return { ref, data: { ...data, _newToken: token } };
}
export async function isAnyMt5EaConnected(): Promise<boolean> {
  const cutoff = Date.now() - HEARTBEAT_TTL_MS;
  const snap = await collection.where('lastHeartbeatAt', '>', cutoff).limit(1).get();
  return !snap.empty;
}
export const mt5DemoRouter = Router();

mt5DemoRouter.get('/status', async (req, res) => {
  try {
    const uid = String(req.query.uid || 'guest').slice(0, 128);
    const { data } = await getRecord(uid);
    res.json(publicStatus(data, baseUrl(req)));
  } catch (error) {
    console.error('MT5 status read failed:', error);
    res.status(503).json({ error: 'MT5 bridge status storage unavailable.' });
  }
});

mt5DemoRouter.post('/config', requireAuth, async (req: AuthRequest, res) => {
  try {
    const body = req.body || {};
    if ('brokerPassword' in body || 'password' in body) {
      return res.status(400).json({ error: 'Apex Trader AI never accepts or stores MetaTrader account passwords.' });
    }
    if (body.liveTradingEnabled === true || ['REAL', 'LIVE'].includes(String(body.accountType || '').toUpperCase())) {
      return res.status(403).json({ error: 'Live broker trading is disabled. Only MT5 Demo is permitted.' });
    }
    const { ref, data } = await getRecord(req.user!.uid);
    const profile: MT5AccountProfile = {
      accountLabel: String(body.accountLabel || 'Primary MT5 Demo').slice(0, 80),
      brokerName: String(body.brokerName || '').slice(0, 80),
      brokerServer: String(body.brokerServer || '').slice(0, 120),
      demoAccountNumber: String(body.demoAccountNumber || '').slice(0, 40),
      accountCurrency: String(body.accountCurrency || 'USD').slice(0, 10),
      leverage: Math.max(1, Math.min(2000, Number(body.leverage) || 100)),
    };
    const token = body.rotateToken === true || data._newToken ? newToken() : null;
    const update: any = { profile, updatedAt: Date.now() };
    if (token) {
      update.bridgeTokenHash = hashToken(token);
      update.bridgeTokenPreview = `${token.slice(0, 18)}...`;
    }
    await ref.set(update, { merge: true });
    const next = { ...data, ...update };
    res.json({ ...publicStatus(next, baseUrl(req)), ...(token ? { bridgeToken: token } : {}) });
  } catch (error) {
    console.error('MT5 config save failed:', error);
    res.status(503).json({ error: 'MT5 bridge configuration storage unavailable.' });
  }
});

mt5DemoRouter.post('/heartbeat', async (req, res) => {
  try {
    const token = String(req.headers['x-mt5-bridge-token'] || req.body?.bridgeToken || '');
    if (!token) return res.status(401).json({ error: 'Missing X-MT5-Bridge-Token header.' });
    const matches = await collection.where('bridgeTokenHash', '==', hashToken(token)).limit(1).get();
    if (matches.empty) return res.status(401).json({ error: 'Invalid or expired MT5 Demo bridge token.' });
    const body = req.body || {};
    if (String(body.accountType || 'DEMO').toUpperCase() !== 'DEMO') {
      return res.status(403).json({ error: 'Only DEMO MetaTrader accounts may connect.' });
    }
    const positions = Array.isArray(body.positions) ? body.positions.slice(0, 100) : [];
    const symbols = body.symbols && typeof body.symbols === 'object' && !Array.isArray(body.symbols) ? body.symbols : {};
    const candles = validCandles(body.candles);
    const receivedAt = Date.now();
    await matches.docs[0].ref.set({
      lastHeartbeatAt: receivedAt,
      eaReportedAccount: {
        balance: typeof body.balance === 'number' ? body.balance : null,
        equity: typeof body.equity === 'number' ? body.equity : null,
        freeMargin: typeof body.freeMargin === 'number' ? body.freeMargin : null,
        marginLevel: typeof body.marginLevel === 'number' ? body.marginLevel : null,
        openPositionsCount: positions.length,
        serverTime: typeof body.serverTime === 'string' ? body.serverTime : null,
      },
      eaReportedPositions: positions, eaReportedSymbols: symbols,
      dashboardSymbol: String(body.dashboardSymbol || 'XAU/USD').slice(0, 32),
      eaReportedCandles: candles,
    }, { merge: true });
    res.json({ ok: true, liveTradingEnabled: false, receivedAt, candleCounts: Object.fromEntries(TIMEFRAMES.map(tf => [tf, candles[tf].length])) });
  } catch (error) {
    console.error('MT5 heartbeat write failed:', error);
    res.status(503).json({ error: 'MT5 heartbeat storage unavailable.' });
  }
});

mt5DemoRouter.post('/disconnect', requireAuth, async (req: AuthRequest, res) => {
  try {
    const { ref } = await getRecord(req.user!.uid);
    await ref.set({
      lastHeartbeatAt: null, eaReportedAccount: null, eaReportedPositions: [],
      eaReportedSymbols: {}, eaReportedCandles: freshCandles(),
    }, { merge: true });
    res.json({ disconnected: true });
  } catch (error) {
    console.error('MT5 disconnect failed:', error);
    res.status(503).json({ error: 'MT5 bridge disconnect storage unavailable.' });
  }
});
