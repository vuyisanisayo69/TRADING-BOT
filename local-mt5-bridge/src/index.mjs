import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import 'dotenv/config';

const HOST = '127.0.0.1';
const HTTP_PORT = Number(process.env.PORT || 47820);
const WS_PORT = Number(process.env.WS_PORT || 47821);
const MAX_BODY = 512 * 1024;
const TTL = Number(process.env.HEARTBEAT_TTL_MS || 15000);
const eaHash = String(process.env.EA_TOKEN_SHA256 || '').toLowerCase();
const pairHash = String(process.env.WS_PAIR_TOKEN_SHA256 || '').toLowerCase();
const allowedOrigins = new Set(String(process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean));
let latest = null;
let lastHeartbeatAt = 0;
const clients = new Set();
const heartbeatWindows = new Map();
if (!validHash(eaHash) || !validHash(pairHash)) {
  console.error('Set EA_TOKEN_SHA256 and WS_PAIR_TOKEN_SHA256 in local .env before starting.');
  process.exit(1);
}

function validHash(value) { return /^[a-f0-9]{64}$/.test(value); }
function hash(value) { return crypto.createHash('sha256').update(value, 'utf8').digest('hex'); }
function safeHashEqual(actual, expected) {
  if (!validHash(actual) || !validHash(expected)) return false;
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}
function finite(v) { return typeof v === 'number' && Number.isFinite(v); }
function positive(v) { return finite(v) && v > 0; }
function validCandle(c) {
  return c && typeof c === 'object' && positive(c.time) &&
    positive(c.open) && positive(c.high) && positive(c.low) && positive(c.close) &&
    finite(c.volume) && c.volume >= 0 &&
    c.high >= Math.max(c.open, c.close, c.low) &&
    c.low <= Math.min(c.open, c.close, c.high);
}
function sanitize(payload) {
  if (!payload || typeof payload !== 'object' || payload.accountType !== 'DEMO' || payload.tradingEnabled !== false) return null;
  if (typeof payload.dashboardSymbol !== 'string' || !/^[A-Z0-9._/\\-]{2,24}$/i.test(payload.dashboardSymbol)) return null;
  const symbols = {};
  if (payload.symbols && typeof payload.symbols === 'object' && !Array.isArray(payload.symbols)) {
    for (const [key, q] of Object.entries(payload.symbols).slice(0, 25)) {
      if (!/^[A-Z0-9._/\\-]{2,24}$/i.test(key) || !q || !positive(q.bid) || !positive(q.ask) || q.ask < q.bid) continue;
      symbols[key] = { bid: q.bid, ask: q.ask, spreadPoints: finite(q.spreadPoints) && q.spreadPoints >= 0 ? q.spreadPoints : 0, timestamp: Date.now() };
    }
  }
  const candles = {};
  for (const tf of ['M1','M5','M15','H1','H4']) {
    const rows = Array.isArray(payload.candles?.[tf]) ? payload.candles[tf] : [];
    const byTime = new Map();
    for (const c of rows.slice(-400)) if (validCandle(c)) byTime.set(c.time, { time:c.time, open:c.open, high:c.high, low:c.low, close:c.close, volume:c.volume });
    candles[tf] = [...byTime.values()].sort((a,b)=>a.time-b.time).slice(-200);
  }
  const positions = (Array.isArray(payload.positions) ? payload.positions : []).slice(0,100).flatMap(p => {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id || typeof p.symbol !== 'string' || !/^[A-Z0-9._/\\-]{2,24}$/i.test(p.symbol) ||
        !['LONG','SHORT'].includes(p.side) || !positive(p.lots) || !positive(p.entryPrice)) return [];
    return [{ id:p.id.slice(0,64), symbol:p.symbol.slice(0,24), side:p.side, lots:p.lots, entryPrice:p.entryPrice,
      currentPrice:finite(p.currentPrice)?p.currentPrice:p.entryPrice, stopLoss:finite(p.stopLoss)?p.stopLoss:0,
      takeProfit:finite(p.takeProfit)?p.takeProfit:0, unrealizedPnL:finite(p.unrealizedPnL)?p.unrealizedPnL:0,
      unrealizedPnLPercent:finite(p.unrealizedPnLPercent)?p.unrealizedPnLPercent:0,
      openTime:positive(p.openTime)?p.openTime:Date.now() }];
  });
  return {
    accountType:'DEMO', tradingEnabled:false, liveTradingEnabled:false, environment:'MT5_DEMO',
    login: typeof payload.login === 'string' ? payload.login.slice(0,40) : String(payload.login || ''),
    server: typeof payload.server === 'string' ? payload.server.slice(0,120) : '',
    brokerSymbol: typeof payload.brokerSymbol === 'string' ? payload.brokerSymbol.slice(0,32) : '',
    dashboardSymbol: payload.dashboardSymbol,
    balance: finite(payload.balance)?payload.balance:null, equity: finite(payload.equity)?payload.equity:null,
    freeMargin: finite(payload.freeMargin)?payload.freeMargin:null, marginLevel: finite(payload.marginLevel)?payload.marginLevel:null,
    serverTime: typeof payload.serverTime === 'string' ? payload.serverTime.slice(0,40) : null,
    symbols, positions, pendingOrders: (Array.isArray(payload.pendingOrders) ? payload.pendingOrders : []).slice(0,100).flatMap(o => {
      if (!o || typeof o !== 'object' || typeof o.id !== 'string' || typeof o.symbol !== 'string' ||
          !/^[A-Z0-9._/\\-]{2,24}$/i.test(o.symbol) || !['LONG','SHORT'].includes(o.side) ||
          !positive(o.lots) || !positive(o.targetPrice)) return [];
      return [{id:o.id.slice(0,64),symbol:o.symbol.slice(0,24),side:o.side,lots:o.lots,targetPrice:o.targetPrice,
        stopLoss:finite(o.stopLoss)?o.stopLoss:0,takeProfit:finite(o.takeProfit)?o.takeProfit:0,
        createdAt:positive(o.createdAt)?o.createdAt:Date.now()}];
    }),
    candles
  };
}
function publicSnapshot() {
  const connected = Boolean(latest && Date.now() - lastHeartbeatAt <= TTL);
  return { type:'snapshot', connected, lastHeartbeatAt: connected ? lastHeartbeatAt : null,
    payload: connected ? latest : null, liveTradingEnabled:false };
}
function broadcast() {
  const message = JSON.stringify(publicSnapshot());
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN && ws.apexAuthenticated) ws.send(message);
}

