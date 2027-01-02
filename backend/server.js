import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { PORT } from './config/constants.js';
import apiRoutes from './routes/api.js';
import { errorHandler } from './middleware/errorHandler.js';
import db, { closeDatabase, getAllSettings, getDatabaseTargetCategory, initDatabase } from './database/db.js';
import { warmupOllamaModel } from './services/ollamaService.js';
import { getActiveProvider } from './services/aiService.js';
import { startReminderScheduler, stopReminderScheduler } from './services/reminderScheduler.js';
import {
  ensureCentralizedGoogleFormConnection,
  recoverStaleShortlisterSyncs,
  startGoogleSheetAutoSync,
  stopGoogleSheetAutoSync,
} from './services/googleSheetSyncService.js';
import {
  startPriceTrackerScheduler,
  stopPriceTrackerScheduler,
} from './services/productComparisonService.js';
import { getHealth } from './controllers/healthController.js';
import { apiRateLimiter, getEffectiveJwtSecret } from './middleware/auth.js';
import { isOriginAllowed, noStoreApi, requireCsrf } from './middleware/csrf.js';
import { assertProductionStorageConfigured } from './services/objectStorageService.js';

const app = express();

app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);
app.use(
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      const err = new Error(`CORS blocked for origin: ${origin}`);
      err.status = 403;
      return callback(err);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
    credentials: true,
  })
);
app.use((req, res, next) => {
  const incomingId = req.headers['x-request-id'];
  const requestId =
    typeof incomingId === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(incomingId)
      ? incomingId
      : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});
app.use(cookieParser());
const defaultJsonParser = express.json({ limit: '2mb' });
app.use((req, res, next) => {
  // Large document/report export & regeneration routes parse up to 12 MB AFTER auth/RBAC in routes/api.js
  if (
    req.path === '/api/documents/generate/export' ||
    req.path === '/api/documents/advanced/regenerate-section' ||
    req.path === '/api/design-inspector/report.pdf'
  ) {
    return next();
  }
  return defaultJsonParser(req, res, next);
});

app.get('/health', getHealth);
app.use('/api', noStoreApi, apiRateLimiter, requireCsrf, apiRoutes);
app.use(errorHandler);

async function startServer() {
  // Fail fast in production if JWT_SECRET or persistent object storage is missing
  getEffectiveJwtSecret();
  const storageInfo = assertProductionStorageConfigured();
  console.log(`[Storage] Active provider: ${storageInfo.provider} (persistent=${storageInfo.persistent})`);
  if (!db.isPostgres && process.env.ALLOW_TEST_SQLITE !== '1') {
    throw new Error(
      '[Gnanesh AI] FATAL: PostgreSQL DATABASE_URL is required to start the server. ' +
        'Refusing to fall back to SQLite (or any remote database). ' +
        'For local development, run with PGSSLMODE=disable and DATABASE_URL pointing to your local gnanesh_ai_local database ' +
        '(for example: env -u ALLOW_TEST_SQLITE PGSSLMODE=disable DATABASE_URL="postgresql://<local-user>@127.0.0.1:5432/gnanesh_ai_local" npm --prefix backend run dev).'
    );
  }
  await initDatabase();
  console.log(
    `[Database] Connected (provider=${db.isPostgres ? 'postgresql' : 'sqlite'}, target=${getDatabaseTargetCategory()})`
  );
  await recoverStaleShortlisterSyncs().catch((err) => {
    console.warn('[Startup Recovery] Shortlister sync recovery warning:', err?.message || err);
  });
  await ensureCentralizedGoogleFormConnection({ fetchHeaders: true })
    .then((res) => {
      if (res?.ensured) {
        console.log(
          `[GoogleForm] Centralized connection ready (created=${Boolean(res.created)}, id=${res.connection?.id || 'n/a'})`
        );
      } else if (res?.reason && res.reason !== 'disconnected') {
        console.warn('[GoogleForm] Centralized auto-connect skipped:', res.reason);
      }
    })
    .catch((err) => {
      console.warn('[GoogleForm] Centralized auto-connect warning:', err?.message || err);
    });

  const server = app.listen(PORT, '0.0.0.0', async () => {
    try {
      const provider = getActiveProvider();
      console.log(`Gnanesh AI backend listening on http://0.0.0.0:${PORT} (provider=${provider})`);
      startReminderScheduler(30000);
      startGoogleSheetAutoSync(5 * 60 * 1000);
      startPriceTrackerScheduler(6 * 60 * 60 * 1000);
      if (provider === 'ollama') {
        const settings = await getAllSettings();
        warmupOllamaModel(settings.ollamaUrl, settings.defaultModel);
      }
    } catch (startupErr) {
      console.warn('[Startup Warmup] Warning:', startupErr?.code || startupErr?.name || 'STARTUP_WARN');
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] Received ${signal}, closing gracefully...`);
    stopReminderScheduler();
    stopGoogleSheetAutoSync();
    stopPriceTrackerScheduler();
    const forceCloseTimer = setTimeout(() => {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      process.exit(1);
    }, 10000);
    forceCloseTimer.unref?.();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });
    clearTimeout(forceCloseTimer);
    await closeDatabase();
    process.exit(exitCode);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('unhandledRejection', (reason) => {
    console.error('[UnhandledRejection]', {
      name: reason?.name || 'Error',
      code: reason?.code || null,
      message: String(reason?.message || reason || 'Unknown rejection').slice(0, 300),
    });
  });
  process.on('uncaughtException', (err) => {
    console.error('[UncaughtException]', {
      name: err?.name || 'Error',
      code: err?.code || null,
      message: String(err?.message || 'Unknown exception').slice(0, 300),
    });
    shutdown('uncaughtException', 1);
  });
}

startServer().catch((err) => {
  console.error('[Startup Fatal]', err?.message || err);
  process.exit(1);
});
