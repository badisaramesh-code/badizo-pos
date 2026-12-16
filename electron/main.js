const fs = require('fs');
const { randomUUID } = require('node:crypto');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const Module = require('module');
const express = require('express');
const { app, BrowserWindow, dialog, ipcMain, net, screen, shell } = require('electron');
const { print: printPdf } = require('pdf-to-printer');

const execFileAsync = promisify(execFile);

const DEFAULT_APP_URL = 'http://localhost:5000';
const DEFAULT_API_URL = 'http://localhost:5000/api/health';
const DEFAULT_BACKEND_PORT = 5000;
const DEFAULT_FRONTEND_PORT = 5000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 9000;
const SERVER_CACHE_FILE = 'badizo-server-cache.json';
const servers = [];
let mainWindow = null;
let serverConnection = null;
let posOrigin;

function publishServerConnection(config) {
  posOrigin = new URL(config.appUrl).origin;
  serverConnection = { apiBaseUrl: `${new URL(config.apiHealthUrl).origin}/api` };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('badizo:server-connection-changed', serverConnection);
  }
}

ipcMain.handle('badizo:get-server-connection', () => serverConnection);
ipcMain.handle('badizo:reopen-updated-pos', event => {
  if (!app.isPackaged || event.sender !== mainWindow?.webContents ||
      event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== posOrigin) return false;
  app.relaunch();
  app.quit();
  return true;
});

function logMessage(message) {
  try {
    const logPath = path.join(app.getPath('userData'), 'badizo-desktop.log');
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
  } catch (_err) {
    // Logging is best-effort only.
  }
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_err) {
    return null;
  }
}

function readCachedServerHost() {
  const cached = readJsonIfExists(path.join(app.getPath('userData'), SERVER_CACHE_FILE));
  return String(cached?.host || '').trim();
}

