export const SUPPORTED_LANGUAGES = [
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'html', label: 'HTML / Vue / Svelte' },
  { id: 'css', label: 'CSS' },
  { id: 'scss', label: 'SCSS' },
  { id: 'php', label: 'PHP / WordPress' },
  { id: 'python', label: 'Python' },
  { id: 'json', label: 'JSON' },
  { id: 'sql', label: 'SQL' },
  { id: 'xml', label: 'XML' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'java', label: 'Java' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'go', label: 'Go' },
  { id: 'ruby', label: 'Ruby' },
  { id: 'shell', label: 'Shell / Bash' },
  { id: 'yaml', label: 'YAML' },
  { id: 'plaintext', label: 'Plain Text' },
];

const EXT_MAP = {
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
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.txt': 'plaintext',
};

export function detectLanguageFromFilename(name = '') {
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx === -1) return 'plaintext';
  const ext = name.slice(dotIdx).toLowerCase();
  return EXT_MAP[ext] || 'plaintext';
}

export function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'code.txt';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const ACCEPTED_FILE_EXTENSIONS =
  '.html,.htm,.css,.scss,.js,.jsx,.ts,.tsx,.php,.py,.json,.sql,.xml,.md,.java,.c,.cpp,.h,.hpp,.go,.rb,.vue,.svelte,.sh,.txt,.yaml,.yml';
