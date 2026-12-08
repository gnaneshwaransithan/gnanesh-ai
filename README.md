# CodeMate AI — Your Personal AI Coding Assistant

A local-first, privacy-preserving AI coding assistant built for **English, Tamil (தமிழ்), and Tanglish (Tamil + English)** developer workflows. Powered by **React + Vite + Monaco Editor**, **Node.js + Express**, **SQLite**, and **local Ollama (`qwen3:4b`)** — with zero paid cloud APIs or subscriptions.

---

## Features

### Mode 1: AI Chat Assistant
- Understands coding questions naturally in **English**, **Tamil**, and **Tanglish** (e.g., *"Indha code-la irukkura bug-ah fix pannu"*, *"Enakku full updated code kudu"*).
- Paste code or attach multiple source files directly in chat.
- Persistent conversation history stored locally in **SQLite**.
- Token-by-token streaming responses with collapsible Qwen3 reasoning (`<think>`) blocks.
- One-click **Copy** on every generated code block.

### Mode 2: Advanced Coding Workspace
- **Monaco Editor** (`vs-dark` theme) with syntax highlighting and automatic language detection.
- **Multi-file Explorer**: Create, upload, switch, and manage multiple source files together while preserving cross-file context.
- **Supported Extensions**: `.html`, `.css`, `.scss`, `.js`, `.jsx`, `.ts`, `.tsx`, `.php`, `.py`, `.json`, `.sql`, `.xml`, `.md`, `.java`, `.c`, `.cpp`, `.go`, `.rb`, `.vue`, `.svelte`, `.sh`, `.yaml`, `.yml`, `.txt`.
- **AI Actions**: Analyze, Debug, Modify, Explain, Refactor.
- **Before / After Diff Viewer**: Side-by-side Monaco `DiffEditor` with **Apply** and **Download** actions.
- **Saved Projects**: Save and reopen multi-file workspaces in SQLite.

### Safety & Local-First Design
- Uploaded files are validated by extension, size (max 512 KB per file, 15 files per upload), and binary content checks.
- Uploaded code is never executed automatically.
- All AI inference runs locally via Ollama (`127.0.0.1:11434`).

---

## Project Structure

```text
.
├── package.json                 # Root scripts (install:all, dev, build, start)
├── README.md
├── backend/
│   ├── package.json             # Express, better-sqlite3, multer, cors, helmet
│   ├── .env.example             # Environment variables template
│   ├── server.js                # Express app entry point
│   ├── config/
│   │   └── constants.js         # Ports, Ollama defaults, allowed file extensions
│   ├── database/
│   │   └── db.js                # SQLite schema & settings persistence
│   ├── middleware/
│   │   └── errorHandler.js      # Multer & API error handling
│   ├── routes/
│   │   └── api.js               # REST + SSE endpoints under /api
│   ├── controllers/
│   │   ├── healthController.js
│   │   ├── chatController.js
│   │   ├── workspaceController.js
│   │   ├── projectController.js
│   │   └── settingsController.js
│   ├── services/
│   │   └── ollamaService.js     # Ollama /api/tags & streaming /api/chat client
│   └── utils/
│       ├── fileValidator.js     # Safe file validation & language detection
│       └── systemPrompt.js      # Tamil / Tanglish / English coding system rules
└── frontend/
    ├── package.json             # React 18, Vite, Monaco Editor, Lucide icons
    ├── index.html
    ├── vite.config.js           # Vite dev server + /api proxy to :3001
    └── src/
        ├── main.jsx
        ├── App.jsx              # Root dashboard state & navigation
        ├── styles/
        │   └── theme.css        # Dark-first developer UI theme
        ├── services/
        │   └── api.js           # REST & SSE streaming client
        ├── utils/
        │   └── languageUtils.js # Language detection & safe file download
        ├── components/
        │   ├── Sidebar.jsx
        │   └── MarkdownRenderer.jsx
        └── pages/
            ├── ChatPage.jsx
            ├── WorkspacePage.jsx
            ├── ProjectsPage.jsx
            └── SettingsPage.jsx
```

---

## Setup Instructions (macOS / Apple Silicon M4 16GB)

### 1. Install Prerequisites
- **Node.js 20 LTS or newer** (includes `npm`):
  ```bash
  brew install node
  ```
- **Ollama** (local AI runtime):
  Download from [https://ollama.com/download](https://ollama.com/download) or install via Homebrew:
  ```bash
  brew install ollama
  ```

### 2. Pull the Local AI Model (`qwen3:4b`)
Start Ollama and download `qwen3:4b` (recommended for 16GB RAM Apple Silicon Macs — ~2.5–3 GB quantized):
```bash
ollama serve
```
In another terminal:
```bash
ollama pull qwen3:4b
```

### 3. Install Project Dependencies
From the project root directory:
```bash
npm run install:all
```

*(Optional)* Copy `backend/.env.example` to `backend/.env` if you want to customize `PORT` or `OLLAMA_URL`.

### 4. Start CodeMate AI
Run both the backend (`http://127.0.0.1:3001`) and frontend (`http://localhost:5173`) together:
```bash
npm run dev
```
Open **http://localhost:5173** in your browser.

### Production Build
```bash
npm run build
npm start
```

---

## Known Limitations
- Requires **Node.js**, **npm**, and **Ollama** to be installed locally on the host machine.
- Local `qwen3:4b` context window is finite; very large multi-file projects should keep only relevant files open in the workspace for best speed and accuracy.
- Code execution / test runner is intentionally omitted for safety; CodeMate AI never executes uploaded code automatically.

## Future Improvements
- Multi-file simultaneous diff apply in the Coding Workspace.
- Export/import full conversation history as Markdown.
- Optional sandboxed linter/formatter integration (e.g., Prettier/ESLint).
