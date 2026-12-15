'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

// --------------------------------------------------------------------------- //
// Constants
// --------------------------------------------------------------------------- //
const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.js');
const ASSETS_DIR = path.join(ROOT, 'assets');
const IMAGES_DIR = path.join(ROOT, 'src', 'images'); // background images
const TRAY_ICON = path.join(ASSETS_DIR, 'tray.ico');
const STATE_PATH = path.join(app.getPath('userData'), 'state.json');

// Horizontal card shaped like an ID card (85.6mm x 54mm -> 428 x 270, ratio 1.585).
const CARD_W = 428;
const CARD_H = 270;
const SHADOW_PAD = 22; // transparent margin that lets the CSS shadow breathe
const WIN_W = CARD_W + SHADOW_PAD * 2;
const WIN_H = CARD_H + SHADOW_PAD * 2;

const DEFAULT_INTERVAL = 10000; // auto-rotate only when there are 2+ cards

// --------------------------------------------------------------------------- //
// App state
// --------------------------------------------------------------------------- //
let win = null;
let tray = null;
let quitting = false;
let current = { cards: [], interval: DEFAULT_INTERVAL, error: null };
let reloadTimer = null;
let saveTimer = null;
let dragState = null;

// --------------------------------------------------------------------------- //
// Desktop layer (embedded into the desktop)
// --------------------------------------------------------------------------- //
// The card is reparented (SetParent) into the desktop window (Program Manager),
// so it behaves like a part of the desktop itself: always below normal windows
// such as VS Code or a browser, always present with "Show desktop" (Win+D), and
// reliably clickable/draggable whenever the desktop is visible.
//
// As a child window Chromium's per-pixel transparency degrades to opaque black,
// so the window is made layered with pure black as a colour key: the transparent
// margin around the card shows the wallpaper again and the rounded card stays.
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOOWNERZORDER = 0x0200;
const SWP_NOSENDCHANGING = 0x0400;
const TOP_FLAGS = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOSENDCHANGING;
const HWND_TOP = 0;

const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CHILD = 0x40000000;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_NOREDIRECTIONBITMAP = 0x00200000;
const LWA_COLORKEY = 0x00000001;
const COLOR_KEY_BLACK = 0x000000;

let nativeApi = null;
try {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const SetWindowPos = user32.func(
    'bool __stdcall SetWindowPos(uintptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)',
  );
  const SetParent = user32.func('uintptr_t __stdcall SetParent(uintptr_t hWndChild, uintptr_t hWndNewParent)');
  const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)');
  const SetWindowLongPtrW = user32.func('intptr_t __stdcall SetWindowLongPtrW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)');
  const SetLayeredWindowAttributes = user32.func(
    'bool __stdcall SetLayeredWindowAttributes(uintptr_t hWnd, uint32_t crKey, uint8_t bAlpha, uint32_t dwFlags)',
  );
  const FindWindowW = user32.func('uintptr_t __stdcall FindWindowW(str16 lpClassName, str16 lpWindowName)');

  nativeApi = {
    desktopWindow() {
      return Number(FindWindowW('Progman', null)) || 0;
    },
    embedChild(hwnd, parent) {
      const style = Number(GetWindowLongPtrW(hwnd, GWL_STYLE));
      SetWindowLongPtrW(hwnd, GWL_STYLE, style | WS_CHILD);

      const exStyle = Number(GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
      SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (exStyle | WS_EX_LAYERED) & ~WS_EX_NOREDIRECTIONBITMAP);
      SetParent(hwnd, parent);
      SetLayeredWindowAttributes(hwnd, COLOR_KEY_BLACK, 0, LWA_COLORKEY);
    },
    raiseToTop(hwnd) {
      SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, TOP_FLAGS);
    },
  };
} catch (err) {
  console.warn('[window-card] koffi 不可用，无法把卡片嵌入桌面层:', err.message);
}

let embedded = false;
let recreateTimer = null;

function windowHandleNumber() {
  if (!win || win.isDestroyed()) return null;
  const handle = win.getNativeWindowHandle();
  if (!handle || handle.length === 0) return null;
  return handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0);
}

function embedInDesktop() {
  if (embedded) return;
  const hwnd = windowHandleNumber();
  if (!hwnd || !nativeApi) return;
  try {
    const desktop = nativeApi.desktopWindow();
    if (!desktop) return;
    const bounds = win.getBounds();
    nativeApi.embedChild(hwnd, desktop);
    // Reparenting may reset placement: restore position/size, then place the
    // card at the top among the desktop's children (above wallpaper and icons).
    win.setBounds({ x: bounds.x, y: bounds.y, width: WIN_W, height: WIN_H });
    nativeApi.raiseToTop(hwnd);
    embedded = true;
  } catch (err) {
    console.warn('[window-card] 嵌入桌面失败:', err.message);
  }
}

