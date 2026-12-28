/* ============================================================
   Azusa Music — SPA frontend
   Streams via the official YouTube IFrame player, metadata via
   the local proxy to YouTube Music, synced lyrics via LRCLIB.
   ============================================================ */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const icon = (id, cls = 'ic') => `<svg class="${cls}"><use href="#${id}"/></svg>`;

const api = async (path) => {
  const r = await fetch(path);
  if (!r.ok) {
    let data = null;
    try { data = await r.json(); } catch { /* body bukan JSON */ }
    const safePath = String(path).replace(/([?&]pot=)[^&]*/g, '$1[redacted]');
    const e = new Error(`${safePath} -> ${r.status}`);
    e.status = r.status;
    if (data && typeof data === 'object') {
      e.data = data;
      if (data.reason) e.reason = data.reason;
      if (data.error) e.serverError = data.error;
    }
    throw e;
  }
  return r.json();
};

const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const m = Math.floor(s / 60), sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
};

function toast(msg) {
  const t = $('#toast');
  t.textContent = typeof trText === 'function' ? trText(String(msg)) : msg;
  // optional type for the accent bar colour: 'error' (red) else green
  t.classList.toggle('toast-error', /fail|error|unavailable|can’t|cannot|timed out|bad /i.test(String(msg)));
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2200);
}

function hueFrom(str) {
  let h = 0;
  const s = String(str || 'home');
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}
function applyTint(key) {
  document.documentElement.style.setProperty('--tint', hueFrom(key));
  const main = $('#main');
  if (main) main.style.setProperty('--tint', hueFrom(key));
}
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}
function updateThemeIcon() {
  const use = $('#theme-ic use');
  if (use) use.setAttribute('href', currentTheme() === 'light' ? '#i-moon' : '#i-sun');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', currentTheme() === 'light' ? '#ebebeb' : '#000000');
}
function toggleTheme() {
  const next = currentTheme() === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  store.set('theme', next);
  updateThemeIcon();
  if (typeof Account !== 'undefined') Account.syncSettings();
}
function openNowPlaying() {
  $('#nowplaying').classList.remove('hidden');
  document.body.classList.add('np-open');
}
function closeNowPlaying() {
  Player.pending = null;
  $('#nowplaying').classList.add('hidden');
  document.body.classList.remove('np-open');
  // remember the user dismissed the desktop side panel, so it won't auto-reopen
  Player._npDismissed = true;
  renderNowPlaying();
  renderPlayButtons();
  updateLikeButtons();
}
/* On desktop (where Now Playing is a side panel, not a fullscreen overlay),
   show it automatically when a song plays. Skip on mobile and
   if the user has manually closed it. */
function isDesktopWide() {
  // matches the CSS breakpoint where Now Playing becomes a side panel
  return window.matchMedia('(min-width: 900px)').matches;
}
function autoOpenNowPlayingDesktop() {
  if (!isDesktopWide() || Player._npDismissed) return;
  $('#nowplaying').classList.remove('hidden');
  document.body.classList.add('np-open');
}
function focusedSong() { return Player.pending || Player.current; }
function isPreviewing() {
  return !!(Player.pending && (!Player.current || Player.pending.videoId !== Player.current.videoId));
}

/* ================= local library (localStorage) ================= */
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('smw_' + k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem('smw_' + k, JSON.stringify(v)); },
};

/* ---- validasi data library / backup ----
   Data dari file backup (atau cache lama) tidak pernah dipercaya
   mentah: selalu di-rebuild terhadap skema ketat di bawah sebelum
   disimpan/dipakai. ID playlist hanya UUID server atau local_*,
   tracks wajib array, angka stats wajib angka, thumbnail hanya
   http(s). Field tak dikenal dibuang. Ini menutup stored XSS dari
   backup crafted (id playlist / tracks.length / stats.plays). */
const BK_CAPS = {
  fileBytes: 5 * 1024 * 1024,
  favorites: 10000, playlists: 1000, tracksPerPlaylist: 5000, totalTracks: 50000,
  history: 500, saved: 10000, stats: 50000,
};
const VIDEO_ID_OK = /^[\w-]{6,20}$/;
const BROWSE_ID_OK = /^[\w-]{2,256}$/;
const PLAYLIST_ID_OK = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|local_[A-Za-z0-9_-]{1,64})$/i;
const bkStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const bkNum = (v, max) => {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
};
const bkThumb = (v) => {
  const u = bkStr(v, 2048).trim();
  return /^https?:\/\//i.test(u) ? u : '';
};
function cleanSong(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  if (typeof s.videoId !== 'string' || !VIDEO_ID_OK.test(s.videoId)) return null;
  return {
    videoId: s.videoId,
    title: bkStr(s.title, 300),
    artist: bkStr(s.artist, 300),
    thumbnail: bkThumb(s.thumbnail),
    duration: bkStr(typeof s.duration === 'number' ? String(s.duration) : s.duration, 32),
    artistBrowseId: typeof s.artistBrowseId === 'string' && BROWSE_ID_OK.test(s.artistBrowseId) ? s.artistBrowseId : '',
    playlistId: typeof s.playlistId === 'string' && BROWSE_ID_OK.test(s.playlistId) ? s.playlistId : '',
  };
}
const cleanSongs = (arr, cap) => (Array.isArray(arr) ? arr.slice(0, cap).map(cleanSong).filter(Boolean) : []);
function cleanPlaylists(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  let totalTracks = 0;
  return arr.slice(0, BK_CAPS.playlists).map((p, i) => {
    const src = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    let id = typeof src.id === 'string' && PLAYLIST_ID_OK.test(src.id) ? src.id : `local_restored_${i}`;
    if (seen.has(id)) id = `local_restored_${i}_${seen.size}`;
    seen.add(id);
    const room = Math.max(0, Math.min(BK_CAPS.tracksPerPlaylist, BK_CAPS.totalTracks - totalTracks));
    const tracks = cleanSongs(src.tracks, room);
    totalTracks += tracks.length;
    return { id, name: bkStr(src.name, 120) || 'Playlist', tracks };
  });
}
function cleanSaved(arr) {
  if (!Array.isArray(arr)) return [];
  const kinds = ['artist', 'album', 'playlist', 'browse'];
  return arr.slice(0, BK_CAPS.saved).map((it) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return null;
    if (typeof it.browseId !== 'string' || !BROWSE_ID_OK.test(it.browseId)) return null;
    const kind = kinds.includes(it.type) ? it.type : kinds.includes(it.browseType) ? it.browseType : 'playlist';
    const out = {
      type: kind, browseType: kind, browseId: it.browseId,
      title: bkStr(it.title, 300), subtitle: bkStr(it.subtitle, 300), thumbnail: bkThumb(it.thumbnail),
    };
    if (typeof it.params === 'string' && /^[\w\-+/=]{1,1024}$/.test(it.params)) out.params = it.params;
    return out;
  }).filter(Boolean);
}
function cleanHistory(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, BK_CAPS.history).map((s) => {
    const song = cleanSong(s);
    return song ? { ...song, playedAt: bkNum(s.playedAt, 4102444800000) } : null;
  }).filter(Boolean);
}
function cleanStats(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [videoId, v] of Object.entries(obj).slice(0, BK_CAPS.stats)) {
    if (!VIDEO_ID_OK.test(videoId) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[videoId] = {
      title: bkStr(v.title, 300), artist: bkStr(v.artist, 300), thumbnail: bkThumb(v.thumbnail),
      plays: bkNum(v.plays, 1e9), secs: bkNum(v.secs, 1e12), last: bkNum(v.last, 4102444800000),
    };
  }
  return out;
}
/* ================= bahasa & warna aksen ================= */
const I18N_ID = {
  'Home': 'Beranda', 'Search': 'Cari', 'Charts': 'Tangga Lagu', 'Your Library': 'Library Kamu',
  'Library': 'Library', 'Queue': 'Antrean', 'Your queue': 'Antrean kamu', 'Now playing': 'Sedang diputar',
  'Now Playing': 'Sedang Diputar', 'Recently played': 'Baru diputar', 'Jump back in': 'Putar lagi',
  'Liked Songs': 'Lagu Disukai', 'Liked songs': 'Lagu disukai', 'Your playlists': 'Playlist kamu',
  'Saved': 'Tersimpan', 'Favorites': 'Favorit', 'History': 'Riwayat', 'Stats': 'Statistik',
  'Playlists': 'Playlist', 'Playlist': 'Playlist', 'Albums': 'Album', 'Artists': 'Artis', 'Songs': 'Lagu',
  'Videos': 'Video', 'All': 'Semua', 'Song': 'Lagu', 'Album': 'Album', 'Artist': 'Artis',
  'What do you want to play?': 'Mau putar apa?', 'Good morning': 'Selamat pagi',
  'Good afternoon': 'Selamat siang', 'Good evening': 'Selamat malam',
  'Mix for you': 'Mix buat kamu', 'Top result': 'Hasil teratas', 'Recent searches': 'Pencarian terakhir',
  'Browse all': 'Jelajahi semua', 'Browse home': 'Ke beranda', 'Browse moods': 'Jelajahi mood',
  'Go home': 'Ke beranda', 'Go back': 'Kembali', 'Go forward': 'Maju', 'Go to artist': 'Ke halaman artis',
  'Loading…': 'Memuat…', 'No results': 'Tidak ada hasil', 'Nothing here': 'Tidak ada apa-apa di sini',
  'Try again': 'Coba lagi', 'Retry': 'Coba lagi', 'Clear': 'Bersihkan', 'Close': 'Tutup',
  'Cancel': 'Batal', 'Save': 'Simpan', 'Create': 'Buat', 'Delete': 'Hapus', 'Rename': 'Ganti nama',
  'Remove': 'Hapus', 'Open': 'Buka', 'Start': 'Mulai', 'Import': 'Impor', 'Backup': 'Cadangkan',
  'Restore': 'Pulihkan', 'Download': 'Unduh', 'Share': 'Bagikan', 'More': 'Lainnya',
  'Play': 'Putar', 'Play all': 'Putar semua', 'Play next': 'Putar berikutnya', 'Shuffle': 'Acak',
  'Repeat': 'Ulangi', 'Previous': 'Sebelumnya', 'Next': 'Berikutnya', 'Play/Pause': 'Putar/Jeda',
  'Favorite': 'Favorit', 'Favorited': 'Difavoritkan', 'Lyrics': 'Lirik', 'Open lyrics': 'Buka lirik',
  'No lyrics': 'Tidak ada lirik', 'No lyrics yet': 'Belum ada lirik',
  'No lyrics found for this track': 'Lirik lagu ini tidak ditemukan',
  'Related': 'Terkait', 'Similar songs': 'Lagu mirip', 'Quality': 'Kualitas',
  'Playback speed': 'Kecepatan putar', 'Sleep timer': 'Timer tidur', 'Widget': 'Widget',
  'Floating widget': 'Widget melayang', 'Floating player': 'Pemutar melayang', 'Close widget': 'Tutup widget',
  'Minimize': 'Perkecil', 'Toggle theme': 'Ganti tema', 'Settings': 'Pengaturan',
  'Account': 'Akun', 'Appearance': 'Tampilan', 'Data': 'Data', 'About': 'Tentang',
  'Playback': 'Pemutaran', 'Background': 'Latar',
  'For background playback, open the player and tap Widget (Picture-in-Picture) — music keeps playing when you leave Chrome.':
    'Buat musik tetap jalan di latar, buka pemutar lalu ketuk Widget (Picture-in-Picture) — tetap jalan saat keluar Chrome.',
  'Background stream unavailable — playing video instead': 'Stream latar tidak tersedia — diputar lewat video',
  'Background token': 'Token latar',
  'Background mode is on — no video or floating widget': 'Mode Latar nyala — tanpa video dan widget melayang',
  'Tap play to start': 'Ketuk putar untuk mulai',
  'Theme': 'Tema', 'Dark': 'Gelap', 'Light': 'Terang', 'Language': 'Bahasa',
  'Theme colour': 'Warna tema', 'Version': 'Versi',
  'Clear play history': 'Hapus riwayat putar', 'Play history cleared': 'Riwayat putar dihapus',
  'Could not clear play history': 'Gagal menghapus riwayat putar',
  'Sure? Click again to clear': 'Yakin? Klik lagi untuk hapus',
  'Download a JSON backup of your library, or restore one. Restoring replaces the library on this device and uploads it to your account.':
    'Unduh cadangan JSON library kamu, atau pulihkan dari file. Memulihkan mengganti library di perangkat ini lalu mengunggahnya ke akunmu.',
  'Removes your play history and listening stats from this device and your Azusa account. Favorites and playlists stay.':
    'Menghapus riwayat putar dan statistik dengar dari perangkat ini dan akun Azusa kamu. Favorit dan playlist tetap ada.',
  'Forked from ramax100/YT-Music-Mod, with thanks.': 'Fork dari ramax100/YT-Music-Mod, terima kasih.',
  'Your playlists, favorites, history, and settings are stored in your Azusa account (Supabase) and synced across devices.':
    'Playlist, favorit, riwayat, dan pengaturanmu tersimpan di akun Azusa (Supabase) dan tersinkron antar perangkat.',
  'Add to playlist': 'Tambah ke playlist', 'Add to queue': 'Tambah ke antrean',
  'Remove from playlist': 'Hapus dari playlist', 'Remove from queue': 'Hapus dari antrean',
  'Move up': 'Naikkan', 'Move down': 'Turunkan', 'Sort': 'Urutkan',
  'New playlist': 'Playlist baru', 'Create playlist': 'Buat playlist', 'Rename playlist': 'Ganti nama playlist',
  'Delete playlist': 'Hapus playlist', 'Playlist name': 'Nama playlist', 'New playlist name…': 'Nama playlist baru…',
  'My playlist': 'Playlist saya', 'Find a playlist…': 'Cari playlist…', 'Find songs': 'Cari lagu',
  'Import from link': 'Impor dari link', 'Import from YT Music': 'Impor dari link', 'Import from YouTube Music': 'Impor dari link',
  'Paste a public YouTube Music, YouTube, or Spotify playlist/album link.': 'Tempel link playlist/album publik YouTube Music, YouTube, atau Spotify.',
  'Link not recognized. Paste a public YouTube Music, YouTube, or Spotify playlist link.': 'Link tidak dikenal. Tempel link playlist publik YouTube Music, YouTube, atau Spotify.',
  'Spotify playlist not found — it may be private.': 'Playlist Spotify tidak ditemukan — mungkin privat.',
  'No songs could be matched in the Azusa catalog.': 'Tidak ada lagu yang ketemu di katalog Azusa.',
  'Backup library': 'Cadangkan library', 'Restore library': 'Pulihkan library',
  'Download backup': 'Unduh cadangan', 'Choose file': 'Pilih file',
  'Open queue': 'Buka antrean', 'Clear your queue': 'Kosongkan antrean',
  'Open your library': 'Buka library', 'Collapse your library': 'Tutup library',
  'Expand your library': 'Buka library', 'Queue is empty': 'Antrean kosong',
  'Nothing queued yet — tap the queue icon on a song, or Play next on Now Playing.':
    'Belum ada antrean — ketuk ikon antrean di lagu, atau Putar berikutnya di Sedang Diputar.',
  'Your queue plays first. Radio fills in after.': 'Antrean kamu diputar dulu, lalu dilanjut radio.',
  'Your queue plays first. Autoplay is off, so playback stops when it ends.':
    'Antrean kamu diputar dulu. Autoplay mati, jadi putaran berhenti saat antrean habis.',
  'Title': 'Judul', 'Time': 'Durasi', 'Recents': 'Terakhir', 'Collection': 'Koleksi',
  'Your library is empty': 'Library kamu kosong',
  'Like songs, save albums & artists, or open Library to create a playlist':
    'Sukai lagu, simpan album & artis, atau buka Library untuk membuat playlist',
  'No liked songs yet': 'Belum ada lagu disukai', 'Tap the heart on any song to save it here.':
    'Ketuk hati di lagu mana pun untuk menyimpannya di sini.',
  'Nothing played yet': 'Belum ada yang diputar', 'Songs you play will show up here.':
    'Lagu yang kamu putar akan muncul di sini.',
  'Nothing saved yet': 'Belum ada yang tersimpan',
  'Open any album, playlist or artist and tap Save.': 'Buka album, playlist, atau artis lalu ketuk Simpan.',
  'No playlists yet': 'Belum ada playlist',
  'Use New playlist above, or import one from YouTube Music.':
    'Pakai Playlist baru di atas, atau impor dari YouTube Music.',
  'This playlist is empty': 'Playlist ini kosong',
  'Open any song and tap Playlist to add it here.': 'Buka lagu mana pun lalu ketuk Playlist untuk menambahkannya.',
  'Playlist not found': 'Playlist tidak ditemukan', 'It may have been deleted.': 'Mungkin sudah dihapus.',
  'Page not found': 'Halaman tidak ditemukan',
  'That link does not exist or the page was removed.': 'Link itu tidak ada atau halamannya sudah dihapus.',
  'Failed to load': 'Gagal memuat', 'Something went wrong.': 'Ada yang salah.',
  'Search failed': 'Pencarian gagal', 'Try again in a moment.': 'Coba lagi sebentar lagi.',
  'Try a different spelling or another artist, song, or playlist.':
    'Coba ejaan lain, atau artis, lagu, dan playlist lain.',
  'No charts right now': 'Belum ada tangga lagu', 'Could not load moods': 'Gagal memuat mood',
  'Check your connection and try again.': 'Cek koneksi kamu lalu coba lagi.',
  'This page has no songs or related albums yet.': 'Halaman ini belum punya lagu atau album terkait.',
  'Listening stats': 'Statistik dengar', 'This device only': 'Hanya di perangkat ini',
  'Total plays': 'Total putaran', 'Minutes listened': 'Menit didengar', 'Unique songs': 'Lagu unik',
  'Top artists': 'Artis teratas', 'Most played': 'Paling sering diputar', 'No stats yet': 'Belum ada statistik',
  'Play some music — totals build up as you listen.': 'Putar musik dulu — statistiknya terkumpul sambil kamu dengar.',
  'Added to favorites': 'Ditambah ke favorit', 'Removed from favorites': 'Dihapus dari favorit',
  'Saved to library': 'Disimpan ke library', 'Removed from library': 'Dihapus dari library',
  'Added to your queue': 'Ditambah ke antrean', 'Already in your queue': 'Sudah ada di antrean',
  'Playing next': 'Diputar berikutnya', 'Queue cleared': 'Antrean dikosongkan',
  'Shuffle on': 'Acak nyala', 'Shuffle off': 'Acak mati', 'Repeat off': 'Ulangi mati',
  'Repeat all': 'Ulangi semua', 'Repeat one': 'Ulangi satu', 'Muted': 'Suara mati', 'Unmuted': 'Suara nyala',
  'Mute (M)': 'Matikan suara (M)', 'Unmute (M)': 'Nyalakan suara (M)',
  'Autoplay on': 'Autoplay nyala', 'Autoplay off': 'Autoplay mati',
  'SponsorBlock on': 'SponsorBlock nyala', 'SponsorBlock off': 'SponsorBlock mati',
  'SponsorBlock auto-skip': 'SponsorBlock lewati otomatis',
  'Karaoke mode on': 'Mode karaoke nyala', 'Karaoke mode off': 'Mode karaoke mati',
  'Karaoke mode — bigger lyrics': 'Mode karaoke — lirik lebih besar',
  'Karaoke mode on — tap for normal lyrics': 'Mode karaoke nyala — ketuk untuk lirik biasa',
  'Play a song first': 'Putar lagu dulu', 'Link copied': 'Link disalin',
  'Track unavailable, skipping…': 'Lagu tidak tersedia, dilewati…',
  'Already downloading this song…': 'Lagu ini sedang diunduh…', 'Download started': 'Unduhan dimulai',
  'Download failed — try again later': 'Unduhan gagal — coba lagi nanti',
  'Download timed out — the converter took too long. Try again.':
    'Unduhan timeout — konverternya kelamaan. Coba lagi.',
  'The converter is unavailable right now. Try again later.':
    'Konverter sedang tidak tersedia. Coba lagi nanti.',
  'This song can’t be converted right now.': 'Lagu ini belum bisa dikonversi sekarang.',
  'Resolving link…': 'Memproses link…', 'No tracks found (playlist may be private)':
    'Tidak ada lagu ditemukan (playlist mungkin privat)',
  'Backup downloaded': 'Cadangan diunduh', 'Library restored': 'Library dipulihkan',
  'Backup file is empty or invalid': 'File cadangan kosong atau tidak valid',
  'Restore failed: could not read file': 'Gagal memulihkan: file tidak bisa dibaca',
  'Not an Azusa Music backup': 'Bukan file cadangan Azusa Music',
  'Playlist renamed': 'Nama playlist diganti', 'Playlist deleted': 'Playlist dihapus',
  'Sleep timer cancelled': 'Timer tidur dibatalkan', 'Sleep timer: paused': 'Timer tidur: jeda',
  'Cancel timer': 'Batalkan timer', 'Pause playback after the selected time.':
    'Jeda putaran setelah waktu yang dipilih.',
  'A timer is already running. Pick a new time to replace it.':
    'Timer sudah jalan. Pilih waktu baru untuk menggantinya.',
  'YouTube Music audio': 'Audio YouTube Music', 'YouTube max quality': 'Kualitas maks YouTube',
  'YouTube Music audio — tap for YouTube max quality': 'Audio YouTube Music — ketuk untuk kualitas maks YouTube',
  'YouTube max quality — tap for YouTube Music audio': 'Kualitas maks YouTube — ketuk untuk audio YouTube Music',
  'Quality · Max': 'Kualitas · Maks', 'Quality · YouTube Music': 'Kualitas · YouTube Music',
  'Widget floating — stays on top': 'Widget melayang — tetap di atas',
  'Floating widget — drag to move': 'Widget melayang — seret untuk memindah',
  'Widget on': 'Widget nyala', 'Scroll left': 'Geser kiri', 'Scroll right': 'Geser kanan',
  'Unknown': 'Tidak diketahui', 'Azusa Music · free web music player': 'Azusa Music · pemutar musik web gratis',
};
const I18N_PATTERNS = [
  [/^Good morning, (.+)$/, 'Selamat pagi, $1'],
  [/^Good afternoon, (.+)$/, 'Selamat siang, $1'],
  [/^Good evening, (.+)$/, 'Selamat malam, $1'],
  [/^(\d+) songs?$/, '$1 lagu'],
  [/^Playlist · (\d+) songs?$/, 'Playlist · $1 lagu'],
  [/^(\d+) song(s)? · Local playlist$/, '$1 lagu · Playlist lokal'],
  [/^Your queue · (\d+)$/, 'Antrean kamu · $1'],
  [/^Mix for you · based on “(.+)”$/, 'Mix buat kamu · dari “$1”'],
  [/^Because you listen to (.+)$/, 'Karena kamu dengar $1'],
  [/^Playing from (.+)$/, 'Diputar dari $1'],
  [/^Added to "(.+)"$/, 'Ditambah ke "$1"'],
  [/^Removed from "(.+)"$/, 'Dihapus dari "$1"'],
  [/^Created “(.+)”$/, 'Playlist “$1” dibuat'],
  [/^Imported "(.+)" \((\d+) songs\)$/, '"$1" diimpor ($2 lagu)'],
  [/^Import failed: Link not recognized\..*$/, 'Impor gagal: Link tidak dikenal. Tempel link playlist publik YouTube Music, YouTube, atau Spotify.'],
  [/^Import failed: Spotify playlist not found.*$/, 'Impor gagal: Playlist Spotify tidak ditemukan — mungkin privat.'],
  [/^Import failed: No songs could be matched.*$/, 'Impor gagal: Tidak ada lagu yang ketemu di katalog Azusa.'],
  [/^Import failed: (.+)$/, 'Impor gagal: $1'],
  [/^Background stream unavailable \(([a-z-]+)\) — playing video instead$/,
    'Stream latar tidak tersedia ($1) — diputar lewat video'],
  [/^Matching songs (\d+)\/(\d+)…$/, 'Mencocokkan lagu $1/$2…'],
  [/^Imported "(.+)" \((\d+) songs, (\d+) not found\)$/, '"$1" diimpor ($2 lagu, $3 tidak ketemu)'],
  [/^Restore failed: (.+)$/, 'Gagal memulihkan: $1'],
  [/^Sleeping in (\d+) min$/, 'Berhenti dalam $1 menit'],
  [/^Speed: (.+)×$/, 'Kecepatan: $1×'],
  [/^Preparing "(.+)" \(320kbps MP3\)…$/, 'Menyiapkan "$1" (MP3 320kbps)…'],
  [/^Converting "(.+)"… (\d+)%$/, 'Mengonversi "$1"… $2%'],
  [/^Downloading "(.+)"…$/, 'Mengunduh "$1"…'],
  [/^SponsorBlock: (\d+) segment\(s\) will be skipped$/, 'SponsorBlock: $1 segmen akan dilewati'],
  [/^(.+) · (\d+) plays · (\d+) min$/, '$1 · $2 putaran · $3 menit'],
  [/^No (.+) in your library yet\.$/, 'Belum ada $1 di library kamu.'],
];
let LANG = store.get('lang', 'id') === 'en' ? 'en' : 'id';
function trText(s) {
  if (LANG !== 'id' || typeof s !== 'string') return s;
  const t = s.trim();
  if (I18N_ID[t]) return s.replace(t, I18N_ID[t]);
  for (const [re, rep] of I18N_PATTERNS) if (re.test(t)) return s.replace(t, t.replace(re, rep));
  return s;
}
const I18N_SKIP = '#np-lyrics, .lyrics-karaoke, #fw-lyric, #mini-title, #mini-artist, #np-title, #np-artist, #fw-title, #fw-artist, .card .t, .track .t, .lr-t, .pl-pick-name, .sr-title, .detail-head h1, script, style';
function translateNode(root) {
  if (LANG !== 'id' || !root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    if (n.parentElement && n.parentElement.closest(I18N_SKIP)) continue;
    const out = trText(n.nodeValue);
    if (out !== n.nodeValue) n.nodeValue = out;
  }
  const els = root.querySelectorAll ? root.querySelectorAll('[title], [placeholder], [aria-label]') : [];
  for (const el of els) for (const a of ['title', 'placeholder', 'aria-label']) {
    const v = el.getAttribute && el.getAttribute(a);
    if (v) { const out = trText(v); if (out !== v) el.setAttribute(a, out); }
  }
}
function initI18n() {
  document.documentElement.lang = LANG;
  if (LANG !== 'id') return;
  translateNode(document.body);
  let queued = false;
  new MutationObserver(() => {
    if (queued) return; queued = true;
    requestAnimationFrame(() => { queued = false; translateNode(document.body); });
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label'] });
}
const ACCENTS = [
  { id: 'green', nameEn: 'Green', name: 'Hijau', color: '#1ed760' },
  { id: 'purple', nameEn: 'Purple', name: 'Ungu', color: '#a78bfa' },
  { id: 'pink', nameEn: 'Pink', name: 'Pink', color: '#f472b6' },
  { id: 'blue', nameEn: 'Blue', name: 'Biru', color: '#60a5fa' },
  { id: 'orange', nameEn: 'Orange', name: 'Oranye', color: '#fb923c' },
  { id: 'red', nameEn: 'Red', name: 'Merah', color: '#f87171' },
];
function currentAccent() {
  const a = store.get('accent', 'green');
  return ACCENTS.some((x) => x.id === a) ? a : 'green';
}
function applyAccent(id) {
  document.documentElement.setAttribute('data-accent', id);
  store.set('accent', id);
}
/* ============================================================
   Akun Azusa — Supabase Auth + Postgres (Row Level Security)
   ------------------------------------------------------------
   Wajib login sebelum aplikasi bisa dipakai. Library tetap
   dibaca dari cache lokal (smw_*) agar UI responsif; setiap
   perubahan disinkronkan ke Supabase di latar. Data lokal lama
   diunggah sekali pas pertama login di perangkat ini.
   Publishable key memang publik; keamanan ada di RLS.
   ============================================================ */
const Account = (() => {
  const SUPABASE_URL = 'https://vexdikewrsbtvapeexom.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_oG4dXGO6ksI-953ZhNiqbQ_BOMKRAmY';
  let sb = null;
  let user = null;
  let profile = null;
  let enteredFor = null;   // uid yang sudah masuk aplikasi
  let entering = null;     // promise proses masuk (anti dobel)
  let chain = Promise.resolve(); // antrean sinkronisasi berurutan
  const pendingPlaylists = new Map(); // id lokal sementara -> Promise<uuid>
  const id = () => LANG === 'id';

  function cleanupLegacy() {
    try {
      for (const storeObj of [localStorage, sessionStorage]) {
        const dead = [];
        for (let i = 0; i < storeObj.length; i++) {
          const k = storeObj.key(i) || '';
          if (new RegExp('spot' + 'ify|sp_' + 'dc', 'i').test(k)) dead.push(k);
        }
        dead.forEach((k) => storeObj.removeItem(k));
      }
    } catch { /* abaikan */ }
  }

  function client() {
    if (sb) return sb;
    if (!window.supabase || !window.supabase.createClient) return null;
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
    return sb;
  }

  /* Jalankan operasi sinkron berurutan; kegagalan tidak memutus antrean. */
  function queue(fn) {
    const uid = user && user.id; // operasi ini milik user yang sedang masuk
    chain = chain.then(() => {
      if (uid && (!user || user.id !== uid)) return; // sudah ganti akun: buang
      return fn();
    }).catch((e) => console.warn('[akun] sinkron gagal:', e && e.message));
    return chain;
  }
  /* Seperti queue, tapi kegagalan diteruskan ke pemanggil (antrean tetap jalan). */
  function queueOrThrow(fn) {
    const uid = user && user.id;
    const p = chain.then(() => {
      if (uid && (!user || user.id !== uid)) throw new Error('sesi berganti');
      return fn();
    });
    chain = p.catch((e) => console.warn('[akun] sinkron gagal:', e && e.message));
    return p;
  }
  const need = () => { if (!user || !client()) throw new Error('belum login'); };
  const songRow = (s) => ({
    user_id: user.id,
    video_id: s.videoId,
    title: String(s.title || 'Tanpa judul').slice(0, 300),
    artist: s.artist ? String(s.artist).slice(0, 300) : null,
    thumbnail: s.thumbnail || null,
  });
  async function check(promise) {
    const { data, error } = await promise;
    if (error) throw error;
    return data;
  }

  /* ---------- sinkronisasi Library -> Supabase ---------- */
  function syncFav(song, added) {
    if (!user || !song || !song.videoId) return;
    queue(async () => {
      need();
      if (added) await check(sb.from('favorites').upsert(songRow(song), { onConflict: 'user_id,video_id' }));
      else await check(sb.from('favorites').delete().eq('user_id', user.id).eq('video_id', song.videoId));
    });
  }
  function resolvePlaylistId(pid) {
    if (pendingPlaylists.has(pid)) return pendingPlaylists.get(pid);
    return Promise.resolve(pid);
  }
  function syncPlaylistCreate(pl) {
    if (!user || !pl) return;
    const p = (async () => {
      need();
      const rows = await check(sb.from('playlists')
        .insert({ user_id: user.id, name: String(pl.name || 'Playlist').slice(0, 120) })
        .select('id'));
      const uuid = rows && rows[0] && rows[0].id;
      if (!uuid) throw new Error('playlist tidak terbuat');
      // ganti id sementara di cache dengan uuid asli
      const pls = cleanPlaylists(store.get('pls', []));
      const hit = pls.find((x) => x.id === pl.id);
      if (hit) { hit.id = uuid; store.set('pls', pls); renderSidebarLibrary(); }
      pl.id = uuid;
      return uuid;
    })();
    pendingPlaylists.set(pl.id, p);
    queue(() => p);
  }
  function syncPlaylistRename(pid, name) {
    if (!user) return;
    queue(async () => {
      need();
      const uuid = await resolvePlaylistId(pid);
      await check(sb.from('playlists').update({ name: String(name).slice(0, 120), updated_at: new Date().toISOString() })
        .eq('id', uuid).eq('user_id', user.id));
    });
  }
  function syncPlaylistDelete(pid) {
    if (!user) return;
    queue(async () => {
      need();
      const uuid = await resolvePlaylistId(pid);
      await check(sb.from('playlists').delete().eq('id', uuid).eq('user_id', user.id));
    });
  }
  function syncTrackAdd(pid, song, position) {
    if (!user || !song || !song.videoId) return;
    queue(async () => {
      need();
      const uuid = await resolvePlaylistId(pid);
      await check(sb.from('playlist_tracks').upsert(
        { playlist_id: uuid, ...songRow(song), position: position || 0 },
        { onConflict: 'playlist_id,video_id' }));
    });
  }
  function syncTrackRemove(pid, videoId) {
    if (!user) return;
    queue(async () => {
      need();
      const uuid = await resolvePlaylistId(pid);
      await check(sb.from('playlist_tracks').delete()
        .eq('playlist_id', uuid).eq('user_id', user.id).eq('video_id', videoId));
    });
  }
  function syncTrackOrder(pid) {
    if (!user) return;
    const pl = cleanPlaylists(store.get('pls', [])).find((p) => p.id === pid);
    if (!pl) return;
    const order = pl.tracks.map((t) => t.videoId);
    queue(async () => {
      need();
      const uuid = await resolvePlaylistId(pid);
      for (let i = 0; i < order.length; i++) {
        await check(sb.from('playlist_tracks').update({ position: i })
          .eq('playlist_id', uuid).eq('user_id', user.id).eq('video_id', order[i]));
      }
    });
  }
  function syncSaved(item, added) {
    if (!user || !item || !item.browseId) return;
    queue(async () => {
      need();
      if (added) {
        await check(sb.from('saved_items').upsert({
          user_id: user.id,
          browse_id: item.browseId,
          kind: item.type || item.browseType || 'playlist',
          title: String(item.title || 'Tanpa judul').slice(0, 300),
          subtitle: item.subtitle ? String(item.subtitle).slice(0, 300) : null,
          thumbnail: item.thumbnail || null,
        }, { onConflict: 'user_id,browse_id' }));
      } else {
        await check(sb.from('saved_items').delete().eq('user_id', user.id).eq('browse_id', item.browseId));
      }
    });
  }
  function syncHistory(song) {
    if (!user || !song || !song.videoId) return;
    queue(async () => {
      need();
      await check(sb.from('history').insert(songRow(song)));
    });
  }
  /* Hapus semua baris riwayat user di database (dipakai Pengaturan). */
  function clearHistory() {
    return queueOrThrow(async () => {
      need();
      await check(sb.from('history').delete().eq('user_id', user.id));
    });
  }
  function syncSettings() {
    if (!user) return;
    const row = {
      user_id: user.id,
      lang: store.get('lang', 'id'),
      accent: store.get('accent', 'green'),
      theme: store.get('theme', 'dark'),
    };
    queue(async () => { need(); await check(sb.from('settings').upsert(row, { onConflict: 'user_id' })); });
  }

  /* ---------- pemilik cache lokal ----------
     Cache smw_* adalah cermin library SATU akun; smw_cache_owner
     mencatat uid pemiliknya. Tanpa tanda ini, data akun A terbaca
     sebagai "data lokal lama" lalu terunggah ke akun B saat ganti
     akun. Migrasi hanya untuk warisan pra-akun (belum ada owner). */
  const cacheOwner = () => store.get('cache_owner', null);

  /* Kosongkan tampilan player/antrean (cache persisten tidak disentuh). */
  function resetPlayerUI() {
    try { if (Player.yt && Player.yt.pauseVideo) Player.yt.pauseVideo(); } catch { /* abaikan */ }
    try { if (Player.yt && Player.yt.stopVideo) Player.yt.stopVideo(); } catch { /* abaikan */ }
    // Mode latar: hentikan <audio> juga, batalkan fetch stream yang jalan.
    Player.loadId++;
    try {
      if (Player.audio) { Player.audio.pause(); Player.audio.removeAttribute('src'); Player.audio.load(); }
    } catch { /* abaikan */ }
    try { if (window.AzusaNative) window.AzusaNative.stop(); } catch { /* abaikan */ }
    Player.nativeState = { vid: null, pos: 0, dur: 0, playing: false, at: 0 };
    Player.queue = [];
    Player.index = -1;
    Player.pending = null;
    Player.cued = false;
    Player.wantPlay = false;
    Player.context = '';
    Player.lyrics = { synced: null, plain: null, source: null, lines: [] };
    Player.lyricsBrowseId = null;
    Player.relatedBrowseId = null;
    Player.sbSegments = [];
    if (Player.sleepTimer) { clearTimeout(Player.sleepTimer); Player.sleepTimer = null; }
    const mini = $('#miniplayer');
    if (mini) mini.classList.add('hidden');
    document.body.classList.remove('has-player', 'paused');
    document.title = 'Azusa Music';
    const sideQ = $('#side-queue'); if (sideQ) sideQ.innerHTML = '';
    const qList = $('#queue-list'); if (qList) qList.innerHTML = '';
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } catch { /* abaikan */ }
    }
    try { renderNowPlaying(); } catch { /* abaikan */ }
    try { updateLikeButtons(); } catch { /* abaikan */ }
  }

  /* Buang seluruh cache library + antrean persisten (ganti akun/hapus akun). */
  function clearLibraryCache() {
    ['fav', 'pls', 'sav', 'hist', 'stats', 'qstate'].forEach((k) => localStorage.removeItem('smw_' + k));
    resetPlayerUI();
    renderSidebarLibrary();
  }

  /* ---------- migrasi data lokal lama (sekali) ---------- */
  async function migrateLocal() {
    if (cacheOwner()) return; // cache sudah milik akun tertentu: bukan warisan
    const flag = 'migrated_' + user.id;
    if (store.get(flag, false)) return;
    const fav = cleanSongs(store.get('fav', []), BK_CAPS.favorites);
    const pls = cleanPlaylists(store.get('pls', []));
    const sav = cleanSaved(store.get('sav', []));
    const hist = cleanHistory(store.get('hist', []));
    const hasData = fav.length || pls.length || sav.length || hist.length;
    if (!hasData) { store.set(flag, true); return; }
    // Urutan: favorit, playlist+lagu, saved, riwayat, pengaturan.
    // Bila ada yang gagal, flag tidak dipasang dan data lokal utuh.
    if (fav.length) {
      await check(sb.from('favorites').upsert(
        fav.filter((s) => s.videoId).map(songRow), { onConflict: 'user_id,video_id' }));
    }
    for (const pl of pls) {
      const rows = await check(sb.from('playlists')
        .insert({ user_id: user.id, name: String(pl.name || 'Playlist').slice(0, 120) })
        .select('id'));
      const uuid = rows[0].id;
      const tracks = (pl.tracks || []).filter((t) => t.videoId);
      if (tracks.length) {
        await check(sb.from('playlist_tracks').upsert(
          tracks.map((t, i) => ({ playlist_id: uuid, ...songRow(t), position: i })),
          { onConflict: 'playlist_id,video_id' }));
      }
    }
    if (sav.length) {
      await check(sb.from('saved_items').upsert(
        sav.filter((s) => s.browseId).map((s) => ({
          user_id: user.id, browse_id: s.browseId,
          kind: s.type || s.browseType || 'playlist',
          title: String(s.title || 'Tanpa judul').slice(0, 300),
          subtitle: s.subtitle ? String(s.subtitle).slice(0, 300) : null,
          thumbnail: s.thumbnail || null,
        })), { onConflict: 'user_id,browse_id' }));
    }
    if (hist.length) {
      await check(sb.from('history').insert(
        hist.filter((s) => s.videoId).map((s) => ({
          ...songRow(s),
          played_at: s.playedAt ? new Date(s.playedAt).toISOString() : new Date().toISOString(),
        }))));
    }
    await check(sb.from('settings').upsert({
      user_id: user.id,
      lang: store.get('lang', 'id'),
      accent: store.get('accent', 'green'),
      theme: store.get('theme', 'dark'),
    }, { onConflict: 'user_id' }));
    store.set(flag, true);
    // data lokal lama dibersihkan; cache diisi ulang dari database
    ['fav', 'pls', 'sav', 'hist', 'stats'].forEach((k) => localStorage.removeItem('smw_' + k));
    toast(id() ? 'Data lama kamu sudah dipindah ke akun Azusa' : 'Your old data was moved to your Azusa account');
  }

  /* ---------- muat library dari database ke cache ---------- */
  async function loadRemote() {
    const [favs, pls, tracks, sav, hist, settings, profiles] = await Promise.all([
      check(sb.from('favorites').select('*').eq('user_id', user.id).order('added_at', { ascending: false })),
      check(sb.from('playlists').select('*').eq('user_id', user.id).order('created_at', { ascending: false })),
      check(sb.from('playlist_tracks').select('*').eq('user_id', user.id).order('position', { ascending: true })),
      check(sb.from('saved_items').select('*').eq('user_id', user.id).order('added_at', { ascending: false })),
      check(sb.from('history').select('*').eq('user_id', user.id).order('played_at', { ascending: false }).limit(200)),
      check(sb.from('settings').select('*').eq('user_id', user.id).maybeSingle()),
      check(sb.from('profiles').select('*').eq('id', user.id).maybeSingle()),
    ]);
    const toSong = (r) => ({ videoId: r.video_id, title: r.title, artist: r.artist || '', thumbnail: r.thumbnail || '' });
    store.set('fav', (favs || []).map(toSong));
    const byPl = new Map((pls || []).map((p) => [p.id, { id: p.id, name: p.name, tracks: [] }]));
    (tracks || []).forEach((t) => { const pl = byPl.get(t.playlist_id); if (pl) pl.tracks.push(toSong(t)); });
    store.set('pls', [...byPl.values()]);
    store.set('sav', (sav || []).map((s) => ({
      type: s.kind, browseType: s.kind, browseId: s.browse_id,
      title: s.title, subtitle: s.subtitle || '', thumbnail: s.thumbnail || '',
    })));
    const seen = new Set();
    const histCache = [];
    (hist || []).forEach((h) => {
      if (seen.has(h.video_id)) return;
      seen.add(h.video_id);
      histCache.push({ ...toSong(h), playedAt: Date.parse(h.played_at) || Date.now() });
    });
    store.set('hist', histCache.slice(0, 100));
    // statistik: hitung ulang jumlah putar dari riwayat database,
    // detik dengar lokal dipertahankan
    const stats = cacheOwner() === user.id ? cleanStats(store.get('stats', {})) : {};
    (hist || []).forEach((h) => {
      if (!stats[h.video_id]) stats[h.video_id] = { title: h.title, artist: h.artist || '', thumbnail: h.thumbnail, plays: 0, secs: 0, last: 0 };
      stats[h.video_id]._dbPlays = (stats[h.video_id]._dbPlays || 0) + 1;
      stats[h.video_id].last = Math.max(stats[h.video_id].last || 0, Date.parse(h.played_at) || 0);
    });
    Object.values(stats).forEach((v) => { if (v._dbPlays) { v.plays = Math.max(v.plays || 0, v._dbPlays); delete v._dbPlays; } });
    store.set('stats', stats);
    profile = profiles || null;
    if (settings) applyRemoteSettings(settings);
  }

  function applyRemoteSettings(s) {
    if (s.theme === 'light' || s.theme === 'dark') {
      store.set('theme', s.theme);
      document.documentElement.setAttribute('data-theme', s.theme);
      updateThemeIcon();
    }
    if (ACCENTS.some((a) => a.id === s.accent)) applyAccent(s.accent);
    if ((s.lang === 'id' || s.lang === 'en') && s.lang !== LANG) {
      store.set('lang', s.lang);
      if (!sessionStorage.getItem('smw_lang_reloaded')) {
        sessionStorage.setItem('smw_lang_reloaded', '1');
        location.reload();
      }
    }
  }

  /* Unggah ulang isi cache (dipakai sesudah restore backup). */
  function pushAllFromCache() {
    if (!user) return;
    const fav = cleanSongs(store.get('fav', []), BK_CAPS.favorites), pls = cleanPlaylists(store.get('pls', [])), sav = cleanSaved(store.get('sav', []));
    fav.forEach((s) => syncFav(s, true));
    sav.forEach((s) => syncSaved(s, true));
    pls.forEach((pl) => {
      if (/^local_/.test(pl.id)) {
        syncPlaylistCreate(pl);
        pl.tracks.forEach((t, i) => syncTrackAdd(pl.id, t, i));
      } else {
        syncPlaylistRename(pl.id, pl.name);
        pl.tracks.forEach((t, i) => syncTrackAdd(pl.id, t, i));
      }
    });
    syncSettings();
  }

  /* ---------- layar login / gerbang aplikasi ---------- */
  function showAuth(message) {
    const auth = $('#auth');
    const app = $('#app');
    if (app) { app.classList.add('hidden'); app.style.display = 'none'; }
    if (auth) { auth.classList.remove('hidden'); auth.style.display = 'flex'; }
    document.body.classList.add('auth-on');
    if (message) authError(message);
  }
  function hideAuth() {
    const auth = $('#auth');
    const app = $('#app');
    if (auth) { auth.classList.add('hidden'); auth.style.display = 'none'; }
    if (app) { app.classList.remove('hidden'); app.style.display = ''; }
    document.body.classList.remove('auth-on');
  }
  function authError(msg) {
    const box = $('#auth-error');
    if (!box) return;
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
  }
  function friendlyError(e) {
    const m = String((e && e.message) || e || '');
    if (/invalid login credentials/i.test(m)) return id() ? 'Email atau password salah.' : 'Wrong email or password.';
    if (/email not confirmed/i.test(m)) return id() ? 'Email belum dikonfirmasi. Cek inbox kamu, lalu masuk lagi.' : 'Email not confirmed yet. Check your inbox, then sign in again.';
    if (/already registered|already exists/i.test(m)) return id() ? 'Email itu sudah terdaftar. Langsung masuk saja.' : 'That email is already registered. Just sign in.';
    if (/password/i.test(m) && /(least|weak|short)/i.test(m)) return id() ? 'Password minimal 6 karakter.' : 'Password must be at least 6 characters.';
    if (/provider.*not enabled|unsupported provider/i.test(m)) return id()
      ? 'Login Google belum diaktifkan. Pakai email + password dulu ya.'
      : 'Google sign-in is not enabled yet. Use email + password for now.';
    if (/rate limit|too many/i.test(m)) return id() ? 'Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.' : 'Too many attempts. Wait a moment and try again.';
    return m || (id() ? 'Terjadi kesalahan. Coba lagi.' : 'Something went wrong. Try again.');
  }

  let authMode = 'in'; // 'in' | 'up'
  function bindAuthUI() {
    if (navigator.userAgent.includes('AzusaApp')) {
      // Di aplikasi Android: login Google saja.
      const f = $('#auth-form'); if (f) f.style.display = 'none';
      const d = document.querySelector('.auth-divider'); if (d) d.style.display = 'none';
      const l = document.querySelector('.auth-links'); if (l) l.style.display = 'none';
    }
    const form = $('#auth-form');
    if (!form || form.dataset.bound) return;
    form.dataset.bound = '1';
    const title = $('#auth-title'), submit = $('#auth-submit'), toggle = $('#auth-toggle');
    const nameRow = $('#auth-name-row');
    const paint = () => {
      const up = authMode === 'up';
      title.textContent = up ? (id() ? 'Buat akun Azusa' : 'Create your Azusa account')
        : (id() ? 'Masuk ke Azusa' : 'Sign in to Azusa');
      submit.textContent = up ? (id() ? 'Daftar' : 'Sign up') : (id() ? 'Masuk' : 'Sign in');
      toggle.textContent = up ? (id() ? 'Sudah punya akun? Masuk' : 'Already have an account? Sign in')
        : (id() ? 'Belum punya akun? Daftar' : 'No account yet? Sign up');
      if (nameRow) nameRow.classList.toggle('hidden', !up);
      authError('');
    };
    toggle.addEventListener('click', () => { authMode = authMode === 'up' ? 'in' : 'up'; paint(); });
    paint();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!client()) return authError(id() ? 'Layanan akun gagal dimuat. Periksa koneksi lalu muat ulang.' : 'Account service failed to load. Check your connection and reload.');
      const email = $('#auth-email').value.trim();
      const password = $('#auth-password').value;
      const name = ($('#auth-name') && $('#auth-name').value.trim()) || '';
      submit.disabled = true;
      authError('');
      try {
        if (authMode === 'up') {
          const { data, error } = await sb.auth.signUp({
            email, password,
            options: { data: name ? { display_name: name } : {}, emailRedirectTo: location.origin },
          });
          if (error) throw error;
          if (data.session) {
            if (name) await saveDisplayName(name).catch(() => {});
            // onAuthStateChange yang membuka aplikasi
          } else {
            authMode = 'in'; paint();
            authError(id() ? 'Akun dibuat. Cek email kamu untuk konfirmasi, lalu masuk.' : 'Account created. Check your email to confirm, then sign in.');
          }
        } else {
          const { error } = await sb.auth.signInWithPassword({ email, password });
          if (error) throw error;
        }
      } catch (err) {
        authError(friendlyError(err));
      } finally {
        submit.disabled = false;
      }
    });
    $('#auth-google').addEventListener('click', async () => {
      if (!client()) return authError(id() ? 'Layanan akun gagal dimuat. Periksa koneksi lalu muat ulang.' : 'Account service failed to load. Check your connection and reload.');
      authError('');
      try {
        const { error } = await sb.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: location.origin },
        });
        if (error) throw error;
      } catch (err) {
        authError(friendlyError(err));
      }
    });
    $('#auth-forgot').addEventListener('click', async () => {
      if (!client()) return;
      const email = $('#auth-email').value.trim();
      if (!email) return authError(id() ? 'Isi email kamu dulu, lalu klik Lupa password.' : 'Enter your email first, then tap Forgot password.');
      try {
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin });
        if (error) throw error;
        authError(id() ? 'Link reset password dikirim ke email kamu.' : 'A password reset link was sent to your email.');
      } catch (err) {
        authError(friendlyError(err));
      }
    });
  }

  async function saveDisplayName(name) {
    need();
    await check(sb.from('profiles').upsert(
      { id: user.id, display_name: String(name).slice(0, 80) }, { onConflict: 'id' }));
    profile = { ...(profile || {}), id: user.id, display_name: name };
  }

  async function enter(session) {
    if (!session || !session.user) return;
    if (enteredFor === session.user.id) return;
    if (entering) return entering;
    entering = (async () => {
      user = session.user;
      const uid = user.id;
      hideAuth();
      try {
        const owner = cacheOwner();
        if (owner && owner !== uid) {
          // Ganti akun: cache akun lama dibuang, TIDAK dimigrasi ke akun ini.
          clearLibraryCache();
          localStorage.removeItem('smw_cache_owner');
        } else {
          await migrateLocal(); // hanya jalan untuk warisan pra-akun
          if (!user || user.id !== uid) return;
          store.set('cache_owner', uid);
        }
        await loadRemote();
        if (!user || user.id !== uid) return;
        store.set('cache_owner', uid);
      } catch (e) {
        console.warn('[akun] muat data gagal:', e && e.message);
        toast(id() ? 'Gagal memuat data akun, menampilkan salinan lokal' : 'Could not load account data, showing local copy');
      }
      if (!user || user.id !== uid) return;
      enteredFor = uid;
      renderSidebarLibrary();
      updateLikeButtons();
      if (!Player.queue.length) restoreQueue(); // antrean akun ini (sudah bersih bila ganti akun)
      route();
    })();
    try { await entering; } finally { entering = null; }
  }

  function exit() {
    user = null;
    profile = null;
    enteredFor = null;
    // Lagu akun lama tidak boleh tertinggal di miniplayer/antrean.
    // Cache + smw_cache_owner + qstate sengaja dipertahankan: login lagi
    // akun yang sama langsung pulih; akun berbeda dibersihkan di enter().
    // Semua langkah dibungkus: showAuth() WAJIB tercapai apa pun yang gagal.
    try { resetPlayerUI(); } catch { /* abaikan */ }
    try { closeNowPlaying(); } catch { /* abaikan */ }
    try { const view = $('#view'); if (view) view.innerHTML = ''; } catch { /* abaikan */ }
    try { renderSidebarLibrary(); } catch { /* abaikan */ }
    showAuth();
  }

  /* Keluar instan, tidak bisa menggantung: UI ke layar login DULU, token
     sesi lokal dibuang paksa (refresh tidak masuk lagi), signOut server
     dijalankan tanpa ditunggu. Dulu exit() menunggu signOut() yang bisa
     menggantung lama di jaringan lambat -> tombol Keluar terasa mati. */
  function forceSignOut() {
    exit();
    try {
      Object.keys(localStorage)
        .filter((k) => /^sb-.*-auth-token/.test(k))
        .forEach((k) => localStorage.removeItem(k));
    } catch { /* abaikan */ }
    try {
      const p = sb && sb.auth && sb.auth.signOut({ scope: 'local' });
      if (p && p.catch) p.catch(() => {});
    } catch { /* abaikan */ }
  }

  async function boot() {
    cleanupLegacy();
    bindAuthUI();
    showAuth(); // layar login duluan: jangan blank selagi sesi dicek ke server
    if (!client()) {
      showAuth(id() ? 'Layanan akun gagal dimuat. Periksa koneksi lalu muat ulang halaman.'
        : 'Account service failed to load. Check your connection and reload.');
      return;
    }
    sb.auth.onAuthStateChange((event, session) => {
      if (session && session.user) enter(session);
      else if (event === 'SIGNED_OUT') {
        // signOut lama yang selesai telat tidak boleh membunuh login baru:
        // kalau token sesi baru sudah ada, abaikan.
        let hasToken = false;
        try { hasToken = Object.keys(localStorage).some((k) => /^sb-.*-auth-token/.test(k)); } catch {}
        if (!hasToken) exit();
      }
    });
    try {
      const { data } = await Promise.race([
        sb.auth.getSession(),
        new Promise((res) => setTimeout(() => res({ data: {} }), 8000)),
      ]);
      if (data && data.session) await enter(data.session);
      // Pengecekan sesi yang telat selesai tidak boleh menarik user yang
      // sudah login duluan balik ke layar login.
      else if (!user && !entering) showAuth();
    } catch {
      if (!user && !entering) showAuth();
    }
  }

  /* ---------- Pengaturan akun ---------- */
  function displayName() {
    return (profile && profile.display_name)
      || (user && user.user_metadata && (user.user_metadata.display_name || user.user_metadata.full_name))
      || '';
  }
  /* Nama buat sapaan Beranda: nama tampilan, lalu bagian depan email. */
  function greetingName() {
    const n = String(displayName() || '').trim();
    if (n) return n;
    const email = String((user && user.email) || '').trim();
    return email.includes('@') ? email.split('@')[0] : '';
  }
  function settingsHTML() {
    if (!user) return `<div class="acc-note">${id() ? 'Belum masuk.' : 'Not signed in.'}</div>`;
    const initial = esc(((displayName() || user.email || 'A').trim()[0] || 'A').toUpperCase());
    return `<div class="acc-status"><span class="acc-avatar" aria-hidden="true">${initial}</span><span>${esc(displayName() || (id() ? 'Pengguna Azusa' : 'Azusa user'))}<br><span class="acc-email">${esc(user.email || '')}</span></span></div>
      <div class="set-row">
        <input type="text" id="acc-name" maxlength="80" placeholder="${id() ? 'Nama tampilan' : 'Display name'}" value="${esc(displayName())}">
        <button type="button" class="pill-btn" id="acc-save-name">${id() ? 'Simpan nama' : 'Save name'}</button>
      </div>
      <div class="set-row">
        <button type="button" class="pill-btn" id="acc-logout">${id() ? 'Keluar' : 'Sign out'}</button>
        <button type="button" class="pill-btn danger" id="acc-delete">${id() ? 'Hapus akun' : 'Delete account'}</button>
      </div>
      <div class="acc-note">${id()
        ? 'Hapus akun menghapus playlist, favorit, riwayat, dan pengaturanmu dari database Azusa, lalu kamu dikeluarkan. Catatan email login di sistem autentikasi mungkin masih tersimpan sampai dihapus admin.'
        : 'Deleting your account removes your playlists, favorites, history, and settings from the Azusa database, then signs you out. The login email record in the auth system may remain until an admin removes it.'}</div>`;
  }
  function bindSettings(body, rerender) {
    const saveBtn = $('#acc-save-name', body);
    if (saveBtn) saveBtn.addEventListener('click', async () => {
      const name = $('#acc-name', body).value.trim();
      saveBtn.disabled = true;
      try {
        await saveDisplayName(name);
        toast(id() ? 'Nama disimpan' : 'Name saved');
        rerender();
      } catch (e) {
        toast(friendlyError(e));
        saveBtn.disabled = false;
      }
    });
    const outBtn = $('#acc-logout', body);
    if (outBtn) outBtn.addEventListener('click', () => {
      try { closeModal(); } catch { /* abaikan */ }
      forceSignOut();
    });
    const delBtn = $('#acc-delete', body);
    if (delBtn) delBtn.addEventListener('click', async () => {
      if (!delBtn.dataset.armed) {
        delBtn.dataset.armed = '1';
        delBtn.textContent = id() ? 'Yakin? Klik lagi untuk hapus' : 'Sure? Click again to delete';
        setTimeout(() => {
          delete delBtn.dataset.armed;
          delBtn.textContent = id() ? 'Hapus akun' : 'Delete account';
        }, 4000);
        return;
      }
      delBtn.disabled = true;
      try {
        need();
        for (const table of ['playlist_tracks', 'playlists', 'favorites', 'history', 'saved_items', 'settings']) {
          await check(sb.from(table).delete().eq('user_id', user.id));
        }
        await check(sb.from('profiles').delete().eq('id', user.id));
        clearLibraryCache();
        localStorage.removeItem('smw_cache_owner');
        localStorage.removeItem('smw_migrated_' + user.id);
        try { closeModal(); } catch { /* abaikan */ }
        toast(id() ? 'Data akunmu sudah dihapus' : 'Your account data was deleted');
        forceSignOut();
      } catch (e) {
        toast(friendlyError(e));
        delBtn.disabled = false;
      }
    });
  }

  /* Access token sesi untuk fallback proxy stream server Azusa
     (proxy mewajibkan JWT Supabase user yang login). */
  async function accessToken() {
    try {
      const c = client();
      if (!c) return null;
      const { data } = await c.auth.getSession();
      return (data && data.session && data.session.access_token) || null;
    } catch { return null; }
  }

  return {
    boot, accessToken,
    get user() { return user; },
    syncFav, syncPlaylistCreate, syncPlaylistRename, syncPlaylistDelete,
    syncTrackAdd, syncTrackRemove, syncTrackOrder, syncSaved, syncHistory,
    syncSettings, pushAllFromCache, settingsHTML, bindSettings, clearHistory, displayName, greetingName,
  };
})();

