import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  File,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Image as ImageIcon,
  LayoutGrid,
  Lightbulb,
  Link2,
  List,
  Loader2,
  Pencil,
  Plus,
  Save,
  Search,
  Sparkles,
  Star,
  StickyNote,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';

const STORAGE_QUOTA_DISPLAY_BYTES = 50 * 1024 * 1024; // 50 MB visual quota reference for personal library

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatRelativeTime(iso) {
  if (!iso) return 'recently';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'yesterday';
  if (diffDay < 30) return `${diffDay}d ago`;
  return formatDate(iso);
}

function isModifiedToday(iso) {
  if (!iso) return false;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

function safeHref(url) {
  try {
    const p = new URL(url);
    return p.protocol === 'http:' || p.protocol === 'https:' ? p.href : null;
  } catch {
    return null;
  }
}

const FOLDER_STYLE_BY_SLUG = {
  prompts: { bg: '#7C3AED', soft: '#F3EEFF', color: '#7C3AED' },
  images: { bg: '#8B5CF6', soft: '#F2EEFE', color: '#7E4FF2' },
  documents: { bg: '#2563EB', soft: '#EAF2FF', color: '#2563EB' },
  'code-snippets': { bg: '#0891B2', soft: '#E6F7FA', color: '#0891B2' },
  ideas: { bg: '#F59E0B', soft: '#FEF6E7', color: '#D97706' },
  others: { bg: '#64748B', soft: '#F1F5F9', color: '#64748B' },
};

const CUSTOM_FOLDER_PALETTE = [
  { bg: '#6366F1', soft: '#EEF0FF', color: '#4F46E5' },
  { bg: '#0EA5E9', soft: '#E0F2FE', color: '#0284C7' },
  { bg: '#10B981', soft: '#E6F8F3', color: '#059669' },
  { bg: '#EC4899', soft: '#FCE7F3', color: '#DB2777' },
];

function getFolderStyle(folder) {
  if (folder?.slug && FOLDER_STYLE_BY_SLUG[folder.slug]) {
    return FOLDER_STYLE_BY_SLUG[folder.slug];
  }
  const key = String(folder?.name || folder?.id || '');
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) % CUSTOM_FOLDER_PALETTE.length;
  }
  return CUSTOM_FOLDER_PALETTE[Math.abs(hash)] || CUSTOM_FOLDER_PALETTE[0];
}

function FolderGlyph({ icon, size = 16, open = false, color }) {
  const props = { size, color };
  if (icon === 'sparkles') return <Sparkles {...props} />;
  if (icon === 'image') return <ImageIcon {...props} />;
  if (icon === 'file-text') return <FileText {...props} />;
  if (icon === 'code') return <Code2 {...props} />;
  if (icon === 'lightbulb') return <Lightbulb {...props} />;
  return open ? <FolderOpen {...props} /> : <Folder {...props} />;
}

const ITEM_TYPE_META = {
  note: { label: 'Note', activityLabel: 'Note', color: '#0D9488', bg: '#E6F8F5', tagBg: '#E6F8F5', Icon: StickyNote },
  prompt: { label: 'Prompt', activityLabel: 'AI Prompt', color: '#7C3AED', bg: '#F2EEFE', tagBg: '#EEF0FF', Icon: Sparkles },
  link: { label: 'Link', activityLabel: 'Link', color: '#0284C7', bg: '#E0F2FE', tagBg: '#E0F2FE', Icon: Link2 },
  image: { label: 'Image', activityLabel: 'Image', color: '#7C3AED', bg: '#F3EEFF', tagBg: '#F1EDFE', Icon: ImageIcon },
  document: { label: 'Document', activityLabel: 'Document', color: '#2563EB', bg: '#EAF2FF', tagBg: '#E8F1FF', Icon: FileText },
  code: { label: 'Code', activityLabel: 'Code Snippet', color: '#0891B2', bg: '#E6F7FA', tagBg: '#E6F7FA', Icon: Code2 },
  archive: { label: 'Archive', activityLabel: 'Archive', color: '#475569', bg: '#F1F5F9', tagBg: '#F1F5F9', Icon: Archive },
  file: { label: 'File', activityLabel: 'File', color: '#64748B', bg: '#F1F5F9', tagBg: '#F1F5F9', Icon: File },
};

function getItemMeta(itemType) {
  return ITEM_TYPE_META[itemType] || ITEM_TYPE_META.file;
}

const TAG_CHIP_STYLES = [
  { bg: '#EEF0FF', color: '#5B4FE8' },
  { bg: '#E6F4FF', color: '#2563EB' },
  { bg: '#E6F8F5', color: '#0D9488' },
  { bg: '#F3EEFF', color: '#7C3AED' },
  { bg: '#FEF6E7', color: '#B45309' },
];

function getTagStyle(tag) {
  const s = String(tag || '').toLowerCase();
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) hash = (hash * 31 + s.charCodeAt(i)) % TAG_CHIP_STYLES.length;
  return TAG_CHIP_STYLES[Math.abs(hash)] || TAG_CHIP_STYLES[0];
}

const TYPE_FILTERS = [
  { id: 'all', label: 'All Types' },
  { id: 'prompt', label: 'Prompts' },
  { id: 'note', label: 'Notes' },
  { id: 'code', label: 'Code' },
  { id: 'document', label: 'Documents' },
  { id: 'image', label: 'Images' },
  { id: 'link', label: 'Links' },
  { id: 'archive', label: 'Archives' },
];

const SORT_OPTIONS = [
  { id: 'updated_desc', label: 'Newest Modified', sortBy: 'updated_at', sortDir: 'desc' },
  { id: 'updated_asc', label: 'Oldest Modified', sortBy: 'updated_at', sortDir: 'asc' },
  { id: 'name_asc', label: 'Name (A–Z)', sortBy: 'name', sortDir: 'asc' },
  { id: 'type_asc', label: 'By Type', sortBy: 'type', sortDir: 'asc' },
];