function revealOnDesktop() {
  if (!win || win.isDestroyed()) return;
  if (!embedded) {
    embedInDesktop();
    return;
  }
  try {
    nativeApi.raiseToTop(windowHandleNumber());
  } catch {
    /* ignore */
  }
}

// --------------------------------------------------------------------------- //
// Persisted state (window position)
// --------------------------------------------------------------------------- //
function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeState() {
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify({ x, y }, null, 2));
  } catch (err) {
    console.error('[window-card] 保存位置失败:', err.message);
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeState, 300);
}

// --------------------------------------------------------------------------- //
// Config
// --------------------------------------------------------------------------- //
function resolveBackground(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;

  // Remote / inline / already-a-URL values pass through untouched.
  if (/^(https?:|data:|file:)/i.test(raw)) return raw;

  const abs = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
  let url = pathToFileURL(abs).href;
  try {
    // Cache-bust on mtime so replacing the image file refreshes the card live.
    url += `?v=${Math.round(fs.statSync(abs).mtimeMs)}`;
  } catch {
    // Missing file: keep the URL so the renderer falls back gracefully and
    // picks the image up automatically once it appears.
  }
  return url;
}

function resolveCards(list) {
  const cards = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    cards.push({
      text,
      subText: item.subText == null ? '' : String(item.subText).trim(),
      background: resolveBackground(item.background),
    });
  }
  return cards;
}

function firstLine(message) {
  return String(message || '未知错误').split('\n')[0];
}

function loadConfig() {
  // If config.js cannot be read, keep the last good cards (none on first start)
  // and surface the error as a toast. No built-in card content exists anywhere.
  const keep = {
    cards: current.cards,
    interval: current.interval || DEFAULT_INTERVAL,
  };

  let raw;
  try {
    delete require.cache[require.resolve(CONFIG_PATH)];
    raw = require(CONFIG_PATH);
  } catch (err) {
    const message =
      err && err.code === 'MODULE_NOT_FOUND' && !fs.existsSync(CONFIG_PATH)
        ? '找不到 config.js'
        : firstLine(err && err.message);
    return { ...keep, error: `配置读取失败：${message}` };
  }

  const objectForm = raw && !Array.isArray(raw) && Array.isArray(raw.cards);
  const list = Array.isArray(raw) ? raw : objectForm ? raw.cards : null;
  if (!list) {
    return { ...keep, error: 'config.js 需要导出一个卡片数组（或 { interval, cards }）' };
  }

  let interval = DEFAULT_INTERVAL;
  if (objectForm && Number.isFinite(raw.interval)) {
    interval = raw.interval > 0 ? Math.max(1000, raw.interval) : 0;
  }

  return { cards: resolveCards(list), interval, error: null };
}

function publicState() {
  return { cards: current.cards, interval: current.interval, error: current.error };
}

function pushState() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('card:state', publicState());
  }
}

function reloadConfig() {
  current = loadConfig();
  if (current.error) console.error('[window-card]', current.error);
  buildTrayMenu();
  pushState();
}

function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(reloadConfig, 260);
}

function watchSources() {
  // config.js (polling is the most dependable option for editors that save by rename)
  fs.watchFile(CONFIG_PATH, { interval: 500 }, (curr, prev) => {
    if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) scheduleReload();
  });

  // src/images/ so replacing or adding a background image refreshes the card
  try {
    fs.watch(IMAGES_DIR, { persistent: false, recursive: true }, (_event, filename) => {
      if (!filename || /\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(String(filename))) {
        scheduleReload();
      }
    });
  } catch (err) {
    console.warn('[window-card] 无法监听 src/images 目录:', err.message);
  }
}

// --------------------------------------------------------------------------- //
// Window
// --------------------------------------------------------------------------- //
function isReachable(bounds) {
  return screen.getAllDisplays().some((display) => {
    const wa = display.workArea;
    const overlapX = Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x);
    const overlapY = Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y);
    return overlapX >= 120 && overlapY >= 100;
  });
}

function clampToDisplay(bounds) {
  const wa = screen.getDisplayMatching(bounds).workArea;
  const maxX = wa.x + Math.max(0, wa.width - bounds.width);
  const maxY = wa.y + Math.max(0, wa.height - bounds.height);
  return {
    x: Math.round(Math.min(Math.max(bounds.x, wa.x), maxX)),
    y: Math.round(Math.min(Math.max(bounds.y, wa.y), maxY)),
  };
}

function initialPosition() {
  const saved = readState();
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const candidate = { x: Math.round(saved.x), y: Math.round(saved.y), width: WIN_W, height: WIN_H };
    if (isReachable(candidate)) return clampToDisplay(candidate);
  }
  const wa = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(wa.x + wa.width - WIN_W - 24),
    y: Math.round(wa.y + wa.height - WIN_H - 16),
  };
}

