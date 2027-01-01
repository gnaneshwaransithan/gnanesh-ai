import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BadgeCheck,
  Ban,
  BarChart2,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Link2,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  User,
  UserPlus,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../services/api.js';

const ROLE_LABELS = {
  main_admin: 'Main Admin',
  admin: 'Admin',
  user: 'User',
  viewer: 'Viewer',
};

const STATUS_LABELS = {
  active: 'Active',
  pending_approval: 'Pending Approval',
  rejected: 'Rejected',
  suspended: 'Suspended',
  banned: 'Permanently Banned',
  deleted: 'Deleted',
};

function getInitials(name, email) {
  const clean = String(name || email || 'U').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function formatDateParts(iso) {
  if (!iso) return { date: '--', time: 'Never' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: '--', time: 'Never' };
  const date = d.toLocaleDateString('en-US', {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
  });
  const time = d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  return { date, time };
}

function formatDateInline(iso) {
  if (!iso) return '—';
  const { date, time } = formatDateParts(iso);
  return date === '--' ? '—' : `${date}, ${time}`;
}

function csvEscape(val) {
  let str = String(val ?? '').trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function RoleIcon({ role }) {
  if (role === 'main_admin') return <Zap size={12} />;
  if (role === 'admin') return <ShieldCheck size={12} />;
  if (role === 'viewer') return <Eye size={12} />;
  return <User size={12} />;
}

export default function AdminPanelPage({ user, onOpenShortlister }) {
  const isProtectedPrimaryOwner =
    user?.role === 'main_admin' &&
    String(user?.email || '').trim().toLowerCase() === 'thalagnanesh101@gmail.com';
  const isMainAdmin = isProtectedPrimaryOwner;
  const [section, setSection] = useState('accounts'); // 'accounts' | 'audit' | 'google'
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [serviceAccountStatus, setServiceAccountStatus] = useState(null);
  const [centralizedForm, setCentralizedForm] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [connections, setConnections] = useState([]);
  const [counts, setCounts] = useState({});

  // Account Management state
  const [users, setUsers] = useState([]);
  const [userSummary, setUserSummary] = useState({
    total: 0,
    mainAdmins: 0,
    admins: 0,
    users: 0,
    viewers: 0,
    pendingApproval: 0,
    active: 0,
    suspended: 0,
    banned: 0,
    rejected: 0,
    deleted: 0,
  });
  const [userTotal, setUserTotal] = useState(0);
  const [accountTab, setAccountTab] = useState('all');
  const [userSearch, setUserSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [providerFilter, setProviderFilter] = useState('all');
  const [sortOption, setSortOption] = useState('created_at:desc');
  const [userPage, setUserPage] = useState(1);
  const userPageSize = 15;

  // Row dropdowns & copy feedback
  const [roleMenuId, setRoleMenuId] = useState(null);
  const [moreMenuId, setMoreMenuId] = useState(null);
  const [copiedUserEmailId, setCopiedUserEmailId] = useState(null);

  // Create Account modal/panel
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState('user');
  const [newStatus, setNewStatus] = useState('active');
  const [creatingUser, setCreatingUser] = useState(false);

  // Action modal (approve/reject/suspend/ban/restore/delete/role)
  const [actionModal, setActionModal] = useState(null);
  const [actionReason, setActionReason] = useState('');
  const [actionNextRole, setActionNextRole] = useState('user');
  const [actionBusy, setActionBusy] = useState(false);
  const [detailUser, setDetailUser] = useState(null);

  useEffect(() => {
    if (!detailUser && !actionModal && !showCreateModal) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      if (detailUser) setDetailUser(null);
      else if (actionModal && !actionBusy) setActionModal(null);
      else if (showCreateModal && !creatingUser) setShowCreateModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailUser, actionModal, actionBusy, showCreateModal, creatingUser]);

  // Audit logs state
  const [auditLogs, setAuditLogs] = useState([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditSearch, setAuditSearch] = useState('');
  const [auditTypeFilter, setAuditTypeFilter] = useState('all');
  const [auditPage, setAuditPage] = useState(1);
  const [auditLoading, setAuditLoading] = useState(false);

  // Google Form integration state
  const [googleBusy, setGoogleBusy] = useState(false);
  const [syncingId, setSyncingId] = useState(null);

  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    const closeMenus = () => {
      setRoleMenuId(null);
      setMoreMenuId(null);
    };
    window.addEventListener('click', closeMenus);
    return () => window.removeEventListener('click', closeMenus);
  }, []);

  const loadOverviewAndUsers = useCallback(async () => {
    if (!isMainAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErr('');
    try {
      const [sortBy, sortDir] = String(sortOption || 'created_at:desc').split(':');
      const [overviewRes, usersRes] = await Promise.all([
        api.admin.getOverview(),
        api.admin.listUsers({
          search: userSearch.trim() || undefined,
          role: roleFilter !== 'all' ? roleFilter : undefined,
          status: statusFilter !== 'all' ? statusFilter : undefined,
          provider: providerFilter !== 'all' ? providerFilter : undefined,
          sortBy,
          sortDir,
          page: userPage,
          limit: userPageSize,
        }),
      ]);
      setConfigured(Boolean(overviewRes?.configured));
      setServiceAccountStatus(overviewRes?.serviceAccountStatus || null);
      setCentralizedForm(overviewRes?.centralizedForm || null);
      const loadedJobs = Array.isArray(overviewRes?.jobs) ? overviewRes.jobs : [];
      setJobs(loadedJobs);
      setConnections(Array.isArray(overviewRes?.connections) ? overviewRes.connections : []);
      if (overviewRes?.counts) setCounts(overviewRes.counts);
      setUsers(Array.isArray(usersRes?.users) ? usersRes.users : []);
      setUserTotal(Number(usersRes?.total) || 0);
      if (usersRes?.summary) setUserSummary(usersRes.summary);
    } catch (e) {
      setErr(e?.message || 'Unable to load Main Admin Panel data.');
    } finally {
      setLoading(false);
    }
  }, [isMainAdmin, userSearch, roleFilter, statusFilter, providerFilter, sortOption, userPage]);

  const loadAuditLogs = useCallback(async () => {
    if (!isMainAdmin) return;
    setAuditLoading(true);
    try {
      const res = await api.admin.listAuditLogs({
        targetType: auditTypeFilter !== 'all' ? auditTypeFilter : undefined,
        search: auditSearch.trim() || undefined,
        page: auditPage,
        limit: 25,
      });
      setAuditLogs(Array.isArray(res?.logs) ? res.logs : []);
      setAuditTotal(Number(res?.total) || 0);
    } catch (e) {
      setErr(e?.message || 'Unable to load audit logs.');
    } finally {
      setAuditLoading(false);
    }
  }, [isMainAdmin, auditTypeFilter, auditSearch, auditPage]);

  useEffect(() => {
    loadOverviewAndUsers();
  }, [loadOverviewAndUsers]);

  useEffect(() => {
    if (section === 'audit') loadAuditLogs();
  }, [section, loadAuditLogs]);

  if (!isMainAdmin) {
    return (
      <div className="adm-page" style={{ maxWidth: 680 }}>
        <div
          className="adm-panel-card"
          style={{
            padding: 36,
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <ShieldCheck size={34} color="#DC2626" />
          <h1 style={{ margin: 0, fontSize: 20 }}>Main Admin Access Required</h1>
          <p style={{ margin: 0, fontSize: 13.5, color: '#64748B', maxWidth: 440 }}>
            Only Main Admin accounts can manage user accounts, security actions, audit logs, and centralized Google Form settings.
          </p>
        </div>
      </div>
    );
  }

  const selectAccountTab = (tabId, role, status) => {
    setAccountTab(tabId);
    setRoleFilter(role);
    setStatusFilter(status);
    setUserPage(1);
  };

  const openAction = (type, targetUser, extraRole = null) => {
    setRoleMenuId(null);
    setMoreMenuId(null);
    setActionReason('');
    setActionNextRole(extraRole || targetUser?.role || 'user');
    setActionModal({ type, user: targetUser });
  };

  const handleCopyUserEmail = async (u) => {
    try {
      await navigator.clipboard.writeText(u.email);
      setCopiedUserEmailId(u.id);
      setTimeout(() => setCopiedUserEmailId(null), 1500);
    } catch {
      setErr('Could not copy email address.');
    }
  };

  const handleExportAccountsCsv = () => {
    const headers = ['Name', 'Email', 'Role', 'Status', 'Approval', 'Registered', 'Last Login'];
    const lines = [headers.map(csvEscape).join(',')];
    for (const u of users) {
      lines.push(
        [
          u.name,
          u.email,
          ROLE_LABELS[u.role] || u.role,
          STATUS_LABELS[u.accountStatus] || u.accountStatus,
          u.approvalStatus || 'approved',
          u.createdAt ? String(u.createdAt).slice(0, 19).replace('T', ' ') : '',
          u.lastLoginAt ? String(u.lastLoginAt).slice(0, 19).replace('T', ' ') : 'Never',
        ]
          .map(csvEscape)
          .join(',')
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `gnanesh-ai-accounts-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExecuteAction = async () => {
    if (!actionModal?.user || actionBusy) return;
    const { type, user: target } = actionModal;
    setActionBusy(true);
    setErr('');
    setMsg('');
    try {
      if (type === 'approve') {
        await api.admin.approveUser(target.id, { role: actionNextRole });
        setMsg(`Approved ${target.email} as ${ROLE_LABELS[actionNextRole] || actionNextRole}.`);
      } else if (type === 'reject') {
        await api.admin.rejectUser(target.id, { reason: actionReason.trim() });
        setMsg(`Rejected registration for ${target.email}.`);
      } else if (type === 'suspend') {
        const res = await api.admin.suspendUser(target.id, { reason: actionReason.trim() });
        setMsg(
          `Suspended ${target.email} for 7 days (until ${formatDateInline(res?.user?.suspendedUntil)}). Active sessions revoked.`
        );
      } else if (type === 'ban') {
        await api.admin.banUser(target.id, { reason: actionReason.trim() });
        setMsg(`Permanently banned ${target.email}. All sessions revoked.`);
      } else if (type === 'restore') {
        await api.admin.restoreUser(target.id, { reason: actionReason.trim() });
        setMsg(`Restored ${target.email} to Active.`);
      } else if (type === 'delete') {
        await api.admin.deleteUser(target.id, { reason: actionReason.trim() });
        setMsg(`Deleted account ${target.email}. Sessions revoked; audit records preserved.`);
      } else if (type === 'role') {
        await api.admin.updateUserRole(target.id, actionNextRole);
        setMsg(
          `Updated role for ${target.email} to ${ROLE_LABELS[actionNextRole] || actionNextRole}.`
        );
      }
      setActionModal(null);
      await loadOverviewAndUsers();
      if (section === 'audit') await loadAuditLogs();
    } catch (e) {
      setErr(e?.message || 'Action could not be completed.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    if (creatingUser) return;
    setCreatingUser(true);
    setErr('');
    setMsg('');
    try {
      const res = await api.admin.createUser({
        name: newName.trim(),
        email: newEmail.trim(),
        password: newPassword || undefined,
        role: newRole,
        status: newStatus,
      });
      setMsg(
        `Created ${ROLE_LABELS[res?.user?.role] || newRole} account for ${res?.user?.email} (${STATUS_LABELS[res?.user?.accountStatus] || newStatus}).`
      );
      setNewName('');
      setNewEmail('');
      setNewPassword('');
      setNewRole('user');
      setNewStatus('active');
      setShowCreateModal(false);
      await loadOverviewAndUsers();
      if (section === 'audit') await loadAuditLogs();
    } catch (error) {
      setErr(error?.message || 'Could not create account.');
    } finally {
      setCreatingUser(false);
    }
  };

  const handleReconnectCentralized = async () => {
    setGoogleBusy(true);
    setErr('');
    setMsg('');
    try {
      const res = await api.shortlister.reconnectCentralizedGoogleForm({ syncImmediately: true });
      const s = res?.syncResult || {};
      if (s.status === 'failed' || s.error) {
        setErr(
          s.lastError ||
            s.error ||
            res?.warning ||
            'Centralized Google Form reconnected, but initial sync reported an error.'
        );
      } else {
        setMsg(
          `Centralized Google Form reconnected! Synced ${s.importedCount ?? 0} new, ${s.updatedCount ?? 0} updated, ${s.skippedDuplicateCount ?? 0} duplicate(s) skipped${s.failedCount ? `, ${s.failedCount} failed` : ''}.`
        );
      }
      await loadOverviewAndUsers();
    } catch (error) {
      setErr(error?.message || 'Failed to reconnect centralized Google Form.');
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleSyncNow = async (connectionId) => {
    setSyncingId(connectionId);
    setErr('');
    setMsg('');
    try {
      const res = await api.shortlister.syncGoogleSheetNow(connectionId);
      const s = res?.syncResult || {};
      if (s.status === 'failed') {
        setErr(
          s.lastError ||
            `Sync failed: ${s.failedCount ?? 0} row(s) failed, ${s.importedCount ?? 0} imported.`
        );
      } else {
        setMsg(
          `Sync complete: ${s.importedCount ?? 0} imported${s.updatedCount ? `, ${s.updatedCount} updated` : ''}, ${s.skippedDuplicateCount ?? 0} duplicate(s) skipped${s.failedCount ? `, ${s.failedCount} failed` : ''}.`
        );
      }
      await loadOverviewAndUsers();
    } catch (error) {
      setErr(error?.message || 'Sync failed.');
      await loadOverviewAndUsers();
    } finally {
      setSyncingId(null);
    }
  };

  const handleDisconnect = async (connectionId) => {
    setGoogleBusy(true);
    setErr('');
    setMsg('');
    try {
      await api.shortlister.disconnectGoogleSheet(connectionId);
      setMsg('Google Form disconnected. Existing candidate records are preserved.');
      await loadOverviewAndUsers();
    } catch (error) {
      setErr(error?.message || 'Failed to disconnect Google Form.');
    } finally {
      setGoogleBusy(false);
    }
  };

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const registeredToday = users.filter((u) => String(u.createdAt || '').startsWith(todayPrefix)).length;
  const adminTotal = (userSummary.mainAdmins || 0) + (userSummary.admins || 0);
  const regularTotal = (userSummary.users || 0) + (userSummary.viewers || 0);
  const nonDeletedTotal = Math.max(0, (userSummary.total || 0) - (userSummary.deleted || 0));
  const operationalPct =
    nonDeletedTotal > 0 ? Math.round(((userSummary.active || 0) / nonDeletedTotal) * 100) : 100;

  const userTotalPages = Math.max(1, Math.ceil(userTotal / userPageSize));
  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / 25));

  const segTabs = [
    { id: 'all', label: `All Accounts (${userSummary.total ?? 0})`, role: 'all', status: 'all' },
    { id: 'main_admin', label: `Main Admins (${userSummary.mainAdmins ?? 0})`, role: 'main_admin', status: 'all' },
    { id: 'admin', label: `Admins (${userSummary.admins ?? 0})`, role: 'admin', status: 'all' },
    { id: 'user', label: `Users (${userSummary.users ?? 0})`, role: 'user', status: 'all' },
    { id: 'viewer', label: `Viewers (${userSummary.viewers ?? 0})`, role: 'viewer', status: 'all' },
    { id: 'pending_approval', label: `Pending Approval (${userSummary.pendingApproval ?? 0})`, role: 'all', status: 'pending_approval' },
    { id: 'suspended', label: `Suspended (${userSummary.suspended ?? 0})`, role: 'all', status: 'suspended' },
    { id: 'banned', label: `Permanently Banned (${userSummary.banned ?? 0})`, role: 'all', status: 'banned' },
  ];

  const startIdx = userTotal === 0 ? 0 : (userPage - 1) * userPageSize + 1;
  const endIdx = Math.min(userPage * userPageSize, userTotal);

  return (
    <div className="adm-page">
      {/* Header */}
      <header className="adm-header">
        <div className="adm-header-left">
          <div className="adm-header-icon" aria-hidden="true">
            <Settings size={21} />
          </div>
          <div>
            <h1 className="adm-title">Main Admin Panel</h1>
            <p className="adm-subtitle">
              Complete account approval, 4-role access control, suspensions, permanent bans, audit logs &amp; Google Form integration.
            </p>
          </div>
        </div>
        <div className="adm-header-actions">
          <button type="button" className="adm-btn-outline" onClick={() => onOpenShortlister?.()}>
            <BarChart2 size={15} />
            <span>Resume Shortlister</span>
          </button>
          <button type="button" className="adm-btn-primary" onClick={() => setShowCreateModal(true)}>
            <Plus size={15} />
            <span>Create Account</span>
          </button>
        </div>
      </header>

      {/* Primary Underline Navigation Tabs */}
      <div className="adm-primary-tabs" role="tablist" aria-label="Admin Panel Sections">
        <button
          type="button"
          role="tab"
          aria-selected={section === 'accounts'}
          className={`adm-primary-tab ${section === 'accounts' ? 'active' : ''}`}
          onClick={() => setSection('accounts')}
        >
          <Users size={15} />
          <span>Account Management</span>
          {userSummary.pendingApproval > 0 && (
            <span className="adm-tab-badge">{userSummary.pendingApproval}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'audit'}
          className={`adm-primary-tab ${section === 'audit' ? 'active' : ''}`}
          onClick={() => setSection('audit')}
        >
          <FileText size={15} />
          <span>Audit Logs</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'google'}
          className={`adm-primary-tab ${section === 'google' ? 'active' : ''}`}
          onClick={() => setSection('google')}
        >
          <Plug size={15} />
          <span>Google Form Integration</span>
        </button>
      </div>

      {err && (
        <div className="alert alert-error" role="alert">
          <AlertCircle size={15} />
          <span>{err}</span>
        </div>
      )}
      {msg && (
        <div className="alert alert-success" role="status">
          <Check size={15} />
          <span>{msg}</span>
        </div>
      )}

      {/* SECTION 1: ACCOUNT MANAGEMENT */}
      {section === 'accounts' && (
        <>
          {/* 4 Pastel Summary KPI Cards */}
          <section className="adm-kpi-grid" aria-label="Account Summary">
            <div className="adm-kpi-card blue">
              <div className="adm-kpi-top">
                <div>
                  <div className="adm-kpi-label">Total Accounts</div>
                  <div className="adm-kpi-value">{userSummary.total ?? 0}</div>
                  <div className="adm-kpi-meta">
                    {userSummary.active ?? 0} Active &middot; {userSummary.pendingApproval ?? 0} Pending
                  </div>
                </div>
                <div className="adm-kpi-icon" aria-hidden="true">
                  <Users size={18} />
                </div>
              </div>
              <div className="adm-kpi-foot">+{registeredToday} registered today</div>
            </div>

            <div className="adm-kpi-card purple">
              <div className="adm-kpi-top">
                <div>
                  <div className="adm-kpi-label">Administrators</div>
                  <div className="adm-kpi-value">{adminTotal}</div>
                  <div className="adm-kpi-meta">
                    {userSummary.mainAdmins ?? 0} Main Admin &middot; {userSummary.admins ?? 0} Admins
                  </div>
                </div>
                <div className="adm-kpi-icon" aria-hidden="true">
                  <Shield size={18} />
                </div>
              </div>
              <div className="adm-kpi-foot">Platform owners</div>
            </div>

            <div className="adm-kpi-card indigo">
              <div className="adm-kpi-top">
                <div>
                  <div className="adm-kpi-label">Users &amp; Viewers</div>
                  <div className="adm-kpi-value">{regularTotal}</div>
                  <div className="adm-kpi-meta">
                    {userSummary.users ?? 0} Regular Users &middot; {userSummary.viewers ?? 0} Viewers
                  </div>
                </div>
                <div className="adm-kpi-icon" aria-hidden="true">
                  <Users size={18} />
                </div>
              </div>
              <div className="adm-kpi-foot">Active accounts</div>
            </div>

            <div className="adm-kpi-card green">
              <div className="adm-kpi-top">
                <div>
                  <div className="adm-kpi-label">Account Statuses</div>
                  <div className="adm-kpi-value">{userSummary.active ?? 0} Active</div>
                  <div className="adm-kpi-meta">
                    {userSummary.suspended ?? 0} Suspended &middot; {userSummary.banned ?? 0} Banned &middot; {userSummary.pendingApproval ?? 0} Pending
                  </div>
                </div>
                <div className="adm-kpi-icon" aria-hidden="true">
                  <CheckCircle2 size={18} />
                </div>
              </div>
              <div className="adm-kpi-foot">{operationalPct}% operational</div>
            </div>
          </section>

          {/* Main Accounts Table Card */}
          <section className="adm-panel-card" aria-label="Accounts Table">
            <div className="adm-panel-head">
              {/* Segmented Pill Filter Bar */}
              <div className="adm-seg-tabs" role="tablist" aria-label="Filter Accounts">
                {segTabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={accountTab === t.id}
                    className={`adm-seg-tab ${accountTab === t.id ? 'active' : ''}`}
                    onClick={() => selectAccountTab(t.id, t.role, t.status)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {/* Search + Filters + Refresh + Export CSV */}
              <div className="adm-toolbar">
                <div className="adm-search-box">
                  <Search size={14} color="#94A3B8" />
                  <input
                    type="text"
                    className="adm-search-input"
                    placeholder="Search by name, email, or role..."
                    aria-label="Search accounts"
                    value={userSearch}
                    onChange={(e) => {
                      setUserSearch(e.target.value);
                      setUserPage(1);
                    }}
                  />
                </div>

                <div className="adm-toolbar-right">
                  <label className="adm-filter-select">
                    <span>Role:</span>
                    <select
                      aria-label="Filter by role"
                      value={roleFilter}
                      onChange={(e) => {
                        setRoleFilter(e.target.value);
                        setAccountTab('all');
                        setUserPage(1);
                      }}
                    >
                      <option value="all">All Roles</option>
                      <option value="main_admin">Main Admin</option>
                      <option value="admin">Admin</option>
                      <option value="user">User</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  </label>

                  <label className="adm-filter-select">
                    <span>Status:</span>
                    <select
                      aria-label="Filter by status"
                      value={statusFilter}
                      onChange={(e) => {
                        setStatusFilter(e.target.value);
                        setAccountTab('all');
                        setUserPage(1);
                      }}
                    >
                      <option value="all">All Active/Pending</option>
                      <option value="active">Active</option>
                      <option value="pending_approval">Pending Approval</option>
                      <option value="approved">Approved</option>
                      <option value="rejected">Rejected</option>
                      <option value="suspended">Suspended</option>
                      <option value="banned">Permanently Banned</option>
                      <option value="deleted">Deleted</option>
                    </select>
                  </label>

                  <label className="adm-filter-select">
                    <span>Provider:</span>
                    <select
                      aria-label="Filter by authentication provider"
                      value={providerFilter}
                      onChange={(e) => {
                        setProviderFilter(e.target.value);
                        setUserPage(1);
                      }}
                    >
                      <option value="all">All Providers</option>
                      <option value="local">Email</option>
                      <option value="google">Google</option>
                    </select>
                  </label>

                  <label className="adm-filter-select">
                    <span>Sort:</span>
                    <select
                      aria-label="Sort accounts"
                      value={sortOption}
                      onChange={(e) => {
                        setSortOption(e.target.value);
                        setUserPage(1);
                      }}
                    >
                      <option value="created_at:desc">Registered (Newest)</option>
                      <option value="created_at:asc">Registered (Oldest)</option>
                      <option value="last_login_at:desc">Last Login (Newest)</option>
                      <option value="last_login_at:asc">Last Login (Oldest)</option>
                    </select>
                  </label>

                  <button type="button" className="adm-tool-btn" onClick={loadOverviewAndUsers}>
                    <RefreshCw size={13} />
                    <span>Refresh</span>
                  </button>

                  <button type="button" className="adm-tool-btn" onClick={handleExportAccountsCsv}>
                    <Download size={13} />
                    <span>Export CSV</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Email Address</th>
                    <th>Role</th>
                    <th>Status</th>
                    <th>Approval</th>
                    <th>Registered</th>
                    <th>Last Login</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', padding: 28, color: '#64748B' }}>
                        <Loader2 size={18} className="spin" style={{ verticalAlign: 'middle', marginRight: 8 }} />
                        Loading accounts...
                      </td>
                    </tr>
                  ) : users.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', padding: 28, color: '#64748B' }}>
                        No accounts match the current filter.
                      </td>
                    </tr>
                  ) : (
                    users.map((u) => {
                      const reg = formatDateParts(u.createdAt);
                      const lastLogin = formatDateParts(u.lastLoginAt);
                      const approvalKey = u.approvalStatus || 'approved';
                      const isPending = u.accountStatus === 'pending_approval';
                      const isSuspended = u.accountStatus === 'suspended';
                      const isBanned = u.accountStatus === 'banned';
                      const isRejected = u.accountStatus === 'rejected';
                      const isDeleted = u.accountStatus === 'deleted';
                      const isActive = u.accountStatus === 'active';

                      return (
                        <tr key={u.id}>
                          <td>
                            <div className="adm-user-cell">
                              <span className={`adm-avatar ${u.role || 'user'}`}>
                                {getInitials(u.name, u.email)}
                              </span>
                              <div>
                                <div className="adm-user-name">
                                  <span>{u.name}</span>
                                  {u.role === 'main_admin' && (
                                    <BadgeCheck size={15} color="#4F46E5" aria-label="Verified Main Admin" />
                                  )}
                                </div>
                                <div className="adm-date-sub">
                                  {u.authProvider === 'google' ? 'Google OAuth' : 'Email / Password'}
                                  {u.lastActivityAt ? ` · Active ${formatDateParts(u.lastActivityAt).date}` : ''}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td>
                            <div className="adm-email-cell">
                              <span>{u.email}</span>
                              <button
                                type="button"
                                className="adm-copy-btn"
                                title="Copy email"
                                onClick={() => handleCopyUserEmail(u)}
                                aria-label={`Copy ${u.email}`}
                              >
                                {copiedUserEmailId === u.id ? (
                                  <Check size={13} color="#10B981" />
                                ) : (
                                  <Copy size={13} />
                                )}
                              </button>
                            </div>
                          </td>

                          <td>
                            <span className={`adm-role-pill ${u.role || 'user'}`}>
                              <RoleIcon role={u.role} />
                              <span>{ROLE_LABELS[u.role] || u.role}</span>
                            </span>
                          </td>

                          <td>
                            <span className={`adm-status-pill ${u.accountStatus || 'active'}`}>
                              <span className="adm-status-dot" />
                              <span>{STATUS_LABELS[u.accountStatus] || u.accountStatus}</span>
                            </span>
                            {isSuspended && u.suspensionRemaining && (
                              <div className="adm-date-sub" style={{ color: '#C2410C' }}>
                                {u.suspensionRemaining} left
                              </div>
                            )}
                          </td>

                          <td>
                            <span className={`adm-approval-pill ${approvalKey}`}>
                              {approvalKey === 'approved' && <Check size={12} />}
                              {approvalKey === 'pending' && <Clock size={12} />}
                              {approvalKey === 'rejected' && <X size={12} />}
                              <span>
                                {approvalKey === 'approved'
                                  ? 'Approved'
                                  : approvalKey === 'pending'
                                    ? 'Pending'
                                    : 'Rejected'}
                              </span>
                            </span>
                          </td>

                          <td>
                            <div className="adm-date-main">{reg.date}</div>
                            <div className="adm-date-sub">{reg.time}</div>
                          </td>

                          <td>
                            <div className="adm-date-main" style={lastLogin.date === '--' ? { color: '#64748B' } : undefined}>
                              {lastLogin.date}
                            </div>
                            <div className="adm-date-sub">{lastLogin.time}</div>
                          </td>

                          <td>
                            <div className="adm-actions" onClick={(e) => e.stopPropagation()}>
                              {u.isProtectedOwner ? (
                                <span
                                  className="adm-role-pill main_admin"
                                  title="Permanent protected primary Main Admin account — cannot be demoted, suspended, banned, deleted, or modified."
                                >
                                  <ShieldCheck size={12} />
                                  <span>Protected Owner</span>
                                </span>
                              ) : (
                                <>
                                  {isActive && (
                                <>
                                  <div className="adm-act-edit-wrap">
                                    <button
                                      type="button"
                                      className="adm-act-btn neutral"
                                      onClick={() => {
                                        setMoreMenuId(null);
                                        setRoleMenuId((prev) => (prev === u.id ? null : u.id));
                                      }}
                                    >
                                      <Pencil size={12} />
                                      <span>Edit Role</span>
                                      <ChevronDown size={12} />
                                    </button>
                                    {roleMenuId === u.id && (
                                      <div className="adm-dropdown-menu" role="menu">
                                        {['main_admin', 'admin', 'user', 'viewer'].map((rKey) => (
                                          <button
                                            key={rKey}
                                            type="button"
                                            className="adm-dropdown-item"
                                            disabled={rKey === u.role}
                                            onClick={() => openAction('role', u, rKey)}
                                          >
                                            <RoleIcon role={rKey} />
                                            <span>{ROLE_LABELS[rKey]}</span>
                                            {rKey === u.role && <Check size={12} style={{ marginLeft: 'auto', color: '#4F46E5' }} />}
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                  <button type="button" className="adm-act-btn suspend" onClick={() => openAction('suspend', u)}>
                                    Suspend
                                  </button>
                                  <button type="button" className="adm-act-btn ban" onClick={() => openAction('ban', u)}>
                                    Ban
                                  </button>
                                </>
                              )}

                              {isPending && (
                                <>
                                  <button type="button" className="adm-act-btn approve" onClick={() => openAction('approve', u, u.role)}>
                                    <CheckCircle2 size={12} />
                                    <span>Approve</span>
                                  </button>
                                  <button type="button" className="adm-act-btn ban" onClick={() => openAction('reject', u)}>
                                    Reject
                                  </button>
                                </>
                              )}

                              {isSuspended && (
                                <>
                                  <button type="button" className="adm-act-btn approve" onClick={() => openAction('approve', u, u.role)}>
                                    Re-approve
                                  </button>
                                  <button type="button" className="adm-act-btn ban" onClick={() => openAction('ban', u)}>
                                    Ban
                                  </button>
                                </>
                              )}

                              {isBanned && (
                                <button type="button" className="adm-act-btn restore" onClick={() => openAction('restore', u)}>
                                  <RotateCcw size={12} />
                                  <span>Restore</span>
                                </button>
                              )}

                              {isRejected && (
                                <button type="button" className="adm-act-btn approve" onClick={() => openAction('approve', u, u.role)}>
                                  Approve
                                </button>
                              )}

                              <div className="adm-act-edit-wrap">
                                <button
                                  type="button"
                                  className="adm-more-btn"
                                  aria-label={`More actions for ${u.email}`}
                                  onClick={() => {
                                    setRoleMenuId(null);
                                    setMoreMenuId((prev) => (prev === u.id ? null : u.id));
                                  }}
                                >
                                  <MoreHorizontal size={16} />
                                </button>
                                {moreMenuId === u.id && (
                                  <div className="adm-dropdown-menu" role="menu">
                                    <button
                                      type="button"
                                      className="adm-dropdown-item"
                                      onClick={() => {
                                        setMoreMenuId(null);
                                        setDetailUser(u);
                                      }}
                                    >
                                      <Eye size={13} />
                                      <span>View Details</span>
                                    </button>
                                    {!isDeleted && (
                                      <button
                                        type="button"
                                        className="adm-dropdown-item danger"
                                        onClick={() => openAction('delete', u)}
                                      >
                                        <Trash2 size={13} />
                                        <span>Delete Account</span>
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div className="adm-footer">
              <span>
                Showing {startIdx}{endIdx > startIdx ? `–${endIdx}` : ''} of {userTotal} account{userTotal === 1 ? '' : 's'} &nbsp;|&nbsp; Page {userPage} of {userTotalPages}
              </span>
              <div className="adm-footer-pager">
                <button
                  type="button"
                  className="adm-page-arrow"
                  disabled={userPage <= 1}
                  aria-label="Previous page"
                  onClick={() => setUserPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  className="adm-page-arrow"
                  disabled={userPage >= userTotalPages}
                  aria-label="Next page"
                  onClick={() => setUserPage((p) => Math.min(userTotalPages, p + 1))}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          </section>
        </>
      )}

      {/* SECTION 2: AUDIT LOGS */}
      {section === 'audit' && (
        <section className="adm-panel-card" aria-label="Security Audit Logs">
          <div className="adm-panel-head">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Account &amp; Security Audit Logs</h2>
                <p style={{ margin: '2px 0 0', fontSize: 12.5, color: '#64748B' }}>
                  Immutable history of approvals, role changes, suspensions, permanent bans, deletions, candidate deletions &amp; login security events.
                </p>
              </div>
              <button type="button" className="adm-tool-btn" onClick={loadAuditLogs}>
                <RefreshCw size={13} />
                <span>Refresh</span>
              </button>
            </div>
            <div className="adm-toolbar">
              <div className="adm-search-box" style={{ maxWidth: 320, width: '100%' }}>
                <Search size={14} color="#94A3B8" />
                <input
                  type="text"
                  aria-label="Search audit logs"
                  className="adm-search-input"
                  placeholder="Search actor, target, action, or reason..."
                  value={auditSearch}
                  onChange={(e) => {
                    setAuditSearch(e.target.value);
                    setAuditPage(1);
                  }}
                />
              </div>
              <label className="adm-filter-select">
                <span>Type:</span>
                <select
                  aria-label="Filter audit target type"
                  value={auditTypeFilter}
                  onChange={(e) => {
                    setAuditTypeFilter(e.target.value);
                    setAuditPage(1);
                  }}
                >
                  <option value="all">All Event Types</option>
                  <option value="user">Accounts</option>
                  <option value="auth">Login Security</option>
                  <option value="candidate">Candidate Deletions</option>
                </select>
              </label>
            </div>
          </div>

          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Actor</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {auditLoading ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 24, color: '#64748B' }}>
                      Loading audit logs...
                    </td>
                  </tr>
                ) : auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 24, color: '#64748B' }}>
                      No audit events recorded yet.
                    </td>
                  </tr>
                ) : (
                  auditLogs.map((log) => (
                    <tr key={log.id}>
                      <td style={{ whiteSpace: 'nowrap', color: '#64748B', fontSize: 12 }}>
                        {formatDateInline(log.createdAt)}
                      </td>
                      <td>
                        <span className="adm-role-pill main_admin">{log.action}</span>
                      </td>
                      <td style={{ fontSize: 12.5 }}>
                        <strong>{log.targetType}</strong>: {log.targetLabel || log.targetId || '—'}
                      </td>
                      <td style={{ fontSize: 12.5 }}>{log.actorEmail || 'System'}</td>
                      <td style={{ fontSize: 12, color: '#64748B' }}>{log.reason || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="adm-footer">
            <span>{auditTotal} event{auditTotal === 1 ? '' : 's'} &nbsp;|&nbsp; Page {auditPage} of {auditTotalPages}</span>
            <div className="adm-footer-pager">
              <button type="button" className="adm-page-arrow" disabled={auditPage <= 1} onClick={() => setAuditPage((p) => Math.max(1, p - 1))}>
                <ChevronLeft size={14} />
              </button>
              <button type="button" className="adm-page-arrow" disabled={auditPage >= auditTotalPages} onClick={() => setAuditPage((p) => Math.min(auditTotalPages, p + 1))}>
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* SECTION 3: CENTRALIZED GOOGLE FORM INTEGRATION */}
      {section === 'google' && (
        <section className="adm-panel-card" style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 16 }} aria-label="Google Form Integration">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Google Form Integration (Centralized)</h2>
              <p style={{ margin: '3px 0 0', fontSize: 12.5, color: '#64748B' }}>
                Single centralized Service Account connection for the whole organization ({counts.googleFormCandidates ?? 0} Google Form candidate(s), {counts.manualUploadCandidates ?? 0} manual upload(s)). Auto-sync runs every 5 minutes.
              </p>
            </div>
            {configured && (
              <span className="adm-status-pill active">
                <span className="adm-status-dot" />
                <span>Read-Only Ready</span>
              </span>
            )}
          </div>

          {!configured && !loading ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="alert alert-error" style={{ fontSize: 13 }}>
                <AlertCircle size={15} />
                <span>
                  <strong>Service Account not configured by admin.</strong>{' '}
                  {serviceAccountStatus?.reason === 'invalid_private_key_format' ? (
                    <>
                      <code>GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY</code> is set but is not a valid PEM private key. Paste the full key including <code>-----BEGIN PRIVATE KEY-----</code> and <code>-----END PRIVATE KEY-----</code>.
                    </>
                  ) : serviceAccountStatus?.missingVars?.length > 0 ? (
                    <>
                      Missing backend environment variable(s):{' '}
                      <code>{serviceAccountStatus.missingVars.join(', ')}</code>.
                    </>
                  ) : (
                    <>
                      Set <code>GOOGLE_SERVICE_ACCOUNT_EMAIL</code> and <code>GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY</code> in backend environment settings.
                    </>
                  )}
                </span>
              </div>
              {(counts.legacyConnectionsCount || 0) > 0 && (
                <div style={{ fontSize: 12.5, color: '#64748B' }}>
                  Note: {counts.legacyConnectionsCount} legacy non-Service-Account connection record(s) exist in the database. Configure the Service Account environment variables and reconnect the Google Form to resume automatic syncing.
                </div>
              )}
            </div>
          ) : connections.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {connections.map((c) => {
                const jobTitle = jobs.find((j) => j.id === c.jobId)?.title || c.jobId;
                const isSyncing = syncingId === c.id;
                return (
                  <div
                    key={c.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 12,
                      flexWrap: 'wrap',
                      padding: '14px 16px',
                      borderRadius: 10,
                      border: '1px solid #E2E8F0',
                      background: '#F8FAFC',
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 240, flex: 1 }}>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>
                        {c.spreadsheetName || c.spreadsheetId}{' '}
                        <span style={{ fontWeight: 400, color: '#64748B' }}>&middot; {jobTitle}</span>
                      </div>
                      <div style={{ fontSize: 12, color: '#64748B' }}>
                        Tab: {c.worksheetName} &middot; Status: {c.status}
                        {c.lastSyncedAt ? ` · Last synced: ${formatDateInline(c.lastSyncedAt)}` : ' · Not synced yet'}
                      </div>
                      {c.formUrl && /^https?:\/\//i.test(c.formUrl) && (
                        <a href={c.formUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12, color: '#4F46E5', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <ExternalLink size={12} />
                          <span>Open linked Google Form</span>
                        </a>
                      )}
                      {c.lastError && <div style={{ fontSize: 12, color: '#DC2626' }}>Last error: {c.lastError}</div>}
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" className="adm-tool-btn" disabled={isSyncing || googleBusy || !configured} onClick={() => handleSyncNow(c.id)}>
                        {isSyncing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                        <span>Sync Now</span>
                      </button>
                      <button type="button" className="adm-act-btn ban" disabled={googleBusy || isSyncing} onClick={() => handleDisconnect(c.id)} title="Disconnect (preserves existing candidates)">
                        <Trash2 size={13} />
                        <span>Disconnect</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : jobs.length === 0 ? (
            <div style={{ fontSize: 13, color: '#64748B' }}>
              Create a job opening in <strong>Resume Shortlister</strong> first so the centralized Google Form can connect automatically.
            </div>
          ) : (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 12,
                flexWrap: 'wrap',
                padding: '14px 16px',
                borderRadius: 10,
                border: '1px solid #E2E8F0',
                background: '#F8FAFC',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 240, flex: 1 }}>
                <div style={{ fontSize: 14, fontWeight: 600 }}>
                  {centralizedForm?.spreadsheetName || 'Centralized Google Form'}{' '}
                  {centralizedForm?.targetJobTitle && (
                    <span style={{ fontWeight: 400, color: '#64748B' }}>&middot; {centralizedForm.targetJobTitle}</span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: '#64748B' }}>
                  Tab: {centralizedForm?.worksheetName || 'Form responses 1'} &middot; Status:{' '}
                  {centralizedForm?.disconnected ? 'disconnected' : 'awaiting automatic connection'}
                </div>
                {centralizedForm?.formUrl && /^https?:\/\//i.test(centralizedForm.formUrl) && (
                  <a href={centralizedForm.formUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12, color: '#4F46E5', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <ExternalLink size={12} />
                    <span>Open linked Google Form</span>
                  </a>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="adm-btn-primary"
                  disabled={googleBusy || !configured}
                  onClick={handleReconnectCentralized}
                >
                  {googleBusy ? <Loader2 size={14} className="spin" /> : <Link2 size={14} />}
                  <span>Reconnect Centralized Form</span>
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* CREATE ACCOUNT MODAL */}
      {showCreateModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Create Account" onClick={() => !creatingUser && setShowCreateModal(false)}>
          <div className="card shortlister-modal" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <UserPlus size={17} color="#2563EB" />
                <span>Create New Account</span>
              </h3>
              <button type="button" className="btn-ghost" disabled={creatingUser} onClick={() => setShowCreateModal(false)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleCreateUser} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="form-field">
                <label className="form-label" htmlFor="ca-name">Full Name</label>
                <input id="ca-name" type="text" className="form-input" value={newName} onChange={(e) => setNewName(e.target.value)} required minLength={2} placeholder="e.g. Priya Sharma" />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="ca-email">Email Address</label>
                <input id="ca-email" type="email" className="form-input" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} required placeholder="name@company.com" />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="ca-password">Initial Password (optional for Google Sign-In)</label>
                <input id="ca-password" type="password" className="form-input" minLength={8} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="Leave blank for Google login" />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="form-field">
                  <label className="form-label" htmlFor="ca-role">Role</label>
                  <select id="ca-role" className="form-input" value={newRole} onChange={(e) => setNewRole(e.target.value)}>
                    <option value="user">User</option>
                    <option value="viewer">Viewer (Read-Only)</option>
                    <option value="admin">Admin</option>
                    <option value="main_admin">Main Admin</option>
                  </select>
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="ca-status">Account Status</label>
                  <select id="ca-status" className="form-input" value={newStatus} onChange={(e) => setNewStatus(e.target.value)}>
                    <option value="active">Active (Approved)</option>
                    <option value="pending_approval">Pending Approval</option>
                  </select>
                </div>
              </div>
              <p style={{ margin: 0, fontSize: 11.5, color: '#64748B' }}>
                Passwords are stored strictly hashed and are never shown or emailed in plain text.
              </p>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="adm-tool-btn" disabled={creatingUser} onClick={() => setShowCreateModal(false)}>Cancel</button>
                <button type="submit" className="adm-btn-primary" disabled={creatingUser}>
                  {creatingUser ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
                  <span>{creatingUser ? 'Creating...' : 'Create Account'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CONFIRMATION ACTION MODAL */}
      {actionModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => !actionBusy && setActionModal(null)}>
          <div className="card shortlister-modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, color: actionModal.type === 'ban' || actionModal.type === 'delete' ? '#DC2626' : actionModal.type === 'suspend' ? '#C2410C' : 'var(--text-primary)' }}>
                {actionModal.type === 'ban' && <Ban size={17} />}
                {actionModal.type === 'suspend' && <Clock size={17} />}
                {actionModal.type === 'delete' && <Trash2 size={17} />}
                {actionModal.type === 'role' && <ShieldAlert size={17} />}
                <span>
                  {actionModal.type === 'approve' && 'Approve Account'}
                  {actionModal.type === 'reject' && 'Reject Account Registration'}
                  {actionModal.type === 'suspend' && 'Suspend Account (7 Days)'}
                  {actionModal.type === 'ban' && 'Permanently Ban Account'}
                  {actionModal.type === 'restore' && 'Restore Account Access'}
                  {actionModal.type === 'delete' && 'Delete User Account'}
                  {actionModal.type === 'role' && 'Confirm Role Change'}
                </span>
              </h3>
              <button type="button" className="btn-ghost" disabled={actionBusy} onClick={() => setActionModal(null)}>
                <X size={16} />
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }}>
              <div style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #E2E8F0', background: '#F8FAFC' }}>
                <strong>{actionModal.user.name}</strong>
                <div style={{ fontSize: 12, color: '#64748B' }}>{actionModal.user.email}</div>
              </div>
              {actionModal.type === 'suspend' && (
                <p style={{ margin: 0, color: '#475569' }}>
                  Login will be blocked for <strong>exactly 7 days</strong> and all active sessions will be revoked.
                  After 7 days, the account moves to <strong>Pending Approval</strong> and requires Main Admin reapproval.
                </p>
              )}
              {actionModal.type === 'ban' && (
                <p style={{ margin: 0, color: '#991B1B' }}>
                  <strong>Permanent Ban:</strong> Blocks email/password and Google sign-in with <strong>no automatic expiry</strong>.
                  All active sessions will be revoked immediately. Only a Main Admin can restore it.
                </p>
              )}
              {actionModal.type === 'delete' && (
                <p style={{ margin: 0, color: '#991B1B' }}>
                  Revokes all active sessions, password credentials, and linked Google identities while safely preserving audit history, unrelated candidates, and shared Google integration settings.
                </p>
              )}
              {actionModal.type === 'role' && (
                <p style={{ margin: 0, color: '#475569' }}>
                  Change role from <strong>{ROLE_LABELS[actionModal.user.role] || actionModal.user.role}</strong> to{' '}
                  <strong>{ROLE_LABELS[actionNextRole] || actionNextRole}</strong>. Active sessions will be revoked so updated permissions apply immediately.
                </p>
              )}
              {actionModal.type === 'approve' && (
                <div className="form-field">
                  <label className="form-label" htmlFor="modal-approve-role">Assigned Role</label>
                  <select id="modal-approve-role" className="form-input" value={actionNextRole} onChange={(e) => setActionNextRole(e.target.value)}>
                    <option value="user">User</option>
                    <option value="viewer">Viewer (Read-Only)</option>
                    <option value="admin">Admin</option>
                    <option value="main_admin">Main Admin</option>
                  </select>
                </div>
              )}
              {['reject', 'suspend', 'ban', 'restore', 'delete'].includes(actionModal.type) && (
                <div className="form-field">
                  <label className="form-label" htmlFor="modal-action-reason">Reason (optional)</label>
                  <textarea id="modal-action-reason" rows={2} className="form-input" placeholder="Record rationale for the audit log..." value={actionReason} onChange={(e) => setActionReason(e.target.value)} />
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="adm-tool-btn" disabled={actionBusy} onClick={() => setActionModal(null)}>Cancel</button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={handleExecuteAction}
                  style={{
                    background: actionModal.type === 'ban' || actionModal.type === 'delete' ? '#DC2626' : actionModal.type === 'suspend' ? '#EA580C' : '#2563EB',
                    color: '#fff',
                    border: 'none',
                    borderRadius: 8,
                    padding: '8px 16px',
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: actionBusy ? 'not-allowed' : 'pointer',
                  }}
                >
                  {actionBusy ? 'Processing...' : 'Confirm'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ACCOUNT DETAILS MODAL */}
      {detailUser && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={() => setDetailUser(null)}>
          <div className="card shortlister-modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortlister-modal-head">
              <h3>Account Details</h3>
              <button type="button" className="btn-ghost" onClick={() => setDetailUser(null)}>
                <X size={16} />
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
              <div><strong>Name:</strong> {detailUser.name}</div>
              <div><strong>Email:</strong> {detailUser.email}</div>
              <div><strong>Role:</strong> {ROLE_LABELS[detailUser.role] || detailUser.role}</div>
              <div><strong>Status:</strong> {STATUS_LABELS[detailUser.accountStatus] || detailUser.accountStatus}</div>
              <div><strong>Auth Provider:</strong> {detailUser.authProvider}</div>
              <div><strong>Registered:</strong> {formatDateInline(detailUser.createdAt)}</div>
              <div><strong>Last Login:</strong> {formatDateInline(detailUser.lastLoginAt)}</div>
              <div><strong>Last Activity:</strong> {formatDateInline(detailUser.lastActivityAt)}</div>
              {detailUser.suspendedUntil && <div><strong>Suspension Ends:</strong> {formatDateInline(detailUser.suspendedUntil)} ({detailUser.suspensionRemaining || 'expired'})</div>}
              {detailUser.bannedAt && <div><strong>Banned At:</strong> {formatDateInline(detailUser.bannedAt)}</div>}
              {detailUser.deletedAt && <div><strong>Deleted At:</strong> {formatDateInline(detailUser.deletedAt)}</div>}
              {detailUser.statusReason && <div><strong>Reason:</strong> {detailUser.statusReason}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
                <button type="button" className="adm-tool-btn" onClick={() => setDetailUser(null)}>Close</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
