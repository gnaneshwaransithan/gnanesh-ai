import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  BellRing,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Edit3,
  Globe,
  Loader2,
  Mail,
  MessageCircle,
  Sparkles,
  Tag,
  Trash2,
} from 'lucide-react';
import { api } from '../services/api.js';

const REMINDER_META_KEY = 'gnanesh_ai_reminder_meta_v1';

const PRIORITIES = [
  { id: 'high', label: 'High Priority', color: '#DC2626', bg: 'rgba(220, 38, 38, 0.12)' },
  { id: 'medium', label: 'Medium Priority', color: '#D97706', bg: 'rgba(217, 119, 6, 0.12)' },
  { id: 'normal', label: 'Normal Priority', color: '#16A34A', bg: 'rgba(22, 163, 74, 0.12)' },
];

const CATEGORIES = [
  'Coding',
  'Website Auditor',
  'Document Studio',
  'Weekly Review',
  'Personal',
  'General',
];

function loadReminderMeta() {
  try {
    const raw = localStorage.getItem(REMINDER_META_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toLocalDateTimeInputs(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) return { date: '', time: '' };
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

function formatRelativeDue(dueIso) {
  const due = new Date(dueIso);
  if (Number.isNaN(due.getTime())) return '';
  const diffMs = due.getTime() - Date.now();
  const formatted = due.toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  if (diffMs <= 0) return `Due Now (${formatted})`;
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `In ${mins}m (${formatted})`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `In ${hrs} Hours (${formatted})`;
  return formatted;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export default function RemindersPage({ dueAlerts = [], onCompleteDueAlert, onRemindersChanged }) {
  const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
  const [naturalText, setNaturalText] = useState('');
  const [title, setTitle] = useState('');
  const [dateVal, setDateVal] = useState(() => toLocalDateTimeInputs().date);
  const [timeVal, setTimeVal] = useState('10:00');
  const [recurrence, setRecurrence] = useState('once');
  const [priority, setPriority] = useState('high');
  const [category, setCategory] = useState('Coding');
  const [notes, setNotes] = useState('');
  const [notifyPhone, setNotifyPhone] = useState('');
  const [notifyEmail, setNotifyEmail] = useState('');
  const [enabledChannels, setEnabledChannels] = useState({
    inApp: true,
    push: true,
    email: true,
    whatsapp: false,
  });
  const [channelStatus, setChannelStatus] = useState(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [editingId, setEditingId] = useState(null);

  const [reminders, setReminders] = useState([]);
  const [metaMap, setMetaMap] = useState(loadReminderMeta);
  const [rightTab, setRightTab] = useState('upcoming'); // 'upcoming' | 'completed' | 'categories'
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState('All');
  const [showCompletedCollapse, setShowCompletedCollapse] = useState(true);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState('');
  const [notifPermission, setNotifPermission] = useState(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );

  useEffect(() => {
    try {
      localStorage.setItem(REMINDER_META_KEY, JSON.stringify(metaMap));
    } catch {
      // ignore
    }
  }, [metaMap]);

  const loadReminders = async () => {
    try {
      const data = await api.reminders.list();
      setReminders(Array.isArray(data?.reminders) ? data.reminders : []);
    } catch (err) {
      setError(err.message || 'Could not load reminders.');
    } finally {
      setLoading(false);
    }
  };

  const loadChannelStatus = async () => {
    try {
      const status = await api.reminders.channelsStatus();
      setChannelStatus(status?.channels || null);
    } catch {
      // ignore if guest or unavailable
    }
  };

  useEffect(() => {
    loadReminders();
    loadChannelStatus();
  }, []);

  const applyQuickSuggestion = (preset) => {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    if (preset === 'tomorrow10') {
      const d = new Date(now.getTime() + 86400000);
      setDateVal(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
      setTimeVal('10:00');
      setRecurrence('once');
    } else if (preset === 'today18') {
      setDateVal(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
      setTimeVal('18:00');
      setRecurrence('once');
    } else if (preset === 'weekdays9') {
      setDateVal(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
      setTimeVal('09:00');
      setRecurrence('weekdays');
    } else if (preset === 'nextmon930') {
      const day = now.getDay();
      const daysUntilMon = (8 - day) % 7 || 7;
      const d = new Date(now.getTime() + daysUntilMon * 86400000);
      setDateVal(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
      setTimeVal('09:30');
      setRecurrence('once');
    }
  };

  const handleParseNatural = async () => {
    if (!naturalText.trim() || parsing) return;
    setParsing(true);
    setError('');
    try {
      const res = await api.reminders.parse({
        text: naturalText.trim(),
        tzOffsetMinutes: new Date().getTimezoneOffset(),
      });
      if (res?.parsed) {
        setTitle(res.parsed.title || naturalText.trim());
        setDateVal(res.parsed.localDate || dateVal);
        setTimeVal(res.parsed.localTime || timeVal);
        setRecurrence(res.parsed.recurrence || 'once');
      }
    } catch (err) {
      setError(err.message || 'Could not parse reminder text.');
    } finally {
      setParsing(false);
    }
  };

  const clearForm = () => {
    setEditingId(null);
    setNaturalText('');
    setTitle('');
    setNotes('');
    setNotifyPhone('');
    setNotifyEmail('');
    setEnabledChannels({ inApp: true, push: true, email: true, whatsapp: false });
    setRecurrence('once');
    setPriority('high');
    setCategory('Coding');
  };

  const handleSaveReminder = async (e) => {
    e.preventDefault();
    if (!title.trim() || !dateVal || !timeVal || saving) return;
    setSaving(true);
    setError('');
    try {
      const localDateTime = new Date(`${dateVal}T${timeVal}:00`);
      if (Number.isNaN(localDateTime.getTime())) {
        setError('Please enter a valid date and time.');
        setSaving(false);
        return;
      }
      const payload = {
        title: title.trim(),
        rawInput: naturalText.trim(),
        dueAt: localDateTime.toISOString(),
        timezone: localTimezone,
        recurrence,
        notifyEmail: notifyEmail.trim(),
        notifyPhone: notifyPhone.trim(),
        channels: enabledChannels,
      };
      let savedId = editingId;
      if (editingId) {
        await api.reminders.update(editingId, payload);
      } else {
        const res = await api.reminders.create(payload);
        savedId = res?.reminder?.id || null;
      }
      if (savedId) {
        setMetaMap((prev) => ({
          ...prev,
          [savedId]: {
            priority,
            category,
            notes: notes.trim(),
            phone: notifyPhone.trim(),
            email: notifyEmail.trim(),
          },
        }));
      }
      clearForm();
      await loadReminders();
      onRemindersChanged?.();
    } catch (err) {
      setError(err.message || 'Could not save reminder.');
    } finally {
      setSaving(false);
    }
  };

  const handleComplete = async (id) => {
    try {
      await api.reminders.complete(id);
      onCompleteDueAlert?.(id);
      await loadReminders();
      onRemindersChanged?.();
    } catch (err) {
      setError(err.message || 'Could not complete reminder.');
    }
  };

  const handleSnooze15 = async (r) => {
    try {
      const nextDue = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      await api.reminders.update(r.id, {
        title: r.title,
        dueAt: nextDue,
        timezone: r.timezone || localTimezone,
        recurrence: r.recurrence || 'once',
      });
      await loadReminders();
      onRemindersChanged?.();
    } catch (err) {
      setError(err.message || 'Could not snooze reminder.');
    }
  };

  const handleDelete = async (id) => {
    try {
      await api.reminders.remove(id);
      setReminders((prev) => prev.filter((r) => r.id !== id));
      onRemindersChanged?.();
    } catch (err) {
      setError(err.message || 'Could not delete reminder.');
    }
  };

  const startEdit = (r) => {
    const dt = toLocalDateTimeInputs(r.due_at);
    const meta = metaMap[r.id] || {};
    setEditingId(r.id);
    setTitle(r.title);
    setDateVal(dt.date);
    setTimeVal(dt.time);
    setRecurrence(r.recurrence || 'once');
    setPriority(meta.priority || 'normal');
    setCategory(meta.category || 'General');
    setNotes(meta.notes || '');
    setNotifyPhone(r.notify_phone || meta.phone || '');
    setNotifyEmail(r.notify_email || meta.email || '');
    setEnabledChannels(
      r.channels || { inApp: true, push: true, email: true, whatsapp: false }
    );
  };

  const requestNotifications = async () => {
    if (typeof Notification === 'undefined') {
      setError('This browser does not support system notifications.');
      return;
    }
    setError('');
    setPushBusy(true);
    try {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
      if (perm === 'granted') {
        if (
          typeof navigator !== 'undefined' &&
          'serviceWorker' in navigator &&
          'PushManager' in window &&
          channelStatus?.push?.configured &&
          channelStatus?.push?.publicKey
        ) {
          const reg = await navigator.serviceWorker.register('/sw.js');
          let sub = await reg.pushManager.getSubscription();
          if (!sub) {
            sub = await reg.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(channelStatus.push.publicKey),
            });
          }
          await api.reminders.subscribePush(sub.toJSON());
          await loadChannelStatus();
        }
        new Notification('Gnanesh AI Notifications Enabled', {
          body: 'System notifications are now active for your Smart Reminders.',
          tag: 'gnanesh-notif-test',
        });
      } else if (perm === 'denied') {
        setError('Browser notifications are blocked. Allow notifications in your browser site settings.');
      }
    } catch (err) {
      setError(err?.message || 'Could not enable Web Push notifications.');
    } finally {
      setPushBusy(false);
    }
  };

  const handleUnsubscribePush = async () => {
    setPushBusy(true);
    setError('');
    try {
      let endpoint = '';
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration('/sw.js');
        const sub = await reg?.pushManager?.getSubscription();
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe();
        }
      }
      await api.reminders.unsubscribePush(endpoint);
      await loadChannelStatus();
    } catch (err) {
      setError(err?.message || 'Could not unsubscribe push notifications.');
    } finally {
      setPushBusy(false);
    }
  };

  const upcoming = useMemo(() => reminders.filter((r) => r.status === 'pending'), [reminders]);
  const completed = useMemo(() => reminders.filter((r) => r.status === 'completed'), [reminders]);
  const dueTodayCount = useMemo(() => {
    const todayStr = toLocalDateTimeInputs().date;
    return upcoming.filter((r) => {
      const dueStr = toLocalDateTimeInputs(r.due_at).date;
      return dueStr <= todayStr;
    }).length;
  }, [upcoming]);

  const filteredUpcoming = useMemo(() => {
    if (selectedCategoryFilter === 'All') return upcoming;
    return upcoming.filter((r) => (metaMap[r.id]?.category || 'General') === selectedCategoryFilter);
  }, [upcoming, selectedCategoryFilter, metaMap]);

  return (
    <div className="page-scroll">
      <div className="reminders-shell">
        {/* Header */}
        <header className="reminders-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              className="feature-icon-badge"
              style={{ background: 'linear-gradient(135deg, #6366F1, #8B5CF6)' }}
            >
              <Bell size={19} color="#FFFFFF" />
            </div>
            <div>
              <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
                Smart Reminders
              </h1>
              <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
                Create reminders naturally or manually. Times shown in your local timezone:{' '}
                {localTimezone}.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '6px 12px', fontSize: 12 }}
              disabled={pushBusy}
              onClick={
                channelStatus?.push?.subscribed ? handleUnsubscribePush : requestNotifications
              }
            >
              <BellRing
                size={13}
                color={
                  channelStatus?.push?.subscribed || notifPermission === 'granted'
                    ? '#16A34A'
                    : undefined
                }
              />
              <span>
                {channelStatus?.push?.subscribed
                  ? 'Closed-Tab Web Push: Subscribed (Unsubscribe)'
                  : notifPermission === 'granted'
                    ? channelStatus?.push?.configured
                      ? 'Enable Closed-Tab Web Push'
                      : 'Browser Notifications: Enabled'
                    : 'Enable Browser Notifications'}
              </span>
            </button>
            <span className="reminders-tz-pill">
              <Globe size={13} />
              <span>Timezone: {localTimezone}</span>
            </span>
          </div>
        </header>

        {/* Due Alerts Banner (if any) */}
        {dueAlerts.length > 0 && (
          <div className="card reminders-due-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 13, color: '#D97706' }}>
              <BellRing size={15} />
              <span>Due Now ({dueAlerts.length})</span>
            </div>
            <div style={{ display: 'grid', gap: 6 }}>
              {dueAlerts.map((a) => (
                <div key={a.id} className="audit-history-item">
                  <strong style={{ fontSize: 13 }}>{a.title}</strong>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() => handleComplete(a.id)}
                  >
                    <Check size={12} /> Mark Done
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Two-Column Main Workspace */}
        <div className="reminders-grid">
          {/* LEFT COLUMN: Create New Smart Reminder */}
          <form className="card reminders-form-card" onSubmit={handleSaveReminder}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 style={{ fontSize: 15.5, fontWeight: 700, margin: 0 }}>
                {editingId ? 'Edit Smart Reminder' : 'Create New Smart Reminder'}
              </h2>
              <span className="feature-pill">
                <Sparkles size={12} /> AI NLP
              </span>
            </div>

            {/* Natural Language Quick Input */}
            <div className="form-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="form-label" htmlFor="rem-nlp">
                  Natural Language Quick Input (Optional)
                </label>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 11.5, color: 'var(--accent-primary)', padding: '2px 6px' }}
                  disabled={!naturalText.trim() || parsing}
                  onClick={handleParseNatural}
                >
                  {parsing ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                  <span>Parse with AI</span>
                </button>
              </div>
              <textarea
                id="rem-nlp"
                rows={2}
                className="form-input"
                placeholder='e.g., "Remind me tomorrow at 10 AM to review the project"'
                value={naturalText}
                onChange={(e) => setNaturalText(e.target.value)}
              />
            </div>

            {/* AI Suggestions */}
            <div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6 }}>
                AI Suggestions
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {[
                  { id: 'tomorrow10', label: 'Tomorrow 10:00 AM' },
                  { id: 'today18', label: 'Later Today at 6 PM' },
                  { id: 'weekdays9', label: 'Every Weekday at 9 AM' },
                  { id: 'nextmon930', label: 'Next Monday 9:30 AM' },
                ].map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="img-studio-preset-pill"
                    style={{ fontSize: 11.5 }}
                    onClick={() => applyQuickSuggestion(s.id)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Reminder Title */}
            <div className="form-field">
              <label className="form-label" htmlFor="rem-title">
                Reminder Title
              </label>
              <input
                id="rem-title"
                type="text"
                className="form-input"
                placeholder="Enter reminder title..."
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            {/* Recurrence & Priority */}
            <div className="responsive-two-col">
              <div className="form-field">
                <label className="form-label" htmlFor="rem-recurrence">
                  Recurrence
                </label>
                <select
                  id="rem-recurrence"
                  className="form-input"
                  value={recurrence}
                  onChange={(e) => setRecurrence(e.target.value)}
                >
                  <option value="once">One-time</option>
                  <option value="daily">Daily</option>
                  <option value="weekdays">Weekdays</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </select>
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="rem-priority">
                  Priority
                </label>
                <select
                  id="rem-priority"
                  className="form-input"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                >
                  {PRIORITIES.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Date & Time (Local) */}
            <div className="responsive-two-col">
              <div className="form-field">
                <label className="form-label" htmlFor="rem-date">
                  Date (Local)
                </label>
                <input
                  id="rem-date"
                  type="date"
                  className="form-input"
                  value={dateVal}
                  onChange={(e) => setDateVal(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="rem-time">
                  Time (Local)
                </label>
                <input
                  id="rem-time"
                  type="time"
                  className="form-input"
                  value={timeVal}
                  onChange={(e) => setTimeVal(e.target.value)}
                  required
                />
              </div>
            </div>

            {/* Category / Label */}
            <div className="form-field">
              <label className="form-label" htmlFor="rem-category">
                Category / Label
              </label>
              <select
                id="rem-category"
                className="form-input"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            {/* WhatsApp & Email Notification Targets */}
            <div className="responsive-two-col">
              <div className="form-field">
                <label className="form-label" htmlFor="rem-phone">
                  WhatsApp Number (Optional)
                </label>
                <input
                  id="rem-phone"
                  type="tel"
                  className="form-input"
                  placeholder="+91 9876543210"
                  value={notifyPhone}
                  onChange={(e) => setNotifyPhone(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="rem-email">
                  Notification Email (Optional)
                </label>
                <input
                  id="rem-email"
                  type="email"
                  className="form-input"
                  placeholder="you@example.com"
                  value={notifyEmail}
                  onChange={(e) => setNotifyEmail(e.target.value)}
                />
              </div>
            </div>

            {/* Notification Channel Toggles */}
            <div className="form-field">
              <span className="form-label">Notification Channels</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {[
                  { key: 'inApp', label: 'In-App' },
                  {
                    key: 'push',
                    label: channelStatus?.push?.configured ? 'Web Push' : 'Web Push (Setup Needed)',
                  },
                  {
                    key: 'email',
                    label: channelStatus?.email?.configured ? 'Email' : 'Email (Setup Needed)',
                  },
                  {
                    key: 'whatsapp',
                    label: channelStatus?.whatsapp?.configured
                      ? 'WhatsApp'
                      : 'WhatsApp (Disabled)',
                  },
                ].map((ch) => (
                  <label
                    key={ch.key}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '4px 9px',
                      borderRadius: 7,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-surface-elevated)',
                      fontSize: 11.5,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(enabledChannels[ch.key])}
                      onChange={(e) =>
                        setEnabledChannels((prev) => ({
                          ...prev,
                          [ch.key]: e.target.checked,
                        }))
                      }
                    />
                    <span>{ch.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Notes / Description */}
            <div className="form-field">
              <label className="form-label" htmlFor="rem-notes">
                Notes / Description (Optional)
              </label>
              <textarea
                id="rem-notes"
                rows={2}
                className="form-input"
                placeholder="Additional context, links, or notes..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{error}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10 }}>
              <button
                type="submit"
                className="btn-primary"
                style={{ flex: 1, justifyContent: 'center' }}
                disabled={saving || !title.trim()}
              >
                {saving ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
                <span>
                  {saving
                    ? 'Saving...'
                    : editingId
                    ? 'Update Smart Reminder'
                    : 'Save Smart Reminder'}
                </span>
              </button>
              <button type="button" className="btn-secondary" onClick={clearForm}>
                <Trash2 size={14} />
                <span>Clear</span>
              </button>
            </div>
          </form>

          {/* RIGHT COLUMN: 3 KPI Cards + Tabs + Reminders List */}
          <div className="reminders-right-col">
            <div className="reminders-kpi-grid">
              <div className="card reminders-kpi-card">
                <span>Upcoming</span>
                <strong>{upcoming.length} Reminders</strong>
              </div>
              <div className="card reminders-kpi-card">
                <span>Completed</span>
                <strong>{completed.length} Reminders</strong>
              </div>
              <div className="card reminders-kpi-card">
                <span>Active Today</span>
                <strong>{dueTodayCount} Due</strong>
              </div>
            </div>

            <section className="card reminders-list-card">
              <nav className="doc-studio-tabs">
                <button
                  type="button"
                  className={`doc-studio-tab ${rightTab === 'upcoming' ? 'active' : ''}`}
                  onClick={() => setRightTab('upcoming')}
                >
                  <Calendar size={13} />
                  <span>Upcoming &amp; Due ({upcoming.length})</span>
                </button>
                <button
                  type="button"
                  className={`doc-studio-tab ${rightTab === 'completed' ? 'active' : ''}`}
                  onClick={() => setRightTab('completed')}
                >
                  <CheckCircle2 size={13} />
                  <span>Completed ({completed.length})</span>
                </button>
                <button
                  type="button"
                  className={`doc-studio-tab ${rightTab === 'categories' ? 'active' : ''}`}
                  onClick={() => setRightTab('categories')}
                >
                  <Tag size={13} />
                  <span>Categories / Tags</span>
                </button>
              </nav>

              <div className="reminders-list-body">
                {rightTab === 'categories' && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
                    {['All', ...CATEGORIES].map((cat) => (
                      <button
                        key={cat}
                        type="button"
                        className={`img-studio-preset-pill ${selectedCategoryFilter === cat ? 'active' : ''}`}
                        onClick={() => {
                          setSelectedCategoryFilter(cat);
                          setRightTab('upcoming');
                        }}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                )}

                {loading ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 20, color: 'var(--text-secondary)' }}>
                    <Loader2 size={16} className="spin" />
                    <span>Loading reminders...</span>
                  </div>
                ) : rightTab === 'completed' ? (
                  completed.length === 0 ? (
                    <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                      No completed reminders yet.
                    </div>
                  ) : (
                    completed.map((r) => (
                      <div key={r.id} className="reminders-item-card completed">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontWeight: 600, fontSize: 13.5, textDecoration: 'line-through' }}>
                            {r.title}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                            Completed • {new Date(r.completed_at || r.updated_at || r.due_at).toLocaleString()}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ padding: 5 }}
                          onClick={() => handleDelete(r.id)}
                          title="Delete reminder"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))
                  )
                ) : filteredUpcoming.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                    No upcoming reminders. Create one on the left!
                  </div>
                ) : (
                  filteredUpcoming.map((r) => {
                    const meta = metaMap[r.id] || {};
                    const prio =
                      PRIORITIES.find((p) => p.id === meta.priority) || PRIORITIES[2];
                    const catLabel = meta.category || 'General';
                    return (
                      <div key={r.id} className="reminders-item-card">
                        <div style={{ minWidth: 0, flex: 1, display: 'grid', gap: 4 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span
                              className="reminders-prio-pill"
                              style={{ color: prio.color, background: prio.bg }}
                            >
                              ● {prio.label}
                            </span>
                            <span className="feature-pill" style={{ fontSize: 11 }}>
                              {catLabel}
                            </span>
                            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {formatRelativeDue(r.due_at)}
                              {r.recurrence && r.recurrence !== 'once'
                                ? ` • Recurring (${r.recurrence})`
                                : ''}
                            </span>
                          </div>
                          <div style={{ fontWeight: 700, fontSize: 14 }}>{r.title}</div>
                          {meta.notes && (
                            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              {meta.notes}
                            </div>
                          )}
                          {(r.notify_phone || r.notify_email || meta.phone || meta.email) && (
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11, color: 'var(--text-muted)' }}>
                              {(r.notify_phone || meta.phone) && (
                                <span>WhatsApp: {r.notify_phone || meta.phone}</span>
                              )}
                              {(r.notify_email || meta.email) && (
                                <span>Email: {r.notify_email || meta.email}</span>
                              )}
                            </div>
                          )}
                          {r.deliveryStatus && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                              {[
                                { label: 'In-App', val: r.deliveryStatus.inApp },
                                { label: 'Push', val: r.deliveryStatus.push },
                                { label: 'Email', val: r.deliveryStatus.email },
                                { label: 'WhatsApp', val: r.deliveryStatus.whatsapp },
                              ].map((st) => {
                                if (!st.val) return null;
                                const s = st.val.status || (st.val.sent ? 'sent' : 'pending');
                                const ok = s === 'sent' || s === 'queued';
                                return (
                                  <span
                                    key={st.label}
                                    className="feature-pill"
                                    style={{
                                      fontSize: 10.5,
                                      color: ok ? '#16A34A' : 'var(--text-muted)',
                                    }}
                                    title={st.val.reason || s}
                                  >
                                    {st.label}: {s}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ padding: '5px 10px', fontSize: 12 }}
                            onClick={() => handleComplete(r.id)}
                          >
                            <Check size={13} color="#16A34A" />
                            <span>Done</span>
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ padding: '5px 10px', fontSize: 12 }}
                            onClick={() => handleSnooze15(r)}
                          >
                            <Clock size={12} />
                            <span>Snooze 15m</span>
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ padding: '5px 9px', fontSize: 12 }}
                            onClick={() => startEdit(r)}
                          >
                            <Edit3 size={12} />
                            <span>Edit</span>
                          </button>
                          <a
                            href={`https://wa.me/${(r.notify_phone || meta.phone || '').replace(/[^\d]/g, '')}?text=${encodeURIComponent(
                              `Gnanesh AI Reminder: ${r.title} (${new Date(r.due_at).toLocaleString()})`
                            )}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn-secondary"
                            style={{ padding: '5px 8px', fontSize: 12, textDecoration: 'none' }}
                            title="Send reminder via WhatsApp"
                          >
                            <MessageCircle size={12} color="#16A34A" />
                          </a>
                          <a
                            href={`mailto:${encodeURIComponent(r.notify_email || meta.email || '')}?subject=${encodeURIComponent(
                              `Reminder: ${r.title}`
                            )}&body=${encodeURIComponent(
                              `Reminder: ${r.title}\nScheduled: ${new Date(r.due_at).toLocaleString()}`
                            )}`}
                            className="btn-secondary"
                            style={{ padding: '5px 8px', fontSize: 12, textDecoration: 'none' }}
                            title="Send reminder via Email"
                          >
                            <Mail size={12} color="#2563EB" />
                          </a>
                          <button
                            type="button"
                            className="btn-ghost"
                            style={{ padding: 5, color: '#DC2626' }}
                            onClick={() => handleDelete(r.id)}
                            title="Delete"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}

                {/* Collapsible Completed Reminders footer inside Upcoming tab */}
                {rightTab === 'upcoming' && completed.length > 0 && (
                  <div className="reminders-completed-footer">
                    <button
                      type="button"
                      className="reminders-completed-toggle"
                      onClick={() => setShowCompletedCollapse((v) => !v)}
                    >
                      <span>Completed Reminders ({completed.length})</span>
                      {showCompletedCollapse ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {showCompletedCollapse && (
                      <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                        {completed.slice(0, 5).map((c) => (
                          <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                            <Check size={13} color="#16A34A" />
                            <span style={{ textDecoration: 'line-through' }}>{c.title}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
