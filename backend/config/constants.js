export const PORT = Number(process.env.PORT) || 3001;
export const AI_PROVIDER = (process.env.AI_PROVIDER || 'ollama').toLowerCase();
export const DEFAULT_OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
export const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'qwen2.5-coder:3b';
export const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
export const CORS_ORIGIN = process.env.CORS_ORIGIN || 'http://localhost:5173';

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
