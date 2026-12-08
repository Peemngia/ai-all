// Desktop client: starts the bundled server (or connects to a remote one) and shows the same web UI.
const { app, BrowserWindow, shell, dialog } = require('electron');
const path = require('path'), fs = require('fs');
const REMOTE = process.env.APP_URL || null;
let srv = null, win = null;

function fatal(title, err) {
  dialog.showErrorBox(title, String((err && err.stack) || err));
  app.exit(1);
}

async function start() {
  let url = REMOTE, first = null;
  if (!REMOTE) {
    try { require('node:sqlite'); }
    catch { return fatal('Free AI Platform', 'This build of Electron has no built-in node:sqlite (needs Electron 35+ / Node 22.5+).'); }
    process.env.DATA_DIR = path.join(app.getPath('userData'), 'data');
    const { createApp } = require('../server/app');
    srv = createApp({ dataDir: process.env.DATA_DIR });
    url = `http://127.0.0.1:${await srv.start(0)}`; // port 0 = any free port, so it never clashes with another program
    first = srv.firstRun;
  }
  win = new BrowserWindow({ width: 1280, height: 860, backgroundColor: '#F5F4F0', title: 'Free AI Platform', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (!u.startsWith(url)) shell.openExternal(u); return { action: u.startsWith(url) ? 'allow' : 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(url)) { e.preventDefault(); shell.openExternal(u); } });
  win.webContents.session.setPermissionRequestHandler((_, perm, cb) => cb(perm === 'media')); // camera for QR scanning only
  await win.loadURL(url);
  if (first) { // the random first-run admin password is otherwise only printed to a console that a packaged app does not have
    const note = path.join(process.env.DATA_DIR, 'FIRST-RUN-ADMIN.txt');
    try { fs.writeFileSync(note, `email: ${first.email}\npassword: ${first.password}\n`, { mode: 0o600 }); } catch { /* best effort */ }
    dialog.showMessageBox(win, { type: 'info', title: 'First run', message: 'Admin account created', detail: `Email: ${first.email}\nPassword: ${first.password}\n\nSaved to:\n${note}\nChange the password, then delete that file.` });
  }
}

if (!app.requestSingleInstanceLock()) app.quit(); // a second copy would fight over the same database
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(start).catch(e => fatal('Free AI Platform failed to start', e));
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { try { if (srv) { srv.stop(); srv = null; } } catch { /* already closed */ } });
}
