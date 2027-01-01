import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

export const PORT = Number(process.env.PORT) || 3001;
export const NODE_ENV = process.env.NODE_ENV || 'development';
export const AI_PROVIDER = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
export const DEFAULT_OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
export const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'qwen2.5-coder:3b';
export const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
export const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || '';
export const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
export const CORS_ORIGIN = process.env.CORS_ORIGIN || 'http://localhost:5173';
export const DATABASE_URL = process.env.DATABASE_URL || '';
export const JWT_SECRET =
  process.env.JWT_SECRET ||
  (NODE_ENV === 'production' ? '' : 'dev-only-insecure-secret-change-in-production');
export const AUTH_COOKIE_NAME = 'gnanesh_token';
export const CSRF_COOKIE_NAME = 'gnanesh_csrf';
export const GUEST_COOKIE_NAME = 'gnanesh_guest';
export const OAUTH_STATE_COOKIE_NAME = 'gnanesh_oauth_state';
export const GUEST_DAILY_LIMIT = Number(process.env.GUEST_DAILY_LIMIT) || 15;
export const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
export const GOOGLE_REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3001/api/auth/google/callback';
export const MAX_CHAT_MESSAGE_CHARS = 32000;
export const MAX_WORKSPACE_TOTAL_CHARS = 250000;

export const MAX_FILE_SIZE_BYTES = 512 * 1024; // 512 KB per source file
export const MAX_FILES_PER_UPLOAD = 15;

export const ALLOWED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.php',
  '.py',
  '.json',
  '.sql',
  '.xml',
  '.md',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.go',
  '.rb',
  '.vue',
  '.svelte',
  '.sh',
  '.txt',
  '.yaml',
  '.yml',
]);

export const EXTENSION_TO_LANGUAGE = {
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.php': 'php',
  '.py': 'python',
  '.json': 'json',
  '.sql': 'sql',
  '.xml': 'xml',
  '.md': 'markdown',
  '.java': 'java',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
  '.hpp': 'cpp',
  '.go': 'go',
  '.rb': 'ruby',
  '.vue': 'html',
  '.svelte': 'html',
  '.sh': 'shell',
  '.txt': 'plaintext',
  '.yaml': 'yaml',
  '.yml': 'yaml',
};
