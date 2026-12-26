/* Azusa Music — Spotify OAuth 2.0 Authorization Code + PKCE (S256).
 *
 * Pure helpers only: no DOM, no storage, no network. app.js owns the
 * browser wiring (localStorage/sessionStorage, fetch, rendering).
 * There is no client secret anywhere — PKCE exists for public clients.
 *
 * Loaded as a classic script in the browser (window.AzusaSpotifyOAuth)
 * and require()-able in Node for unit tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AzusaSpotifyOAuth = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
  const TOKEN_URL = 'https://accounts.spotify.com/api/token';
  const API_BASE = 'https://api.spotify.com/v1';

  const SCOPES = Object.freeze([
    'user-top-read',
    'user-read-recently-played',
    'playlist-read-private',
    'playlist-read-collaborative',
    'user-library-read',
  ]);

  /* RFC 7636 unreserved characters allowed in a code verifier. */
  const UNRESERVED =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

  function webCrypto(cryptoObj) {
    const c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
    if (!c) throw new Error('Web Crypto tidak tersedia di browser ini.');
    return c;
  }

  /* Cryptographically random string over the unreserved charset.
     Rejection sampling keeps every character equally likely. */
  function randomString(length, cryptoObj) {
    const c = webCrypto(cryptoObj);
    if (!c.getRandomValues) throw new Error('Web Crypto tidak tersedia di browser ini.');
    const limit = 256 - (256 % UNRESERVED.length);
    let out = '';
    while (out.length < length) {
      const bytes = new Uint8Array(length - out.length);
      c.getRandomValues(bytes);
      for (const b of bytes) {
        if (b < limit && out.length < length) out += UNRESERVED[b % UNRESERVED.length];
      }
    }
    return out;
  }

  function base64UrlEncode(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (const b of arr) binary += String.fromCharCode(b);
    const b64 = typeof btoa !== 'undefined'
      ? btoa(binary)
      : Buffer.from(binary, 'binary').toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /* code_challenge = BASE64URL(SHA256(verifier)) — RFC 7636 §4.2. */
  async function pkceChallenge(verifier, cryptoObj) {
    const c = webCrypto(cryptoObj);
    if (!c.subtle || !c.subtle.digest) {
      throw new Error('Web Crypto tidak tersedia di browser ini.');
    }
    const digest = await c.subtle.digest('SHA-256', new TextEncoder().encode(String(verifier)));
    return base64UrlEncode(new Uint8Array(digest));
  }

  function authorizeUrl({ clientId, redirectUri, challenge, state }) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPES.join(' '),
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state,
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  /* Classify the query string Spotify redirects back with.
     Returns { status: 'ok', code, state }
           | { status: 'cancelled' }          user denied / error param
           | { status: 'invalid' }            missing code or state
     State comparison against the stored value is the caller's job. */
  function parseCallback(search) {
    const q = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    if (q.get('error')) return { status: 'cancelled' };
    const code = q.get('code');
    const state = q.get('state');
    if (!code || !state) return { status: 'invalid' };
    return { status: 'ok', code, state };
  }

  /* Normalise a token endpoint response. Spotify may omit refresh_token
     on refresh; the previous one then stays valid and is preserved. */
  function tokenFromResponse(json, previousRefreshToken, nowMs) {
    if (!json || typeof json.access_token !== 'string' || !json.access_token) return null;
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const ttlSeconds = Number(json.expires_in);
    return {
      access_token: json.access_token,
      refresh_token: json.refresh_token || previousRefreshToken || '',
      expires_at: now + (Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 3600) * 1000,
    };
  }

  function isExpiring(token, nowMs, marginMs) {
    if (!token || !token.access_token) return true;
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const margin = marginMs == null ? 60000 : marginMs;
    return !token.expires_at || token.expires_at - now < margin;
  }

  /* ---- Spotify Web API objects -> Azusa shelf items ----
     Every mapper tolerates null/garbage input and returns null for
     items without a usable title, so callers can map+filter blindly. */

  function pickImage(images) {
    if (!Array.isArray(images)) return '';
    const usable = images.filter((i) => i && typeof i.url === 'string' && i.url);
    if (!usable.length) return '';
    const byWidthDesc = [...usable].sort((a, b) => (b.width || 0) - (a.width || 0));
    const midSize = byWidthDesc.find((i) => (i.width || 0) <= 640);
    return (midSize || byWidthDesc[byWidthDesc.length - 1]).url;
  }

  function artistNames(artists) {
    if (!Array.isArray(artists)) return '';
    return artists.map((a) => a && a.name).filter(Boolean).join(', ');
  }

  function spotifyIdOf(obj) {
    if (obj && obj.id) return String(obj.id);
    const parts = String((obj && obj.uri) || '').split(':');
    return parts.length >= 3 ? parts[2] : '';
  }

  function baseItem(type, obj) {
    const id = spotifyIdOf(obj);
    return {
      type,
      spotifyId: id,
      spotifyUri: obj.uri || (id ? `spotify:${type}:${id}` : ''),
      title: obj.name,
      thumbnail: '',
    };
  }

  function trackItem(t) {
    if (!t || !t.name) return null;
    const artist = artistNames(t.artists);
    return {
      ...baseItem('track', t),
      artist,
      subtitle: artist,
      thumbnail: pickImage(t.album && t.album.images),
      durationMs: Number(t.duration_ms) || 0,
    };
  }

  function artistItem(a) {
    if (!a || !a.name) return null;
    return {
      ...baseItem('artist', a),
      subtitle: (Array.isArray(a.genres) && a.genres[0]) || 'Artist',
      thumbnail: pickImage(a.images),
    };
  }

  function playlistItem(p) {
    if (!p || !p.name) return null;
    const owner = p.owner && (p.owner.display_name || p.owner.id);
    const total = p.tracks && typeof p.tracks.total === 'number' ? p.tracks.total : null;
    return {
      ...baseItem('playlist', p),
      subtitle: [owner, total != null ? `${total} lagu` : ''].filter(Boolean).join(' • ') || 'Playlist',
      thumbnail: pickImage(p.images),
    };
  }

  function albumItem(a) {
    if (!a || !a.name) return null;
    return {
      ...baseItem('album', a),
      subtitle: artistNames(a.artists) || 'Album',
      thumbnail: pickImage(a.images),
    };
  }

  /* Drop nulls and duplicates (same Spotify URI, else same type+title),
     keeping first occurrence order. */
  function dedupeItems(items) {
    const seen = new Set();
    const out = [];
    for (const it of Array.isArray(items) ? items : []) {
      if (!it) continue;
      const key = it.spotifyUri || `${it.type}|${it.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(it);
    }
    return out;
  }

  return {
    AUTHORIZE_URL,
    TOKEN_URL,
    API_BASE,
    SCOPES,
    randomString,
    base64UrlEncode,
    pkceChallenge,
    authorizeUrl,
    parseCallback,
    tokenFromResponse,
    isExpiring,
    trackItem,
    artistItem,
    playlistItem,
    albumItem,
    dedupeItems,
  };
});