function saveCachedServerHost(host) {
  const normalizedHost = String(host || '').trim();
  if (!normalizedHost || isLoopbackHost(normalizedHost)) return;
  try {
    fs.writeFileSync(
      path.join(app.getPath('userData'), SERVER_CACHE_FILE),
      JSON.stringify({ host: normalizedHost, savedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch (error) {
    logMessage(`Unable to cache discovered server host: ${error.message || error}`);
  }
}

function getConfig() {
  const packagedConfigPath = process.resourcesPath ? path.join(process.resourcesPath, 'app-config.json') : '';
  const packagedConfig = readJsonIfExists(packagedConfigPath);
  const configPaths = [
    path.join(app.getPath('userData'), 'app-config.json'),
    path.join(process.cwd(), 'app-config.json'),
    path.join(__dirname, 'app-config.json'),
    packagedConfigPath
  ];

  // Dedicated counter/admin installers must not inherit a stale server address
  // from a previous installation's userData config.
  const explicitConfig = process.env.BADIZO_CLIENT_CONFIG ? readJsonIfExists(process.env.BADIZO_CLIENT_CONFIG) : null;
  const config = explicitConfig || (packagedConfig?.forcePackagedConfig
    ? packagedConfig
    : (configPaths.map(readJsonIfExists).find(Boolean) || {}));
  const configuredAppUrl = process.env.BADIZO_APP_URL || config.appUrl || DEFAULT_APP_URL;
  const configuredApiHealthUrl = process.env.BADIZO_API_HEALTH_URL || config.apiHealthUrl || DEFAULT_API_URL;
  const loginFromUrl = getLoginParamsFromUrl(configuredAppUrl);
  const requestedLoginMode = String(process.env.BADIZO_LOGIN_MODE || loginFromUrl.loginMode || config.loginMode || '').toLowerCase();
  const requestedLoginUser = String(process.env.BADIZO_LOGIN_USER || loginFromUrl.loginUser || config.loginUser || '').trim().toLowerCase();
  const appHost = getUrlHost(configuredAppUrl);
  const apiHost = getUrlHost(configuredApiHealthUrl);
  const usesRemoteServer = isRemoteHost(appHost) || isRemoteHost(apiHost);
  return {
    appUrl: configuredAppUrl,
    apiHealthUrl: configuredApiHealthUrl,
    backendPort: Number(process.env.BADIZO_BACKEND_PORT || config.backendPort || DEFAULT_BACKEND_PORT),
    frontendPort: Number(process.env.BADIZO_FRONTEND_PORT || config.frontendPort || DEFAULT_FRONTEND_PORT),
    startBackend: usesRemoteServer ? false : config.startBackend !== false,
    startFrontend: usesRemoteServer ? false : config.startFrontend !== false,
    serverHosts: [
      ...(config.discoveryEnabled !== false ? [readCachedServerHost()] : []),
      ...parseServerHosts(process.env.BADIZO_SERVER_HOSTS || config.serverHosts || config.serverHost || '')
    ].filter(Boolean),
    discoveryEnabled: config.discoveryEnabled !== false,
    allowLoopbackServer: config.allowLoopbackServer === true,
    discoveryTimeoutMs: Number(config.discoveryTimeoutMs || DEFAULT_DISCOVERY_TIMEOUT_MS),
    loginMode: ['server', 'admin', 'counter', 'security', 'all'].includes(requestedLoginMode)
      ? requestedLoginMode
      : '',
    loginUser: requestedLoginUser,
    kiosk: Boolean(config.kiosk),
    devTools: Boolean(config.devTools)
  };
}

function getLoginParamsFromUrl(appUrl) {
  try {
    const url = new URL(appUrl);
    const loginMode = String(url.searchParams.get('loginMode') || '').trim().toLowerCase();
    return {
      loginMode: ['server', 'admin', 'counter', 'all'].includes(loginMode) ? loginMode : '',
      loginUser: String(url.searchParams.get('loginUser') || '').trim().toLowerCase()
    };
  } catch (_err) {
    return { loginMode: '', loginUser: '' };
  }
}

function parseServerHosts(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return values.map((host) => String(host || '').trim()).filter(Boolean);
}

function withLoginParams(appUrl, loginMode, loginUser) {
  if (!loginMode && !loginUser) return appUrl;
  try {
    const url = new URL(appUrl);
    if (loginMode) url.searchParams.set('loginMode', loginMode);
    if (loginUser) url.searchParams.set('loginUser', loginUser);
    return url.toString();
  } catch (_err) {
    const params = [];
    if (loginMode) params.push(`loginMode=${encodeURIComponent(loginMode)}`);
    if (loginUser) params.push(`loginUser=${encodeURIComponent(loginUser)}`);
    const separator = String(appUrl || '').includes('?') ? '&' : '?';
    return `${appUrl}${separator}${params.join('&')}`;
  }
}

function resolveResourcePath(...parts) {
  const packagedPath = process.resourcesPath ? path.join(process.resourcesPath, ...parts) : '';
  if (packagedPath && fs.existsSync(packagedPath)) return packagedPath;
  return path.join(__dirname, '..', ...parts);
}

function resolveFrontendBuildPath() {
  const candidates = [
    resolveResourcePath('frontend'),
    resolveResourcePath('frontend', 'build')
  ];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html'))) || candidates[1];
}

async function isReachable(url, timeoutMs = 2500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const options = { cache: 'no-store', signal: controller.signal };
    const response = new URL(url).protocol === 'https:'
      ? await net.fetch(url, { ...options, redirect: 'error', credentials: 'omit' })
      : await fetch(url, options);
    if (!response.ok) return false;
    if (new URL(url).pathname.replace(/\/$/, '') === '/api/health') {
      const health = await response.json();
      return health?.ok === true && (!health.service || health.service === 'badizo-pos');
    }
    return true;
  } catch (_err) {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function getUrlHost(url) {
  try {
    return new URL(url).hostname;
  } catch (_err) {
    return '';
  }
}

function getUrlPort(url, fallback) {
  try {
    return Number(new URL(url).port || fallback);
  } catch (_err) {
    return fallback;
  }
}

function getLocalHosts() {
  const hosts = new Set(['localhost', '127.0.0.1', '::1', os.hostname().toLowerCase()]);
  const interfaces = os.networkInterfaces();
  Object.values(interfaces).flat().filter(Boolean).forEach((item) => {
    if (item.address) hosts.add(String(item.address).toLowerCase());
  });
  return hosts;
}

function isRemoteHost(host) {
  const normalizedHost = String(host || '').trim().toLowerCase();
  if (!normalizedHost) return false;
  return !getLocalHosts().has(normalizedHost);
}

function isLoopbackHost(host) {
  const normalizedHost = String(host || '').trim().toLowerCase();
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(normalizedHost);
}

function buildUrl(host, port, pathname = '/') {
  const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${hostname}:${port}${pathname}`;
}

function getLocalSubnetCandidates() {
  const candidates = [];
  const interfaces = os.networkInterfaces();
  Object.values(interfaces).flat().filter(Boolean).forEach((item) => {
    if (item.family !== 'IPv4' || item.internal) return;
    if (/^(127|169\.254)\./.test(item.address)) return;
    const parts = item.address.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return;
    for (let last = 1; last <= 254; last += 1) {
      if (last === parts[3]) continue;
      candidates.push(`${parts[0]}.${parts[1]}.${parts[2]}.${last}`);
    }
  });
  return [...new Set(candidates)];
}

async function findReachableHealthUrl(urls, timeoutMs) {
  const uniqueUrls = [];
  const seen = new Set();
  urls.forEach((url) => {
    const key = String(url || '').trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    uniqueUrls.push(url);
  });
  const attemptTimeoutMs = Math.min(1800, Math.max(500, timeoutMs));
  uniqueUrls.forEach((url) => logMessage(`Trying Badizo health ${url}`));
  const results = await Promise.all(uniqueUrls.map(async (url) => ({
    url,
    reachable: await isReachable(url, attemptTimeoutMs)
  })));
  return results.find((result) => result.reachable)?.url || '';
}

async function scanSubnetForHealth(port, timeoutMs) {
  const hosts = getLocalSubnetCandidates();
  const startedAt = Date.now();
  const concurrency = 48;
  let cursor = 0;
  let found = '';

  async function worker() {
    while (!found && cursor < hosts.length && Date.now() - startedAt < timeoutMs) {
      const host = hosts[cursor];
      cursor += 1;
      const healthUrl = buildUrl(host, port, '/api/health');
      if (await isReachable(healthUrl, 550)) {
        found = healthUrl;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, worker));
  return found;
}

async function resolveRemoteServer(config) {
  if (config.startFrontend !== false) return config;

  const page = new URL(config.appUrl);
  const health = new URL(config.apiHealthUrl);
  if (page.protocol === 'https:' || health.protocol === 'https:') {
    if (page.protocol !== 'https:' || page.origin !== health.origin || page.username || page.password || health.username || health.password) {
      throw new Error('Configure the POS page and health check with the same secure server address.');
    }
    if (!config.startBackend && !config.allowLoopbackServer && isLoopbackHost(page.hostname)) {
      throw new Error('Configure the remote POS server address for this counter.');
    }
    if (!await waitForUrl(config.apiHealthUrl, 12000)) {
      throw new Error('The secure POS server is unreachable. Check the private connection and certificate.');
    }
    return config;
  }

  const apiHost = getUrlHost(config.apiHealthUrl);
  const appHost = getUrlHost(config.appUrl);
  const healthPort = getUrlPort(config.apiHealthUrl, config.backendPort);
  const clientOnlyMode = config.startBackend === false && config.startFrontend === false;
  const hosts = [
    ...config.serverHosts,
    appHost,
    apiHost,
    ...(config.discoveryEnabled ? ['badizo-server.local', 'badizo-server', 'BADIZO-SERVER', 'server', 'SERVER'] : [])
  ].filter((host) => {
    if (!host) return false;
    return !clientOnlyMode || config.allowLoopbackServer || !isLoopbackHost(host);
  });

  const healthUrls = [
    ...(!clientOnlyMode || config.allowLoopbackServer || !isLoopbackHost(apiHost) ? [config.apiHealthUrl] : []),
    ...[...new Set(hosts)].map((host) => buildUrl(host, healthPort, '/api/health'))
  ];

  const discoveryTimeoutMs = Number.isFinite(config.discoveryTimeoutMs)
    ? Math.max(3000, config.discoveryTimeoutMs)
    : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const preferredHealthUrls = [...new Set(healthUrls)];
  let healthUrl = '';
  // Wi-Fi/LAN adapters can take a few seconds to become ready when a counter
  // wakes or the app starts. Retry known server addresses before declaring the
  // server unavailable or scanning the subnet.
  const preferredDeadline = Date.now() + Math.max(10000, discoveryTimeoutMs);
  while (!healthUrl && Date.now() < preferredDeadline) {
    healthUrl = await findReachableHealthUrl(preferredHealthUrls, 2500);
    if (!healthUrl) await new Promise((resolve) => setTimeout(resolve, 750));
  }
  if (!healthUrl && config.discoveryEnabled) {
    logMessage('Configured Badizo server was not reachable; scanning local LAN.');
    healthUrl = await scanSubnetForHealth(healthPort, discoveryTimeoutMs);
  }

  if (!healthUrl) {
    healthUrl = await findReachableHealthUrl(preferredHealthUrls, 3000);
  }

  if (!healthUrl) {
    throw new Error(`Badizo server was not found on this LAN. Checked saved config, common server names, and port ${healthPort}. Make sure the server computer is on, backend is running, and firewall allows port 5000.`);
  }

  const host = getUrlHost(healthUrl);
  saveCachedServerHost(host);
  const appCandidates = [buildUrl(host, healthPort, '/')];
  const appUrl = await findReachableHealthUrl(appCandidates, 2500) || appCandidates[0];
  logMessage(`Resolved Badizo server appUrl=${appUrl} healthUrl=${healthUrl}`);

  return {
    ...config,
    appUrl,
    apiHealthUrl: healthUrl
  };
}

async function waitForUrl(url, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await isReachable(url)) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

async function ensureRemoteFrontendReachable(config) {
  if (config.startFrontend !== false) return;
  logMessage(`Checking remote frontend before load ${config.appUrl}`);
  if (await waitForUrl(config.appUrl, 8000)) return;
  throw new Error(`Badizo frontend is not reachable at ${config.appUrl}. Backend was found at ${config.apiHealthUrl}, so check the server frontend build and firewall port 5000.`);
}

async function startBackendIfNeeded(config) {
  logMessage(`Checking backend ${config.apiHealthUrl}`);
  if (!config.startBackend || await isReachable(config.apiHealthUrl)) return;

  const backendPath = resolveResourcePath('backend', 'server.js');
  if (!fs.existsSync(backendPath)) {
    throw new Error(`Backend server file was not found: ${backendPath}`);
  }

  const electronNodeModules = path.join(__dirname, 'node_modules');
  process.env.NODE_PATH = [process.env.NODE_PATH, electronNodeModules].filter(Boolean).join(path.delimiter);
  Module._initPaths();
  process.env.PORT = String(config.backendPort);

  const backend = require(backendPath);
  if (!backend?.startServer) {
    throw new Error('Backend server did not expose startServer().');
  }

  const server = await backend.startServer(config.backendPort);
  servers.push(server);
  logMessage(`Started backend on ${config.backendPort}`);

  if (!await waitForUrl(config.apiHealthUrl)) {
    throw new Error(`Backend did not become ready at ${config.apiHealthUrl}`);
  }
}

async function startFrontendIfNeeded(config) {
  logMessage(`Checking frontend ${config.appUrl}`);
  if (!config.startFrontend || await isReachable(config.appUrl)) return;

  const frontendPath = resolveFrontendBuildPath();
  const indexPath = path.join(frontendPath, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Frontend build was not found: ${frontendPath}. Run npm run build in frontend before packaging.`);
  }

  const frontendApp = express();
  frontendApp.use(express.static(frontendPath));
  frontendApp.get('*', (_req, res) => res.sendFile(indexPath));

  const server = await new Promise((resolve, reject) => {
    const staticServer = frontendApp.listen(config.frontendPort, () => resolve(staticServer));
    staticServer.on('error', reject);
  });
  servers.push(server);
  logMessage(`Started frontend on ${config.frontendPort}`);

  if (!await waitForUrl(config.appUrl)) {
    throw new Error(`Frontend did not become ready at ${config.appUrl}`);
  }
}

async function startLocalServices(config) {
  await startBackendIfNeeded(config);
  await startFrontendIfNeeded(config);
}

function showStartupError(error, appUrl) {
  const message = error.message || String(error);
  dialog.showErrorBox(
    'Badizo could not open',
    `Unable to open ${appUrl}.\n\n${message}\n\nIf this is a counter/admin computer, start Badizo on the server computer first. The app will auto-find the server when port 5000 is reachable on the LAN. If this is the server computer, check MySQL and restart START_BADIZO_SERVER.bat.`
  );
}

function createWindow(config) {
  let activeConfig = config;
  let appUrl = withLoginParams(activeConfig.appUrl, activeConfig.loginMode, activeConfig.loginUser);
  let reconnectTimer = null;
  let healthMonitor = null;
  let rediscoveryRunning = false;
  let consecutiveHealthFailures = 0;
  let loadedApplication = false;
  let lastNavigationSucceeded = true;
  publishServerConnection(activeConfig);
  logMessage(`Creating window for ${appUrl}`);
  const iconPath = resolveResourcePath('assets', 'badizo.ico');
  const { workAreaSize } = screen.getPrimaryDisplay();
  const windowWidth = Math.min(1400, Math.max(980, workAreaSize.width));
  const windowHeight = Math.min(900, Math.max(680, workAreaSize.height));

  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    minWidth: Math.min(980, workAreaSize.width),
    minHeight: Math.min(660, workAreaSize.height),
    title: 'Badizo',
    icon: iconPath,
    backgroundColor: '#f7f8fb',
    show: false,
    autoHideMenuBar: true,
    kiosk: config.kiosk,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => {
    logMessage('Window ready to show');
    mainWindow.webContents.setZoomFactor(1);
    mainWindow.maximize();
    mainWindow.show();
    if (config.devTools) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });

  const retryLoad = (reason) => {
    if (!mainWindow || mainWindow.isDestroyed() || reconnectTimer) return;
    logMessage(`Scheduling automatic reconnect: ${reason}`);
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (!mainWindow || mainWindow.isDestroyed() || rediscoveryRunning) return;
      rediscoveryRunning = true;
      try {
        if (activeConfig.startFrontend === false) {
          activeConfig = await resolveRemoteServer(activeConfig);
          appUrl = withLoginParams(activeConfig.appUrl, activeConfig.loginMode, activeConfig.loginUser);
        }
        publishServerConnection(activeConfig);
        // Keep the current bill and login in memory while the API reconnects.
        // Only retry navigation if the application itself never loaded.
        if (!loadedApplication) await mainWindow.loadURL(appUrl);
        consecutiveHealthFailures = 0;
      } catch (error) {
        retryLoad(error.message || error);
      } finally {
        rediscoveryRunning = false;
      }
    }, 2000);
  };

  if (activeConfig.startFrontend === false) {
    healthMonitor = setInterval(async () => {
      if (!mainWindow || mainWindow.isDestroyed() || rediscoveryRunning) return;
      const healthy = await isReachable(activeConfig.apiHealthUrl, 1800);
      consecutiveHealthFailures = healthy ? 0 : consecutiveHealthFailures + 1;
      if (consecutiveHealthFailures >= 2) {
        retryLoad(`Server health unavailable at ${activeConfig.apiHealthUrl}`);
      }
    }, 10000);
  }

  // Keep the application visible and retry forever instead of closing a busy
  // counter because of a brief LAN/server interruption.
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.maximize();
      mainWindow.show();
    }
  }, 2500);

  mainWindow.webContents.on('dom-ready', () => {
    mainWindow.webContents.setZoomFactor(1);
    mainWindow.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  });

  mainWindow.on('closed', () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (healthMonitor) clearInterval(healthMonitor);
    logMessage('Window closed');
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-fail-load', (_event, _errorCode, errorDescription, _validatedUrl, isMainFrame) => {
    logMessage(`Window failed load: ${errorDescription}`);
    if (isMainFrame !== false) {
      loadedApplication = false;
      retryLoad(errorDescription);
    }
  });

  mainWindow.webContents.on('did-navigate', (_event, _url, httpResponseCode) => {
    lastNavigationSucceeded = !httpResponseCode || httpResponseCode < 400;
  });

  mainWindow.webContents.on('did-finish-load', () => {
    loadedApplication = lastNavigationSucceeded;
    if (!loadedApplication) {
      retryLoad('Server returned an error page');
      return;
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    logMessage('Window connected successfully');
  });

  mainWindow.loadURL(appUrl).catch((error) => {
    logMessage(`loadURL failed: ${error.message || error}`);
    retryLoad(error.message || error);
  });
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, min), max);
}

