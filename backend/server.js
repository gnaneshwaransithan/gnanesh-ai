import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { PORT } from './config/constants.js';
import apiRoutes from './routes/api.js';
import { errorHandler } from './middleware/errorHandler.js';
import { getAllSettings } from './database/db.js';
import { warmupOllamaModel } from './services/ollamaService.js';
import { getActiveProvider } from './services/aiService.js';
import { startReminderScheduler } from './services/reminderScheduler.js';
import { getHealth } from './controllers/healthController.js';
import { apiRateLimiter } from './middleware/auth.js';
import { isOriginAllowed, requireCsrf } from './middleware/csrf.js';

const app = express();

app.set('trust proxy', 1);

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
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
    credentials: true,
  })
);
app.use(cookieParser());
const defaultJsonParser = express.json({ limit: '2mb' });
const largeDocJsonParser = express.json({ limit: '12mb' });
app.use((req, res, next) => {
  if (
    req.path === '/api/documents/generate/export' ||
    req.path === '/api/documents/advanced/regenerate-section'
  ) {
    return largeDocJsonParser(req, res, next);
  }
  return defaultJsonParser(req, res, next);
});

app.get('/health', getHealth);
app.use('/api', apiRateLimiter, requireCsrf, apiRoutes);
app.use(errorHandler);

app.listen(PORT, '0.0.0.0', async () => {
  const provider = getActiveProvider();
  console.log(`Gnanesh AI backend listening on http://0.0.0.0:${PORT} (provider=${provider})`);
  startReminderScheduler(30000);
  if (provider === 'ollama') {
    const settings = await getAllSettings();
    warmupOllamaModel(settings.ollamaUrl, settings.defaultModel);
  }
});
