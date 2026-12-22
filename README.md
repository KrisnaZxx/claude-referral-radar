# Claude Referral Radar

Bot Node.js untuk mengumpulkan link referral/gift Claude 7 hari (`https://claude.ai/referral/<kode>`) dari sumber publik, memvalidasinya lewat API resmi, lalu mengirim kode yang valid ke grup Telegram.

Sistem **tidak** menebak, menggenerasi, atau mengenumerasi kode. Kandidat hanya berasal dari input manual dan URL publik di `data/sources.txt`.

## Cara kerja

1. Scrape kandidat dari `data/sources.txt` dan `data/codes.txt`.
2. Validasi ke `https://claude.ai/api/referral/code/<kode>`.
3. Kirim ke Telegram hanya jika `is_valid: true` dengan campaign guest pass (bukan `claude_invite_contest`), sekali saja.
4. Scan otomatis tiap 15 menit di mode `bot`; kode invalid dicek ulang setelah 6 jam.

Jika akses langsung kena Cloudflare 403, validasi lewat fallback `r.jina.ai` (`MIN_CHECK_INTERVAL_MS=4000`, maks. 60 cek per scan).

## Menjalankan

Butuh Node.js 20+ dan `curl`.

```powershell
Copy-Item .env.example .env   # isi TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID

npm test                      # 45 test
node src/cli.js scan --dry-run
node src/cli.js scan          # scan sekali + kirim ke Telegram
node src/cli.js bot           # bot Telegram + auto-scan
node src/cli.js watch         # scan berkala tanpa bot
```

Perintah bot: `/scan`, `/check <kode|link>`, `/status`, `/help`.

## Konfigurasi penting

| Variabel | Default | Produksi |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | — | wajib |
| `TELEGRAM_CHAT_ID` | — | `-100...` grup |
| `MIN_CHECK_INTERVAL_MS` | `3000` | `4000` |
| `MAX_CHECKS_PER_RUN` | `100` | `60` |
| `SCAN_INTERVAL_MINUTES` | `30` | `15` |
| `RECHECK_AFTER_MINUTES` | `360` | `360` |
| `READER_FALLBACK` | `true` | `true` |

Daftar lengkap ada di `.env.example`.

## Sumber publik

Sumber aktif ada di `data/sources.txt` (32 URL), urut dari paling segar:

- Direktori guest pass publik
- X/Twitter via Yahoo! JAPAN Realtime Search (terbaru + arsip lewat endpoint pagination publik)
- Bluesky `searchPosts` (berbagai query, `latest` dan `top`)
- Hacker News (Algolia), GitHub search, Lemmy, RSS NodeLoc, Linux.do via pembaca publik

Urutan penting: arsip X (`start=40`–`160`) diletakkan paling bawah agar kandidat segar dicek lebih dulu.

## Struktur

```text
src/
  cli.js              entry point: scan, watch, check, bot
  config.js           parsing .env/env
  http.js             wrapper curl
  extract.js          ekstraksi & normalisasi kode/link
  candidates.js       baca file kandidat & sumber
  scraper.js          ambil sumber publik & ekstrak kode (min. 8 karakter)
  validator.js        panggil API Claude + klasifikasi + retry
  validation-fetch.js fallback pembaca saat 403
  telegram.js         klien Bot API
  state.js            state JSON + aturan recheck
  lock.js             lock scan
  scan.js             orkestrasi satu scan
  bot.js              handler bot + auto-scan
data/
  codes.txt           kode/link manual
  sources.txt         daftar URL sumber publik
test/                 unit & integration test
```

## Deploy VPS (systemd)

```ini
[Unit]
Description=Claude Referral Radar Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/claude-referral-radar
ExecStart=/usr/local/bin/node src/cli.js bot
Restart=always
RestartSec=10
Environment=NODE_ENV=production
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

`.env` dan `data/state.json` tidak ikut Git. Log: `journalctl -u claude-referral-radar -f`.

## Catatan

Gunakan hanya link yang dibagikan publik. Jangan menurunkan interval secara ekstrem, jangan menambah brute-force, dan jangan menambah sumber yang butuh login atau melanggar aturan situs.
