/* Azusa Music — Spotify personal recommendations (server side).
 *
 * Original JavaScript implementation of the same approach used by the
 * Spotube Spotify plugin (sonic-liberation/spotube-plugin-spotify):
 * the user's own Spotify web session cookie is exchanged for an access
 * token, which is then used against Spotify's internal GraphQL endpoint
 * to read the account's personal home feed, playlists, albums and library.
 *
 * Security rules enforced here:
 *  - the cookie is never logged, never stored on the server and never
 *    echoed back in responses or error messages;
 *  - it only lives for the duration of a single request.
 */
'use strict';

const crypto = require('crypto');

const NUANCE_URL =
  'https://gist.githubusercontent.com/raw/22ed9c6ba463899e933427f7de1f0eef/nuances.json';
const SERVER_TIME_URL = 'https://open.spotify.com/api/server-time';
const TOKEN_URL = 'https://open.spotify.com/api/token';
const GRAPHQL_URL = 'https://api-partner.spotify.com/pathfinder/v2/query';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 15000;
const NUANCE_CACHE_MS = 6 * 60 * 60 * 1000;

/* Persisted-query hashes are protocol constants of Spotify's web player. */
const OPERATIONS = {
  home: '3357ffed7961629ba92b4e0a41514e4d5004a14355c964c23ce442205c9e44a1',
  fetchPlaylist: 'cd2275433b29f7316176e7b5b5e098ae7744724e1a52d63549c76636b3257749',
  getAlbum: 'b9bfabef66ed756e5e13f68a942deb60bd4125ec1f1be8cc42769dc0259b4b10',
  libraryV3: '390c78e5b951029bad359785e69b07b536a509c581cbcd0aded5e5067f187455',
};

class SpotifyError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'SpotifyError';
    this.status = status;
  }
}

/* ---------------- cookie handling ---------------- */

const COOKIE_VALUE_RE = /^[A-Za-z0-9._~%+\-/=]+$/;

/* Accept a bare value, "sp_dc=<value>", or a pasted cookie string that
 * contains sp_dc among other cookies; return just the value. */
function cleanCookie(raw, name, { required = true, min = 20, max = 500 } = {}) {
  let value = typeof raw === 'string' ? raw.trim() : '';
  if (value) {
    const named = value.match(new RegExp(`(?:^|;)\\s*${name}=([^;\\s]+)`));
    if (named) value = named[1];
    else if (value.includes('=')) value = value.slice(value.indexOf('=') + 1).trim();
    value = value.replace(/;.*$/, '').trim();
  }
  if (!value) {
    if (required) throw new SpotifyError(`Cookie ${name} belum diisi.`, 400);
    return '';
  }
  if (value.length < min || value.length > max || !COOKIE_VALUE_RE.test(value)) {
    throw new SpotifyError(
      `Format cookie ${name} tidak valid. Salin ulang nilainya dari browser.`,
      400,
    );
  }
  return value;
}

function readCredentials(body) {
  const b = body && typeof body === 'object' ? body : {};
  return {
    spDc: cleanCookie(b.sp_dc, 'sp_dc'),
    spT: cleanCookie(b.sp_t, 'sp_t', { required: false, min: 5 }),
  };
}

