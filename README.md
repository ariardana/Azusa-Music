<p align="center"><img src="public/logo.svg" width="96" height="96" alt="Azusa Music logo" /></p>

# Azusa Music

**Pemutar musik web gratis**, katalog [YouTube Music](https://music.youtube.com), dengan akun Azusa sendiri.

- **Website:** [azusa-music.vercel.app](https://azusa-music.vercel.app)
- **Repo:** [github.com/ariardana/Azusa-Music](https://github.com/ariardana/Azusa-Music)
- **Fork dari:** [ramax100/YT-Music-Mod](https://github.com/ramax100/YT-Music-Mod)

Project ini **gratis** dan **bebas dipakai**. Fork, ubah, deploy sendiri, atau bagikan — silakan.

---

## Tentang

Azusa Music adalah pemutar musik di browser. Masuk dengan akun Azusa (email + password atau Google), lalu cari lagu, buka album dan artis, buat playlist, lihat lirik, dan atur antrian.

Library (favorit, playlist, riwayat, statistik) tersimpan di akun Azusa kamu (Supabase, Row Level Security) dan sinkron antar perangkat; rekomendasi personal dibangun dari favorit dan riwayat dengarmu. Audio diputar lewat pemutar resmi YouTube.

Tidak berafiliasi dengan YouTube atau Google.

---

## Cara memakai website

1. Buka **[azusa-music.vercel.app](https://azusa-music.vercel.app)**
2. Cari lagu, atau pilih dari Home / Charts / Browse all
3. Lagu pertama langsung play. Kalau klik lagu lain, Now Playing menampilkan lagu baru — tekan **Play** untuk mengganti putaran
4. Ikon hati = favorit. **Playlist** = simpan ke folder. Di halaman album/artis, **Save** masuk tab Saved
5. Pindah HP? Library → **Backup**, di perangkat baru **Restore**

### Desktop / PC

Di laptop atau komputer, Azusa Music langsung siap. Buka situsnya, pilih lagu, dan putar — tidak perlu pengaturan tambahan.

### Putar di latar belakang (Android)

Musik tetap jalan saat layar terkunci atau pindah aplikasi, **tanpa mode desktop**.

Buka situs Azusa Music di **[Brave Browser](https://play.google.com/store/apps/details?id=com.brave.browser)** — putar lagu, lalu keluar dari tab atau kunci HP. Audio tetap berlanjut.

Di Chrome, aktifkan **⋮ → Situs desktop** jika ingin hasil serupa.

---

## Fitur

### Home
- Sapaan sesuai waktu dan tanggal
- Recently played
- Mix for you — rekomendasi dari favorit & riwayat
- Liked songs, playlist kamu, item Saved
- Rak YouTube Music
- Carousel geser; di desktop ada panah

### Akun Azusa & rekomendasi personal
Azusa wajib login: daftar/masuk pakai **email + password** atau **Google**. Playlist, favorit, riwayat, item Saved, dan pengaturan (bahasa/tema/aksen) tersimpan di database Azusa (Supabase Postgres dengan Row Level Security — tiap user hanya bisa mengakses datanya sendiri) dan sinkron antar perangkat. Data lokal lama di browser otomatis diunggah ke akun pas pertama login, sekali saja.

Rak personal Beranda — **Mix buat kamu**, **Karena kamu dengar X**, Terakhir diputar, Lagu favorit — dibangun dari favorit dan riwayat akunmu sendiri.

### Search
- Saran otomatis saat mengetik
- Filter: All, Songs, Videos, Albums, Artists, Playlists
- Top result sebagai kartu besar
- Hasil dikelompokkan (lagu, album, artis, playlist)
- Riwayat pencarian
- Browse all — mood & genre

### Charts
- Tangga lagu, playlist genre, artis teratas

### Library
Tersimpan di akun Azusa kamu, sinkron antar perangkat.

| Tab | Isi |
| --- | --- |
| Playlists | Playlist buatanmu + kartu Liked Songs |
| Favorites | Lagu yang di-heart, Play all / Shuffle |
| Saved | Album, playlist, artis yang di-Save |
| History | Yang baru diputar |
| Stats | Total putar, menit, top artis, lagu terbanyak |

- New playlist
- Import dari link YouTube Music (playlist, album, artis, lagu)
- Backup / Restore file JSON
- Rename, hapus, urutkan lagu (panah atau drag di desktop)

### Player
- Streaming YouTube IFrame (audio YouTube Music)
- Quality di menu ⋮ — bisa dinaikkan ke YouTube max
- Preview lagu lain tanpa memutus yang sedang play
- Shuffle & Repeat (mati / semua / satu)
- Kecepatan 0.5×–2×
- Antrian: Your queue dulu, lalu radio. Tersimpan saat refresh
- Play next / Add to queue
- Related: lagu, album, playlist, artis
- Lirik sinkron — tap baris untuk loncat
- Share (menu HP atau salin tautan)
- Download MP3
- SponsorBlock — skip intro/sponsor (bisa dimatikan)
- Sleep timer
- Widget mengambang + Picture-in-Picture
- Mode gelap / terang
- Bahasa Indonesia / English dan 6 pilihan warna tema (tombol Pengaturan di atas)
- Nama artis bisa diklik ke halaman artis

### Pintasan keyboard

| Tombol | Aksi |
| --- | --- |
| `Space` | Play / Pause |
| `Shift` + `→` | Berikutnya |
| `Shift` + `←` | Sebelumnya |
| `Esc` | Tutup Now Playing |
| `L` | Ganti tema |
| `P` | Widget |

---

## Menjalankan di komputer sendiri

Perlu [Node.js](https://nodejs.org) 18+ (disarankan 20).

```bash
git clone https://github.com/ariardana/Azusa-Music.git
cd Azusa-Music
npm install
npm start
```

Buka **http://localhost:3000**

---

## Deploy ke Vercel

```bash
npm i -g vercel
cd Azusa-Music
vercel login
vercel --prod
```

Atau di dashboard Vercel: **Import Git Repository** → pilih `ariardana/Azusa-Music` → Deploy.

---

## Isi repo

```
Azusa-Music/
├── public/           # website (HTML, CSS, JS, logo)
├── server.js         # API: YouTube Music, lirik, download
├── api/index.js      # entry Vercel
├── vercel.json
├── package.json
└── README.md
```

---

## Lisensi

**Gratis. Bebas dipakai.**

Jalankan, bagikan, ubah, dan deploy ulang sesukamu. Tidak ada biaya.

---

**[GitHub](https://github.com/ariardana/Azusa-Music)** · Fork dari [ramax100/YT-Music-Mod](https://github.com/ramax100/YT-Music-Mod)
