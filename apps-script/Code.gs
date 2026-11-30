/**
 * Wedding photo uploads -> Google Drive.
 *
 * The upload page (photos.html on the wedding site) POSTs JSON here. Files are
 * streamed into Drive with a resumable upload, in chunks, so large phone
 * videos work and a dropped connection only costs one chunk.
 *
 * Deployed as a web app: "Execute as: Me", "Who has access: Anyone".
 *
 * Uploads follow a schedule: closed before OPENS_AT, open until CLOSES_AT.
 *
 * Script properties (Project Settings -> Script properties), all optional
 * except FOLDER_ID:
 *   FOLDER_ID     Drive folder that receives uploads. Created by setup().
 *   OPENS_AT      When uploads open (ISO 8601). Default: DEFAULT_OPENS_AT.
 *   CLOSES_AT     When uploads close (ISO 8601). Default: DEFAULT_CLOSES_AT.
 *   UPLOADS_OPEN  Manual override: "true" forces open (e.g. for testing),
 *                 "false" forces closed. Delete it to follow the schedule.
 *   MAX_MB        Largest file accepted, in MB. Default: 2048.
 */

// 48 hours before the 11:00 AM ceremony, open for one week (both EDT).
const DEFAULT_OPENS_AT = '2027-10-27T11:00:00-04:00';
const DEFAULT_CLOSES_AT = '2027-11-03T11:00:00-04:00';

const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';

/** Run once from the Apps Script editor to authorize and create the folder. */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('FOLDER_ID');
  if (!id) {
    id = DriveApp.createFolder('Wedding Photos · 10.29.2027').getId();
    props.setProperty('FOLDER_ID', id);
  }
  // Touch UrlFetchApp so the external-request scope is granted too.
  UrlFetchApp.fetch('https://www.googleapis.com/discovery/v1/apis/drive/v3/rest', { muteHttpExceptions: true });
  console.log('Uploads go to: ' + DriveApp.getFolderById(id).getUrl());
}

/** Health check, used by the page to see whether uploads are open. */
function doGet() {
  const state = uploadState_();
  return json_({ ok: true, open: state === 'open', state: state, opensAt: opensAt_().toISOString() });
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    switch (req.action) {
      case 'start':  return json_(start_(req));
      case 'chunk':  return json_(chunk_(req));
      case 'status': return json_(status_(req));
      default: fail_('Unknown request.');
    }
  } catch (err) {
    if (err && err.userFacing) return json_({ ok: false, error: err.message, retry: err.retry, permanent: err.permanent });
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: 'Something went wrong.', retry: true });
  }
}

/** Opens a resumable upload session in the guest's subfolder. */
function start_(req) {
  const state = uploadState_();
  if (state === 'before') fail_('Photo sharing isn\'t open yet.', false, true);
  if (state === 'closed') fail_('Photo sharing is closed.', false, true);

  const size = Number(req.size);
  if (!(size > 0)) fail_('That file looks empty.', false, true);
  if (size > maxBytes_()) fail_('That file is too large (limit ' + Math.round(maxBytes_() / 1048576) + ' MB).', false, true);

  const filename = cleanName_(req.filename) || 'upload';
  const mimeType = String(req.mimeType || '') || guessMime_(filename);
  if (!/^(image|video)\//.test(mimeType)) fail_('Only photos and videos, please.', false, true);

  const guest = cleanName_(req.guest) || 'Guests';
  const resp = UrlFetchApp.fetch(DRIVE_UPLOAD_URL + '?uploadType=resumable', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(size),
    },
    payload: JSON.stringify({
      name: filename,
      mimeType: mimeType,
      parents: [guestFolderId_(guest)],
      description: 'Shared by ' + guest,
    }),
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() !== 200) {
    console.error('start failed', resp.getResponseCode(), resp.getContentText());
    fail_('Could not start the upload.', true);
  }
  const session = header_(resp, 'Location');
  if (!session) fail_('Could not start the upload.', true);
  return { ok: true, session: session };
}

