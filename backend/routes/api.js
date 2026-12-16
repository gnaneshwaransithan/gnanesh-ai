import express from 'express';
import multer from 'multer';
import { MAX_FILE_SIZE_BYTES, MAX_FILES_PER_UPLOAD } from '../config/constants.js';
import { getHealth } from '../controllers/healthController.js';
import {
  getAuthStorage,
  getCsrf,
  getSession,
  googleAuthCallback,
  googleAuthExchange,
  googleAuthStart,
  login,
  logout,
  me,
  register,
} from '../controllers/authController.js';
import {
  deleteConversation,
  getConversation,
  listConversations,
  renameConversation,
  sendChatMessage,
} from '../controllers/chatController.js';
import { analyzeWorkspace, uploadWorkspaceFiles } from '../controllers/workspaceController.js';
import {
  createProject,
  deleteProject,
  listProjects,
  updateProject,
} from '../controllers/projectController.js';
import {
  getSettings,
  saveSettings,
  testOllamaConnection,
} from '../controllers/settingsController.js';
import {
  generateCloudflareImageHandler,
  serveGeneratedImage,
  uploadChatImage,
} from '../controllers/imageController.js';
import {
  askDocument,
  deleteDocument,
  deleteGeneratedDocument,
  downloadGeneratedDocument,
  exportGeneratedDocument,
  generateAdvancedDocumentHandler,
  getDocument,
  getDocumentFile,
  listDocuments,
  listGeneratedDocuments,
  planGeneratedDocument,
  regenerateDocumentSectionHandler,
  uploadDocument,
} from '../controllers/documentController.js';
import {
  auditWebsite,
  assistWriting,
  compareProducts,
  listTrackedProductsHandler,
  trackProductHandler,
  untrackProductHandler,
} from '../controllers/toolsController.js';
import {
  compareDocumentsHandler,
  comparePdfsHandler,
  convertFilesHandler,
} from '../controllers/compareConvertController.js';
import {
  checkDueRemindersHandler,
  completeReminderHandler,
  createReminderHandler,
  deleteReminderHandler,
  getReminderChannelsStatusHandler,
  listRemindersHandler,
  parseReminderHandler,
  subscribePushHandler,
  unsubscribePushHandler,
  updateReminderHandler,
} from '../controllers/reminderController.js';
import { MAX_DOCUMENT_SIZE_BYTES } from '../services/documentParser.js';
import {
  aiRateLimiter,
  authRateLimiter,
  requireAuth,
  requireAuthOrGuest,
  requireCentralPostgres,
} from '../middleware/auth.js';
import { limitConcurrentAi } from '../middleware/concurrency.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: MAX_FILES_PER_UPLOAD,
  },
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 4 * 1024 * 1024, // 4 MB max for reference images
    files: 1,
  },
});

const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOCUMENT_SIZE_BYTES, // 10 MB max for PDF/DOCX/TXT/XLSX
    files: 1,
  },
});

const compareUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOCUMENT_SIZE_BYTES, // 10 MB per file
    files: 20,
  },
});

// Public health check
router.get('/health', getHealth);

// Authentication, Guest Session & Google OAuth
router.get('/auth/session', getSession);
router.get('/auth/csrf', getCsrf);
router.post('/auth/register', authRateLimiter, requireCentralPostgres, register);
router.post('/auth/login', authRateLimiter, requireCentralPostgres, login);
router.post('/auth/logout', logout);
router.get('/auth/me', requireAuth, me);
router.get('/auth/storage', requireAuth, getAuthStorage);
router.get('/auth/google', requireCentralPostgres, googleAuthStart);
router.get('/auth/google/callback', requireCentralPostgres, googleAuthCallback);
router.post('/auth/google/exchange', authRateLimiter, requireCentralPostgres, googleAuthExchange);

// Chat & Conversation history (supports Guest Mode + Registered Users)
router.post('/chat', requireAuthOrGuest, aiRateLimiter, limitConcurrentAi(2), sendChatMessage);
router.post('/chat/upload-image', requireAuth, imageUpload.single('image'), uploadChatImage);
router.post(
  '/images/generate',
  requireAuth,
  aiRateLimiter,
  limitConcurrentAi(2),
  imageUpload.single('referenceImage'),
  generateCloudflareImageHandler
);
router.get('/images/:filename', requireAuth, serveGeneratedImage);
router.get('/conversations', requireAuthOrGuest, listConversations);
router.get('/conversations/:id', requireAuthOrGuest, getConversation);
router.patch('/conversations/:id', requireAuthOrGuest, renameConversation);
router.delete('/conversations/:id', requireAuthOrGuest, deleteConversation);

