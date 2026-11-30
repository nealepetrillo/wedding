// Guest photo uploads. Files go to the Apps Script web app in apps-script/,
// which streams them into a Google Drive folder.
(() => {
  'use strict';

  // The Apps Script web app URL (ends in /exec). Leave empty to show "not open yet".
  const UPLOAD_URL = 'https://script.google.com/macros/s/AKfycbyiQ0FaIQe6KX4krT1PGXrF_C6Ekuyel1bH_Vq_QYKoVH1C2XWISfaXctnTt70N1H3e/exec';

  const CHUNK_BYTES = 4 * 1024 * 1024; // Drive requires a multiple of 256 KiB
  const MAX_FAILURES = 6;              // per chunk, with backoff between tries

  const $ = (sel) => document.querySelector(sel);
  const input = $('#files');
  const pick = $('#pick');
  const guestEl = $('#guest');
  const statusEl = $('#status');
  const queueEl = $('#queue');

  const queue = [];
  let running = false;
  let wakeLock = null;

  try { guestEl.value = localStorage.getItem('guestName') || ''; } catch (_) { /* storage unavailable */ }
  guestEl.addEventListener('change', () => {
    try { localStorage.setItem('guestName', guestEl.value.trim()); } catch (_) { /* ignore */ }
  });

  if (!UPLOAD_URL) {
    closeUploads('Photo sharing opens closer to the wedding. Check back soon!');
    return;
  }

  fetch(UPLOAD_URL)
    .then((r) => r.json())
    .then((res) => {
      if (!res || res.open !== false) return;
      if (res.state === 'before') {
        const day = res.opensAt
          ? new Date(res.opensAt).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })
          : 'the week of the wedding';
        closeUploads('Photo sharing opens on ' + day + '. Check back then!');
      } else {
        closeUploads('Photo sharing is closed. Thank you for everything you shared!');
      }
    })
    .catch(() => { /* assume open; uploads will report problems themselves */ });

  input.addEventListener('change', () => {
    for (const file of input.files) queue.push(makeItem(file));
    input.value = '';
    run();
  });

  window.addEventListener('beforeunload', (e) => {
    if (running) { e.preventDefault(); e.returnValue = ''; }
  });

  // --- queue -----------------------------------------------------------------

  function makeItem(file) {
    const li = document.createElement('li');
    li.className = 'q-item';

    const thumb = document.createElement('div');
    thumb.className = 'q-thumb';
    if (file.type.startsWith('image/')) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = URL.createObjectURL(file);
      img.onload = () => URL.revokeObjectURL(img.src);
      img.onerror = () => { URL.revokeObjectURL(img.src); img.remove(); thumb.textContent = '◻'; };
      thumb.appendChild(img);
    } else {
      thumb.textContent = '▶';
    }

    const body = document.createElement('div');
    body.className = 'q-body';
    const name = document.createElement('div');
    name.className = 'q-name';
    name.textContent = file.name;
    const bar = document.createElement('div');
    bar.className = 'q-bar';
    const fill = document.createElement('span');
    bar.appendChild(fill);
    const state = document.createElement('div');
    state.className = 'q-state';
    state.textContent = 'Waiting…';
    body.append(name, bar, state);

    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button outline q-retry';
    retry.textContent = 'Retry';
    retry.hidden = true;

    li.append(thumb, body, retry);
    queueEl.appendChild(li);

    const item = {
      file,
      done: false,
      progress(frac) {
        fill.style.width = (Math.min(1, frac) * 100).toFixed(1) + '%';
        state.textContent = Math.floor(frac * 100) + '%';
      },
      set(text, cls) {
        state.textContent = text;
        li.classList.remove('is-done', 'is-error', 'is-active');
        if (cls) li.classList.add(cls);
      },
    };
    retry.addEventListener('click', () => {
      retry.hidden = true;
      item.set('Waiting…');
      queue.push(item);
      run();
    });
    item.showRetry = () => { retry.hidden = false; };
    return item;
  }

  async function run() {
    if (running) return;
    running = true;
    await holdWakeLock();
    while (queue.length) {
      const item = queue.shift();
      updateStatus();
      item.set('Starting…', 'is-active');
      try {
        await uploadFile(item);
        item.done = true;
        item.progress(1);
        item.set('Shared ♥', 'is-done');
      } catch (err) {
        item.set(err.message || 'Upload failed.', 'is-error');
        if (!err.permanent) item.showRetry();
      }
    }
    running = false;
    releaseWakeLock();
    updateStatus(true);
  }

  function updateStatus(finished) {
    const retryable = queueEl.querySelectorAll('.q-retry:not([hidden])').length;
    const skipped = queueEl.querySelectorAll('.is-error').length - retryable;
    if (!finished) {
      statusEl.textContent = 'Uploading… please keep this page open.';
    } else if (retryable) {
      statusEl.textContent = retryable + (retryable === 1 ? ' upload' : ' uploads') + ' didn’t finish. Tap Retry, or try again on Wi-Fi.';
    } else if (skipped) {
      statusEl.textContent = 'Thank you! A few files couldn’t be shared; see below.';
    } else {
      statusEl.textContent = 'Thank you! Add more any time.';
    }
  }

  // --- upload ----------------------------------------------------------------

  async function uploadFile(item) {
    const file = item.file;
    const { session } = await withRetries(() => post({
      action: 'start',
      guest: guestEl.value.trim(),
      filename: file.name,
      mimeType: file.type,
      size: file.size,
    }));

    let offset = 0;
    let failures = 0;
    item.progress(0);
    for (;;) {
      try {
        const end = Math.min(offset + CHUNK_BYTES, file.size);
        const data = await toBase64(file.slice(offset, end));
        const res = await post({ action: 'chunk', session, start: offset, total: file.size, data });
        if (res.done) return;
        offset = res.received;
        failures = 0;
        item.progress(offset / file.size);
      } catch (err) {
        if (err.fatal || ++failures > MAX_FAILURES) throw err;
        item.set('Reconnecting…', 'is-active');
        await sleep(1000 * 2 ** Math.min(failures, 5));
        // Ask Drive what it actually has before resending.
        try {
          const s = await post({ action: 'status', session, total: file.size });
          if (s.done) return;
          offset = s.received;
        } catch (e) {
          if (e.fatal) throw e;
        }
      }
    }
  }

  async function withRetries(fn) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (err.fatal || attempt >= MAX_FAILURES) throw err;
        await sleep(1000 * 2 ** Math.min(attempt, 5));
      }
    }
  }

  // Sent as text/plain so the browser skips the CORS preflight Apps Script can't answer.
  async function post(body) {
    let res;
    try {
      const r = await fetch(UPLOAD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body),
      });
      res = await r.json();
    } catch (_) {
      throw Object.assign(new Error('Connection problem.'), { fatal: false });
    }
    if (!res || !res.ok) {
      throw Object.assign(new Error((res && res.error) || 'Upload failed.'), { fatal: !(res && res.retry), permanent: !!(res && res.permanent) });
    }
    return res;
  }

  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = () => reject(Object.assign(new Error('Could not read the file.'), { fatal: true }));
      reader.readAsDataURL(blob);
    });
  }

  // --- misc ------------------------------------------------------------------

  function closeUploads(message) {
    input.disabled = true;
    pick.classList.add('is-disabled');
    pick.removeAttribute('for');
    statusEl.textContent = message;
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // Keep phones from sleeping mid-upload, where supported.
  async function holdWakeLock() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* optional */ }
  }
  function releaseWakeLock() {
    try { if (wakeLock) wakeLock.release(); } catch (_) { /* ignore */ }
    wakeLock = null;
  }
})();
