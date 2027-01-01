const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { mountRoutes } = require('./routes');
const { scheduleDailySaleAlerts } = require('./services/saleAlertService');
const { logError, logInfo } = require('./services/logger');
const { isCloudNode, bindHost, cloudWriteGuard } = require('./services/runtimePolicy');

const app = express();
const heartbeatLogPath = path.join(__dirname, 'logs', 'heartbeat.log');
const HEARTBEAT_LOG_MAX_BYTES = 20 * 1024 * 1024;
const HEARTBEAT_LOG_KEEP_FILES = 5;
let lastHeartbeatLogCheckAt = 0;

function rotateHeartbeatLogIfNeeded() {
  const now = Date.now();
  if (now - lastHeartbeatLogCheckAt < 60 * 1000) return;
  lastHeartbeatLogCheckAt = now;

  try {
    if (!fs.existsSync(heartbeatLogPath) || fs.statSync(heartbeatLogPath).size < HEARTBEAT_LOG_MAX_BYTES) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(heartbeatLogPath, path.join(path.dirname(heartbeatLogPath), `heartbeat-${stamp}.log`));
    const archives = fs.readdirSync(path.dirname(heartbeatLogPath))
      .filter((name) => /^heartbeat-.*\.log$/i.test(name))
      .sort()
      .reverse();
    archives.slice(HEARTBEAT_LOG_KEEP_FILES).forEach((name) => {
      fs.rmSync(path.join(path.dirname(heartbeatLogPath), name), { force: true });
    });
  } catch (_err) {
    // Heartbeat logging must never interrupt billing or health responses.
  }
}

function getCorsOptions() {
  const allowedOrigins = String(process.env.BADIZO_CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (!allowedOrigins.length) {
    return undefined;
  }

  return {
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error('Origin is not allowed by Badizo CORS policy.'));
    }
  };
}

app.use(cors(getCorsOptions()));
const syncRoutes=express.Router();
const apiRoutes=express.Router();
let enrolledRuntime=null,configurationPromise=null,syncDatabasePool=null;
app.use('/api', require('./services/recoveryRuntimeBinding').middleware);
app.use('/api', cloudWriteGuard);
// Dedicated peer authentication and 1 MiB parsing happen before the general POS parser.
app.use('/api/sync', syncRoutes);
// Recovery transport has an independent operation token and tiny request body.
// Authenticate it before the much larger general billing/import JSON parser.
if(process.env.BADIZO_RECOVERY_CONTROL_CONFIG){
  const control=require('./services/recoveryControl').createRecoveryControl({configPath:process.env.BADIZO_RECOVERY_CONTROL_CONFIG,shopId:process.env.BADIZO_SHOP_ID});
  app.use('/api/recovery-baseline',require('./routes/recoveryBaseline').createRouter({configPath:process.env.BADIZO_RECOVERY_CONTROL_CONFIG,control,runtimeStatus:()=>enrolledRuntime?.status()}));
  app.use('/api/recovery-preparation',require('./routes/recoveryPreparation').createRouter({configPath:process.env.BADIZO_RECOVERY_CONTROL_CONFIG,control}));
}
app.use(express.json({ limit: process.env.BADIZO_JSON_LIMIT || '250mb' }));

function recordHealthPing(req) {
  try {
    fs.mkdirSync(path.dirname(heartbeatLogPath), { recursive: true });
    rotateHeartbeatLogIfNeeded();
    const entry = {
      at: new Date().toISOString(),
      at_local: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }),
      ip: req.ip || req.socket?.remoteAddress || '',
      user: String(req.query?.user || '').slice(0, 40),
      role: String(req.query?.role || '').slice(0, 20),
      counter: String(req.query?.counter || '').slice(0, 10),
      source: String(req.query?.source || 'health').slice(0, 30)
    };
    fs.appendFile(heartbeatLogPath, `${JSON.stringify(entry)}\n`, () => {});
  } catch (_err) {
    // Health must stay fast and reliable even if ping logging fails.
  }
}

app.get('/api/health', (req, res) => {
  recordHealthPing(req);
  res.set('Cache-Control','no-store').json({ ok: true, service: 'badizo-pos', billing:require('./services/recoveryRuntimeBinding').counterBillingState() });
});

