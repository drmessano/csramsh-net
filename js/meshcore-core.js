// MeshCore config generation core: Ed25519 keypair creation, config assembly,
// and a minimal store-only ZIP writer. No DOM access, so it can be unit-tested
// in Node as well as loaded in the browser (exposes window.MeshCoreCore).
(function (root) {
  'use strict';

  // ---------- Ed25519 (just enough to turn a seed into MeshCore's key format) ----------
  // MeshCore (orlp/ed25519) stores the private key as the *expanded* secret:
  // SHA-512(seed) with the first 32 bytes clamped (scalar) + last 32 bytes (prefix).
  // WebCrypto can't export that form, so the point math is done here with BigInt.
  const P = (1n << 255n) - 19n;
  const BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
  const BY = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;
  const mod = (a) => ((a % P) + P) % P;

  function modpow(b, e) {
    let r = 1n;
    b = mod(b);
    while (e > 0n) {
      if (e & 1n) r = (r * b) % P;
      b = (b * b) % P;
      e >>= 1n;
    }
    return r;
  }
  const D2 = mod(2n * -121665n * modpow(121666n, P - 2n)); // 2*d

  // Extended twisted-Edwards coordinates [X, Y, Z, T]
  function add(p, q) {
    const A = mod((p[1] - p[0]) * (q[1] - q[0]));
    const B = mod((p[1] + p[0]) * (q[1] + q[0]));
    const C = mod(p[3] * D2 * q[3]);
    const D = mod(2n * p[2] * q[2]);
    const E = B - A, F = D - C, G = D + C, H = B + A;
    return [mod(E * F), mod(G * H), mod(F * G), mod(E * H)];
  }

  function scalarMultBase(k) {
    let result = [0n, 1n, 1n, 0n];
    let addend = [BX, BY, 1n, mod(BX * BY)];
    while (k > 0n) {
      if (k & 1n) result = add(result, addend);
      addend = add(addend, addend);
      k >>= 1n;
    }
    return result;
  }

  function encodePoint(p) {
    const zi = modpow(p[2], P - 2n);
    const x = mod(p[0] * zi);
    const y = mod(p[1] * zi);
    const out = new Uint8Array(32);
    let v = y;
    for (let i = 0; i < 32; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
    if (x & 1n) out[31] |= 0x80;
    return out;
  }

  function bytesToBigIntLE(bytes) {
    let v = 0n;
    for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
    return v;
  }

  const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  function getCrypto() {
    const c = root.crypto || (typeof require === 'function' ? require('node:crypto').webcrypto : null);
    if (!c || !c.subtle) throw new Error('WebCrypto unavailable (page must be served over HTTPS or localhost).');
    return c;
  }

  // Derive { publicKey, privateKey } (hex) from a 32-byte seed.
  async function keypairFromSeed(seed) {
    const h = new Uint8Array(await getCrypto().subtle.digest('SHA-512', seed));
    h[0] &= 248;
    h[31] &= 127;
    h[31] |= 64;
    const pub = encodePoint(scalarMultBase(bytesToBigIntLE(h.subarray(0, 32))));
    return { publicKey: toHex(pub), privateKey: toHex(h), publicBytes: pub };
  }

  // Fresh random keypair. MeshCore reserves public keys starting 0x00 / 0xFF
  // (their first byte is the node's 1-byte hash/address), so re-roll those.
  async function generateKeypair() {
    const c = getCrypto();
    for (;;) {
      const seed = c.getRandomValues(new Uint8Array(32));
      const kp = await keypairFromSeed(seed);
      const first = kp.publicBytes[0];
      if (first !== 0x00 && first !== 0xff) {
        delete kp.publicBytes;
        return kp;
      }
    }
  }

  // Hashtag channels (name starts with '#'): secret = first 16 bytes of SHA-256 of the
  // UTF-8 name, '#' included, hashed exactly as typed.
  async function hashtagSecret(name) {
    const h = new Uint8Array(await getCrypto().subtle.digest('SHA-256', new TextEncoder().encode(name)));
    return toHex(h.subarray(0, 16));
  }

  function randomHex(byteLen) {
    return toHex(getCrypto().getRandomValues(new Uint8Array(byteLen)));
  }

  // ---------- Config assembly ----------
  // Key order mirrors the app's own export so files diff cleanly against it.
  function makeContact(dev, nowSec) {
    return {
      type: 1,
      name: dev.name,
      custom_name: null,
      public_key: dev.publicKey,
      flags: 0,
      latitude: '0',
      longitude: '0',
      last_advert: 0,
      last_modified: nowSec,
      out_path_list: null,
    };
  }

  // devices: [{name, publicKey, privateKey}]; settings: see meshcore-config.js
  // With one device the contacts list is simply empty.
  function buildConfig(dev, devices, imported, settings, channels, nowSec) {
    return {
      name: dev.name,
      public_key: dev.publicKey,
      private_key: dev.privateKey,
      radio_settings: {
        frequency: settings.frequency,
        bandwidth: settings.bandwidth,
        spreading_factor: settings.spreadingFactor,
        coding_rate: settings.codingRate,
        tx_power: settings.txPower,
      },
      position_settings: {
        latitude: settings.latitude,
        longitude: settings.longitude,
      },
      other_settings: {
        manual_add_contacts: settings.manualAddContacts ? 1 : 0,
        advert_location_policy: settings.advertLocationPolicy,
      },
      auto_add_settings: {
        auto_add_chat: settings.autoAddChat,
        auto_add_repeater: settings.autoAddRepeater,
        auto_add_room_server: settings.autoAddRoomServer,
        auto_add_sensor: settings.autoAddSensor,
        overwrite_oldest: settings.overwriteOldest,
        auto_add_max_hops: settings.autoAddMaxHops,
      },
      channels: channels.map((c) => ({
        name: c.name,
        secret: c.secret,
        region_scope_name: null,
        region_scope_key: null,
        message_retention_duration_seconds: null,
      })),
      // Contacts carried over from an imported config/contacts file, then the other new devices.
      contacts: imported.concat(devices.filter((d) => d !== dev).map((d) => makeContact(d, nowSec))),
      region_transport_keys: [],
    };
  }

  // Standalone contacts file: imported contacts + every new device.
  function buildContactsFile(devices, imported, nowSec) {
    return { contacts: imported.concat(devices.map((d) => makeContact(d, nowSec))) };
  }

  // ---------- Import ----------
  const HEX64 = /^[0-9a-fA-F]{64}$/;
  // Classify an uploaded JSON object. Returns { kind, contacts, channels, self, privacy }.
  // Private keys are never read out of it.
  function parseImport(obj, nowSec) {
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.contacts)) {
      throw new Error('not a MeshCore config or contacts file (no "contacts" list)');
    }
    const isConfig = typeof obj.public_key === 'string' || Array.isArray(obj.channels);
    const contacts = [];
    let skipped = 0;
    for (const c of obj.contacts) {
      if (c && typeof c.name === 'string' && typeof c.public_key === 'string' && HEX64.test(c.public_key)) {
        contacts.push(Object.assign({}, c, { public_key: c.public_key.toLowerCase() }));
      } else skipped++;
    }
    const out = { kind: isConfig ? 'config' : 'contacts', contacts, skipped, channels: [], self: null, privacy: null, name: obj.name };
    if (isConfig) {
      // A config's contact list omits its own device; add it so the new devices know it.
      if (typeof obj.name === 'string' && HEX64.test(obj.public_key || '')) {
        out.self = makeContact({ name: obj.name, publicKey: obj.public_key.toLowerCase() }, nowSec);
      }
      for (const ch of obj.channels || []) {
        if (ch && typeof ch.name === 'string' && /^[0-9a-fA-F]{32}$/.test(ch.secret || '')) {
          out.channels.push({ name: ch.name, secret: ch.secret.toLowerCase() });
        }
      }
      const o = obj.other_settings, a = obj.auto_add_settings;
      if (o && a) {
        out.privacy = {
          manualAddContacts: o.manual_add_contacts === 1 || o.manual_add_contacts === true,
          noAutoAddChat: !a.auto_add_chat,
          noAutoAddRepeater: !a.auto_add_repeater,
          noAutoAddRoomServer: !a.auto_add_room_server,
          noAutoAddSensor: !a.auto_add_sensor,
          noOverwriteOldest: !a.overwrite_oldest,
        };
      }
    }
    return out;
  }

  // ---------- Names ----------
  // Split on newlines/commas, trim, drop wrapping quotes, de-dupe (case-insensitive).
  function parseNames(text) {
    const seen = new Set();
    const names = [];
    const dupes = [];
    for (let raw of text.split(/[\n\r,]+/)) {
      let n = raw.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
      if (!n) continue;
      const key = n.toLowerCase();
      if (seen.has(key)) { dupes.push(n); continue; }
      seen.add(key);
      names.push(n);
    }
    return { names, dupes };
  }

  // ---------- ZIP (store only, no compression) ----------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // files: [{name, data: string|Uint8Array}] -> Uint8Array zip
  function makeZip(files, date) {
    const enc = new TextEncoder();
    const d = date || new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const chunks = [];
    const central = [];
    let offset = 0;
    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
    const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      const crc = crc32(data);
      const common = [
        ...u16(20), ...u16(0x0800), ...u16(0), // version, flags (UTF-8 names), method=store
        ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(data.length), ...u32(data.length),
        ...u16(nameBytes.length), ...u16(0),
      ];
      chunks.push(new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...common]), nameBytes, data);
      central.push({ common, nameBytes, offset });
      offset += 30 + nameBytes.length + data.length;
    }
    const cdStart = offset;
    for (const c of central) {
      const rec = new Uint8Array([
        0x50, 0x4b, 0x01, 0x02, ...u16(20), ...c.common.slice(0, 26 - 0),
        ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(c.offset),
      ]);
      chunks.push(rec, c.nameBytes);
      offset += rec.length + c.nameBytes.length;
    }
    const cdSize = offset - cdStart;
    chunks.push(new Uint8Array([
      0x50, 0x4b, 0x05, 0x06, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length),
      ...u32(cdSize), ...u32(cdStart), ...u16(0),
    ]));
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.length; }
    return out;
  }

  // Test hook: public key (hex) for an already-clamped 32-byte scalar (hex).
  const _scalarPub = (hex) => toHex(encodePoint(scalarMultBase(bytesToBigIntLE(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16))))));

  const api = { hashtagSecret, buildContactsFile, parseImport, makeContact, _scalarPub, keypairFromSeed, generateKeypair, randomHex, buildConfig, parseNames, makeZip, crc32, toHex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MeshCoreCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
