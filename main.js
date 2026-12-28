// AZZARO desktop app: main process.
// Serves the app from a private local web server (needed so Twitch and YouTube players work),
// launches games through their launchers, scans the PC for installed games, and keeps your data in a file.
const { app, BrowserWindow, ipcMain, shell, dialog, protocol, net, Notification, Tray, Menu, nativeImage, globalShortcut, safeStorage, session, desktopCapturer, clipboard } = require('electron');
const os = require('os');
const netSock = require('net');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFile } = require('child_process');
const { pathToFileURL } = require('url');
const { Readable } = require('stream');

const SRC = path.join(__dirname, 'src');
const STATE = () => path.join(app.getPath('userData'), 'azzaro-state.json');
const AUTH = () => path.join(app.getPath('userData'), 'azzaro-auth.json');
// Public IDs built into AZZARO so nobody has to make their own. These are not secrets.
const BUILTIN_TWITCH_ID = 'owg4khs90jcm4jms57r5y0qg6104py';   // Twitch app, client type Public (Device Code Flow, no secret)
const BUILTIN_DISCORD_ID = '1585887737326731337';             // Discord application for Rich Presence
const MEDIA_EXT = /\.(mp4|webm|mov|m4v|mkv|png|jpe?g|gif|webp|mp3|wav|m4a|aac|ogg|oga|flac|opus|weba)$/i;

protocol.registerSchemesAsPrivileged([{ scheme: 'azzmedia', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true, corsEnabled: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();
app.setName('AZZARO');
app.setAppUserModelId('local.azzaro.app');
const startHidden = process.argv.includes('--hidden');
const ICON = path.join(__dirname, 'build', 'icon.png');

let win, port, tray = null, keepInTray = false, quitting = false, mini = null;
function serve() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      let rel = decodeURIComponent((req.url || '/').split('?')[0]);
      if (rel === '/') rel = '/index.html';
      const file = path.normalize(path.join(SRC, rel));
      if (!file.startsWith(SRC + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function createWindow() {
  port = await serve();
  win = new BrowserWindow({
    width: 1400, height: 880, minWidth: 420, minHeight: 600, backgroundColor: '#090b0e', title: 'AZZARO', autoHideMenuBar: true, show: false,
    icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: true, webviewTag: true }
  });
  win.once('ready-to-show', () => { if (startHidden && keepInTray) ensureTray(); else win.show(); });
  win.on('close', e => { if (keepInTray && !quitting) { e.preventDefault(); win.hide(); ensureTray(); } });
  win.loadURL(`http://localhost:${port}/index.html`);
  const inApp = u => u.startsWith(`http://localhost:${port}/`);
  win.webContents.on('did-finish-load', () => { if (startHidden) keepInTray = true; });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!inApp(url)) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  // 4.5: the Discord tab is Discord's own web app in its own sealed-off view: no AZZARO code runs inside it,
  // and only Discord's pages may load there. You sign in on Discord's page; AZZARO never sees it.
  win.webContents.on('will-attach-webview', (e, wp, params) => {
    delete wp.preload; wp.nodeIntegration = false; wp.contextIsolation = true; wp.sandbox = true; wp.webSecurity = true; wp.allowRunningInsecureContent = false;
    if (!isDiscordUrl(params.src) || params.partition !== 'persist:discord') e.preventDefault();
  });
}
const isDiscordUrl = u => { try { const h = new URL(u).hostname; return new URL(u).protocol === 'https:' && /(^|\.)(discord\.com|discordapp\.com|discord\.gg|discord\.new|discord\.gift)$/i.test(h); } catch { return false; } };
let dcReady = false;
function setupDiscordSession() {
  if (dcReady) return; dcReady = true;
  const ses = session.fromPartition('persist:discord');
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|azzaro|AZZARO)\/\S+/g, ''));
  const okOrigin = u => isDiscordUrl(u || '');
  const allowed = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen', 'speaker-selection', 'display-capture', 'pointerLock', 'keyboardLock', 'idle-detection']);
  ses.setPermissionRequestHandler((wc, perm, cb, details) => cb(allowed.has(perm) && okOrigin(details && (details.requestingUrl || details.securityOrigin) || wc.getURL())));
  ses.setPermissionCheckHandler((wc, perm, origin) => allowed.has(perm) && okOrigin(origin));
  // screen sharing: you pick a screen or window in AZZARO's own picker; nothing is shared until you press Share
  ses.setDisplayMediaRequestHandler(async (req, cb) => {
    try {
      if (!okOrigin(req.securityOrigin || (req.frame && req.frame.url) || '')) return cb({});
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false });
      const list = sources.filter(x => !/^AZZARO$/i.test(x.name) || x.id.startsWith('screen')).map(x => ({ id: x.id, name: String(x.name).slice(0, 80), screen: x.id.startsWith('screen'), thumb: x.thumbnail && !x.thumbnail.isEmpty() ? x.thumbnail.toDataURL() : '' }));
      const pick = await askScreenPick(list);
      const src = pick && sources.find(x => x.id === pick.id);
      if (!src) return cb({});
      cb(pick.audio && process.platform === 'win32' ? { video: src, audio: 'loopback' } : { video: src });
    } catch { try { cb({}); } catch {} }
  });
}
let pickSeq = 0; const pickWait = new Map();
function askScreenPick(list) {
  return new Promise(res => { if (!win || win.isDestroyed()) return res(null); const id = ++pickSeq; pickWait.set(id, res);
    if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send('dc:pick', { id, list });
    setTimeout(() => { if (pickWait.has(id)) { pickWait.delete(id); res(null); } }, 120000); });
}
ipcMain.handle('dc:picked', (_e, id, choice) => { const r = pickWait.get(id); if (!r) return false; pickWait.delete(id); r(choice && typeof choice.id === 'string' ? { id: choice.id, audio: !!choice.audio } : null); return true; });
app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'webview') return;
  setupDiscordSession();
  wc.setWindowOpenHandler(({ url }) => { if (isDiscordUrl(url)) wc.loadURL(url); else if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!isDiscordUrl(url)) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  wc.on('will-redirect', (e, url) => { if (!isDiscordUrl(url)) e.preventDefault(); });
  // right-click menu: spelling fixes, cut, copy, paste, links and images, like a normal browser
  wc.on('context-menu', (_ev, p) => {
    const items = [];
    if (p.misspelledWord) { for (const sug of (p.dictionarySuggestions || []).slice(0, 5)) items.push({ label: sug, click: () => wc.replaceMisspelling(sug) }); if (items.length) items.push({ type: 'separator' }); }
    if (p.linkURL && /^https:\/\//.test(p.linkURL)) items.push({ label: 'Open link in browser', click: () => shell.openExternal(p.linkURL) }, { label: 'Copy link', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    if (p.mediaType === 'image') items.push({ label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) }, { type: 'separator' });
    if (p.isEditable) items.push({ label: 'Cut', enabled: p.editFlags.canCut, click: () => wc.cut() }, { label: 'Copy', enabled: p.editFlags.canCopy, click: () => wc.copy() }, { label: 'Paste', enabled: p.editFlags.canPaste, click: () => wc.paste() }, { label: 'Select all', click: () => wc.selectAll() });
    else if (p.selectionText) items.push({ label: 'Copy', click: () => wc.copy() });
    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    if (items.length && win) Menu.buildFromTemplate(items).popup({ window: win });
  });
  wc.on('render-process-gone', () => setTimeout(() => { try { if (!wc.isDestroyed()) wc.reload(); } catch {} }, 1500));
});