/* Halaman Pengaturan (#/settings): Akun, Tampilan, Data, Tentang. */
function viewSettings(view) {
  const segBtn = (attr, val, label, on) =>
    `<button type="button" class="${on ? 'on' : ''}" data-${attr}="${val}" aria-pressed="${on}">${label}</button>`;
  view.innerHTML = `
    <h1 class="page-title">Settings</h1>
    <div class="settings-page">
      <section class="set-card">
        <h2 class="set-card-title">Account</h2>
        ${Account.settingsHTML()}
      </section>
      <section class="set-card">
        <h2 class="set-card-title">Appearance</h2>
        <div class="set-item">
          <div class="set-item-meta"><div class="set-item-label">Theme</div></div>
          <div class="seg" role="group" aria-label="Theme">
            ${segBtn('set-theme', 'dark', 'Dark', currentTheme() === 'dark')}
            ${segBtn('set-theme', 'light', 'Light', currentTheme() === 'light')}
          </div>
        </div>
        <div class="set-item">
          <div class="set-item-meta"><div class="set-item-label">Theme colour</div></div>
          <div class="set-row">${ACCENTS.map((a) => {
            const nm = LANG === 'id' ? a.name : a.nameEn;
            return `<button type="button" class="accent-dot${currentAccent() === a.id ? ' on' : ''}" data-set-accent="${a.id}" title="${nm}" aria-label="${nm}" style="background:${a.color}"></button>`;
          }).join('')}</div>
        </div>
        <div class="set-item">
          <div class="set-item-meta"><div class="set-item-label">Language</div></div>
          <div class="seg" role="group" aria-label="Language">
            ${segBtn('set-lang', 'id', 'Indonesia', LANG === 'id')}
            ${segBtn('set-lang', 'en', 'English', LANG === 'en')}
          </div>
        </div>
      </section>
      <section class="set-card">
        <h2 class="set-card-title">Data</h2>
        <div class="set-item">
          <div class="set-item-meta">
            <div class="set-item-label">Backup library</div>
            <div class="set-item-desc">Download a JSON backup of your library, or restore one. Restoring replaces the library on this device and uploads it to your account.</div>
          </div>
          <div class="set-actions">
            <button type="button" class="pill-btn" id="set-backup">${icon('i-download')}<span>Backup library</span></button>
            <button type="button" class="pill-btn" id="set-restore">${icon('i-upload')}<span>Restore library</span></button>
          </div>
        </div>
        <div class="set-item">
          <div class="set-item-meta">
            <div class="set-item-label">Clear play history</div>
            <div class="set-item-desc">Removes your play history and listening stats from this device and your Azusa account. Favorites and playlists stay.</div>
          </div>
          <div class="set-actions">
            <button type="button" class="pill-btn danger" id="set-clear-history">Clear play history</button>
          </div>
        </div>
      </section>
      <section class="set-card">
        <h2 class="set-card-title">About</h2>
        <div class="about-head">
          <img class="about-logo" src="/logo.svg" width="56" height="56" alt="Azusa Music" />
          <div>
            <div class="about-name">Azusa Music</div>
            <div class="about-ver">Version 20261227c</div>
          </div>
        </div>
        <div class="acc-note">Forked from ramax100/YT-Music-Mod, with thanks.</div>
        <div class="acc-note">Your playlists, favorites, history, and settings are stored in your Azusa account (Supabase) and synced across devices.</div>
      </section>
    </div>`;
  Account.bindSettings(view, () => viewSettings(view));
  view.querySelectorAll('[data-set-theme]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.setTheme === currentTheme()) return;
    toggleTheme(); // ganti tema + simpan lokal + sinkron ke akun
    view.querySelectorAll('[data-set-theme]').forEach((x) => {
      const on = x.dataset.setTheme === currentTheme();
      x.classList.toggle('on', on);
      x.setAttribute('aria-pressed', on);
    });
  }));
  view.querySelectorAll('[data-set-accent]').forEach((b) => b.addEventListener('click', () => {
    applyAccent(b.dataset.setAccent);
    Account.syncSettings();
    view.querySelectorAll('.accent-dot').forEach((d) => d.classList.toggle('on', d === b));
  }));
  view.querySelectorAll('[data-set-lang]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.setLang === LANG) return;
    store.set('lang', b.dataset.setLang);
    Account.syncSettings();
    location.reload();
  }));
  $('#set-backup', view).addEventListener('click', openBackupForm);
  $('#set-restore', view).addEventListener('click', openRestoreForm);
  const clearBtn = $('#set-clear-history', view);
  clearBtn.addEventListener('click', async () => {
    if (!clearBtn.dataset.armed) {
      clearBtn.dataset.armed = '1';
      clearBtn.textContent = LANG === 'id' ? 'Yakin? Klik lagi untuk hapus' : 'Sure? Click again to clear';
      setTimeout(() => {
        if (!clearBtn.isConnected) return;
        delete clearBtn.dataset.armed;
        clearBtn.textContent = LANG === 'id' ? 'Hapus riwayat putar' : 'Clear play history';
      }, 4000);
      return;
    }
    clearBtn.disabled = true;
    try {
      await Account.clearHistory(); // hapus baris history di Supabase dulu
      store.set('hist', []);
      store.set('stats', {});
      toast('Play history cleared');
      viewSettings(view);
    } catch (e) {
      console.warn('[pengaturan] hapus riwayat gagal:', e && e.message);
      toast('Could not clear play history');
      clearBtn.disabled = false;
    }
  });
}
const Library = {
  get favorites() { return cleanSongs(store.get('fav', []), BK_CAPS.favorites); },
  isFav(id) { return this.favorites.some((s) => s.videoId === id); },
  toggleFav(song) {
    let f = this.favorites;
    const added = !this.isFav(song.videoId);
    if (!added) { f = f.filter((s) => s.videoId !== song.videoId); toast('Removed from favorites'); }
    else { f.unshift(song); toast('Added to favorites'); }
    store.set('fav', f);
    Account.syncFav(song, added);
    updateLikeButtons();
    renderSidebarLibrary();
  },
  get playlists() { return cleanPlaylists(store.get('pls', [])); },
  createPlaylist(name) {
    const pls = this.playlists;
    const pl = { id: 'local_' + Date.now(), name, tracks: [] };
    pls.unshift(pl); store.set('pls', pls); renderSidebarLibrary(); Account.syncPlaylistCreate(pl); return pl;
  },
  addToPlaylist(pid, song) {
    const pls = this.playlists;
    const pl = pls.find((p) => p.id === pid);
    if (!pl) return;
    if (!pl.tracks.some((t) => t.videoId === song.videoId)) {
      pl.tracks.push(song);
      Account.syncTrackAdd(pid, song, pl.tracks.length - 1);
    }
    store.set('pls', pls);
  },
  removeFromPlaylist(pid, vid) {
    const pls = this.playlists;
    const pl = pls.find((p) => p.id === pid);
    if (!pl) return;
    pl.tracks = pl.tracks.filter((t) => t.videoId !== vid);
    store.set('pls', pls);
    Account.syncTrackRemove(pid, vid);
  },
  deletePlaylist(pid) { store.set('pls', this.playlists.filter((p) => p.id !== pid)); renderSidebarLibrary(); Account.syncPlaylistDelete(pid); },
  renamePlaylist(pid, name) {
    const n = String(name || '').trim();
    if (!n) return;
    const pls = this.playlists;
    const pl = pls.find((p) => p.id === pid);
    if (!pl) return;
    pl.name = n;
    store.set('pls', pls);
    renderSidebarLibrary();
    Account.syncPlaylistRename(pid, n);
  },
  moveInPlaylist(pid, from, dir) {
    const pls = this.playlists;
    const pl = pls.find((p) => p.id === pid);
    if (!pl) return false;
    const to = from + dir;
    if (to < 0 || to >= pl.tracks.length) return false;
    const [item] = pl.tracks.splice(from, 1);
    pl.tracks.splice(to, 0, item);
    store.set('pls', pls);
    Account.syncTrackOrder(pid);
    return true;
  },
  get saved() { return cleanSaved(store.get('sav', [])); },
  isSaved(browseId) { return this.saved.some((s) => s.browseId === browseId); },
  toggleSaved(item) {
    let sv = this.saved;
    const added = !this.isSaved(item.browseId);
    if (!added) { sv = sv.filter((s) => s.browseId !== item.browseId); toast('Removed from library'); }
    else { sv.unshift(item); toast('Saved to library'); }
    store.set('sav', sv);
    Account.syncSaved(item, added);
    renderSidebarLibrary();
  },
  get history() { return cleanHistory(store.get('hist', [])); },
  pushHistory(song) {
    let h = this.history.filter((s) => s.videoId !== song.videoId);
    h.unshift({ ...song, playedAt: Date.now() });
    store.set('hist', h.slice(0, 100));
    Account.syncHistory(song);
    // play stats (local scrobble)
    const st = cleanStats(store.get('stats', {}));
    const k = song.videoId;
    if (!st[k]) st[k] = { title: song.title, artist: song.artist || '', thumbnail: song.thumbnail, plays: 0, secs: 0, last: 0 };
    st[k].plays++; st[k].last = Date.now();
    st[k].title = song.title; st[k].thumbnail = song.thumbnail;
    store.set('stats', st);
  },
  get stats() { return cleanStats(store.get('stats', {})); },
  addListenTime(videoId, secs) {
    const st = cleanStats(store.get('stats', {}));
    if (st[videoId]) { st[videoId].secs += secs; store.set('stats', st); }
  },
};

