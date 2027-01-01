# Apex Trader AI — Local MT5 Demo Bridge

This bridge runs on the same Windows PC as MetaTrader 5. It accepts DEMO-only heartbeats over loopback HTTP and streams validated snapshots to the signed-in Apex dashboard over loopback WebSocket. It never places, modifies, or closes orders.

## 1. Install

Install Node.js 20 LTS or newer. In PowerShell:

```powershell
cd local-mt5-bridge
npm install
Copy-Item .env.example .env
```

Generate two independent random tokens and their SHA-256 hashes:

```powershell
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$eaBytes = New-Object byte[] 32
$pairBytes = New-Object byte[] 32
$rng.GetBytes($eaBytes); $rng.GetBytes($pairBytes)
$ea = "apex-ea-" + ([BitConverter]::ToString($eaBytes) -replace '-','').ToLower()
$pair = "apex-browser-" + ([BitConverter]::ToString($pairBytes) -replace '-','').ToLower()
$sha = [Security.Cryptography.SHA256]::Create()
$eaHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($ea))) -replace '-',''
$pairHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($pair))) -replace '-',''
$eaHash = $eaHash.ToLower(); $pairHash = $pairHash.ToLower()
"EA token (paste into MT5 InpDashboardToken): $ea"
"Browser pairing token (paste into Apex Settings): $pair"
"EA_TOKEN_SHA256=$eaHash"
"WS_PAIR_TOKEN_SHA256=$pairHash"
```

Put only the two hash values into `.env`. Keep the plaintext EA token and browser pairing token private. Add your exact published Apex origin to `ALLOWED_ORIGINS` in `.env`, comma-separated.

Start the bridge:

```powershell
npm start
```

## 2. Configure the existing MT5 Brain EA

The repository does not contain the EA source file, so update these two existing EA inputs in MetaTrader 5's EA properties (or in the source and recompile):

- `InpDashboardEndpoint = "http://127.0.0.1:47820/heartbeat"`
- `InpDashboardToken = "<your EA token>"`

Keep `InpEnableDashboardFeed = true`. Keep `InpEnableDemoTrading = false`. In MT5 → Tools → Options → Expert Advisors, allow WebRequest for `http://127.0.0.1:47820`. Leave Algo Trading disabled.

The EA's existing JSON field names are preserved, including `login`, `server`, `brokerSymbol`, `pendingOrders`, `tradingEnabled`, account metrics, positions, symbols and M1/M5/M15/H1/H4 candles.

## 3. Pair the browser

Open Apex Trader AI in a standalone Chrome or Edge tab on the same PC as MT5. In Settings → MT5 Demo Bridge, paste the browser pairing token. The browser may ask permission to access the local network; allow it. The browser connects to `ws://127.0.0.1:47821/stream`.

The exact page origin must be present in `ALLOWED_ORIGINS`. Do not use wildcard origins.

## 4. Safety and limitations

- The bridge binds only to `127.0.0.1`; do not expose or port-forward these ports.
- Only payloads declaring `accountType: "DEMO"` and `tradingEnabled: false` are accepted.
- No broker passwords, Firebase credentials, API keys, or service-account files are used.
- Live data is available only in a browser on the same PC. The browser persists throttled user-scoped snapshots to Firestore using the signed-in Firebase client SDK.
- If the EA stops sending heartbeats for 15 seconds, the dashboard marks the feed disconnected and clears live candles.
- Never enable live or automated trading for this integration.