app.whenReady().then(() => {
  // Local clips, pictures and songs. Supports byte ranges so videos can seek.
  const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.weba': 'audio/webm' };
  protocol.handle('azzmedia', req => {
    try {
      const u = new URL(req.url); const p = decodeURIComponent(u.pathname.replace(/^\//, ''));
      if (!MEDIA_EXT.test(p) || !fs.existsSync(p)) return new Response('not found', { status: 404 });
      const size = fs.statSync(p).size, H = { 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
      if (m && (m[1] || m[2])) {
        let start = m[1] ? +m[1] : Math.max(0, size - +m[2]), end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
        if (start >= size || start > end) return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
        return new Response(Readable.toWeb(fs.createReadStream(p, { start, end })), { status: 206, headers: { ...H, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
      }
      return new Response(Readable.toWeb(fs.createReadStream(p)), { status: 200, headers: { ...H, 'Content-Length': String(size) } });
    } catch { return new Response('bad', { status: 400 }); }
  });
  createWindow();
});
function showWin() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
/* ---------- updates: the installed app updates itself from GitHub Releases ---------- */
let updater = null; try { updater = require('electron-updater').autoUpdater; } catch {}
// 4.4: no silent updates. AZZARO says an update is out, and only downloads it when you press Update now.
let updateInfo = null, updateReady = null, updateBound = false, updating = false;
const upSend = (ch, d) => { try { win && !win.isDestroyed() && win.webContents.send(ch, d); } catch {} };
function checkUpdates() {
  // The one-file portable copy can't update itself; only the installed app does.
  if (!updater || !app.isPackaged || process.env.PORTABLE_EXECUTABLE_FILE) return false;
  if (!updateBound) {
    updateBound = true; updater.autoDownload = false; updater.autoInstallOnAppQuit = false; updater.logger = null;
    updater.on('update-available', info => { updateInfo = { version: String(info && info.version || '') }; upSend('update-available', updateInfo); });
    updater.on('update-not-available', () => upSend('update-none', {}));
    updater.on('download-progress', p => upSend('update-progress', { percent: +p.percent || 0, transferred: +p.transferred || 0, total: +p.total || 0, bps: +p.bytesPerSecond || 0 }));
    updater.on('update-downloaded', info => { updateReady = String(info && info.version || ''); updating = false; upSend('update-ready', { version: updateReady });
      setTimeout(() => { quitting = true; fbQuitDone = true; try { updater.quitAndInstall(true, true); } catch (e) { upSend('update-error', { message: String(e && e.message || e).slice(0, 200) }); } }, 1800); });
    updater.on('error', e => { const was = updating; updating = false; if (was) upSend('update-error', { message: String(e && e.message || e).slice(0, 200) }); });
  }
  updater.checkForUpdates().catch(() => {}); return true;
}
ipcMain.handle('update:check', () => { if (updateReady) { upSend('update-ready', { version: updateReady }); return true; } if (updateInfo && !updating) upSend('update-available', updateInfo); return checkUpdates(); });
ipcMain.handle('update:download', () => { if (!updater || !updateInfo) return false; if (updating) return true; updating = true; updater.downloadUpdate().catch(e => { updating = false; upSend('update-error', { message: String(e && e.message || e).slice(0, 200) }); }); return true; });
ipcMain.handle('update:install', () => { if (!updater || !updateReady) return false; quitting = true; fbQuitDone = true; setImmediate(() => updater.quitAndInstall(true, true)); return true; });

/* ---------- 4.4: a small error log, so a montage that fails can be looked into ---------- */
const ERRLOG = () => path.join(app.getPath('userData'), 'azzaro-errors.log');
ipcMain.handle('logError', (_e, t) => { try { const f = ERRLOG(); try { if (fs.statSync(f).size > 1e6) fs.renameSync(f, f + '.old'); } catch {} fs.appendFileSync(f, `[${new Date().toISOString()}] v${app.getVersion()} ${String(t || '').slice(0, 4000)}\n`); } catch {} return true; });
ipcMain.handle('openErrorLog', () => { try { const f = ERRLOG(); if (!fs.existsSync(f)) fs.writeFileSync(f, 'No errors so far.\n'); shell.openPath(f); return true; } catch { return false; } });

/* ---------- game mode: get out of the way while you play ---------- */
ipcMain.handle('gameMode', (_e, { on, action }) => {
  if (!win) return false;
  if (on) {
    if (action === 'tray') { ensureTray(); win.hide(); if (tray && Notification.isSupported() && !gameModeToldOnce) { gameModeToldOnce = true; tray.displayBalloon?.({ title: 'AZZARO is in the tray', content: 'It waits here while you play. Click the icon to open it.' }); } }
    else if (action === 'close') { setTimeout(() => { quitting = true; app.quit(); }, 1500); }
    else win.minimize();
  }
  return true;
});
let gameModeToldOnce = false;
app.on('second-instance', showWin);
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => { globalShortcut.unregisterAll(); try { discordClear(); } catch {} });
app.on('window-all-closed', () => app.quit());
function ensureTray() {
  if (tray) return;
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('AZZARO');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open AZZARO', click: showWin }, { type: 'separator' }, { label: 'Quit AZZARO', click: () => { quitting = true; app.quit(); } }]));
  tray.on('click', showWin);
}
ipcMain.handle('setTray', (_e, on) => { keepInTray = !!on; if (!keepInTray && tray) { tray.destroy(); tray = null; } return true; });

/* ---------- live alerts ---------- */
ipcMain.handle('notify', (_e, n) => {
  if (!Notification.isSupported()) return false;
  const note = new Notification({ title: String(n.title || '').slice(0, 80), body: String(n.body || '').slice(0, 200), icon: ICON });
  note.on('click', () => { showWin(); win && win.webContents.send('open-streamer', String(n.id || '')); });
  note.show(); return true;
});

/* ---------- Medal clips folder ---------- */
let clipWatch = null, rescanT = null; const settling = new Set();
/* ---------- Medal clips ----------
   Medal keeps its settings in %APPDATA%\Medal (the "store" folder and its database). We read the clip paths and
   folder settings written there to find the folder Medal really saves to, instead of guessing. */
const VIDEO = /\.(mp4|webm|mov|m4v|mkv)$/i;
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
function medalConfigured() {
  if (process.platform !== 'win32') return '';
  const roots = [process.env.APPDATA && path.join(process.env.APPDATA, 'Medal'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Medal')].filter(Boolean);
  const files = [];
  const walk = (d, depth) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of l) { const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 2 && !/^(cache|code cache|gpucache|logs?|crashpad|blob_storage|session storage|local storage|indexeddb|recorder|bin|app-[\d.]+)$/i.test(e.name)) walk(p, depth + 1); }
      else if (/\.(json|db|sqlite|ini|cfg|config|txt|ldb|log)$/i.test(e.name) && !/^(debug|error|main|renderer)\.log$/i.test(e.name)) { try { const st = fs.statSync(p); if (st.size < 40e6) files.push(p); } catch {} } } };
  roots.forEach(r => walk(r, 0));
  const clipDirs = new Map(), setDirs = new Map();
  const pathRe = /([A-Za-z]:\\(?:[^\\"'\x00-\x1f<>|*?\r\n]+\\)*[^\\"'\x00-\x1f<>|*?\r\n]*)/g;
  for (const f of files) {
    let t = ''; try { t = fs.readFileSync(f, 'latin1'); } catch { continue; }
    t = t.replace(/\\\\/g, '\\').replace(/\\\//g, '/');
    t = t.replace(/([A-Za-z]:)\/([^"'\x00-\x1f<>|*?\r\n]*)/g, (m, d, rest) => d + '\\' + rest.replace(/\//g, '\\'));
    for (const m of t.matchAll(pathRe)) {
      let p = m[1].replace(/[\s.,;:]+$/, '');
      const before = t.slice(Math.max(0, m.index - 60), m.index).toLowerCase();
      if (VIDEO.test(p)) { const d = path.dirname(p); clipDirs.set(d, (clipDirs.get(d) || 0) + 1); }
      else if (/(clip|capture|save|output|record|video|folder|directory)/.test(before) && isDir(p)) setDirs.set(p, (setDirs.get(p) || 0) + 1);
    }
  }
  // Clips usually sit in game subfolders: Capture Folder\<Game>\clip.mp4. Find the shared parent that exists.
  const existing = [...clipDirs.entries()].filter(([d]) => isDir(d)).sort((a, b) => b[1] - a[1]);
  if (existing.length) {
    const parents = new Map(); for (const [d, n] of existing) { const p = path.dirname(d); parents.set(p, (parents.get(p) || 0) + n); }
    const [topDir] = existing[0], topParent = [...parents.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const siblings = existing.filter(([d]) => path.dirname(d) === topParent).length;
    const pick = siblings >= 2 || /clips?$/i.test(path.basename(topParent)) || setDirs.has(topParent) ? topParent : topDir;
    // Prefer a configured folder that contains the clips
    const cfg = [...setDirs.keys()].filter(sd => pick.toLowerCase().startsWith(sd.toLowerCase())).sort((a, b) => b.length - a.length)[0];
    return cfg && cfg.length > 3 ? cfg : pick;
  }
  const best = [...setDirs.entries()].filter(([d]) => /medal|clip|capture/i.test(d)).sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : '';
}
/* ---------- 4.4.2: kill events that Medal saved ----------
   Medal's auto clipping marks kills for some games (Fortnite and Valorant kills, Rocket League goals with its plugin;
   Rainbow Six Siege isn't supported by Medal). Medal keeps its library in %APPDATA%\Medal (medal-<id>.db and "store").
   Its layout isn't documented, so this reads it carefully: a copy of each file, read-only, looking only for rows or
   objects that name one of your clip files and carry event times. Nothing is changed and nothing leaves the PC. */
const EV_WORD = /kill|elim|goal|save|demol|ace\b|\b[2-5]k\b|victory|multi|double|triple|quadra|penta|headshot|knife|clutch|assist|shot/i;
const EV_BAD = /death|died|got.?elim|own.?goal|slain_by|killed_by|eliminated_by|knocked_by/i;
const TIME_KEY = /^(t|at|ms|ts|pos|position|seconds?|secs?)$|time|offset|stamp|second|millis|_ms$|Ms$|^start/i;
const MARK_CTX = /bookmark|event|marker|trigger|highlight|moment|timeline|kill|annotation|tag/i;
const TYPE_KEY = /^(type|name|event|eventtype|event_type|eventname|event_name|kind|trigger|triggertype|trigger_type|label|title|tag|id)$/i;
function medalFiles() {
  const roots = [process.env.APPDATA && path.join(process.env.APPDATA, 'Medal'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Medal')].filter(Boolean), out = [];
  const walk = (d, depth) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of l) { const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 3 && !/^(cache|code cache|gpucache|dawncache|crashpad|blob_storage|session storage|shared dictionary|service worker|recorder|bin|app-[\d.]+|thumbnails?|editor|logs?)$/i.test(e.name)) walk(p, depth + 1); }
      else { try { const st = fs.statSync(p); out.push({ p, rel: path.relative(path.dirname(roots[0] || d), p), size: st.size }); } catch {} } } };
  roots.forEach(r => walk(r, 0)); return out;
}
function kindOf(p) { try { const fd = fs.openSync(p, 'r'), b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd); const h = b.toString('latin1');
  if (h.startsWith('SQLite format 3')) return 'sqlite'; if (/^\s*[\[{]/.test(h)) return 'json'; if (/\.ldb$|\.log$/i.test(p) && /MANIFEST|CURRENT/.test(path.basename(p)) === false) return 'leveldb-or-log'; return 'other'; } catch { return 'unreadable'; } }
// walks any parsed JSON value and pulls out event-looking objects: a time and a kill-ish name
let STRUCT_FROM_FILES = null, EVID = new Map(), EVCAT = new Map(), EVALL = new Map(), CUR_CAT = null, MP_STRUCT = null;
let MP = null; try { MP = require('./src/vendor/msgpackr.js'); } catch {}
// Medal keeps each clip's details as MessagePack (msgpackr records), sometimes behind a 3-byte length header
function mpDecode(buf, structures) {
  if (!MP || !buf || !buf.length) return null; buf = Buffer.from(buf);
  const tries = [];
  if (buf[0] === 0xdc && buf.length >= 3 && buf.readUInt16BE(1) === buf.length - 3) tries.push(buf.subarray(3));
  if (buf[0] === 0xdd && buf.length >= 5 && buf.readUInt32BE(1) === buf.length - 5) tries.push(buf.subarray(5));
  tries.push(buf);
  for (const b of tries) for (const st of (structures ? [structures, null] : [null])) {
    try { const pk = new MP.Packr({ structures: st ? st.map(x => x.slice()) : [], useRecords: true, mapsAsObjects: true, int64AsType: 'number' }); const v = pk.unpack(b); if (v && typeof v === 'object') return v; } catch {}
  }
  return null;
}
// last resort: look for MessagePack lists and maps anywhere inside the blob and read any Medal kill events in them
function scanBlob(buf, out) {
  if (!MP) return out; buf = Buffer.from(buf); const u = new MP.Unpackr({ useRecords: false, mapsAsObjects: true, int64AsType: 'number' }), seen = new Set(); let tries = 0;
  for (let i = 0; i < buf.length && tries < 6000 && out.length < 200; i++) { const b = buf[i];
    if (!((b >= 0x80 && b <= 0x9f) || (b >= 0xdc && b <= 0xdf))) continue; tries++;
    let v; try { u.unpackMultiple(buf.subarray(i), x => { v = x; return false; }); } catch {}
    if (!v || typeof v !== 'object') continue; const got = eventsIn(v, []);
    for (const e of got) { const k = Math.round(e.value) + '|' + e.name; if (!seen.has(k)) { seen.add(k); out.push(e); } }
  }
  return out;
}
// identifier-like words inside a blob; only words found in every sampled clip are reported, so clip titles stay out
const blobWords = buf => new Set((Buffer.from(buf).toString('latin1').match(/[A-Za-z_][A-Za-z0-9_]{2,29}/g) || []).filter(w => /[a-z]/.test(w)));
const isStructList = v => Array.isArray(v) && v.length >= 1 && v.every(x => Array.isArray(x) && x.length && x.every(k => typeof k === "string"));
function findStructs(v, d = 0) { if (!v || d > 4) return null; if (isStructList(v)) return v; if (typeof v === 'object') for (const x of Object.values(v)) { const r = findStructs(x, d + 1); if (r) return r; } return null; }
const winTime = x => typeof x === 'number' && x > 1.2e16 && x < 1.5e16 ? x / 1000 - 11644473600000 : x; // Chromium-style microseconds since 1601 -> ms since 1970
function eventsIn(v, out, depth = 0, ctx = false) {
  if (v == null || depth > 9 || out.length > 300) return out;
  if (Array.isArray(v)) { for (const x of v) { if (ctx && typeof x === 'number' && isFinite(x)) out.push({ key: 'value', value: x, name: 'mark' }); else eventsIn(x, out, depth + 1, ctx); } return out; }
  if (typeof v !== 'object') return out;
  const keys = Object.keys(v); let tk = null, tv = null, name = '', numType = null;
  for (const k of keys) { const x = v[k]; if (tk === null && TIME_KEY.test(k) && typeof x === 'number' && isFinite(x)) { tk = k; tv = winTime(x); } else if (tk === null && TIME_KEY.test(k) && typeof x === 'string' && /^\d{4}-\d\d-\d\dT/.test(x) && isFinite(Date.parse(x))) { tk = k + '_date'; tv = Date.parse(x); } if (TYPE_KEY.test(k)) { if (!name && typeof x === 'string' && x.length < 80) name = x; else if (typeof x === 'number') numType = x; } }
  // a named kill-type event, or any timed entry inside a list of bookmarks, markers or events (Medal may store the kind as a number)
  let named = false;
  if (!name) for (const k of keys) { const x = v[k]; if (typeof x === 'string' && EVID.has(x)) { name = EVID.get(x); named = true; break; } }
  else if (EVID.has(name)) { name = EVID.get(name); named = true; }
  if (!named) for (const k of keys) { const x = v[k]; if ((typeof x === 'number' || /^\d+$/.test(String(x))) && /event|type|kind|^id$/i.test(k)) { const m = (CUR_CAT && EVCAT.get(CUR_CAT)) || EVALL, e = m.get(String(x)); if (e) { name = e.name; named = true; if (/tomb|dead|death/i.test(e.icon || '') && !EV_WORD.test(e.name)) name = 'death ' + e.name; break; } } }
  if (tk !== null && !EV_BAD.test(name) && (name && EV_WORD.test(name + (named ? '' : ' ' + keys.join(' '))) || (ctx && !named))) out.push({ key: tk, value: tv, name: (name || (numType != null ? 'mark ' + numType : 'mark')).slice(0, 40) });
  for (const k of keys) if (v[k] && typeof v[k] === 'object') eventsIn(v[k], out, depth + 1, MARK_CTX.test(k));
  return out;
}
const tryJSON = t => { if (t instanceof Uint8Array) { if (t.length > 4e6) return null; const mv = mpDecode(t, MP_STRUCT); if (mv) return deepJSON(mv, 0); t = Buffer.from(t).toString('utf8'); } if (typeof t !== 'string' || t.length < 2 || t.length > 4e6 || !/^\s*[\[{]/.test(t)) return null; try { return deepJSON(JSON.parse(t), 0); } catch { return null; } };
// JSON inside JSON: some apps save a list as a string within a field
function deepJSON(v, d) { if (d > 6 || v == null) return v; if (typeof v === 'string' && v.length > 1 && v.length < 2e6 && /^\s*[\[{]/.test(v)) { try { return deepJSON(JSON.parse(v), d + 1); } catch { return v; } } if (Array.isArray(v)) return v.map(x => deepJSON(x, d + 1)); if (typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = deepJSON(v[k], d + 1); return o; } return v; }
// the shape of a value with personal text hidden: keys, types, numbers, and Medal's own event names
function shapeOf(v, evid, d = 0) {
  if (d > 6) return '…'; if (v == null) return null; if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return evid && evid.has(v) ? `event:${evid.get(v)}` : /^[A-Z_]{3,30}$|^[a-z]+(?:[A-Z][a-z]+)*$/.test(v) && v.length <= 24 && !/\d/.test(v) ? `word:${v}` : `text(${v.length})`;
  if (Array.isArray(v)) return v.length ? [`${v.length} items, first:`, shapeOf(v[0], evid, d + 1)] : [];
  const o = {}; for (const k of Object.keys(v).slice(0, 40)) o[k] = shapeOf(v[k], evid, d + 1); return o;
}
function medalScan(names) {
  const want = new Map(); for (const n of names || []) { const b = String(n).toLowerCase(); if (b.length > 4) want.set(b, n); }
  const report = { found: false, files: [], sqlite: [], json: [], notes: [] }, events = {};
  const add = (clipBase, evs) => { const k = want.get(clipBase); if (!k || !evs.length) return; (events[k] ||= []).push(...evs.slice(0, 40)); };
  // times saved as dates (seconds or ms since 1970) need the clip's own start; keep every date-like value next to the clip
  const epochs = {}, isEpoch = x => typeof x === 'number' && ((x > 1.4e9 && x < 2.3e9) || (x > 1.4e12 && x < 2.3e12));
  const addEpochs = (clipBase, vals) => { const k = want.get(clipBase); if (!k) return; const e = (epochs[k] ||= []); for (const [name, x0] of vals) { const x = winTime(x0); if (isEpoch(x) && e.length < 30) e.push({ name: String(name).slice(0, 30), value: x }); } };
  const nameIn = t => { if (typeof t !== 'string' || t.length < 5 || !/\.(mp4|mkv|mov|webm|m4v)/i.test(t)) return null; for (const m of t.matchAll(/([^\\/"'<>|:*?\r\n]+\.(?:mp4|mkv|mov|webm|m4v))/gi)) { const b = m[1].trim().toLowerCase(); if (want.has(b)) return b; } return null; };
  let files = []; try { files = medalFiles(); } catch {}
  report.found = files.length > 0;
  EVID = new Map(); report.eventTypes = [];
  EVCAT = new Map(); EVALL = new Map(); const allCount = new Map();
  for (const f of files.filter(x => /recorder[^\\/]*[\\/]events\.json$/i.test(x.p))) { try { const j = JSON.parse(fs.readFileSync(f.p, 'utf8'));
    for (const [gid, g] of Object.entries(j || {})) { if (!g || typeof g !== 'object' || !g.Events) continue; const m = new Map();
      for (const e of Object.values(g.Events)) { if (!e || e.EventID == null) continue; const v = { name: String(e.EventName || '').slice(0, 40), icon: String(e.Icon || '') }; m.set(String(e.EventID), v); allCount.set(String(e.EventID), (allCount.get(String(e.EventID)) || 0) + 1); if (!EVALL.has(String(e.EventID))) EVALL.set(String(e.EventID), v); }
      EVCAT.set(String(gid), m); if (g.CategoryStringID) EVCAT.set(String(g.CategoryStringID), m); }
    report.eventGames = [...new Set([...EVCAT.values()])].length; report.eventNamesByGame = Object.entries(j || {}).slice(0, 40).map(([gid, g]) => g && g.Events ? `${String(g.GameName || gid).slice(0, 30)}: ${Object.values(g.Events).map(e => `${e.EventID}=${String(e.EventName || '').slice(0, 30)}`).join(', ')}` : '').filter(Boolean);
  } catch {} }
  for (const [k, n] of allCount) if (n > 1) EVALL.delete(k); // ids that mean different things in different games need the game
  for (const f of files.filter(x => /recorder[^\\/]*[\\/]events\.json$/i.test(x.p))) { try { const j = JSON.parse(fs.readFileSync(f.p, 'utf8'));
    for (const [id, val] of Object.entries(j || {})) { let nm = ''; if (typeof val === 'string') nm = val; else if (val && typeof val === 'object') { for (const k of ['name', 'title', 'label', 'displayName', 'eventName', 'type', 'key', 'event']) if (typeof val[k] === 'string') { nm = val[k]; break; } }
      if (nm) EVID.set(id, nm.slice(0, 40)); }
    const first = Object.entries(j || {})[0]; report.eventTypes.push({ file: f.rel, count: Object.keys(j || {}).length, names: [...EVID.values()].slice(0, 40), sample: first ? shapeOf(first[1], null) : null }); } catch (e) { report.notes.push(`${f.rel}: ${String(e.message).slice(0, 80)}`); } }
  report.samples = []; const bw = [];
  // field names may also sit in one of Medal's settings files
  STRUCT_FROM_FILES = null;
  for (const f of files.filter(x => /[\\/]store[\\/][^\\/]+\.json$/i.test(x.p) && x.size < 30e6)) { try { const sl = findStructs(JSON.parse(fs.readFileSync(f.p, 'utf8'))); if (sl && (!STRUCT_FROM_FILES || sl.length > STRUCT_FROM_FILES.length)) { STRUCT_FROM_FILES = sl; report.structFile = f.rel; } } catch {} }
  let DatabaseSync = null; try { ({ DatabaseSync } = require('node:sqlite')); } catch { report.notes.push('This AZZARO can\'t open SQLite files.'); }
  for (const f of files.slice(0, 400)) {
    const kind = kindOf(f.p); report.files.push({ file: f.rel, size: f.size, kind });
    if (kind === 'sqlite' && DatabaseSync && f.size < 1.5e9) {
      const tmp = path.join(os.tmpdir(), 'azzaro-medal-' + process.pid + '-' + path.basename(f.p));
      try {
        fs.copyFileSync(f.p, tmp); for (const x of ['-wal', '-shm']) { try { fs.copyFileSync(f.p + x, tmp + x); } catch {} }
        const db = new DatabaseSync(tmp, { readOnly: true }), info = { file: f.rel, tables: [] };
        const tables = db.prepare("select name from sqlite_master where type='table'").all().map(r => r.name).filter(n => !/^sqlite_/.test(n));
        const idToClip = new Map(), evRows = [];
        // shared MessagePack structures (the field names for each clip's details) are kept in key_values
        MP_STRUCT = STRUCT_FROM_FILES;
        if (tables.includes('key_values')) { try { const kv = db.prepare('select key, value from key_values').all(); info.keyValues = [];
          for (const r of kv) { let v = r.value, dec = null; if (v instanceof Uint8Array) dec = mpDecode(v, null); else if (typeof v === 'string') { try { dec = JSON.parse(v); } catch {} }
            const sl = findStructs(dec); if (sl && (!MP_STRUCT || sl.length > MP_STRUCT.length)) { MP_STRUCT = sl; info.structuresFrom = String(r.key).slice(0, 60); }
            info.keyValues.push(`${String(r.key).slice(0, 60)} (${v instanceof Uint8Array ? 'binary ' + v.length : typeof v}${dec ? ', decodes' : ''})`); }
          if (MP_STRUCT) info.structures = MP_STRUCT.length; } catch (e) { report.notes.push('key_values: ' + String(e.message).slice(0, 80)); } }
        for (const t of tables.slice(0, 80)) {
          let cols = []; try { cols = db.prepare(`pragma table_info("${t.replace(/"/g, '""')}")`).all().map(c => c.name); } catch { continue; }
          let rows = 0; try { rows = db.prepare(`select count(*) n from "${t.replace(/"/g, '""')}"`).get().n; } catch {}
          info.tables.push({ name: t, columns: cols.slice(0, 40), rows });
          if (!rows || rows > 300000) continue;
          const st = db.prepare(`select * from "${t.replace(/"/g, '""')}" limit 60000`); try { st.setReadBigInts(true); } catch {}
          const it = (function* () { for (const r of st.iterate()) { for (const k in r) if (typeof r[k] === 'bigint') r[k] = Number(r[k]); yield r; } })();
          for (const row of it) {
            let clip = null; for (const c of cols) { clip = nameIn(row[c]); if (clip) break; }
            CUR_CAT = row.category_id != null ? String(row.category_id) : null;
            if (/^medal-(?!guest)/i.test(path.basename(f.p)) && row.metadata != null) { const nClip = report.samples.filter(x => x.clip).length, nOther = report.samples.length - nClip;
              if ((clip && nClip < 2) || (!clip && nOther < 1)) { const mj = tryJSON(row.metadata); report.samples.push({ table: t, clip: !!clip, metadataType: row.metadata instanceof Uint8Array ? 'binary' : typeof row.metadata, shape: mj ? shapeOf(mj, EVID) : (row.metadata instanceof Uint8Array ? `binary(${row.metadata.length}) starts ${Buffer.from(row.metadata.slice(0, 6)).toString('hex')}` : `text(${String(row.metadata).length})`) }); } }
            const evs = []; for (const c of cols) { const j = tryJSON(row[c]); if (j) eventsIn(j, evs); }
            if (clip && row.metadata instanceof Uint8Array && row.metadata.length < 4e6) { if (!evs.length && !mpDecode(row.metadata, MP_STRUCT)) { scanBlob(row.metadata, evs); report.scanned = (report.scanned || 0) + 1; } if (bw.length < 8) bw.push(blobWords(row.metadata)); }
            if (clip) { addEpochs(clip, cols.map(c => [c, typeof row[c] === 'string' && /^\d{10,13}$/.test(row[c]) ? +row[c] : row[c]])); for (const c of cols) { const j = tryJSON(row[c]); if (j && typeof j === 'object' && !Array.isArray(j)) addEpochs(clip, Object.entries(j)); }
              for (const c of cols) if (/(^|_)(id|uuid|contentid|clipid|content_id|clip_id|localid|local_id)$/i.test(c) && row[c] != null) idToClip.set(String(row[c]), clip); if (evs.length) add(clip, evs); }
            else { // a row that is itself one event, pointing at a clip by id
              let tk = null, tv = null, nm = ''; for (const c of cols) { const x = row[c]; if (tk === null && TIME_KEY.test(c) && typeof x === 'number') { tk = c; tv = x; } if (!nm && TYPE_KEY.test(c) && typeof x === 'string' && x.length < 80) nm = x; }
              const markTable = MARK_CTX.test(t);
              if (tk && !EV_BAD.test(nm) && (nm && EV_WORD.test(nm) || markTable)) evRows.push({ ids: cols.filter(c => /id$/i.test(c)).map(c => String(row[c])), ev: { key: tk, value: tv, name: (nm || 'mark').slice(0, 40) } });
              else if (evs.length) for (const c of cols) if (/id$/i.test(c) && row[c] != null) evRows.push({ ids: [String(row[c])], evs });
            }
          }
        }
        for (const r of evRows) { const clip = r.ids.map(i => idToClip.get(i)).find(Boolean); if (clip) add(clip, r.ev ? [r.ev] : r.evs); }
        db.close(); report.sqlite.push(info);
      } catch (e) { report.notes.push(`${f.rel}: ${String(e && e.message || e).slice(0, 120)}`); }
      for (const x of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmp + x); } catch {} }
    } else if (kind === 'json' && f.size < 60e6) {
      try { const j = JSON.parse(fs.readFileSync(f.p, 'utf8')); report.json.push({ file: f.rel, keys: j && typeof j === 'object' ? Object.keys(j).slice(0, 30) : [] });
        const walk = (v, d) => { if (!v || typeof v !== 'object' || d > 7) return; const vals = Array.isArray(v) ? v : Object.values(v);
          if (!Array.isArray(v)) { let clip = null; for (const x of vals) { if (typeof x === 'string') { clip = nameIn(x); if (clip) break; } } if (clip) { addEpochs(clip, Object.entries(v)); const evs = eventsIn(v, []); if (evs.length) { add(clip, evs); return; } } }
          for (const x of vals) if (x && typeof x === 'object') walk(x, d + 1); };
        walk(j, 0);
      } catch (e) { report.notes.push(`${f.rel}: not plain JSON`); }
    }
  }
  report.clipsWithEvents = Object.keys(events).length;
  if (bw.length >= 2) report.blobKeys = [...bw[0]].filter(w => bw.every(x => x.has(w))).slice(0, 80);
  return { report, events, epochs };
}
let medalCache = null;
ipcMain.handle('medal:events', (_e, names, fresh) => {
  if (process.platform !== 'win32' && !process.env.AZZARO_MEDAL_TEST) return { report: { found: false, files: [], sqlite: [], json: [], notes: ['Only on Windows'] }, events: {} };
  const key = JSON.stringify(names || []);
  if (!fresh && medalCache && medalCache.key === key && Date.now() - medalCache.at < 10 * 60e3) return medalCache.val;
  let val; try { val = medalScan(names); } catch (e) { val = { report: { found: false, files: [], sqlite: [], json: [], notes: [String(e && e.message || e).slice(0, 200)] }, events: {} }; }
  medalCache = { key, at: Date.now(), val }; return val;
});

ipcMain.handle('medalConfigured', () => { try { return medalConfigured(); } catch { return ''; } });
ipcMain.handle('detectMedal', () => {
  const h = os.homedir(), v = path.join(h, 'Videos');
  let cfg = ''; try { cfg = medalConfigured(); } catch {}
  const guesses = ['C:\\Medal', 'C:\\Medal\\Clips', 'D:\\Medal', 'D:\\Medal\\Clips', path.join(v, 'Medal'), path.join(v, 'Medal Clips'), path.join(v, 'MedalTV'), path.join(h, 'Documents', 'Medal'), path.join(h, 'Medal')].filter(isDir);
  return [...new Set([cfg, ...guesses].filter(Boolean))];
});
function settle(p) {
  if (settling.has(p)) return; settling.add(p); let last = -1, tries = 0;
  const tick = () => { let size = -1; try { size = fs.statSync(p).size; } catch { settling.delete(p); return; }
    if (size > 0 && size === last) { settling.delete(p); win && win.webContents.send('clip-added', { name: path.basename(p), path: p, folder: path.basename(path.dirname(p)), mtime: Date.now() }); return; }
    last = size; if (++tries > 150) { settling.delete(p); return; } setTimeout(tick, 2000); };
  setTimeout(tick, 1500);
}
ipcMain.handle('watchClips', (_e, dir) => {
  if (clipWatch) { clipWatch.close(); clipWatch = null; }
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    clipWatch = fs.watch(dir, { recursive: true }, (_ev, name) => {
      if (name && VIDEO.test(name)) settle(path.join(dir, String(name)));
      clearTimeout(rescanT); rescanT = setTimeout(() => win && win.webContents.send('clips-rescan'), 8000);
    });
    clipWatch.on('error', () => { try { clipWatch.close(); } catch {} clipWatch = null; win && win.webContents.send('clips-rescan'); });
    return true;
  } catch { return false; }
});

/* ---------- playtime ---------- */
let tracked = [], pollT = null; const POLL = 20;
ipcMain.handle('trackGames', (_e, list) => {
  tracked = (list || []).map(g => ({ id: String(g.id), exes: (g.exes || []).map(x => String(x).toLowerCase()).filter(Boolean) })).filter(g => g.exes.length);
  if (!pollT && process.platform === 'win32') { pollT = true; setTimeout(pollProcs, 3000); }
  return true;
});
let nowPlaying = '';
// Checks running games every 20 seconds, and every 45 seconds while one is running (less work during play).
let lastPoll = 0;
function pollProcs() {
  const now = Date.now(), sec = lastPoll ? Math.min(120, Math.round((now - lastPoll) / 1000)) : POLL; lastPoll = now;
  execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 1e7 }, (err, out) => {
    if (err) { setTimeout(pollProcs, POLL * 1000); return; } const names = new Set();
    for (const line of out.split(/\r?\n/)) { const m = line.match(/^"([^"]+)"/); if (m) names.add(m[1].toLowerCase()); }
    const ids = tracked.filter(g => g.exes.some(x => names.has(x))).map(g => g.id);
    win && win.webContents.send('play-tick', { ids, sec });
    setTimeout(pollProcs, (ids.length ? 45 : POLL) * 1000);
  });
}

/* ---------- Discord status (Rich Presence over Discord's local connection) ---------- */
let dc = { sock: null, ready: false, id: '', want: null };
function dcFrame(op, obj) { const j = Buffer.from(JSON.stringify(obj)); const h = Buffer.alloc(8); h.writeInt32LE(op, 0); h.writeInt32LE(j.length, 4); return Buffer.concat([h, j]); }
function dcConnect(id, i = 0) {
  return new Promise(resolve => {
    if (dc.sock && dc.ready && dc.id === id) return resolve(true);
    if (dc.sock) { try { dc.sock.destroy(); } catch {} dc.sock = null; dc.ready = false; }
    if (i > 9) return resolve(false);
    const pipe = process.platform === 'win32' ? `\\\\?\\pipe\\discord-ipc-${i}` : path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `discord-ipc-${i}`);
    const s = netSock.createConnection(pipe);
    let done = false; const fin = ok => { if (!done) { done = true; resolve(ok); } };
    s.once('error', () => { if (!done) { done = true; dcConnect(id, i + 1).then(resolve); } });
    s.on('close', () => { if (dc.sock === s) { dc.sock = null; dc.ready = false; } });
    s.on('data', b => { try { const op = b.readInt32LE(0); const d = JSON.parse(b.slice(8, 8 + b.readInt32LE(4)).toString()); if (op === 1 && d.evt === 'READY') { dc.ready = true; fin(true); if (dc.want) dcSend(dc.want); } if (op === 2) fin(false); } catch {} });
    s.once('connect', () => { dc.sock = s; dc.id = id; s.write(dcFrame(0, { v: 1, client_id: id })); setTimeout(() => fin(dc.ready), 4000); });
  });
}
function dcSend(activity) { if (!dc.sock || !dc.ready) return; dc.sock.write(dcFrame(1, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity }, nonce: String(Date.now()) + Math.random() })); }
function discordClear() { if (dc.sock && dc.ready) dcSend(null); }
ipcMain.handle('discord', async (_e, { id, activity }) => {
  if (!/^\d{15,22}$/.test(String(id || ''))) { discordClear(); return { ok: false, error: 'no Discord app ID' }; }
  const a = activity ? { details: String(activity.details || '').slice(0, 120), state: String(activity.state || '').slice(0, 120), timestamps: activity.start ? { start: Math.floor(activity.start / 1000) } : undefined, assets: /^https:\/\/(cdn\.akamai\.steamstatic\.com|images\.igdb\.com|static-cdn\.jtvnw\.net)\//.test(String(activity.image || '')) ? { large_image: String(activity.image), large_text: String(activity.details || '').slice(0, 120), small_image: 'azzaro', small_text: 'AZZARO' } : { large_image: 'azzaro', large_text: 'AZZARO' }, instance: false } : null;
  dc.want = a; const ok = await dcConnect(String(id)); if (!ok) return { ok: false, error: 'Discord is not open' };
  dcSend(a); return { ok: true };
});

/* ---------- mini player ---------- */
ipcMain.handle('miniPlayer', (_e, ch) => {
  if (!/^\w{2,30}$/.test(String(ch || ''))) return false;
  const url = `http://localhost:${port}/mini.html?ch=${encodeURIComponent(ch)}`;
  if (mini && !mini.isDestroyed()) { mini.loadURL(url); mini.show(); return true; }
  mini = new BrowserWindow({ width: 480, height: 300, minWidth: 320, minHeight: 200, alwaysOnTop: true, frame: false, backgroundColor: '#000', title: 'AZZARO mini player', icon: ICON, skipTaskbar: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'mini-preload.js') } });
  mini.setAlwaysOnTop(true, 'screen-saver');
  mini.loadURL(url); mini.on('closed', () => { mini = null; });
  mini.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  return true;
});
ipcMain.on('mini-close', () => { if (mini && !mini.isDestroyed()) mini.close(); });

/* ---------- hotkey and start with Windows ---------- */
let hk = '';
ipcMain.handle('setHotkey', (_e, accel) => {
  if (hk) { try { globalShortcut.unregister(hk); } catch {} hk = ''; }
  if (!accel) return { ok: true };
  try { const ok = globalShortcut.register(accel, () => win && win.webContents.send('hotkey')); if (ok) hk = accel; return ok ? { ok: true } : { ok: false, error: 'another app already uses that shortcut' }; }
  catch { return { ok: false, error: 'that shortcut is not allowed' }; }
});
ipcMain.handle('showWindow', () => { showWin(); return true; });
// The one-file version unpacks to a temp folder each run, so startup must point at the real AZZARO.exe.
const exePath = () => process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
ipcMain.handle('setStartup', (_e, on) => { try { app.setLoginItemSettings({ openAtLogin: !!on, path: exePath(), args: ['--hidden'] }); return true; } catch { return false; } });
ipcMain.handle('getStartup', () => { try { return app.getLoginItemSettings({ path: exePath(), args: ['--hidden'] }).openAtLogin; } catch { return false; } });

/* ---------- open a game's launcher ---------- */
ipcMain.handle('openLauncher', async (_e, s) => {
  s = s || {};
  const urls = { epic: 'com.epicgames.launcher://store', steam: 'steam://open/games', ubisoft: 'uplay://', battlenet: 'battlenet://', ea: 'origin2://' };
  if (urls[s.launcher]) return openUrl(urls[s.launcher]);
  if (s.launcher === 'lunar') return runExe(expand(s.lunarPath), []);
  if (s.launcher === 'riot') return runExe(expand(s.riotPath), []);
  if (s.launcher === 'custom') { const f = expand(s.appId); if (fs.existsSync(f)) { shell.showItemInFolder(f); return { ok: true }; } return { ok: false, error: 'program not found' }; }
  return { ok: false, error: 'unknown launcher' };
});

/* ---------- saved data ---------- */
// The Twitch secret is encrypted with Windows' own protection before it is written to disk.
const canCrypt = () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } };
ipcMain.handle('state:load', () => {
  try { const t = fs.readFileSync(STATE(), 'utf8'); const j = JSON.parse(t); const sec = j && j.settings && j.settings.twitchSecret;
    if (typeof sec === 'string' && sec.startsWith('enc:')) { try { j.settings.twitchSecret = canCrypt() ? safeStorage.decryptString(Buffer.from(sec.slice(4), 'base64')) : ''; } catch { j.settings.twitchSecret = ''; } }
    return JSON.stringify(j); } catch { return ''; }
});
ipcMain.handle('state:save', (_e, text) => {
  try { const j = JSON.parse(String(text)); const sec = j && j.settings && j.settings.twitchSecret;
    if (typeof sec === 'string' && sec && canCrypt()) j.settings.twitchSecret = 'enc:' + safeStorage.encryptString(sec).toString('base64');
    const f = STATE(); fs.writeFileSync(f + '.tmp', JSON.stringify(j)); fs.renameSync(f + '.tmp', f); return true; } catch { return false; }
});

/* ---------- launching games ---------- */
const expand = s => String(s || '').trim().replace(/^"|"$/g, '').replace(/%([^%]+)%/g, (m, k) => process.env[k] ?? process.env[k.toUpperCase()] ?? m);
const safeId = s => /^[\w.:\-]{1,120}$/.test(String(s || '').trim());
function splitArgs(s) { return (String(s || '').match(/"[^"]*"|\S+/g) || []).map(a => a.replace(/^"|"$/g, '')); }
function runExe(file, args) {
  return new Promise(resolve => {
    if (!file) return resolve({ ok: false, error: 'no program path set' });
    if (!fs.existsSync(file)) return resolve({ ok: false, error: `couldn't find ${file}. Check the path in Edit or Settings.` });
    if (!/\.(exe|bat|cmd|lnk|url)$/i.test(file)) return shell.openPath(file).then(err => resolve(err ? { ok: false, error: err } : { ok: true }));
    if (/\.(lnk|url)$/i.test(file)) return shell.openPath(file).then(err => resolve(err ? { ok: false, error: err } : { ok: true }));
    try { const c = spawn(file, args, { cwd: path.dirname(file), detached: true, stdio: 'ignore', windowsHide: false }); c.on('error', e => resolve({ ok: false, error: e.message })); c.unref(); setTimeout(() => resolve({ ok: true }), 400); }
    catch (e) { resolve({ ok: false, error: e.message }); }
  });
}
async function openUrl(u) { try { await shell.openExternal(u); return { ok: true }; } catch (e) { return { ok: false, error: 'the launcher for this game does not seem to be installed' }; } }
ipcMain.handle('launch', async (_e, s) => {
  s = s || {}; const id = String(s.appId || '').trim();
  const needId = () => ({ ok: false, error: 'the game ID looks wrong. Tap Edit, or use Scan my PC.' });
  switch (s.launcher) {
    case 'epic': return safeId(id) ? openUrl(`com.epicgames.launcher://apps/${encodeURIComponent(id)}?action=launch&silent=true`) : needId();
    case 'steam': return /^\d+$/.test(id) ? openUrl(`steam://rungameid/${id}`) : needId();
    case 'ubisoft': return /^\d+$/.test(id) ? openUrl(`uplay://launch/${id}/0`) : needId();
    case 'battlenet': return safeId(id) ? openUrl(`battlenet://${encodeURIComponent(id)}`) : needId();
    case 'ea': return safeId(id) ? openUrl(`origin2://game/launch?offerIds=${encodeURIComponent(id)}`) : needId();
    case 'lunar': return runExe(expand(s.lunarPath), []);
    case 'riot': return /^[\w]+$/.test(id) ? runExe(expand(s.riotPath), [`--launch-product=${id}`, '--launch-patchline=live']) : needId();
    case 'custom': return runExe(expand(id), splitArgs(s.args));
    default: return { ok: false, error: 'unknown launcher' };
  }
});

/* ---------- scanning for installed games ---------- */
function regQuery(key) { return new Promise(r => execFile('reg', ['query', key, '/s'], { windowsHide: true, maxBuffer: 4e6 }, (err, out) => r(err ? '' : out))); }
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
async function scanEpic() {
  const dir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests'); const out = [];
  try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.item')) { const j = readJson(path.join(dir, f)); if (j && j.DisplayName && j.AppName && !(j.bIsApplication === false && j.bIsIncompleteInstall)) out.push({ name: j.DisplayName, launcher: 'epic', appId: j.AppName }); } } catch {}
  return out.filter(g => !/unreal engine|launcher/i.test(g.name));
}
async function scanSteam() {
  let root = 'C:\\Program Files (x86)\\Steam'; const reg = await regQuery('HKCU\\Software\\Valve\\Steam');
  const m = reg.match(/SteamPath\s+REG_SZ\s+(.+)/i); if (m) root = m[1].trim().replace(/\//g, '\\');
  const libs = new Set([root]); try { const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8'); for (const x of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(x[1].replace(/\\\\/g, '\\')); } catch {}
  const out = [];
  for (const lib of libs) { const d = path.join(lib, 'steamapps'); let files = []; try { files = fs.readdirSync(d); } catch { continue; }
    for (const f of files) if (/^appmanifest_\d+\.acf$/.test(f)) { try { const t = fs.readFileSync(path.join(d, f), 'utf8'); const id = (t.match(/"appid"\s+"(\d+)"/) || [])[1], name = (t.match(/"name"\s+"([^"]+)"/) || [])[1];
      if (id && name && !/redistributable|steamworks|proton|runtime/i.test(name)) out.push({ name, launcher: 'steam', appId: id }); } catch {} } }
  return out;
}
async function scanUbisoft() {
  const out = [];
  for (const key of ['HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs', 'HKLM\\SOFTWARE\\Ubisoft\\Launcher\\Installs']) {
    const t = await regQuery(key); for (const x of t.matchAll(/Installs\\(\d+)\s*[\r\n]+\s*InstallDir\s+REG_SZ\s+(.+)/gi)) { const dir = x[2].trim().replace(/[\\/]+$/, ''); const name = dir.split(/[\\/]/).pop(); if (name && !out.some(o => o.appId === x[1])) out.push({ name, launcher: 'ubisoft', appId: x[1] }); }
  }
  return out;
}
ipcMain.handle('scan', async (_e, opts) => {
  if (process.platform !== 'win32') return [];
  const [e, s, u] = await Promise.all([scanEpic(), scanSteam(), scanUbisoft()]);
  const found = [...e, ...s, ...u];
  if (fs.existsSync(expand(opts && opts.lunarPath))) found.push({ name: 'Minecraft', launcher: 'lunar', appId: '' });
  return found.sort((a, b) => a.name.localeCompare(b.name));
});

/* ---------- web data for streamer pages ---------- */
const ALLOWED = new Set(['decapi.me', 'www.youtube.com', 'www.twitch.tv', 'api.steampowered.com', 'store.steampowered.com', 'news.google.com', 'itunes.apple.com']);
ipcMain.handle('fetchText', async (_e, url) => {
  const u = new URL(url); if (u.protocol !== 'https:' || !ALLOWED.has(u.hostname)) throw new Error('blocked');
  const r = await net.fetch(u.toString(), { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!r.ok) throw new Error('HTTP ' + r.status); return (await r.text()).slice(0, 3e6);
});
let tok = { key: '', value: '', until: 0 };
async function appToken(id, secret) {
  if (tok.key !== id + secret || Date.now() > tok.until) {
    const r = await net.fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'client_credentials' }).toString() });
    const j = await r.json(); if (!j.access_token) throw new Error('Twitch keys were not accepted');
    tok = { key: id + secret, value: j.access_token, until: Date.now() + (j.expires_in - 120) * 1000 };
  }
  return tok.value;
}

/* ---------- Connect Twitch (Device Code Flow: the user signs in on twitch.tv, no secret needed) ---------- */
// Tokens are kept in their own file, encrypted with Windows' protection when it is available.
const SCOPES = 'user:read:follows';
function readAuth() {
  try { const t = fs.readFileSync(AUTH(), 'utf8');
    const raw = t.startsWith('enc:') ? (canCrypt() ? safeStorage.decryptString(Buffer.from(t.slice(4), 'base64')) : '') : t;
    const j = JSON.parse(raw); return j && j.access ? j : null; } catch { return null; }
}
function writeAuth(a) {
  try { if (!a) { fs.rmSync(AUTH(), { force: true }); return; }
    const raw = JSON.stringify(a); fs.writeFileSync(AUTH(), canCrypt() ? 'enc:' + safeStorage.encryptString(raw).toString('base64') : raw); } catch {}
}
let device = null;
const form = o => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
const twCid = c => /^[a-z0-9]{20,40}$/i.test(String(c || '')) ? String(c) : BUILTIN_TWITCH_ID;
ipcMain.handle('builtins', () => ({ twitch: !!BUILTIN_TWITCH_ID, discordId: BUILTIN_DISCORD_ID }));
ipcMain.handle('twitch:deviceStart', async (_e, opts) => {
  const cid = twCid(opts && opts.clientId);
  if (!cid) return { ok: false, error: 'no Twitch app is built in yet' };
  try {
    const r = await net.fetch('https://id.twitch.tv/oauth2/device', form({ client_id: cid, scopes: SCOPES }));
    const j = await r.json();
    if (!j.device_code) return { ok: false, error: /client/i.test(j.message || '') ? 'Twitch did not accept the app. Its client type has to be Public.' : (j.message || 'Twitch did not answer') };
    device = { cid, code: j.device_code, until: Date.now() + (j.expires_in || 1800) * 1000, every: Math.max(5, j.interval || 5), uri: j.verification_uri };
    if (/^https:\/\/(www\.)?twitch\.tv\//.test(j.verification_uri)) shell.openExternal(j.verification_uri);
    return { ok: true, userCode: j.user_code, uri: j.verification_uri, every: device.every };
  } catch (e) { return { ok: false, error: "couldn't reach Twitch" }; }
});
ipcMain.handle('twitch:openActivate', () => { if (device && /^https:\/\/(www\.)?twitch\.tv\//.test(device.uri)) shell.openExternal(device.uri); return true; });
async function whoAmI(a) {
  const r = await net.fetch('https://api.twitch.tv/helix/users', { headers: { 'Client-Id': a.cid, Authorization: 'Bearer ' + a.access } });
  const j = await r.json(); const u = j && j.data && j.data[0]; if (u) { a.uid = u.id; a.login = u.login; a.name = u.display_name; a.pic = u.profile_image_url; }
  return a;
}
ipcMain.handle('twitch:devicePoll', async () => {
  if (!device) return { ok: false, error: 'start again' };
  if (Date.now() > device.until) { device = null; return { ok: false, error: 'the code ran out, start again' }; }
  try {
    const r = await net.fetch('https://id.twitch.tv/oauth2/token', form({ client_id: device.cid, scopes: SCOPES, device_code: device.code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }));
    const j = await r.json();
    if (j.access_token) {
      const a = await whoAmI({ cid: device.cid, access: j.access_token, refresh: j.refresh_token || '', until: Date.now() + ((j.expires_in || 3600) - 120) * 1000 });
      writeAuth(a); device = null; return { ok: true, login: a.login, name: a.name };
    }
    const m = String(j.message || '');
    if (/pending/i.test(m)) return { ok: false, pending: true };
    if (/slow/i.test(m)) { device.every += 5; return { ok: false, pending: true }; }
    if (/denied/i.test(m)) { device = null; return { ok: false, error: 'you said no on Twitch' }; }
    device = null; return { ok: false, error: m || 'Twitch did not finish signing in' };
  } catch (e) { return { ok: false, pending: true }; }
});
ipcMain.handle('twitch:status', () => { const a = readAuth(); return a ? { connected: true, login: a.login || '', name: a.name || a.login || '', pic: a.pic || '' } : { connected: false }; });
ipcMain.handle('twitch:logout', async () => {
  const a = readAuth(); writeAuth(null);
  if (a) { try { await net.fetch('https://id.twitch.tv/oauth2/revoke', form({ client_id: a.cid, token: a.access })); } catch {} }
  return true;
});
async function userToken(force) {
  const a = readAuth(); if (!a) return null;
  if (!force && Date.now() < a.until) return a;
  if (!a.refresh) return null;
  try {
    const r = await net.fetch('https://id.twitch.tv/oauth2/token', form({ client_id: a.cid, grant_type: 'refresh_token', refresh_token: a.refresh }));
    const j = await r.json(); if (!j.access_token) { writeAuth(null); return null; }
    a.access = j.access_token; a.refresh = j.refresh_token || a.refresh; a.until = Date.now() + ((j.expires_in || 3600) - 120) * 1000; writeAuth(a); return a;
  } catch { return a; }
}
ipcMain.handle('twitch', async (_e, { path: p, params, id, secret }) => {
  if (!/^(users|streams|search\/channels|games|channels\/followed)$/.test(p)) throw new Error('bad request');
  const qs = new URLSearchParams();
  let a = await userToken(false), cid, bearer;
  for (const [k, v] of Object.entries(params || {})) qs.append(k, k === 'user_id' && v === 'me' ? (a && a.uid || '') : String(v));
  if (a) { cid = a.cid; bearer = a.access; }
  else if (id && secret && p !== 'channels/followed') { cid = id; bearer = await appToken(id, secret); }
  else throw new Error('not connected');
  let r = await net.fetch(`https://api.twitch.tv/helix/${p}?${qs}`, { headers: { 'Client-Id': cid, Authorization: 'Bearer ' + bearer } });
  if (r.status === 401 && a) { a = await userToken(true); if (a) r = await net.fetch(`https://api.twitch.tv/helix/${p}?${qs}`, { headers: { 'Client-Id': a.cid, Authorization: 'Bearer ' + a.access } }); }
  return r.json();
});

/* ---------- official game art from IGDB (optional: needs a Confidential Twitch app's ID and secret) ---------- */
ipcMain.handle('igdbArt', async (_e, { name, id, secret }) => {
  if (!name || !id || !secret) return null;
  const t = await appToken(id, secret);
  const q = `search "${String(name).replace(/["\\]/g, '').slice(0, 60)}"; fields name,cover.image_id,artworks.image_id,screenshots.image_id; limit 6;`;
  const r = await net.fetch('https://api.igdb.com/v4/games', { method: 'POST', headers: { 'Client-ID': id, Authorization: 'Bearer ' + t, 'Content-Type': 'text/plain' }, body: q });
  const list = await r.json(); if (!Array.isArray(list) || !list.length) return null;
  const g = list.find(x => String(x.name).toLowerCase() === String(name).toLowerCase()) || list[0];
  const img = (o, size) => o && /^[\w]+$/.test(o.image_id) ? `https://images.igdb.com/igdb/image/upload/${size}/${o.image_id}.jpg` : '';
  const hero = img((g.artworks || [])[0], 't_1080p') || img((g.screenshots || [])[0], 't_1080p') || img(g.cover, 't_1080p');
  return hero ? { hero, cover: img((g.artworks || [])[0], 't_720p') || img(g.cover, 't_720p') || hero } : null;
});

/* ---------- AZZARO accounts (Firebase, free Spark plan) ----------
   Uses Firebase's web APIs directly: Authentication for sign-in, Firestore for profiles and friends,
   Realtime Database for online status. The config values are public IDs, not secrets. No Analytics. */
const FB = { apiKey: 'AIzaSyC_PtbQVaB94Y7Uj9j9y6RdXohGxQ2aRvY', project: 'azzaro-launcher', rtdb: 'https://azzaro-launcher-default-rtdb.firebaseio.com' };
const FBA = () => path.join(app.getPath('userData'), 'azzaro-account.json');
const FS = `https://firestore.googleapis.com/v1/projects/${FB.project}/databases/(default)/documents`;
function fbRead() { try { const t = fs.readFileSync(FBA(), 'utf8'); const raw = t.startsWith('enc:') ? (canCrypt() ? safeStorage.decryptString(Buffer.from(t.slice(4), 'base64')) : '') : t; const j = JSON.parse(raw); return j && j.refresh ? j : null; } catch { return null; } }
function fbWrite(a) { try { if (!a) { fs.rmSync(FBA(), { force: true }); return; } const raw = JSON.stringify(a); fs.writeFileSync(FBA(), canCrypt() ? 'enc:' + safeStorage.encryptString(raw).toString('base64') : raw); } catch {} }
const FB_ERR = {
  EMAIL_EXISTS: 'that email already has an AZZARO account, so sign in instead',
  EMAIL_NOT_FOUND: 'no account uses that email', INVALID_PASSWORD: 'that password is wrong', INVALID_LOGIN_CREDENTIALS: 'the email or password is wrong',
  INVALID_EMAIL: "that email doesn't look right", MISSING_PASSWORD: 'type a password', USER_DISABLED: 'that account is turned off',
  TOO_MANY_ATTEMPTS_TRY_LATER: 'too many tries, wait a few minutes',
  OPERATION_NOT_ALLOWED: 'email sign-in is off. In the Firebase console, open Authentication, Sign-in method, and turn on Email/Password',
  CONFIGURATION_NOT_FOUND: 'Authentication is not set up. In the Firebase console, open Authentication and click Get started'
};
function fbErr(j, fallback) {
  const m = String((j && j.error && j.error.message) || '');
  if (/^WEAK_PASSWORD/.test(m)) return 'use a password of at least 6 characters';
  const key = Object.keys(FB_ERR).find(k => m.startsWith(k)); return key ? FB_ERR[key] : (m || fallback);
}
async function fbJson(url, opt) { const r = await net.fetch(url, opt); let j = null; try { j = await r.json(); } catch {} return { ok: r.ok, status: r.status, j }; }
let fbTok = { id: '', until: 0 };
async function fbToken() {
  const a = fbRead(); if (!a) return null;
  if (fbTok.id && Date.now() < fbTok.until && fbTok.uid === a.uid) return { ...a, id: fbTok.id };
  const r = await fbJson(`https://securetoken.googleapis.com/v1/token?key=${FB.apiKey}`, form({ grant_type: 'refresh_token', refresh_token: a.refresh }));
  if (!r.ok || !r.j || !r.j.id_token) { if (r.status === 400) fbWrite(null); return null; }
  fbTok = { id: r.j.id_token, uid: r.j.user_id, until: Date.now() + (Number(r.j.expires_in || 3600) - 120) * 1000 };
  if (r.j.refresh_token && r.j.refresh_token !== a.refresh) { a.refresh = r.j.refresh_token; fbWrite(a); }
  return { ...a, id: fbTok.id };
}
// Firestore values <-> plain objects
const toFs = v => typeof v === 'string' ? { stringValue: v } : typeof v === 'number' ? { integerValue: String(Math.round(v)) } : typeof v === 'boolean' ? { booleanValue: v } : v && typeof v === 'object' ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toFs(x)])) } } : { nullValue: null };
const fromFs = v => !v ? null : 'stringValue' in v ? v.stringValue : 'integerValue' in v ? Number(v.integerValue) : 'booleanValue' in v ? v.booleanValue : 'timestampValue' in v ? v.timestampValue : 'mapValue' in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, fromFs(x)])) : null;
const docToUser = d => { if (!d || !d.name) return null; const f = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fromFs(v)])); return { uid: d.name.split('/').pop(), name: f.name || '', status: f.status || '', fav: f.fav || '', code: f.code || '', av: f.av || {} }; };
const fsErr = r => r.status === 403 ? 'Firestore said no. In the Firebase console, open Firestore Database, Rules, paste the rules from ONLINE-PLAN.md and click Publish'
  : r.status === 404 && /database/i.test(JSON.stringify(r.j || '')) ? 'Firestore is not created yet. In the Firebase console, open Firestore Database and click Create database'
  : (r.j && r.j.error && r.j.error.message) || ('error ' + r.status);
const authH = t => ({ Authorization: 'Bearer ' + t.id, 'Content-Type': 'application/json' });
const cleanStr = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);
function cleanProfile(p) {
  const av = {}; for (const [k, v] of Object.entries((p && p.av) || {}).slice(0, 20)) if (/^\w{1,12}$/.test(k)) av[k] = cleanStr(v, 16);
  const name = cleanStr(p && p.name, 24) || 'Player';
  return { name, nameLower: name.toLowerCase(), status: cleanStr(p && p.status, 60), fav: cleanStr(p && p.fav, 40), code: cleanStr(p && p.code, 12), av };
}
async function fbSaveProfile(t, p) {
  const r = await fbJson(`${FS}/users/${t.uid}`, { method: 'PATCH', headers: authH(t), body: JSON.stringify({ fields: toFs(cleanProfile(p)).mapValue.fields }) });
  return r.ok ? { ok: true } : { ok: false, error: fsErr(r) };
}
async function fbSign(kind, { email, password, profile }) {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:${kind === 'up' ? 'signUp' : 'signInWithPassword'}?key=${FB.apiKey}`;
  let r; try { r = await fbJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: cleanStr(email, 120), password: String(password || '').slice(0, 128), returnSecureToken: true }) }); }
  catch { return { ok: false, error: "couldn't reach AZZARO accounts. Check your internet" }; }
  if (!r.ok || !r.j || !r.j.idToken) return { ok: false, error: fbErr(r.j, 'sign-in failed') };
  const a = { uid: r.j.localId, email: r.j.email, refresh: r.j.refreshToken }; fbWrite(a);
  fbTok = { id: r.j.idToken, uid: a.uid, until: Date.now() + (Number(r.j.expiresIn || 3600) - 120) * 1000 };
  const t = { ...a, id: r.j.idToken };
  let me = null;
  if (kind === 'up') { const s = await fbSaveProfile(t, profile); if (!s.ok) return { ok: true, uid: a.uid, email: a.email, warn: s.error }; }
  else { const g = await fbJson(`${FS}/users/${a.uid}`, { headers: authH(t) }); me = g.ok ? docToUser(g.j) : null; if (!me && profile) await fbSaveProfile(t, profile); }
  return { ok: true, uid: a.uid, email: a.email, me };
}
ipcMain.handle('fb:signUp', (_e, o) => fbSign('up', o || {}));
ipcMain.handle('fb:signIn', (_e, o) => fbSign('in', o || {}));
ipcMain.handle('fb:status', async () => { const a = fbRead(); return a ? { signedIn: true, uid: a.uid, email: a.email } : { signedIn: false }; });
ipcMain.handle('fb:signOut', async () => { await fbPresence({ state: 'offline' }).catch(() => {}); fbWrite(null); fbTok = { id: '', until: 0 }; return true; });
ipcMain.handle('fb:reset', async (_e, email) => {
  const r = await fbJson(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${FB.apiKey}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestType: 'PASSWORD_RESET', email: cleanStr(email, 120) }) }).catch(() => ({ ok: false }));
  return r.ok ? { ok: true } : { ok: false, error: fbErr(r.j, "couldn't send the email") };
});
ipcMain.handle('fb:saveProfile', async (_e, p) => { const t = await fbToken(); if (!t) return { ok: false, error: 'not signed in' }; return fbSaveProfile(t, p); });
ipcMain.handle('fb:search', async (_e, q) => {
  const t = await fbToken(); if (!t) return { ok: false, error: 'not signed in' };
  const n = cleanStr(q, 24).toLowerCase(); if (n.length < 2) return { ok: true, users: [] };
  const body = { structuredQuery: { from: [{ collectionId: 'users' }], where: { compositeFilter: { op: 'AND', filters: [
    { fieldFilter: { field: { fieldPath: 'nameLower' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: n } } },
    { fieldFilter: { field: { fieldPath: 'nameLower' }, op: 'LESS_THAN', value: { stringValue: n + '\uf8ff' } } }] } },
    orderBy: [{ field: { fieldPath: 'nameLower' } }], limit: 12 } };
  const r = await fbJson(`${FS}:runQuery`, { method: 'POST', headers: authH(t), body: JSON.stringify(body) });
  if (!r.ok) return { ok: false, error: fsErr(r) };
  return { ok: true, users: (r.j || []).map(x => docToUser(x.document)).filter(u => u && u.uid !== t.uid) };
});
ipcMain.handle('fb:friends', async () => {
  const t = await fbToken(); if (!t) return { ok: false, error: 'not signed in' };
  const r = await fbJson(`${FS}/users/${t.uid}/friends?pageSize=200`, { headers: authH(t) });
  if (!r.ok) return { ok: false, error: fsErr(r) };
  const ids = ((r.j && r.j.documents) || []).map(d => d.name.split('/').pop()).filter(id => /^[\w-]{6,64}$/.test(id));
  if (!ids.length) return { ok: true, users: [] };
  const b = await fbJson(`${FS}:batchGet`, { method: 'POST', headers: authH(t), body: JSON.stringify({ documents: ids.map(id => `projects/${FB.project}/databases/(default)/documents/users/${id}`) }) });
  if (!b.ok) return { ok: false, error: fsErr(b) };
  return { ok: true, users: (b.j || []).map(x => docToUser(x.found)).filter(Boolean) };
});
ipcMain.handle('fb:addFriend', async (_e, uid) => {
  const t = await fbToken(); if (!t) return { ok: false, error: 'not signed in' }; if (!/^[\w-]{6,64}$/.test(String(uid)) || uid === t.uid) return { ok: false, error: 'bad friend' };
  const r = await fbJson(`${FS}/users/${t.uid}/friends/${uid}`, { method: 'PATCH', headers: authH(t), body: JSON.stringify({ fields: { at: { timestampValue: new Date().toISOString() } } }) });
  return r.ok ? { ok: true } : { ok: false, error: fsErr(r) };
});
ipcMain.handle('fb:removeFriend', async (_e, uid) => {
  const t = await fbToken(); if (!t) return { ok: false, error: 'not signed in' }; if (!/^[\w-]{6,64}$/.test(String(uid))) return { ok: false };
  const r = await fbJson(`${FS}/users/${t.uid}/friends/${uid}`, { method: 'DELETE', headers: authH(t) });
  return r.ok ? { ok: true } : { ok: false, error: fsErr(r) };
});
// Online status: a tiny write about once a minute (every 2 minutes while you play). Friends count you as
// online if your last write is under 3 minutes old.
async function fbPresence({ state, game }) {
  const t = await fbToken(); if (!t) return { ok: false, error: 'not signed in' };
  const r = await fbJson(`${FB.rtdb}/status/${t.uid}.json?auth=${encodeURIComponent(t.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: state === 'offline' ? 'offline' : 'online', game: cleanStr(game, 60), at: { '.sv': 'timestamp' } }) });
  return r.ok ? { ok: true } : { ok: false, error: r.status === 401 || r.status === 403 ? 'Realtime Database said no. In the Firebase console, open Realtime Database, Rules, paste the rules from ONLINE-PLAN.md and click Publish' : r.status === 404 ? 'Realtime Database is not created yet' : 'error ' + r.status };
}
ipcMain.handle('fb:presence', (_e, o) => fbPresence(o || {}).catch(() => ({ ok: false, error: 'offline' })));
ipcMain.handle('fb:friendStatus', async (_e, uids) => {
  const t = await fbToken(); if (!t) return {};
  const out = {}; const list = (uids || []).filter(u => /^[\w-]{6,64}$/.test(String(u))).slice(0, 60);
  await Promise.all(list.map(async u => { try { const r = await fbJson(`${FB.rtdb}/status/${u}.json?auth=${encodeURIComponent(t.id)}`); if (r.ok && r.j) out[u] = { state: r.j.state === 'online' ? 'online' : 'offline', game: cleanStr(r.j.game, 60), at: Number(r.j.at) || 0 }; } catch {} }));
  return { now: Date.now(), status: out };
});
let fbQuitDone = false;
app.on('before-quit', e => { if (fbQuitDone || !fbRead()) return; e.preventDefault(); fbQuitDone = true; Promise.race([fbPresence({ state: 'offline' }), new Promise(r => setTimeout(r, 1500))]).finally(() => app.quit()); });