// Protected Workspace file upload & AI analysis
router.post(
  '/workspace/upload',
  requireAuth,
  upload.array('files', MAX_FILES_PER_UPLOAD),
  uploadWorkspaceFiles
);
router.post(
  '/workspace/analyze',
  requireAuth,
  aiRateLimiter,
  limitConcurrentAi(2),
  analyzeWorkspace
);

// Protected Saved Projects
router.get('/projects', requireAuth, listProjects);
router.post('/projects', requireAuth, createProject);
router.put('/projects/:id', requireAuth, updateProject);
router.delete('/projects/:id', requireAuth, deleteProject);

// Protected User Settings
router.get('/settings', requireAuth, getSettings);
router.put('/settings', requireAuth, saveSettings);
router.post('/settings/test-connection', requireAuth, testOllamaConnection);

// Protected Document AI & Document Studio
router.post('/documents/upload', requireAuth, docUpload.single('document'), uploadDocument);
router.get('/documents', requireAuth, listDocuments);
router.get('/documents/generated', requireAuth, listGeneratedDocuments);
router.get('/documents/generated/:id/download', requireAuth, downloadGeneratedDocument);
router.delete('/documents/generated/:id', requireAuth, deleteGeneratedDocument);
router.post(
  '/documents/generate/plan',
  requireAuth,
  aiRateLimiter,
  limitConcurrentAi(2),
  planGeneratedDocument
);
router.post('/documents/generate/export', requireAuth, exportGeneratedDocument);
router.post(
  '/documents/advanced/generate',
  requireAuth,
  aiRateLimiter,
  limitConcurrentAi(2),
  generateAdvancedDocumentHandler
);
router.post(
  '/documents/advanced/regenerate-section',
  requireAuth,
  aiRateLimiter,
  limitConcurrentAi(2),
  regenerateDocumentSectionHandler
);
router.post('/documents/ask', requireAuth, aiRateLimiter, limitConcurrentAi(2), askDocument);
router.get('/documents/:id/file', requireAuth, getDocumentFile);
router.get('/documents/:id', requireAuth, getDocument);
router.delete('/documents/:id', requireAuth, deleteDocument);

// Protected Tools: Website Auditor, Language & Writing, Product Price Comparison
router.post('/tools/audit-website', requireAuth, aiRateLimiter, limitConcurrentAi(2), auditWebsite);
router.post('/tools/writing', requireAuth, aiRateLimiter, limitConcurrentAi(2), assistWriting);
router.post('/tools/price-compare', requireAuth, aiRateLimiter, limitConcurrentAi(2), compareProducts);
router.post('/tools/products/track', requireAuth, trackProductHandler);
router.get('/tools/products/tracked', requireAuth, listTrackedProductsHandler);
router.delete('/tools/products/tracked/:id', requireAuth, untrackProductHandler);

// Protected Compare & Convert Studio
router.post('/tools/compare/pdfs', requireAuth, compareUpload.array('files', 2), comparePdfsHandler);
router.post('/tools/compare/documents', requireAuth, compareUpload.array('files', 2), compareDocumentsHandler);
router.post('/tools/convert', requireAuth, compareUpload.array('files', 20), convertFilesHandler);

// Protected Smart Reminders
router.get('/reminders/channels', requireAuth, getReminderChannelsStatusHandler);
router.post('/reminders/push/subscribe', requireAuth, subscribePushHandler);
router.post('/reminders/push/unsubscribe', requireAuth, unsubscribePushHandler);
router.post('/reminders/parse', requireAuth, parseReminderHandler);
router.get('/reminders', requireAuth, listRemindersHandler);
router.post('/reminders', requireAuth, createReminderHandler);
router.put('/reminders/:id', requireAuth, updateReminderHandler);
router.post('/reminders/:id/complete', requireAuth, completeReminderHandler);
router.delete('/reminders/:id', requireAuth, deleteReminderHandler);
router.post('/reminders/check-due', requireAuth, checkDueRemindersHandler);

export default router;