/* ================= player state ================= */
const Player = {
  yt: null,
  ready: false,
  queue: [],
  index: -1,
  shuffle: false,
  repeat: 0, // 0 none, 1 all, 2 one
  lyrics: { synced: null, plain: null, source: null, lines: [] },
  lyricsBrowseId: null,
  relatedBrowseId: null,
  sleepTimer: null,
  speed: 1,
  sbSegments: [],
  sbEnabled: store.get('sb_on', true),
  autoplay: store.get('autoplay', true), // when on, a radio queue is built after the current song
  hq: store.get('yt_hq', false), // false = YouTube Music audio, true = YouTube max quality
  quality: 'hd720',
  muted: store.get('muted', false),
  preMuteVol: store.get('vol', 100), // volume to restore after unmute
  cued: false,
  context: '', // human label of where the queue came from (e.g. "Liked Songs")
  wantPlay: false, // true while the user intends playback; false after an explicit pause
  pipResumeTries: 0, // capped retries to resume a background-blocked play from the PiP control
  pending: null, // song shown in Now Playing while previous track keeps playing
  loadId: 0,
  mode: 'video', // pemutaran normal: iframe video selalu (mode Latar/proxy dimatikan)
  engine: 'video', // pemutar yang benar-benar jalan untuk lagu ini (fallback bisa beda)
  audio: null, // elemen <audio> mode latar
  _fallbackFor: null, // videoId yang stream-nya gagal -> iframe untuk lagu itu saja
  _pendingSeek: 0,
  nativeState: { vid: null, pos: 0, dur: 0, playing: false, at: 0 },
  get current() { return this.queue[this.index] || null; },
};

/* ================= mode latar (audio stream) =================
   Mode Video: iframe YouTube (di-pause Chrome saat keluar aplikasi).
   Mode Latar: <audio> stream langsung dari /api/stream — tetap jalan
   saat keluar aplikasi / layar mati, tanpa video. Semua kontrol
   lewat helper eng* di bawah agar dua engine berperilaku sama. */
function playMode() { return 'video'; } // mode Latar dimatikan; engine audio/proxy dormant
function nativeAvailable() {
  return navigator.userAgent.includes('AzusaApp')
    && typeof window !== 'undefined' && !!window.AzusaNative;
}
function isNativeEngine() { return Player.engine === 'native'; }
function isBgEngine() { return Player.engine === 'audio' || Player.engine === 'native'; }
function syncPlayModeUI() {
  document.body.classList.toggle('bg-mode', playMode() === 'audio' || isNativeEngine());
}
function stopNative() {
  try { if (window.AzusaNative) window.AzusaNative.stop(); } catch {}
  Player.nativeState.playing = false;
}
function ensureAudio() {
  if (Player.audio) return Player.audio;
  let a = document.getElementById('bg-audio');
  if (!a) {
    a = document.createElement('audio');
    a.id = 'bg-audio';
    a.preload = 'auto';
    a.hidden = true;
    document.body.appendChild(a);
  }
  Player.audio = a;
  a.addEventListener('play', () => {
    if (!isBgEngine()) return;
    document.body.classList.remove('paused');
    if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = 'playing'; } catch {} }
    renderPlayButtons();
  });
  a.addEventListener('pause', () => {
    if (!isBgEngine()) return;
    document.body.classList.add('paused');
    if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = 'paused'; } catch {} }
    renderPlayButtons();
  });
  a.addEventListener('ended', () => {
    if (!isBgEngine() || Player.cued) return;
    nextTrack(true);
  });
  a.addEventListener('loadedmetadata', () => {
    if (Player._pendingSeek > 0) {
      try { a.currentTime = Player._pendingSeek; } catch {}
      Player._pendingSeek = 0;
    }
    maybeRetryLyrics();
  });
  a.addEventListener('error', () => {
    if (!isBgEngine() || !a.getAttribute('src')) return;
    const s = Player.current;
    if (!s || a.dataset.vid !== s.videoId) return;
    if (a.dataset.trying === '1') return; // startAudio menangani fallback sumber
    if (Player._fallbackFor === s.videoId) return;
    setPotDiag('stream', 'stream-gagal', 'stream audio gagal diputar');
    fallbackToIframe(s, Player.loadId, engTime(), 'stream-gagal');
  });
  return a;
}
function stopAudio() {
  if (Player._proxyAbort) { try { Player._proxyAbort.abort(); } catch {} Player._proxyAbort = null; }
  const a = Player.audio;
  if (!a) return;
  try { a.pause(); a.removeAttribute('src'); a.load(); } catch {}
}
function engTime() {
  try {
    if (isNativeEngine()) {
      const ns = Player.nativeState;
      const extra = ns.playing ? ((Date.now() - ns.at) / 1000) * (Player.speed || 1) : 0;
      return Math.max(0, ns.pos + extra);
    }
    if (isBgEngine()) return (Player.audio && Player.audio.currentTime) || 0;
    return (Player.yt && Player.yt.getCurrentTime && Player.yt.getCurrentTime()) || 0;
  } catch { return 0; }
}
function engDur() {
  try {
    if (isNativeEngine()) return Player.nativeState.dur || 0;
    if (isBgEngine()) {
      const d = Player.audio && Player.audio.duration;
      return Number.isFinite(d) && d > 0 ? d : 0;
    }
    return (Player.yt && Player.yt.getDuration && Player.yt.getDuration()) || 0;
  } catch { return 0; }
}
function engPlaying() {
  try {
    if (isNativeEngine()) return !!Player.nativeState.playing;
    if (isBgEngine()) return !!(Player.audio && !Player.audio.paused && !Player.audio.ended);
    return !!(Player.yt && Player.ready && Player.yt.getPlayerState
      && typeof YT !== 'undefined' && Player.yt.getPlayerState() === YT.PlayerState.PLAYING);
  } catch { return false; }
}
function engSeek(t) {
  const target = Math.max(0, Number(t) || 0);
  try {
    if (isNativeEngine()) {
      Player.nativeState.pos = target;
      Player.nativeState.at = Date.now();
      try { window.AzusaNative.seekTo(Math.round(target * 1000)); } catch {}
    } else if (isBgEngine()) {
      const a = ensureAudio();
      try { a.currentTime = target; } catch {}
      if (a.readyState < 1) Player._pendingSeek = target;
    } else if (Player.yt && Player.ready) Player.yt.seekTo(target, true);
  } catch {}
}
function engPlay() {
  try {
    if (isNativeEngine()) {
      if (!Player.current || Player.nativeState.vid !== Player.current.videoId) {
        startCurrent({ keepHistory: true }); return;
      }
      try { window.AzusaNative.resume(); } catch {}
    } else if (isBgEngine()) {
      const a = ensureAudio();
      if (!a.getAttribute('src') && Player.current) { startCurrent({ keepHistory: true }); return; }
      const p = a.play();
      if (p && p.catch) p.catch(() => {});
    } else if (Player.yt && Player.ready) Player.yt.playVideo();
  } catch {}
}
function engPause() {
  try {
    if (isNativeEngine()) { try { window.AzusaNative.pause(); } catch {} }
    else if (isBgEngine()) { if (Player.audio) Player.audio.pause(); }
    else if (Player.yt && Player.ready) Player.yt.pauseVideo();
  } catch {}
}
function applyAudioSettings() {
  const a = ensureAudio();
  const vol = Player.muted ? 0 : Number(store.get('vol', 100));
  try { a.volume = Math.max(0, Math.min(1, vol / 100)); } catch {}
  try { a.playbackRate = Player.speed || 1; } catch {}
}
/* Diagnostik token latar: status mint terakhir + hasil stream,
   ditampilkan di Pengaturan -> Pemutaran. Tidak pernah menyimpan
   tokennya, hanya status/alasan singkat. */
let potDiag = (() => {
  try {
    const d = JSON.parse(localStorage.getItem('smw_pot_diag') || 'null');
    if (d && typeof d === 'object' && (d.mint || d.stream)) return { mint: d.mint || null, stream: d.stream || null };
    if (d && typeof d === 'object' && d.code) {
      // format lama satu-slot: tebak slotnya dari kodenya
      const slot = d.code.startsWith('mint') ? 'mint' : 'stream';
      return { mint: slot === 'mint' ? d : null, stream: slot === 'stream' ? d : null };
    }
  } catch { /* abaikan */ }
  return { mint: null, stream: null };
})();
function setPotDiag(slot, code, detail, ms) {
  potDiag[slot] = { code, detail: String(detail || code).slice(0, 160),
    ms: Number.isFinite(ms) ? Math.round(ms) : null, at: Date.now() };
  try { localStorage.setItem('smw_pot_diag', JSON.stringify(potDiag)); } catch { /* abaikan */ }
  const el = document.getElementById('set-pot-diag');
  if (el) el.textContent = potDiagText();
}
function potDiagText() {
  const label = LANG === 'id' ? 'Token latar' : 'Background token';
  const part = (d) => d ? `${d.detail}${d.ms != null ? `, ${d.ms} ms` : ''} (${d.code})` : null;
  const parts = [part(potDiag.mint), part(potDiag.stream)].filter(Boolean);
  return `${label}: ${parts.length ? parts.join('; ') : 'belum dicoba'}`;
}

/* Stream gagal: lagu ini saja diputar lewat iframe, lagu berikutnya
   tetap mencoba mode latar. Kode diagnostik ikut di toast. */
let bgFallbackToastShown = false;
function fallbackToIframe(song, loadId, startAt = 0, code) {
  const diagCode = code || (potDiag.stream && potDiag.stream.code) || 'stream-gagal';
  if (loadId !== Player.loadId) return;
  if (!Player.current || Player.current.videoId !== song.videoId) return;
  Player._fallbackFor = song.videoId;
  Player.engine = 'video';
  stopAudio();
  stopNative();
  syncPlayModeUI();
  if (!bgFallbackToastShown) {
    bgFallbackToastShown = true;
    toast(`Background stream unavailable (${diagCode}) — playing video instead`);
  }
  startIframe(song, loadId, startAt, Player.wantPlay);
}

/* --- poToken di-mint di browser user (ide Ari: "pake ip gw aja") ---
   Token server tidak mengangkat blokir IP datacenter Vercel, jadi
   mint dilakukan di Chrome HP user: IP residensial + browser asli.
   bgutils-js dimuat dari CDN hanya saat mode Latar dipakai; WAA
   (jnn-pa.googleapis.com) mengizinkan CORS dari origin ini
   (terverifikasi OPTIONS 2026-12-27), jadi tanpa proxy. Minter
   di-cache di memori 6 jam; gagal mint -> stream tanpa token. */
const POT_CDN = 'https://cdn.jsdelivr.net/npm/bgutils-js@4.0.3/dist/exports/';
const POT_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
let potMinter = null, potMinterAt = 0, potMintInFlight = null, potProgressShown = false;
async function createBrowserMinter() {
  const [{ BotGuardClient, getChallenge }, { WebPoMinter }, { GOOG_API_KEY }] = await Promise.all([
    import(POT_CDN + 'botguard.js'),
    import(POT_CDN + 'webpo.js'),
    import(POT_CDN + 'utils.js'),
  ]);
  const challenge = await getChallenge({ requestKey: POT_REQUEST_KEY, fetchFunction: fetch });
  let interpreter = challenge.interpreterJavascript
    && challenge.interpreterJavascript.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!interpreter && challenge.interpreterUrl) {
    const u = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
    interpreter = await (await fetch('https:' + u)).text();
  }
  if (!interpreter) throw new Error('no interpreter');
  new Function(interpreter)();
  const botguard = await BotGuardClient.create({
    globalName: challenge.globalName, globalObject: window, program: challenge.program,
  });
  const webPoSignalOutput = [];
  const botguardResponse = await botguard.snapshot({ webPoSignalOutput });
  const res = await fetch('https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json+protobuf',
      'x-goog-api-key': GOOG_API_KEY,
      'x-user-agent': 'grpc-web-javascript/0.1',
    },
    body: JSON.stringify([POT_REQUEST_KEY, botguardResponse]),
  });
  if (!res.ok) throw new Error('GenerateIT ' + res.status);
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = await res.json();
  if (!integrityToken) throw new Error('no integrity token');
  return WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
    webPoSignalOutput
  );
}
function potMintErrorDetail(e) {
  const m = String((e && e.message) || e || 'unknown');
  if (/GenerateIT \d+/.test(m)) return m.match(/GenerateIT \d+/)[0];
  if (/no interpreter/.test(m)) return 'interpreter BotGuard kosong';
  if (/no integrity token/.test(m)) return 'integrity token kosong';
  if (/import|Failed to fetch|NetworkError|Load failed/i.test(m)) return 'gagal memuat/menghubungi layanan token';
  return m.replace(/https?:\/\/\S+/g, '[url]').slice(0, 80);
}
async function mintBrowserPoToken(videoId) {
  const t0 = performance.now();
  const done = (t) => {
    if (t) setPotDiag('mint', 'mint-ok', `mint sukses (${String(t).length} karakter)`, performance.now() - t0);
    else setPotDiag('mint', 'mint-gagal', 'mint gagal: token kosong', performance.now() - t0);
    return t || null;
  };
  if (typeof window !== 'undefined' && window.__azusaMintPot) {
    try { return done(await window.__azusaMintPot(videoId)); } // hook tes jsdom
    catch (e) {
      setPotDiag('mint', 'mint-gagal', `mint gagal: ${potMintErrorDetail(e)}`, performance.now() - t0);
      return null;
    }
  }
  if (!potMinter && !potProgressShown) {
    potProgressShown = true;
    toast('Menyiapkan mode latar...');
  }
  const work = (async () => {
    if (!potMinter || Date.now() - potMinterAt > 6 * 60 * 60 * 1000) {
      if (!potMintInFlight) {
        potMintInFlight = createBrowserMinter()
          .then((m) => { potMinter = m; potMinterAt = Date.now(); return m; })
          .finally(() => { potMintInFlight = null; });
      }
      await potMintInFlight;
    }
    return potMinter.mintAsWebsafeString(videoId);
  })();
  // Jangan tahan pemutaran selamanya: 20 detik (jaringan HP lambat),
  // sesudah itu stream jalan tanpa token.
  const TIMEOUT = Symbol('pot-timeout');
  try {
    const t = await Promise.race([
      work,
      new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), 20000)),
    ]);
    if (t === TIMEOUT) {
      setPotDiag('mint', 'mint-gagal', 'mint gagal: timeout 20 detik', performance.now() - t0);
      return null;
    }
    return done(t);
  } catch (e) {
    setPotDiag('mint', 'mint-gagal', `mint gagal: ${potMintErrorDetail(e)}`, performance.now() - t0);
    return null;
  }
}
/* --- Proxy stream VM (solusi online mode Latar) ---
   IP VM lolos stream YouTube, Vercel datacenter ditolak. URL tunnel
   Pinggy berputar ~60 menit; watcher VM memperbarui
   public/proxy-url.json di repo, frontend membacanya dari raw
   GitHub (CORS * terverifikasi) dengan cache-bust + cache memori
   5 menit, jadi rotasi URL tidak menunggu deploy Vercel. */
const PROXY_CONFIG_URL = 'https://raw.githubusercontent.com/ariardana/Azusa-Music/main/public/proxy-url.json';
let proxyUrlCache = { url: null, at: 0 };
async function getProxyUrl() {
  if (typeof window !== 'undefined' && window.__azusaProxyUrl !== undefined) {
    return window.__azusaProxyUrl || null; // hook tes jsdom
  }
  if (proxyUrlCache.url && Date.now() - proxyUrlCache.at < 5 * 60 * 1000) {
    return proxyUrlCache.url;
  }
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 4000);
    const r = await fetch(`${PROXY_CONFIG_URL}?t=${Date.now()}`, { signal: c.signal, cache: 'no-store' });
    clearTimeout(t);
    if (!r.ok) throw new Error('config ' + r.status);
    const d = await r.json();
    const url = d && typeof d.url === 'string' ? d.url.replace(/\/+$/, '') : '';
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(url)) throw new Error('config url tidak valid');
    proxyUrlCache = { url, at: Date.now() };
    return url;
  } catch {
    return proxyUrlCache.url || null; // config gagal: pakai cache lama bila ada
  }
}
/* Pinggy free menyisipkan interstitial HTML untuk UA browser;
   header X-Pinggy-No-Screen menembusnya (terbukti 206 audio/mp4),
   tapi elemen <audio> tidak bisa kirim header. Jadi jalur proxy
   fetch() dulu dengan header itu, putar blob objectURL-nya.
   Cache blob LRU maks 3 lagu (skip balik tidak unduh ulang). */
const proxyBlobCache = new Map(); // videoId -> objectURL
async function fetchProxyBlobUrl(proxyUrl, videoId) {
  const hit = proxyBlobCache.get(videoId);
  if (hit) { proxyBlobCache.delete(videoId); proxyBlobCache.set(videoId, hit); return hit; }
  if (Player._proxyAbort) { try { Player._proxyAbort.abort(); } catch {} }
  const c = new AbortController();
  Player._proxyAbort = c;
  const t = setTimeout(() => c.abort(), 90000);
  try {
    const token = await Account.accessToken();
    const r = await fetch(`${proxyUrl}/stream?v=${encodeURIComponent(videoId)}`, {
      headers: {
        'X-Pinggy-No-Screen': 'true',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: c.signal,
    });
    if (!r.ok) throw new Error('proxy ' + r.status);
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (!ct.startsWith('audio/')) throw new Error('proxy bukan audio: ' + ct);
    const blob = await r.blob();
    if (!blob.size) throw new Error('proxy blob kosong');
    const url = URL.createObjectURL(blob);
    proxyBlobCache.set(videoId, url);
    while (proxyBlobCache.size > 3) {
      const oldest = proxyBlobCache.keys().next().value;
      if (oldest === videoId) break;
      try { URL.revokeObjectURL(proxyBlobCache.get(oldest)); } catch {}
      proxyBlobCache.delete(oldest);
    }
    return url;
  } finally {
    clearTimeout(t);
    if (Player._proxyAbort === c) Player._proxyAbort = null;
  }
}
/* Coba putar satu URL audio; true bila benar-benar jalan/termuat.
   Error listener global ditahan lewat dataset.trying agar fallback
   antar-sumber ditangani di sini, bukan langsung iframe. */
async function tryPlayAudioSrc(song, loadId, startAt, autoplay, url, source) {
  const a = ensureAudio();
  a.dataset.vid = song.videoId;
  a.dataset.source = source;
  a.dataset.trying = '1';
  Player._pendingSeek = startAt > 0 ? startAt : 0;
  a.src = url;
  applyAudioSettings();
  if (startAt > 0 && a.readyState >= 1) { try { a.currentTime = startAt; Player._pendingSeek = 0; } catch {} }
  const TIMEOUT = Symbol('audio-timeout');
  try {
    if (!autoplay) {
      const loaded = new Promise((resolve) => {
        const done = (v) => { cleanup(); resolve(v); };
        const onOk = () => done(true);
        const onErr = () => done(false);
        const cleanup = () => {
          a.removeEventListener('loadedmetadata', onOk);
          a.removeEventListener('canplay', onOk);
          a.removeEventListener('error', onErr);
        };
        a.addEventListener('loadedmetadata', onOk);
        a.addEventListener('canplay', onOk);
        a.addEventListener('error', onErr);
        if (a.readyState >= 1) done(true);
      });
      const ok = await Promise.race([
        loaded,
        new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), 12000)),
      ]);
      return ok === true;
    }
    const r = await Promise.race([
      a.play().then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), 12000)),
    ]);
    return r === true;
  } catch (e) {
    if (e && e.name === 'NotAllowedError') return 'not-allowed';
    return false;
  } finally {
    if (loadId === Player.loadId) a.dataset.trying = '';
  }
}
async function startAudio(song, loadId, startAt = 0, autoplay = true) {
  const a = ensureAudio();
  applyAudioSettings();
  const stale = () => loadId !== Player.loadId
    || !Player.current || Player.current.videoId !== song.videoId;
  const finish = (result) => {
    if (result === 'not-allowed') {
      Player.wantPlay = false;
      document.body.classList.add('paused');
      renderPlayButtons();
      toast('Tap play to start');
      return true;
    }
    if (!autoplay) renderPlayButtons();
    return result === true;
  };
  // 1) Proxy VM lebih dulu: satu-satunya sumber yang terbukti lolos.
  let proxyFailed = false;
  const proxyUrl = await getProxyUrl();
  if (stale()) return;
  if (proxyUrl) {
    let blobUrl = null;
    try { blobUrl = await fetchProxyBlobUrl(proxyUrl, song.videoId); } catch {}
    if (stale()) return;
    const r = blobUrl
      ? await tryPlayAudioSrc(song, loadId, startAt, autoplay, blobUrl, 'proxy')
      : false;
    if (stale()) return;
    if (r === true || r === 'not-allowed') {
      setPotDiag('stream', 'stream-ok', 'sumber proxy/vm, stream jalan');
      finish(r);
      return;
    }
    proxyFailed = true;
    proxyUrlCache = { url: null, at: 0 }; // URL mungkin basi: baca config segar lagu berikutnya
    setPotDiag('stream', 'proxy-gagal', 'sumber proxy/vm gagal, mencoba vercel');
    stopAudio();
  }
  // 2) Jalur existing: /api/stream Vercel + poToken browser.
  let data;
  const pot = await mintBrowserPoToken(song.videoId);
  if (stale()) return;
  try {
    data = await api(`/api/stream?v=${encodeURIComponent(song.videoId)}`
      + (pot ? `&pot=${encodeURIComponent(pot)}` : ''));
  } catch (e) {
    let code;
    const codes = e && e.data && Array.isArray(e.data.codes) && e.data.codes.length
      ? ` (${e.data.codes.join(', ')})` : '';
    if (!pot) {
      code = 'mint-gagal';
      setPotDiag('stream', (e && e.reason) || 'login-required',
        `sumber vercel ditolak server${codes}${proxyFailed ? '; proxy/vm juga gagal' : ''}`);
    } else if (e && e.data && e.data.potAttempted === false) {
      code = 'pot-format-ditolak';
      setPotDiag('stream', code, `sumber vercel: token terkirim (${pot.length} karakter) tapi tidak diakui server${codes}`);
    } else if (e && e.reason) {
      code = e.reason;
      setPotDiag('stream', code, code === 'pot-ditolak'
        ? `sumber vercel: token ditolak server${codes}${proxyFailed ? '; proxy/vm juga gagal' : ''}`
        : `sumber vercel ditolak server${codes}`);
    } else {
      code = 'stream-gagal';
      setPotDiag('stream', code, 'sumber vercel: stream gagal diambil');
    }
    fallbackToIframe(song, loadId, startAt, proxyFailed ? 'proxy-gagal' : code);
    return;
  }
  if (stale()) return;
  if (!data || !data.url) {
    setPotDiag('stream', 'stream-gagal', 'sumber vercel tidak memberi URL stream');
    fallbackToIframe(song, loadId, startAt, 'stream-gagal');
    return;
  }
  const r = await tryPlayAudioSrc(song, loadId, startAt, autoplay, data.url, 'vercel');
  if (stale()) return;
  if (r === true || r === 'not-allowed') {
    setPotDiag('stream', 'stream-ok',
      `sumber vercel, stream jalan ${pot ? 'dengan token' : 'tanpa token'}`);
    finish(r);
    return;
  }
  setPotDiag('stream', 'stream-gagal', 'sumber vercel: stream audio gagal diputar');
  fallbackToIframe(song, loadId, startAt, 'stream-gagal');
}
function parseDurSec(d) {
  if (typeof d === 'number') return d;
  const parts = String(d || '').split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
function startNative(song, loadId, startAt = 0, autoplay = true) {
  Player.nativeState = {
    vid: song.videoId, pos: startAt || 0,
    dur: parseDurSec(song.duration), playing: false, at: Date.now(),
  };
  try {
    window.AzusaNative.play(song.videoId, song.title || '',
      song.artist || song.subtitle || '', song.thumbnail || '');
    if (startAt > 0) window.AzusaNative.seekTo(Math.round(startAt * 1000));
    window.AzusaNative.setRate(Player.speed || 1);
    const vol = Player.muted ? 0 : Number(store.get('vol', 100));
    if (window.AzusaNative.setVolume) window.AzusaNative.setVolume(Math.max(0, Math.min(1, vol / 100)));
    if (!autoplay) window.AzusaNative.pause();
  } catch {
    fallbackToIframe(song, loadId, startAt);
  }
}
/* Event dari pemutar native Android (MediaPlayer/MediaSession/notifikasi). */
window.__azusaNativeEvent = (type, posMs, durMs) => {
  const ns = Player.nativeState;
  if (Number.isFinite(posMs)) { ns.pos = posMs / 1000; ns.at = Date.now(); }
  if (Number.isFinite(durMs) && durMs > 0) ns.dur = durMs / 1000;
  if (type === 'next') { if (!Player.cued) nextTrack(false); return; }
  if (type === 'prev') { if (!Player.cued) prevTrack(); return; }
  if (!isNativeEngine()) return;
  if (type === 'play') { Player.wantPlay = true; ns.playing = true; }
  else if (type === 'pause') { Player.wantPlay = false; ns.playing = false; }
  else if (type === 'playing') ns.playing = true;
  else if (type === 'paused') ns.playing = false;
  else if (type === 'ended') {
    ns.playing = false;
    if (!Player.cued) nextTrack(true);
    return;
  } else if (type === 'error') {
    ns.playing = false;
    const s = Player.current;
    if (s && Player._fallbackFor !== s.videoId) fallbackToIframe(s, Player.loadId, engTime());
    return;
  } else if (type !== 'time') return;
  document.body.classList.toggle('paused', !ns.playing);
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = ns.playing ? 'playing' : 'paused'; } catch {}
  }
  renderPlayButtons();
  maybeRetryLyrics();
};
function startIframe(song, loadId, startAt = 0, autoplay = true) {
  const tryPlay = () => {
    if (loadId !== Player.loadId) return;
    if (!Player.ready) return setTimeout(tryPlay, 300);
    Player.pipResumeTries = 0;
    if (autoplay) {
      Player.yt.loadVideoById({ videoId: song.videoId, startSeconds: startAt || 0, suggestedQuality: suggestedQuality() });
      Player.yt.setPlaybackRate(Player.speed);
      Player.yt.playVideo();
    } else {
      Player.yt.cueVideoById({ videoId: song.videoId, startSeconds: startAt || 0, suggestedQuality: suggestedQuality() });
      Player.yt.setPlaybackRate(Player.speed);
    }
    applyPlaybackQuality();
    setTimeout(applyPlaybackQuality, 400);
    setTimeout(applyPlaybackQuality, 1600);
  };
  tryPlay();
}
/* Ganti mode di Pengaturan; lagu yang jalan pindah pemutar di posisi sama. */
function setPlayMode(mode) {
  const next = 'video';
  if (next === Player.mode) { syncPlayModeUI(); return; }
  Player.mode = next;
  store.set('play_mode', next);
  Player._fallbackFor = null;
  syncPlayModeUI();
  updateQualityButton();
  if (Player.current && !Player.cued) {
    const pos = engTime();
    const wasPlaying = engPlaying() || Player.wantPlay;
    startCurrent({ startAt: pos, autoplay: wasPlaying, keepHistory: true });
  } else if (Player.current && Player.cued) {
    Player.engine = next;
    if (next === 'audio') { try { Player.yt && Player.yt.pauseVideo(); } catch {} }
    else stopAudio();
  }
}

/* Playback uses the official YouTube IFrame.
   Default: YouTube Music audio version (official audio / ATV) at hd720.
   Quality ON: YouTube max (1080p–4K) for the highest audio bitrate. */