/* ---------- 4.3: FPS while you play ----------
   While a game runs, every AZZARO process drops to below-normal priority so Windows gives the game the CPU first. */
let perfOn = false, perfLevel = 'normal', renderOn = false;
// low: below normal while AZZARO isn't focused, so your game gets the PC first. high: above normal while you're using AZZARO, so it doesn't lag with a launcher open.
function setPerf(level) {
  if (level === true) level = 'low'; if (level === false) level = 'normal'; if (!['low', 'normal', 'high'].includes(level)) level = 'normal';
  perfOn = level === 'low'; if (level === perfLevel) return; perfLevel = level;
  const P = os.constants.priority, pr = level === 'low' ? P.PRIORITY_BELOW_NORMAL : level === 'high' ? P.PRIORITY_ABOVE_NORMAL : P.PRIORITY_NORMAL;
  try { for (const m of app.getAppMetrics()) { try { os.setPriority(m.pid, pr); } catch {} } } catch {}
  try { win && win.webContents.setBackgroundThrottling(!renderOn); } catch {}
}
ipcMain.handle('perfMode', (_e, on) => { setPerf(on); return true; });
ipcMain.handle('renderMode', (_e, on) => { renderOn = !!on; try { win && win.webContents.setBackgroundThrottling(!on); } catch {} return true; });

