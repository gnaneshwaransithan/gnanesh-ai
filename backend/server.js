import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { CORS_ORIGIN, PORT } from './config/constants.js';
import apiRoutes from './routes/api.js';
import { errorHandler } from './middleware/errorHandler.js';
import { getAllSettings } from './database/db.js';
import { warmupOllamaModel } from './services/ollamaService.js';
import { getActiveProvider } from './services/aiService.js';
import { getHealth } from './controllers/healthController.js';

const app = express();

const allowedOrigins = CORS_ORIGIN.split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return true; // allow curl / server-to-server / health checks
  const normalized = origin.replace(/\/+$/, '');
  if (allowedOrigins.includes('*') || allowedOrigins.includes(normalized)) {
    return true;
  }
  // Support wildcard patterns like https://*.pages.dev
  return allowedOrigins.some((pattern) => {
    if (!pattern.includes('*')) return false;
    const regex = new RegExp(
      '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+') + '$'
    );
    return regex.test(normalized);
  });
}

app.use(
  helmet({
    contentSecurityPolicy: false,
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
    credentials: true,
  })
);
app.use(express.json({ limit: '5mb' }));

app.get('/health', getHealth);
app.use('/api', apiRoutes);
app.use(errorHandler);

app.listen(PORT, '0.0.0.0', () => {
  const provider = getActiveProvider();
  console.log(`Gnanesh AI backend listening on http://0.0.0.0:${PORT} (provider=${provider})`);
  if (provider === 'ollama') {
    const settings = getAllSettings();
    warmupOllamaModel(settings.ollamaUrl, settings.defaultModel);
  }
});
