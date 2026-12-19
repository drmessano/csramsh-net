// UI for meshcore-config.html. Crypto/config logic lives in meshcore-core.js.
(function () {
  'use strict';
  const Core = window.MeshCoreCore;
  const $ = (id) => document.getElementById(id);
  const SECRET_RE = /^[0-9a-fA-F]{32}$/;
  const MAX_NAME_BYTES = 31; // MeshCore node names are 32 bytes incl. terminator

  // MeshCore app's "USA/Canada" radio preset (matches the existing exports).
  const RADIO = { frequency: 910525, bandwidth: 62500, spreadingFactor: 7, codingRate: 5, txPower: 22 };

  let generated = null; // { devices, files }

  function setStatus(el, text, cls) {
    el.textContent = text || '';
    el.className = 'status' + (cls ? ' ' + cls : '');
  }

  // ---------- Privacy checkboxes ----------
  // Each box is the restrictive setting; the master toggles them all.
  const OPTS = ['optManual', 'optNoChat', 'optNoRepeater', 'optNoRoom', 'optNoSensor', 'optNoOverwrite'];
  const opt = (id) => $(id).checked;

  function syncMaster() {
    const n = OPTS.filter(opt).length;
    $('lockdown').checked = n === OPTS.length;
    $('lockdown').indeterminate = n > 0 && n < OPTS.length;
  }
  $('lockdown').addEventListener('change', () => {
    OPTS.forEach((id) => { $(id).checked = $('lockdown').checked; });
    syncMaster();
  });
  OPTS.forEach((id) => $(id).addEventListener('change', syncMaster));
  syncMaster();

  function buildSettings() {
    return Object.assign({}, RADIO, {
      latitude: '0',
      longitude: '0',
      manualAddContacts: opt('optManual'),
      advertLocationPolicy: 0,
      autoAddChat: !opt('optNoChat'),
      autoAddRepeater: !opt('optNoRepeater'),
      autoAddRoomServer: !opt('optNoRoom'),
      autoAddSensor: !opt('optNoSensor'),
      overwriteOldest: !opt('optNoOverwrite'),
      autoAddMaxHops: 0,
    });
  }

  // ---------- Contacts (imported + manual) ----------
  const HEX64 = /^[0-9a-fA-F]{64}$/;
  const imported = { contacts: new Map(), sources: [] }; // public_key -> original contact object
  let privacyFrom = []; // configs whose privacy settings were applied

  const CONTACT_TYPES = { 1: 'Chat', 2: 'Repeater', 3: 'Room server', 4: 'Sensor' };

  function addContactRow(name, key, fromImport, type) {
    const tr = document.createElement('tr');
    if (fromImport) tr.dataset.imported = '1';
    tr.innerHTML =
      '<td><input type="text" class="contact-name" maxlength="31" placeholder="name" autocomplete="off"></td>' +
      '<td><select class="contact-type"></select></td>' +
      '<td><input type="text" class="contact-key" maxlength="64" placeholder="64 hex characters" spellcheck="false" autocomplete="off"></td>' +
      '<td><button type="button" class="row-remove" title="Remove contact">&times;</button></td>';
    const keyIn = tr.querySelector('.contact-key');
    const typeSel = tr.querySelector('.contact-type');
    const t = Number.isInteger(type) ? type : 1;
    for (const [v, label] of Object.entries(CONTACT_TYPES)) typeSel.add(new Option(label, v));
    if (!CONTACT_TYPES[t]) typeSel.add(new Option('Other (' + t + ')', t)); // keep unknown imported types as-is
    typeSel.value = String(t);
    tr.querySelector('.contact-name').value = name || '';
    keyIn.value = key || '';
    keyIn.addEventListener('input', () => keyIn.classList.toggle('input-error', keyIn.value.trim() !== '' && !HEX64.test(keyIn.value.trim())));
    tr.querySelector('.row-remove').addEventListener('click', () => { tr.remove(); renderImportStatus([]); });
    $('contactRows').appendChild(tr);
    return tr.querySelector('.contact-name');
  }
  $('addContactBtn').addEventListener('click', () => addContactRow().focus());

  function contactKeys() {
    return new Set(Array.from($('contactRows').querySelectorAll('.contact-key')).map((i) => i.value.trim().toLowerCase()));
  }

  // Rows -> contact objects. Imported ones keep their original fields (flags, etc.).
  function readContacts(nowSec) {
    const out = [];
    const keys = new Set(), names = new Set();
    for (const tr of $('contactRows').querySelectorAll('tr')) {
      const name = tr.querySelector('.contact-name').value.trim();
      const key = tr.querySelector('.contact-key').value.trim().toLowerCase();
      if (!name && !key) continue;
      if (!name) throw new Error('Every contact needs a name.');
      if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) throw new Error('Contact name too long: ' + name);
      if (!HEX64.test(key)) throw new Error('Contact "' + name + '": public key must be 64 hex characters.');
      if (keys.has(key)) throw new Error('Contact "' + name + '": public key is listed twice.');
      if (names.has(name.toLowerCase())) throw new Error('Two contacts are named "' + name + '".');
      keys.add(key); names.add(name.toLowerCase());
      out.push(Object.assign(Core.makeContact({ name, publicKey: key }, nowSec), imported.contacts.get(key) || {}, { name, public_key: key, type: Number(tr.querySelector('.contact-type').value) }));
    }
    return out;
  }

  function channelExists(secret) {
    return Array.from($('channelRows').querySelectorAll('.chan-secret')).some((i) => i.value.trim().toLowerCase() === secret);
  }

  function renderImportStatus(problems) {
    const el = $('importStatus');
    $('clearImportBtn').hidden = !imported.sources.length;
    if (!imported.sources.length) { setStatus(el, problems.join(' | '), problems.length ? 'fail' : ''); return; }
    const n = $('contactRows').querySelectorAll('tr[data-imported]').length;
    let msg = 'Imported ' + imported.contacts.size + ' contact' + (imported.contacts.size === 1 ? '' : 's') + ' from ' + imported.sources.join(', ') + (n < imported.contacts.size ? ' (' + (imported.contacts.size - n) + ' removed below)' : '') + '.';
    if (privacyFrom.length) msg += ' Privacy boxes set from ' + privacyFrom.join(', ') + (privacyFrom.length > 1 ? ' (any restriction wins).' : '.');
    if (problems.length) msg += ' Problems: ' + problems.join(' | ');
    setStatus(el, msg, problems.length ? 'warn' : 'success');
  }

  async function importFiles(fileList) {
    const problems = [];
    const nowSec = Math.floor(Date.now() / 1000);
    for (const f of Array.from(fileList)) {
      try {
        const info = Core.parseImport(JSON.parse(await f.text()), nowSec);
        const have = contactKeys();
        for (const c of info.contacts.concat(info.self ? [info.self] : [])) {
          if (!imported.contacts.has(c.public_key)) imported.contacts.set(c.public_key, c);
          if (!have.has(c.public_key)) { addContactRow(c.name, c.public_key, true, c.type); have.add(c.public_key); }
        }
        for (const ch of info.channels) if (!channelExists(ch.secret)) addChannelRow(ch.name, ch.secret);
        if (info.privacy) {
          // First config sets the boxes. After that a config can only ADD restrictions:
          // one that turns an auto-add off checks the box, and a permissive one can't uncheck it.
          const p = info.privacy;
          const map = { optManual: p.manualAddContacts, optNoChat: p.noAutoAddChat, optNoRepeater: p.noAutoAddRepeater,
            optNoRoom: p.noAutoAddRoomServer, optNoSensor: p.noAutoAddSensor, optNoOverwrite: p.noOverwriteOldest };
          for (const [id, restrictive] of Object.entries(map)) {
            $(id).checked = privacyFrom.length ? $(id).checked || restrictive : restrictive;
          }
          syncMaster();
          privacyFrom.push(f.name);
        }
        imported.sources.push(f.name);
        if (info.skipped) problems.push(f.name + ': ' + info.skipped + ' malformed contact(s) skipped');
      } catch (e) {
        problems.push(f.name + ': ' + (e.message || 'invalid JSON'));
      }
    }
    $('importFile').value = '';
    renderImportStatus(problems);
  }
  $('importFile').addEventListener('change', (e) => importFiles(e.target.files));
  $('clearImportBtn').addEventListener('click', () => {
    $('contactRows').querySelectorAll('tr[data-imported]').forEach((tr) => tr.remove());
    imported.contacts.clear();
    imported.sources.length = 0;
    privacyFrom = [];
    renderImportStatus([]);
  });

  // ---------- Names (comma-separated, one line) ----------
  const currentNames = () => Core.parseNames($('deviceNames').value);

  function nameProblems(names) {
    const long = names.filter((n) => new TextEncoder().encode(n).length > MAX_NAME_BYTES);
    return long.length ? 'Too long (max ' + MAX_NAME_BYTES + ' bytes): ' + long.join(', ') : '';
  }

  function updateNameStatus() {
    const { names, dupes } = currentNames();
    const el = $('nameStatus');
    const bad = nameProblems(names);
    if (bad) setStatus(el, bad, 'fail');
    else if (dupes.length) setStatus(el, names.length + ' devices (ignored duplicates: ' + dupes.join(', ') + ')', 'warn');
    else setStatus(el, names.length ? names.length + ' device' + (names.length === 1 ? '' : 's') : '');
  }
  $('deviceNames').addEventListener('input', updateNameStatus);

  // ---------- Channels ----------
  // Hashtag channels get their secret from the name and are locked; others are free-form.
  async function syncHashtag(tr, importedSecret) {
    const nameIn = tr.querySelector('.chan-name');
    const secIn = tr.querySelector('.chan-secret');
    const regen = tr.querySelector('.regen');
    const name = nameIn.value.trim();
    const token = (tr._tok = (tr._tok || 0) + 1);
    if (name.startsWith('#') && name.length > 1) {
      const derived = await Core.hashtagSecret(name);
      if (token !== tr._tok) return; // name changed again while hashing
      // An imported secret that doesn't match the name's hash is left alone, flagged.
      if (importedSecret && importedSecret !== derived) {
        nameIn.title = 'Imported secret does not match the hash of this name; kept as imported.';
        return;
      }
      secIn.value = derived;
      secIn.readOnly = true;
      secIn.classList.remove('input-error');
      regen.disabled = true;
      tr.dataset.hashtag = '1';
    } else if (tr.dataset.hashtag) {
      delete tr.dataset.hashtag;
      secIn.readOnly = false;
      regen.disabled = false;
      secIn.value = Core.randomHex(16);
    }
  }

  function addChannelRow(name, secret) {
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td><input type="text" class="chan-name" maxlength="31" placeholder="channel name or #hashtag" autocomplete="off"></td>' +
      '<td><input type="text" class="chan-secret" maxlength="32" spellcheck="false" autocomplete="off"></td>' +
      '<td><button type="button" class="regen">Regenerate</button></td>' +
      '<td><button type="button" class="row-remove" title="Remove channel">&times;</button></td>';
    const nameIn = tr.querySelector('.chan-name');
    const secIn = tr.querySelector('.chan-secret');
    nameIn.value = name || '';
    secIn.value = secret || Core.randomHex(16);
    nameIn.addEventListener('input', () => syncHashtag(tr));
    secIn.addEventListener('input', () => secIn.classList.toggle('input-error', !SECRET_RE.test(secIn.value.trim())));
    tr.querySelector('.regen').addEventListener('click', () => { secIn.value = Core.randomHex(16); secIn.classList.remove('input-error'); });
    tr.querySelector('.row-remove').addEventListener('click', () => tr.remove());
    $('channelRows').appendChild(tr);
    if (nameIn.value.trim().startsWith('#')) syncHashtag(tr, secret ? secret.toLowerCase() : null);
    return nameIn;
  }
  $('addChannelBtn').addEventListener('click', () => addChannelRow().focus());

  // Async so hashtag secrets are recomputed from the name at generate time.
  async function readChannels() {
    const channels = [];
    for (const tr of $('channelRows').querySelectorAll('tr')) {
      const name = tr.querySelector('.chan-name').value.trim();
      const secIn = tr.querySelector('.chan-secret');
      let raw = secIn.value.trim();
      if (!name && !raw) continue;
      if (!name) throw new Error('Every channel needs a name.');
      if (tr.dataset.hashtag && secIn.readOnly) raw = await Core.hashtagSecret(name);
      if (!SECRET_RE.test(raw)) throw new Error('Channel "' + name + '": secret must be 32 hex characters.');
      channels.push({ name, secret: raw.toLowerCase() });
    }
    return channels;
  }

  // ---------- Downloads ----------
  function download(name, data, type) {
    const blob = new Blob([data], { type: type || 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  const safe = (s) => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'device';
  const today = () => new Date().toISOString().slice(0, 10);
  const zipName = () => 'meshcore_configs_' + today() + '.zip';

  // ---------- Generate ----------
  async function generate() {
    const btn = $('generateBtn');
    const status = $('genStatus');
    setStatus(status, '');
    try {
      const { names } = currentNames();
      if (!names.length) throw new Error('Enter at least one device name.');
      const bad = nameProblems(names);
      if (bad) throw new Error(bad);
      const settings = buildSettings();
      const nowSec = Math.floor(Date.now() / 1000);
      const importedContacts = readContacts(nowSec);
      const taken = new Map(importedContacts.map((c) => [c.name.toLowerCase(), c.name]));
      const clash = names.filter((n) => taken.has(n.toLowerCase()));
      if (clash.length) throw new Error('Name already used by a contact: ' + clash.join(', '));
      const channels = await readChannels();

      btn.disabled = true;
      setStatus(status, 'Generating keys…');
      const devices = [];
      for (const name of names) {
        const kp = await Core.generateKeypair();
        devices.push({ name, publicKey: kp.publicKey, privateKey: kp.privateKey });
      }

      const date = today();
      const used = new Set(); // de-collide names that sanitize to the same filename
      const files = devices.map((d) => {
        let base = safe(d.name), n = 2;
        while (used.has(base.toLowerCase())) base = safe(d.name) + '_' + n++;
        used.add(base.toLowerCase());
        const cfg = Core.buildConfig(d, devices, importedContacts, settings, channels, nowSec);
        return { name: base + '_meshcore_config_' + date + '.json', data: JSON.stringify(cfg, null, 2) + '\n' };
      });

      const extra = $('exportContacts').checked
        ? { name: 'meshcore_contacts_' + date + '.json', data: JSON.stringify(Core.buildContactsFile(devices, importedContacts, nowSec), null, 2) + '\n' }
        : null;
      generated = { devices, files, extra };
      renderResults();

      const all = extra ? files.concat([extra]) : files;
      if (all.length === 1) {
        download(all[0].name, all[0].data);
        setStatus(status, 'Generated ' + all[0].name + '.', 'success');
      } else {
        download(zipName(), Core.makeZip(all), 'application/zip');
        setStatus(status, 'Generated ' + devices.length + ' config' + (devices.length === 1 ? '' : 's') + (extra ? ' and a contacts file' : '') + ', downloaded as a .zip.', 'success');
      }
    } catch (e) {
      setStatus(status, e.message || String(e), 'fail');
    } finally {
      btn.disabled = false;
    }
  }
  $('generateBtn').addEventListener('click', generate);

  function renderResults() {
    const body = $('resultRows');
    body.innerHTML = '';
    generated.devices.forEach((d, i) => {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      nameTd.textContent = d.name;
      const keyTd = document.createElement('td');
      keyTd.className = 'pubkey';
      keyTd.textContent = d.publicKey;
      const dlTd = document.createElement('td');
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'Download';
      b.addEventListener('click', () => download(generated.files[i].name, generated.files[i].data));
      dlTd.appendChild(b);
      tr.append(nameTd, keyTd, dlTd);
      body.appendChild(tr);
    });
    $('zipBtn').hidden = generated.files.length + (generated.extra ? 1 : 0) < 2;
    $('contactsBtn').hidden = !generated.extra;
    $('results').hidden = false;
  }

  $('zipBtn').addEventListener('click', () => {
    if (generated) download(zipName(), Core.makeZip(generated.extra ? generated.files.concat([generated.extra]) : generated.files), 'application/zip');
  });
  $('contactsBtn').addEventListener('click', () => {
    if (generated && generated.extra) download(generated.extra.name, generated.extra.data);
  });

  updateNameStatus();
})();