const QUALITY_RANK = ['highres', 'hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny'];
const qualityRank = (q) => { const i = QUALITY_RANK.indexOf(q); return i < 0 ? 99 : i; };
function bestQuality() {
  if (!Player.yt || !Player.ready || !Player.yt.getAvailableQualityLevels) return 'highres';
  const levels = Player.yt.getAvailableQualityLevels() || [];
  return QUALITY_RANK.find((q) => levels.includes(q)) || levels[0] || 'highres';
}
function suggestedQuality() { return Player.hq ? 'highres' : 'hd720'; }
function applyPlaybackQuality() {
  if (!Player.yt || !Player.ready) return;
  if (Player.hq) {
    const best = bestQuality();
    Player.quality = best;
    try { Player.yt.setSize(1920, 1080); } catch {}
    try { Player.yt.setPlaybackQuality(best); } catch {}
    try { Player.yt.setPlaybackQualityRange(best, best); } catch {}
  } else {
    Player.quality = 'hd720';
    try { Player.yt.setSize(720, 720); } catch {}
    try { Player.yt.setPlaybackQuality('hd720'); } catch {}
    try { Player.yt.setPlaybackQualityRange('hd720', 'hd720'); } catch {}
  }
}
function updateQualityButton() {
  const btn = $('#np-quality');
  if (!btn) return;
  btn.classList.toggle('on', !!Player.hq);
  const span = btn.querySelector('span');
  if (span) span.textContent = Player.hq ? 'Max' : 'Quality';
  btn.title = Player.hq
    ? 'YouTube max quality — tap for YouTube Music audio'
    : 'YouTube Music audio — tap for YouTube max quality';
  document.body.classList.toggle('hq-audio', !!Player.hq);
  syncPlayModeUI();
  syncNpMore();
}
function toggleQuality() {
  if (playMode() === 'audio') { toast('Background mode is on — no video or floating widget'); return; }
  Player.hq = !Player.hq;
  store.set('yt_hq', Player.hq);
  updateQualityButton();
  toast(Player.hq ? 'YouTube max quality' : 'YouTube Music audio');
  if (Player.cued || !Player.yt || !Player.ready || !Player.current) {
    applyPlaybackQuality();
    return;
  }
  const t = (Player.yt.getCurrentTime && Player.yt.getCurrentTime()) || 0;
  Player.yt.loadVideoById({
    videoId: Player.current.videoId,
    startSeconds: t,
    suggestedQuality: suggestedQuality(),
  });
  applyPlaybackQuality();
  setTimeout(applyPlaybackQuality, 400);
  setTimeout(applyPlaybackQuality, 1600);
}

window.onYouTubeIframeAPIReady = () => {
  Player.yt = new YT.Player('yt-player', {
    height: '720', width: '720',
    host: 'https://www.youtube.com',
    playerVars: {
      playsinline: 1,
      controls: 0,
      disablekb: 1,
      origin: location.origin,
      modestbranding: 1,
      rel: 0,
      iv_load_policy: 3,
      fs: 0,
      vq: 'hd720',
    },
    events: {
      onReady: () => {
        Player.ready = true;
        applyVolumeUI(); // apply saved volume, honoring mute state
        applyPlaybackQuality();
        try {
          const iframe = Player.yt.getIframe && Player.yt.getIframe();
          if (iframe) iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share');
        } catch {}
      },
      onStateChange: (e) => {
        if (isBgEngine()) return; // iframe bukan pemutar aktif di mode latar
        if (e.data === YT.PlayerState.ENDED) {
          try {
            const vid = Player.yt.getVideoData && Player.yt.getVideoData().video_id;
            if (vid && Player.current && vid !== Player.current.videoId) return;
          } catch {}
          nextTrack(true);
        }
        if (e.data === YT.PlayerState.PLAYING) {
          setTimeout(maybeRetryLyrics, 600);
          applyPlaybackQuality();
          setTimeout(applyPlaybackQuality, 500);
          setTimeout(applyPlaybackQuality, 2000);
        }
        if (e.data === YT.PlayerState.BUFFERING) applyPlaybackQuality();
        if (e.data === YT.PlayerState.PLAYING) Player.pipResumeTries = 0;
        document.body.classList.toggle('paused', e.data !== YT.PlayerState.PLAYING);
        renderPlayButtons();
        syncPipVideo(); // keep the system PiP play/pause icon in step with the music
      },
      onPlaybackQualityChange: (e) => {
        if (!Player.hq) return;
        const best = bestQuality();
        if (e.data && qualityRank(e.data) > qualityRank(best)) applyPlaybackQuality();
      },
      onError: () => { if (isBgEngine()) return; toast('Track unavailable, skipping…'); setTimeout(() => nextTrack(true), 800); },
    },
  });
};
(() => { const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s); })();

function playSong(song, queue = null, index = null, context = '') {
  if (!song || !song.videoId) return;
  song = normalizeSong(song);
  Player._fallbackFor = null;
  Player.cued = false;
  Player.pending = null;
  Player.context = context || '';
  Player._npDismissed = false; // explicit new playback — allow the desktop panel to show
  if (queue) {
    Player.queue = queue.map((q) => ({ ...normalizeSong(q), _user: false }));
    let idx = index ?? queue.findIndex((q) => q.videoId === song.videoId);
    if (!Number.isFinite(idx) || idx < 0) idx = 0;
    Player.index = idx;
  } else { Player.queue = [{ ...song, _user: false }]; Player.index = 0; }
  startCurrent();
  if (!queue || queue.length <= 1) fetchQueue(song); // build radio queue
}

function userQueueCount() {
  return Player.queue.filter((q, i) => i > Player.index && q._user).length;
}
function alreadyQueued(videoId) {
  return Player.queue.some((q, i) => i > Player.index && q._user && q.videoId === videoId);
}
function queueSong(song, playNext = false) {
  if (!song || !song.videoId) return;
  const s = { ...normalizeSong(song), _user: true };
  if (!Player.current) { playSong(s); return; }
  if (!playNext && alreadyQueued(song.videoId)) {
    toast('Already in your queue');
    renderQueue();
    return;
  }
  if (playNext) {
    Player.queue.splice(Player.index + 1, 0, s);
    toast('Playing next');
  } else {
    let i = Player.index + 1;
    while (i < Player.queue.length && Player.queue[i]._user) i++;
    Player.queue.splice(i, 0, s);
    toast('Added to your queue');
  }
  renderQueue();
}
function removeQueued(i) {
  if (i === Player.index || i < 0 || i >= Player.queue.length) return;
  if (i < Player.index) Player.index--;
  Player.queue.splice(i, 1);
  renderQueue();
}
function clearUserQueue() {
  Player.queue = Player.queue.filter((q, i) => i <= Player.index || !q._user);
  renderQueue();
  toast('Queue cleared');
}
function slimSong(s) {
  if (!s || !s.videoId) return null;
  return {
    videoId: s.videoId,
    title: s.title || '',
    artist: s.artist || s.subtitle || '',
    thumbnail: s.thumbnail || '',
    duration: s.duration || '',
    playlistId: s.playlistId || '',
    _user: !!s._user,
  };
}
function persistQueue() {
  try {
    if (!Player.queue.length) {
      // Antrean kosong saat login = memang dikosongkan. Saat keluar,
      // qstate dipertahankan untuk login ulang akun yang sama.
      if (Account.user) localStorage.removeItem('smw_qstate');
      return;
    }
    const q = Player.queue.map(slimSong).filter(Boolean).slice(0, 80);
    store.set('qstate', {
      queue: q,
      index: Math.min(Math.max(0, Player.index), q.length - 1),
      shuffle: !!Player.shuffle,
      repeat: Player.repeat || 0,
      speed: Player.speed || 1,
      context: Player.context || '',
    });
  } catch {}
}
function restoreQueue() {
  const st = store.get('qstate', null);
  if (!st || !Array.isArray(st.queue) || !st.queue.length) return false;
  Player.queue = st.queue.map((s) => ({ ...normalizeSong(s), _user: !!s._user }));
  Player.index = Math.min(Math.max(0, Number(st.index) || 0), Player.queue.length - 1);
  Player.shuffle = !!st.shuffle;
  Player.repeat = (st.repeat === 1 || st.repeat === 2) ? st.repeat : 0;
  if (typeof st.speed === 'number' && st.speed > 0) Player.speed = st.speed;
  Player.context = typeof st.context === 'string' ? st.context : '';
  Player.cued = true;
  Player.pending = null;
  const s = Player.current;
  if (!s) return false;
  Player.engine = playMode();
  syncPlayModeUI();
  if (Player.engine === 'video') {
    const loadId = ++Player.loadId;
    const tryCue = () => {
      if (loadId !== Player.loadId) return;
      if (!Player.ready) return setTimeout(tryCue, 300);
      try {
        Player.yt.cueVideoById({ videoId: s.videoId, suggestedQuality: suggestedQuality() });
        Player.yt.setPlaybackRate(Player.speed);
      } catch {}
    };
    tryCue();
  }
  renderNowPlaying();
  renderQueue();
  updateLikeButtons();
  renderPlayButtons();
  $('#miniplayer').classList.remove('hidden');
  document.body.classList.add('has-player', 'paused');
  document.title = `${s.title} • Azusa Music`;
  applyTint(s.videoId || s.title);
  const shOn = Player.shuffle;
  $('#mini-shuffle') && $('#mini-shuffle').classList.toggle('on', shOn);
  $('#np-shuffle') && $('#np-shuffle').classList.toggle('on', shOn);
  const on = Player.repeat > 0;
  const ic = icon(Player.repeat === 2 ? 'i-repeat-1' : 'i-repeat');
  [$('#mini-repeat'), $('#np-repeat')].forEach((b) => {
    if (!b) return;
    b.classList.toggle('on', on);
    b.innerHTML = ic;
  });
  const sp = $('#np-speed span');
  if (sp) sp.textContent = Player.speed + '×';
  return true;
}
function moveQueued(i, dir) {
  const to = i + dir;
  if (!Number.isFinite(i) || i <= Player.index || to <= Player.index) return;
  if (to >= Player.queue.length) return;
  if (!Player.queue[i] || !Player.queue[i]._user) return;
  if (!Player.queue[to] || !Player.queue[to]._user) return;
  const [item] = Player.queue.splice(i, 1);
  Player.queue.splice(to, 0, item);
  renderQueue();
}

function startCurrent(opts = {}) {
  const startAt = Math.max(0, Number(opts.startAt) || 0);
  const autoplay = opts.autoplay !== false;
  Player.cued = false;
  Player.pending = null;
  const s = Player.current;
  if (!s) return;
  const loadId = ++Player.loadId;
  Player.wantPlay = autoplay;
  Player.pipResumeTries = 0;
  if (false && nativeAvailable() && Player._fallbackFor !== s.videoId) { // native dormant
    Player.engine = 'native';
    try { if (Player.yt && Player.ready) Player.yt.pauseVideo(); } catch {}
    stopAudio();
    document.body.classList.toggle('paused', !autoplay);
    startNative(s, loadId, startAt, autoplay);
  } else if (playMode() === 'audio' && Player._fallbackFor !== s.videoId) {
    Player.engine = 'audio';
    try { if (Player.yt && Player.ready) Player.yt.pauseVideo(); } catch {}
    stopNative();
    document.body.classList.toggle('paused', !autoplay);
    startAudio(s, loadId, startAt, autoplay);
  } else {
    Player.engine = 'video';
    stopAudio();
    stopNative();
    startIframe(s, loadId, startAt, autoplay);
  }
  syncPlayModeUI();
  if (!opts.keepHistory) Library.pushHistory(s);
  if (!opts.keepHistory) {
    Player.lyrics = { synced: null, plain: null, source: null, lines: [] };
    Player._lyricsRetried = false;
    Player._lyricsDur = 0;
    lastLyricIdx = -1;
    syncFloatLyric('');
  }
  autoOpenNowPlayingDesktop(); // desktop: reveal the side panel when playback starts
  renderNowPlaying();
  renderQueue();
  updateLikeButtons();
  $('#miniplayer').classList.remove('hidden');
  document.body.classList.add('has-player');
  document.title = `${s.title} • Azusa Music`;
  applyTint(s.videoId || s.title);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.title, artist: s.artist || '',
      artwork: s.thumbnail ? [{ src: s.thumbnail, sizes: '544x544' }] : [],
    });
    const setHandler = (action, fn) => {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch {} // ignore unsupported actions
    };
    setHandler('previoustrack', prevTrack);
    setHandler('nexttrack', () => nextTrack(false));
    // Route OS/PiP/lock-screen play & pause through the same intent-aware path
    // as the in-app buttons, so wantPlay is set and the background-resume loop
    // can retry a play the browser refuses while the page is hidden.
    setHandler('play', userPlay);
    setHandler('pause', userPause);
    setHandler('seekto', (d) => { if (d && Number.isFinite(d.seekTime)) engSeek(d.seekTime); });
    setHandler('seekbackward', (d) => engSeek(engTime() - ((d && d.seekOffset) || 10)));
    setHandler('seekforward', (d) => engSeek(engTime() + ((d && d.seekOffset) || 10)));
    setHandler('stop', userPause);
    try { navigator.mediaSession.playbackState = autoplay ? 'playing' : 'paused'; } catch {}
  }
  if (!opts.keepHistory) loadLyrics(s);
  if (!opts.keepHistory) loadSponsorBlock(s.videoId);
  // refresh related tab lazily
  Player.relatedBrowseId = null; // stale — belongs to the previous song until fetchQueue returns
  Player.lyricsBrowseId = null;
  $('#related-list').innerHTML = '<div class="loading-note">Loading…</div>';
  Player._relatedLoaded = false;
  // if the Related tab is currently open, reload it right away for the new song
  // (small delay so fetchQueue for the new song has started first)
  if ($('#np-related').classList.contains('active') && !$('#nowplaying').classList.contains('hidden')) {
    setTimeout(() => loadRelated(true), 150);
  }
}

async function fetchQueue(song) {
  const vid = song && song.videoId;
  const loadId = Player.loadId;
  Player._queueFetching = true;
  try {
    const d = await api(`/api/next?videoId=${encodeURIComponent(song.videoId)}${song.playlistId ? `&playlistId=${encodeURIComponent(song.playlistId)}` : ''}`);
    if (Player.cued || loadId !== Player.loadId) return;
    if (!vid || !Player.current || Player.current.videoId !== vid) return;
    Player.lyricsBrowseId = d.lyricsBrowseId;
    Player.relatedBrowseId = d.relatedBrowseId;
    // Autoplay off: skip building the radio queue (lyrics/related still load above).
    if (Player.autoplay && d.queue && d.queue.length > 1) {
      const current = Player.current;
      const userUpcoming = Player.queue.filter((q, i) => i > Player.index && q._user);
      const radio = d.queue
        .filter((q) => q.videoId && q.videoId !== (current && current.videoId))
        .filter((q) => !userUpcoming.some((u) => u.videoId === q.videoId))
        .map((q) => ({ ...normalizeSong(q), artist: q.artist, _user: false }));
      Player.queue = [current, ...userUpcoming, ...radio].filter(Boolean);
      Player.index = 0;
      renderQueue();
    }
    if (!Player.lyrics.synced && !Player.lyrics.plain) loadLyrics(Player.current, { silent: true });
  } catch (e) { console.warn('queue fail', e); }
  finally {
    if (loadId === Player.loadId) Player._queueFetching = false;
  }
}

function nextTrack(auto) {
  if (Player.cued) {
    if (auto) return;
    togglePlay();
    return;
  }
  if (Player.repeat === 2 && auto) { engSeek(0); engPlay(); return; }
  if (!Player.queue.length) return;
  let ni;
  if (Player.shuffle) {
    const userNext = Player.queue.findIndex((q, i) => i > Player.index && q._user);
    if (userNext >= 0) ni = userNext;
    else {
      const others = Player.queue.map((_, i) => i).filter((i) => i !== Player.index);
      if (!others.length) {
        if (Player.repeat === 1) ni = Player.index;
        else return;
      } else ni = others[Math.floor(Math.random() * others.length)];
    }
  } else ni = Player.index + 1;
  if (ni >= Player.queue.length) {
    if (Player.repeat === 1) ni = 0;
    else return;
  }
  Player.index = ni;
  startCurrent();
}
function prevTrack() {
  if (Player.cued) { togglePlay(); return; }
  if (engTime() > 4) { engSeek(0); return; }
  if (Player.index > 0) { Player.index--; startCurrent(); }
  else engSeek(0);
}
/* Explicit intent. userPlay/userPause record what the user wants so the PiP
   background-resume loop never fights a deliberate pause. */
function userPlay() {
  if (!Player.current) return;
  if (Player.cued) { togglePlay(); return; }
  Player.wantPlay = true;
  Player.pipResumeTries = 0;
  engPlay();
}
function userPause() {
  Player.wantPlay = false;
  engPause();
}
function togglePlay() {
  if (!Player.current) return;
  if (Player.cued) {
    const s = Player.current;
    const hasRadio = Player.queue.some((q, i) => i > Player.index && !q._user);
    startCurrent();
    if (!hasRadio) fetchQueue(s);
    return;
  }
  if (engPlaying()) userPause();
  else userPlay();
}
function playPendingSong() {
  const s = Player.pending;
  if (!s || !s.videoId) return togglePlay();
  Player.pending = null;
  Player.context = ''; // picked a standalone song — no collection context
  const userUpcoming = Player.queue.filter((q, i) => i > Player.index && q._user);
  Player.queue = [{ ...normalizeSong(s), _user: false }, ...userUpcoming];
  Player.index = 0;
  startCurrent();
  fetchQueue(s);
}
function toggleNowPlayingPlay() {
  if (isPreviewing()) {
    playPendingSong();
    return;
  }
  togglePlay();
}

/* progress loop */
let _lastTick = null;
setInterval(() => {
  if (!Player.current) return;
  if (!isBgEngine() && (!Player.yt || !Player.ready)) return;
  const cur = engTime();
  // local scrobble: accumulate listen time while playing
  const playing = engPlaying();
  const now = Date.now();
  if (playing && _lastTick) Library.addListenTime(Player.current.videoId, Math.min(2, (now - _lastTick) / 1000));
  _lastTick = now;
  const dur = engDur();
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && dur > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: dur, position: Math.min(cur, dur), playbackRate: Player.speed || 1,
      });
    } catch {}
  }
  // SponsorBlock auto-skip
  if (playing && Player.sbEnabled && Player.sbSegments.length) {
    const seg = Player.sbSegments.find((g) => cur >= g.start && cur < g.end - 0.3);
    if (seg) {
      // if the segment runs to (near) the end of the track, don't seek past it —
      // just advance to the next track instead of landing in dead air
      if (dur && seg.end >= dur - 1) {
        nextTrack(true);
      } else {
        engSeek(seg.end);
        toast(`⏩ Skipped ${seg.category.replace(/_/g, ' ')} (SponsorBlock)`);
      }
    }
  }
  const pct = dur ? (cur / dur) * 100 : 0;
  $('#mini-progress-fill').style.width = pct + '%';
  const knob = $('.pb-knob');
  if (knob) knob.style.left = pct + '%';
  $('#mini-cur').textContent = fmtTime(cur);
  $('#mini-dur').textContent = fmtTime(dur);
  if (!isPreviewing() && !seekDragging) {
    $('#np-range').value = dur ? Math.round((cur / dur) * 1000) : 0;
    $('#np-cur').textContent = fmtTime(cur);
    $('#np-dur').textContent = fmtTime(dur);
  }
  if (!isPreviewing()) updateLyricHighlight(cur);
  syncFloatProgress(pct);
  if (Player.floatOn) drawPipFrame(); // reads current time itself; no arg needed
}, 400);

function renderPlayButtons() {
  const actuallyPlaying = engPlaying();
  const preview = isPreviewing();
  $('#mini-play').innerHTML = icon(actuallyPlaying ? 'i-pause' : 'i-play');
  $('#np-play').innerHTML = icon(!preview && actuallyPlaying ? 'i-pause' : 'i-play');
  const pn = $('#np-playnext');
  const qa = $('#np-queueadd');
  if (pn) pn.classList.toggle('hidden', !preview);
  if (qa) qa.classList.toggle('hidden', !preview);
  syncFloatWidget();
}

/* ================= SponsorBlock / votes / speed / video ================= */
let sbReqId = 0; // guards against a stale response overwriting a newer song's segments
async function loadSponsorBlock(videoId) {
  const myReq = ++sbReqId;
  Player.sbSegments = [];
  if (!videoId) return;
  try {
    const d = await api(`/api/sponsorblock?videoId=${encodeURIComponent(videoId)}`);
    // a newer song started while we were fetching — drop this response
    if (myReq !== sbReqId) return;
    if (!Player.current || Player.current.videoId !== videoId) return;
    Player.sbSegments = Array.isArray(d.segments) ? d.segments : [];
    if (Player.sbSegments.length && Player.sbEnabled) toast(`SponsorBlock: ${Player.sbSegments.length} segment(s) will be skipped`);
  } catch {}
}
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
function cycleSpeed() {
  const i = SPEEDS.indexOf(Player.speed);
  Player.speed = SPEEDS[(i + 1) % SPEEDS.length];
  if (Player.yt && Player.ready) Player.yt.setPlaybackRate(Player.speed);
  if (Player.audio) { try { Player.audio.playbackRate = Player.speed; } catch {} }
  if (window.AzusaNative) { try { window.AzusaNative.setRate(Player.speed); } catch {} }
  $('#np-speed span').textContent = Player.speed + '×';
  persistQueue();
  toast(`Speed: ${Player.speed}×`);
}
function toggleSB() {
  Player.sbEnabled = !Player.sbEnabled;
  store.set('sb_on', Player.sbEnabled);
  $('#np-sb').classList.toggle('on', Player.sbEnabled);
  syncNpMore();
  toast(Player.sbEnabled ? 'SponsorBlock on' : 'SponsorBlock off');
}
function toggleAutoplay() {
  Player.autoplay = !Player.autoplay;
  store.set('autoplay', Player.autoplay);
  if (Player.autoplay) {
    // turning on: build a radio queue for the current song if there's none yet
    const hasRadio = Player.queue.some((q, i) => i > Player.index && !q._user);
    if (Player.current && !hasRadio && !Player.cued) fetchQueue(Player.current);
  } else {
    // turning off: drop upcoming radio tracks, keep the user's manual queue
    const kept = Player.queue.filter((q, i) => i <= Player.index || q._user);
    Player.index = kept.indexOf(Player.current);
    if (Player.index < 0) Player.index = 0;
    Player.queue = kept;
    renderQueue();
  }
  syncNpMore();
  toast(Player.autoplay ? 'Autoplay on' : 'Autoplay off');
}

/* ================= lyrics ================= */
let lyricsReqId = 0; // guard against out-of-order responses on fast skips
async function loadLyrics(song, { silent = false } = {}) {
  if (!song) return;
  const myReq = ++lyricsReqId;
  const durationSec = Math.round(engDur() || 0);
  Player._lyricsDur = durationSec;
  const artist = [song.artist, song.artists && song.artists[0] && song.artists[0].name, song.subtitle]
    .map((x) => String(x || '').split('•')[0].replace(/\s*-\s*topic$/i, '').trim())
    .find((x) => x && !looksLikePlays(x)) || '';
  const title = displayTitle(song.title) || song.title;
  if (!silent && !Player.lyrics.synced && !Player.lyrics.plain) {
    $('#lyrics-container').innerHTML = '<div class="lyrics-empty">Looking for lyrics…</div>';
  }
  try {
    const d = await api(`/api/lyrics?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}&duration=${durationSec}&browseId=${encodeURIComponent(Player.lyricsBrowseId || '')}`);
    if (myReq !== lyricsReqId) return; // a newer request superseded us
    // never downgrade: keep existing synced lyrics if the retry found less
    if (Player.lyrics.synced && !d.synced) return;
    Player.lyrics = { ...d, lines: d.synced ? parseLRC(d.synced) : [] };
  } catch {
    if (myReq !== lyricsReqId) return;
    if (!Player.lyrics.synced && !Player.lyrics.plain) Player.lyrics = { synced: null, plain: null, source: null, lines: [] };
  }
  renderLyrics();
}
/* retry once the real duration is known (player loaded after first attempt),
   or when the first attempt found nothing */
function maybeRetryLyrics() {
  const s = Player.current;
  if (!s) return;
  const dur = Math.round(engDur() || 0);
  if (!dur) return;
  const noLyrics = !Player.lyrics.synced && !Player.lyrics.plain;
  const durChanged = Math.abs(dur - (Player._lyricsDur || 0)) > 2;
  if ((noLyrics || (durChanged && !Player.lyrics.synced)) && !Player._lyricsRetried) {
    Player._lyricsRetried = true;
    loadLyrics(s, { silent: true });
  }
}
function parseLRC(lrc) {
  const lines = [];
  for (const raw of String(lrc || '').split('\n')) {
    const m = raw.match(/\[(\d+):(\d+)(?:[.:](\d+))?\](.*)/);
    if (!m) continue;
    const frac = m[3] ? Number(`0.${m[3]}`) : 0;
    lines.push({ t: parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + frac, text: (m[4] || '').trim() });
  }
  return lines.sort((a, b) => a.t - b.t);
}
function renderLyrics() {
  const c = $('#lyrics-container');
  const src = $('#lyrics-source');
  const L = Player.lyrics;
  if (L.lines.length) {
    c.innerHTML = L.lines.map((l, i) => `<div class="lyric-line" data-i="${i}" data-t="${l.t}">${esc(l.text) || '♪'}</div>`).join('');
    $$('.lyric-line', c).forEach((el) => el.addEventListener('click', () => { engSeek(parseFloat(el.dataset.t)); userPlay(); }));
  } else if (L.plain) {
    c.innerHTML = `<div class="lyric-plain">${esc(L.plain)}</div>`;
  } else {
    c.innerHTML = `<div class="lyrics-empty">No lyrics found for this track<br><br>
      <button class="pill-btn" id="lyrics-retry">${icon('i-repeat')}<span>Try again</span></button></div>`;
    const rb = $('#lyrics-retry', c);
    if (rb) rb.addEventListener('click', () => {
      Player._lyricsRetried = false;
      loadLyrics(Player.current);
    });
  }
  src.textContent = L.source ? `Lyrics provided by ${L.source}` : '';
  lastLyricIdx = -1;
  if (L.lines.length) {
    $('#np-lyric-preview').textContent = '';
    syncFloatLyric('');
  } else if (L.plain) {
    const first = String(L.plain).split('\n').map((x) => x.trim()).find(Boolean) || '';
    $('#np-lyric-preview').textContent = first;
    syncFloatLyric(first);
  } else {
    $('#np-lyric-preview').textContent = '';
    syncFloatLyric('');
  }
}
let lastLyricIdx = -1;
function updateLyricHighlight(cur) {
  const L = Player.lyrics;
  if (!L.lines.length) return;
  let idx = -1;
  for (let i = 0; i < L.lines.length; i++) { if (cur >= L.lines[i].t - 0.2) idx = i; else break; }
  if (idx === lastLyricIdx) return;
  lastLyricIdx = idx;
  const c = $('#lyrics-container');
  $$('.lyric-line', c).forEach((el, i) => {
    el.classList.toggle('active', i === idx);
    el.classList.toggle('past', i < idx);
  });
  const active = c.querySelector('.lyric-line.active');
  if (active && $('#np-lyrics').classList.contains('active')) active.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const line = idx >= 0 ? L.lines[idx].text : '';
  $('#np-lyric-preview').textContent = line;
  syncFloatLyric(line);
}