if (isCloudNode()) app.use('/api/cloud-software', require('./routes/cloudSoftware'));
app.use(apiRoutes);
if(!process.env.BADIZO_SYNC_ENROLLMENT_CONFIG)mountRoutes(apiRoutes);
async function configureEnrollment(){
  if(!process.env.BADIZO_SYNC_ENROLLMENT_CONFIG)return;
  if(!configurationPromise)configurationPromise=(async()=>{
    const pool=require('./config/db');await pool.ready;
    enrolledRuntime=await require('./services/protectedEnrollment').protectedEnrollment({
      pool,
      onFailure:error=>logError('Local billing started with cloud sync paused. Rebuild the recovery baseline.',error),
      create:async()=>{
        syncDatabasePool=require('./services/syncDatabasePool').createSyncDatabasePool();
        try {
          return await require('./services/enrolledSyncRuntime').createEnrolledSyncRuntime({pool:syncDatabasePool,configPath:process.env.BADIZO_SYNC_ENROLLMENT_CONFIG});
        } catch (error) {
          await syncDatabasePool.end(); syncDatabasePool=null; throw error;
        }
      }
    });
    enrolledRuntime.mount(syncRoutes);
    mountRoutes(apiRoutes,{cloudSyncRuntime:enrolledRuntime});
  })();
  return configurationPromise;
}
app.get('/api/ready', async (_req, res) => {
  try {
    const db = require('./config/db');
    await db.ready;
    await db.query('SELECT gift_offer_json FROM invoices LIMIT 0');
    res.json({ ok: true, sync:enrolledRuntime?await enrolledRuntime.status():null, recovery:require('./services/recoveryRuntimeBinding').status(), shopId: process.env.BADIZO_SHOP_ID || null, nodeRole: process.env.BADIZO_NODE_ROLE || 'local-server', releaseCommit: process.env.BADIZO_RELEASE_COMMIT || null });
  } catch (_error) { res.status(503).json({ ok: false }); }
});

const frontendBuildPath = path.resolve(__dirname, '..', 'frontend', 'build');
const frontendIndexPath = path.join(frontendBuildPath, 'index.html');
// Register frontend routes even while a production build is being replaced.
// Otherwise, if the backend starts during the brief period where index.html is
// absent, the API stays healthy but the UI remains unavailable until restart.
app.use(express.static(frontendBuildPath, {
  index: false,
  maxAge: 0,
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));
app.get(/^\/(?!api\/).*/, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (!fs.existsSync(frontendIndexPath)) {
    return res.status(503).send('Badizo frontend is being updated. Please try again shortly.');
  }

  return res.sendFile(frontendIndexPath);
});

function normalizePort(value, fallback = 5000) {
  const port = Number.parseInt(value, 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

function normalizeHost(value) {
  return bindHost(value);
}

function tuneHttpServer(server) {
  server.keepAliveTimeout = Number.parseInt(process.env.BADIZO_KEEP_ALIVE_TIMEOUT_MS, 10) || 65000;
  server.headersTimeout = Number.parseInt(process.env.BADIZO_HEADERS_TIMEOUT_MS, 10) || 66000;
  server.requestTimeout = Number.parseInt(process.env.BADIZO_REQUEST_TIMEOUT_MS, 10) || 120000;
}

const PORT = normalizePort(process.env.PORT, 5000);
const HOST = normalizeHost(process.env.HOST);
const LEGACY_FRONTEND_PORT = normalizePort(process.env.BADIZO_LEGACY_FRONTEND_PORT, 3000);

function getRedirectHost(reqHost, targetPort) {
  const host = String(reqHost || '').split(':')[0] || 'localhost';
  return `${host}:${targetPort}`;
}

function startLegacyFrontendRedirect(targetPort) {
  if (String(process.env.BADIZO_DISABLE_3000_REDIRECT || '').toLowerCase() === 'true') {
    return null;
  }
  if (Number(targetPort) === LEGACY_FRONTEND_PORT) {
    return null;
  }

  const redirectServer = http.createServer((req, res) => {
    const targetHost = getRedirectHost(req.headers.host, targetPort);
    const targetUrl = `http://${targetHost}${req.url || '/'}`;
    res.statusCode = req.url === '/api/health' ? 200 : 302;
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/api/health') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, redirectedToPort: Number(targetPort) }));
      return;
    }
    res.setHeader('Location', targetUrl);
    res.end(`Badizo moved to ${targetUrl}`);
  });

  redirectServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logInfo('Legacy frontend redirect port already in use', { port: LEGACY_FRONTEND_PORT });
      return;
    }
    logError('Legacy frontend redirect failed', err, { port: LEGACY_FRONTEND_PORT });
  });

  tuneHttpServer(redirectServer);

  redirectServer.listen(LEGACY_FRONTEND_PORT, HOST, () => {
    console.log(`BADIZO legacy port ${LEGACY_FRONTEND_PORT} redirects to ${targetPort}`);
    logInfo('Legacy frontend redirect started', {
      host: HOST,
      legacyPort: LEGACY_FRONTEND_PORT,
      targetPort: Number(targetPort)
    });
  });

  return redirectServer;
}

let backupConfig = require('./services/backupConfiguration').backupConfiguration();
let scheduledDailyBackupDir = backupConfig.dailyDir;
const scheduledDailyBackupScript = path.join(__dirname, 'scripts', 'badizo_cloud_backup.js');
let scheduledDailyBackupStatusFile = backupConfig.statusFile;
let dailyCatchUpRunning = false;

function localDatePrefix(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `badizo_daily_${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_`;
}

function hasTodayScheduledBackup() {
  try {
    const prefix = localDatePrefix();
    return fs.existsSync(scheduledDailyBackupDir)
      && fs.readdirSync(scheduledDailyBackupDir).some((name) => name.startsWith(prefix) && (name.endsWith('.sql.gz') || name.endsWith('.sql')) && require('./services/backupCatchUpAuthority').matchesCurrentBackupAuthority(path.join(scheduledDailyBackupDir,name)));
  } catch (err) {
    logError('Daily backup catch-up check failed', err);
    return false;
  }
}

