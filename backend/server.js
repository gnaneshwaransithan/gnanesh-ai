import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { CORS_ORIGIN, PORT } from './config/constants.js';
import apiRoutes from './routes/api.js';
import { errorHandler } from './middleware/errorHandler.js';
import { getAllSettings } from './database/db.js';
import { warmupOllamaModel } from './services/ollamaService.js';

const app = express();

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);
app.use(
  cors({
    origin: CORS_ORIGIN,
    credentials: true,
  })
);
app.use(express.json({ limit: '5mb' }));

app.use('/api', apiRoutes);
app.use(errorHandler);

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Gnanesh AI backend listening on http://127.0.0.1:${PORT}`);
  const settings = getAllSettings();
  warmupOllamaModel(settings.ollamaUrl, settings.defaultModel);
});