/* ================= now playing UI ================= */
function renderNowPlaying() {
  const mini = Player.current;
  const np = Player.pending || Player.current;
  if (mini) {
    $('#mini-art').src = mini.thumbnail || '';
    const mt = $('#mini-title');
    const ma = $('#mini-artist');
    const title = displayTitle(mini.title) || mini.title || '';
    mt.textContent = title;
    mt.title = title;
    const artist = mini.artist || mini.subtitle || '';
    ma.textContent = artist;
    ma.title = artist;
    ma.classList.toggle('linkish', !!(songArtistBrowseId(mini) || artist.trim()));
    coverAccent(mini.thumbnail || ''); // tint the player bar from the playing track's art
  } else {
    coverAccent('');
  }
  if (!np) return;
  $('#np-art').src = safeCover(np.thumbnail) || COVER_PH;
  $('#np-title').textContent = np.title;
  const artEl = $('#np-artist');
  artEl.textContent = np.artist || np.subtitle || '';
  artEl.classList.toggle('linkish', !!(songArtistBrowseId(np) || (np.artist || '').trim()));
  $('#np-bg').style.backgroundImage = np.thumbnail ? `url("${np.thumbnail}")` : 'none';
  npAccent(np.thumbnail || ''); // tint the Now Playing screen from the displayed track
  syncFloatWidget();
}
function updateLikeButtons() {
  const mini = Player.current;
  const np = Player.pending || Player.current;
  const miniLiked = mini && Library.isFav(mini.videoId);
  const npLiked = np && Library.isFav(np.videoId);
  $('#mini-like').innerHTML = icon(miniLiked ? 'i-heart-f' : 'i-heart-o');
  $('#mini-like').classList.toggle('liked', !!miniLiked);
  $('#np-like').innerHTML = icon(npLiked ? 'i-heart-f' : 'i-heart-o') + `<span>${npLiked ? 'Favorited' : 'Favorite'}</span>`;
  $('#np-like').classList.toggle('liked', !!npLiked);
  renderSidebarLibrary();
}
function renderSideQueue() {
  const el = $('#side-queue');
  const clr = $('#side-q-clear');
  if (!el) return;
  const n = userQueueCount();
  if (clr) clr.classList.toggle('hidden', n === 0);
  if (!Player.current) {
    el.innerHTML = '<div class="sq-empty">Play a song, then tap the queue icon to add tracks here.</div>';
    return;
  }
  const upcoming = [];
  Player.queue.forEach((q, i) => { if (i > Player.index) upcoming.push({ q, i }); });
  const user = upcoming.filter((x) => x.q._user);
  const now = Player.current;
  let html = `<div class="sq-sec">Now playing</div>
    <button type="button" class="sq-row now" data-qi="${Player.index}">
      ${coverHTML(now.thumbnail, 'sq')}
      <span class="sq-meta"><span class="sq-t">${esc(now.title)}</span><br><span class="sq-s">${esc(now.artist || now.subtitle || '')}</span></span>
    </button>`;
  if (user.length) {
    html += `<div class="sq-sec">Your queue · ${user.length}</div>`;
    html += user.map(({ q, i }, n) => `<button type="button" class="sq-row" data-qi="${i}">
      <span class="sq-n">${n + 1}</span>
      ${coverHTML(q.thumbnail, 'sq')}
      <span class="sq-meta"><span class="sq-t">${esc(q.title)}</span><br><span class="sq-s">${esc(q.artist || q.subtitle || '')}</span></span>
    </button>`).join('');
  } else {
    html += `<div class="sq-empty">Your queue is empty. Tap ${icon('i-queue')} on a song.</div>`;
  }
  el.innerHTML = html;
  $$('.sq-row', el).forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.qi);
    if (!Number.isFinite(idx) || idx < 0) return;
    if (idx === Player.index) {
      openNowPlaying();
      switchNPTab('player');
      return;
    }
    Player.index = idx;
    startCurrent();
  }));
}
function updateQueueTab() {
  const n = userQueueCount();
  $$('.np-tab').forEach((t) => {
    if (t.dataset.nptab !== 'queue') return;
    const ic = t.querySelector('svg');
    t.innerHTML = (ic ? ic.outerHTML : icon('i-queue')) + (n ? `Queue · ${n}` : 'Queue');
  });
  [$('#mini-queue'), $('#mini-queue-m')].forEach((b) => {
    if (!b) return;
    b.classList.toggle('has-q', n > 0);
    b.title = n ? `Queue · ${n}` : 'Queue';
  });
}
function renderQueue() {
  updateQueueTab();
  renderSideQueue();
  persistQueue();
  const el = $('#queue-list');
  if (!el) return;
  if (!Player.queue.length) {
    el.innerHTML = `<div class="q-empty">
      <div class="q-empty-title">Queue is empty</div>
      <div class="q-empty-s">Tap the queue icon on any song to add it here. Songs you add play before radio.</div>
    </div>`;
    persistQueue();
    return;
  }
  const upcoming = [];
  Player.queue.forEach((q, i) => { if (i > Player.index) upcoming.push({ q, i }); });
  const user = upcoming.filter((x) => x.q._user);
  const radio = upcoming.filter((x) => !x.q._user);
  const now = Player.current;
  let html = '';
  if (Player.context) {
    html += `<div class="q-context">Playing from <b>${esc(Player.context)}</b></div>`;
  }
  html += `<div class="q-note">${Player.autoplay ? 'Your queue plays first. Radio fills in after.' : 'Your queue plays first. Autoplay is off, so playback stops when it ends.'}</div>`;
  if (now) {
    html += `<div class="q-head">Now playing</div>${trackRowHTML({ ...now, qi: Player.index }, true)}`;
  }
  if (user.length) {
    html += `<div class="q-head q-head-row"><span>Your queue · ${user.length}</span><button type="button" class="q-clear" id="q-clear">Clear</button></div>`;
    html += user.map(({ q, i }, n) => {
      const up = n === 0 ? ' disabled' : '';
      const dn = n === user.length - 1 ? ' disabled' : '';
      return trackRowHTML({ ...q, qi: i, qn: n + 1 }, false,
        `<button class="tbtn btn-qup" data-qi="${i}" title="Move up"${up}>${icon('i-chev-up')}</button>` +
        `<button class="tbtn btn-qdn" data-qi="${i}" title="Move down"${dn}>${icon('i-chev-down')}</button>` +
        `<button class="tbtn btn-qrm" data-qi="${i}" title="Remove from queue">${icon('i-x')}</button>`);
    }).join('');
  } else {
    html += `<div class="q-head">Your queue</div><div class="q-hint">Nothing queued yet — tap the queue icon on a song, or Play next on Now Playing.</div>`;
  }
  if (radio.length) {
    html += `<div class="q-head">From radio · ${radio.length}</div>`;
    html += radio.map(({ q, i }) => trackRowHTML({ ...q, qi: i, qRadio: true }, false)).join('');
  }
  el.innerHTML = html;
  $$('.track', el).forEach((row) => {
    let it;
    try { it = JSON.parse(row.dataset.item); } catch { return; }
    row.addEventListener('click', (e) => {
      if (e.target.closest('.tbtn')) return;
      const idx = Number(row.dataset.qi);
      if (Number.isFinite(idx) && idx >= 0) { Player.index = idx; startCurrent(); }
    });
    const favBtn = $('.btn-fav', row);
    if (favBtn) favBtn.addEventListener('click', (e) => { e.stopPropagation(); Library.toggleFav(songFromItem(it)); favBtn.innerHTML = icon(Library.isFav(it.videoId) ? 'i-heart-f' : 'i-heart-o'); });
    const addBtn = $('.btn-addpl', row);
    if (addBtn) addBtn.addEventListener('click', (e) => { e.stopPropagation(); openAddToPlaylist(songFromItem(it)); });
    const qBtn = $('.btn-queue', row);
    if (qBtn) qBtn.addEventListener('click', (e) => { e.stopPropagation(); queueSong(songFromItem(it)); });
    const dlBtn = $('.btn-dl', row);
    if (dlBtn) dlBtn.addEventListener('click', (e) => { e.stopPropagation(); downloadSong(songFromItem(it)); });
    const moreBtn = $('.btn-more', row);
    if (moreBtn) moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const qi = Number(row.dataset.qi);
      openSongMenu(songFromItem(it), { qi: Number.isFinite(qi) ? qi : undefined });
    });
  });
  $$('.btn-qrm', el).forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); removeQueued(Number(b.dataset.qi)); }));
  $$('.btn-qup', el).forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); moveQueued(Number(b.dataset.qi), -1); }));
  $$('.btn-qdn', el).forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); moveQueued(Number(b.dataset.qi), 1); }));
  if (window.matchMedia('(min-width: 861px)').matches) {
    $$('.track.q-user', el).forEach((row) => {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', row.dataset.qi);
        e.dataTransfer.effectAllowed = 'move';
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => row.classList.remove('dragging'));
      row.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; row.classList.add('drag-over'); });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const from = Number(e.dataTransfer.getData('text/plain'));
        const to = Number(row.dataset.qi);
        if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return;
        if (from <= Player.index || to <= Player.index) return;
        if (!Player.queue[from] || !Player.queue[from]._user || !Player.queue[to] || !Player.queue[to]._user) return;
        const [item] = Player.queue.splice(from, 1);
        Player.queue.splice(to, 0, item);
        renderQueue();
      });
    });
  }
  const clr = $('#q-clear', el);
  if (clr) clr.addEventListener('click', clearUserQueue);
  persistQueue();
}
async function loadRelated(force = false) {
  const el = $('#related-list');
  if (!el) return;
  const song = Player.current;
  if (!song) { el.innerHTML = '<div class="loading-note">Play a song first</div>'; return; }
  if (Player._relatedLoaded && !force) return;
  Player._relatedLoaded = true;
  el.innerHTML = '<div class="loading-note">Loading…</div>';

  const vid = song.videoId;
  const sameSong = () => Player.current && Player.current.videoId === vid;

  for (let i = 0; i < 16 && !Player.relatedBrowseId && sameSong(); i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (!Player._queueFetching && i >= 3 && !Player.relatedBrowseId) break;
  }
  if (!sameSong()) { Player._relatedLoaded = false; return; }

  const renderFail = () => {
    Player._relatedLoaded = false;
    el.innerHTML = `<div class="loading-note">Couldn't load related content<br><br>
      <button class="pill-btn" id="related-retry">${icon('i-repeat')}<span>Try again</span></button></div>`;
    const rb = $('#related-retry', el);
    if (rb) rb.addEventListener('click', () => loadRelated(true));
  };

  const paint = (html) => {
    if (!sameSong()) { Player._relatedLoaded = false; return false; }
    el.innerHTML = html;
    bindItems(el);
    return true;
  };

  if (Player.relatedBrowseId) {
    try {
      const d = await api(`/api/related?browseId=${encodeURIComponent(Player.relatedBrowseId)}`);
      if (d.sections && d.sections.length) {
        paint(relatedSectionsHTML(d.sections));
        return;
      }
    } catch {}
  }
  if (!sameSong()) { Player._relatedLoaded = false; return; }

  try {
    const d = await api(`/api/next?videoId=${encodeURIComponent(vid)}`);
    if (!sameSong()) { Player._relatedLoaded = false; return; }
    if (d.relatedBrowseId) Player.relatedBrowseId = d.relatedBrowseId;
    if (Player.relatedBrowseId) {
      try {
        const rel = await api(`/api/related?browseId=${encodeURIComponent(Player.relatedBrowseId)}`);
        if (rel.sections && rel.sections.length) {
          paint(relatedSectionsHTML(rel.sections));
          return;
        }
      } catch {}
    }
    const items = (d.queue || [])
      .filter((q) => q.videoId && q.videoId !== vid)
      .slice(0, 25)
      .map((q) => ({ type: 'song', videoId: q.videoId, title: q.title, subtitle: q.artist, thumbnail: q.thumbnail, duration: q.duration, artists: q.artists }));
    if (items.length) {
      paint(shelfHTML({ title: 'Similar songs', items, list: true }));
      return;
    }
  } catch {}
  if (sameSong()) renderFail();
}

/* ================= download (via converter service, direct save) ================= */
const activeDownloads = new Set();
// carries a user-facing reason so the catch can show it verbatim
class DownloadError extends Error {}
function downloadFilename(song) {
  const t = displayTitle(song && song.title) || 'track';
  const a = String((song && song.artist) || '').split(',')[0].trim();
  const raw = (a ? `${a} - ${t}` : t).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${raw.slice(0, 80) || 'track'}.mp3`;
}
function clickDownload(href, name) {
  const aEl = document.createElement('a');
  aEl.href = href;
  aEl.download = name || '';
  aEl.target = '_blank';
  aEl.rel = 'noopener noreferrer';
  document.body.appendChild(aEl);
  aEl.click();
  aEl.remove();
}
async function downloadSong(song) {
  if (!song || !song.videoId) return;
  if (activeDownloads.has(song.videoId)) { toast('Already downloading this song…'); return; }
  activeDownloads.add(song.videoId);
  toast(`Preparing "${song.title}" (320kbps MP3)…`);
  try {
    let st;
    try {
      const r = await fetch(`/api/download-start?videoId=${encodeURIComponent(song.videoId)}`);
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        // backend forwards the converter's own reason in `error`
        throw new DownloadError(body.error ? `Download unavailable: ${body.error}` : 'The converter is unavailable right now. Try again later.');
      }
      st = body;
    } catch (e) {
      if (e instanceof DownloadError) throw e;
      throw new DownloadError('The converter is unavailable right now. Try again later.');
    }
    if (!st || !st.progressUrl) throw new DownloadError('This song can’t be converted right now.');

    let url = null;
    let lastProg = -1;
    let failReason = '';
    // ~4 min: 96 polls × 2.5s. Longer tracks / busy servers need the headroom.
    for (let i = 0; i < 96; i++) {
      if (i) await new Promise((r) => setTimeout(r, 2500));
      let p;
      try {
        p = await api(`/api/download-progress?progressUrl=${encodeURIComponent(st.progressUrl)}`);
      } catch {
        continue; // transient network hiccup — keep polling
      }
      if (p.done && p.url) { url = p.url; break; }
      if (p.failed) { failReason = String(p.text || '').trim(); break; } // converter gave up
      const raw = Number(p.progress) || 0;
      const pct = Math.min(99, Math.max(0, Math.round(raw / 10)));
      if (pct !== lastProg) {
        lastProg = pct;
        toast(pct <= 5 && p.text ? String(p.text) : `Converting "${song.title}"… ${pct}%`);
      }
    }
    if (!url) {
      throw new DownloadError(failReason
        ? `Download failed: ${failReason}`
        : 'Download timed out — the converter took too long. Try again.');
    }

    toast(`Downloading "${song.title}"…`);
    const name = downloadFilename(song);
    try {
      const r = await fetch(url, { mode: 'cors' });
      if (!r.ok) throw new Error('fetch');
      const blob = await r.blob();
      const obj = URL.createObjectURL(blob);
      clickDownload(obj, name);
      setTimeout(() => URL.revokeObjectURL(obj), 8000);
    } catch {
      // cross-origin fetch blocked by CORS — hand the direct URL to the browser,
      // which downloads it natively
      clickDownload(url, name);
    }
    toast('Download started');
  } catch (e) {
    toast(e instanceof DownloadError ? e.message : 'Download failed — try again later');
  } finally {
    activeDownloads.delete(song.videoId);
  }
}

/* ================= rendering helpers ================= */
function looksLikePlays(s) {
  return /pemutaran|plays|ditonton|views|x ditonton/i.test(String(s || ''));
}
function normalizeDuration(s) {
  const t = String(s || '').trim();
  if (/^\d{1,2}(\.\d{2}){1,2}$/.test(t)) return t.replace(/\./g, ':');
  return t;
}
function displayTitle(t) {
  const raw = String(t || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/\s*[\(\[]\s*official\s*(hd\s*)?(4k\s*)?(music\s*)?(lyric(s)?\s*)?(audio|video|visualizer|mv)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*(official\s*)?(hd\s*)?(music\s*)?(lyric(s)?\s*)?(audio|video|visualizer|mv)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*(official\s*)?(4k|hd|hq|8d(?:\s*audio)?|1080p|720p)\s*[\)\]]/gi, '')
    .replace(/\s*-\s*(official|lyric(s)?|audio|video|visualizer|topic).*$/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || raw;
}
function normalizeSong(s) {
  if (!s) return s;
  return { ...s, title: displayTitle(s.title) };
}
function songFromItem(it) {
  const artists = it.artists || [];
  const artistBrowseId = it.artistBrowseId || (artists[0] && artists[0].browseId) || '';
  const fromArr = artists.map((a) => a.name).filter(Boolean).join(', ');
  const artist = fromArr || it.artist || (looksLikePlays(it.subtitle) ? '' : (it.subtitle || ''));
  return normalizeSong({
    videoId: it.videoId, title: it.title,
    artist,
    artistBrowseId,
    thumbnail: it.thumbnail, duration: normalizeDuration(it.duration), playlistId: it.playlistId,
  });
}
const COVER_PH = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#242424"/><path fill="#6a6a6a" d="M32 24v26.6a7 7 0 1 0 4 6.4V32h14V24H32z"/></svg>'
);
function safeCover(src) {
  const u = String(src || '').trim();
  if (!u || u === 'undefined' || u === 'null' || u === 'about:blank') return '';
  return u;
}
function coverHTML(src, kind = '') {
  const u = safeCover(src);
  if (!u) return `<div class="art-ph${kind ? ' art-ph-' + kind : ''}">${icon('i-note')}</div>`;
  return `<img loading="lazy" src="${esc(u)}" alt="">`;
}
function cardHTML(it) {
  const cls = it.type === 'artist' ? 'card artist' : 'card';
  return `<div class="${cls}" data-item='${esc(JSON.stringify(it))}'>
    <div class="art">${coverHTML(it.thumbnail)}<div class="play-ov">${icon('i-play')}</div></div>
    <div class="t">${esc(it.title)}</div><div class="s">${esc(it.subtitle || '')}</div>
  </div>`;
}
function trackRowHTML(it, playing = false, extraBtn = '') {
  const qi = it.qi != null ? ` data-qi="${esc(it.qi)}"` : '';
  const pl = it.plId ? ` data-pl="${esc(it.plId)}" data-pi="${esc(it.plIndex)}"` : '';
  const qn = it.qn ? `<span class="q-num">${esc(it.qn)}</span>` : '';
  const tn = it.tn != null
    ? `<span class="t-num"><span class="t-num-n">${esc(it.tn)}</span><span class="t-num-play" aria-hidden="true">${icon('i-play')}</span></span>`
    : '';
  const cls = `track${playing ? ' playing' : ''}${it.qRadio ? ' q-radio' : ''}${it.qn ? ' q-user' : ''}${it.plId ? ' pl-track' : ''}`;
  return `<div class="${cls}"${qi}${pl} data-item='${esc(JSON.stringify(it))}'>
    <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
    ${tn}${qn}
    ${coverHTML(it.thumbnail, 'track')}
    <div class="tmeta"><div class="tt">${esc(displayTitle(it.title))}</div><div class="ts">${esc(it.artist || it.subtitle || '')}</div></div>
    <span class="tdur">${it.duration ? esc(it.duration) : ''}</span>
    <button class="tbtn btn-fav" title="Favorite">${icon(Library.isFav(it.videoId) ? 'i-heart-f' : 'i-heart-o')}</button>
    <button class="tbtn btn-queue" title="Add to queue">${icon('i-queue')}</button>
    <button class="tbtn btn-addpl" title="Add to playlist">${icon('i-plus')}</button>
    <button class="tbtn btn-dl" title="Download">${icon('i-download')}</button>
    <button class="tbtn btn-more" title="More">${icon('i-more')}</button>
    ${extraBtn}
  </div>`;
}
function trackHeadHTML() {
  return `<div class="track-head" aria-hidden="true"><span class="th-n">#</span><span class="th-t">Title</span><span class="th-d">Time</span></div>`;
}
function quickCardHTML(it) {
  return `<button class="quick-card" data-item='${esc(JSON.stringify(it))}'>
    ${coverHTML(it.thumbnail, 'quick')}
    <span class="qc-t">${esc(it.title)}</span>
    <span class="play-ov">${icon('i-play')}</span>
  </button>`;
}
function carouselHTML(inner) {
  return `<div class="carousel-wrap">
    <button type="button" class="car-btn car-prev" aria-label="Scroll left">${icon('i-back')}</button>
    <div class="carousel">${inner}</div>
    <button type="button" class="car-btn car-next" aria-label="Scroll right">${icon('i-fwd')}</button>
  </div>`;
}
function emptyHTML(title, sub, opts = {}) {
  const ic = opts.ic || 'i-note';
  const cta = opts.label
    ? `<button type="button" class="pill-btn primary empty-cta"${opts.go ? ` data-go="${esc(opts.go)}"` : ''}${opts.act ? ` data-act="${esc(opts.act)}"` : ''}>${opts.label}</button>`
    : '';
  return `<div class="empty-block">
    <div class="empty-ic">${icon(ic)}</div>
    <div class="empty-title">${title}</div>
    <div class="empty-s">${sub}</div>
    ${cta}
  </div>`;
}
function likedCardHTML() {
  const n = Library.favorites.length;
  return `<div class="card liked-card" data-nav="#/library/favorites">
    <div class="art liked-cover">${icon('i-heart-f', 'ic liked-heart')}<div class="play-ov">${icon('i-play')}</div></div>
    <div class="t">Liked Songs</div>
    <div class="s">${n} song${n === 1 ? '' : 's'}</div>
  </div>`;
}
/* Shared detail header (big gradient cover, huge title, actions).
   opts: { kicker, title, subtitle, cover, gradient ('liked'|'playlist'|''), actions } */
function detailHeadHTML(opts) {
  const { kicker = '', title = '', subtitle = '', cover = '', gradient = '', actions = '' } = opts || {};
  let coverHtml;
  if (safeCover(cover)) {
    coverHtml = `<img src="${esc(cover)}" alt="">`;
  } else if (gradient === 'liked') {
    coverHtml = `<div class="detail-ph liked">${icon('i-heart-f')}</div>`;
  } else {
    coverHtml = `<div class="detail-ph">${icon('i-note')}</div>`;
  }
  return `<div class="detail-head">
    ${coverHtml}
    <div class="detail-info">
      <div class="detail-kicker">${esc(kicker)}</div>
      <h1>${esc(title)}</h1>
      <div class="sub">${esc(subtitle)}</div>
      <div class="detail-actions">${actions}</div>
    </div>
  </div>`;
}
function shelfHTML(sec) {
  if (sec.list) {
    return `<div class="shelf"><div class="shelf-title">${esc(sec.title)}</div>
      <div class="track-list">${sec.items.map((i) => (i.videoId ? trackRowHTML(i) : cardHTML(i))).join('')}</div></div>`;
  }
  return `<div class="shelf"><div class="shelf-title">${esc(sec.title)}</div>
    ${carouselHTML(sec.items.map(cardHTML).join(''))}</div>`;
}
function bindCarousels(root) {
  $$('.carousel-wrap', root).forEach((wrap) => {
    const sc = $('.carousel', wrap);
    const prev = $('.car-prev', wrap);
    const next = $('.car-next', wrap);
    if (!sc || !prev || !next) return;
    const step = () => Math.max(200, Math.floor(sc.clientWidth * 0.82));
    const sync = () => {
      const max = sc.scrollWidth - sc.clientWidth - 6;
      prev.classList.toggle('off', sc.scrollLeft <= 6);
      next.classList.toggle('off', sc.scrollLeft >= max);
    };
    prev.addEventListener('click', (e) => { e.stopPropagation(); sc.scrollBy({ left: -step(), behavior: 'smooth' }); });
    next.addEventListener('click', (e) => { e.stopPropagation(); sc.scrollBy({ left: step(), behavior: 'smooth' }); });
    sc.addEventListener('scroll', sync, { passive: true });
    requestAnimationFrame(sync);
  });
}
function bindEmptyCtas(root) {
  $$('.empty-cta', root).forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.act === 'newpl') openCreatePlaylist();
      else if (b.dataset.act === 'reload') location.reload();
      else if (b.dataset.go) go(b.dataset.go);
    });
  });
}
function bindItems(root) {
  $$('.card, .quick-card, .sr-top', root).forEach((el) => {
    el.addEventListener('click', () => {
      try { openItem(JSON.parse(el.dataset.item)); } catch {}
    });
  });
  $$('.track', root).forEach((el) => {
    let it;
    try { it = JSON.parse(el.dataset.item); } catch { return; }
    el.addEventListener('click', (e) => {
      if (e.target.closest('.tbtn')) return;
      if (it.browseId && (it.type === 'album' || it.type === 'playlist' || it.type === 'artist')) openItem(it);
      else if (it.videoId) openSongNowPlaying(songFromItem(it));
      else openItem(it);
    });
    const favBtn = $('.btn-fav', el);
    if (favBtn) favBtn.addEventListener('click', (e) => { e.stopPropagation(); Library.toggleFav(songFromItem(it)); favBtn.innerHTML = icon(Library.isFav(it.videoId) ? 'i-heart-f' : 'i-heart-o'); });
    const addBtn = $('.btn-addpl', el);
    if (addBtn) addBtn.addEventListener('click', (e) => { e.stopPropagation(); openAddToPlaylist(songFromItem(it)); });
    const qBtn = $('.btn-queue', el);
    if (qBtn) qBtn.addEventListener('click', (e) => { e.stopPropagation(); queueSong(songFromItem(it)); });
    const dlBtn = $('.btn-dl', el);
    if (dlBtn) dlBtn.addEventListener('click', (e) => { e.stopPropagation(); downloadSong(songFromItem(it)); });
    const moreBtn = $('.btn-more', el);
    if (moreBtn) moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSongMenu(songFromItem(it), {
        plId: it.plId || el.dataset.pl,
        plIndex: it.plIndex != null ? it.plIndex : (el.dataset.pi !== undefined && el.dataset.pi !== '' ? Number(el.dataset.pi) : undefined),
      });
    });
  });
  bindCarousels(root);
  bindEmptyCtas(root);
}
function openItem(it) {
  if (!it) return;
  const kind = it.browseType || it.type;
  const isPage = it.browseId && (kind === 'album' || kind === 'playlist' || kind === 'artist' || kind === 'browse');
  if (isPage) {
    closeNowPlaying();
    if (kind === 'artist') return go(`#/artist/${it.browseId}`);
    if (kind === 'album') return go(`#/album/${it.browseId}`);
    return go(`#/playlist/${it.browseId}${it.params ? '?params=' + encodeURIComponent(it.params) : ''}`);
  }
  if (it.watchPlaylist && it.playlistId) {
    closeNowPlaying();
    return go(`#/playlist/${String(it.playlistId).startsWith('VL') ? it.playlistId : 'VL' + it.playlistId}`);
  }
  if (it.videoId) return openSongNowPlaying(songFromItem(it));
  if (it.playlistId) {
    closeNowPlaying();
    return go(`#/playlist/${String(it.playlistId).startsWith('VL') ? it.playlistId : 'VL' + it.playlistId}`);
  }
}
function songDurLabel(s) {
  return (s && s.duration) ? String(s.duration) : '0:00';
}
function resetNpSeek(s) {
  const dur = songDurLabel(s);
  const range = $('#np-range'); if (range) range.value = 0;
  const nc = $('#np-cur'); if (nc) nc.textContent = '0:00';
  const nd = $('#np-dur'); if (nd) nd.textContent = dur;
  const lp = $('#np-lyric-preview'); if (lp) lp.textContent = '';
}
function openSongNowPlaying(song) {
  if (!song || !song.videoId) return;
  const same = Player.current && Player.current.videoId === song.videoId;
  // Picking a song plays it immediately (no preview-then-press-Play step).
  if (same) {
    Player.pending = null;
    renderNowPlaying();
    updateLikeButtons();
    renderPlayButtons();
  } else {
    playSong(song);
  }
  openNowPlaying();
  switchNPTab('player');
}

/* ================= router / views ================= */
const NAV = [
  { id: 'home', label: 'Home', icon: 'i-home-o', iconActive: 'i-home', hash: '#/home' },
  { id: 'search', label: 'Search', icon: 'i-search', iconActive: 'i-search', hash: '#/search' },
  { id: 'charts', label: 'Charts', icon: 'i-chart', iconActive: 'i-chart', hash: '#/charts' },
  { id: 'library', label: 'Your Library', icon: 'i-library', iconActive: 'i-library', hash: '#/library' },
  { id: 'settings', label: 'Settings', icon: 'i-settings', iconActive: 'i-settings', hash: '#/settings' },
];
function renderNav() {
  const html = NAV.map((n) => `<button class="nav-item" data-id="${n.id}" data-ic="${n.icon}" data-ica="${n.iconActive}" onclick="location.hash='${n.hash}'"><svg class="ic"><use href="#${n.icon}"/></svg><span>${n.label}</span></button>`).join('');
  // desktop sidebar: only Home + Search; library lives in its own box
  $('#nav-desktop').innerHTML = NAV.filter((n) => ['home', 'search', 'charts', 'settings'].includes(n.id))
    .map((n) => `<button class="nav-item" data-id="${n.id}" data-ic="${n.icon}" data-ica="${n.iconActive}" onclick="location.hash='${n.hash}'"><svg class="ic"><use href="#${n.icon}"/></svg><span>${n.label}</span></button>`).join('');
  $('#nav-mobile').innerHTML = html;
  renderSidebarLibrary();
}
function setActiveNav(id) {
  $$('.nav-item').forEach((el) => {
    const active = el.dataset.id === id;
    el.classList.toggle('active', active);
    const use = el.querySelector('use');
    if (use) use.setAttribute('href', '#' + (active ? el.dataset.ica : el.dataset.ic));
  });
}

/* ---- Your Library sidebar (left rail) ---- */
const LIB_FILTERS = [
  ['all', 'All'],
  ['playlist', 'Playlists'],
  ['artist', 'Artists'],
  ['album', 'Albums'],
];
function libFilter() { return store.get('lib_filter', 'all'); }
function libSort() { return store.get('lib_sort', 'recents'); } // 'recents' | 'az'
/* Build a unified, filterable, sortable list of everything in the library rail. */
function collectLibraryRows() {
  const rows = [];
  const favs = Library.favorites;
  if (favs.length) {
    rows.push({
      kind: 'playlist', name: 'Liked Songs', _order: Infinity, // Liked Songs pinned to top on Recents
      html: `<button class="lib-row" data-nav="#/library/favorites">
        <span class="lib-ph liked-ph">${icon('i-heart-f')}</span>
        <span class="lr-meta"><span class="lr-t">Liked Songs</span><br><span class="lr-s">Playlist · ${favs.length} songs</span></span>
      </button>`,
    });
  }
  Library.playlists.forEach((p, i) => rows.push({
    kind: 'playlist', name: p.name, _order: Library.playlists.length - i,
    html: `<button class="lib-row" data-nav="#/localpl/${esc(p.id)}">
      ${coverHTML(p.tracks[0] && p.tracks[0].thumbnail, 'lib')}
      <span class="lr-meta"><span class="lr-t">${esc(p.name)}</span><br><span class="lr-s">Playlist · ${Array.isArray(p.tracks) ? p.tracks.length : 0} songs</span></span>
    </button>`,
  }));
  Library.saved.forEach((it, i) => rows.push({
    kind: it.type === 'artist' ? 'artist' : it.type === 'album' ? 'album' : 'playlist',
    name: it.title || '', _order: Library.saved.length - i,
    html: `<button class="lib-row ${it.type === 'artist' ? 'round' : ''}" data-item='${esc(JSON.stringify(it))}'>
      ${coverHTML(it.thumbnail, 'lib')}
      <span class="lr-meta"><span class="lr-t">${esc(it.title)}</span><br><span class="lr-s">${it.type === 'artist' ? 'Artist' : it.type === 'album' ? 'Album' : 'Playlist'}</span></span>
    </button>`,
  }));
  return rows;
}
function renderSidebarLibrary() {
  const el = $('#lib-list');
  if (!el) return;
  const filter = libFilter();
  const sort = libSort();
  let rows = collectLibraryRows();
  const total = rows.length;
  if (filter !== 'all') rows = rows.filter((r) => r.kind === filter);
  if (sort === 'az') rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  else rows.sort((a, b) => b._order - a._order); // recents: newest first, Liked Songs pinned

  // controls: filter chips + sort toggle (only when there is something to show)
  let controls = '';
  if (total) {
    controls = `<div class="lib-controls">
      <div class="lib-chips">${LIB_FILTERS.map(([id, label]) =>
        `<button type="button" class="lib-chip ${filter === id ? 'active' : ''}" data-lf="${id}">${label}</button>`).join('')}</div>
      <button type="button" class="lib-sort" id="lib-sort" title="Sort">${sort === 'az' ? 'A–Z' : 'Recents'}</button>
    </div>`;
  }

  let listHtml = rows.map((r) => r.html).join('');
  if (!total) {
    listHtml = `<div class="lib-empty"><b>Your library is empty</b><br>Like songs, save albums & artists, or open Library to create a playlist</div>`;
  } else if (!rows.length) {
    const label = (LIB_FILTERS.find(([id]) => id === filter) || [, 'items'])[1].toLowerCase();
    listHtml = `<div class="lib-empty">No ${label} in your library yet.</div>`;
  }
  el.innerHTML = controls + `<div class="lib-scroll">${listHtml}</div>`;

  $$('[data-lf]', el).forEach((b) => b.addEventListener('click', () => {
    store.set('lib_filter', b.dataset.lf === libFilter() && b.dataset.lf !== 'all' ? 'all' : b.dataset.lf);
    renderSidebarLibrary();
  }));
  const sortBtn = $('#lib-sort', el);
  if (sortBtn) sortBtn.addEventListener('click', () => {
    store.set('lib_sort', libSort() === 'az' ? 'recents' : 'az');
    renderSidebarLibrary();
  });
  $$('[data-nav]', el).forEach((b) => b.addEventListener('click', () => go(b.dataset.nav)));
  $$('[data-item]', el).forEach((b) => b.addEventListener('click', () => {
    try { openItem(JSON.parse(b.dataset.item)); } catch {}
  }));
}
const go = (hash) => { location.hash = hash; };

async function route() {
  if (!Account.user) return; // gerbang login: aplikasi tidak dirender
  const hash = location.hash || '#/home';
  const [path, qs] = hash.slice(2).split('?');
  const parts = path.split('/');
  const view = $('#view');
  const params = new URLSearchParams(qs || '');
  window.scrollTo(0, 0);
  $('#main').scrollTop = 0;
  view.classList.remove('view-enter');
  void view.offsetWidth;
  applyTint(parts[0] || 'home');

  try {
    if (parts[0] === '' || parts[0] === 'home') { setActiveNav('home'); await viewHome(view); }
    else if (parts[0] === 'search') { setActiveNav('search'); await viewSearch(view, decodeURIComponent(parts[1] || ''), params.get('filter')); }
    else if (parts[0] === 'charts') { setActiveNav('charts'); await viewCharts(view); }
    else if (parts[0] === 'stats') { setActiveNav('library'); viewStats(view); }
    else if (parts[0] === 'settings') { setActiveNav('settings'); viewSettings(view); }
    else if (parts[0] === 'moods') { setActiveNav('moods'); await viewMoods(view); }
    else if (parts[0] === 'library') { setActiveNav('library'); viewLibrary(view, parts[1] || 'playlists'); }
    else if (parts[0] === 'album' || parts[0] === 'playlist' || parts[0] === 'artist' || parts[0] === 'browse') {
      setActiveNav('');
      await viewBrowse(view, parts[1], parts[0], params.get('params'));
    }
    else if (parts[0] === 'localpl') { setActiveNav('library'); viewLocalPlaylist(view, parts[1]); }
    else if (parts[0] === 'song' && parts[1]) { setActiveNav('home'); await viewHome(view); openSharedSong(parts[1]); }
    else {
      view.innerHTML = emptyHTML('Page not found', 'That link does not exist or the page was removed.', { label: 'Go home', go: '#/home', ic: 'i-search' });
      bindEmptyCtas(view);
    }
  } catch (e) {
    view.innerHTML = emptyHTML('Failed to load', esc(e.message || 'Something went wrong.'), { label: 'Retry', act: 'reload', ic: 'i-note' });
    bindEmptyCtas(view);
  }
  view.classList.add('view-enter');
}
window.addEventListener('hashchange', route);

const skeletonHTML = `<div class="page-title">&nbsp;</div>` + Array(3).fill(`
  <div class="shelf"><div class="skeleton" style="width:180px;height:22px;margin-bottom:12px"></div>
  <div class="carousel">${Array(6).fill('<div><div class="skeleton" style="width:160px;height:160px"></div></div>').join('')}</div></div>`).join('');

/* ---- Home ---- */
async function viewHome(view) {
  view.innerHTML = skeletonHTML;
  const now = new Date();
  const h = now.getHours();
  const greet = h < 11 ? 'Good morning' : h < 16 ? 'Good afternoon' : 'Good evening';
  applyTint(greet);
  const d = await api('/api/home');
  const hist = Library.history.slice(0, 16);
  const favs = Library.favorites.slice(0, 12);
  const pls = Library.playlists.filter((p) => p.tracks && p.tracks.length);
  const saved = Library.saved.slice(0, 12);
  const dateLine = now.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long' });
  const greetName = (typeof Account !== 'undefined' && Account.greetingName) ? Account.greetingName() : '';
  const greetLine = greetName ? `${greet}, ${greetName}` : greet;
  let html = `<div class="hello-row"><div><div class="greeting">${esc(dateLine)}</div><h1 class="page-title">${esc(greetLine)}</h1></div></div>`;
  html += `<div id="because-slot"></div>`;
  if (hist.length) {
    // simple track rows (thumbnail + title + artist), no duration
    html += `<div class="shelf recent-shelf"><div class="shelf-title">Recently played</div>
      <div class="track-list">${hist.slice(0, 6).map((s) => trackRowHTML({ ...s, subtitle: s.artist, duration: '' })).join('')}</div></div>`;
  }
  html += `<div id="mix-slot"></div>`;
  if (hist.length > 6) {
    html += `<div class="shelf"><div class="shelf-title">Jump back in</div>${carouselHTML(hist
      .slice(6).map((s) => cardHTML({ ...s, type: 'song', subtitle: s.artist })).join(''))}</div>`;
  }
  if (favs.length) {
    html += `<div class="shelf"><div class="shelf-title">Liked songs</div>
      ${carouselHTML(favs.map((s) => cardHTML({ ...s, type: 'song', subtitle: s.artist })).join(''))}</div>`;
  }
  if (pls.length) {
    html += `<div class="shelf"><div class="shelf-title">Your playlists</div>
      ${carouselHTML(pls.map((p) => `<div class="card" data-pl="${esc(p.id)}">
        <div class="art">${coverHTML(p.tracks[0] && p.tracks[0].thumbnail)}<div class="play-ov">${icon('i-play')}</div></div>
        <div class="t">${esc(p.name)}</div><div class="s">${Array.isArray(p.tracks) ? p.tracks.length : 0} songs</div>
      </div>`).join(''))}</div>`;
  }
  if (saved.length) {
    html += `<div class="shelf"><div class="shelf-title">Saved</div>
      ${carouselHTML(saved.map(cardHTML).join(''))}</div>`;
  }
  html += d.sections.map(shelfHTML).join('');
  view.innerHTML = html;
  bindItems(view);
  $$('[data-pl]', view).forEach((el) => el.addEventListener('click', () => go(`#/localpl/${el.dataset.pl}`)));
  loadMixForYou();
  loadBecauseYouListen();
}