async function printThermalHtml({ html, widthMm, heightMm, printerName, feedMarginMm }) {
  if (!html || typeof html !== 'string') {
    throw new Error('Thermal print HTML is empty.');
  }

  const receiptWidthMm = clampNumber(widthMm, 80, 40, 100);
  const requestedHeightMm = Number.isFinite(Number(heightMm))
    ? clampNumber(heightMm, 0, 40, 3276)
    : 0;
  const extraFeedMm = Number.isFinite(Number(feedMarginMm))
    ? clampNumber(feedMarginMm, 0, 0, 30)
    : 0;
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  try {
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await printWindow.webContents.executeJavaScript('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true');
    await printWindow.webContents.executeJavaScript(`
      Promise.all(Array.from(document.images || []).map((image) => {
        if (image.complete) return true;
        return new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        });
      })).then(() => true)
    `);

    const measuredHeightPx = await printWindow.webContents.executeJavaScript(`
      (() => {
        const receipt = document.querySelector('.thermal-paper, .counter-sale-slip, .handover-print-sheet');
        const values = [
          receipt?.scrollHeight || 0,
          receipt?.offsetHeight || 0,
          receipt?.getBoundingClientRect?.().height || 0,
          document.body?.scrollHeight || 0,
          document.documentElement?.scrollHeight || 0
        ];
        return Math.ceil(Math.max(...values.filter((value) => Number.isFinite(value))));
      })()
    `);
    const measuredHeightMm = Math.ceil((measuredHeightPx * 25.4) / 96) + extraFeedMm;
    const effectiveHeightMm = clampNumber(Math.max(requestedHeightMm, measuredHeightMm, 40), 80, 40, 3276);
    const finalPageCss = `
      @page { size: ${receiptWidthMm}mm ${effectiveHeightMm}mm; margin: 0; }
      html, body {
        width: ${receiptWidthMm}mm !important;
        min-width: ${receiptWidthMm}mm !important;
        max-width: ${receiptWidthMm}mm !important;
        height: auto !important;
        min-height: 0 !important;
        max-height: none !important;
        margin: 0 !important;
        padding: 0 !important;
        overflow: visible !important;
      }
    `;
    await printWindow.webContents.executeJavaScript(`
      (() => {
        const style = document.createElement('style');
        style.setAttribute('data-badizo-final-page', 'true');
        style.textContent = ${JSON.stringify(finalPageCss)};
        document.head.appendChild(style);
        return true;
      })()
    `);

    const printers = await printWindow.webContents.getPrintersAsync();
    const selectedPrinter = printerName
      || printers.find((printer) => printer.isDefault)?.name
      || printers.find((printer) => /EPSON.*TM|TM-T82|Receipt/i.test(printer.name))?.name
      || '';

    logMessage(`Thermal HTML PDF print: printer=${selectedPrinter || '(default)'} widthMm=${receiptWidthMm} heightMm=${effectiveHeightMm} measuredPx=${measuredHeightPx}`);

    const pdf = await printWindow.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      marginsType: 1,
      pageSize: {
        width: Math.ceil(receiptWidthMm * 1000),
        height: Math.ceil(effectiveHeightMm * 1000)
      }
    });

    const outputDir = path.join(os.tmpdir(), 'badizo-thermal-print');
    fs.mkdirSync(outputDir, { recursive: true });
    const pdfPath = path.join(outputDir, `receipt-${randomUUID()}.pdf`);
    fs.writeFileSync(pdfPath, pdf);
    const debugDir = path.join(app.getPath('userData'), 'thermal-debug');
    fs.mkdirSync(debugDir, { recursive: true });
    const debugPdfPath = path.join(debugDir, 'last-receipt.pdf');
    const debugHtmlPath = path.join(debugDir, 'last-receipt.html');
    fs.writeFileSync(debugPdfPath, pdf);
    fs.writeFileSync(debugHtmlPath, html, 'utf8');
    logMessage(`Thermal debug PDF saved: ${debugPdfPath}`);

    const basePrintOptions = {
      printer: selectedPrinter || undefined,
      scale: 'noscale',
      silent: true,
      orientation: 'portrait'
    };
    const longRollPaperSize = receiptWidthMm >= 76 ? 'Roll Paper 80 x 3276 mm' : 'Roll Paper 58 x 3276 mm';
    const printOptions = { ...basePrintOptions, paperSize: longRollPaperSize };

    try {
      logMessage(`Thermal PDF spool options: ${JSON.stringify({ ...printOptions, printer: printOptions.printer || '(default)' })}`);
      try {
        await printPdf(pdfPath, printOptions);
      } catch (error) {
        logMessage(`Thermal PDF print with ${longRollPaperSize} failed, retrying without explicit paperSize: ${error.message || error}`);
        await printPdf(pdfPath, basePrintOptions);
      }
    } finally {
      fs.unlink(pdfPath, () => {});
    }

    return { ok: true, printerName: selectedPrinter || null, widthMm: receiptWidthMm, heightMm: effectiveHeightMm, method: 'pdf-to-printer' };
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
  }
}

