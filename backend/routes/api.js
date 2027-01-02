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
  generatePhoenixImageHandler,
  getPhoenixUsageHandler,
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
  getWebsiteAuditJobStatus,
  startWebsiteAuditJob,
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
import {
  approveUserHandler,
  banUserHandler,
  connectGoogleFormHandler,
  connectGoogleSheetHandler,
  createJobHandler,
  createUserHandler,
  deleteCandidateHandler,
  deleteUserHandler,
  disconnectGoogleSheetHandler,
  downloadCandidatePdfHandler,
  downloadCandidateReportPdfHandler,
  exportCandidatesExcelHandler,
  getAdminOverviewHandler,
  getCandidateHandler,
  getGoogleSheetStatusHandler,
  listAuditLogsHandler,
  listCandidatesHandler,
  listJobsHandler,
  listUsersHandler,
  reconnectCentralizedGoogleFormHandler,
  rejectUserHandler,
  restoreUserHandler,
  retryCandidateHandler,
  suspendUserHandler,
  syncGoogleSheetNowHandler,
  updateDecisionHandler,
  updateUserEmailHandler,
  updateUserRoleHandler,
  updateUserStatusHandler,
  uploadResumesHandler,
} from '../controllers/resumeShortlisterController.js';
import {
  bootstrapNotesHandler,
  createNoteFolderHandler,
  createNoteItemHandler,
  deleteNoteFolderHandler,
  deleteNoteItemHandler,
  downloadNoteFileHandler,
  getNoteItemHandler,
  listNoteFoldersHandler,
  listNoteItemsHandler,
  updateNoteFolderHandler,
  updateNoteItemHandler,
  uploadNoteFilesHandler,
} from '../controllers/notesController.js';
import { MAX_DOCUMENT_SIZE_BYTES } from '../services/documentParser.js';
import { MAX_NOTE_FILE_BYTES } from '../services/notesService.js';
import { MAX_RESUME_SIZE_BYTES } from '../services/resumeShortlisterService.js';
import {
  compareSecurityScansHandler,
  deleteSecurityScanHandler,
  downloadSecurityReportPdfHandler,
  getSecurityScanHandler,
  listSecurityScansHandler,
  runSecurityScanHandler,
} from '../controllers/securityAuditorController.js';
import {
  cancelDesignAuditHandler,
  captureDesignPageScreenshotHandler,
  deleteDesignHistoryItemHandler,
  discoverDesignPagesHandler,
  downloadDesignReportPdfHandler,
  generateDesignAiFixHandler,
  getDesignAuditStatusHandler,
  getDesignHistoryItemHandler,
  listDesignHistoryHandler,
  resumeDesignAuditHandler,
  retryFailedDesignPagesHandler,
  startDesignAuditHandler,
} from '../controllers/designInspectorController.js';
import {
  aiRateLimiter,
  authRateLimiter,
  oauthStartRateLimiter,
  registerRateLimiter,
  requireAuth,
  requireAuthOrGuest,
  requireCentralPostgres,
  requireNotViewer,
  requirePrimaryMainAdmin,
  securityScanRateLimiter,
  uploadRateLimiter,
} from '../middleware/auth.js';
import { limitConcurrentAi } from '../middleware/concurrency.js';

const router = express.Router();

function enforceTotalUploadBytes(maxTotalBytes, label = 'files') {
  return (req, res, next) => {
    const files = Array.isArray(req.files)
      ? req.files
      : req.file
        ? [req.file]
        : [];
    const totalBytes = files.reduce((sum, f) => sum + Number(f?.size || f?.buffer?.length || 0), 0);
    if (totalBytes > maxTotalBytes) {
      return res.status(400).json({
        error: `Combined ${label} upload size exceeds the ${Math.round(maxTotalBytes / (1024 * 1024))} MB limit.`,
      });
    }
    return next();
  };
}

const noteUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_NOTE_FILE_BYTES, // 10 MB per file
    files: 5,
  },
});

const resumeUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_RESUME_SIZE_BYTES,
    files: 10,
  },
});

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
    files: 10,
  },
});

// Public health check
router.get('/health', getHealth);

// Authentication, Guest Session & Google OAuth
router.get('/auth/session', getSession);
router.get('/auth/csrf', getCsrf);
router.post('/auth/register', registerRateLimiter, authRateLimiter, requireCentralPostgres, register);
router.post('/auth/login', authRateLimiter, requireCentralPostgres, login);
router.post('/auth/logout', logout);
router.get('/auth/me', requireAuth, me);
router.get('/auth/storage', requireAuth, getAuthStorage);
router.get('/auth/google', oauthStartRateLimiter, requireCentralPostgres, googleAuthStart);
router.get('/auth/google/callback', requireCentralPostgres, googleAuthCallback);
router.post('/auth/google/exchange', authRateLimiter, requireCentralPostgres, googleAuthExchange);