function hasTodaySuccessfulCloudBackup() {
  try {
    if (!fs.existsSync(scheduledDailyBackupStatusFile)) return false;
    const status = JSON.parse(fs.readFileSync(scheduledDailyBackupStatusFile, 'utf8'));
    if(!backupConfig.keepLocal && !process.env.BADIZO_RUNTIME_BINDING && status.status==='success' && status.remoteVerified && status.localRemoved && String(status.file||'').startsWith(localDatePrefix()))return true;
    return status.status === 'success' && String(status.file || '').startsWith(localDatePrefix()) && path.basename(status.file)===status.file && require('./services/backupCatchUpAuthority').matchesCurrentBackupAuthority(path.join(scheduledDailyBackupDir,status.file));
  } catch (err) {
    logError('Daily cloud backup status check failed', err);
    return false;
  }
}

async function checkDailyBackupCatchUp() {
  if(dailyCatchUpRunning)return;
  try{backupConfig=await require('./services/backupConfiguration').loadBackupConfiguration(require('./config/db'));}
  catch(error){logError('Backup configuration read failed',error);return;}
  if(!backupConfig.enabled)return;
  scheduledDailyBackupDir=backupConfig.dailyDir; scheduledDailyBackupStatusFile=backupConfig.statusFile;
  const now = new Date();
  const [hour,minute]=backupConfig.dailyTime.split(':').map(Number);
  const afterBackupGraceTime = now.getHours()*60+now.getMinutes() >= hour*60+minute;
  if (!afterBackupGraceTime || dailyCatchUpRunning) return;

  if(backupConfig.cloudEnabled&&!backupConfig.keepLocal&&hasTodaySuccessfulCloudBackup())return;
  const hasTodayLocal = hasTodayScheduledBackup();
  if (hasTodayLocal && (!backupConfig.cloudEnabled || hasTodaySuccessfulCloudBackup())) return;

  const mode = hasTodayLocal ? 'sync-pending' : 'daily';
  dailyCatchUpRunning = true;
  logInfo('Starting daily backup recovery', { at: now.toISOString(), mode });
  const child = spawn(process.execPath, [scheduledDailyBackupScript, mode], {
    cwd: __dirname,
    windowsHide: true,
    stdio: 'ignore'
  });
  child.on('error', (err) => {
    dailyCatchUpRunning = false;
    logError('Unable to start daily backup catch-up', err);
  });
  child.on('exit', (code) => {
    dailyCatchUpRunning = false;
    if (code !== 0) logError('Daily backup catch-up exited unsuccessfully', new Error(`Exit code ${code}`));
  });
}

function scheduleDailyBackupCatchUpCheck() {
  if (String(process.env.BADIZO_DISABLE_SCHEDULED_CLOUD_BACKUP).toLowerCase() === 'true') return null;
  setTimeout(checkDailyBackupCatchUp, 60 * 1000).unref?.();
  const timer = setInterval(checkDailyBackupCatchUp, 5 * 60 * 1000);
  timer.unref?.();
  return timer;
}

async function startServer(port = PORT) {
  if (isCloudNode()) {
    const db = require('./config/db');
    await db.ready;
    // Restored cloud databases skip schema bootstrap. Verify the invoice
    // column used by every checkout before reporting the standby as ready.
    await db.query('SELECT customer_remarks, gift_offer_json FROM invoices LIMIT 0');
  }
  await configureEnrollment();
  return new Promise((resolve, reject) => {
    const listenPort = normalizePort(port, PORT);
    const server = app.listen(listenPort, HOST, () => {
      console.log(`BADIZO POS API running on http://${HOST}:${listenPort}`);
      logInfo('Backend started', { host: HOST, port: listenPort });
      startLegacyFrontendRedirect(listenPort);
      if (!isCloudNode() && process.env.BADIZO_DISABLE_SCHEDULED_JOBS !== 'true') {
        scheduleDailySaleAlerts();
        scheduleDailyBackupCatchUpCheck();
      }
      enrolledRuntime?.start();
      server.once('close',()=>{
        enrolledRuntime?.stop();
        const closingPool=syncDatabasePool; syncDatabasePool=null;
        closingPool?.end().catch(error=>logError('Sync database pool shutdown failed',error));
      });
      resolve(server);
    });

    tuneHttpServer(server);
    server.on('error', reject);
  });
}

if (require.main === module) {
  Promise.resolve(isCloudNode() ? require('./config/db').ready : undefined).then(() => {
    if (isCloudNode() && String(process.env.JWT_SECRET || '').length < 32) throw new Error('Cloud POS requires a unique JWT secret of at least 32 characters.');
    return startServer();
  }).catch((err) => {
    console.error(err);
    logError('Backend startup failed', err);
    process.exit(1);
  });
}

module.exports = { app, startServer };