function StorageDonut({ segments, totalLabel }) {
  const radius = 26;
  const stroke = 9;
  const circumference = 2 * Math.PI * radius;
  const positive = segments.filter((s) => s.value > 0);
  const sum = positive.reduce((acc, s) => acc + s.value, 0);

  let offset = 0;
  return (
    <div className="notes-donut-wrap">
      <svg viewBox="0 0 70 70" className="notes-donut-svg" aria-label="Storage breakdown chart">
        <circle
          cx="35"
          cy="35"
          r={radius}
          fill="none"
          stroke="var(--notes-track)"
          strokeWidth={stroke}
        />
        {sum > 0 &&
          positive.map((seg) => {
            const frac = seg.value / sum;
            const dash = Math.max(2, frac * circumference);
            const currOffset = offset;
            offset += dash;
            return (
              <circle
                key={seg.key}
                cx="35"
                cy="35"
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth={stroke}
                strokeDasharray={`${dash} ${circumference}`}
                strokeDashoffset={-currOffset}
                transform="rotate(-90 35 35)"
              />
            );
          })}
      </svg>
      <div className="notes-donut-meta">
        <div className="notes-donut-total">{totalLabel}</div>
        <div className="notes-donut-legend">
          {(positive.length > 0 ? positive.slice(0, 3) : [{ key: 'empty', label: 'No files yet', color: '#94A3B8' }]).map(
            (s) => (
              <div key={s.key} className="notes-donut-legend-row">
                <span className="notes-donut-dot" style={{ background: s.color }} />
                <span>{s.label}</span>
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}

export default function NotesPage({ user }) {
  const isViewer = user?.role === 'viewer';

  const [folders, setFolders] = useState([]);
  const [allItems, setAllItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Navigation & view state
  const [activeView, setActiveView] = useState('all'); // 'all' | 'recent' | 'favorites' | 'tags' | 'trash' | 'folder'
  const [centerTab, setCenterTab] = useState('all'); // 'all' | 'folders' | 'recent' | 'pinned'
  const [currentFolderId, setCurrentFolderId] = useState(null);
  const [selectedTag, setSelectedTag] = useState('');
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [sortOptionId, setSortOptionId] = useState('updated_desc');
  const [viewMode, setViewMode] = useState('list'); // 'list' matches screenshot Recent & Pinned rows | 'grid'
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);

  // Quick Notepad
  const [quickNoteText, setQuickNoteText] = useState('');
  const [savingQuickNote, setSavingQuickNote] = useState(false);

  // Drag & drop upload / item move
  const [draggingOver, setDraggingOver] = useState(false);
  const [draggedItemId, setDraggedItemId] = useState(null);
  const [dropFolderId, setDropFolderId] = useState(null);
  const [uploading, setUploading] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef(null);

  // Authenticated thumbnail cache for real image previews
  const [thumbUrls, setThumbUrls] = useState({});
  const thumbUrlsRef = useRef({});
  const requestedThumbsRef = useRef(new Set());

  // Copy feedback
  const [copiedId, setCopiedId] = useState('');

  // Modals
  const [folderModal, setFolderModal] = useState(null); // { mode: 'create'|'rename'|'move', folder?, parentId? }
  const [folderNameInput, setFolderNameInput] = useState('');
  const [folderParentInput, setFolderParentInput] = useState('');
  const [savingFolder, setSavingFolder] = useState(false);

  const [editorModal, setEditorModal] = useState(null); // { mode: 'create'|'edit', item? }
  const [edTitle, setEdTitle] = useState('');
  const [edType, setEdType] = useState('note');
  const [edContent, setEdContent] = useState('');
  const [edUrl, setEdUrl] = useState('');
  const [edTags, setEdTags] = useState('');
  const [edFolderId, setEdFolderId] = useState('');
  const [edFavorite, setEdFavorite] = useState(false);
  const [savingItem, setSavingItem] = useState(false);

  const [previewItem, setPreviewItem] = useState(null);
  const [previewBlobUrl, setPreviewBlobUrl] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState(null); // { kind: 'folder'|'item', target }
  const [deleting, setDeleting] = useState(false);

  const [moveItemTarget, setMoveItemTarget] = useState(null);
  const [moveTargetFolderId, setMoveTargetFolderId] = useState('');
  const [movingItem, setMovingItem] = useState(false);

  const noticeTimerRef = useRef(null);
  const flashNotice = useCallback((msg) => {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      setNotice((prev) => (prev === msg ? '' : prev));
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (previewBlobUrl) {
        URL.revokeObjectURL(previewBlobUrl);
      }
    };
  }, [previewBlobUrl]);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.notes.bootstrap();
      setFolders(Array.isArray(res?.folders) ? res.folders : []);
      setAllItems(Array.isArray(res?.items) ? res.items : []);
    } catch (err) {
      setError(err?.message || 'Unable to load Notes workspace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    return () => {
      Object.values(thumbUrlsRef.current).forEach((u) => {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      });
    };
  }, []);

  // Load real small thumbnails for image items (capped to latest 12 images)
  useEffect(() => {
    let cancelled = false;
    const imageItems = allItems.filter((i) => i.hasFile && i.itemType === 'image').slice(0, 12);
    for (const item of imageItems) {
      if (requestedThumbsRef.current.has(item.id)) continue;
      requestedThumbsRef.current.add(item.id);
      api.notes
        .fetchFileBlob(item.id, { inline: true })
        .then((blob) => {
          if (cancelled || !blob) return;
          const url = URL.createObjectURL(blob);
          thumbUrlsRef.current[item.id] = url;
          setThumbUrls((prev) => ({ ...prev, [item.id]: url }));
        })
        .catch(() => {
          requestedThumbsRef.current.delete(item.id);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [allItems]);

  // Escape closes top modal
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      if (deleteTarget && !deleting) setDeleteTarget(null);
      else if (moveItemTarget && !movingItem) setMoveItemTarget(null);
      else if (folderModal && !savingFolder) setFolderModal(null);
      else if (editorModal && !savingItem) setEditorModal(null);
      else if (previewItem) setPreviewItem(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteTarget, deleting, moveItemTarget, movingItem, folderModal, savingFolder, editorModal, savingItem, previewItem]);

  const folderMap = useMemo(() => {
    const map = new Map();
    for (const f of folders) map.set(f.id, f);
    return map;
  }, [folders]);

  const childrenByParent = useMemo(() => {
    const map = new Map();
    for (const f of folders) {
      const key = f.parentId || '__root__';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(f);
    }
    return map;
  }, [folders]);

  const itemsByFolder = useMemo(() => {
    const map = new Map();
    for (const item of allItems) {
      const key = item.folderId || '__root__';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return map;
  }, [allItems]);

  const latestUpdateByFolder = useMemo(() => {
    const map = new Map();
    for (const f of folders) {
      const items = itemsByFolder.get(f.id) || [];
      let latest = f.updatedAt || f.createdAt || '';
      for (const it of items) {
        if (String(it.updatedAt || '') > String(latest)) latest = it.updatedAt;
      }
      map.set(f.id, latest);
    }
    return map;
  }, [folders, itemsByFolder]);

  const totalBytes = useMemo(
    () => allItems.reduce((acc, i) => acc + (Number(i.sizeBytes) || 0), 0),
    [allItems]
  );

  const favoriteCount = useMemo(() => allItems.filter((i) => i.isFavorite).length, [allItems]);
  const modifiedTodayCount = useMemo(
    () => allItems.filter((i) => isModifiedToday(i.updatedAt)).length,
    [allItems]
  );

  const tagCounts = useMemo(() => {
    const map = new Map();
    for (const item of allItems) {
      for (const tag of item.tags || []) {
        const clean = String(tag || '').trim();
        if (!clean) continue;
        map.set(clean, (map.get(clean) || 0) + 1);
      }
    }
    return Array.from(map.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }, [allItems]);

  const storageSegments = useMemo(() => {
    const buckets = {
      prompt: { key: 'prompt', label: 'Prompts', color: '#7C3AED', value: 0 },
      image: { key: 'image', label: 'Images', color: '#A78BFA', value: 0 },
      document: { key: 'document', label: 'Documents', color: '#2563EB', value: 0 },
      code: { key: 'code', label: 'Code Snippets', color: '#0891B2', value: 0 },
      other: { key: 'other', label: 'Other Items', color: '#94A3B8', value: 0 },
    };
    for (const item of allItems) {
      const weight = Math.max(1, Number(item.sizeBytes) || 1);
      if (item.itemType === 'prompt') buckets.prompt.value += weight;
      else if (item.itemType === 'image') buckets.image.value += weight;
      else if (item.itemType === 'document') buckets.document.value += weight;
      else if (item.itemType === 'code') buckets.code.value += weight;
      else buckets.other.value += weight;
    }
    return Object.values(buckets).sort((a, b) => b.value - a.value);
  }, [allItems]);

  const recentActivity = useMemo(() => {
    return [...allItems]
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, 4);
  }, [allItems]);

  const breadcrumbs = useMemo(() => {
    if (activeView !== 'folder' || !currentFolderId) return [];
    const chain = [];
    let cursor = folderMap.get(currentFolderId);
    const guard = new Set();
    while (cursor && !guard.has(cursor.id)) {
      guard.add(cursor.id);
      chain.unshift(cursor);
      cursor = cursor.parentId ? folderMap.get(cursor.parentId) : null;
    }
    return chain;
  }, [activeView, currentFolderId, folderMap]);

  const currentFolder = activeView === 'folder' && currentFolderId ? folderMap.get(currentFolderId) : null;
  const activeSort = useMemo(
    () => SORT_OPTIONS.find((s) => s.id === sortOptionId) || SORT_OPTIONS[0],
    [sortOptionId]
  );

  const visibleSubfolders = useMemo(() => {
    if (activeView === 'trash' || activeView === 'favorites' || activeView === 'recent' || activeView === 'tags') {
      return [];
    }
    if (centerTab === 'recent' || centerTab === 'pinned') return [];
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return folders.filter((f) => f.name.toLowerCase().includes(q));
    }
    if (activeView === 'all') {
      return childrenByParent.get('__root__') || [];
    }
    if (activeView === 'folder' && currentFolderId) {
      return childrenByParent.get(currentFolderId) || [];
    }
    return [];
  }, [activeView, centerTab, currentFolderId, search, folders, childrenByParent]);

  const visibleItems = useMemo(() => {
    if (activeView === 'trash') return [];
    if (centerTab === 'folders') return [];

    let list = allItems;
    const q = search.trim().toLowerCase();

    if (selectedTag) {
      const needle = selectedTag.toLowerCase();
      list = list.filter((i) => (i.tags || []).some((t) => t.toLowerCase() === needle));
    }

    if (!q && !selectedTag) {
      if (activeView === 'favorites' || centerTab === 'pinned') {
        list = list.filter((i) => i.isFavorite);
      } else if (activeView === 'recent' || centerTab === 'recent') {
        list = [...list]
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          .slice(0, 30);
      } else if (activeView === 'folder' && currentFolderId) {
        list = list.filter((i) => i.folderId === currentFolderId);
      }
      // In 'all' view + 'all' tab: show recent & pinned items (all items, pinned floated first when newest sort)
    }

    if (typeFilter !== 'all') {
      list = list.filter((i) => i.itemType === typeFilter);
    }

    if (q) {
      list = list.filter((i) => {
        const hay = [
          i.title,
          i.content,
          i.filename || '',
          i.url || '',
          i.itemType,
          ...(i.tags || []),
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }

    const dir = activeSort.sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (activeView === 'all' && centerTab === 'all' && !q && activeSort.sortBy === 'updated_at' && activeSort.sortDir === 'desc') {
        if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) return a.isFavorite ? -1 : 1;
      }
      if (activeSort.sortBy === 'name') {
        return a.title.localeCompare(b.title) * dir;
      }
      if (activeSort.sortBy === 'type') {
        const t = a.itemType.localeCompare(b.itemType) * dir;
        return t !== 0 ? t : a.title.localeCompare(b.title);
      }
      return String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')) * dir;
    });
  }, [allItems, activeView, centerTab, currentFolderId, search, selectedTag, typeFilter, activeSort]);

  const isInsidePrompts = currentFolder?.slug === 'prompts' || breadcrumbs.some((b) => b.slug === 'prompts');

  const navigateQuickAccess = (view) => {
    setActiveView(view);
    setSelectedTag('');
    if (view !== 'folder') setCurrentFolderId(null);
    if (view === 'all') setCenterTab('all');
    else if (view === 'recent') setCenterTab('recent');
    else if (view === 'favorites') setCenterTab('pinned');
    else setCenterTab('all');
    setMobileTreeOpen(false);
  };

  const openFolder = (folderId) => {
    setActiveView('folder');
    setSelectedTag('');
    setCenterTab('all');
    setCurrentFolderId(folderId);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      let cursor = folderMap.get(folderId);
      while (cursor) {
        next.add(cursor.id);
        cursor = cursor.parentId ? folderMap.get(cursor.parentId) : null;
      }
      return next;
    });
    setMobileTreeOpen(false);
  };

  const toggleExpand = (folderId, e) => {
    e.stopPropagation();
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const openCreateFolder = (parentId = null) => {
    setFolderNameInput('');
    setFolderParentInput(parentId || '');
    setFolderModal({ mode: 'create', parentId });
  };

  const openRenameFolder = (folder) => {
    setFolderNameInput(folder.name);
    setFolderParentInput(folder.parentId || '');
    setFolderModal({ mode: 'rename', folder });
  };

  const openMoveFolder = (folder) => {
    setFolderNameInput(folder.name);
    setFolderParentInput(folder.parentId || '');
    setFolderModal({ mode: 'move', folder });
  };

  const handleSaveFolder = async (e) => {
    e.preventDefault();
    if (!folderModal || savingFolder) return;
    setSavingFolder(true);
    setError('');
    try {
      if (folderModal.mode === 'create') {
        const res = await api.notes.createFolder({
          name: folderNameInput.trim(),
          parentId: folderParentInput || null,
        });
        if (folderParentInput) {
          setExpandedIds((prev) => new Set(prev).add(folderParentInput));
        }
        flashNotice(`Created folder "${res?.folder?.name || folderNameInput.trim()}".`);
      } else if (folderModal.mode === 'rename') {
        await api.notes.updateFolder(folderModal.folder.id, {
          name: folderNameInput.trim(),
        });
        flashNotice('Folder renamed.');
      } else if (folderModal.mode === 'move') {
        await api.notes.updateFolder(folderModal.folder.id, {
          parentId: folderParentInput || null,
        });
        flashNotice('Folder moved.');
      }
      setFolderModal(null);
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'Could not save folder.');
    } finally {
      setSavingFolder(false);
    }
  };

  const openCreateItem = (initialType = 'note') => {
    const resolvedType = initialType === 'auto' ? (isInsidePrompts ? 'prompt' : 'note') : initialType;
    setEdTitle('');
    setEdType(resolvedType);
    setEdContent('');
    setEdUrl('');
    setEdTags('');
    setEdFolderId(activeView === 'folder' && currentFolderId ? currentFolderId : '');
    setEdFavorite(false);
    setEditorModal({ mode: 'create' });
  };

  const openEditItem = async (item) => {
    let targetItem = item;
    if (item?.contentTruncated && item?.id) {
      try {
        const res = await api.notes.getItem(item.id);
        if (res?.item) targetItem = res.item;
      } catch (err) {
        setError(err?.message || 'Could not load full note content for editing.');
        return;
      }
    }
    setEdTitle(targetItem.title || '');
    setEdType(targetItem.itemType || 'note');
    setEdContent(targetItem.content || '');
    setEdUrl(targetItem.url || '');
    setEdTags((targetItem.tags || []).join(', '));
    setEdFolderId(targetItem.folderId || '');
    setEdFavorite(Boolean(targetItem.isFavorite));
    setEditorModal({ mode: 'edit', item: targetItem });
  };

  const handleSaveItem = async (e) => {
    e.preventDefault();
    if (!editorModal || savingItem) return;
    setSavingItem(true);
    setError('');
    try {
      const payload = {
        title: edTitle.trim(),
        folderId: edFolderId || null,
        content: edContent,
        url: edType === 'link' ? edUrl.trim() : edUrl.trim() || null,
        tags: edTags,
        isFavorite: edFavorite,
      };
      if (editorModal.mode === 'create') {
        await api.notes.createItem({ ...payload, itemType: edType });
        flashNotice(`${getItemMeta(edType).label} saved.`);
      } else {
        await api.notes.updateItem(editorModal.item.id, payload);
        flashNotice('Changes saved.');
      }
      setEditorModal(null);
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'Could not save item.');
    } finally {
      setSavingItem(false);
    }
  };

  const handleSaveQuickNote = async () => {
    const text = quickNoteText.trim();
    if (!text || savingQuickNote || isViewer) return;
    setSavingQuickNote(true);
    setError('');
    try {
      const firstLine = text.split(/\r?\n/)[0].trim();
      const title = firstLine.slice(0, 64) || 'Quick Note';
      await api.notes.createItem({
        title,
        itemType: isInsidePrompts ? 'prompt' : 'note',
        content: text,
        folderId: activeView === 'folder' && currentFolderId ? currentFolderId : null,
      });
      setQuickNoteText('');
      flashNotice('Quick note saved to library.');
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'Could not save quick note.');
    } finally {
      setSavingQuickNote(false);
    }
  };

  const handleExportLibrary = () => {
    try {
      const payload = {
        exportedAt: new Date().toISOString(),
        folders: folders.map((f) => ({
          id: f.id,
          name: f.name,
          parentId: f.parentId,
          slug: f.slug,
          isDefault: f.isDefault,
        })),
        items: allItems.map((i) => ({
          id: i.id,
          folderId: i.folderId,
          title: i.title,
          itemType: i.itemType,
          content: i.content,
          url: i.url,
          tags: i.tags,
          isFavorite: i.isFavorite,
          filename: i.filename,
          sizeBytes: i.sizeBytes,
          updatedAt: i.updatedAt,
        })),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `notes-library-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      flashNotice('Library exported as JSON.');
    } catch {
      setError('Could not export library.');
    }
  };

  const handleUploadFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0 || uploading || isViewer) return;
    setUploading(true);
    setError('');
    try {
      const res = await api.notes.uploadFiles(files, {
        folderId: activeView === 'folder' && currentFolderId ? currentFolderId : '',
      });
      const count = res?.items?.length || 0;
      const errList = res?.errors || [];
      if (count > 0) {
        flashNotice(
          `Uploaded ${count} file${count === 1 ? '' : 's'}${errList.length ? ` (${errList.length} skipped)` : ''}.`
        );
      }
      if (errList.length > 0) {
        setError(errList.map((x) => `${x.filename}: ${x.error}`).join(' | '));
      }
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'File upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleToggleFavorite = async (item, e) => {
    e?.stopPropagation();
    if (isViewer) return;
    try {
      const res = await api.notes.updateItem(item.id, { isFavorite: !item.isFavorite });
      const updated = res?.item;
      if (updated) {
        setAllItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      }
    } catch (err) {
      setError(err?.message || 'Could not update favorite.');
    }
  };

  const handleCopyPrompt = async (item, e) => {
    e?.stopPropagation();
    const text = item.itemType === 'link' ? item.url || item.content : item.content || item.title;
    try {
      await navigator.clipboard.writeText(text || '');
      setCopiedId(item.id);
      flashNotice(item.itemType === 'prompt' ? 'Prompt copied to clipboard.' : 'Copied to clipboard.');
      setTimeout(() => setCopiedId((prev) => (prev === item.id ? '' : prev)), 1800);
    } catch {
      setError('Unable to copy to clipboard.');
    }
  };

  const handleOpenPreview = async (item) => {
    if (previewBlobUrl) {
      URL.revokeObjectURL(previewBlobUrl);
      setPreviewBlobUrl('');
    }
    if (!item.hasFile) {
      openEditItem(item);
      return;
    }
    setPreviewItem(item);
    const isPdf = String(item.fileExt || '').toLowerCase() === '.pdf';
    if (item.itemType === 'image' || isPdf) {
      setPreviewLoading(true);
      try {
        const blob = await api.notes.fetchFileBlob(item.id, { inline: true });
        const mime = String(blob?.type || '').toLowerCase().split(';')[0].trim();
        if (isPdf && mime !== 'application/pdf') {
          setPreviewItem(null);
          setError('Preview unavailable: server did not return a valid PDF content type. Please download the file.');
          return;
        }
        setPreviewBlobUrl(URL.createObjectURL(blob));
      } catch (err) {
        setError(err?.message || 'Could not load file preview.');
      } finally {
        setPreviewLoading(false);
      }
    }
  };

  const handleDownloadItem = async (item, e) => {
    e?.stopPropagation();
    try {
      await api.notes.downloadFile(item.id, item.filename || item.title);
    } catch (err) {
      setError(err?.message || 'Download failed.');
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setError('');
    try {
      if (deleteTarget.kind === 'folder') {
        await api.notes.deleteFolder(deleteTarget.target.id);
        if (currentFolderId === deleteTarget.target.id) {
          setActiveView('all');
          setCurrentFolderId(null);
        }
        flashNotice(`Deleted folder "${deleteTarget.target.name}".`);
      } else {
        await api.notes.deleteItem(deleteTarget.target.id);
        if (previewItem?.id === deleteTarget.target.id) setPreviewItem(null);
        flashNotice(`Deleted "${deleteTarget.target.title}".`);
      }
      setDeleteTarget(null);
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'Delete failed.');
    } finally {
      setDeleting(false);
    }
  };

  const handleMoveItem = async (e) => {
    e.preventDefault();
    if (!moveItemTarget || movingItem) return;
    setMovingItem(true);
    setError('');
    try {
      await api.notes.updateItem(moveItemTarget.id, {
        folderId: moveTargetFolderId || null,
      });
      setMoveItemTarget(null);
      flashNotice('Item moved.');
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'Could not move item.');
    } finally {
      setMovingItem(false);
    }
  };

  // Drag item onto folder
  const handleDropOnFolder = async (folderId, e) => {
    e.preventDefault();
    e.stopPropagation();
    setDropFolderId(null);
    if (isViewer) return;
    const itemId = e.dataTransfer?.getData('application/x-notes-item-id') || draggedItemId;
    setDraggedItemId(null);
    if (!itemId) return;
    try {
      await api.notes.updateItem(itemId, { folderId });
      flashNotice(`Moved item to ${folderMap.get(folderId)?.name || 'folder'}.`);
      await loadWorkspace();
    } catch (err) {
      setError(err?.message || 'Could not move item.');
    }
  };

  const onDragEnter = (e) => {
    if (isViewer || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDraggingOver(true);
  };
  const onDragOver = (e) => {
    if (isViewer || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  };
  const onDragLeave = (e) => {
    if (isViewer) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingOver(false);
  };
  const onDrop = (e) => {
    if (isViewer) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDraggingOver(false);
    if (e.dataTransfer?.files?.length) {
      handleUploadFiles(e.dataTransfer.files);
    }
  };

  const renderFolderTree = (parentKey = '__root__', depth = 0) => {
    const list = childrenByParent.get(parentKey) || [];
    if (list.length === 0) return null;
    return list.map((f) => {
      const hasChildren = (childrenByParent.get(f.id) || []).length > 0;
      const isExpanded = expandedIds.has(f.id);
      const isActive = activeView === 'folder' && currentFolderId === f.id;
      const fStyle = getFolderStyle(f);
      return (
        <div key={f.id}>
          <div
            className={`notes-tree-row ${isActive ? 'active' : ''} ${dropFolderId === f.id ? 'drop-target' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => openFolder(f.id)}
            onDragOver={(e) => {
              if (!draggedItemId) return;
              e.preventDefault();
              setDropFolderId(f.id);
            }}
            onDragLeave={() => setDropFolderId((prev) => (prev === f.id ? null : prev))}
            onDrop={(e) => handleDropOnFolder(f.id, e)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openFolder(f.id);
              }
            }}
          >
            <span
              className="notes-tree-chevron"
              onClick={(e) => (hasChildren ? toggleExpand(f.id, e) : undefined)}
            >
              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
            <FolderGlyph icon={f.icon} size={15} open={isActive} color={fStyle.color} />
            <span className="notes-tree-name" title={f.name}>
              {f.name}
            </span>
            <span className="notes-tree-count">{f.itemCount || 0}</span>
          </div>
          {hasChildren && isExpanded && renderFolderTree(f.id, depth + 1)}
        </div>
      );
    });
  };

  const renderMiniThumb = (item) => {
    if (item.itemType === 'image' && thumbUrls[item.id]) {
      return <img src={thumbUrls[item.id]} alt="" className="notes-row-thumb-img" />;
    }
    if (item.itemType === 'code' || item.itemType === 'prompt') {
      return (
        <div className="notes-row-thumb-dark" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
      );
    }
    return (
      <div className="notes-row-thumb-doc" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </div>
    );
  };

  const renderItemRow = (item) => {
    const meta = getItemMeta(item.itemType);
    const Icon = meta.Icon;
    const snippetSource = item.itemType === 'link' ? item.url : item.content || item.filename || '';
    const snippet = String(snippetSource || '').replace(/\s+/g, ' ').trim();
    return (
      <div
        key={item.id}
        className="notes-item-row"
        draggable={!isViewer}
        onDragStart={(e) => {
          setDraggedItemId(item.id);
          e.dataTransfer?.setData('application/x-notes-item-id', item.id);
        }}
        onDragEnd={() => {
          setDraggedItemId(null);
          setDropFolderId(null);
        }}
        onClick={() => handleOpenPreview(item)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenPreview(item);
          }
        }}
      >
        <div className="notes-item-row-icon" style={{ background: meta.bg, color: meta.color }}>
          <Icon size={17} />
        </div>

        <div className="notes-item-row-main">
          <div className="notes-item-row-title-line">
            <span className="notes-item-row-title" title={item.title}>
              {item.title}
            </span>
            {item.tags?.slice(0, 2).map((tag) => {
              const tStyle = getTagStyle(tag);
              return (
                <span
                  key={tag}
                  className="notes-inline-tag"
                  style={{ background: tStyle.bg, color: tStyle.color }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedTag(tag);
                  }}
                >
                  #{tag}
                </span>
              );
            })}
            {item.isFavorite && (
              <Star size={12} color="#F59E0B" fill="#F59E0B" aria-label="Pinned" />
            )}
          </div>
          <div className="notes-item-row-sub">
            {snippet ? (
              <>
                <span className="notes-item-row-snippet">{snippet}</span>
                <span>&middot;</span>
              </>
            ) : null}
            <span>Modified {formatRelativeTime(item.updatedAt)}</span>
          </div>
        </div>

        <div className="notes-item-row-right" onClick={(e) => e.stopPropagation()}>
          <div className="notes-item-row-actions">
            <button
              type="button"
              className="notes-mini-action"
              title={item.isFavorite ? 'Unpin' : 'Pin / Favorite'}
              onClick={(e) => handleToggleFavorite(item, e)}
            >
              <Star
                size={13}
                color={item.isFavorite ? '#F59E0B' : 'currentColor'}
                fill={item.isFavorite ? '#F59E0B' : 'none'}
              />
            </button>
            {(item.itemType === 'prompt' || item.itemType === 'note' || item.itemType === 'code' || item.itemType === 'link') && (
              <button
                type="button"
                className="notes-mini-action"
                title={item.itemType === 'prompt' ? 'Copy Prompt' : 'Copy'}
                onClick={(e) => handleCopyPrompt(item, e)}
              >
                {copiedId === item.id ? <Check size={13} color="#16A34A" /> : <Copy size={13} />}
              </button>
            )}
            {item.hasFile && (
              <button
                type="button"
                className="notes-mini-action"
                title="Download"
                onClick={(e) => handleDownloadItem(item, e)}
              >
                <Download size={13} />
              </button>
            )}
            {!isViewer && (
              <>
                <button
                  type="button"
                  className="notes-mini-action"
                  title="Move to folder"
                  onClick={() => {
                    setMoveTargetFolderId(item.folderId || '');
                    setMoveItemTarget(item);
                  }}
                >
                  <FolderInput size={13} />
                </button>
                <button
                  type="button"
                  className="notes-mini-action"
                  title="Edit"
                  onClick={() => openEditItem(item)}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="notes-mini-action danger"
                  title="Delete"
                  onClick={() => setDeleteTarget({ kind: 'item', target: item })}
                >
                  <Trash2 size={13} />
                </button>
              </>
            )}
          </div>
          <div className="notes-row-thumb">{renderMiniThumb(item)}</div>
        </div>
      </div>
    );
  };

  const renderItemCardGrid = (item) => {
    const meta = getItemMeta(item.itemType);
    const Icon = meta.Icon;
    const snippet = item.itemType === 'link' ? item.url : item.content || item.filename || '';
    return (
      <div
        key={item.id}
        className="notes-grid-item-card"
        draggable={!isViewer}
        onDragStart={(e) => {
          setDraggedItemId(item.id);
          e.dataTransfer?.setData('application/x-notes-item-id', item.id);
        }}
        onDragEnd={() => {
          setDraggedItemId(null);
          setDropFolderId(null);
        }}
        onClick={() => handleOpenPreview(item)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenPreview(item);
          }
        }}
      >
        <div className="notes-grid-item-head">
          <span className="notes-type-pill" style={{ color: meta.color, background: meta.bg }}>
            <Icon size={13} />
            <span>{meta.label}</span>
          </span>
          <button
            type="button"
            className="notes-mini-action"
            onClick={(e) => handleToggleFavorite(item, e)}
            aria-label={item.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          >
            <Star
              size={13}
              color={item.isFavorite ? '#F59E0B' : 'currentColor'}
              fill={item.isFavorite ? '#F59E0B' : 'none'}
            />
          </button>
        </div>
        <div className="notes-grid-item-title" title={item.title}>{item.title}</div>
        {item.itemType === 'image' && thumbUrls[item.id] ? (
          <img src={thumbUrls[item.id]} alt={item.title} className="notes-grid-item-img" />
        ) : snippet ? (
          <div className="notes-grid-item-snippet">{snippet}</div>
        ) : null}
        <div className="notes-grid-item-foot">
          <span>{item.hasFile ? formatBytes(item.sizeBytes) : formatRelativeTime(item.updatedAt)}</span>
          <div style={{ display: 'flex', gap: 2 }} onClick={(e) => e.stopPropagation()}>
            {(item.itemType === 'prompt' || item.itemType === 'note' || item.itemType === 'code') && (
              <button
                type="button"
                className="notes-mini-action"
                title="Copy"
                onClick={(e) => handleCopyPrompt(item, e)}
              >
                {copiedId === item.id ? <Check size={12} color="#16A34A" /> : <Copy size={12} />}
              </button>
            )}
            {item.hasFile && (
              <button
                type="button"
                className="notes-mini-action"
                title="Download"
                onClick={(e) => handleDownloadItem(item, e)}
              >
                <Download size={12} />
              </button>
            )}
            {!isViewer && (
              <button
                type="button"
                className="notes-mini-action danger"
                title="Delete"
                onClick={() => setDeleteTarget({ kind: 'item', target: item })}
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const centerTitle = useMemo(() => {
    if (selectedTag) return `Tag: #${selectedTag}`;
    if (activeView === 'folder' && currentFolder) return currentFolder.name;
    if (activeView === 'recent') return 'Recent';
    if (activeView === 'favorites') return 'Favorites';
    if (activeView === 'tags') return 'Tags';
    if (activeView === 'trash') return 'Trash';
    return 'All Files';
  }, [activeView, currentFolder, selectedTag]);

  const storagePercent = Math.min(100, Math.round((totalBytes / STORAGE_QUOTA_DISPLAY_BYTES) * 100));

  return (
    <div
      className="page-scroll notes-page"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {draggingOver && (
        <div className="notes-drop-overlay">
          <div className="notes-drop-card">
            <Upload size={32} />
            <strong>Drop files to upload to {currentFolder ? currentFolder.name : 'Notes'}</strong>
            <span>Images, PDF, DOCX, TXT, code files, and ZIP archives (up to 10 MB each)</span>
          </div>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => handleUploadFiles(e.target.files)}
      />

      <div className="notes-shell">
        {/* Top Header */}
        <header className="notes-top-header">
          <div className="notes-title-group">
            <div className="notes-icon-badge">
              <FileText size={21} color="#FFFFFF" />
            </div>
            <div>
              <h1 className="notes-title">Notes &amp; Personal Library</h1>
              <p className="notes-subtitle">
                Manage your AI prompts, documents, images, code snippets, and ideas
              </p>
            </div>
          </div>

          <div className="notes-header-actions">
            {!isViewer && (
              <>
                <button
                  type="button"
                  className="notes-btn-primary"
                  onClick={() => openCreateItem('auto')}
                >
                  <Plus size={15} />
                  <span>{isInsidePrompts ? 'New Prompt' : 'New Note'}</span>
                </button>
                <button
                  type="button"
                  className="notes-btn-outline"
                  onClick={() => openCreateFolder(currentFolder?.id || null)}
                >
                  <FolderPlus size={15} />
                  <span>New Folder</span>
                </button>
                <button
                  type="button"
                  className="notes-btn-outline"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? <Loader2 size={15} className="spin" /> : <Upload size={15} />}
                  <span>{uploading ? 'Uploading…' : 'Upload File'}</span>
                </button>
              </>
            )}
            <button type="button" className="notes-btn-outline" onClick={handleExportLibrary}>
              <Download size={15} />
              <span>Export Library</span>
            </button>
          </div>
        </header>

        {/* Feedback Banners */}
        {error && (
          <div className="notes-banner notes-banner-error" role="alert">
            <span>{error}</span>
            <button type="button" className="notes-mini-action" onClick={() => setError('')}>
              <X size={14} />
            </button>
          </div>
        )}
        {notice && (
          <div className="notes-banner notes-banner-success" role="status">
            <span>{notice}</span>
          </div>
        )}

        {/* 4 KPI Stat Cards */}
        <section className="notes-stats-row" aria-label="Notes summary statistics">
          <div className="notes-stat-card">
            <div className="notes-stat-icon" style={{ background: '#E6F8F5', color: '#0D9488' }}>
              <StickyNote size={19} />
            </div>
            <div>
              <div className="notes-stat-label">Total Notes &amp; Items</div>
              <div className="notes-stat-value">{allItems.length.toLocaleString()}</div>
            </div>
          </div>

          <div className="notes-stat-card">
            <div className="notes-stat-icon" style={{ background: '#F1EDFE', color: '#7C3AED' }}>
              <Folder size={19} />
            </div>
            <div>
              <div className="notes-stat-label">Folders Created</div>
              <div className="notes-stat-value">{folders.length.toLocaleString()}</div>
            </div>
          </div>

          <div className="notes-stat-card">
            <div className="notes-stat-icon" style={{ background: '#EAF2FF', color: '#2563EB' }}>
              <HardDrive size={19} />
            </div>
            <div>
              <div className="notes-stat-label">Storage Used</div>
              <div className="notes-stat-value">
                {formatBytes(totalBytes)} <span className="notes-stat-sub">/ 50 MB</span>
              </div>
              <div className="notes-stat-bar">
                <div className="notes-stat-bar-fill" style={{ width: `${storagePercent}%` }} />
              </div>
            </div>
          </div>

          <div className="notes-stat-card">
            <div className="notes-stat-icon" style={{ background: '#FEF6E7', color: '#D97706' }}>
              <Clock size={19} />
            </div>
            <div>
              <div className="notes-stat-label">Recently Modified</div>
              <div className="notes-stat-value">{modifiedTodayCount} today</div>
            </div>
          </div>
        </section>

        {/* Mobile Folder Drawer Toggle */}
        <button
          type="button"
          className="notes-btn-outline notes-mobile-tree-btn"
          onClick={() => setMobileTreeOpen((v) => !v)}
        >
          <FolderOpen size={15} />
          <span>{mobileTreeOpen ? 'Hide Folders' : 'Browse Quick Access & Folders'}</span>
        </button>

        {/* 3-Column Full-Width Workspace */}
        <div className={`notes-workspace ${rightPanelOpen ? 'with-right' : 'no-right'}`}>
          {/* LEFT PANEL: Quick Access + Folders Tree */}
          <aside className={`notes-left-panel ${mobileTreeOpen ? 'open' : ''}`}>
            <div className="notes-side-section">
              <div className="notes-side-heading">Quick Access</div>
              <button
                type="button"
                className={`notes-qa-row ${activeView === 'all' && !selectedTag ? 'active' : ''}`}
                onClick={() => navigateQuickAccess('all')}
              >
                <Folder size={15} />
                <span>All Files</span>
                <span className="notes-qa-badge active-tint">{allItems.length}</span>
              </button>
              <button
                type="button"
                className={`notes-qa-row ${activeView === 'recent' ? 'active' : ''}`}
                onClick={() => navigateQuickAccess('recent')}
              >
                <Clock size={15} />
                <span>Recent</span>
              </button>
              <button
                type="button"
                className={`notes-qa-row ${activeView === 'favorites' ? 'active' : ''}`}
                onClick={() => navigateQuickAccess('favorites')}
              >
                <Star size={15} />
                <span>Favorites</span>
                <span className="notes-qa-badge">{favoriteCount}</span>
              </button>
              <button
                type="button"
                className={`notes-qa-row ${activeView === 'tags' ? 'active' : ''}`}
                onClick={() => navigateQuickAccess('tags')}
              >
                <Tag size={15} />
                <span>Tags</span>
              </button>
              <button
                type="button"
                className={`notes-qa-row ${activeView === 'trash' ? 'active' : ''}`}
                onClick={() => navigateQuickAccess('trash')}
              >
                <Trash2 size={15} />
                <span>Trash</span>
              </button>
            </div>

            <div className="notes-side-divider" />

            <div className="notes-side-section">
              <div className="notes-side-heading-row">
                <span className="notes-side-heading">Folders</span>
                {!isViewer && (
                  <button
                    type="button"
                    className="notes-mini-action"
                    title="New Folder"
                    onClick={() => openCreateFolder(null)}
                  >
                    <Plus size={14} />
                  </button>
                )}
              </div>
              <div className="notes-tree">{renderFolderTree('__root__', 0)}</div>
            </div>
          </aside>

          {/* CENTER PANEL */}
          <main className="notes-center-panel">
            {/* Center header */}
            <div className="notes-center-top">
              <div className="notes-center-title-wrap">
                {breadcrumbs.length > 0 ? (
                  <nav className="notes-breadcrumbs" aria-label="Folder breadcrumbs">
                    <button
                      type="button"
                      className="notes-crumb-btn"
                      onClick={() => navigateQuickAccess('all')}
                    >
                      All Files
                    </button>
                    {breadcrumbs.map((crumb, idx) => (
                      <React.Fragment key={crumb.id}>
                        <ChevronRight size={13} className="notes-crumb-sep" />
                        <button
                          type="button"
                          className={`notes-crumb-btn ${idx === breadcrumbs.length - 1 ? 'current' : ''}`}
                          onClick={() => openFolder(crumb.id)}
                        >
                          {crumb.name}
                        </button>
                      </React.Fragment>
                    ))}
                  </nav>
                ) : (
                  <h2 className="notes-center-title">{centerTitle}</h2>
                )}
                {selectedTag && (
                  <button
                    type="button"
                    className="notes-clear-tag-btn"
                    onClick={() => setSelectedTag('')}
                  >
                    Clear filter <X size={11} />
                  </button>
                )}
              </div>

              <div className="notes-center-top-right">
                <div className="notes-inline-search">
                  <Search size={14} color="var(--notes-muted)" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search notes, tags, or files…"
                    aria-label="Search notes, folders, tags, or prompts"
                  />
                  {search && (
                    <button type="button" className="notes-mini-action" onClick={() => setSearch('')}>
                      <X size={12} />
                    </button>
                  )}
                </div>

                <div className="notes-view-toggle">
                  <button
                    type="button"
                    className={viewMode === 'grid' ? 'active' : ''}
                    onClick={() => setViewMode('grid')}
                  >
                    <LayoutGrid size={14} />
                    <span>Grid View</span>
                  </button>
                  <button
                    type="button"
                    className={viewMode === 'list' ? 'active' : ''}
                    onClick={() => setViewMode('list')}
                    aria-label="List View"
                    title="List View"
                  >
                    <List size={14} />
                  </button>
                </div>

                {!rightPanelOpen && (
                  <button
                    type="button"
                    className="notes-btn-outline"
                    style={{ height: 32, padding: '0 10px', fontSize: 12 }}
                    onClick={() => setRightPanelOpen(true)}
                  >
                    Quick Preview
                  </button>
                )}
              </div>
            </div>

            {/* Tab bar + Sort & Filter */}
            <div className="notes-center-toolbar">
              <div className="notes-filter-tabs">
                {[
                  { id: 'all', label: 'All Items' },
                  { id: 'folders', label: 'Folders' },
                  { id: 'recent', label: 'Recent Notes' },
                  { id: 'pinned', label: 'Pinned' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`notes-filter-tab ${centerTab === tab.id ? 'active' : ''}`}
                    onClick={() => {
                      setCenterTab(tab.id);
                      if (activeView === 'trash' || activeView === 'tags') setActiveView('all');
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="notes-toolbar-selects">
                <select
                  className="notes-select"
                  value={sortOptionId}
                  onChange={(e) => setSortOptionId(e.target.value)}
                  aria-label="Sort items"
                >
                  {SORT_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  className="notes-select"
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value)}
                  aria-label="Filter by item type"
                >
                  {TYPE_FILTERS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Folder Action Bar when inside a specific folder */}
            {currentFolder && !isViewer && (
              <div className="notes-folder-actions-bar">
                <span className="notes-folder-actions-info">
                  <strong>{currentFolder.name}</strong> &middot; {currentFolder.itemCount || 0} items
                </span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="notes-btn-outline"
                    style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                    onClick={() => openCreateFolder(currentFolder.id)}
                  >
                    <FolderPlus size={13} />
                    <span>Subfolder</span>
                  </button>
                  <button
                    type="button"
                    className="notes-btn-outline"
                    style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                    onClick={() => openRenameFolder(currentFolder)}
                  >
                    <Pencil size={13} />
                    <span>Rename</span>
                  </button>
                  <button
                    type="button"
                    className="notes-btn-outline"
                    style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                    onClick={() => openMoveFolder(currentFolder)}
                  >
                    <FolderInput size={13} />
                    <span>Move</span>
                  </button>
                  <button
                    type="button"
                    className="notes-btn-outline danger"
                    style={{ height: 30, fontSize: 12, padding: '0 10px' }}
                    onClick={() => setDeleteTarget({ kind: 'folder', target: currentFolder })}
                  >
                    <Trash2 size={13} />
                    <span>Delete</span>
                  </button>
                </div>
              </div>
            )}

            {/* Main Content Body */}
            <div className="notes-center-body">
              {loading ? (
                <div className="notes-empty">
                  <Loader2 size={24} className="spin" />
                  <span>Loading your library…</span>
                </div>
              ) : activeView === 'trash' ? (
                <div className="notes-empty">
                  <Trash2 size={28} color="var(--notes-muted)" />
                  <strong>Trash is empty</strong>
                  <p>Deleted notes and files are removed permanently after confirmation in this version.</p>
                </div>
              ) : activeView === 'tags' && !selectedTag ? (
                <div style={{ display: 'grid', gap: 12 }}>
                  <h3 className="notes-section-title">All Tags ({tagCounts.length})</h3>
                  {tagCounts.length === 0 ? (
                    <div className="notes-empty">
                      <Tag size={26} color="var(--notes-muted)" />
                      <strong>No tags yet</strong>
                      <p>Add comma-separated tags when creating notes, prompts, or uploading files.</p>
                    </div>
                  ) : (
                    <div className="notes-tags-wall">
                      {tagCounts.map(({ tag, count }) => {
                        const tStyle = getTagStyle(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            className="notes-tag-wall-chip"
                            style={{ background: tStyle.bg, color: tStyle.color }}
                            onClick={() => setSelectedTag(tag)}
                          >
                            <span>#{tag}</span>
                            <span className="notes-tag-wall-count">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {/* Folders 3x2 Grid */}
                  {visibleSubfolders.length > 0 && (
                    <section className="notes-section-block">
                      <h3 className="notes-section-title">
                        {search ? 'Matching Folders' : activeView === 'folder' ? 'Subfolders' : 'Folders'}
                      </h3>
                      <div className="notes-folders-grid">
                        {visibleSubfolders.map((folder) => {
                          const fStyle = getFolderStyle(folder);
                          const fItems = itemsByFolder.get(folder.id) || [];
                          const lastUpdated = latestUpdateByFolder.get(folder.id);
                          const subCount = (childrenByParent.get(folder.id) || []).length;
                          return (
                            <div
                              key={folder.id}
                              className={`notes-folder-card ${dropFolderId === folder.id ? 'drop-target' : ''}`}
                              onClick={() => openFolder(folder.id)}
                              onDragOver={(e) => {
                                if (!draggedItemId) return;
                                e.preventDefault();
                                setDropFolderId(folder.id);
                              }}
                              onDragLeave={() => setDropFolderId((prev) => (prev === folder.id ? null : prev))}
                              onDrop={(e) => handleDropOnFolder(folder.id, e)}
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  openFolder(folder.id);
                                }
                              }}
                            >
                              <div className="notes-folder-card-top">
                                <div className="notes-folder-solid-icon" style={{ background: fStyle.bg }}>
                                  <FolderGlyph icon={folder.icon} size={18} color="#FFFFFF" />
                                </div>
                                <div className="notes-folder-card-text">
                                  <div className="notes-folder-card-name">{folder.name}</div>
                                  <div className="notes-folder-card-meta">
                                    {folder.itemCount || 0} item{folder.itemCount === 1 ? '' : 's'}
                                    {subCount > 0 ? ` · ${subCount} sub` : ''}
                                    {` · Updated ${formatRelativeTime(lastUpdated)}`}
                                  </div>
                                </div>
                                {!isViewer && (
                                  <div className="notes-folder-hover-actions" onClick={(e) => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      className="notes-mini-action"
                                      title="Rename"
                                      onClick={() => openRenameFolder(folder)}
                                    >
                                      <Pencil size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="notes-mini-action danger"
                                      title="Delete"
                                      onClick={() => setDeleteTarget({ kind: 'folder', target: folder })}
                                    >
                                      <Trash2 size={12} />
                                    </button>
                                  </div>
                                )}
                              </div>

                              {fItems.length > 0 && (
                                <div className="notes-folder-previews">
                                  {fItems.slice(0, 5).map((it) =>
                                    it.itemType === 'image' && thumbUrls[it.id] ? (
                                      <img key={it.id} src={thumbUrls[it.id]} alt="" className="notes-folder-mini-img" />
                                    ) : (
                                      <div
                                        key={it.id}
                                        className={`notes-folder-mini-tile ${it.itemType === 'prompt' || it.itemType === 'code' ? 'dark' : 'light'}`}
                                        title={it.title}
                                      >
                                        <span />
                                        <span />
                                      </div>
                                    )
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {/* Recent & Pinned Items */}
                  {centerTab !== 'folders' && (
                    <section className="notes-section-block">
                      <h3 className="notes-section-title">
                        {search
                          ? `Matching Items (${visibleItems.length})`
                          : centerTab === 'pinned' || activeView === 'favorites'
                            ? `Pinned Items (${visibleItems.length})`
                            : centerTab === 'recent' || activeView === 'recent'
                              ? `Recent Notes (${visibleItems.length})`
                              : activeView === 'folder'
                                ? `Items (${visibleItems.length})`
                                : 'Recent & Pinned Items'}
                      </h3>

                      {visibleItems.length === 0 ? (
                        <div className="notes-empty">
                          <Upload size={26} color="var(--notes-muted)" />
                          <strong>No items here yet</strong>
                          <p>
                            {isInsidePrompts
                              ? 'Save your image-generation, coding, or writing prompts here for one-click copying, tags, and custom subfolders.'
                              : 'Create a note, AI prompt, code snippet, or drag & drop PNG, PDF, DOCX, code files, and ZIP archives right here.'}
                          </p>
                          {!isViewer && (
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                              <button type="button" className="notes-btn-primary" onClick={() => openCreateItem('auto')}>
                                <Plus size={14} />
                                <span>{isInsidePrompts ? 'New Prompt' : 'New Note'}</span>
                              </button>
                              <button type="button" className="notes-btn-outline" onClick={() => openCreateItem('link')}>
                                <Link2 size={14} />
                                <span>Save Link</span>
                              </button>
                              <button type="button" className="notes-btn-outline" onClick={() => fileInputRef.current?.click()}>
                                <Upload size={14} />
                                <span>Upload File</span>
                              </button>
                            </div>
                          )}
                        </div>
                      ) : viewMode === 'grid' ? (
                        <div className="notes-items-grid">{visibleItems.map(renderItemCardGrid)}</div>
                      ) : (
                        <div className="notes-items-rows">{visibleItems.map(renderItemRow)}</div>
                      )}
                    </section>
                  )}
                </>
              )}
            </div>
          </main>

          {/* RIGHT PANEL: Quick Preview + Tools */}
          {rightPanelOpen && (
            <aside className="notes-right-panel">
              <div className="notes-right-head">
                <div>
                  <h3 className="notes-right-title">Quick Preview</h3>
                  <div className="notes-right-subtitle">
                    {currentFolder ? `Selected: ${currentFolder.name}` : 'Quick Preview of selected folder'}
                  </div>
                </div>
                <button
                  type="button"
                  className="notes-mini-action"
                  aria-label="Close Quick Preview"
                  onClick={() => setRightPanelOpen(false)}
                >
                  <X size={15} />
                </button>
              </div>

              <div className="notes-right-section-label">Recent Activity &amp; Quick Tools</div>

              {/* Quick Notepad */}
              <div className="notes-tool-card">
                <div className="notes-tool-card-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <StickyNote size={14} color="var(--notes-muted)" />
                    <span>Quick Notepad</span>
                  </div>
                  {!isViewer && quickNoteText.trim() && (
                    <button
                      type="button"
                      className="notes-save-quick-btn"
                      disabled={savingQuickNote}
                      onClick={handleSaveQuickNote}
                    >
                      {savingQuickNote ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                      <span>Save</span>
                    </button>
                  )}
                </div>
                <textarea
                  className="notes-lined-textarea"
                  value={quickNoteText}
                  onChange={(e) => setQuickNoteText(e.target.value)}
                  disabled={isViewer}
                  placeholder={isViewer ? 'Viewer mode (read-only)' : 'Write a quick thought or prompt…'}
                  rows={5}
                />
              </div>

              {/* Recent Activity */}
              <div className="notes-tool-card">
                <div className="notes-tool-card-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Clock size={14} color="var(--notes-muted)" />
                    <span>Recent Activity</span>
                  </div>
                </div>
                {recentActivity.length === 0 ? (
                  <div className="notes-tool-empty">No recent activity yet.</div>
                ) : (
                  <div className="notes-activity-list">
                    {recentActivity.map((item) => {
                      const meta = getItemMeta(item.itemType);
                      const Icon = meta.Icon;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="notes-activity-row"
                          onClick={() => handleOpenPreview(item)}
                        >
                          <div className="notes-activity-icon" style={{ background: meta.bg, color: meta.color }}>
                            <Icon size={13} />
                          </div>
                          <div className="notes-activity-text">
                            <div className="notes-activity-top">
                              <span className="notes-activity-type">{meta.activityLabel}</span>
                              <span className="notes-activity-time">{formatRelativeTime(item.updatedAt)}</span>
                            </div>
                            <div className="notes-activity-title" title={item.title}>{item.title}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Storage Breakdown */}
              <div className="notes-tool-card">
                <div className="notes-tool-card-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <HardDrive size={14} color="var(--notes-muted)" />
                    <span>Storage Breakdown</span>
                  </div>
                </div>
                <StorageDonut
                  segments={storageSegments}
                  totalLabel={`${formatBytes(totalBytes)} used`}
                />
              </div>

              {/* Tags */}
              <div className="notes-tool-card">
                <div className="notes-tool-card-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Tag size={14} color="var(--notes-muted)" />
                    <span>Tags</span>
                  </div>
                </div>
                {tagCounts.length === 0 ? (
                  <div className="notes-tool-empty">Tags appear here once added to items.</div>
                ) : (
                  <div className="notes-right-tags">
                    {tagCounts.slice(0, 10).map(({ tag }) => {
                      const tStyle = getTagStyle(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          className={`notes-right-tag-chip ${selectedTag === tag ? 'active' : ''}`}
                          style={{ background: tStyle.bg, color: tStyle.color }}
                          onClick={() => setSelectedTag((prev) => (prev === tag ? '' : tag))}
                        >
                          #{tag}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>
      </div>

      {/* Create / Rename / Move Folder Modal */}
      {folderModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => !savingFolder && setFolderModal(null)}>
          <div className="card shortlister-modal" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3>
                {folderModal.mode === 'create'
                  ? 'Create Folder'
                  : folderModal.mode === 'rename'
                    ? 'Rename Folder'
                    : 'Move Folder'}
              </h3>
              <button type="button" className="btn-ghost" onClick={() => setFolderModal(null)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleSaveFolder} style={{ display: 'grid', gap: 12 }}>
              {folderModal.mode !== 'move' && (
                <div className="form-field">
                  <label className="form-label" htmlFor="notes-folder-name">Folder Name</label>
                  <input
                    id="notes-folder-name"
                    className="form-input"
                    value={folderNameInput}
                    onChange={(e) => setFolderNameInput(e.target.value)}
                    placeholder="e.g. Shiva Image Creation"
                    required
                    maxLength={80}
                    autoFocus
                  />
                </div>
              )}
              {folderModal.mode !== 'rename' && (
                <div className="form-field">
                  <label className="form-label" htmlFor="notes-folder-parent">Parent Folder</label>
                  <select
                    id="notes-folder-parent"
                    className="form-input"
                    value={folderParentInput}
                    onChange={(e) => setFolderParentInput(e.target.value)}
                  >
                    <option value="">Root (Top Level)</option>
                    {folders
                      .filter((f) => folderModal.mode !== 'move' || f.id !== folderModal.folder.id)
                      .map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                  </select>
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="btn-secondary" onClick={() => setFolderModal(null)}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={savingFolder}>
                  {savingFolder ? <Loader2 size={14} className="spin" /> : null}
                  <span>{folderModal.mode === 'create' ? 'Create' : 'Save'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Note / Prompt / Code / Link Editor Modal */}
      {editorModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => !savingItem && setEditorModal(null)}>
          <div className="card shortlister-modal" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3>
                {editorModal.mode === 'create' ? 'Create Item' : `Edit ${getItemMeta(edType).label}`}
              </h3>
              <button type="button" className="btn-ghost" onClick={() => setEditorModal(null)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleSaveItem} style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                {editorModal.mode === 'create' && (
                  <div className="form-field">
                    <label className="form-label" htmlFor="notes-item-type">Type</label>
                    <select
                      id="notes-item-type"
                      className="form-input"
                      value={edType}
                      onChange={(e) => setEdType(e.target.value)}
                    >
                      <option value="note">Text Note</option>
                      <option value="prompt">AI Prompt</option>
                      <option value="code">Code Snippet</option>
                      <option value="link">Web Link</option>
                    </select>
                  </div>
                )}
                <div className="form-field" style={{ gridColumn: editorModal.mode === 'create' ? 'auto' : '1 / -1' }}>
                  <label className="form-label" htmlFor="notes-item-folder">Folder</label>
                  <select
                    id="notes-item-folder"
                    className="form-input"
                    value={edFolderId}
                    onChange={(e) => setEdFolderId(e.target.value)}
                  >
                    <option value="">Unfiled (Root)</option>
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="notes-item-title">Title</label>
                <input
                  id="notes-item-title"
                  className="form-input"
                  value={edTitle}
                  onChange={(e) => setEdTitle(e.target.value)}
                  placeholder={edType === 'prompt' ? 'e.g. Shiva Image Creation Prompt' : 'Enter title'}
                  required
                  maxLength={180}
                />
              </div>

              {edType === 'link' && (
                <div className="form-field">
                  <label className="form-label" htmlFor="notes-item-url">URL (https://...)</label>
                  <input
                    id="notes-item-url"
                    type="url"
                    className="form-input"
                    value={edUrl}
                    onChange={(e) => setEdUrl(e.target.value)}
                    placeholder="https://example.com"
                    required
                  />
                </div>
              )}

              <div className="form-field">
                <label className="form-label" htmlFor="notes-item-content">
                  {edType === 'prompt' ? 'Prompt Content' : edType === 'code' ? 'Code' : edType === 'link' ? 'Notes / Description' : 'Content'}
                </label>
                <textarea
                  id="notes-item-content"
                  className="form-input"
                  rows={edType === 'link' ? 4 : 9}
                  value={edContent}
                  onChange={(e) => setEdContent(e.target.value)}
                  placeholder={
                    edType === 'prompt'
                      ? 'Paste the full image-generation or AI prompt here...'
                      : 'Write your content here...'
                  }
                  style={edType === 'code' ? { fontFamily: 'JetBrains Mono, monospace', fontSize: 12.5 } : undefined}
                />
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="notes-item-tags">Tags (comma-separated)</label>
                <input
                  id="notes-item-tags"
                  className="form-input"
                  value={edTags}
                  onChange={(e) => setEdTags(e.target.value)}
                  placeholder="e.g. flux, cinematic, portrait"
                />
              </div>

              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input type="checkbox" checked={edFavorite} onChange={(e) => setEdFavorite(e.target.checked)} />
                <span>Mark as favorite / pinned</span>
              </label>

              <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div>
                  {editorModal.mode === 'edit' && edContent && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => handleCopyPrompt({ id: 'editor-copy', itemType: edType, content: edContent })}
                    >
                      {copiedId === 'editor-copy' ? <Check size={14} color="#16A34A" /> : <Copy size={14} />}
                      <span>{edType === 'prompt' ? 'Copy Prompt' : 'Copy Content'}</span>
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="btn-secondary" onClick={() => setEditorModal(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn-primary" disabled={savingItem}>
                    {savingItem ? <Loader2 size={14} className="spin" /> : null}
                    <span>{editorModal.mode === 'create' ? 'Save' : 'Update'}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* File Preview Modal */}
      {previewItem && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => setPreviewItem(null)}>
          <div className="card shortlister-modal notes-preview-modal" onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <div style={{ minWidth: 0 }}>
                <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {previewItem.title}
                </h3>
                <div className="notes-folder-card-meta">
                  {previewItem.filename} &middot; {formatBytes(previewItem.sizeBytes)} &middot; {formatDate(previewItem.updatedAt)}
                </div>
              </div>
              <button type="button" className="btn-ghost" onClick={() => setPreviewItem(null)}>
                <X size={16} />
              </button>
            </div>

            <div className="notes-preview-body">
              {previewLoading ? (
                <div className="notes-empty">
                  <Loader2 size={22} className="spin" />
                  <span>Loading preview…</span>
                </div>
              ) : previewItem.itemType === 'image' && previewBlobUrl ? (
                <img src={previewBlobUrl} alt={previewItem.title} className="notes-preview-img" />
              ) : String(previewItem.fileExt || '').toLowerCase() === '.pdf' && previewBlobUrl ? (
                <iframe
                  src={previewBlobUrl}
                  title={previewItem.title}
                  className="notes-preview-pdf"
                  referrerPolicy="no-referrer"
                />
              ) : previewItem.content ? (
                <pre className="notes-preview-code">{previewItem.content}</pre>
              ) : (
                <div className="notes-empty">
                  <File size={28} color="var(--notes-muted)" />
                  <span>Inline preview unavailable for this file type. Download to view.</span>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              {safeHref(previewItem.url) && (
                <a className="btn-secondary" href={safeHref(previewItem.url)} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={14} />
                  <span>Open Link</span>
                </a>
              )}
              <button type="button" className="btn-primary" onClick={(e) => handleDownloadItem(previewItem, e)}>
                <Download size={14} />
                <span>Download Original</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Move Item Modal */}
      {moveItemTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => !movingItem && setMoveItemTarget(null)}>
          <div className="card shortlister-modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3>Move &ldquo;{moveItemTarget.title}&rdquo;</h3>
              <button type="button" className="btn-ghost" onClick={() => setMoveItemTarget(null)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleMoveItem} style={{ display: 'grid', gap: 12 }}>
              <div className="form-field">
                <label className="form-label" htmlFor="notes-move-folder">Destination Folder</label>
                <select
                  id="notes-move-folder"
                  className="form-input"
                  value={moveTargetFolderId}
                  onChange={(e) => setMoveTargetFolderId(e.target.value)}
                >
                  <option value="">Unfiled (Root)</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="btn-secondary" onClick={() => setMoveItemTarget(null)}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={movingItem}>
                  {movingItem ? <Loader2 size={14} className="spin" /> : null}
                  <span>Move</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => !deleting && setDeleteTarget(null)}>
          <div className="card shortlister-modal" style={{ maxWidth: 430 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3>Confirm Delete</h3>
              <button type="button" className="btn-ghost" onClick={() => setDeleteTarget(null)}>
                <X size={16} />
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              {deleteTarget.kind === 'folder'
                ? `Delete folder "${deleteTarget.target.name}" along with all subfolders and files inside it? This cannot be undone.`
                : `Permanently delete "${deleteTarget.target.title}"? This cannot be undone.`}
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="btn-secondary" disabled={deleting} onClick={() => setDeleteTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                style={{ background: '#DC2626', borderColor: '#DC2626' }}
                disabled={deleting}
                onClick={handleConfirmDelete}
              >
                {deleting ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                <span>Delete</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
