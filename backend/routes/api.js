import express from 'express';
import multer from 'multer';
import { MAX_FILE_SIZE_BYTES, MAX_FILES_PER_UPLOAD } from '../config/constants.js';
import { getHealth } from '../controllers/healthController.js';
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

// Health & Ollama status
router.get('/health', getHealth);

// Chat & Conversation history
router.post('/chat', sendChatMessage);
router.post('/chat/upload-image', imageUpload.single('image'), uploadChatImage);
router.get('/images/:filename', serveGeneratedImage);
router.get('/conversations', listConversations);
router.get('/conversations/:id', getConversation);
router.patch('/conversations/:id', renameConversation);
router.delete('/conversations/:id', deleteConversation);

// Workspace file upload & AI analysis
router.post('/workspace/upload', upload.array('files', MAX_FILES_PER_UPLOAD), uploadWorkspaceFiles);
router.post('/workspace/analyze', analyzeWorkspace);

// Saved Projects
router.get('/projects', listProjects);
router.post('/projects', createProject);
router.put('/projects/:id', updateProject);
router.delete('/projects/:id', deleteProject);

// Settings
router.get('/settings', getSettings);
router.put('/settings', saveSettings);
router.post('/settings/test-connection', testOllamaConnection);

export default router;