// Chat & Conversation history (supports Guest Mode + Registered Users)
router.post('/chat', requireAuthOrGuest, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), sendChatMessage);
router.post('/chat/upload-image', requireAuth, requireNotViewer, uploadRateLimiter, imageUpload.single('image'), uploadChatImage);
router.get('/images/usage', requireAuth, getPhoenixUsageHandler);
router.post(
  '/images/generate',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  aiRateLimiter,
  limitConcurrentAi(2),
  imageUpload.single('referenceImage'),
  generatePhoenixImageHandler
);
router.get('/images/:filename', requireAuth, serveGeneratedImage);
router.get('/conversations', requireAuthOrGuest, listConversations);
router.get('/conversations/:id', requireAuthOrGuest, getConversation);
router.patch('/conversations/:id', requireAuthOrGuest, requireNotViewer, renameConversation);
router.delete('/conversations/:id', requireAuthOrGuest, requireNotViewer, deleteConversation);

const largeDocJsonParser = express.json({ limit: '12mb' });

// Protected Workspace file upload & AI analysis
router.post(
  '/workspace/upload',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  upload.array('files', MAX_FILES_PER_UPLOAD),
  uploadWorkspaceFiles
);
router.post(
  '/workspace/analyze',
  requireAuth,
  requireNotViewer,
  aiRateLimiter,
  limitConcurrentAi(2),
  analyzeWorkspace
);

// Protected Saved Projects
router.get('/projects', requireAuth, listProjects);
router.post('/projects', requireAuth, requireNotViewer, createProject);
router.put('/projects/:id', requireAuth, requireNotViewer, updateProject);
router.delete('/projects/:id', requireAuth, requireNotViewer, deleteProject);

// Protected User Settings
router.get('/settings', requireAuth, getSettings);
router.put('/settings', requireAuth, requireNotViewer, saveSettings);
router.post('/settings/test-connection', requireAuth, requireNotViewer, testOllamaConnection);

// Protected Document AI & Document Studio
router.post('/documents/upload', requireAuth, requireNotViewer, uploadRateLimiter, docUpload.single('document'), uploadDocument);
router.get('/documents', requireAuth, listDocuments);
router.get('/documents/generated', requireAuth, listGeneratedDocuments);
router.get('/documents/generated/:id/download', requireAuth, downloadGeneratedDocument);
router.delete('/documents/generated/:id', requireAuth, requireNotViewer, deleteGeneratedDocument);
router.post(
  '/documents/generate/plan',
  requireAuth,
  requireNotViewer,
  aiRateLimiter,
  limitConcurrentAi(2),
  planGeneratedDocument
);
router.post(
  '/documents/generate/export',
  requireAuth,
  requireNotViewer,
  largeDocJsonParser,
  aiRateLimiter,
  limitConcurrentAi(1),
  exportGeneratedDocument
);
router.post(
  '/documents/advanced/generate',
  requireAuth,
  requireNotViewer,
  aiRateLimiter,
  limitConcurrentAi(2),
  generateAdvancedDocumentHandler
);
router.post(
  '/documents/advanced/regenerate-section',
  requireAuth,
  requireNotViewer,
  largeDocJsonParser,
  aiRateLimiter,
  limitConcurrentAi(2),
  regenerateDocumentSectionHandler
);
router.post('/documents/ask', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), askDocument);
router.get('/documents/:id/file', requireAuth, getDocumentFile);
router.get('/documents/:id', requireAuth, getDocument);
router.delete('/documents/:id', requireAuth, requireNotViewer, deleteDocument);

// Protected Tools: Website Auditor, Language & Writing, Product Price Comparison
router.post('/tools/audit-website', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), auditWebsite);
router.post('/tools/audit-website/jobs', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), startWebsiteAuditJob);
router.get('/tools/audit-website/jobs/:jobId', requireAuth, getWebsiteAuditJobStatus);