/* "Mix for you" — rak personal dari favorit + paling sering diputar (data akun) */
async function loadMixForYou() {
  const hist = Library.history;
  const topPlayed = Object.entries(Library.stats)
    .map(([videoId, v]) => ({ videoId, title: v.title, artist: v.artist, thumbnail: v.thumbnail, plays: v.plays || 0 }))
    .sort((a, b) => b.plays - a.plays).slice(0, 10);
  const seeds = [...Library.favorites, ...topPlayed, ...hist].filter((s) => s.videoId);
  if (!seeds.length) return;
  const slot = $('#mix-slot');
  if (!slot) return;
  try {
    const seed = seeds[Math.floor(Math.random() * Math.min(5, seeds.length))];
    const d = await api(`/api/next?videoId=${encodeURIComponent(seed.videoId)}`);
    const items = (d.queue || []).slice(1, 13).map((q) => ({
      type: 'song', videoId: q.videoId, title: q.title, subtitle: q.artist, thumbnail: q.thumbnail,
    }));
    if (!items.length) return;
    slot.innerHTML = shelfHTML({ title: `Mix for you · based on “${seed.title}”`, items });
    bindItems(slot);
  } catch {}
}

/* "Karena kamu dengar X" — radio dari artis teratas di riwayat akun */
async function loadBecauseYouListen() {
  const slot = $('#because-slot');
  if (!slot) return;
  const counts = {};
  const seedByArtist = {};
  [...Library.history, ...Library.favorites].forEach((s) => {
    const a = (s.artist || '').split(',')[0].trim();
    if (!a || !s.videoId) return;
    counts[a] = (counts[a] || 0) + 1;
    if (!seedByArtist[a]) seedByArtist[a] = s;
  });
  const top = Object.entries(counts).sort((x, y) => y[1] - x[1])[0];
  if (!top || top[1] < 3) return; // data belum cukup
  const seed = seedByArtist[top[0]];
  try {
    const d = await api(`/api/next?videoId=${encodeURIComponent(seed.videoId)}`);
    const items = (d.queue || []).slice(1, 13).map((q) => ({
      type: 'song', videoId: q.videoId, title: q.title, subtitle: q.artist, thumbnail: q.thumbnail,
    }));
    if (!items.length || !$('#because-slot')) return;
    slot.innerHTML = shelfHTML({ title: `Because you listen to ${top[0]}`, items });
    bindItems(slot);
  } catch {}
}

/* ---- Search ---- */
const SEARCH_TYPE_LABEL = { song: 'Songs', video: 'Videos', album: 'Albums', artist: 'Artists', playlist: 'Playlists', browse: 'More' };
function pushRecentSearch(q) {
  q = String(q || '').trim();
  if (!q) return;
  const list = [q, ...store.get('srec', []).filter((x) => String(x).toLowerCase() !== q.toLowerCase())].slice(0, 8);
  store.set('srec', list);
}
function removeRecentSearch(q) {
  store.set('srec', store.get('srec', []).filter((x) => x !== q));
}
function isSearchCard(it) {
  const t = it.type || it.browseType;
  return t === 'album' || t === 'playlist' || t === 'artist' || t === 'browse' || (!!it.browseId && !it.videoId);
}
function moodCardHTML(c, i) {
  const raw = String(c.color || '').trim();
  const color = /^#?[0-9a-fA-F]{3,8}$/.test(raw) ? (raw[0] === '#' ? raw : '#' + raw) : MOOD_COLORS[i % MOOD_COLORS.length];
  return `<button type="button" class="mood-card" style="--mc:${esc(color)}" data-b="${esc(c.browseId)}" data-p="${esc(c.params || '')}">${esc(c.title)}</button>`;
}
function bindMoods(root) {
  $$('.mood-card', root).forEach((el) => el.addEventListener('click', () => {
    go(`#/browse/${el.dataset.b}${el.dataset.p ? '?params=' + encodeURIComponent(el.dataset.p) : ''}`);
  }));
}
function topResultHTML(it) {
  const kind = it.type === 'artist' ? 'artist' : '';
  const cta = it.videoId ? 'Play' : 'Open';
  const ic = it.videoId ? 'i-play' : (it.type === 'artist' ? 'i-search' : 'i-fwd');
  return `<button type="button" class="sr-top ${kind}" data-item='${esc(JSON.stringify(it))}'>
    ${coverHTML(it.thumbnail, 'sr')}
    <div class="sr-meta">
      <div class="sr-kicker">Top result</div>
      <div class="sr-title">${esc(displayTitle(it.title) || it.title)}</div>
      <div class="sr-sub">${esc(it.subtitle || it.artist || '')}</div>
      <span class="pill-btn primary">${icon(ic)}<span>${cta}</span></span>
    </div>
  </button>`;
}
function searchResultsHTML(sections) {
  if (!sections || !sections.length) {
    return emptyHTML('No results', 'Try a different spelling or another artist, song, or playlist.', { ic: 'i-search' });
  }
  let html = '';
  const leftover = [];
  for (const sec of sections) {
    if (/^top result$/i.test(sec.title || '') && sec.items && sec.items[0]) {
      html += topResultHTML(sec.items[0]);
      continue;
    }
    leftover.push(...(sec.items || []));
  }
  if (sections.length === 1 && leftover.length && !/^top result$/i.test(sections[0].title || '')) {
    const allCard = leftover.every(isSearchCard);
    const allRow = leftover.every((i) => !isSearchCard(i));
    if (allCard || allRow) {
      html += allRow
        ? `<div class="shelf"><div class="shelf-title">${esc(sections[0].title || 'Songs')}</div><div class="track-list">${leftover.map((i) => trackRowHTML(i)).join('')}</div></div>`
        : `<div class="shelf"><div class="shelf-title">${esc(sections[0].title || 'Results')}</div>${carouselHTML(leftover.map(cardHTML).join(''))}</div>`;
      return html;
    }
  }
  const groups = { song: [], video: [], album: [], artist: [], playlist: [], browse: [] };
  leftover.forEach((it) => {
    let t = it.type || (it.videoId ? 'song' : 'browse');
    if (!groups[t]) t = it.videoId ? 'song' : 'browse';
    groups[t].push(it);
  });
  ['song', 'video', 'album', 'artist', 'playlist', 'browse'].forEach((t) => {
    const items = groups[t];
    if (!items.length) return;
    const title = SEARCH_TYPE_LABEL[t];
    html += (t === 'song' || t === 'video')
      ? `<div class="shelf"><div class="shelf-title">${title}</div><div class="track-list">${items.map((i) => trackRowHTML(i)).join('')}</div></div>`
      : `<div class="shelf"><div class="shelf-title">${title}</div>${carouselHTML(items.map(cardHTML).join(''))}</div>`;
  });
  return html || emptyHTML('No results', 'Try a different spelling or another artist, song, or playlist.', { ic: 'i-search' });
}
function relatedSectionsHTML(sections) {
  return (sections || []).map((sec) => {
    const items = sec.items || [];
    if (!items.length) return '';
    const allSongs = items.every((i) => i.videoId && !isSearchCard(i));
    if (allSongs) {
      return `<div class="shelf"><div class="shelf-title">${esc(sec.title || 'Songs')}</div>
        <div class="track-list">${items.slice(0, 16).map((i) => trackRowHTML(i)).join('')}</div></div>`;
    }
    return `<div class="shelf"><div class="shelf-title">${esc(sec.title || 'More')}</div>${carouselHTML(items.map(cardHTML).join(''))}</div>`;
  }).join('');
}
function recentSearchHTML() {
  const rec = store.get('srec', []).filter(Boolean).slice(0, 8);
  if (!rec.length) return '';
  return `<div class="shelf-title recent-head"><span>Recent searches</span>
    <button type="button" class="q-clear" id="srec-clear">Clear</button></div>
    <div class="recent-row">${rec.map((qq) => `<span class="recent-chip">
      <button type="button" class="recent-go" data-q="${esc(qq)}">${icon('i-clock')}<span>${esc(qq)}</span></button>
      <button type="button" class="recent-x" data-rm="${esc(qq)}" title="Remove">${icon('i-x')}</button>
    </span>`).join('')}</div>`;
}
function bindSearchChrome(view, q, filter) {
  const input = $('#search-input');
  const bar = $('.search-bar', view);
  const clearBtn = $('#search-clear');
  const syncClear = () => bar && bar.classList.toggle('has-q', !!(input && input.value.trim()));
  syncClear();
  if (clearBtn) clearBtn.addEventListener('click', () => go('#/search'));
  if (!q && input && window.innerWidth > 860) {
    input.focus();
    input.setSelectionRange((input.value || '').length, (input.value || '').length);
  }
  let sugT;
  if (input) {
    input.addEventListener('input', () => {
      syncClear();
      clearTimeout(sugT);
      const v = input.value.trim();
      if (!v) { $('#suggest').innerHTML = ''; return; }
      sugT = setTimeout(async () => {
        try {
          const d = await api(`/api/suggest?q=${encodeURIComponent(v)}`);
          $('#suggest').innerHTML = (d.suggestions || []).slice(0, 6).map((s) => `<button type="button">${icon('i-search')}<span>${esc(s)}</span></button>`).join('');
          $$('#suggest button').forEach((b) => b.addEventListener('click', () => {
            const term = b.querySelector('span') ? b.querySelector('span').textContent : b.textContent;
            pushRecentSearch(term);
            go(`#/search/${encodeURIComponent(term)}`);
          }));
        } catch {}
      }, 220);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { $('#suggest').innerHTML = ''; input.blur(); return; }
      if (e.key === 'Enter' && input.value.trim()) {
        pushRecentSearch(input.value.trim());
        go(`#/search/${encodeURIComponent(input.value.trim())}${filter && filter !== 'all' ? '?filter=' + filter : ''}`);
      }
    });
  }
  $$('.search-chips .chip', view).forEach((c) => c.addEventListener('click', () => {
    const f = c.dataset.f;
    const term = (input && input.value.trim()) || q;
    if (!term) return;
    go(`#/search/${encodeURIComponent(term)}${f !== 'all' ? '?filter=' + f : ''}`);
  }));
  $$('.recent-go', view).forEach((b) => b.addEventListener('click', () => go(`#/search/${encodeURIComponent(b.dataset.q)}`)));
  $$('.recent-x', view).forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    removeRecentSearch(b.dataset.rm);
    const chip = b.closest('.recent-chip');
    if (chip) chip.remove();
    if (!$('.recent-chip', view)) {
      const head = $('.recent-head', view);
      const row = $('.recent-row', view);
      if (head) head.remove();
      if (row) row.remove();
    }
  }));
  const clr = $('#srec-clear');
  if (clr) clr.addEventListener('click', () => { store.set('srec', []); viewSearch(view, '', filter); });
}
async function viewSearch(view, q = '', filter = null) {
  const filters = ['all', 'songs', 'videos', 'albums', 'artists', 'playlists'];
  const hist = !q ? Library.history.slice(0, 6) : [];
  view.innerHTML = `
    ${q ? '' : '<div class="page-title">Search</div>'}
    <div class="search-bar${q ? ' has-q' : ''}">${icon('i-search', 'ic search-ic')}<input id="search-input" placeholder="What do you want to play?" value="${esc(q)}" autocomplete="off" spellcheck="false"><button type="button" class="search-clear" id="search-clear" title="Clear">${icon('i-x')}</button></div>
    <div class="suggest" id="suggest"></div>
    ${q ? `<div class="search-chips">${filters.map((f) => `<button type="button" class="chip ${((filter || 'all') === f) ? 'active' : ''}" data-f="${f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}</div>` : recentSearchHTML()}
    <div id="search-results">${q
      ? '<div class="loading-note">Searching…</div>'
      : `${hist.length ? `<div class="shelf"><div class="shelf-title">Recently played</div><div class="track-list">${hist.map((s) => trackRowHTML({ ...s, subtitle: s.artist })).join('')}</div></div>` : ''}<div id="browse-all"><div class="shelf-title">Browse all</div><div class="mood-grid" id="browse-grid"><div class="loading-note">Loading…</div></div></div>`}</div>`;
  bindSearchChrome(view, q, filter);
  if (!q) bindItems($('#search-results'));
  if (!q) {
    try {
      const d = await api('/api/moods');
      const grid = $('#browse-grid');
      if (grid) {
        grid.innerHTML = (d.categories || []).map(moodCardHTML).join('');
        bindMoods(grid);
      }
    } catch {
      const grid = $('#browse-grid');
      if (grid) grid.innerHTML = emptyHTML('Could not load moods', 'Check your connection and try again.', { label: 'Retry', go: '#/search', ic: 'i-search' });
    }
    return;
  }
  try {
    const d = await api(`/api/search?q=${encodeURIComponent(q)}${filter && filter !== 'all' ? '&filter=' + filter : ''}`);
    pushRecentSearch(q);
    $('#suggest').innerHTML = '';
    const res = $('#search-results');
    res.innerHTML = searchResultsHTML(d.sections || []);
    bindItems(res);
  } catch (e) {
    const res = $('#search-results');
    if (res) res.innerHTML = emptyHTML('Search failed', esc(e.message || 'Try again in a moment.'), { label: 'Retry', go: `#/search/${encodeURIComponent(q)}`, ic: 'i-search' });
  }
}

/* ---- Charts ---- */
async function viewCharts(view) {
  view.innerHTML = skeletonHTML;
  const d = await api('/api/charts');
  const dateLine = new Date().toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long' });
  const secs = d.sections || [];
  let body = '';
  secs.forEach((sec, i) => {
    const items = sec.items || [];
    if (i === 0 && items.length && items.length <= 6 && items.every(isSearchCard)) {
      body += `<div class="shelf"><div class="shelf-title">${esc(sec.title)}</div><div class="chart-grid">${items.map(cardHTML).join('')}</div></div>`;
    } else {
      body += shelfHTML(sec);
    }
  });
  view.innerHTML = `<div class="hello-row"><div><div class="greeting">${esc(dateLine)}</div><h1 class="page-title">Charts</h1></div></div>`
    + (body || emptyHTML('No charts right now', 'Try again in a moment.', { label: 'Retry', go: '#/charts', ic: 'i-chart' }));
  bindItems(view);
}

/* Browse-tile palette (fallback when YT colors are missing) */
const MOOD_COLORS = ['#1db954','#e13300','#7358ff','#e8115b','#148a08','#dc148c','#bc5900','#8d67ab','#e91429','#1e3264','#537aa1','#af2896','#477d95','#ba5d07','#0d73ec','#8c1932'];

/* ---- Moods ---- */
async function viewMoods(view) {
  view.innerHTML = `<div class="page-title">Moods & genres</div><div class="loading-note">Loading…</div>`;
  const d = await api('/api/moods');
  view.innerHTML = `<div class="page-title">Moods & genres</div>
    <div class="mood-grid">${d.categories.map(moodCardHTML).join('')}</div>`;
  bindMoods(view);
}

/* ---- Stats (local scrobble) ---- */
function viewStats(view) {
  const st = Library.stats;
  const rows = Object.entries(st).map(([videoId, v]) => ({ videoId, ...v, plays: bkNum(v && v.plays, 1e9), secs: bkNum(v && v.secs, 1e12), artist: bkStr(v && v.artist, 300) }));
  const totalPlays = rows.reduce((a, r) => a + r.plays, 0);
  const totalMin = Math.round(rows.reduce((a, r) => a + r.secs, 0) / 60);
  // top artists
  const byArtist = {};
  rows.forEach((r) => {
    const a = (r.artist || 'Unknown').split(',')[0].trim() || 'Unknown';
    byArtist[a] = (byArtist[a] || 0) + r.plays;
  });
  const topArtists = Object.entries(byArtist).sort((x, y) => y[1] - x[1]).slice(0, 10);
  const topSongs = [...rows].sort((x, y) => y.plays - x.plays).slice(0, 20);
  const maxA = topArtists[0] ? topArtists[0][1] : 1;
  view.innerHTML = `<div class="hello-row"><div>
      <div class="greeting">This device only</div>
      <h1 class="page-title">Listening stats</h1>
    </div></div>
    <div class="stats-cards">
      <div class="stat-card"><div class="stat-num">${esc(totalPlays)}</div><div class="stat-lbl">Total plays</div></div>
      <div class="stat-card"><div class="stat-num">${esc(totalMin)}</div><div class="stat-lbl">Minutes listened</div></div>
      <div class="stat-card"><div class="stat-num">${rows.length}</div><div class="stat-lbl">Unique songs</div></div>
      <div class="stat-card"><div class="stat-num">${Object.keys(byArtist).length}</div><div class="stat-lbl">Artists</div></div>
    </div>
    ${topArtists.length ? `<div class="shelf"><div class="shelf-title">Top artists</div>
      ${topArtists.map(([a, n], i) => `<div class="stat-bar-row"><span class="sb-rank">${i + 1}</span><span class="sb-name">${esc(a)}</span><div class="sb-bar"><div style="width:${maxA > 0 ? Math.min(100, (bkNum(n, 1e12) / maxA) * 100) : 0}%"></div></div><span class="sb-n">${esc(bkNum(n, 1e12))}</span></div>`).join('')}</div>` : ''}
    ${topSongs.length ? `<div class="shelf"><div class="shelf-title">Most played</div>${trackHeadHTML()}<div class="track-list">
      ${topSongs.map((r, i) => trackRowHTML({ videoId: r.videoId, title: r.title, subtitle: `${r.artist} · ${r.plays} plays · ${Math.round(r.secs / 60)} min`, thumbnail: r.thumbnail, tn: i + 1 })).join('')}</div></div>` : ''}
    ${!rows.length ? emptyHTML('No stats yet', 'Play some music — totals build up as you listen.', { label: 'Browse home', go: '#/home', ic: 'i-chart' }) : ''}`;
  bindItems(view);
}

/* ---- Library ---- */
function viewLibrary(view, tab) {
  const tabs = [['playlists', 'Playlists'], ['favorites', 'Favorites'], ['saved', 'Saved'], ['history', 'History'], ['stats', 'Stats']];
  if (tab === 'stats') { go('#/stats'); return; }
  let body = '';
  if (tab === 'favorites') {
    const f = Library.favorites;
    if (f.length) {
      const head = detailHeadHTML({
        kicker: 'Playlist',
        title: 'Liked Songs',
        subtitle: `${f.length} song${f.length === 1 ? '' : 's'}`,
        gradient: 'liked',
        actions:
          `<button class="pill-btn primary play-main" id="fav-play" title="Play all">${icon('i-play')}<span>Play all</span></button>` +
          `<button class="pill-btn" id="fav-shuffle">${icon('i-shuffle')}<span>Shuffle</span></button>`,
      });
      body = head + trackHeadHTML() + `<div class="track-list">${f.map((s, i) => trackRowHTML({ ...s, subtitle: s.artist, tn: i + 1 })).join('')}</div>`;
    } else {
      body = emptyHTML('No liked songs yet', 'Tap the heart on any song to save it here.', { label: 'Find songs', go: '#/search', ic: 'i-heart-o' });
    }
  } else if (tab === 'history') {
    const h = Library.history;
    body = h.length
      ? `${trackHeadHTML()}<div class="track-list">${h.map((s, i) => trackRowHTML({ ...s, subtitle: s.artist, tn: i + 1 })).join('')}</div>`
      : emptyHTML('Nothing played yet', 'Songs you play will show up here.', { label: 'Browse home', go: '#/home', ic: 'i-clock' });
  } else if (tab === 'saved') {
    const sv = Library.saved;
    body = sv.length
      ? `<div class="lib-grid">${sv.map(cardHTML).join('')}</div>`
      : emptyHTML('Nothing saved yet', 'Open any album, playlist or artist and tap Save.', { label: 'Browse moods', go: '#/moods', ic: 'i-save' });
  } else {
    const pls = Library.playlists;
    body = `<div class="lib-actions">
        <button class="pill-btn primary" id="btn-newpl">${icon('i-plus')}<span>New playlist</span></button>
        <button class="pill-btn" id="btn-import">${icon('i-download')}<span>Import from link</span></button>
        <button class="pill-btn" id="btn-backup">${icon('i-download')}<span>Backup</span></button>
        <button class="pill-btn" id="btn-restore">${icon('i-upload')}<span>Restore</span></button>
      </div>`;
    const cards = (Library.favorites.length ? likedCardHTML() : '') + pls.map((p) => `<div class="card" data-pl="${esc(p.id)}"><div class="art">${coverHTML(p.tracks[0] && p.tracks[0].thumbnail)}<div class="play-ov">${icon('i-play')}</div></div><div class="t">${esc(p.name)}</div><div class="s">${Array.isArray(p.tracks) ? p.tracks.length : 0} songs</div></div>`).join('');
    body += cards
      ? `<div class="lib-grid">${cards}</div>`
      : emptyHTML('No playlists yet', 'Use New playlist above, or import one from YouTube Music.', { ic: 'i-note' });
  }
  view.innerHTML = `<div class="page-title">Library</div>
    <div class="chip-row">${tabs.map(([id, l]) => `<button class="chip ${tab === id ? 'active' : ''}" onclick="location.hash='#/library/${id}'">${l}</button>`).join('')}</div>${body}`;
  bindItems(view);
  const np = $('#btn-newpl');
  if (np) np.addEventListener('click', openCreatePlaylist);
  const im = $('#btn-import');
  if (im) im.addEventListener('click', openImportForm);
  const bk = $('#btn-backup');
  if (bk) bk.addEventListener('click', openBackupForm);
  const rs = $('#btn-restore');
  if (rs) rs.addEventListener('click', openRestoreForm);
  const fp = $('#fav-play');
  if (fp) fp.addEventListener('click', () => { const q = [...Library.favorites]; playSong(q[0], q, 0, 'Liked Songs'); });
  const fsh = $('#fav-shuffle');
  if (fsh) fsh.addEventListener('click', () => { const q = [...Library.favorites].sort(() => Math.random() - 0.5); playSong(q[0], q, 0, 'Liked Songs'); });
  $$('[data-pl]', view).forEach((el) => el.addEventListener('click', () => go(`#/localpl/${el.dataset.pl}`)));
  $$('[data-nav]', view).forEach((el) => el.addEventListener('click', () => go(el.dataset.nav)));
}

/* ---- import a public YT Music playlist/album into local library ---- */
function openImportForm() {
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Import from link';
  if (actions) actions.classList.add('hidden');
  body.innerHTML = `<form class="pl-form" id="im-form" autocomplete="off">
      <div class="pl-form-cover im" aria-hidden="true">${icon('i-download')}</div>
      <label class="pl-form-label" for="im-form-url">Link</label>
      <input id="im-form-url" class="pl-form-input" type="text" inputmode="url" placeholder="https://open.spotify.com/playlist/… atau music.youtube.com/playlist?list=…" />
      <div class="pl-form-hint" id="im-form-hint">Paste a public YouTube Music, YouTube, or Spotify playlist/album link.</div>
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="im-form-cancel">Cancel</button>
        <button type="submit" class="pill-btn primary" id="im-form-go">${icon('i-download')}<span>Import</span></button>
      </div>
    </form>`;
  const input = $('#im-form-url');
  const goBtn = $('#im-form-go');
  const submit = async () => {
    const url = (input && input.value || '').trim();
    if (!url) {
      if (input) { input.focus(); input.classList.add('shake'); setTimeout(() => input.classList.remove('shake'), 400); }
      return;
    }
    if (goBtn) { goBtn.disabled = true; goBtn.innerHTML = icon('i-download') + '<span>Importing…</span>'; }
    try {
      await importFromLink(url, (done, total) => { if (goBtn) goBtn.innerHTML = icon('i-download') + `<span>Matching songs ${done}/${total}…</span>`; const hint = $('#im-form-hint'); if (hint) hint.textContent = `Matching songs ${done}/${total}…`; });
      closeModal();
    } catch (e) {
      toast('Import failed: ' + (e.message || 'try again'));
      if (goBtn) { goBtn.disabled = false; goBtn.innerHTML = icon('i-download') + '<span>Import</span>'; }
    }
  };
  $('#im-form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  $('#im-form-cancel').addEventListener('click', closeModal);
  modal.classList.remove('hidden');
  setTimeout(() => input && input.focus(), 50);
}
function parseSpotifyLink(url) {
  const m = String(url || '').trim().match(/(?:open\.spotify\.com\/(?:intl-[a-z]{2}\/)?|spotify:)(playlist|album)[/:]([A-Za-z0-9]{22})/i);
  return m ? { type: m[1].toLowerCase(), id: m[2] } : null;
}
async function importSpotifyLink(sp, onProgress) {
  let d;
  try {
    d = await api(`/api/import/spotify?type=${sp.type}&id=${encodeURIComponent(sp.id)}`);
  } catch (e) {
    if (/-> 404/.test(e.message || '')) throw new Error('Spotify playlist not found — it may be private.');
    throw e;
  }
  const tracks = (d.tracks || []).slice(0, 100);
  if (!tracks.length) throw new Error('Spotify playlist not found — it may be private.');
  const matched = new Array(tracks.length).fill(null);
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < tracks.length) {
      const i = next++;
      const t = tracks[i];
      try {
        const q = `${t.title} ${t.artist || ''}`.trim();
        const r = await api(`/api/search?q=${encodeURIComponent(q)}&filter=songs`);
        let hit = null;
        for (const sec of r.sections || []) {
          hit = (sec.items || []).find((it) => it.videoId && (it.type === 'song' || !it.type));
          if (hit) break;
        }
        if (hit) matched[i] = songFromItem(hit);
      } catch { /* lagu ini dilewati */ }
      done++;
      if (onProgress) onProgress(done, tracks.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, tracks.length) }, worker));
  const seen = new Set();
  const songs = matched.filter((s) => s && s.videoId && !seen.has(s.videoId) && seen.add(s.videoId));
  if (!songs.length) throw new Error('No songs could be matched in the Azusa catalog.');
  const name = d.title || 'Imported playlist';
  const pl = Library.createPlaylist(name);
  songs.forEach((s) => Library.addToPlaylist(pl.id, s));
  const missing = tracks.length - songs.length;
  toast(missing > 0 ? `Imported "${name}" (${songs.length} songs, ${missing} not found)` : `Imported "${name}" (${songs.length} songs)`);
  if ((location.hash || '').startsWith('#/library')) route();
  else go('#/library');
}
async function importFromLink(url, onProgress) {
  if (!url) return;
  const sp = parseSpotifyLink(url);
  if (sp) { await importSpotifyLink(sp, onProgress); return; }
  if (/spotify/i.test(url)) throw new Error('Link not recognized. Paste a public YouTube Music, YouTube, or Spotify playlist link.');
  toast('Resolving link…');
  let r;
  try {
    r = await api(`/api/resolve?url=${encodeURIComponent(url)}`);
  } catch {
    throw new Error('Link not recognized. Paste a public YouTube Music, YouTube, or Spotify playlist link.');
  }
  if (r.kind === 'song') {
    let song = { videoId: r.videoId, title: 'Loading…', playlistId: r.playlistId };
    try {
      const n = await api(`/api/next?videoId=${encodeURIComponent(r.videoId)}`);
      const hit = (n.queue || []).find((q) => q.videoId === r.videoId) || (n.queue || [])[0];
      if (hit) song = songFromItem(hit);
    } catch {}
    openSongNowPlaying(song);
    return;
  }
  if (r.kind === 'artist') { go(`#/artist/${r.id}`); return; }
  const d = await api(`/api/browse?id=${encodeURIComponent(r.id)}`);
  if (!d.tracks.length) { toast('No tracks found (playlist may be private)'); return; }
  const name = (d.header && d.header.title) || 'Imported playlist';
  const pl = Library.createPlaylist(name);
  d.tracks.forEach((t) => Library.addToPlaylist(pl.id, songFromItem(t)));
  toast(`Imported "${name}" (${d.tracks.length} songs)`);
  if ((location.hash || '').startsWith('#/library')) route();
  else go('#/library');
}

/* ---- backup / restore library as a JSON file ----
   Fields are listed explicitly; account session tokens are
   deliberately never included. Restore also syncs to the account. */
