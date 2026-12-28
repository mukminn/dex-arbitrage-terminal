/* DEX Arbitrage Terminal — logika inti + UI.
   Logika inti (ArbCore) dipakai bersama oleh browser dan scripts/verify.mjs
   agar yang terverifikasi di Node persis yang berjalan di halaman.
   Scanner saja: tanpa connect wallet, tanpa eksekusi transaksi. */
'use strict';

/* ============================ LOGIKA INTI ============================ */

const ArbCore = (() => {
  const NETWORKS = [
    { gecko: 'eth', dex: 'ethereum', label: 'Ethereum' },
    { gecko: 'base', dex: 'base', label: 'Base' },
    { gecko: 'bsc', dex: 'bsc', label: 'BNB Chain' },
    { gecko: 'solana', dex: 'solana', label: 'Solana' },
  ];
  const CHAIN_LABEL = { ethereum: 'Ethereum', base: 'Base', bsc: 'BNB Chain', solana: 'Solana', arbitrum: 'Arbitrum', optimism: 'Optimism', polygon: 'Polygon' };

  /* Token mayor / stablecoin / wrapped / LST: tidak pernah jadi kandidat. */
  const EXCLUDED_SYMBOLS = new Set([
    'ETH', 'WETH', 'BTC', 'WBTC', 'CBBTC', 'BTCB', 'SOL', 'WSOL', 'BNB', 'WBNB',
    'USDC', 'USDT', 'DAI', 'USDBC', 'USDC.E', 'FDUSD', 'TUSD', 'USDD', 'USD1', 'USDE', 'PYUSD', 'FRAX', 'LUSD', 'GUSD', 'BUSD', 'USDX', 'SUSD',
    'STETH', 'WSTETH', 'CBETH', 'RETH', 'WEETH', 'EETH', 'EZETH', 'RSETH', 'MSOL', 'JITOSOL', 'BNSOL', 'STSOL',
    'MATIC', 'WMATIC', 'POL', 'AVAX', 'WAVAX', 'XRP', 'ADA', 'DOGE', 'TRX', 'LINK', 'UNI', 'AAVE', 'PEPE', 'SHIB',
    'WFRAX', 'WTAO', 'WSEI', 'WS', 'WFTM', 'WONE', 'WKLAY', 'WGLMR', 'WMOVR', 'WCRO', 'WOKT',
  ]);
  const EXCLUDED_NAME_RE = /\b(wrapped|bridged|liquid staking|staked ether|staked sol|usd coin|tether|dai stablecoin|tokenized|tokenised)\b/i;
  /* Saham tokenisasi (NVDAc, METAc, SPCXc, NVDAx, dsb): bukan token kecil biasa. */
  const STOCK_TICKERS = new Set(['NVDA', 'META', 'GOOGL', 'GOOG', 'AAPL', 'MSFT', 'AMZN', 'TSLA', 'SPCX', 'ANT', 'COIN', 'MSTR', 'AMD', 'NFLX', 'PLTR', 'CRCL', 'MU', 'HOOD', 'QQQ', 'SPY']);
  const isStockToken = (symbol) => {
    const s = String(symbol || '');
    const m = s.match(/^([A-Za-z]{2,5})[cx]$/);
    return !!m && STOCK_TICKERS.has(m[1].toUpperCase());
  };

  /* Sisi kuotasi yang uang riilnya bisa dipercaya untuk menilai LP. */
  const ALLOWED_QUOTES = new Set([
    'USDC', 'USDT', 'DAI', 'USDBC', 'USDC.E', 'FDUSD', 'TUSD', 'USD1', 'USDE', 'PYUSD', 'FRAX',
    'ETH', 'WETH', 'BNB', 'WBNB', 'SOL', 'WSOL', 'BTC', 'WBTC', 'CBBTC', 'BTCB',
    'MATIC', 'WMATIC', 'POL', 'AVAX', 'WAVAX',
  ]);

  const DEFAULT_SETTINGS = {
    modalUsd: 500, feePct: 0.3, gasUsd: 0.5, bridgeUsd: 3,
    minLpRiilUsd: 30000, maxFdvUsd: 300000000, minVol24Usd: 10000, minTxns24: 20,
  };

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const normAddr = (chain, addr) => (chain === 'solana' ? String(addr || '') : String(addr || '').toLowerCase());
  const isExcludedSymbol = (symbol, name) =>
    EXCLUDED_SYMBOLS.has(String(symbol || '').toUpperCase()) || EXCLUDED_NAME_RE.test(String(name || '')) || isStockToken(symbol);

  /* ---- Kandidat dari GeckoTerminal trending ---- */
  function parseGeckoCandidates(json, network, settings) {
    const included = new Map((json.included || []).map((i) => [i.id, i]));
    const out = [];
    for (const pool of json.data || []) {
      const a = pool.attributes || {};
      const baseRel = pool.relationships && pool.relationships.base_token && pool.relationships.base_token.data;
      if (!baseRel) continue;
      const address = baseRel.id.slice(network.gecko.length + 1);
      const tokenInc = included.get(baseRel.id);
      const symbol = tokenInc ? tokenInc.attributes.symbol : String(a.name || '').split('/')[0].trim();
      const name = tokenInc ? tokenInc.attributes.name : symbol;
      const fdv = num(a.fdv_usd);
      if (isExcludedSymbol(symbol, name)) continue;
      if (fdv > settings.maxFdvUsd) continue;              /* batas FDV ditegakkan di pemindaian */
      if (fdv > 0 && fdv < 50000) continue;                /* terlalu kecil: rawan pool palsu */
      out.push({
        chain: network.dex, address: normAddr(network.dex, address), symbol, name,
        fdvUsd: fdv || null, reserveUsd: num(a.reserve_in_usd),
        vol24Usd: num(a.volume_usd && a.volume_usd.h24), source: 'geckoterminal-trending',
      });
    }
    return out;
  }

  /* ---- Normalisasi pool DexScreener untuk satu kontrak ----
     LP RIIL sisi kuotasi = liquidity.usd − cadangan token × harga token.
     liquidity.usd total TIDAK dipakai menilai kecukupan LP karena ia
     menghitung sisi token pada harga tampil (sumber LP semu ala GROW). */
  function normalizePools(pairs, tokenAddress) {
    const pools = [];
    for (const p of pairs || []) {
      const base = p.baseToken || {}, quote = p.quoteToken || {};
      const addr = normAddr(p.chainId, tokenAddress);
      const tokenIsBase = normAddr(p.chainId, base.address) === addr;
      const tokenIsQuote = normAddr(p.chainId, quote.address) === addr;
      if (!tokenIsBase && !tokenIsQuote) continue;
      const priceUsdBase = num(p.priceUsd);
      const priceNative = num(p.priceNative);
      const tokenPriceUsd = tokenIsBase ? priceUsdBase : (priceNative > 0 ? priceUsdBase / priceNative : 0);
      if (!(tokenPriceUsd > 0)) continue;
      const liq = p.liquidity || {};
      const lpTotalUsd = num(liq.usd);
      const tokenReserve = tokenIsBase ? num(liq.base) : num(liq.quote);
      const lpRiilUsd = Math.max(0, Math.min(lpTotalUsd, lpTotalUsd - tokenReserve * tokenPriceUsd));
      const other = tokenIsBase ? quote : base;
      const tx = (p.txns && p.txns.h24) || {};
      pools.push({
        chain: p.chainId, dex: p.dexId, pairAddress: p.pairAddress,
        tokenAddress: addr,
        symbol: (tokenIsBase ? base : quote).symbol,
        name: (tokenIsBase ? base : quote).name,
        quoteSymbol: other.symbol,
        quoteAllowed: ALLOWED_QUOTES.has(String(other.symbol || '').toUpperCase()),
        priceUsd: tokenPriceUsd,
        lpTotalUsd, lpRiilUsd,
        lpRiilRatio: lpTotalUsd > 0 ? lpRiilUsd / lpTotalUsd : 0,
        fdvUsd: tokenIsBase ? (num(p.fdv) || null) : null,
        vol24Usd: num(p.volume && p.volume.h24),
        txns24: num(tx.buys) + num(tx.sells),
        url: p.url || null,
      });
    }
    return pools;
  }

  /* ---- Evaluasi satu grup pool (satu kontrak, boleh lintas chain utk rute bridge) ---- */
  function evaluateGroup(pools, settings, routeType) {
    const excludedPools = [];
    const allowed = pools.filter((p) => {
      if (!p.quoteAllowed) { excludedPools.push({ pool: p, reason: `kuotasi eksotik (${p.quoteSymbol})` }); return false; }
      return true;
    });
    if (!allowed.length) return { route: null, excludedPools, reason: 'tidak ada pool berkuotasi stable/major' };

    /* Harga acuan = pool dengan LP riil terbesar (uang riil terbanyak). */
    const ref = allowed.reduce((m, p) => (p.lpRiilUsd > m.lpRiilUsd ? p : m), allowed[0]);
    const fdvUsd = ref.fdvUsd || (pools.find((p) => p.fdvUsd) || {}).fdvUsd || null;
    if (fdvUsd && fdvUsd > settings.maxFdvUsd) {
      return { route: null, excludedPools, reason: `FDV $${Math.round(fdvUsd).toLocaleString('en-US')} di atas batas`, fdvUsd, refPool: ref };
    }

    const eligible = [];
    for (const p of allowed) {
      const dev = Math.abs(p.priceUsd / ref.priceUsd - 1);
      if (dev > 0.15) { excludedPools.push({ pool: p, reason: `harga menyimpang ${(dev * 100).toFixed(1)}% dari acuan` }); continue; }
      if (p.lpRiilRatio < 0.02) { excludedPools.push({ pool: p, reason: 'LP semu (sisi kuotasi riil <2% angka tampil)' }); continue; }
      if (p.lpRiilUsd < settings.minLpRiilUsd) { excludedPools.push({ pool: p, reason: `LP riil $${Math.round(p.lpRiilUsd).toLocaleString('en-US')} < minimum` }); continue; }
      if (p.vol24Usd < settings.minVol24Usd) { excludedPools.push({ pool: p, reason: 'volume 24j di bawah minimum' }); continue; }
      if (p.txns24 < settings.minTxns24) { excludedPools.push({ pool: p, reason: 'transaksi 24j di bawah minimum' }); continue; }
      eligible.push(p);
    }
    if (eligible.length < 2) {
      return { route: null, excludedPools, fdvUsd, refPool: ref, reason: eligible.length === 1 ? 'hanya 1 pool lolos gerbang LP/volume' : 'tidak ada pool lolos gerbang LP riil/volume' };
    }

    const buy = eligible.reduce((m, p) => (p.priceUsd < m.priceUsd ? p : m), eligible[0]);
    let sell = eligible.reduce((m, p) => (p.priceUsd > m.priceUsd ? p : m), eligible[0]);
    if (routeType === 'cross-chain' && sell.chain === buy.chain) {
      const alt = eligible.filter((p) => p.chain !== buy.chain).sort((x, y) => y.priceUsd - x.priceUsd)[0];
      if (!alt) return { route: null, excludedPools, fdvUsd, refPool: ref, reason: 'tidak ada pool layak di chain berbeda' };
      sell = alt;
    }
    if (buy.pairAddress === sell.pairAddress && buy.chain === sell.chain) {
      return { route: null, excludedPools, fdvUsd, refPool: ref, reason: 'pool beli dan jual sama' };
    }

    const modal = settings.modalUsd;
    const grossPct = (sell.priceUsd / buy.priceUsd - 1) * 100;
    /* Geseran harga constant-product: shortfall ≈ x/(LP riil + x) tiap sisi. */
    const impactBuyPct = (modal / (buy.lpRiilUsd + modal)) * 100;
    const sellValue = modal * (1 + grossPct / 100);
    const impactSellPct = (sellValue / (sell.lpRiilUsd + sellValue)) * 100;
    const feePctTotal = settings.feePct * 2;
    const fixedUsd = settings.gasUsd + (routeType === 'cross-chain' ? settings.bridgeUsd : 0);
    const fixedPct = modal > 0 ? (fixedUsd / modal) * 100 : 0;
    const costPct = feePctTotal + impactBuyPct + impactSellPct + fixedPct;
    const netPct = grossPct - costPct;
    const modalVsSellLpPct = sell.lpRiilUsd > 0 ? (modal / sell.lpRiilUsd) * 100 : Infinity;
    const modalVsBuyLpPct = buy.lpRiilUsd > 0 ? (modal / buy.lpRiilUsd) * 100 : Infinity;

    const reasons = [];
    let verdict;
    if (netPct >= 1 && modalVsSellLpPct <= 5 && modalVsBuyLpPct <= 10) verdict = 'LAYAK';
    else if (netPct > 0 && modalVsSellLpPct <= 10) verdict = 'TIPIS';
    else verdict = 'TIDAK';
    /* Selisih sangat besar di pool likuid biasanya harga basi / likuiditas
       terkonsentrasi di luar rentang, bukan peluang bersih. Turunkan verdict
       dan wajibkan verifikasi quote langsung, jangan klaim LAYAK. */
    if (grossPct > 5 && verdict === 'LAYAK') {
      verdict = 'TIPIS';
      reasons.push(`selisih kotor ${grossPct.toFixed(1)}% tidak wajar untuk pool likuid — kemungkinan harga basi/likuiditas terkonsentrasi, verifikasi quote langsung di DEX sebelum percaya`);
    }
    if (netPct <= 0) reasons.push('bersih negatif sesudah semua biaya');
    else if (netPct < 1) reasons.push('bersih di bawah ambang 1%');
    if (modalVsSellLpPct > 5) reasons.push(`modal ${modalVsSellLpPct.toFixed(1)}% dari LP riil sisi jual (maks 5% untuk LAYAK)`);
    if (routeType === 'cross-chain') reasons.push('dukungan bridge token ini belum terverifikasi otomatis');

    return {
      excludedPools, fdvUsd, refPool: ref,
      route: {
        routeType, symbol: buy.symbol, name: buy.name, fdvUsd,
        buy, sell, grossPct, netPct, netUsd: (modal * netPct) / 100,
        costs: { feePctTotal, impactBuyPct, impactSellPct, fixedUsd, fixedPct, totalPct: costPct },
        modalVsSellLpPct, modalVsBuyLpPct, verdict, reasons,
        poolCount: eligible.length,
      },
    };
  }

  /* ---- Pemindaian penuh (fetch injectable agar bisa diuji di Node) ---- */
  async function scan(settings, watchlist, fetchFn) {
    const errors = [];
    const candidates = [];
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    let fallbackCache = null;
    async function dexFallback(network) {
      /* Jalur cadangan terbukti CORS-terbuka bila GeckoTerminal rate-limit. */
      if (!fallbackCache) {
        fallbackCache = [];
        for (const u of ['https://api.dexscreener.com/token-profiles/latest/v1', 'https://api.dexscreener.com/token-boosts/top/v1']) {
          try { const r = await fetchFn(u); if (r.ok) fallbackCache.push(...(await r.json())); } catch (e) { /* dicatat pemanggil */ }
        }
      }
      return fallbackCache
        .filter((x) => x.chainId === network.dex && x.tokenAddress)
        .slice(0, 11)
        .map((x) => ({
          chain: network.dex, address: normAddr(network.dex, x.tokenAddress),
          symbol: x.tokenAddress.slice(0, 6) + '…', name: '', fdvUsd: null,
          reserveUsd: 0, vol24Usd: 0, source: 'dexscreener-fallback',
        }));
    }
    for (const network of NETWORKS) {
      const url = `https://api.geckoterminal.com/api/v2/networks/${network.gecko}/trending_pools?include=base_token&page=1`;
      try {
        let r = await fetchFn(url);
        if (r.status === 429) { await sleep(3000); r = await fetchFn(url); }
        if (!r.ok) throw new Error(`GeckoTerminal ${network.label} HTTP ${r.status}`);
        candidates.push(...parseGeckoCandidates(await r.json(), network, settings));
      } catch (e) {
        const fb = await dexFallback(network);
        candidates.push(...fb);
        errors.push(`${e.message || e} — memakai ${fb.length} kandidat cadangan DexScreener untuk ${network.label}`);
      }
      await sleep(500); /* hormati rate limit GeckoTerminal */
    }
    /* Dedup kontrak+chain, ambil teratas per chain agar seimbang. */
    const seen = new Map();
    for (const c of candidates) {
      const k = `${c.chain}:${c.address}`;
      if (!seen.has(k) || c.reserveUsd > seen.get(k).reserveUsd) seen.set(k, c);
    }
    const perChain = {};
    const picked = [...seen.values()].sort((a, b) => b.reserveUsd - a.reserveUsd).filter((c) => {
      perChain[c.chain] = (perChain[c.chain] || 0) + 1;
      return perChain[c.chain] <= 11;
    });
    for (const w of watchlist || []) {
      picked.push({ chain: w.chain, address: normAddr(w.chain, w.address), symbol: w.label, name: w.label, fdvUsd: null, reserveUsd: 0, vol24Usd: 0, source: 'watchlist', label: w.label });
    }

    /* Ambil pool DexScreener per kontrak (konkurensi terbatas). */
    const assets = [];
    let idx = 0;
    async function worker() {
      while (idx < picked.length) {
        const cand = picked[idx++];
        try {
          const r = await fetchFn(`https://api.dexscreener.com/latest/dex/tokens/${cand.address}`);
          if (!r.ok) throw new Error(`DexScreener HTTP ${r.status}`);
          const json = await r.json();
          assets.push({ candidate: cand, pools: normalizePools(json.pairs, cand.address) });
        } catch (e) { errors.push(`${cand.symbol}: ${e.message || e}`); }
      }
    }
    await Promise.all(Array.from({ length: 5 }, worker));

    const routes = [], noRoute = [];
    const crossGroups = new Map(); /* alamat sama lintas chain / label watchlist sama */
    for (const { candidate, pools } of assets) {
      if (pools.length && candidate.source === 'dexscreener-fallback') {
        candidate.symbol = pools[0].symbol; candidate.name = pools[0].name;
      }
      if (isExcludedSymbol(candidate.symbol, candidate.name)) {
        noRoute.push({ symbol: candidate.symbol, address: candidate.address, chain: candidate.chain, fdvUsd: candidate.fdvUsd, reason: 'token mayor/stable/wrapped/LST/saham tokenisasi — dikeluarkan', excludedPools: [], source: candidate.source });
        continue;
      }
      const byChain = new Map();
      for (const p of pools) {
        if (!byChain.has(p.chain)) byChain.set(p.chain, []);
        byChain.get(p.chain).push(p);
      }
      let madeRoute = false;
      for (const [chain, chainPools] of byChain) {
        const ev = evaluateGroup(chainPools, settings, 'same-chain');
        if (ev.route) { routes.push({ ...ev.route, address: candidate.address, label: candidate.label || null, excludedPools: ev.excludedPools }); madeRoute = true; }
        else if (chain === candidate.chain) {
          noRoute.push({ symbol: candidate.symbol, address: candidate.address, chain, fdvUsd: ev.fdvUsd || candidate.fdvUsd, reason: ev.reason, excludedPools: ev.excludedPools, source: candidate.source });
        }
      }
      const key = candidate.label ? `label:${candidate.label.toLowerCase()}` : `addr:${candidate.address}`;
      if (!crossGroups.has(key)) crossGroups.set(key, { candidate, pools: [] });
      crossGroups.get(key).pools.push(...pools);
      if (!pools.length && !madeRoute) {
        noRoute.push({ symbol: candidate.symbol, address: candidate.address, chain: candidate.chain, fdvUsd: candidate.fdvUsd, reason: 'tidak ada pool di DexScreener', excludedPools: [], source: candidate.source });
      }
    }
    for (const { candidate, pools } of crossGroups.values()) {
      const chains = new Set(pools.map((p) => p.chain));
      if (chains.size < 2) continue;
      const ev = evaluateGroup(pools, settings, 'cross-chain');
      if (ev.route) routes.push({ ...ev.route, address: candidate.address, label: candidate.label || null, excludedPools: ev.excludedPools });
    }

    routes.sort((a, b) => b.netPct - a.netPct);
    return { asOf: new Date().toISOString(), candidateCount: picked.length, routes, noRoute, errors };
  }

  return { NETWORKS, CHAIN_LABEL, EXCLUDED_SYMBOLS, ALLOWED_QUOTES, DEFAULT_SETTINGS, parseGeckoCandidates, normalizePools, evaluateGroup, scan, isExcludedSymbol, isStockToken, normAddr };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ArbCore;

/* ============================ UI BROWSER ============================ */
if (typeof document !== 'undefined') {
  const $ = (s) => document.querySelector(s);
  const state = {
    settings: { ...ArbCore.DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('arb-settings') || '{}') },
    watchlist: JSON.parse(localStorage.getItem('arb-watchlist') || '[]'),
    data: null, selected: 0, scanning: false,
  };

  const fmtUsd = (v, d = 0) => v == null || !isFinite(v) ? '—' : '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtPct = (v, d = 2) => (v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + v.toFixed(d) + '%');
  const fmtPrice = (v) => !v ? '—' : v >= 1 ? '$' + v.toFixed(4) : v >= 0.01 ? '$' + v.toFixed(5) : '$' + v.toPrecision(3);
  const shortAddr = (a) => !a ? '—' : a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const chainLabel = (c) => ArbCore.CHAIN_LABEL[c] || c;

  function bindSettings() {
    const fields = { modalUsd: '#set-modal', feePct: '#set-fee', gasUsd: '#set-gas', bridgeUsd: '#set-bridge', minLpRiilUsd: '#set-minlp', maxFdvUsd: '#set-maxfdv', minVol24Usd: '#set-minvol', minTxns24: '#set-mintx' };
    for (const [key, sel] of Object.entries(fields)) {
      const el = $(sel); el.value = state.settings[key];
      el.addEventListener('change', () => {
        const v = Number(el.value);
        if (Number.isFinite(v) && v >= 0) { state.settings[key] = v; localStorage.setItem('arb-settings', JSON.stringify(state.settings)); runScan(); }
      });
    }
  }

  function verdictClass(v) { return v === 'LAYAK' ? 'v-layak' : v === 'TIPIS' ? 'v-tipis' : 'v-tidak'; }

  function poolCell(p, side) {
    return `<div class="pool">
      <div class="pool-top"><span class="side ${side}">${side === 'buy' ? 'BELI' : 'JUAL'}</span>
      <span class="dex">${esc(p.dex)}</span><span class="chain">${esc(chainLabel(p.chain))}</span></div>
      <div class="pool-price num">${fmtPrice(p.priceUsd)}</div>
      <div class="pool-meta num">LP riil ${fmtUsd(p.lpRiilUsd)} · vol ${fmtUsd(p.vol24Usd)}</div>
    </div>`;
  }

  function filteredRoutes() {
    if (!state.data) return [];
    let list = state.data.routes.map((r, i) => ({ r, i }));
    const chain = $('#filter-chain').value;
    const type = $('#filter-type').value;
    const onlyGood = $('#filter-good').checked;
    const q = $('#filter-search').value.trim().toLowerCase();
    if (chain !== 'all') list = list.filter(({ r }) => r.buy.chain === chain || r.sell.chain === chain);
    if (type !== 'all') list = list.filter(({ r }) => r.routeType === type);
    if (onlyGood) list = list.filter(({ r }) => r.verdict !== 'TIDAK');
    if (q) list = list.filter(({ r }) => r.symbol.toLowerCase().includes(q) || r.address.toLowerCase().includes(q));
    const sort = $('#filter-sort').value;
    const key = { net: (r) => r.netPct, gross: (r) => r.grossPct, lp: (r) => Math.min(r.buy.lpRiilUsd, r.sell.lpRiilUsd), vol: (r) => r.buy.vol24Usd + r.sell.vol24Usd }[sort];
    list.sort((a, b) => key(b.r) - key(a.r));
    return list;
  }

  function render() {
    const d = state.data;
    if (!d) return;
    const layak = d.routes.filter((r) => r.verdict === 'LAYAK').length;
    const tipis = d.routes.filter((r) => r.verdict === 'TIPIS').length;
    const best = d.routes[0];
    $('#kpi-candidates').textContent = d.candidateCount;
    $('#kpi-routes').textContent = d.routes.length;
    $('#kpi-layak').textContent = layak;
    $('#kpi-tipis').textContent = tipis;
    $('#kpi-best').textContent = best ? `${best.symbol} ${fmtPct(best.netPct)}` : '—';
    $('#kpi-best').className = 'kpi-value num ' + (best && best.netPct > 0 ? 'pos' : 'neg');
    $('#scan-time').textContent = new Date(d.asOf).toLocaleString('id-ID', { hour12: false }) + ' WIB';
    const errBox = $('#errors');
    if (d.errors.length) { errBox.hidden = false; errBox.textContent = 'Sebagian sumber gagal: ' + d.errors.slice(0, 4).join(' · '); }
    else errBox.hidden = true;

    const list = filteredRoutes();
    const tbody = $('#routes-body');
    if (!list.length) {
      tbody.innerHTML = `<div class="empty">Tidak ada rute yang cocok dengan filter. ${layak === 0 ? 'Saat ini memang tidak ada rute LAYAK — selisih harga kalah oleh biaya atau LP riil tidak mencukupi.' : ''}</div>`;
    } else {
      tbody.innerHTML = list.map(({ r, i }) => `
      <article class="route ${i === state.selected ? 'selected' : ''}" data-idx="${i}" tabindex="0" role="button" aria-label="Detail rute ${esc(r.symbol)}">
        <div class="c-token">
          <div class="token-sym">${esc(r.symbol)} <span class="route-type ${r.routeType}">${r.routeType === 'same-chain' ? 'SESAMA CHAIN' : 'BEDA CHAIN · BRIDGE BELUM TERVERIFIKASI'}</span></div>
          <div class="token-addr num" title="${esc(r.address)}">${shortAddr(r.address)}</div>
          <div class="token-fdv num">FDV ${fmtUsd(r.fdvUsd)}</div>
        </div>
        ${poolCell(r.buy, 'buy')}
        <div class="arrow" aria-hidden="true">→</div>
        ${poolCell(r.sell, 'sell')}
        <div class="c-num"><span class="lbl">Kotor</span><span class="num">${fmtPct(r.grossPct)}</span></div>
        <div class="c-num"><span class="lbl">Biaya</span><span class="num neg">−${r.costs.totalPct.toFixed(2)}%</span></div>
        <div class="c-num c-net"><span class="lbl">Bersih</span><span class="num ${r.netPct > 0 ? 'pos' : 'neg'}">${fmtPct(r.netPct)}</span><span class="num sub">${fmtUsd(r.netUsd, 2)}</span></div>
        <div class="c-verdict"><span class="verdict ${verdictClass(r.verdict)}">${r.verdict}</span></div>
      </article>`).join('');
      tbody.querySelectorAll('.route').forEach((el) => {
        const pick = () => { state.selected = Number(el.dataset.idx); render(); };
        el.addEventListener('click', pick);
        el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      });
    }
    renderDetail();
    renderNoRoute();
    renderWatchlist();
  }

  function renderDetail() {
    const r = state.data && state.data.routes[state.selected];
    const box = $('#detail');
    if (!r) { box.innerHTML = '<div class="empty">Pilih rute untuk melihat rincian biaya dan gerbang keamanannya.</div>'; return; }
    const s = state.settings;
    const row = (k, v, cls = '') => `<div class="d-row"><span>${k}</span><span class="num ${cls}">${v}</span></div>`;
    box.innerHTML = `
      <div class="detail-head">
        <div><div class="detail-sym">${esc(r.symbol)} <span class="muted">${esc(r.name || '')}</span></div>
        <div class="token-addr num break">${esc(r.address)}</div></div>
        <span class="verdict ${verdictClass(r.verdict)}">${r.verdict}</span>
      </div>
      <div class="detail-route num">${esc(r.buy.dex)} (${esc(chainLabel(r.buy.chain))}) ${fmtPrice(r.buy.priceUsd)} → ${esc(r.sell.dex)} (${esc(chainLabel(r.sell.chain))}) ${fmtPrice(r.sell.priceUsd)}</div>
      ${r.routeType === 'cross-chain' ? '<div class="warn">Rute beda chain: token harus di-bridge. Dukungan bridge untuk token ini TIDAK terverifikasi otomatis — periksa manual sebelum apa pun. Jual → bridge aset lain → beli lagi bukan bridge token dan bukan arbitrase murni.</div>' : ''}
      <h4>Rincian hasil (modal ${fmtUsd(s.modalUsd)})</h4>
      ${row('Selisih kotor', fmtPct(r.grossPct))}
      ${row(`Fee DEX 2 sisi (${s.feePct}% × 2)`, '−' + r.costs.feePctTotal.toFixed(2) + '%', 'neg')}
      ${row('Geseran harga sisi beli (dari LP riil)', '−' + r.costs.impactBuyPct.toFixed(2) + '%', 'neg')}
      ${row('Geseran harga sisi jual (dari LP riil)', '−' + r.costs.impactSellPct.toFixed(2) + '%', 'neg')}
      ${row(`Gas${r.routeType === 'cross-chain' ? ' + bridge' : ''} (${fmtUsd(r.costs.fixedUsd, 2)})`, '−' + r.costs.fixedPct.toFixed(2) + '%', 'neg')}
      ${row('<strong>Bersih</strong>', `<strong>${fmtPct(r.netPct)} · ${fmtUsd(r.netUsd, 2)}</strong>`, r.netPct > 0 ? 'pos' : 'neg')}
      <h4>Gerbang LP riil</h4>
      ${row('LP riil sisi beli', fmtUsd(r.buy.lpRiilUsd) + ` (tampil ${fmtUsd(r.buy.lpTotalUsd)})`)}
      ${row('LP riil sisi jual', fmtUsd(r.sell.lpRiilUsd) + ` (tampil ${fmtUsd(r.sell.lpTotalUsd)})`)}
      ${row('Modal vs LP riil sisi jual', r.modalVsSellLpPct.toFixed(2) + '% (maks 5% LAYAK)')}
      ${row('Modal vs LP riil sisi beli', r.modalVsBuyLpPct.toFixed(2) + '% (maks 10% LAYAK)')}
      ${row('Volume 24j beli / jual', fmtUsd(r.buy.vol24Usd) + ' / ' + fmtUsd(r.sell.vol24Usd))}
      ${row('Transaksi 24j beli / jual', r.buy.txns24 + ' / ' + r.sell.txns24)}
      ${r.reasons.length ? `<h4>Catatan verdict</h4><ul class="reasons">${r.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${r.excludedPools && r.excludedPools.length ? `<h4>Pool dikeluarkan (${r.excludedPools.length})</h4><ul class="reasons">${r.excludedPools.slice(0, 8).map((x) => `<li>${esc(x.pool.dex)}/${esc(chainLabel(x.pool.chain))} ${esc(r.symbol)}/${esc(x.pool.quoteSymbol)} — ${esc(x.reason)}</li>`).join('')}</ul>` : ''}
      <div class="detail-links">
        ${r.buy.url ? `<a href="${esc(r.buy.url)}" target="_blank" rel="noopener">Pool beli di DexScreener</a>` : ''}
        ${r.sell.url ? `<a href="${esc(r.sell.url)}" target="_blank" rel="noopener">Pool jual di DexScreener</a>` : ''}
      </div>`;
  }

  function renderNoRoute() {
    const list = state.data ? state.data.noRoute : [];
    $('#noroute-count').textContent = list.length;
    $('#noroute-body').innerHTML = list.length
      ? list.map((n) => `<div class="nr-row"><span class="nr-sym">${esc(n.symbol)}</span><span class="chain">${esc(chainLabel(n.chain))}</span><span class="num muted">${shortAddr(n.address)}</span><span class="num muted">FDV ${fmtUsd(n.fdvUsd)}</span><span class="nr-reason">${esc(n.reason)}</span></div>`).join('')
      : '<div class="empty">Semua kandidat menghasilkan rute.</div>';
  }

  function renderWatchlist() {
    const box = $('#watchlist-body');
    box.innerHTML = state.watchlist.length
      ? state.watchlist.map((w, i) => `<div class="nr-row"><span class="nr-sym">${esc(w.label)}</span><span class="chain">${esc(chainLabel(w.chain))}</span><span class="num muted break">${esc(w.address)}</span><button class="btn btn-small" data-del="${i}">Hapus</button></div>`).join('')
      : '<div class="empty">Watchlist kosong. Tambahkan token via alamat kontrak persis; label sama di chain berbeda membentuk rute beda chain.</div>';
    box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => {
      state.watchlist.splice(Number(b.dataset.del), 1);
      localStorage.setItem('arb-watchlist', JSON.stringify(state.watchlist));
      runScan();
    }));
  }

  async function runScan() {
    if (state.scanning) return;
    state.scanning = true;
    const btn = $('#btn-scan'); btn.disabled = true; btn.textContent = 'Memindai…';
    $('#status-dot').className = 'dot dot-scan';
    try {
      state.data = await ArbCore.scan(state.settings, state.watchlist, (u) => fetch(u));
      state.selected = 0;
      $('#status-dot').className = 'dot dot-ok';
      render();
    } catch (e) {
      $('#status-dot').className = 'dot dot-err';
      const errBox = $('#errors'); errBox.hidden = false;
      errBox.textContent = 'Pemindaian gagal: ' + (e.message || e) + '. Data lama tidak ditampilkan sebagai data baru.';
    } finally {
      state.scanning = false; btn.disabled = false; btn.textContent = 'Pindai ulang';
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindSettings();
    ['#filter-chain', '#filter-type', '#filter-sort', '#filter-good', '#filter-search'].forEach((sel) => {
      $(sel).addEventListener('input', render);
    });
    $('#btn-scan').addEventListener('click', runScan);
    let timer = null;
    $('#auto-refresh').addEventListener('change', (e) => {
      clearInterval(timer);
      if (e.target.checked) timer = setInterval(runScan, 60000);
    });
    $('#watch-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const label = $('#watch-label').value.trim();
      const chain = $('#watch-chain').value;
      const address = $('#watch-address').value.trim();
      if (!label || !address) return;
      state.watchlist.push({ label, chain, address });
      localStorage.setItem('arb-watchlist', JSON.stringify(state.watchlist));
      e.target.reset();
      runScan();
    });
    renderWatchlist();
    runScan();
  });
}