// Protected AI Security Auditor (strict SSRF protection, user ownership, scan rate limit)
router.post('/security-auditor/scan', requireAuth, requireNotViewer, securityScanRateLimiter, limitConcurrentAi(2), runSecurityScanHandler);
router.get('/security-auditor/scans', requireAuth, listSecurityScansHandler);
router.get('/security-auditor/scans/compare', requireAuth, compareSecurityScansHandler);
router.get('/security-auditor/scans/:id', requireAuth, getSecurityScanHandler);
router.get('/security-auditor/scans/:id/report.pdf', requireAuth, downloadSecurityReportPdfHandler);
router.delete('/security-auditor/scans/:id', requireAuth, requireNotViewer, deleteSecurityScanHandler);

// Website Design Inspector routes (SSRF-protected discovery, multi-viewport audit, history, resume/retry, AI fix)
router.post('/design-inspector/discover', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), discoverDesignPagesHandler);
router.post('/design-inspector/jobs', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), startDesignAuditHandler);
router.get('/design-inspector/jobs/:jobId', requireAuth, getDesignAuditStatusHandler);
router.post('/design-inspector/jobs/:jobId/cancel', requireAuth, requireNotViewer, cancelDesignAuditHandler);
router.post('/design-inspector/screenshot', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), captureDesignPageScreenshotHandler);
router.get('/design-inspector/history', requireAuth, listDesignHistoryHandler);
router.get('/design-inspector/history/:id', requireAuth, getDesignHistoryItemHandler);
router.delete('/design-inspector/history/:id', requireAuth, requireNotViewer, deleteDesignHistoryItemHandler);
router.post('/design-inspector/history/:id/resume', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), resumeDesignAuditHandler);
router.post('/design-inspector/history/:id/retry-failed', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), retryFailedDesignPagesHandler);
router.post('/design-inspector/ai-fix', requireAuth, requireNotViewer, aiRateLimiter, generateDesignAiFixHandler);
router.post('/design-inspector/report.pdf', requireAuth, largeDocJsonParser, downloadDesignReportPdfHandler);
router.post('/tools/writing', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), assistWriting);
router.post('/tools/price-compare', requireAuth, requireNotViewer, aiRateLimiter, limitConcurrentAi(2), compareProducts);
router.post('/tools/products/track', requireAuth, requireNotViewer, trackProductHandler);
router.get('/tools/products/tracked', requireAuth, listTrackedProductsHandler);
router.delete('/tools/products/tracked/:id', requireAuth, requireNotViewer, untrackProductHandler);

// Protected Compare & Convert Studio
router.post(
  '/tools/compare/pdfs',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  compareUpload.array('files', 2),
  enforceTotalUploadBytes(20 * 1024 * 1024, 'PDF comparison'),
  comparePdfsHandler
);
router.post(
  '/tools/compare/documents',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  compareUpload.array('files', 2),
  enforceTotalUploadBytes(20 * 1024 * 1024, 'document comparison'),
  compareDocumentsHandler
);
router.post(
  '/tools/convert',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  compareUpload.array('files', 10),
  enforceTotalUploadBytes(35 * 1024 * 1024, 'conversion'),
  convertFilesHandler
);

// Protected Smart Reminders
router.get('/reminders/channels', requireAuth, getReminderChannelsStatusHandler);
router.post('/reminders/push/subscribe', requireAuth, requireNotViewer, subscribePushHandler);
router.post('/reminders/push/unsubscribe', requireAuth, requireNotViewer, unsubscribePushHandler);
router.post('/reminders/parse', requireAuth, requireNotViewer, parseReminderHandler);
router.get('/reminders', requireAuth, listRemindersHandler);
router.post('/reminders', requireAuth, requireNotViewer, createReminderHandler);
router.put('/reminders/:id', requireAuth, requireNotViewer, updateReminderHandler);
router.post('/reminders/:id/complete', requireAuth, requireNotViewer, completeReminderHandler);
router.delete('/reminders/:id', requireAuth, requireNotViewer, deleteReminderHandler);
router.post('/reminders/check-due', requireAuth, requireNotViewer, checkDueRemindersHandler);

// Protected Personal Notes & File Manager
router.get('/notes/bootstrap', requireAuth, bootstrapNotesHandler);
router.get('/notes/folders', requireAuth, listNoteFoldersHandler);
router.post('/notes/folders', requireAuth, requireNotViewer, createNoteFolderHandler);
router.patch('/notes/folders/:id', requireAuth, requireNotViewer, updateNoteFolderHandler);
router.delete('/notes/folders/:id', requireAuth, requireNotViewer, deleteNoteFolderHandler);
router.get('/notes/items', requireAuth, listNoteItemsHandler);
router.get('/notes/items/:id', requireAuth, getNoteItemHandler);
router.post('/notes/items', requireAuth, requireNotViewer, createNoteItemHandler);
router.patch('/notes/items/:id', requireAuth, requireNotViewer, updateNoteItemHandler);
router.delete('/notes/items/:id', requireAuth, requireNotViewer, deleteNoteItemHandler);
router.post(
  '/notes/upload',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  noteUpload.array('files', 5),
  enforceTotalUploadBytes(25 * 1024 * 1024, 'Notes file'),
  uploadNoteFilesHandler
);
router.get('/notes/items/:id/file', requireAuth, downloadNoteFileHandler);