/* ---------------- TOTP ---------------- */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input) {
  const clean = String(input || '').toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new SpotifyError('Data verifikasi Spotify tidak valid.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/* RFC 6238 TOTP with HMAC-SHA1, 30s period, 6 digits. `key` may be a
 * base32 string (Spotify's nuance secret) or a raw Buffer (tests). */
function totp(key, epochSeconds, digits = 6, period = 30) {
  const keyBytes = Buffer.isBuffer(key) ? key : base32Decode(key);
  const counter = Math.floor(epochSeconds / period);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', keyBytes).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/* ---------------- HTTP helpers ---------------- */

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new SpotifyError('Spotify terlalu lama merespons. Coba lagi sebentar lagi.', 504);
    }
    throw new SpotifyError('Tidak bisa menghubungi Spotify. Cek koneksi lalu coba lagi.', 502);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetchWithTimeout(url, options);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* handled by caller via status */ }
  return { status: res.status, ok: res.ok, json };
}

/* ---------------- nuance (versioned TOTP secret) ---------------- */

let nuanceCache = null; // { value: {v, s}, fetchedAt }

async function getNuance(forceRefresh = false) {
  if (!forceRefresh && nuanceCache && Date.now() - nuanceCache.fetchedAt < NUANCE_CACHE_MS) {
    return nuanceCache.value;
  }
  const url = forceRefresh ? `${NUANCE_URL}?t=${Date.now()}` : NUANCE_URL;
  const { ok, json } = await fetchJson(url, { headers: { 'User-Agent': USER_AGENT } });
  const list = Array.isArray(json) ? json.filter((n) => n && Number.isFinite(n.v) && n.s) : [];
  if (!ok || !list.length) {
    throw new SpotifyError('Gagal mengambil data verifikasi Spotify. Coba lagi nanti.');
  }
  const latest = list.reduce((a, b) => (b.v > a.v ? b : a));
  nuanceCache = { value: latest, fetchedAt: Date.now() };
  return latest;
}

/* ---------------- token exchange ---------------- */

async function requestToken(spDc, nuance) {
  const timeRes = await fetchJson(SERVER_TIME_URL, { headers: { 'User-Agent': USER_AGENT } });
  const serverTime = timeRes.json && Number(timeRes.json.serverTime);
  const epoch = Number.isFinite(serverTime) && serverTime > 0
    ? serverTime
    : Math.floor(Date.now() / 1000);
  const otp = totp(nuance.s, epoch);
  const params = new URLSearchParams({
    reason: 'transport',
    productType: 'web-player',
    totp: otp,
    totpServer: otp,
    totpVer: String(nuance.v),
  });
  const { status, json } = await fetchJson(`${TOKEN_URL}?${params}`, {
    headers: { 'User-Agent': USER_AGENT, Cookie: `sp_dc=${spDc}` },
  });
  if (status !== 200 || !json || !json.accessToken || json.isAnonymous) return null;
  return json.accessToken;
}

async function getAccessToken(spDc) {
  let token = await requestToken(spDc, await getNuance(false));
  if (!token) {
    /* The secret may have rotated; refresh it once and retry. */
    token = await requestToken(spDc, await getNuance(true));
  }
  if (!token) {
    throw new SpotifyError(
      'Cookie Spotify tidak valid atau sudah kedaluwarsa. Ambil sp_dc baru dari browser lalu hubungkan lagi.',
      401,
    );
  }
  return token;
}

/* ---------------- GraphQL ---------------- */

async function graphql(credentials, operationName, variables) {
  const accessToken = await getAccessToken(credentials.spDc);
  const cookie = credentials.spT
    ? `sp_dc=${credentials.spDc}; sp_t=${credentials.spT}`
    : `sp_dc=${credentials.spDc}`;
  const { status, json } = await fetchJson(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
      Cookie: cookie,
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({
      variables,
      operationName,
      extensions: { persistedQuery: { version: 1, sha256Hash: OPERATIONS[operationName] } },
    }),
  });
  if (status === 401 || status === 403) {
    throw new SpotifyError(
      'Sesi Spotify ditolak. Cookie mungkin kedaluwarsa — ambil sp_dc baru lalu hubungkan lagi.',
      401,
    );
  }
  if (!json || (Array.isArray(json.errors) && json.errors.length && !json.data)) {
    throw new SpotifyError(
      'Spotify menolak permintaan ini. Protokolnya mungkin berubah; coba lagi nanti.',
      502,
    );
  }
  return json.data || {};
}

/* ---------------- defensive parsing ---------------- */

const MUSIC_URI_RE = /^spotify:(playlist|album|artist|track):([A-Za-z0-9]+)$/;

function stripHtml(s) {
  return String(s || '').replace(/<[^>]*>/g, '').trim();
}

function labelOf(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  return x.transformedLabel || x.name || x.title || '';
}

function imageFrom(data) {
  if (!data || typeof data !== 'object') return '';
  const sourceLists = [
    data.images && data.images.items && data.images.items[0] && data.images.items[0].sources,
    data.coverArt && data.coverArt.sources,
    data.visuals && data.visuals.avatarImage && data.visuals.avatarImage.sources,
    data.avatar && data.avatar.sources,
    data.albumOfTrack && data.albumOfTrack.coverArt && data.albumOfTrack.coverArt.sources,
  ];
  for (const sources of sourceLists) {
    if (Array.isArray(sources) && sources.length) {
      const sorted = [...sources]
        .filter((s) => s && s.url)
        .sort((a, b) => (b.width || 0) - (a.width || 0));
      /* Prefer a mid-size cover (~300px) when available. */
      const pick = sorted.find((s) => (s.width || 0) <= 400) || sorted[0];
      if (pick) return pick.url;
    }
  }
  return '';
}

