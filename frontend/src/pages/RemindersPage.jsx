import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  BellRing,
  Check,
  Clock,
  Edit3,
  Loader2,
  Plus,
  Trash2,
} from 'lucide-react';
import { api } from '../services/api.js';

function toLocalDateTimeInputs(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) return { date: '', time: '' };
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

export default function RemindersPage({ dueAlerts = [], onCompleteDueAlert, onRemindersChanged }) {
  const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
  const [naturalText, setNaturalText] = useState('');
  const [title, setTitle] = useState('');
  const [dateVal, setDateVal] = useState(() => toLocalDateTimeInputs().date);
  const [timeVal, setTimeVal] = useState('09:00');
  const [recurrence, setRecurrence] = useState('once');
  const [editingId, setEditingId] = useState(null);

  const [reminders, setReminders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState('');
  const [notifPermission, setNotifPermission] = useState(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );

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

  useEffect(() => {
    loadReminders();
  }, []);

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
      };
      if (editingId) {
        await api.reminders.update(editingId, payload);
      } else {
        await api.reminders.create(payload);
      }
      setEditingId(null);
      setNaturalText('');
      setTitle('');
      setRecurrence('once');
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
    setEditingId(r.id);
    setTitle(r.title);
    setDateVal(dt.date);
    setTimeVal(dt.time);
    setRecurrence(r.recurrence || 'once');
  };

  const requestNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    try {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
    } catch {
      // ignore
    }
  };

  const upcoming = reminders.filter((r) => r.status === 'pending');
  const completed = reminders.filter((r) => r.status === 'completed');

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 940 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Smart Reminders</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
              Create reminders naturally or manually. Times shown in your local timezone:{' '}
              <strong>{localTimezone}</strong>.
            </p>
          </div>
          {notifPermission === 'default' && (
            <button type="button" className="btn-secondary" onClick={requestNotifications}>
              <Bell size={14} />
              <span>Enable Browser Notifications</span>
            </button>
          )}
          {notifPermission === 'denied' && (
            <span className="feature-pill" style={{ color: 'var(--error)' }}>
              Notifications Blocked (Enable in Browser Settings)
            </span>
          )}
          {notifPermission === 'granted' && (
            <span className="feature-pill">
              <BellRing size={12} style={{ marginRight: 4 }} />
              Browser Notifications Enabled
            </span>
          )}
        </div>

        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          Note: In-app alerts and browser notifications trigger while Gnanesh AI is open in your
          browser. Closed-browser delivery requires Web Push (VAPID keys + Service Worker).
        </div>

        {dueAlerts.length > 0 && (
          <div className="card" style={{ borderColor: 'var(--accent-primary)', display: 'grid', gap: 8 }}>
            <div className="card-title" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
              <BellRing size={15} color="var(--accent-primary)" />
              <span>Due Reminder Alert{dueAlerts.length > 1 ? 's' : ''}</span>
            </div>
            {dueAlerts.map((a) => (
              <div
                key={a.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  fontSize: 13,
                }}
              >
                <span>
                  <strong>{a.title}</strong> ({new Date(a.due_at).toLocaleString()})
                </span>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: '5px 10px', fontSize: 12 }}
                  onClick={() => handleComplete(a.id)}
                >
                  <Check size={13} />
                  <span>Mark Complete</span>
                </button>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {/* Natural Language + Editable Form */}
        <form className="card" onSubmit={handleSaveReminder} style={{ display: 'grid', gap: 12 }}>
          <div className="form-field">
            <label className="form-label">Natural Language Quick Input (Optional)</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="text"
                className="form-input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder='e.g. "Remind me tomorrow at 8 AM to call my manager"'
                value={naturalText}
                onChange={(e) => setNaturalText(e.target.value)}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={!naturalText.trim() || parsing}
                onClick={handleParseNatural}
              >
                {parsing ? <Loader2 size={14} className="spin" /> : <Clock size={14} />}
                <span>Parse</span>
              </button>
            </div>
          </div>

          <div className="responsive-two-col">
            <div className="form-field">
              <label className="form-label">Reminder Title</label>
              <input
                type="text"
                className="form-input"
                placeholder="Call my manager"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label className="form-label">Recurrence</label>
              <select
                className="form-input"
                value={recurrence}
                onChange={(e) => setRecurrence(e.target.value)}
              >
                <option value="once">One-time</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
              </select>
            </div>
          </div>

          <div className="responsive-two-col">
            <div className="form-field">
              <label className="form-label">Date (Local)</label>
              <input
                type="date"
                className="form-input"
                value={dateVal}
                onChange={(e) => setDateVal(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label className="form-label">Time (Local)</label>
              <input
                type="time"
                className="form-input"
                value={timeVal}
                onChange={(e) => setTimeVal(e.target.value)}
                required
              />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" className="btn-primary" disabled={saving || !title.trim()}>
              {saving ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
              <span>{editingId ? 'Update Reminder' : 'Save Reminder'}</span>
            </button>
            {editingId && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setEditingId(null);
                  setTitle('');
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </form>

        {/* Lists */}
        <div className="responsive-two-col">
          <div className="card" style={{ display: 'grid', gap: 10 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              Upcoming &amp; Due ({upcoming.length})
            </div>
            {loading ? (
              <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Loading...</span>
            ) : upcoming.length === 0 ? (
              <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                No upcoming reminders.
              </span>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {upcoming.map((r) => (
                  <div
                    key={r.id}
                    style={{
                      padding: 10,
                      border: r.isMissed
                        ? '1px solid var(--warning)'
                        : '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-root)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ minWidth: 160, flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>
                        {r.title}{' '}
                        {r.isMissed && (
                          <span style={{ fontSize: 11, color: 'var(--warning)' }}>(Missed)</span>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {new Date(r.due_at).toLocaleString()} • {r.recurrence}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => handleComplete(r.id)}
                        title="Complete"
                      >
                        <Check size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => startEdit(r)}
                        title="Edit"
                      >
                        <Edit3 size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => handleDelete(r.id)}
                        title="Delete"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card" style={{ display: 'grid', gap: 10 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              Completed ({completed.length})
            </div>
            {completed.length === 0 ? (
              <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                No completed reminders yet.
              </span>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {completed.map((r) => (
                  <div
                    key={r.id}
                    style={{
                      padding: 10,
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--bg-root)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <div style={{ opacity: 0.75 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, textDecoration: 'line-through' }}>
                        {r.title}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        Completed {r.completed_at ? new Date(r.completed_at).toLocaleString() : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 8px', fontSize: 11.5 }}
                      onClick={() => handleDelete(r.id)}
                      title="Delete"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