function backupLibrary() {
  const data = {
    app: 'azusa-music',
    version: 2,
    exportedAt: new Date().toISOString(),
    favorites: Library.favorites,
    playlists: Library.playlists,
    history: Library.history,
    saved: Library.saved,
    stats: Library.stats,
    settings: {
      theme: store.get('theme', 'dark'), lang: LANG, accent: currentAccent(),
      vol: store.get('vol', 100),
      sb_on: store.get('sb_on', true),
      yt_hq: store.get('yt_hq', false),
    },
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `azusa-music-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  toast('Backup downloaded');
}
function restoreLibrary() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'application/json,.json';
  inp.onchange = () => {
    const f = inp.files[0];
    if (!f) return;
    if (f.size > BK_CAPS.fileBytes) { toast('Restore failed: Backup file is too large'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        if (typeof reader.result !== 'string' || reader.result.length > BK_CAPS.fileBytes) throw new Error('Backup file is too large');
        const d = JSON.parse(reader.result);
        if (!d || typeof d !== 'object' || Array.isArray(d)
          || (d.app !== 'azusa-music' && d.app !== 'rich-music' && d.app !== 'smw')) throw new Error('Not an Azusa Music backup');
        const hasLib = Array.isArray(d.favorites) || Array.isArray(d.playlists) || Array.isArray(d.saved) || Array.isArray(d.history);
        if (!hasLib) throw new Error('Backup file is empty or invalid');
        // Cap jumlah entri sebelum rebuild; file sah versi sekarang
        // jauh di bawah batas ini (riwayat saja maks 100 di aplikasi).
        const totalTracks = Array.isArray(d.playlists)
          ? d.playlists.reduce((n, p) => n + (p && Array.isArray(p.tracks) ? p.tracks.length : 0), 0) : 0;
        if ((Array.isArray(d.favorites) && d.favorites.length > BK_CAPS.favorites)
          || (Array.isArray(d.playlists) && (d.playlists.length > BK_CAPS.playlists
            || d.playlists.some((p) => p && Array.isArray(p.tracks) && p.tracks.length > BK_CAPS.tracksPerPlaylist)
            || totalTracks > BK_CAPS.totalTracks))
          || (Array.isArray(d.history) && d.history.length > BK_CAPS.history)
          || (Array.isArray(d.saved) && d.saved.length > BK_CAPS.saved)
          || (d.stats && typeof d.stats === 'object' && !Array.isArray(d.stats)
            && Object.keys(d.stats).length > BK_CAPS.stats)) {
          throw new Error('Backup file is too large');
        }
        // Rebuild terhadap skema ketat; data mentah tidak pernah disimpan.
        if (Array.isArray(d.favorites)) store.set('fav', cleanSongs(d.favorites, BK_CAPS.favorites));
        if (Array.isArray(d.playlists)) store.set('pls', cleanPlaylists(d.playlists));
        if (Array.isArray(d.history)) store.set('hist', cleanHistory(d.history));
        if (Array.isArray(d.saved)) store.set('sav', cleanSaved(d.saved));
        if (d.stats && typeof d.stats === 'object' && !Array.isArray(d.stats)) store.set('stats', cleanStats(d.stats));
        if (d.settings && typeof d.settings === 'object') {
          if (d.settings.theme === 'light' || d.settings.theme === 'dark') {
            store.set('theme', d.settings.theme);
            document.documentElement.setAttribute('data-theme', d.settings.theme);
            updateThemeIcon();
          }
          if (d.settings.lang === 'id' || d.settings.lang === 'en') store.set('lang', d.settings.lang);
          if (ACCENTS.some((a) => a.id === d.settings.accent)) applyAccent(d.settings.accent);
          if (typeof d.settings.vol === 'number' && Number.isFinite(d.settings.vol)) {
            const vol = Math.max(0, Math.min(100, d.settings.vol));
            store.set('vol', vol);
            if (vol > 0) { Player.muted = false; store.set('muted', false); }
            applyVolumeUI();
          }
          if (typeof d.settings.sb_on === 'boolean') {
            store.set('sb_on', d.settings.sb_on);
            Player.sbEnabled = d.settings.sb_on;
            $('#np-sb').classList.toggle('on', Player.sbEnabled);
          }
          if (typeof d.settings.yt_hq === 'boolean') {
            store.set('yt_hq', d.settings.yt_hq);
            Player.hq = d.settings.yt_hq;
            updateQualityButton();
          }
        }
        renderSidebarLibrary();
        Account.pushAllFromCache();
        toast('Library restored');
        closeModal();
        route();
      } catch (e) { toast('Restore failed: ' + e.message); }
    };
    reader.onerror = () => toast('Restore failed: could not read file');
    reader.readAsText(f);
  };
  inp.click();
}
function viewLocalPlaylist(view, pid) {
  const pl = Library.playlists.find((p) => p.id === pid);
  if (!pl) {
    view.innerHTML = emptyHTML('Playlist not found', 'It may have been deleted.', { label: 'Your Library', go: '#/library', ic: 'i-library' });
    bindEmptyCtas(view);
    return;
  }
  const rows = pl.tracks.map((s, i) => {
    const up = i === 0 ? ' disabled' : '';
    const dn = i === pl.tracks.length - 1 ? ' disabled' : '';
    return trackRowHTML({ ...s, subtitle: s.artist, plId: pid, plIndex: i, tn: i + 1 }, false,
      `<button class="tbtn btn-qup" data-i="${i}" title="Move up"${up}>${icon('i-chev-up')}</button>` +
      `<button class="tbtn btn-qdn" data-i="${i}" title="Move down"${dn}>${icon('i-chev-down')}</button>` +
      `<button class="tbtn btn-rm" data-vid="${esc(s.videoId)}" title="Remove">${icon('i-x')}</button>`);
  }).join('');
  const head = detailHeadHTML({
    kicker: 'Playlist',
    title: pl.name,
    subtitle: `${pl.tracks.length} song${pl.tracks.length === 1 ? '' : 's'} · Local playlist`,
    cover: pl.tracks[0] && pl.tracks[0].thumbnail,
    gradient: 'playlist',
    actions:
      `<button class="pill-btn primary play-main" id="pl-play" title="Play">${icon('i-play')}<span>Play</span></button>` +
      `<button class="pill-btn" id="pl-shuffle">${icon('i-shuffle')}<span>Shuffle</span></button>` +
      `<button class="pill-btn" id="pl-rename">${icon('i-note')}<span>Rename</span></button>` +
      `<button class="pill-btn" id="pl-del">${icon('i-trash')}<span>Delete</span></button>`,
  });
  view.innerHTML = head +
    (rows ? trackHeadHTML() + `<div class="track-list">${rows}</div>` : emptyHTML('This playlist is empty', 'Open any song and tap Playlist to add it here.', { label: 'Find songs', go: '#/search', ic: 'i-note' }));
  bindItems(view);
  $$('.btn-rm', view).forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    Library.removeFromPlaylist(pid, b.dataset.vid);
    route();
  }));
  $$('.btn-qup', view).forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    if (Library.moveInPlaylist(pid, Number(b.dataset.i), -1)) route();
  }));
  $$('.btn-qdn', view).forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    if (Library.moveInPlaylist(pid, Number(b.dataset.i), 1)) route();
  }));
  if (window.matchMedia('(min-width: 861px)').matches) {
    $$('.track', view).forEach((row) => {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', row.dataset.pi);
        e.dataTransfer.effectAllowed = 'move';
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => row.classList.remove('dragging'));
      row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('drag-over'); });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const from = Number(e.dataTransfer.getData('text/plain'));
        const to = Number(row.dataset.pi);
        if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return;
        const pls = Library.playlists;
        const cur = pls.find((p) => p.id === pid);
        if (!cur) return;
        const [item] = cur.tracks.splice(from, 1);
        cur.tracks.splice(to, 0, item);
        store.set('pls', pls);
        route();
      });
    });
  }
  $('#pl-play').addEventListener('click', () => pl.tracks.length && playSong(pl.tracks[0], [...pl.tracks], 0, pl.name));
  $('#pl-shuffle').addEventListener('click', () => {
    if (!pl.tracks.length) return;
    const q = [...pl.tracks].sort(() => Math.random() - 0.5);
    playSong(q[0], q, 0, pl.name);
  });
  $('#pl-rename').addEventListener('click', () => openRenamePlaylist(pid));
  $('#pl-del').addEventListener('click', () => openDeletePlaylist(pid));
}

/* ---- Browse (album / playlist / artist / mood) ---- */
async function viewBrowse(view, id, kind, extraParams) {
  view.innerHTML = skeletonHTML;
  const d = await api(`/api/browse?id=${encodeURIComponent(id)}${extraParams ? '&params=' + encodeURIComponent(extraParams) : ''}`);
  applyTint(id || kind);
  const h = d.header || { title: '', subtitle: '' };
  const kick = kind === 'artist' ? 'Artist' : kind === 'album' ? 'Album' : kind === 'playlist' ? 'Playlist' : 'Collection';
  let html = '';
  if (h.title) {
    html += `<div class="detail-head ${kind === 'artist' ? 'artist' : ''}">
      ${safeCover(h.thumbnail) ? `<img src="${esc(h.thumbnail)}" alt="">` : `<div class="detail-ph">${icon('i-note')}</div>`}
      <div class="detail-info"><div class="detail-kicker">${kick}</div><h1>${esc(h.title)}</h1>
        <div class="sub">${esc([h.strapline, h.subtitle].filter(Boolean).join(' • '))}${h.description ? `<br><span style="font-size:12.5px">${esc(h.description.slice(0, 260))}${h.description.length > 260 ? '…' : ''}</span>` : ''}</div>
        <div class="detail-actions">
          ${d.tracks.length ? `<button class="pill-btn primary play-main" id="br-play" title="Play">${icon('i-play')}<span>Play</span></button><button class="pill-btn" id="br-shuffle">${icon('i-shuffle')}<span>Shuffle</span></button>` : ''}
          <button class="pill-btn" id="br-save">${icon(Library.isSaved(id) ? 'i-save-f' : 'i-save')}<span>${Library.isSaved(id) ? 'Saved' : 'Save'}</span></button>
        </div>
      </div></div>`;
  }
  if (d.tracks.length) {
    const headerArtist = (h.artists && h.artists[0] && h.artists[0].name) || h.strapline || '';
    const headerArtistId = (h.artists && h.artists[0] && h.artists[0].browseId) || '';
    html += `${trackHeadHTML()}<div class="track-list">${d.tracks.map((t, i) => {
      const fromArr = (t.artists || []).map((a) => a.name).filter(Boolean).join(', ');
      const artist = t.artist || fromArr || headerArtist;
      return trackRowHTML({
        ...t,
        tn: i + 1,
        artist,
        subtitle: artist || t.subtitle,
        artistBrowseId: t.artistBrowseId || (t.artists && t.artists[0] && t.artists[0].browseId) || headerArtistId,
        duration: normalizeDuration(t.duration),
      });
    }).join('')}</div>`;
  }
  html += (d.sections || []).map(shelfHTML).join('');
  view.innerHTML = html || emptyHTML('Nothing here', 'This page has no songs or related albums yet.', { label: 'Go home', go: '#/home', ic: 'i-note' });
  bindItems(view);
  const toSongs = () => d.tracks.map((t) => ({ ...songFromItem(t), thumbnail: t.thumbnail || h.thumbnail }));
  const bp = $('#br-play');
  if (bp) bp.addEventListener('click', () => { const q = toSongs(); playSong(q[0], q, 0, h.title || ''); });
  const bs = $('#br-shuffle');
  if (bs) bs.addEventListener('click', () => { const q = toSongs().sort(() => Math.random() - 0.5); playSong(q[0], q, 0, h.title || ''); });
  const bsv = $('#br-save');
  if (bsv) bsv.addEventListener('click', () => {
    Library.toggleSaved({
      type: kind === 'artist' ? 'artist' : kind === 'album' ? 'album' : 'playlist',
      browseType: kind, browseId: id,
      title: h.title, subtitle: h.subtitle || '', thumbnail: h.thumbnail,
    });
    bsv.innerHTML = icon(Library.isSaved(id) ? 'i-save-f' : 'i-save') + `<span>${Library.isSaved(id) ? 'Saved' : 'Save'}</span>`;
  });
  // playing track highlight handled implicitly on rerender
}

/* ================= song overflow menu ================= */
function openSongMenu(song, opts = {}) {
  if (!song || !song.videoId) return;
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  if (actions) actions.classList.remove('hidden');
  $('#modal-title').textContent = displayTitle(song.title) || 'Song';
  const liked = Library.isFav(song.videoId);
  const qi = opts.qi;
  const inUserQ = Number.isFinite(qi) && qi > Player.index && Player.queue[qi] && Player.queue[qi]._user;
  const isFirst = inUserQ && (qi === Player.index + 1 || !(Player.queue[qi - 1] && Player.queue[qi - 1]._user));
  const isLast = inUserQ && !(Player.queue[qi + 1] && Player.queue[qi + 1]._user);
  const inPl = !!(opts.plId && Number.isFinite(opts.plIndex));
  const pl = inPl ? Library.playlists.find((p) => p.id === opts.plId) : null;
  const isPlFirst = inPl && opts.plIndex === 0;
  const isPlLast = inPl && pl && opts.plIndex === pl.tracks.length - 1;
  const row = (act, ic, label, disabled) =>
    `<button type="button" class="modal-row${disabled ? ' disabled' : ''}" data-act="${act}"${disabled ? ' disabled' : ''}>${icon(ic)}<span>${label}</span></button>`;
  body.innerHTML = `<div class="sm-head">
      ${coverHTML(song.thumbnail, 'sm')}
      <div class="sm-meta"><div class="sm-t">${esc(displayTitle(song.title))}</div><div class="sm-s">${esc(song.artist || song.subtitle || '')}</div></div>
    </div>
    ${row('next', 'i-next', 'Play next')}
    ${row('queue', 'i-queue', 'Add to queue')}
    ${row('fav', liked ? 'i-heart-f' : 'i-heart-o', liked ? 'Favorited' : 'Favorite')}
    ${row('pl', 'i-plus', 'Add to playlist')}
    ${row('dl', 'i-download', 'Download')}
    ${row('share', 'i-share', 'Share')}
    ${row('artist', 'i-search', 'Go to artist')}
    ${inUserQ ? `${row('up', 'i-chev-up', 'Move up', isFirst)}${row('dn', 'i-chev-down', 'Move down', isLast)}${row('rm', 'i-x', 'Remove from queue')}` : ''}
    ${inPl ? `${row('plup', 'i-chev-up', 'Move up', isPlFirst)}${row('pldn', 'i-chev-down', 'Move down', isPlLast)}${row('plrm', 'i-x', 'Remove from playlist')}` : ''}`;
  $$('[data-act]', body).forEach((b) => b.addEventListener('click', () => {
    if (b.disabled) return;
    const a = b.dataset.act;
    if (a === 'next') queueSong(song, true);
    else if (a === 'queue') queueSong(song, false);
    else if (a === 'fav') Library.toggleFav(song);
    else if (a === 'pl') { openAddToPlaylist(song); return; }
    else if (a === 'dl') downloadSong(song);
    else if (a === 'share') { shareSong(song); }
    else if (a === 'artist') { goToArtist(song); }
    else if (a === 'up') moveQueued(qi, -1);
    else if (a === 'dn') moveQueued(qi, 1);
    else if (a === 'rm') removeQueued(qi);
    else if (a === 'plup') { if (Library.moveInPlaylist(opts.plId, opts.plIndex, -1)) route(); }
    else if (a === 'pldn') { if (Library.moveInPlaylist(opts.plId, opts.plIndex, 1)) route(); }
    else if (a === 'plrm') { Library.removeFromPlaylist(opts.plId, song.videoId); route(); }
    closeModal();
  }));
  modal.classList.remove('hidden');
}

function openNowPlayingMore() {
  const song = focusedSong();
  if (!song) return;
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  if (actions) actions.classList.remove('hidden');
  $('#modal-title').textContent = displayTitle(song.title) || 'More';
  const row = (act, ic, label, on) =>
    `<button type="button" class="modal-row${on ? ' on' : ''}" data-npact="${act}">${icon(ic)}<span>${label}</span></button>`;
  body.innerHTML = `
    ${row('dl', 'i-download', 'Download')}
    ${row('share', 'i-share', 'Share')}
    ${row('artist', 'i-search', 'Go to artist')}
    ${row('autoplay', 'i-radio', Player.autoplay ? 'Autoplay on' : 'Autoplay off', Player.autoplay)}
    ${row('speed', 'i-clock', `Speed · ${Player.speed}×`)}
    ${row('float', 'i-pip', Player.floatOn ? 'Widget on' : 'Widget')}
    ${row('quality', 'i-expand', Player.hq ? 'Quality · Max' : 'Quality · YouTube Music')}
    ${row('sb', 'i-next', Player.sbEnabled ? 'SponsorBlock on' : 'SponsorBlock')}`;
  $$('[data-npact]', body).forEach((b) => b.addEventListener('click', () => {
    const a = b.dataset.npact;
    if (a === 'dl') downloadSong(song);
    else if (a === 'share') shareSong(song);
    else if (a === 'artist') goToArtist(song);
    else if (a === 'autoplay') toggleAutoplay();
    else if (a === 'speed') cycleSpeed();
    else if (a === 'float') toggleFloatWidget();
    else if (a === 'quality') toggleQuality();
    else if (a === 'sb') toggleSB();
    closeModal();
  }));
  modal.classList.remove('hidden');
}
function syncNpMore() {
  const btn = $('#np-more');
  if (btn) btn.classList.toggle('has-on', !!(Player.floatOn || Player.sbEnabled || Player.hq || !Player.autoplay));
}
function closeModal() {
  const modal = $('#modal');
  if (modal) modal.classList.add('hidden');
  const actions = $('.modal-actions');
  if (actions) actions.classList.remove('hidden');
}
function songArtistBrowseId(s) {
  if (!s) return '';
  if (s.artistBrowseId) return s.artistBrowseId;
  const a = s.artists && s.artists[0];
  return (a && a.browseId) || '';
}
function goToArtist(song) {
  const s = song || focusedSong();
  if (!s) return;
  const id = songArtistBrowseId(s);
  closeNowPlaying();
  if (id) go(`#/artist/${id}`);
  else if (s.artist) go(`#/search/${encodeURIComponent(String(s.artist).split(',')[0].trim())}`);
}
async function openSharedSong(videoId) {
  if (!videoId) return;
  let song = { videoId, title: 'Song' };
  try {
    const d = await api(`/api/next?videoId=${encodeURIComponent(videoId)}`);
    const hit = (d.queue || []).find((q) => q.videoId === videoId) || (d.queue || [])[0];
    if (hit) song = songFromItem(hit);
  } catch {}
  openSongNowPlaying(song);
}
async function shareSong(song) {
  const s = song || focusedSong();
  if (!s || !s.videoId) return;
  const url = `${location.origin}${location.pathname}#/song/${s.videoId}`;
  const title = displayTitle(s.title) || s.title || 'Song';
  const text = s.artist ? `${title} — ${s.artist}` : title;
  if (navigator.share) {
    try {
      await navigator.share({ title, text, url });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(url);
    else {
      const ta = document.createElement('textarea');
      ta.value = url; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    toast('Link copied');
  } catch {
    toast(url);
  }
}
function openSleepTimer() {
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Sleep timer';
  if (actions) actions.classList.add('hidden');
  const active = !!Player.sleepTimer;
  body.innerHTML = `<form class="pl-form" id="sl-form">
      <div class="pl-form-cover" aria-hidden="true">${icon('i-clock')}</div>
      <div class="pl-form-hint">${active ? 'A timer is already running. Pick a new time to replace it.' : 'Pause playback after the selected time.'}</div>
      <div class="pl-presets" id="sl-presets">
        ${[15, 30, 45, 60].map((m) => `<button type="button" class="chip" data-m="${m}">${m} min</button>`).join('')}
      </div>
      <label class="pl-form-label" for="sl-mins">Custom (minutes)</label>
      <input id="sl-mins" class="pl-form-input" type="number" min="0" max="240" placeholder="e.g. 20" />
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="sl-cancel-timer">${active ? 'Cancel timer' : 'Close'}</button>
        <button type="submit" class="pill-btn primary">Start</button>
      </div>
    </form>`;
  const input = $('#sl-mins');
  const start = (m) => {
    clearTimeout(Player.sleepTimer);
    Player.sleepTimer = null;
    $('#np-sleep') && $('#np-sleep').classList.remove('on');
    if (m > 0) {
      Player.sleepTimer = setTimeout(() => {
        userPause();
        Player.sleepTimer = null;
        $('#np-sleep') && $('#np-sleep').classList.remove('on');
        toast('Sleep timer: paused');
      }, m * 60000);
      $('#np-sleep') && $('#np-sleep').classList.add('on');
      toast(`Sleeping in ${m} min`);
    } else toast('Sleep timer cancelled');
    closeModal();
  };
  $$('#sl-presets .chip').forEach((c) => c.addEventListener('click', () => start(Number(c.dataset.m))));
  $('#sl-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const m = Number(input.value);
    if (!Number.isFinite(m) || m < 0) { input.classList.add('shake'); setTimeout(() => input.classList.remove('shake'), 400); return; }
    start(m);
  });
  $('#sl-cancel-timer').addEventListener('click', () => {
    if (Player.sleepTimer) start(0);
    else closeModal();
  });
  modal.classList.remove('hidden');
  setTimeout(() => input && input.focus(), 50);
}
function openBackupForm() {
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Backup library';
  if (actions) actions.classList.add('hidden');
  body.innerHTML = `<div class="pl-form">
      <div class="pl-form-cover" aria-hidden="true">${icon('i-download')}</div>
      <div class="pl-form-hint">Download a JSON file of your playlists, favorites, history, and settings. Keep it somewhere safe.</div>
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="bk-close">Cancel</button>
        <button type="button" class="pill-btn primary" id="bk-go">${icon('i-download')}<span>Download backup</span></button>
      </div>
    </div>`;
  $('#bk-close').addEventListener('click', closeModal);
  $('#bk-go').addEventListener('click', () => { backupLibrary(); closeModal(); });
  modal.classList.remove('hidden');
}
function openRestoreForm() {
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Restore library';
  if (actions) actions.classList.add('hidden');
  body.innerHTML = `<div class="pl-form">
      <div class="pl-form-cover im" aria-hidden="true">${icon('i-upload')}</div>
      <div class="pl-form-hint">This replaces your current library with the backup file. Playlists and favorites on this device will be overwritten.</div>
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="rs-close">Cancel</button>
        <button type="button" class="pill-btn primary" id="rs-go">${icon('i-upload')}<span>Choose file</span></button>
      </div>
    </div>`;
  $('#rs-close').addEventListener('click', closeModal);
  $('#rs-go').addEventListener('click', () => restoreLibrary());
  modal.classList.remove('hidden');
}
function openCreatePlaylist() {
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Create playlist';
  if (actions) actions.classList.add('hidden');
  body.innerHTML = `<form class="pl-form" id="pl-form" autocomplete="off">
      <div class="pl-form-cover" aria-hidden="true">${icon('i-note')}</div>
      <label class="pl-form-label" for="pl-form-name">Playlist name</label>
      <input id="pl-form-name" class="pl-form-input" type="text" maxlength="80" placeholder="My playlist" />
      <div class="pl-form-hint">Give it a name — you can add songs anytime.</div>
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="pl-form-cancel">Cancel</button>
        <button type="submit" class="pill-btn primary" id="pl-form-create">${icon('i-plus')}<span>Create</span></button>
      </div>
    </form>`;
  const input = $('#pl-form-name');
  const submit = () => {
    const name = (input && input.value || '').trim();
    if (!name) {
      if (input) { input.focus(); input.classList.add('shake'); setTimeout(() => input.classList.remove('shake'), 400); }
      return;
    }
    Library.createPlaylist(name);
    closeModal();
    toast(`Created “${name}”`);
    if ((location.hash || '').startsWith('#/library')) route();
    else go('#/library');
  };
  $('#pl-form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  $('#pl-form-cancel').addEventListener('click', closeModal);
  modal.classList.remove('hidden');
  setTimeout(() => input && input.focus(), 50);
}
function openRenamePlaylist(pid) {
  const pl = Library.playlists.find((p) => p.id === pid);
  if (!pl) return;
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Rename playlist';
  if (actions) actions.classList.add('hidden');
  body.innerHTML = `<form class="pl-form" id="rn-form" autocomplete="off">
      <div class="pl-form-cover" aria-hidden="true">${icon('i-note')}</div>
      <label class="pl-form-label" for="rn-name">Playlist name</label>
      <input id="rn-name" class="pl-form-input" type="text" maxlength="80" value="${esc(pl.name)}" />
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="rn-cancel">Cancel</button>
        <button type="submit" class="pill-btn primary">Save</button>
      </div>
    </form>`;
  const input = $('#rn-name');
  $('#rn-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = (input.value || '').trim();
    if (!name) { input.classList.add('shake'); setTimeout(() => input.classList.remove('shake'), 400); return; }
    Library.renamePlaylist(pid, name);
    closeModal();
    toast('Playlist renamed');
    route();
  });
  $('#rn-cancel').addEventListener('click', closeModal);
  modal.classList.remove('hidden');
  setTimeout(() => { if (input) { input.focus(); input.select(); } }, 50);
}
function openDeletePlaylist(pid) {
  const pl = Library.playlists.find((p) => p.id === pid);
  if (!pl) return;
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  $('#modal-title').textContent = 'Delete playlist';
  if (actions) actions.classList.add('hidden');
  body.innerHTML = `<div class="pl-form">
      <div class="pl-form-cover im" aria-hidden="true">${icon('i-trash')}</div>
      <div class="pl-form-hint">Delete “${esc(pl.name)}”? This can’t be undone. The songs themselves stay in YouTube Music.</div>
      <div class="pl-form-actions">
        <button type="button" class="pill-btn" id="dlpl-cancel">Cancel</button>
        <button type="button" class="pill-btn primary" id="dlpl-go">${icon('i-trash')}<span>Delete</span></button>
      </div>
    </div>`;
  $('#dlpl-cancel').addEventListener('click', closeModal);
  $('#dlpl-go').addEventListener('click', () => {
    Library.deletePlaylist(pid);
    closeModal();
    toast('Playlist deleted');
    go('#/library');
  });
  modal.classList.remove('hidden');
}

/* ================= add-to-playlist modal ================= */
function openAddToPlaylist(song) {
  const modal = $('#modal');
  const body = $('#modal-body');
  const actions = $('.modal-actions');
  if (actions) actions.classList.remove('hidden');
  $('#modal-title').textContent = 'Add to playlist';
  const inPlaylist = (p) => Array.isArray(p.tracks) && p.tracks.some((t) => t.videoId === song.videoId);
  const render = () => {
    const pls = Library.playlists;
    const liked = Library.isFav(song.videoId);
    const showFilter = pls.length > 6;
    body.innerHTML = `<div class="q-modal-row">
        <button class="pill-btn" id="q-playnext">${icon('i-next')}<span>Play next</span></button>
        <button class="pill-btn" id="q-add">${icon('i-queue')}<span>Add to queue</span></button>
      </div>
      <input id="newpl-name" placeholder="New playlist name…">
      <button class="pill-btn primary" id="newpl-create" style="margin-bottom:12px">Create & add</button>
      <div class="pl-list-label">Your playlists</div>
      ${showFilter ? `<input id="pl-filter" class="pl-filter" placeholder="Find a playlist…" autocomplete="off">` : ''}
      <button type="button" class="modal-row pl-pick" data-liked="1">
        <span class="pl-pick-ph liked">${icon('i-heart-f')}</span>
        <span class="pl-pick-meta"><span class="pl-pick-name">Liked Songs</span><span class="pl-pick-count">${Library.favorites.length} song${Library.favorites.length === 1 ? '' : 's'}</span></span>
        <span class="pl-check">${liked ? icon('i-heart-f') : ''}</span>
      </button>
      <div id="pl-pick-list">${pls.map((p) => {
        const cover = p.tracks[0] && p.tracks[0].thumbnail;
        const n = Array.isArray(p.tracks) ? p.tracks.length : 0;
        const has = inPlaylist(p);
        return `<button type="button" class="modal-row pl-pick${has ? ' in' : ''}" data-id="${esc(p.id)}" data-name="${esc(String(p.name || '').toLowerCase())}">
          ${cover ? `<img class="pl-pick-art" src="${esc(cover)}" alt="">` : `<span class="pl-pick-ph">${icon('i-note')}</span>`}
          <span class="pl-pick-meta"><span class="pl-pick-name">${esc(p.name)}</span><span class="pl-pick-count">${has ? 'Added · ' : ''}${n} song${n === 1 ? '' : 's'}</span></span>
          <span class="pl-check">${has ? icon('i-plus') : ''}</span>
        </button>`;
      }).join('') || '<div class="empty-note">No playlists yet</div>'}</div>`;
    $('#q-playnext').addEventListener('click', () => { queueSong(song, true); closeModal(); });
    $('#q-add').addEventListener('click', () => { queueSong(song, false); closeModal(); });
    $('#newpl-create').addEventListener('click', () => {
      const name = $('#newpl-name').value.trim();
      if (!name) return;
      const pl = Library.createPlaylist(name);
      Library.addToPlaylist(pl.id, song);
      toast(`Added to "${name}"`);
      modal.classList.add('hidden');
    });
    // Liked Songs row toggles favorite
    const likedRow = $('.pl-pick[data-liked]', body);
    if (likedRow) likedRow.addEventListener('click', () => { Library.toggleFav(song); closeModal(); });
    // playlist rows: toggle membership (add if absent, remove if already in)
    $$('.pl-pick[data-id]', body).forEach((r) => r.addEventListener('click', () => {
      const pl = Library.playlists.find((p) => p.id === r.dataset.id);
      if (!pl) return;
      if (inPlaylist(pl)) { Library.removeFromPlaylist(pl.id, song.videoId); toast(`Removed from "${pl.name}"`); }
      else { Library.addToPlaylist(pl.id, song); toast(`Added to "${pl.name}"`); }
      render(); // refresh indicators in place
    }));
    const filter = $('#pl-filter', body);
    if (filter) filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      $$('#pl-pick-list .pl-pick', body).forEach((r) => {
        r.style.display = !q || (r.dataset.name || '').includes(q) ? '' : 'none';
      });
    });
  };
  render();
  modal.classList.remove('hidden');
}
$('#modal-cancel').addEventListener('click', closeModal);
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

/* ================= wire up controls ================= */
$('#mini-play').addEventListener('click', (e) => { e.stopPropagation(); togglePlay(); });
$('#mini-next').addEventListener('click', (e) => { e.stopPropagation(); nextTrack(false); });
$('#mini-prev').addEventListener('click', (e) => { e.stopPropagation(); prevTrack(); });
$('#mini-like').addEventListener('click', (e) => { e.stopPropagation(); if (Player.current) Library.toggleFav(Player.current); });
/* open Now Playing from art / title / expand button */
const openNP = (e) => {
  e.stopPropagation();
  Player.pending = null;
  renderNowPlaying();
  renderPlayButtons();
  updateLikeButtons();
  openNowPlaying();
};
$('#mini-art').addEventListener('click', openNP);
$('.mini-meta').addEventListener('click', openNP);
$('#mini-open').addEventListener('click', openNP);
const openQueue = (e) => { e.stopPropagation(); openNowPlaying(); switchNPTab('queue'); };
$('#mini-queue').addEventListener('click', openQueue);
$('#mini-queue-m').addEventListener('click', openQueue);
const miniLyricsBtn = $('#mini-lyrics');
if (miniLyricsBtn) miniLyricsBtn.addEventListener('click', (e) => { e.stopPropagation(); openNowPlaying(); switchNPTab('lyrics'); });
/* shuffle / repeat on the bar (synced with Now Playing buttons) */
$('#mini-shuffle').addEventListener('click', (e) => {
  e.stopPropagation();
  Player.shuffle = !Player.shuffle;
  $('#mini-shuffle').classList.toggle('on', Player.shuffle);
  $('#np-shuffle').classList.toggle('on', Player.shuffle);
  toast(Player.shuffle ? 'Shuffle on' : 'Shuffle off');
});
$('#mini-repeat').addEventListener('click', (e) => {
  e.stopPropagation();
  Player.repeat = (Player.repeat + 1) % 3;
  const on = Player.repeat > 0;
  const ic = icon(Player.repeat === 2 ? 'i-repeat-1' : 'i-repeat');
  $('#mini-repeat').classList.toggle('on', on); $('#mini-repeat').innerHTML = ic;
  $('#np-repeat').classList.toggle('on', on); $('#np-repeat').innerHTML = ic;
  persistQueue();
  toast(['Repeat off', 'Repeat all', 'Repeat one'][Player.repeat]);
});
/* ---- volume + mute (single source of truth) ---- */
function volumeIconId(vol, muted) {
  if (muted || vol <= 0) return 'i-volume-mute';
  if (vol < 50) return 'i-volume-low';
  return 'i-volume';
}
function applyVolumeUI() {
  const vol = Player.muted ? 0 : Number(store.get('vol', 100));
  if (Player.yt && Player.ready) { try { Player.yt.setVolume(vol); } catch {} }
  if (Player.audio) { try { Player.audio.volume = Math.max(0, Math.min(1, vol / 100)); } catch {} }
  if (window.AzusaNative && window.AzusaNative.setVolume) {
    try { window.AzusaNative.setVolume(Math.max(0, Math.min(1, vol / 100))); } catch {}
  }
  const mv = $('#mini-volume'); if (mv) mv.value = vol;
  const nv = $('#np-volume'); if (nv) nv.value = vol;
  const icId = volumeIconId(Number(store.get('vol', 100)), Player.muted);
  $$('#mini-mute use, #np-mute use').forEach((u) => u.setAttribute('href', '#' + icId));
  [$('#mini-mute'), $('#np-mute')].forEach((b) => {
    if (!b) return;
    b.classList.toggle('on', Player.muted);
    b.title = Player.muted ? 'Unmute (M)' : 'Mute (M)';
  });
}
function toggleMute() {
  if (!Player.muted) {
    // mute: remember current volume, then zero it
    Player.preMuteVol = Number(store.get('vol', 100)) || 0;
    Player.muted = true;
  } else {
    // unmute: if stored volume is 0, restore to the pre-mute level (or 100)
    Player.muted = false;
    if (Number(store.get('vol', 100)) <= 0) store.set('vol', Player.preMuteVol > 0 ? Player.preMuteVol : 100);
  }
  store.set('muted', Player.muted);
  applyVolumeUI();
  toast(Player.muted ? 'Muted' : 'Unmuted');
}
/* dragging either slider sets the real volume and clears mute */
function onVolumeInput(value) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  store.set('vol', v);
  Player.muted = v <= 0;
  store.set('muted', Player.muted);
  if (v > 0) Player.preMuteVol = v;
  applyVolumeUI();
}
/* volume on the bar */
$('#mini-volume').addEventListener('input', (e) => onVolumeInput(e.target.value));
$('#mini-mute').addEventListener('click', (e) => { e.stopPropagation(); toggleMute(); });
/* click-to-seek on the bar */
$('#mini-bar').addEventListener('click', (e) => {
  if (Player.cued) return;
  const r = e.currentTarget.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const dur = engDur();
  if (dur) engSeek(frac * dur);
});
$('#np-close').addEventListener('click', closeNowPlaying);
$('#np-play').addEventListener('click', toggleNowPlayingPlay);
$('#np-next').addEventListener('click', () => nextTrack(false));
$('#np-prev').addEventListener('click', prevTrack);
$('#np-like').addEventListener('click', () => focusedSong() && Library.toggleFav(focusedSong()));
$('#np-playnext').addEventListener('click', () => {
  const s = focusedSong();
  if (!s) return;
  queueSong(s, true);
  Player.pending = null;
  renderNowPlaying();
  renderPlayButtons();
  updateLikeButtons();
  switchNPTab('queue');
});
$('#np-queueadd').addEventListener('click', () => {
  const s = focusedSong();
  if (!s) return;
  queueSong(s, false);
  Player.pending = null;
  renderNowPlaying();
  renderPlayButtons();
  updateLikeButtons();
  switchNPTab('queue');
});
$('#np-addpl').addEventListener('click', () => focusedSong() && openAddToPlaylist(focusedSong()));
$('#np-download').addEventListener('click', () => focusedSong() && downloadSong(focusedSong()));
$('#np-shuffle').addEventListener('click', function () {
  Player.shuffle = !Player.shuffle;
  this.classList.toggle('on', Player.shuffle);
  $('#mini-shuffle').classList.toggle('on', Player.shuffle);
  persistQueue();
  toast(Player.shuffle ? 'Shuffle on' : 'Shuffle off');
});
$('#np-repeat').addEventListener('click', function () {
  Player.repeat = (Player.repeat + 1) % 3;
  const on = Player.repeat > 0;
  const ic = icon(Player.repeat === 2 ? 'i-repeat-1' : 'i-repeat');
  this.classList.toggle('on', on); this.innerHTML = ic;
  $('#mini-repeat').classList.toggle('on', on); $('#mini-repeat').innerHTML = ic;
  persistQueue();
  toast(['Repeat off', 'Repeat all', 'Repeat one'][Player.repeat]);
});
$('#np-speed').addEventListener('click', cycleSpeed);
$('#np-float').addEventListener('click', toggleFloatWidget);
$('#mini-float').addEventListener('click', (e) => { e.stopPropagation(); toggleFloatWidget(); });
$('#np-quality').addEventListener('click', toggleQuality);
$('#np-sb').addEventListener('click', toggleSB);
$('#np-volume').addEventListener('input', (e) => onVolumeInput(e.target.value));
$('#np-mute').addEventListener('click', (e) => { e.stopPropagation(); toggleMute(); });
$('#np-lyric-preview').addEventListener('click', () => switchNPTab('lyrics'));
$('#np-sleep').addEventListener('click', openSleepTimer);
const npShare = $('#np-share');
if (npShare) npShare.addEventListener('click', () => shareSong(focusedSong()));
const npMore = $('#np-more');
if (npMore) npMore.addEventListener('click', openNowPlayingMore);
$('#np-artist').addEventListener('click', (e) => { e.stopPropagation(); goToArtist(focusedSong()); });

