import express from 'express';
import multer from 'multer';
import { MAX_FILE_SIZE_BYTES, MAX_FILES_PER_UPLOAD } from '../config/constants.js';
import { getHealth } from '../controllers/healthController.js';
import {
  claimGuestData,
  getCsrf,
  getSession,
  googleAuthCallback,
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
import { serveGeneratedImage, uploadChatImage } from '../controllers/imageController.js';
import {
  askDocument,
  deleteDocument,
  deleteGeneratedDocument,
  downloadGeneratedDocument,
  exportGeneratedDocument,
  generateAdvancedDocumentHandler,
  getDocument,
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
} from '../controllers/toolsController.js';
import { MAX_DOCUMENT_SIZE_BYTES } from '../services/documentParser.js';
import {
  aiRateLimiter,
  authRateLimiter,
  requireAuth,
  requireAuthOrGuest,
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

// Public health check
router.get('/health', getHealth);

// Authentication, Guest Session & Google OAuth
router.get('/auth/session', getSession);
router.get('/auth/csrf', getCsrf);
router.post('/auth/register', authRateLimiter, register);
router.post('/auth/login', authRateLimiter, login);
router.post('/auth/logout', logout);
router.get('/auth/me', requireAuth, me);
router.post('/auth/claim-guest', requireAuth, claimGuestData);
router.get('/auth/google', googleAuthStart);
router.get('/auth/google/callback', googleAuthCallback);

// Chat & Conversation history (supports Guest Mode + Registered Users)
router.post('/chat', requireAuthOrGuest, aiRateLimiter, limitConcurrentAi(2), sendChatMessage);
router.post('/chat/upload-image', requireAuth, imageUpload.single('image'), uploadChatImage);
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
router.get('/documents/:id', requireAuth, getDocument);
router.delete('/documents/:id', requireAuth, deleteDocument);

// Protected Tools: Website Auditor, Language & Writing, Product Price Comparison
router.post('/tools/audit-website', requireAuth, aiRateLimiter, limitConcurrentAi(2), auditWebsite);
router.post('/tools/writing', requireAuth, aiRateLimiter, limitConcurrentAi(2), assistWriting);
router.post('/tools/price-compare', requireAuth, aiRateLimiter, limitConcurrentAi(2), compareProducts);

export default router;
