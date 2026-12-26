<p align="center"><img src="public/logo.svg" width="96" height="96" alt="Azusa Music logo" /></p>

# Azusa Music

**Pemutar musik web gratis** bergaya Spotify, katalog [YouTube Music](https://music.youtube.com). Tanpa akun.

- **Website:** [azusa-music.vercel.app](https://azusa-music.vercel.app)
- **Repo:** [github.com/ariardana/Azusa-Music](https://github.com/ariardana/Azusa-Music)
- **Fork dari:** [ramax100/YT-Music-Mod](https://github.com/ramax100/YT-Music-Mod)

Project ini **gratis** dan **bebas dipakai**. Fork, ubah, deploy sendiri, atau bagikan — silakan.

---

## Tentang

Azusa Music adalah pemutar musik di browser. Cari lagu, buka album dan artis, buat playlist, lihat lirik, atur antrian — semuanya tanpa daftar akun.

Library (favorit, playlist, riwayat, statistik) tersimpan di perangkatmu. Audio diputar lewat pemutar resmi YouTube.

Tidak berafiliasi dengan YouTube, Google, atau Spotify.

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
- Liked songs, playlist lokal, item Saved
- Rak YouTube Music
- Carousel geser; di desktop ada panah

### Rekomendasi personal Spotify (opsional)
Di **Pengaturan → Spotify** kamu bisa menghubungkan akun Spotify sendiri supaya rak rekomendasi personal dan playlist Spotify kamu tampil di Beranda. Lagu yang diklik dicarikan padanannya di YouTube Music lalu diputar seperti biasa.

**Cara resmi (disarankan): login Spotify (OAuth).** Buat aplikasi gratis milikmu sendiri di [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) → **Create app**, isi Redirect URI persis `https://azusa-music.vercel.app/spotify-callback` (untuk deploy sendiri, ganti domainnya; URI yang benar juga ditampilkan di Pengaturan Azusa), lalu salin **Client ID** aplikasimu ke Pengaturan → Spotify dan tekan **Login Spotify**. Azusa memakai Authorization Code + PKCE, jadi tidak ada client secret; token hanya disimpan di browser perangkatmu, tidak ikut file backup, dan data (lagu/artis teratas, terakhir diputar, lagu tersimpan, playlist) diambil langsung dari browser ke API resmi Spotify.

Caranya meniru pendekatan plugin Spotify untuk [Spotube](https://spotube.cc) ([sonic-liberation/spotube-plugin-spotify](https://github.com/sonic-liberation/spotube-plugin-spotify)) — terima kasih atas inspirasinya; implementasi di sini ditulis ulang dari nol dalam JavaScript. Azusa Music tidak berafiliasi dengan Spotify atau Spotube.

Alternatif tidak resmi: menempel cookie sesi `sp_dc` dari browser desktop secara manual (panduan ada di Pengaturan). Cookie itu setara kunci sesi akun — hanya disimpan di browser perangkatmu, tidak ikut file backup, dan tidak disimpan di server. API yang dipakai tidak resmi, jadi fitur ini bisa berhenti bekerja sewaktu-waktu kalau Spotify mengubah protokolnya.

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
Tanpa login, tersimpan di perangkat ini.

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
├── spotify.js        # API: rekomendasi personal Spotify (opsional)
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