let seekDragging = false;
const range = $('#np-range');
range.addEventListener('input', () => { seekDragging = true; });
range.addEventListener('change', () => {
  seekDragging = false;
  if (isPreviewing()) return;
  const dur = engDur();
  if (dur) engSeek((range.value / 1000) * dur);
});

function switchNPTab(name) {
  $$('.np-tab').forEach((t) => t.classList.toggle('active', t.dataset.nptab === name));
  $$('.np-pane').forEach((p) => p.classList.toggle('active', p.id === 'np-' + name));
  if (name === 'related') loadRelated();
  if (name === 'lyrics') { lastLyricIdx = -2; }
  if (name === 'queue') renderQueue();
}
$$('.np-tab').forEach((t) => t.addEventListener('click', () => switchNPTab(t.dataset.nptab)));

/* ---- karaoke (big lyrics) mode ---- */
function applyKaraoke() {
  const on = !!store.get('karaoke', false);
  const pane = $('#np-lyrics');
  if (pane) pane.classList.toggle('karaoke', on);
  const btn = $('#lyrics-karaoke');
  if (btn) {
    btn.classList.toggle('on', on);
    btn.title = on ? 'Karaoke mode on — tap for normal lyrics' : 'Karaoke mode — bigger lyrics';
  }
}
function toggleKaraoke() {
  store.set('karaoke', !store.get('karaoke', false));
  applyKaraoke();
  lastLyricIdx = -2; // force re-highlight/scroll with the new sizing
  toast(store.get('karaoke', false) ? 'Karaoke mode on' : 'Karaoke mode off');
}
const karaokeBtn = $('#lyrics-karaoke');
if (karaokeBtn) karaokeBtn.addEventListener('click', toggleKaraoke);

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  if (e.code === 'ArrowRight' && e.shiftKey) nextTrack(false);
  if (e.code === 'ArrowLeft' && e.shiftKey) prevTrack();
  if (e.code === 'Escape') closeNowPlaying();
  if (e.code === 'KeyL') toggleTheme();
  if (e.code === 'KeyM') toggleMute();
  if (e.code === 'KeyP') { e.preventDefault(); toggleFloatWidget(); }
});

/* topbar back / forward */
$('#nav-back').addEventListener('click', () => history.back());
$('#nav-fwd').addEventListener('click', () => history.forward());
/* collapse / expand the desktop sidebar. A dedicated button in the
   library header toggles it; the "Your Library" title navigates to the page. */
function setSidebarCollapsed(on) {
  document.body.classList.toggle('lib-collapsed', !!on);
  store.set('lib_collapsed', !!on);
  const c = $('#lib-collapse');
  if (c) c.title = on ? 'Expand your library' : 'Collapse your library';
  const t = $('#lib-title-btn');
  if (t) t.title = on ? 'Expand your library' : 'Open your library';
}
const libCollapseBtn = $('#lib-collapse');
if (libCollapseBtn) libCollapseBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setSidebarCollapsed(!document.body.classList.contains('lib-collapsed'));
});
$('#lib-title-btn').addEventListener('click', () => {
  // while collapsed, the library icon is the only control — use it to expand;
  // otherwise it opens the library page
  if (document.body.classList.contains('lib-collapsed')) setSidebarCollapsed(false);
  else go('#/library');
});
if (store.get('lib_collapsed', false)) setSidebarCollapsed(true);
const sideQBtn = $('#side-queue-btn');
if (sideQBtn) sideQBtn.addEventListener('click', () => { openNowPlaying(); switchNPTab('queue'); });
const sideQClr = $('#side-q-clear');
if (sideQClr) sideQClr.addEventListener('click', (e) => { e.stopPropagation(); clearUserQueue(); });
$('#miniplayer').addEventListener('click', (e) => {
  e.stopPropagation(); // ketukan miniplayer tidak pernah tembus ke lagu di belakang
  if (e.target.closest('button, input, .pb-bar, .pb-seek')) return;
  Player.pending = null;
  renderNowPlaying();
  renderPlayButtons();
  updateLikeButtons();
  openNowPlaying();
});
(() => {
  const np = $('#nowplaying');
  let startY = 0;
  np.addEventListener('touchstart', (e) => { startY = e.changedTouches[0].clientY; }, { passive: true });
  np.addEventListener('touchend', (e) => {
    const dy = e.changedTouches[0].clientY - startY;
    if (dy > 90 && window.innerWidth < 1100) closeNowPlaying();
  }, { passive: true });
})();

/* ================= floating widget / Picture-in-Picture ================= */
Player.pipWin = null;
Player.floatOn = false;

const FW_CSS = `
  :root { color-scheme: dark; }
  html, body { margin: 0; height: 100%; background: #121212; color: #fff;
    font-family: Figtree, Segoe UI, sans-serif; overflow: hidden; }
  html[data-theme="light"] { color-scheme: light; }
  html[data-theme="light"] body { background: #fff; color: #121212; }
  #float-widget {
    display: flex; align-items: center; gap: 10px; height: 100%;
    padding: 10px 12px; box-sizing: border-box;
    background: linear-gradient(135deg, #1a1a1a, #121212);
  }
  html[data-theme="light"] #float-widget { background: linear-gradient(135deg, #f4f4f4, #fff); }
  #fw-art { width: 72px; height: 72px; border-radius: 8px; object-fit: cover; background: #282828; flex-shrink: 0; }
  .fw-meta { min-width: 0; flex: 1; }
  #fw-title { font-size: 14px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #fw-artist { font-size: 12px; opacity: .65; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #fw-lyric { margin-top: 5px; font-size: 12px; font-weight: 700; color: #1ed760; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; line-height: 1.3; }
  #fw-lyric:empty { display: none; }
  .fw-bar { margin-top: 8px; height: 4px; background: rgba(255,255,255,.22); border-radius: 99px; cursor: pointer; overflow: hidden; }
  html[data-theme="light"] .fw-bar { background: rgba(0,0,0,.18); }
  #fw-fill { height: 100%; width: 0; background: #1ed760; border-radius: 99px; }
  .fw-controls { display: flex; align-items: center; gap: 2px; }
  .fw-btn { width: 32px; height: 32px; border: none; background: none; color: inherit; border-radius: 50%;
    display: flex; align-items: center; justify-content: center; cursor: pointer; }
  .fw-btn:hover { background: rgba(255,255,255,.1); }
  .fw-play { width: 38px; height: 38px; background: #fff; color: #000; }
  html[data-theme="light"] .fw-play { background: #121212; color: #fff; }
  .fw-btn .ic { width: 16px; height: 16px; fill: currentColor; display: block; }
  .hidden { display: none !important; }
`;

function widgetDocs() {
  const docs = [document];
  if (Player.pipWin && !Player.pipWin.closed) docs.push(Player.pipWin.document);
  return docs;
}
function syncFloatWidget() {
  const s = Player.current;
  const playing = engPlaying();
  const ic = icon(playing ? 'i-pause' : 'i-play');
  for (const doc of widgetDocs()) {
    const art = doc.getElementById('fw-art');
    const title = doc.getElementById('fw-title');
    const artist = doc.getElementById('fw-artist');
    const play = doc.querySelector('[data-fw="play"]');
    if (art && s) art.src = safeCover(s.thumbnail) || COVER_PH;
    if (title) title.textContent = s ? s.title : '—';
    if (artist) artist.textContent = s ? (s.artist || s.subtitle || '') : '—';
    if (play) play.innerHTML = ic;
  }
  $('#mini-float')?.classList.toggle('on', Player.floatOn);
  $('#np-float')?.classList.toggle('on', Player.floatOn);
  syncNpMore();
  if (s && s.thumbnail) loadPipArt(s.thumbnail);
}
function syncFloatLyric(text) {
  const t = text || '';
  for (const doc of widgetDocs()) {
    const el = doc.getElementById('fw-lyric');
    if (el) el.textContent = t;
  }
}
function syncFloatProgress(pct) {
  for (const doc of widgetDocs()) {
    const fill = doc.getElementById('fw-fill');
    if (fill) fill.style.width = (pct || 0) + '%';
  }
}
function bindFloatWidget(rootDoc) {
  const root = rootDoc.getElementById('float-widget');
  if (!root || root._fwBound) return;
  root._fwBound = true;
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fw]');
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.fw;
    if (act === 'play') togglePlay();
    else if (act === 'prev') prevTrack();
    else if (act === 'next') nextTrack(false);
    else if (act === 'close') closeFloatWidget();
  });
  root.querySelector('#fw-bar')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const dur = engDur();
    if (dur) engSeek(frac * dur);
  });
  root.querySelector('#fw-art')?.addEventListener('dblclick', () => {
    closeNowPlaying();
    openNowPlaying();
  });
  root.querySelector('#fw-lyric')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openNowPlaying();
    switchNPTab('lyrics');
  });
}

function enableDrag(el) {
  if (el._fwDrag) return;
  el._fwDrag = true;
  const saved = store.get('fw_pos', null);
  if (saved && Number.isFinite(saved.l) && Number.isFinite(saved.t)) {
    el.style.left = saved.l + 'px';
    el.style.top = saved.t + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  } else {
    el.style.right = '16px';
    el.style.bottom = '24px';
    el.style.left = 'auto';
    el.style.top = 'auto';
  }
  let drag = null;
  const down = (e) => {
    if (e.target.closest('button, .fw-bar')) return;
    const r = el.getBoundingClientRect();
    const pt = e.touches ? e.touches[0] : e;
    drag = { dx: pt.clientX - r.left, dy: pt.clientY - r.top };
    el.classList.add('dragging');
  };
  const move = (e) => {
    if (!drag) return;
    const pt = e.touches ? e.touches[0] : e;
    const x = Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, pt.clientX - drag.dx));
    const y = Math.max(8, Math.min(window.innerHeight - el.offsetHeight - 8, pt.clientY - drag.dy));
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    if (e.cancelable) e.preventDefault();
  };
  const up = () => {
    if (!drag) return;
    drag = null;
    el.classList.remove('dragging');
    const r = el.getBoundingClientRect();
    store.set('fw_pos', { l: r.left, t: r.top });
  };
  el.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  el.addEventListener('touchstart', down, { passive: true });
  window.addEventListener('touchmove', move, { passive: false });
  window.addEventListener('touchend', up);
}

async function openPipWidget() {
  if (!('documentPictureInPicture' in window)) return false;
  try {
    if (Player.pipWin && !Player.pipWin.closed) { Player.pipWin.close(); Player.pipWin = null; }
    const pip = await documentPictureInPicture.requestWindow({ width: 400, height: 120 });
    Player.pipWin = pip;
    pip.document.documentElement.setAttribute('data-theme', currentTheme());
    const st = pip.document.createElement('style');
    st.textContent = FW_CSS;
    pip.document.head.appendChild(st);
    const sprite = document.querySelector('body > svg');
    if (sprite) pip.document.body.appendChild(sprite.cloneNode(true));
    const widget = $('#float-widget').cloneNode(true);
    widget.id = 'float-widget';
    widget.classList.remove('hidden');
    widget.style.cssText = '';
    pip.document.body.appendChild(widget);
    bindFloatWidget(pip.document);
    syncFloatWidget();
    syncFloatLyric(currentLyricText());
    pip.addEventListener('pagehide', () => {
      if (Player.pipWin === pip) Player.pipWin = null;
      onPopupClosed(); // user closed the popup window: end popup mode, restore the player bar
    });
    return true;
  } catch {
    return false;
  }
}


let pipArtImg = null;
/* ---- player-bar accent from the current cover ----
   Reads the dominant colour of the cover and tints the player bar with it.
   The cover is loaded through /api/thumb so the canvas isn't CORS-tainted. */
let _tintSrc = '';
const _tintCache = new Map();
/* Extract a cover's dominant colour and write it to a CSS var.
   Two independent targets:
   --player-accent : the player bar (follows the PLAYING track)
   --np-accent     : the Now Playing screen (follows the DISPLAYED track, incl. preview) */
const _tintState = {
  '--player-accent': { src: '' },
  '--np-accent': { src: '' },
};
function setAccentVar(name, rgb) {
  const root = document.documentElement;
  if (!rgb) root.style.removeProperty(name);
  else root.style.setProperty(name, `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`);
}
function coverAccentVar(name, url) {
  const st = _tintState[name];
  if (!url) { setAccentVar(name, null); st.src = ''; return; }
  if (url === st.src) return; // already applied for this cover
  st.src = url;
  if (_tintCache.has(url)) { setAccentVar(name, _tintCache.get(url)); return; }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (url !== st.src) return; // a newer cover took over
    try {
      const n = 16; // tiny sample grid — fast and smooths out noise
      const c = document.createElement('canvas');
      c.width = n; c.height = n;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, n, n);
      const data = ctx.getImageData(0, 0, n, n).data;
      let r = 0, g = 0, b = 0, count = 0;
      for (let i = 0; i < data.length; i += 4) {
        const pr = data[i], pg = data[i + 1], pb = data[i + 2], pa = data[i + 3];
        if (pa < 125) continue;
        const max = Math.max(pr, pg, pb), min = Math.min(pr, pg, pb);
        // skip near-black, near-white, and greys so we pick an actual colour
        if (max < 24 || min > 232 || max - min < 12) continue;
        r += pr; g += pg; b += pb; count++;
      }
      let rgb;
      if (count) rgb = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
      else rgb = [80, 80, 80]; // fallback neutral when the art is flat/mono
      _tintCache.set(url, rgb);
      if (url === st.src) setAccentVar(name, rgb);
    } catch { setAccentVar(name, null); }
  };
  img.onerror = () => { if (url === st.src) setAccentVar(name, null); };
  img.src = '/api/thumb?url=' + encodeURIComponent(url);
}
// player bar: follows the playing track
function coverAccent(url) { coverAccentVar('--player-accent', url); }
// Now Playing screen: follows the displayed track (preview-aware)
function npAccent(url) { coverAccentVar('--np-accent', url); }
let pipArtSrc = '';
function loadPipArt(url) {
  if (!url || url === pipArtSrc) return;
  pipArtSrc = url;
  const img = new Image();
  img.onload = () => { pipArtImg = img; drawPipFrame(); };
  img.onerror = () => { pipArtImg = null; };
  img.src = '/api/thumb?url=' + encodeURIComponent(url);
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function currentLyricText() {
  const L = Player.lyrics;
  if (!L) return '';
  if (L.lines && L.lines.length) {
    let cur = 0;
    cur = engTime();
    let idx = -1;
    for (let i = 0; i < L.lines.length; i++) {
      if (cur >= L.lines[i].t - 0.2) idx = i;
      else break;
    }
    return idx >= 0 ? (L.lines[idx].text || '') : '';
  }
  if (L.plain) return String(L.plain).split('\n').map((x) => x.trim()).find(Boolean) || '';
  return '';
}
function wrapCanvasText(ctx, text, maxWidth) {
  const raw = String(text || '').trim() || '♪';
  const words = raw.split(/\s+/);
  const out = [];
  let line = '';
  for (const w of words) {
    const t = line ? `${line} ${w}` : w;
    if (line && ctx.measureText(t).width > maxWidth) {
      out.push(line);
      line = w;
    } else line = t;
  }
  if (line) out.push(line);
  return out.slice(0, 4);
}
function currentLyricIndex() {
  const L = Player.lyrics;
  if (!L || !L.lines || !L.lines.length) return -1;
  let cur = 0;
  cur = engTime();
  let idx = -1;
  for (let i = 0; i < L.lines.length; i++) {
    if (cur >= L.lines[i].t - 0.2) idx = i;
    else break;
  }
  return idx;
}
function pipLyricLines() {
  const L = Player.lyrics;
  if (L && L.lines && L.lines.length) return L.lines.map((l) => l.text || '♪');
  if (L && L.plain) return String(L.plain).split(/\n/).map((x) => x.trim()).filter(Boolean);
  return [];
}
function drawPipFrame() {
  const canvas = $('#pip-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  const s = Player.current;
  if (s && s.thumbnail) loadPipArt(s.thumbnail);
  ctx.fillStyle = '#070707';
  ctx.fillRect(0, 0, w, h);
  if (pipArtImg) {
    ctx.save();
    ctx.globalAlpha = 0.22;
    const scale = Math.max(w / pipArtImg.width, h / pipArtImg.height);
    const dw = pipArtImg.width * scale, dh = pipArtImg.height * scale;
    ctx.drawImage(pipArtImg, (w - dw) / 2, (h - dh) / 2, dw, dh);
    ctx.restore();
    ctx.fillStyle = 'rgba(0,0,0,0.62)';
    ctx.fillRect(0, 0, w, h);
  }
  const lines = pipLyricLines();
  const maxW = w - 48;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (!lines.length) {
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = '700 26px Figtree, Segoe UI, sans-serif';
    ctx.fillText('No lyrics', w / 2, h / 2, maxW);
    return;
  }
  let idx = currentLyricIndex();
  if (idx < 0) {
    try {
      const dur = engDur();
      const cur = engTime();
      idx = dur ? Math.min(lines.length - 1, Math.floor((cur / dur) * lines.length)) : 0;
    } catch { idx = 0; }
  }
  const from = Math.max(0, idx - 3);
  const to = Math.min(lines.length - 1, idx + 5);
  const blocks = [];
  for (let i = from; i <= to; i++) {
    const active = i === idx;
    ctx.font = active ? '800 30px Figtree, Segoe UI, sans-serif' : '600 20px Figtree, Segoe UI, sans-serif';
    const wrapped = wrapCanvasText(ctx, lines[i], maxW);
    const lh = active ? 38 : 28;
    blocks.push({ i, active, wrapped, lh, h: wrapped.length * lh });
  }
  const activeBlock = blocks.find((b) => b.active) || blocks[0];
  let yOff = 0;
  for (const b of blocks) {
    if (b.active) break;
    yOff += b.h + 12;
  }
  let y = h / 2 - yOff - (activeBlock.h / 2);
  for (const b of blocks) {
    ctx.font = b.active ? '800 30px Figtree, Segoe UI, sans-serif' : '600 20px Figtree, Segoe UI, sans-serif';
    ctx.fillStyle = b.active ? '#1ed760' : (b.i < idx ? 'rgba(255,255,255,0.40)' : 'rgba(255,255,255,0.26)');
    let ly = y + b.lh / 2;
    for (const t of b.wrapped) {
      ctx.fillText(t, w / 2, ly, maxW);
      ly += b.lh;
    }
    y += b.h + 12;
  }
}

async function startSystemPip() {
  const video = $('#pip-video');
  const canvas = $('#pip-canvas');
  if (!video || !canvas) return false;
  if (!document.pictureInPictureEnabled && !video.webkitSetPresentationMode) return false;
  try {
    drawPipFrame();
    if (!video.srcObject) video.srcObject = canvas.captureStream(15);
    video.muted = true;
    video.playsInline = true;
    await video.play();
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    }
    if (video.requestPictureInPicture) {
      await video.requestPictureInPicture();
    } else if (video.webkitSetPresentationMode) {
      video.webkitSetPresentationMode('picture-in-picture');
    } else {
      return false;
    }
    // closing is handled by the leavepictureinpicture listener (onPopupClosed)
    return true;
  } catch {
    return false;
  }
}

async function openFloatWidget() {
  if (playMode() === 'audio') { toast('Background mode is on — no video or floating widget'); return; }
  if (!Player.current) { toast('Play a song first'); return; }
  if (Player._floatBusy) return; // already opening; ignore repeated taps
  Player._floatBusy = true;
  try {
    Player.floatOn = true;
    closeNowPlaying();
    document.body.classList.add('float-mode');
    drawPipFrame();
    const sysOk = await startSystemPip();
    const docOk = sysOk ? false : await openPipWidget();
    const el = $('#float-widget');
    if (sysOk) {
      el.classList.add('hidden');
      syncPipVideo();
      toast('Widget di recent apps — buka aplikasi lain, musik tetap jalan');
    } else if (docOk) {
      el.classList.add('hidden');
      toast('Widget floating — stays on top');
    } else {
      el.classList.remove('hidden');
      enableDrag(el);
      bindFloatWidget(document);
      clampFloatWidget();
      toast('Floating widget — drag to move');
    }
    syncFloatWidget();
  } finally {
    Player._floatBusy = false;
  }
}
function closeFloatWidget() {
  Player.floatOn = false;
  document.body.classList.remove('float-mode');
  $('#float-widget').classList.add('hidden');
  if (Player.pipWin && !Player.pipWin.closed) {
    try { Player.pipWin.close(); } catch {}
  }
  Player.pipWin = null;
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
  }
  const video = $('#pip-video');
  if (video && video.webkitSetPresentationMode && video.webkitPresentationMode === 'picture-in-picture') {
    try { video.webkitSetPresentationMode('inline'); } catch {}
  }
  syncFloatWidget();
}
function toggleFloatWidget() {
  if (Player._floatBusy) return; // wait for the current open to finish
  if (Player.floatOn) closeFloatWidget();
  else openFloatWidget();
}

/* Closing the popup window (OS PiP close button, Document PiP close, or iOS
   leaving PiP) ends popup mode so the normal player bar comes back. Ignored
   while openFloatWidget is swapping windows. */
function onPopupClosed() {
  if (Player._floatBusy || !Player.floatOn) return;
  closeFloatWidget();
}
/* Keep the in-page widget inside the viewport (e.g. after rotating the phone,
   or a position saved on a bigger screen). */
function clampFloatWidget() {
  const el = $('#float-widget');
  if (!el || el.classList.contains('hidden')) return;
  if (!el.style.left || el.style.left === 'auto') return; // anchored bottom-right, always visible
  const x = Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, parseFloat(el.style.left) || 0));
  const y = Math.max(8, Math.min(window.innerHeight - el.offsetHeight - 8, parseFloat(el.style.top) || 0));
  el.style.left = x + 'px';
  el.style.top = y + 'px';
}
window.addEventListener('resize', clampFloatWidget);

/* System PiP shows a muted canvas video. Its play/pause button must control
   the music, and its icon must match the music state. Both directions are
   idempotent, so syncing one side never loops back. */
function isSystemPipActive(video) {
  return !!video && (document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture');
}
function syncPipVideo() {
  const video = $('#pip-video');
  if (!isSystemPipActive(video)) return;
  if (engPlaying() && video.paused) video.play().catch(() => {});
  else if (!engPlaying() && !video.paused) video.pause();
}
(() => {
  const video = $('#pip-video');
  if (!video) return;
  // Fallback for browsers that drive the PiP buttons via the <video> element
  // rather than Media Session. Play is handled immediately so it stays snappy;
  // pause is delayed + re-checked because closing the PiP window also pauses
  // the video, and that must NOT pause the music. userPlay/userPause are
  // idempotent, so firing alongside the Media Session handlers is harmless.
  video.addEventListener('play', () => {
    if (!isSystemPipActive(video) || video.paused) return;
    userPlay();
  });
  video.addEventListener('pause', () => setTimeout(() => {
    if (!isSystemPipActive(video) || !video.paused) return;
    userPause();
  }, 300));
  video.addEventListener('leavepictureinpicture', onPopupClosed);
  // iOS Safari reports PiP changes through this event instead
  video.addEventListener('webkitpresentationmodechanged', () => {
    if (video.webkitPresentationMode !== 'picture-in-picture') onPopupClosed();
  });
})();

/* While a popup (PiP / floating widget) is open and the page is hidden, the
   browser may refuse playVideo(). If the user wants playback (wantPlay) we keep
   retrying, capped so a browser that blocks background media isn't hammered. A
   deliberate pause clears wantPlay, so we never override the user. */
const PIP_RESUME_MAX = 20; // ~24s of retries at the 1.2s interval before giving up
function tryPipResume() {
  if (isBgEngine()) return; // <audio> tidak di-pause browser di latar
  if (!Player.floatOn || !Player.wantPlay) return;
  if (!Player.yt || !Player.ready) return;
  const st = Player.yt.getPlayerState && Player.yt.getPlayerState();
  if (st === YT.PlayerState.PLAYING) { Player.pipResumeTries = 0; return; }
  if (Player.pipResumeTries >= PIP_RESUME_MAX) return;
  Player.pipResumeTries++;
  try { Player.yt.playVideo(); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { Player.pipResumeTries = 0; return; } // fresh budget each time we come back
  // Keluar Chrome selagi lagu jalan -> masuk PiP otomatis biar musik lanjut.
  // Chrome bisa menolak tanpa gestur; kalau ditolak, resume loop tetap dicoba.
  if (Player.wantPlay && Player.current && playMode() === 'video' && !document.pictureInPictureElement) {
    Player.floatOn = true;
    document.body.classList.add('float-mode');
    startSystemPip().then((ok) => { if (ok) syncPipVideo(); });
  }
  tryPipResume();
});
try {
  if (navigator.mediaSession && navigator.mediaSession.setActionHandler) {
    navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
      if (Player.current) { Player.floatOn = true; startSystemPip().then((ok) => { if (ok) syncPipVideo(); }); }
    });
  }
} catch {}
setInterval(() => {
  if (document.hidden) tryPipResume();
}, 1200);

/* Di aplikasi Android: PiP menampilkan kartu lagu bersih, dan pemutaran
   dipaksa lanjut saat layar mati (iframe YouTube di-pause sistem). */
if (navigator.userAgent.includes('AzusaApp')) {
  Player.floatOn = true;
  const card = document.createElement('div');
  card.id = 'app-pip-card';
  card.innerHTML = '<img alt=""><div class="apc-meta"><div class="apc-title"></div>'
    + '<div class="apc-artist"></div></div>';
  document.body.appendChild(card);
  const syncCard = () => {
    const art = $('#mini-art'), t = $('#mini-title'), a = $('#mini-artist');
    if (art && art.src) card.querySelector('img').src = art.src;
    if (t) card.querySelector('.apc-title').textContent = t.textContent;
    if (a) card.querySelector('.apc-artist').textContent = a.textContent;
  };
  setInterval(syncCard, 1000);
  window.__azusaPip = (on) => { document.body.classList.toggle('app-pip', !!on); syncCard(); };
  setInterval(() => {
    if (isNativeEngine()) return; // audio native lanjut sendiri saat layar mati
    if (!Player.wantPlay || !Player.yt || !Player.ready) return;
    try {
      const st = Player.yt.getPlayerState();
      if (st !== YT.PlayerState.PLAYING && st !== YT.PlayerState.BUFFERING
          && st !== YT.PlayerState.ENDED) Player.yt.playVideo();
    } catch {}
  }, 1000);
}


/* PWA: register a minimal (no-cache) service worker so the app is installable.
   Also clear any legacy 'smw-' caches left by the old service worker. */
if ('serviceWorker' in navigator) {
  if (window.caches) caches.keys().then((ks) => ks.forEach((k) => k.startsWith('smw-') && caches.delete(k))).catch(() => {});
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

/* boot */
(() => {
  const splash = $('#splash');
  if (!splash) return;
  const hide = () => {
    if (splash.classList.contains('gone')) return;
    splash.classList.add('gone');
    setTimeout(() => splash.remove(), 700);
  };
  window.addEventListener('load', () => setTimeout(hide, 1500));
  setTimeout(hide, 2800);
})();
applyAccent(currentAccent());
initI18n();
renderNav();
renderSideQueue();
updateThemeIcon();
$('#theme-toggle').addEventListener('click', toggleTheme);
$('#settings-btn').addEventListener('click', () => go('#/settings'));
$('#tb-search').addEventListener('click', () => go('#/search'));
$('#np-sb').classList.toggle('on', Player.sbEnabled);
updateQualityButton();
syncNpMore();
bindFloatWidget(document);
enableDrag($('#float-widget'));
const savedVol = store.get('vol', 100);
$('#mini-volume').value = savedVol;
$('#np-volume').value = savedVol;
applyVolumeUI(); // reflect saved volume + mute state on the controls at boot
applyKaraoke(); // restore karaoke (big lyrics) preference
document.addEventListener('error', (e) => {
  const el = e.target;
  if (!el || el.tagName !== 'IMG') return;
  if (el.classList.contains('logo-img') || el.closest('#splash')) return;
  if (el.id === 'mini-art' || el.id === 'np-art' || el.id === 'fw-art') {
    if (el.src && !el.src.startsWith('data:')) el.src = COVER_PH;
    return;
  }
  if (el.dataset.fb) return;
  el.dataset.fb = '1';
  const ph = document.createElement('div');
  ph.className = 'art-ph';
  if (el.classList.contains('pl-pick-art')) ph.classList.add('pl-pick-ph');
  if (el.closest('.track')) ph.classList.add('art-ph-track');
  else if (el.closest('.sq-row')) ph.classList.add('art-ph-sq');
  else if (el.closest('.quick-card')) ph.classList.add('art-ph-quick');
  else if (el.closest('.sr-top')) ph.classList.add('art-ph-sr');
  else if (el.closest('.lib-row')) ph.classList.add('art-ph-lib');
  else if (el.closest('.sm-head')) ph.classList.add('art-ph-sm');
  else if (el.closest('.detail-head')) ph.classList.add('detail-ph');
  ph.innerHTML = icon('i-note');
  el.replaceWith(ph);
}, true);
window.addEventListener('pagehide', persistQueue);
document.addEventListener('visibilitychange', () => { if (document.hidden) persistQueue(); });
/* restoreQueue() dipanggil Account.enter() sesudah login, agar antrean
   akun lama tidak muncul di layar login / akun berikutnya. */
Account.boot();