function artistsFrom(data) {
  const items = data && data.artists && Array.isArray(data.artists.items) ? data.artists.items : [];
  return items
    .map((a) => (a && a.profile && a.profile.name) || (a && a.name) || '')
    .filter(Boolean)
    .join(', ');
}

function itemFromData(data) {
  if (!data || typeof data !== 'object') return null;
  const match = MUSIC_URI_RE.exec(String(data.uri || ''));
  if (!match) return null; // episodes, shows, users, genres, … are skipped
  const type = match[1];
  const title = data.name || (data.profile && data.profile.name) || '';
  if (!title) return null;
  const artists = artistsFrom(data);
  const owner = data.ownerV2 && data.ownerV2.data && data.ownerV2.data.name;
  const total = data.content && Number(data.content.totalCount);
  let subtitle = '';
  if (type === 'track' || type === 'album') subtitle = artists;
  else if (type === 'playlist') {
    subtitle = stripHtml(data.description) || owner || '';
    if (!subtitle && Number.isFinite(total) && total > 0) subtitle = `${total} lagu`;
  } else if (type === 'artist') subtitle = 'Artis';
  return {
    type,
    spotifyUri: data.uri,
    spotifyId: match[2],
    title,
    subtitle,
    artist: artists || owner || '',
    thumbnail: imageFrom(data),
  };
}

function parseHome(data) {
  const sectionsRaw =
    data && data.home && data.home.sectionContainer && data.home.sectionContainer.sections
      ? data.home.sectionContainer.sections.items
      : null;
  if (!Array.isArray(sectionsRaw)) return { sections: [] };
  const sections = [];
  for (const section of sectionsRaw) {
    if (!section || typeof section !== 'object') continue;
    const title = labelOf(section.data && section.data.title);
    const subtitle = labelOf(section.data && section.data.subtitle);
    const rawItems =
      section.sectionItems && Array.isArray(section.sectionItems.items)
        ? section.sectionItems.items
        : [];
    const seen = new Set();
    const items = [];
    for (const raw of rawItems) {
      const item = itemFromData(raw && raw.content && raw.content.data);
      if (!item || seen.has(item.spotifyUri)) continue;
      seen.add(item.spotifyUri);
      items.push(item);
      if (items.length >= 20) break;
    }
    if (title && items.length) sections.push({ title, subtitle, items });
  }
  return { sections };
}

function trackFromData(data, fallbackCover = '') {
  if (!data || typeof data !== 'object') return null;
  const match = /^spotify:track:([A-Za-z0-9]+)$/.exec(String(data.uri || ''));
  if (!match || !data.name) return null;
  const durationMs =
    (data.duration && Number(data.duration.totalMilliseconds)) ||
    Number(data.durationMs) ||
    Number(data.trackDuration) ||
    0;
  return {
    spotifyUri: data.uri,
    spotifyId: match[1],
    title: data.name,
    artist: artistsFrom(data),
    thumbnail: imageFrom(data) || fallbackCover,
    durationMs: Number.isFinite(durationMs) ? durationMs : 0,
  };
}

function collectTracks(node, out, seen, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (Array.isArray(node)) {
    for (const v of node) collectTracks(v, out, seen, depth + 1);
    return;
  }
  const track = trackFromData(node);
  if (track && !seen.has(track.spotifyUri)) {
    seen.add(track.spotifyUri);
    out.push(track);
  }
  for (const v of Object.values(node)) collectTracks(v, out, seen, depth + 1);
}

function parseCollection(data, rootKey) {
  const root = (data && data[rootKey]) || {};
  const title = root.name || '';
  const cover = imageFrom(root);
  const artists = artistsFrom(root);
  const owner = root.ownerV2 && root.ownerV2.data && root.ownerV2.data.name;
  const description = stripHtml(root.description);

  let tracks = [];
  const structured =
    (root.content && Array.isArray(root.content.items) && root.content.items) ||
    (root.tracksV2 && Array.isArray(root.tracksV2.items) && root.tracksV2.items) ||
    (root.tracks && Array.isArray(root.tracks.items) && root.tracks.items) ||
    null;
  if (structured) {
    tracks = structured
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const node =
          (entry.itemV2 && entry.itemV2.data) ||
          (entry.item && entry.item.data) ||
          entry.track ||
          entry;
        return trackFromData(node, cover);
      })
      .filter(Boolean);
  }
  if (!tracks.length) {
    const seen = new Set();
    collectTracks(root, tracks, seen);
    tracks = tracks.map((t) => ({ ...t, thumbnail: t.thumbnail || cover }));
  }
  const total =
    (root.content && Number(root.content.totalCount)) ||
    (root.tracksV2 && Number(root.tracksV2.totalCount)) ||
    tracks.length;
  return {
    title,
    subtitle: description || artists || owner || '',
    description,
    artist: artists || owner || '',
    thumbnail: cover,
    total: Number.isFinite(total) ? total : tracks.length,
    tracks,
  };
}