ipcMain.handle('badizo:print-thermal-html', async (_event, payload) => {
  return printThermalHtml(payload || {});
});

async function printHtml({ html, mode, widthMm, heightMm, printerName, silent }) {
  if (!html || typeof html !== 'string') {
    throw new Error('Print HTML is empty.');
  }

  const normalizedMode = mode === 'Thermal' ? 'Thermal' : 'A4';
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  try {
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await printWindow.webContents.executeJavaScript('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true');

    const printers = await printWindow.webContents.getPrintersAsync();
    const selectedPrinter = printerName
      || printers.find((printer) => printer.isDefault)?.name
      || '';

    const options = {
      silent: Boolean(silent),
      printBackground: true,
      deviceName: selectedPrinter || undefined,
      margins: { marginType: 'none' },
      pageSize: normalizedMode === 'A4'
        ? 'A4'
        : {
          width: Math.ceil(clampNumber(widthMm, 80, 40, 100) * 1000),
          height: Math.ceil(clampNumber(heightMm, 297, 40, 3276) * 1000)
        }
    };

    logMessage(`Native HTML print: mode=${normalizedMode} printer=${selectedPrinter || '(dialog/default)'}`);
    const result = await new Promise((resolve, reject) => {
      printWindow.webContents.print(options, (success, failureReason) => {
        if (success) resolve({ ok: true });
        else reject(new Error(failureReason || 'Print was cancelled or failed.'));
      });
    });

    return { ...result, printerName: selectedPrinter || null, method: 'electron-print' };
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
  }
}