/* ---------- 4.3: songs, saving clips and montages ---------- */
const AUDIO = /\.(mp3|wav|m4a|aac|ogg|oga|flac|opus|weba)$/i;
const SONGS = () => path.join(app.getPath('userData'), 'songs');
const OUTDIR = sub => { const d = path.join(app.getPath('videos'), 'AZZARO', sub); fs.mkdirSync(d, { recursive: true }); return d; };
const safeName = (s, fb) => (String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || fb);
const uniq = (dir, base, ext) => { let p = path.join(dir, base + ext), i = 2; while (fs.existsSync(p)) p = path.join(dir, `${base} (${i++})${ext}`); return p; };
const isMediaFile = p => typeof p === 'string' && MEDIA_EXT.test(p) && fs.existsSync(p) && fs.statSync(p).isFile();
function importSongs(paths) {
  fs.mkdirSync(SONGS(), { recursive: true });
  const out = [];
  for (const p of paths || []) {
    if (typeof p !== 'string' || !AUDIO.test(p) || !fs.existsSync(p)) continue;
    try { const st = fs.statSync(p); if (!st.isFile() || st.size > 80e6) continue;
      const id = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const dest = path.join(SONGS(), id + path.extname(p).toLowerCase()); fs.copyFileSync(p, dest);
      out.push({ id, name: safeName(path.basename(p, path.extname(p)), 'Song'), path: dest }); } catch {}
  }
  return out;
}
ipcMain.handle('pickSongs', async () => { const r = await dialog.showOpenDialog(win, { title: 'Add songs to your AZZARO library', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'] }] }); return r.canceled ? [] : importSongs(r.filePaths); });
ipcMain.handle('importSongs', (_e, paths) => importSongs(paths));
ipcMain.handle('removeSong', (_e, p) => { try { const f = path.resolve(String(p)); if (f.startsWith(SONGS() + path.sep)) fs.rmSync(f, { force: true }); } catch {} return true; });
ipcMain.handle('saveClipCopy', async (_e, src, name) => {
  if (!isMediaFile(src)) return { ok: false, error: 'the clip file is missing' };
  const ext = path.extname(src);
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: 'Save a copy of this clip', defaultPath: path.join(app.getPath('downloads'), safeName(name, 'clip') + ext), filters: [{ name: 'Video', extensions: [ext.slice(1)] }] });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try { await fs.promises.copyFile(src, filePath); return { ok: true, path: filePath }; } catch (e) { return { ok: false, error: 'it could not be saved there' }; }
});
ipcMain.handle('saveMontage', async (_e, buf, name, ext) => {
  try { const e = ext === 'mp4' ? '.mp4' : '.webm'; const p = uniq(OUTDIR('Montages'), safeName(name, 'AZZARO montage'), e);
    await fs.promises.writeFile(p, Buffer.from(buf)); return { ok: true, path: p, name: path.basename(p) }; } catch { return { ok: false, error: 'it could not be saved' }; }
});
ipcMain.handle('showInFolder', (_e, p) => { if (isMediaFile(p)) shell.showItemInFolder(p); return true; });
ipcMain.handle('fileInfo', (_e, p) => { try { const st = fs.statSync(String(p)); return { size: st.size, mtime: st.mtimeMs }; } catch { return null; } });
ipcMain.handle('readClip', async (_e, p) => { if (!isMediaFile(p)) return null; const st = fs.statSync(p); if (st.size > 30e6) return null; return new Uint8Array(await fs.promises.readFile(p)); });

/* ---------- 4.3: send a clip to a friend ----------
   The clip is stored in your Realtime Database in pieces, the friend's AZZARO downloads it into
   Videos\AZZARO\From friends and deletes it from the database. Clips up to 25 MB; bigger ones are
   shrunk on your PC first. */
const SHARE_MAX = 25 * 1024 * 1024, PIECE = 3 * 1024 * 1024;
const rtdb = (t, p) => `${FB.rtdb}/${p}.json?auth=${encodeURIComponent(t.id)}`;
const rtErr = r => r.status === 401 || r.status === 403 ? 'the database said no. In the Firebase console, open Realtime Database, Rules, paste the new rules from ONLINE-PLAN.md and click Publish' : r.status === 404 ? 'Realtime Database is not created yet' : 'error ' + r.status;
ipcMain.handle('fb:shareClip', async (_e, o) => {
  const t = await fbToken(); if (!t) return { ok: false, error: 'sign in to AZZARO first' };
  const to = String(o && o.to || ''); if (!/^[\w-]{6,64}$/.test(to) || to === t.uid) return { ok: false, error: 'pick a friend' };
  let buf;
  if (o.bytes) buf = Buffer.from(o.bytes); else if (isMediaFile(o.path)) { if (fs.statSync(o.path).size > SHARE_MAX) return { ok: false, error: 'too big', tooBig: true }; buf = await fs.promises.readFile(o.path); }
  else return { ok: false, error: 'the clip file is missing' };
  if (buf.length > SHARE_MAX) return { ok: false, error: 'too big', tooBig: true };
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const n = Math.ceil(buf.length / PIECE), ext = /^(mp4|webm|mov|m4v|mkv)$/.test(o.ext) ? o.ext : 'mp4';
  const meta = { from: t.uid, to, n, size: buf.length, ext, name: cleanStr(o.name, 60) || 'Clip', fromName: cleanStr(o.fromName, 24), game: cleanStr(o.game, 40), at: { '.sv': 'timestamp' } };
  let r = await fbJson(rtdb(t, `clips/${id}`), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) });
  if (!r.ok) return { ok: false, error: rtErr(r) };
  for (let i = 0; i < n; i++) {
    r = await fbJson(rtdb(t, `clips/${id}/c/${i}`), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buf.subarray(i * PIECE, (i + 1) * PIECE).toString('base64')) });
    if (!r.ok) { await fbJson(rtdb(t, `clips/${id}`), { method: 'DELETE' }).catch(() => {}); return { ok: false, error: rtErr(r) }; }
    win && win.webContents.send('share-progress', { id, done: i + 1, n });
  }
  r = await fbJson(rtdb(t, `inbox/${to}/${id}`), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: t.uid, fromName: meta.fromName, name: meta.name, game: meta.game, size: buf.length, at: { '.sv': 'timestamp' } }) });
  if (!r.ok) { await fbJson(rtdb(t, `clips/${id}`), { method: 'DELETE' }).catch(() => {}); return { ok: false, error: rtErr(r) }; }
  return { ok: true, id };
});
ipcMain.handle('fb:inbox', async () => {
  const t = await fbToken(); if (!t) return { ok: false, items: [] };
  const r = await fbJson(rtdb(t, `inbox/${t.uid}`)); if (!r.ok) return { ok: false, error: rtErr(r), items: [] };
  return { ok: true, items: Object.entries(r.j || {}).filter(([id]) => /^[\w-]{6,40}$/.test(id)).map(([id, v]) => ({ id, from: cleanStr(v.from, 64), fromName: cleanStr(v.fromName, 24), name: cleanStr(v.name, 60), game: cleanStr(v.game, 40), size: Number(v.size) || 0, at: Number(v.at) || 0 })) };
});
ipcMain.handle('fb:takeShare', async (_e, id, keep) => {
  const t = await fbToken(); if (!t || !/^[\w-]{6,40}$/.test(String(id))) return { ok: false, error: 'not signed in' };
  const done = async () => { await fbJson(rtdb(t, `inbox/${t.uid}/${id}`), { method: 'DELETE' }).catch(() => {}); await fbJson(rtdb(t, `clips/${id}`), { method: 'DELETE' }).catch(() => {}); };
  if (!keep) { await done(); return { ok: true }; }
  const m = await fbJson(rtdb(t, `clips/${id}`) + '&shallow=true'); 
  const meta = await fbJson(rtdb(t, `clips/${id}`).replace('.json?', '/n.json?'));
  const ext = await fbJson(rtdb(t, `clips/${id}`).replace('.json?', '/ext.json?'));
  const name = await fbJson(rtdb(t, `clips/${id}`).replace('.json?', '/name.json?'));
  const from = await fbJson(rtdb(t, `clips/${id}`).replace('.json?', '/fromName.json?'));
  if (!m.ok || !meta.ok || !(meta.j > 0)) { await done(); return { ok: false, error: 'that clip is gone' }; }
  const parts = [];
  for (let i = 0; i < meta.j; i++) { const r = await fbJson(rtdb(t, `clips/${id}/c/${i}`)); if (!r.ok || typeof r.j !== 'string') return { ok: false, error: 'the download stopped, try again' }; parts.push(Buffer.from(r.j, 'base64')); }
  const e = /^(mp4|webm|mov|m4v|mkv)$/.test(ext.j) ? '.' + ext.j : '.mp4';
  const p = uniq(OUTDIR('From friends'), safeName((from.j ? from.j + ' - ' : '') + (name.j || 'Clip'), 'Clip from a friend'), e);
  await fs.promises.writeFile(p, Buffer.concat(parts)); await done();
  return { ok: true, path: p, name: path.basename(p, e) };
});

/* ---------- files ---------- */
ipcMain.handle('saveFile', async (_e, text, name) => {
  const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath: name || 'azzaro.json', filters: [{ name: 'AZZARO setup', extensions: ['json'] }] });
  if (canceled || !filePath) return false; fs.writeFileSync(filePath, String(text), 'utf8'); return true;
});
ipcMain.handle('pickFolder', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose your clips folder' }); return r.canceled ? '' : r.filePaths[0]; });
ipcMain.handle('pickExe', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe', 'lnk', 'url', 'bat'] }] }); return r.canceled ? '' : r.filePaths[0]; });
ipcMain.handle('listClips', async (_e, dir) => {
  const out = []; const walk = (d, depth) => { let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const f of list) { const p = path.join(d, f.name); if (f.isDirectory() && depth < 4) walk(p, depth + 1); else if (/\.(mp4|webm|mov|m4v|mkv)$/i.test(f.name)) { try { out.push({ name: f.name, path: p, folder: path.basename(d), mtime: fs.statSync(p).mtimeMs }); } catch {} } } };
  walk(String(dir || ''), 0); return out.sort((a, b) => b.mtime - a.mtime).slice(0, 300);
});