function parsePlaylist(data) {
  return parseCollection(data, 'playlistV2');
}

function parseAlbum(data) {
  return parseCollection(data, 'albumUnion');
}

function parseLibrary(data) {
  const itemsRaw =
    data && data.me && data.me.libraryV3 && Array.isArray(data.me.libraryV3.items)
      ? data.me.libraryV3.items
      : [];
  const seen = new Set();
  const items = [];
  for (const entry of itemsRaw) {
    const node =
      (entry && entry.item && entry.item.data) ||
      (entry && entry.item && entry.item.item && entry.item.item.data) ||
      (entry && entry.data) ||
      entry;
    const item = itemFromData(node);
    if (!item || item.type !== 'playlist' || seen.has(item.spotifyUri)) continue;
    seen.add(item.spotifyUri);
    items.push(item);
  }
  return { items };
}

/* ---------------- route handlers ---------------- */

function validTimeZone(tz) {
  return typeof tz === 'string' && /^[A-Za-z_]+\/[A-Za-z_]+$/.test(tz) ? tz : 'Asia/Jakarta';
}

function validCollectionUri(uri, kind) {
  const value = String(uri || '').trim();
  const re = new RegExp(`^spotify:${kind}:([A-Za-z0-9]{10,40})$`);
  if (re.test(value)) return value;
  if (/^[A-Za-z0-9]{10,40}$/.test(value)) return `spotify:${kind}:${value}`;
  throw new SpotifyError('Tautan Spotify tidak valid.', 400);
}

function registerSpotifyRoutes(app) {
  const handle = (fn) => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const credentials = readCredentials(req.body);
      res.json(await fn(credentials, req.body || {}));
    } catch (err) {
      if (err instanceof SpotifyError) {
        res.status(err.status).json({ error: err.message });
      } else {
        res.status(502).json({ error: 'Gagal memuat data Spotify. Coba lagi nanti.' });
      }
    }
  };

  app.post('/api/spotify/home', handle(async (credentials, body) => {
    const data = await graphql(credentials, 'home', {
      timeZone: validTimeZone(body.timeZone),
      sp_t: credentials.spT,
      facet: '',
      sectionItemsLimit: 20,
    });
    return parseHome(data);
  }));

  app.post('/api/spotify/playlist', handle(async (credentials, body) => {
    const uri = validCollectionUri(body.uri, 'playlist');
    const data = await graphql(credentials, 'fetchPlaylist', {
      uri,
      offset: 0,
      limit: 100,
      enableWatchFeedEntrypoint: true,
    });
    return parsePlaylist(data);
  }));

  app.post('/api/spotify/album', handle(async (credentials, body) => {
    const uri = validCollectionUri(body.uri, 'album');
    const data = await graphql(credentials, 'getAlbum', {
      uri,
      locale: '',
      offset: 0,
      limit: 50,
    });
    return parseAlbum(data);
  }));

  app.post('/api/spotify/library', handle(async (credentials) => {
    try {
      const data = await graphql(credentials, 'libraryV3', {
        filters: ['Playlists'],
        order: null,
        textFilter: '',
        features: [],
        limit: 50,
        offset: 0,
        flatten: true,
        expandedFolders: [],
        folderUri: null,
        includeFoldersWhenFlattening: true,
      });
      return parseLibrary(data);
    } catch (err) {
      /* Library is a bonus shelf; never let it break the home feed. */
      if (err instanceof SpotifyError && err.status === 401) throw err;
      return { items: [] };
    }
  }));
}

module.exports = {
  registerSpotifyRoutes,
  SpotifyError,
  cleanCookie,
  base32Decode,
  totp,
  parseHome,
  parsePlaylist,
  parseAlbum,
  parseLibrary,
};
