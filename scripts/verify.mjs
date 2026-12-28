/* Verifikasi logika scan dengan data API nyata.
   Menjalankan ArbCore yang sama persis dengan yang dipakai halaman.
   Gagal (exit 1) bila: ada aset FDV di atas batas yang tampil sebagai rute,
   GROW LP-semu berverdict LAYAK/TIPIS, atau rute LAYAK melanggar gerbang LP riil. */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ArbCore = require('../assets/app.js');

const settings = { ...ArbCore.DEFAULT_SETTINGS };
const GROW = '0x1223334444A7466fBf985B14E1F4EdAf3883bCa6';
const watchlist = [
  { label: 'GROW', chain: 'ethereum', address: GROW },
  { label: 'GROW', chain: 'base', address: GROW },
];

const data = await ArbCore.scan(settings, watchlist, (u) => fetch(u));
console.log(`Kandidat dipindai : ${data.candidateCount}`);
console.log(`Rute terbentuk    : ${data.routes.length}`);
console.log(`Tanpa rute        : ${data.noRoute.length}`);
if (data.errors.length) console.log('Error sumber      :', data.errors.join(' · '));

const byVerdict = { LAYAK: 0, TIPIS: 0, TIDAK: 0 };
for (const r of data.routes) byVerdict[r.verdict]++;
console.log('Verdict           :', JSON.stringify(byVerdict));

for (const r of data.routes.slice(0, 10)) {
  console.log(
    `${r.verdict.padEnd(5)} ${r.symbol.padEnd(12)} ${r.routeType.padEnd(11)} ` +
    `${r.buy.dex}/${r.buy.chain} ${r.buy.priceUsd} -> ${r.sell.dex}/${r.sell.chain} ${r.sell.priceUsd} ` +
    `kotor ${r.grossPct.toFixed(2)}% bersih ${r.netPct.toFixed(2)}% ` +
    `LPriil beli $${Math.round(r.buy.lpRiilUsd)} jual $${Math.round(r.sell.lpRiilUsd)} FDV $${Math.round(r.fdvUsd || 0)}`
  );
}

let failed = false;
const fail = (msg) => { failed = true; console.error('GAGAL:', msg); };

for (const r of data.routes) {
  if (r.fdvUsd && r.fdvUsd > settings.maxFdvUsd) fail(`${r.symbol} FDV ${r.fdvUsd} di atas batas tampil sebagai rute`);
  if (ArbCore.EXCLUDED_SYMBOLS.has(String(r.symbol).toUpperCase())) fail(`${r.symbol} token mayor/stable/wrapped tampil sebagai rute`);
  if (ArbCore.isStockToken(r.symbol)) fail(`${r.symbol} saham tokenisasi tampil sebagai rute`);
  if (r.verdict === 'LAYAK' && r.grossPct > 5) fail(`${r.symbol} LAYAK padahal selisih kotor anomali ${r.grossPct}%`);
  if (r.address.toLowerCase() === GROW.toLowerCase() && r.verdict !== 'TIDAK') fail(`GROW LP semu berverdict ${r.verdict}`);
  if (r.verdict === 'LAYAK') {
    if (!(r.netPct >= 1)) fail(`${r.symbol} LAYAK tapi bersih ${r.netPct}%`);
    if (r.modalVsSellLpPct > 5) fail(`${r.symbol} LAYAK tapi modal ${r.modalVsSellLpPct}% LP riil sisi jual`);
    if (r.modalVsBuyLpPct > 10) fail(`${r.symbol} LAYAK tapi modal ${r.modalVsBuyLpPct}% LP riil sisi beli`);
    if (r.buy.lpRiilUsd < settings.minLpRiilUsd || r.sell.lpRiilUsd < settings.minLpRiilUsd) fail(`${r.symbol} LAYAK tapi LP riil di bawah minimum`);
  }
}
const growNoRoute = data.noRoute.filter((n) => n.address.toLowerCase() === GROW.toLowerCase());
console.log('GROW tanpa rute   :', growNoRoute.map((n) => `${n.chain}: ${n.reason}`).join(' | ') || '(membentuk rute TIDAK, lihat di atas)');

if (failed) process.exit(1);
console.log('VERIFIKASI LULUS');