const httpServer = http.createServer((req,res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, {'content-type':'application/json','cache-control':'no-store'});
    return res.end(JSON.stringify({ok:true, connected:Boolean(latest && Date.now()-lastHeartbeatAt<=TTL), liveTradingEnabled:false}));
  }
  if (req.method !== 'POST' || req.url !== '/heartbeat') {
    res.writeHead(404); return res.end('Not found');
  }
  const supplied = String(req.headers['x-mt5-bridge-token'] || '');
  if (!safeHashEqual(hash(supplied), eaHash)) {
    res.writeHead(401, {'content-type':'application/json'}); return res.end('{"error":"Unauthorized"}');
  }
  const tokenKey = hash(supplied);
  const now = Date.now();
  const window = heartbeatWindows.get(tokenKey);
  if (window && now - window.startedAt < 10000 && window.count >= 10) {
    res.writeHead(429, {'retry-after':'2'}); return res.end('Rate limit exceeded');
  }
  if (!window || now - window.startedAt >= 10000) heartbeatWindows.set(tokenKey,{startedAt:now,count:1});
  else window.count += 1;
  let size = 0; const chunks = [];
  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_BODY) { res.writeHead(413); res.end('Payload too large'); req.destroy(); }
    else chunks.push(chunk);
  });
  req.on('end', () => {
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const clean = sanitize(parsed);
      if (!clean) { res.writeHead(403, {'content-type':'application/json'}); return res.end('{"error":"Only validated DEMO payloads are accepted"}'); }
      latest = clean; lastHeartbeatAt = Date.now(); broadcast();
      res.writeHead(200, {'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({ok:true, receivedAt:lastHeartbeatAt, liveTradingEnabled:false}));
    } catch { res.writeHead(400); res.end('Invalid JSON'); }
  });
});
httpServer.listen(HTTP_PORT, HOST, () => console.log(`Apex MT5 local HTTP bridge listening on http://${HOST}:${HTTP_PORT}`));

const wsServer = new WebSocketServer({ host:HOST, port:WS_PORT, path:'/stream', maxPayload:4096, verifyClient:({origin}, done) => done(Boolean(origin && allowedOrigins.has(origin))) });
wsServer.on('connection', ws => {
  ws.apexAuthenticated = false;
  const authTimeout = setTimeout(() => ws.close(1008, 'Pairing timeout'), 5000);
  ws.once('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { ws.close(1008,'Invalid handshake'); return; }
    if (message?.type !== 'auth' || typeof message.token !== 'string' || !safeHashEqual(hash(message.token), pairHash)) {
      ws.close(1008,'Pairing rejected'); return;
    }
    clearTimeout(authTimeout);
    ws.apexAuthenticated = true; clients.add(ws);
    ws.send(JSON.stringify(publicSnapshot()));
    ws.on('close', () => clients.delete(ws));
  });
});
setInterval(() => {
  if (latest && Date.now()-lastHeartbeatAt > TTL) broadcast();
}, 1000).unref();