// Protected Resume Shortlister
router.get('/shortlister/jobs', requireAuth, listJobsHandler);
router.post('/shortlister/jobs', requireAuth, requireNotViewer, createJobHandler);
router.get('/shortlister/candidates', requireAuth, listCandidatesHandler);
router.get('/shortlister/candidates/:id', requireAuth, getCandidateHandler);
router.post(
  '/shortlister/upload',
  requireAuth,
  requireNotViewer,
  uploadRateLimiter,
  aiRateLimiter,
  resumeUpload.array('resumes', 10),
  enforceTotalUploadBytes(30 * 1024 * 1024, 'resume PDF'),
  uploadResumesHandler
);
router.post('/shortlister/candidates/:id/retry', requireAuth, requireNotViewer, aiRateLimiter, retryCandidateHandler);
router.patch('/shortlister/candidates/:id/decision', requireAuth, requireNotViewer, updateDecisionHandler);
router.delete('/shortlister/candidates/:id', requireAuth, requirePrimaryMainAdmin, deleteCandidateHandler);
router.get('/shortlister/candidates/:id/pdf', requireAuth, downloadCandidatePdfHandler);
router.get('/shortlister/candidates/:id/report.pdf', requireAuth, downloadCandidateReportPdfHandler);
router.get('/shortlister/export.xlsx', requireAuth, exportCandidatesExcelHandler);

// Primary Main Admin-Only Panel, Account Lifecycle Management, Audit Logs & Centralized Google Form Integration
router.get('/admin/overview', requireAuth, requirePrimaryMainAdmin, getAdminOverviewHandler);
router.get('/admin/users', requireAuth, requirePrimaryMainAdmin, listUsersHandler);
router.post('/admin/users', requireAuth, requirePrimaryMainAdmin, createUserHandler);
router.post('/admin/users/:id/approve', requireAuth, requirePrimaryMainAdmin, approveUserHandler);
router.post('/admin/users/:id/reject', requireAuth, requirePrimaryMainAdmin, rejectUserHandler);
router.post('/admin/users/:id/suspend', requireAuth, requirePrimaryMainAdmin, suspendUserHandler);
router.post('/admin/users/:id/ban', requireAuth, requirePrimaryMainAdmin, banUserHandler);
router.post('/admin/users/:id/restore', requireAuth, requirePrimaryMainAdmin, restoreUserHandler);
router.delete('/admin/users/:id', requireAuth, requirePrimaryMainAdmin, deleteUserHandler);
router.patch('/admin/users/:id/email', requireAuth, requirePrimaryMainAdmin, updateUserEmailHandler);
router.patch('/admin/users/:id/role', requireAuth, requirePrimaryMainAdmin, updateUserRoleHandler);
router.patch('/admin/users/:id/status', requireAuth, requirePrimaryMainAdmin, updateUserStatusHandler);
router.get('/admin/audit-logs', requireAuth, requirePrimaryMainAdmin, listAuditLogsHandler);
router.get('/shortlister/google-sheet/status', requireAuth, requirePrimaryMainAdmin, getGoogleSheetStatusHandler);
router.post('/shortlister/google-sheet/connect', requireAuth, requirePrimaryMainAdmin, connectGoogleSheetHandler);
router.post('/shortlister/google-form/connect', requireAuth, requirePrimaryMainAdmin, connectGoogleFormHandler);
router.post(
  '/shortlister/google-form/reconnect',
  requireAuth,
  requirePrimaryMainAdmin,
  reconnectCentralizedGoogleFormHandler
);
router.post(
  '/shortlister/google-sheet/connections/:id/sync',
  requireAuth,
  requirePrimaryMainAdmin,
  syncGoogleSheetNowHandler
);
router.delete(
  '/shortlister/google-sheet/connections/:id',
  requireAuth,
  requirePrimaryMainAdmin,
  disconnectGoogleSheetHandler
);

export default router;