ipcMain.handle('badizo:print-html', async (_event, payload) => {
  return printHtml(payload || {});
});

function startBarcodeQueueSafetyMonitor(shareName, documentToken) {
  const escapedShareName = String(shareName).replace(/'/g, "''");
  const escapedDocumentToken = String(documentToken).replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
$printer = Get-Printer | Where-Object { $_.Name -eq '${escapedShareName}' -or $_.ShareName -eq '${escapedShareName}' } | Select-Object -First 1
if (-not $printer) { exit 2 }
$printerName = $printer.Name
$documentToken = '${escapedDocumentToken}'
$sawBadizoJob = $false
$deadline = (Get-Date).AddMinutes(5)
while ((Get-Date) -lt $deadline) {
  $jobs = @(Get-PrintJob -PrinterName $printerName | Where-Object { [string]$_.DocumentName -like "*$documentToken*" })
  if ($jobs.Count -gt 0) { $sawBadizoJob = $true }
  if ($sawBadizoJob -and $jobs.Count -eq 0) { exit 0 }
  $currentPrinter = Get-Printer -Name $printerName -ErrorAction SilentlyContinue
  $printerState = [string]$currentPrinter.PrinterStatus
  $printerUnavailable = (-not $currentPrinter) -or $currentPrinter.WorkOffline -or $printerState -match 'Offline|Error|NotAvailable|PowerSave|ServerUnknown'
  $jobUnavailable = $jobs | Where-Object { [string]$_.JobStatus -match 'Offline|Error|Blocked|PaperOut|UserIntervention|Retained' }
  if ($jobs.Count -gt 0 -and ($printerUnavailable -or $jobUnavailable)) {
    foreach ($job in $jobs) { Remove-PrintJob -PrinterName $printerName -ID $job.ID -ErrorAction SilentlyContinue }
    exit 17
  }
  Start-Sleep -Milliseconds 300
}
exit 3
`;
  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
  let resolveCompletion;
  const completion = new Promise(resolve => { resolveCompletion = resolve; });
  const monitor = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], { windowsHide: true, timeout: 315000 }, (err) => {
    resolveCompletion(!err);
    if (!err) return;
    if (err.code === 17) {
      logMessage(`Barcode queue safety: printer ${shareName} went offline; pending job ${documentToken} was cancelled.`);
      return;
    }
    if (err.code !== 3) logMessage(`Barcode queue safety monitor ended for ${shareName}/${documentToken}: ${err.message}`);
  });
  return { monitor, completion };
}

ipcMain.handle('badizo:get-barcode-printers', async (event) => {
  const printers = await event.sender.getPrintersAsync();
  return { systemName: os.hostname(), printers: printers.map(({ name, displayName, isDefault }) => ({ name, displayName, isDefault: Boolean(isDefault) })) };
});

ipcMain.handle('badizo:print-barcode-prn', async (_event, payload) => {
  const prn = String(payload?.prn || '');
  if (!prn) throw new Error('Barcode PRN data is empty.');

  const requestedName = String(payload?.shareName || '').trim();
  const printers = await _event.sender.getPrintersAsync();
  const selectedPrinter = printers.find((printer) => printer.name === requestedName);
  if (!selectedPrinter) {
    throw new Error(`Selected printer "${requestedName}" is not installed on ${os.hostname()}. Select the Windows printer used for the working test page.`);
  }
  const shareName = selectedPrinter.name;
  if (shareName.length > 200 || /[\x00-\x1f]/.test(shareName)) throw new Error('Barcode printer name is invalid.');

  const documentToken = `badizo-barcode-${randomUUID()}`;
  const tempPath = path.join(os.tmpdir(), `${documentToken}.prn`);
  const printerShare = `\\\\localhost\\${shareName}`;
  const queueMonitor = startBarcodeQueueSafetyMonitor(shareName, documentToken);
  try {
    fs.writeFileSync(tempPath, prn, 'ascii');
    const escapedShareName = shareName.replace(/'/g, "''");
    const rawScript = `\$ErrorActionPreference='Stop'\n\$source=@'\nusing System; using System.Runtime.InteropServices;\npublic class BadizoRaw { [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public class DI{[MarshalAs(UnmanagedType.LPWStr)]public string n;[MarshalAs(UnmanagedType.LPWStr)]public string o;[MarshalAs(UnmanagedType.LPWStr)]public string t;} [DllImport(\"winspool.drv\",SetLastError=true,CharSet=CharSet.Unicode)]static extern bool OpenPrinter(string n,out IntPtr h,IntPtr d);[DllImport(\"winspool.drv\",SetLastError=true)]static extern bool ClosePrinter(IntPtr h);[DllImport(\"winspool.drv\",SetLastError=true,CharSet=CharSet.Unicode)]static extern int StartDocPrinter(IntPtr h,int l,[In]DI d);[DllImport(\"winspool.drv\",SetLastError=true)]static extern bool EndDocPrinter(IntPtr h);[DllImport(\"winspool.drv\",SetLastError=true)]static extern bool StartPagePrinter(IntPtr h);[DllImport(\"winspool.drv\",SetLastError=true)]static extern bool EndPagePrinter(IntPtr h);[DllImport(\"winspool.drv\",SetLastError=true)]static extern bool WritePrinter(IntPtr h,byte[] b,int c,out int w); public static int Send(string p,byte[]b,string n){IntPtr h;if(!OpenPrinter(p,out h,IntPtr.Zero))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());try{var d=new DI{n=n,t=\"RAW\"};int j=StartDocPrinter(h,1,d);if(j==0)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());try{if(!StartPagePrinter(h))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());int w;if(!WritePrinter(h,b,b.Length,out w)||w!=b.Length)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}finally{EndPagePrinter(h);EndDocPrinter(h);}return j;}finally{ClosePrinter(h);}} }\n'@\nAdd-Type \$source\n\$printerName='${escapedShareName}'\n\$bytes=[IO.File]::ReadAllBytes('${tempPath.replace(/'/g, "''")}')\n[BadizoRaw]::Send(\$printerName, \$bytes, '${documentToken}')`;
    const encodedScript = Buffer.from(rawScript, 'utf16le').toString('base64');
    const rawResult = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], { windowsHide: true, timeout: 15000 });
    const rawJobId = Number.parseInt(String(rawResult.stdout || '').trim(), 10) || 0;
    if (!rawJobId) throw new Error('Windows did not create a RAW barcode print job.');
    logMessage(`Barcode RAW job accepted: printer=${shareName}, job=${rawJobId}, document=${documentToken}`);
    let completionTimeout;
    const queueCompleted = await Promise.race([
      queueMonitor.completion,
      new Promise(resolve => { completionTimeout = setTimeout(() => resolve(false), 10000); })
    ]).finally(() => clearTimeout(completionTimeout));
    return { ok: true, printed: true, queue_completed: queueCompleted, printer_name: shareName, printerName: shareName, printer_share: printerShare, job_token: documentToken, raw_job_id: rawJobId, method: 'electron-windows-raw' };
  } catch (err) {
    queueMonitor.monitor.kill();
    logMessage(`Barcode RAW print failed: printer=${shareName}, error=${err.stderr || err.message}`);
    throw err;
  } finally {
    try { fs.unlinkSync(tempPath); } catch (_err) {}
  }
});