/** Relays one chunk (base64) to the Drive upload session. */
function chunk_(req) {
  const session = checkSession_(req.session);
  const start = Number(req.start);
  const total = Number(req.total);
  const bytes = Utilities.base64Decode(String(req.data || ''));
  if (!bytes.length || !(start >= 0) || start + bytes.length > total) fail_('Bad chunk.', true);

  const resp = UrlFetchApp.fetch(session, {
    method: 'put',
    contentType: 'application/octet-stream',
    payload: bytes,
    headers: { 'Content-Range': 'bytes ' + start + '-' + (start + bytes.length - 1) + '/' + total },
    muteHttpExceptions: true,
    followRedirects: false, // Drive answers 308 for "keep going"
  });
  return progress_(resp);
}

/** Asks Drive how many bytes it has, so the page can resume after a failure. */
function status_(req) {
  const session = checkSession_(req.session);
  const resp = UrlFetchApp.fetch(session, {
    method: 'put',
    headers: { 'Content-Range': 'bytes */' + Number(req.total) },
    muteHttpExceptions: true,
    followRedirects: false,
  });
  return progress_(resp);
}

function progress_(resp) {
  const code = resp.getResponseCode();
  if (code === 200 || code === 201) return { ok: true, done: true };
  if (code === 308) {
    const range = header_(resp, 'Range'); // "bytes=0-12345"
    const received = range ? Number(String(range).split('-').pop()) + 1 : 0;
    return { ok: true, done: false, received: received };
  }
  if (code === 404 || code === 410) fail_('The upload expired. Tap retry to start this file again.');
  console.error('chunk failed', code, resp.getContentText());
  fail_('Upload hiccup.', true);
}

// --- helpers ---------------------------------------------------------------

function guestFolderId_(guest) {
  const root = DriveApp.getFolderById(folderId_());
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // two uploads from the same guest shouldn't make two folders
  try {
    const existing = root.getFoldersByName(guest);
    return (existing.hasNext() ? existing.next() : root.createFolder(guest)).getId();
  } finally {
    lock.releaseLock();
  }
}

/** Only relay to genuine Drive upload sessions; never to arbitrary URLs. */
function checkSession_(session) {
  const s = String(session || '');
  if (s.indexOf(DRIVE_UPLOAD_URL + '?') !== 0 || s.indexOf('upload_id=') < 0) fail_('Bad upload session.');
  return s;
}

function header_(resp, name) {
  const headers = resp.getAllHeaders();
  const key = Object.keys(headers).find(function (k) { return k.toLowerCase() === name.toLowerCase(); });
  const value = key ? headers[key] : null;
  return Array.isArray(value) ? value[0] : value;
}

function cleanName_(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function guessMime_(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  return {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    heic: 'image/heic', heif: 'image/heif', dng: 'image/x-adobe-dng',
    mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm',
    '3gp': 'video/3gpp', avi: 'video/x-msvideo',
  }[ext] || '';
}

function folderId_() {
  const id = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  if (!id) throw new Error('FOLDER_ID is not set. Run setup() once from the editor.');
  return id;
}

/** 'before' | 'open' | 'closed', from the override or the schedule. */
function uploadState_() {
  const override = PropertiesService.getScriptProperties().getProperty('UPLOADS_OPEN');
  if (override === 'true') return 'open';
  if (override === 'false') return 'closed';
  const now = new Date();
  if (now < opensAt_()) return 'before';
  if (now >= closesAt_()) return 'closed';
  return 'open';
}

function opensAt_() { return dateProp_('OPENS_AT', DEFAULT_OPENS_AT); }
function closesAt_() { return dateProp_('CLOSES_AT', DEFAULT_CLOSES_AT); }

function dateProp_(name, fallback) {
  const raw = PropertiesService.getScriptProperties().getProperty(name);
  const d = new Date(raw || fallback);
  if (isNaN(d.getTime())) throw new Error(name + ' is not a valid date: ' + raw);
  return d;
}

function maxBytes_() {
  const mb = Number(PropertiesService.getScriptProperties().getProperty('MAX_MB')) || 2048;
  return mb * 1048576;
}

/** retry: worth resending as-is. permanent: this file will never be accepted. */
function fail_(message, retry, permanent) {
  const err = new Error(message);
  err.userFacing = true;
  err.retry = !!retry;
  err.permanent = !!permanent;
  throw err;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