function createWindow() {
  const { x, y } = initialPosition();

  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x,
    y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false, // never activates or rises when clicked
    alwaysOnTop: false,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    title: 'Window Card',
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  win.setMenu(null);
  win.loadFile(path.join(ROOT, 'src', 'index.html'));

  win.once('ready-to-show', () => {
    win.showInactive();
    embedInDesktop();
  });

  win.on('show', () => {
    revealOnDesktop();
    buildTrayMenu();
  });
  win.on('hide', buildTrayMenu);
  win.on('move', scheduleSave);

  win.webContents.on('context-menu', () => {
    if (win && !win.isDestroyed()) cardMenu().popup({ window: win });
  });

  win.on('closed', () => {
    win = null;
    embedded = false;
    if (quitting) return;
    // If Explorer restarts, the desktop window (and with it the embedded card)
    // is destroyed; rebuild the card once the new desktop is ready.
    clearTimeout(recreateTimer);
    recreateTimer = setTimeout(() => {
      if (!quitting && !win) createWindow();
    }, 1500);
  });
}

function toggleVisible() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) {
    win.hide();
  } else {
    win.showInactive();
    revealOnDesktop();
  }
}

function hideCard() {
  if (win && !win.isDestroyed()) win.hide();
}

// --------------------------------------------------------------------------- //
// Dragging
// --------------------------------------------------------------------------- //
// Dragging is driven from the renderer (pointer events + IPC) instead of a
// native drag region, so hover, right-click and click all keep working.
function registerDragHandlers() {
  ipcMain.on('card:drag-start', (event) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    dragState = { cursorX: cursor.x, cursorY: cursor.y, winX: bounds.x, winY: bounds.y };
  });

  ipcMain.on('card:drag-move', (event) => {
    if (!win || win.isDestroyed() || !dragState || event.sender !== win.webContents) return;
    const cursor = screen.getCursorScreenPoint();
    // Always pass a fixed width/height. On Windows at fractional display
    // scaling (e.g. 150%), win.setPosition() makes the window grow on every
    // call, and reusing getBounds() sizes lets setBounds() creep up by a pixel
    // per drag; the constant size keeps the card exactly the same size.
    win.setBounds({
      x: dragState.winX + Math.round(cursor.x - dragState.cursorX),
      y: dragState.winY + Math.round(cursor.y - dragState.cursorY),
      width: WIN_W,
      height: WIN_H,
    });
  });

  ipcMain.on('card:drag-end', (event) => {
    if (event.sender !== win?.webContents) return;
    if (!dragState) return;
    dragState = null;
    scheduleSave();
  });
}

function quitApp() {
  quitting = true;
  clearTimeout(saveTimer);
  writeState();
  app.quit();
}

// --------------------------------------------------------------------------- //
// Menus & tray
// --------------------------------------------------------------------------- //
function buildTrayMenu() {
  if (!tray || tray.isDestroyed()) return;

  const visible = Boolean(win && !win.isDestroyed() && win.isVisible());
  const template = [
    { label: visible ? '隐藏卡片' : '显示卡片', click: toggleVisible },
    { type: 'separator' },
    { label: '重新载入配置', click: reloadConfig },
    { type: 'separator' },
    { label: '退出', click: quitApp },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function cardMenu() {
  return Menu.buildFromTemplate([
    { label: '重新载入配置', click: reloadConfig },
    { label: '隐藏卡片（从托盘恢复）', click: hideCard },
    { type: 'separator' },
    { label: '退出', click: quitApp },
  ]);
}

function createTray() {
  let icon = nativeImage.createFromPath(TRAY_ICON);
  if (icon.isEmpty()) icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('Window Card · 桌面卡片（右键可退出）');
  tray.on('click', toggleVisible);
  buildTrayMenu();
}

// --------------------------------------------------------------------------- //
// Lifecycle
// --------------------------------------------------------------------------- //
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      win.showInactive();
      revealOnDesktop();
    }
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.windowcard.app');

    current = loadConfig();
    if (current.error) console.error('[window-card]', current.error);

    ipcMain.handle('card:get-state', () => publicState());
    ipcMain.on('card:quit', quitApp);
    ipcMain.on('card:reload', reloadConfig);
    registerDragHandlers();

    createWindow();
    createTray();
    watchSources();
  });

  app.on('before-quit', () => {
    quitting = true;
    clearTimeout(saveTimer);
    clearTimeout(reloadTimer);
    clearTimeout(recreateTimer);
    fs.unwatchFile(CONFIG_PATH);
    writeState();
  });

  // Keep running in the tray; the card is hidden/shown from there.
  app.on('window-all-closed', () => {});
}