ipcMain.handle('badizo:cancel-barcode-print', async (_event, payload) => {
  const shareName = String(payload?.shareName || '').trim();
  const documentToken = String(payload?.jobToken || '').trim();
  if (!shareName || shareName.length > 200 || /[\x00-\x1f]/.test(shareName) || !/^badizo-barcode-(?:\d+-\d+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.test(documentToken)) throw new Error('Barcode print job details are invalid.');
  const escapedShareName = shareName.replace(/'/g, "''");
  const escapedDocumentToken = documentToken.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
$printer = Get-Printer | Where-Object { $_.Name -eq '${escapedShareName}' -or $_.ShareName -eq '${escapedShareName}' } | Select-Object -First 1
if (-not $printer) { throw 'Barcode printer was not found.' }
$jobs = @(Get-PrintJob -PrinterName $printer.Name -ErrorAction SilentlyContinue | Where-Object { [string]$_.DocumentName -like '*${escapedDocumentToken}*' })
foreach ($job in $jobs) { Remove-PrintJob -PrinterName $printer.Name -ID $job.ID -ErrorAction Stop }
Write-Output $jobs.Count
`;
  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], { windowsHide: true, timeout: 15000 });
  const cancelledJobs = Math.max(Number.parseInt(String(stdout || '').trim(), 10) || 0, 0);
  logMessage(`Barcode print cancel requested for ${shareName}/${documentToken}; removed jobs: ${cancelledJobs}.`);
  return { ok: true, cancelled: cancelledJobs > 0, cancelled_jobs: cancelledJobs };
});
function safePdfFileName(value) {
  const base = String(value || 'badizo-bill')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${base || 'badizo-bill'}.pdf`;
}

function uniqueFilePath(directory, filename) {
  const parsed = path.parse(filename);
  let candidate = path.join(directory, filename);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${parsed.name} ${counter}${parsed.ext}`);
    counter += 1;
  }
  return candidate;
}

async function saveA4PdfHtml({ html, filename, showSaveDialog = false }) {
  if (!html || typeof html !== 'string') {
    throw new Error('A4 PDF HTML is empty.');
  }

  let filePath = '';
  if (showSaveDialog) {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save A4 Bill PDF',
      defaultPath: safePdfFileName(filename),
      filters: [{ name: 'PDF Files', extensions: ['pdf'] }]
    });

    if (result.canceled || !result.filePath) {
      return { ok: false, canceled: true };
    }

    filePath = result.filePath;
  } else {
    const outputDir = path.join(app.getPath('desktop'), 'Badizo A4 Bills');
    fs.mkdirSync(outputDir, { recursive: true });
    filePath = uniqueFilePath(outputDir, safePdfFileName(filename));
  }

  const pdfWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  try {
    await pdfWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await pdfWindow.webContents.executeJavaScript('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true');
    await pdfWindow.webContents.executeJavaScript(`
      Promise.all(Array.from(document.images || []).map((image) => {
        if (image.complete) return true;
        return new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        });
      })).then(() => true)
    `);

    const pdf = await pdfWindow.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      marginsType: 1,
      pageSize: 'A4',
      landscape: false
    });

    fs.writeFileSync(filePath, pdf);
    shell.showItemInFolder(filePath);
    logMessage(`A4 bill PDF saved: ${filePath}`);
    return { ok: true, filePath };
  } finally {
    if (!pdfWindow.isDestroyed()) pdfWindow.destroy();
  }
}

ipcMain.handle('badizo:save-a4-pdf-html', async (_event, payload) => {
  try {
    return await saveA4PdfHtml(payload || {});
  } catch (err) {
    logMessage(`A4 bill PDF save failed: ${err.stack || err.message || err}`);
    throw err;
  }
});

app.whenReady().then(async () => {
  let config = getConfig();
  logMessage('App ready');
  try {
    config = await resolveRemoteServer(config);
    await startLocalServices(config);
    await ensureRemoteFrontendReachable(config);
    createWindow(config);
  } catch (err) {
    logMessage(`Startup error: ${err.stack || err.message || err}`);
    if (config.startFrontend === false) {
      const fallbackHost = config.serverHosts[0] || getUrlHost(config.appUrl) || getUrlHost(config.apiHealthUrl);
      const fallbackConfig = {
        ...config,
        appUrl: buildUrl(fallbackHost, config.backendPort, '/'),
        apiHealthUrl: buildUrl(fallbackHost, config.backendPort, '/api/health')
      };
      logMessage(`Starting persistent reconnect window for ${fallbackConfig.appUrl}`);
      createWindow(fallbackConfig);
    } else {
      showStartupError(err, config.appUrl);
      app.quit();
    }
  }
});

app.on('window-all-closed', () => {
  servers.forEach((server) => server.close());
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow(getConfig());
});
