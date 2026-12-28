# DEX Arbitrage Terminal

Scanner arbitrase antar-DEX untuk **token kecil**, berjalan sepenuhnya di sisi klien
(GitHub Pages, tanpa backend). Tujuannya memanfaatkan selisih harga antar-DEX dengan
syarat yang tidak bisa ditawar: **LP harus mencukupi secara riil, chain dan bridge
harus jelas statusnya, dan tidak ada kekeliruan label rute.**

Situs: https://mukminn.github.io/dex-arbitrage-terminal/

## Prinsip anti-keliru

- **LP riil sisi kuotasi, bukan angka tampil.** Angka `liquidity.usd` DexScreener
  menghitung sisi token pada harga tampil, sehingga pool dengan uang riil receh bisa
  terlihat ber-LP jutaan dolar (LP semu). Terminal ini menilai kecukupan LP dari
  `liquidity.usd − cadangan token × harga token`, hanya dari pool berkuotasi
  stable/major, dan menampilkan angka LP riil itu di setiap rute.
- **Bukan token gede.** Stablecoin, wrapped, LST, dan token mayor dikeluarkan;
  batas FDV maksimum (bawaan $300 juta, bisa diubah) ditegakkan saat pemindaian.
- **Kontrak persis, bukan simbol.** Simbol sama dengan alamat berbeda tidak pernah
  digabung; alamat kontrak selalu terlihat.
- **Tiga jenis rute dibedakan tegas:** (1) sesama chain antar-DEX, (2) beda chain
  yang butuh bridge tokennya — dukungan bridge token kecil tidak terverifikasi
  otomatis dan dilabeli apa adanya, (3) jual → bridge aset lain → beli lagi, yang
  dinyatakan bukan bridge token dan tidak disajikan sebagai peluang.
- **Verdict jujur.** LAYAK hanya bila bersih ≥1% sesudah fee 2 sisi, geseran harga
  dari LP riil, gas, dan bridge — serta modal ≤5% LP riil sisi jual. Bila tidak ada
  yang layak, halaman menyatakannya apa adanya.

## Fitur

- Kandidat live dari pool trending GeckoTerminal (Ethereum, Base, BNB Chain, Solana),
  harga semua pool kontrak yang sama dibandingkan via DexScreener.
- Tabel peluang: token + kontrak + FDV, beli/jual (DEX, chain, harga, LP riil),
  selisih kotor, total biaya, bersih % dan $, verdict LAYAK/TIPIS/TIDAK.
- Panel detail rute: rincian biaya, gerbang LP riil, pool yang dikeluarkan beserta
  alasannya, tautan pool.
- Pengaturan: modal, fee, gas, biaya bridge, LP riil minimum, FDV maksimum,
  volume dan transaksi 24 jam minimum. Filter chain/jenis rute, sortir, pencarian.
- Watchlist token via alamat kontrak (tersimpan di localStorage); label sama di
  chain berbeda membentuk rute beda chain.
- Daftar kandidat tanpa rute beserta alasannya, metodologi, dan checklist eksekusi.

**Scanner saja:** tidak ada connect wallet dan tidak ada eksekusi transaksi.

## Struktur

```
index.html          halaman terminal
assets/style.css    tema terminal gelap, responsif HP & desktop
assets/app.js       logika inti (ArbCore) + UI browser
scripts/verify.mjs  verifikasi logika scan terhadap data API nyata (Node)
```

Logika inti di `assets/app.js` dipakai bersama oleh browser dan script verifikasi,
sehingga yang teruji di Node persis yang berjalan di halaman.

## Verifikasi

```bash
node scripts/verify.mjs
```

Script ini memindai data live dan gagal bila ada aset ber-FDV di atas batas yang
tampil sebagai rute, token ber-LP semu yang dikenal berverdict LAYAK/TIPIS, atau
rute LAYAK yang melanggar gerbang LP riil terhadap modal.

## Menjalankan lokal

Situs statis murni — buka `index.html` lewat server statis apa pun, mis.
`npx serve .` atau `python3 -m http.server`.
