import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { doc, setDoc } from 'firebase/firestore';
import { auth, db } from '../lib/firebase.ts';
import type { MT5DemoBridgeStatus } from '../types/trading.ts';
import type { ActivePosition } from '../components/PositionsAndOrders.tsx';

type WirePayload = {
  accountType: 'DEMO'; tradingEnabled: false; dashboardSymbol: string; login?: string; server?: string;
  balance: number | null; equity: number | null; freeMargin: number | null; marginLevel: number | null;
  serverTime: string | null; symbols: Record<string,{bid:number;ask:number;spreadPoints:number;timestamp:number}>;
  positions: ActivePosition[]; pendingOrders: unknown[]; candles: MT5DemoBridgeStatus['eaReportedCandles'];
};
type WireMessage = { type:'snapshot'; connected:boolean; lastHeartbeatAt:number|null; payload:WirePayload|null; liveTradingEnabled:false };

const EMPTY_CANDLES: MT5DemoBridgeStatus['eaReportedCandles'] = {M1:[],M5:[],M15:[],H1:[],H4:[]};

export function useLocalMt5Bridge(params: {
  enabled: boolean;
  uid?: string;
  pairingToken: string;
  setMt5Status: Dispatch<SetStateAction<MT5DemoBridgeStatus>>;
}) {
  const {enabled,uid,pairingToken,setMt5Status} = params;
  const [connected,setConnected] = useState(false);
  const [message,setMessage] = useState('Local bridge not paired');
  const lastPersistAt = useRef(0);
  const lastCandleWriteAt = useRef(0);

  useEffect(() => {
    if (!enabled || !uid || pairingToken.trim().length < 20) {
      setConnected(false);
      const detail = !enabled ? 'Switch to MT5 Demo to connect the local bridge' : 'Enter the browser pairing token in Settings';
      setMessage(detail);
      if (enabled && uid) setMt5Status(prev => ({...prev,connected:false,status:'DISCONNECTED',
        eaReportedAccount:null,eaReportedPositions:[],eaReportedSymbols:{},eaReportedCandles:EMPTY_CANDLES,
        bridgeEndpoint:'http://127.0.0.1:47820/heartbeat',liveTradingEnabled:false,statusMessage:detail}));
      return;
    }
    let disposed = false;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let staleTimer: ReturnType<typeof setInterval> | undefined;
    let lastHeartbeat = 0;

    const disconnectStatus = (detail: string) => {
      if (disposed) return;
      setConnected(false); setMessage(detail);
      setMt5Status(prev => ({...prev,connected:false,status:prev.configured?'AWAITING_EA_HEARTBEAT':'DISCONNECTED',
        eaReportedAccount:null,eaReportedPositions:[],eaReportedSymbols:{},eaReportedCandles:EMPTY_CANDLES,
        statusMessage:detail,bridgeEndpoint:'http://127.0.0.1:47820/heartbeat',liveTradingEnabled:false}));
    };

    const connect = () => {
      if (disposed) return;
      try {
        socket = new WebSocket('ws://127.0.0.1:47821/stream');
      } catch { retry = setTimeout(connect,3000); return; }
      socket.onopen = () => socket?.send(JSON.stringify({type:'auth',token:pairingToken.trim()}));
      socket.onmessage = async event => {
        let wire: WireMessage;
        try { wire = JSON.parse(String(event.data)); } catch { return; }
        if (wire.type !== 'snapshot') return;
        if (!wire.connected || !wire.payload) {
          disconnectStatus('Local bridge is running, but no fresh MT5 Demo heartbeat has arrived.');
          return;
        }
        const p = wire.payload;
        lastHeartbeat = wire.lastHeartbeatAt || Date.now();
        setConnected(true); setMessage('Connected to local MT5 Demo EA. Live trading remains disabled.');
        const status: MT5DemoBridgeStatus = {
          configured:true,connected:true,status:'CONNECTED_DEMO',liveTradingEnabled:false,
          lastHeartbeatAt:lastHeartbeat,bridgeEndpoint:'http://127.0.0.1:47820/heartbeat',
          profile:{accountLabel:'Local MT5 Demo',brokerName:'MT5',brokerServer:p.server||'',demoAccountNumber:p.login||'',accountCurrency:'USD',leverage:100},
          eaReportedAccount:{balance:p.balance,equity:p.equity,freeMargin:p.freeMargin,marginLevel:p.marginLevel,
            openPositionsCount:p.positions.length,serverTime:p.serverTime},
          eaReportedPositions:p.positions,eaReportedSymbols:p.symbols,dashboardSymbol:p.dashboardSymbol,
          eaReportedCandles:p.candles,statusMessage:'Connected to local MT5 Demo EA. Live trading remains disabled.'
        };
        setMt5Status(status);

        const now = Date.now();
        if (auth.currentUser?.uid === uid && now-lastPersistAt.current >= 30000) {
          lastPersistAt.current = now;
          const stateRef = doc(db,'users',uid,'mt5Bridge','state');
          const positionsRef = doc(db,'users',uid,'mt5Bridge','positions');
          try {
            await Promise.all([
              setDoc(stateRef,{environment:'MT5_DEMO',accountType:'DEMO',liveTradingEnabled:false,
                dashboardSymbol:p.dashboardSymbol,login:p.login||'',server:p.server||'',
                balance:p.balance,equity:p.equity,freeMargin:p.freeMargin,marginLevel:p.marginLevel,
                symbols:p.symbols,lastHeartbeatAt:lastHeartbeat,updatedAt:Date.now()},{merge:true}),
              setDoc(positionsRef,{environment:'MT5_DEMO',accountType:'DEMO',liveTradingEnabled:false,
                positions:p.positions.slice(0,50),updatedAt:Date.now()},{merge:true})
            ]);
          } catch (error) { console.warn('MT5 snapshot persistence failed:',error); }
        }
        if (auth.currentUser?.uid === uid && now-lastCandleWriteAt.current >= 120000) {
          lastCandleWriteAt.current = now;
          try {
            await Promise.all((['M1','M5','M15','H1','H4'] as const).map(tf =>
              setDoc(doc(db,'users',uid,'mt5Candles',p.dashboardSymbol.replace(/[^A-Z0-9]/gi,'_')+'_'+tf),
                {environment:'MT5_DEMO',accountType:'DEMO',liveTradingEnabled:false,symbol:p.dashboardSymbol,
                 timeframe:tf,candles:p.candles[tf].slice(-200),updatedAt:Date.now()},{merge:true})
            ));
          } catch (error) { console.warn('MT5 candle persistence failed:',error); }
        }
      };
      socket.onerror = () => setMessage('Cannot reach local bridge. Check that the Windows bridge is running.');
      socket.onclose = event => {
        if (!disposed) {
          disconnectStatus(event.code===1008?'Local bridge rejected the pairing token or browser origin.':'Local bridge connection closed.');
          retry = setTimeout(connect,3000);
        }
      };
    };
    connect();
    staleTimer = setInterval(() => {
      if (lastHeartbeat && Date.now()-lastHeartbeat > 15000) disconnectStatus('MT5 heartbeat is stale (over 15 seconds).');
    },1000);
    return () => {
      disposed=true;
      if (retry) clearTimeout(retry);
      if (staleTimer) clearInterval(staleTimer);
      socket?.close();
    };
  },[enabled,uid,pairingToken,setMt5Status]);

  return {connected,message};
}
