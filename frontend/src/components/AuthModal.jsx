import React, { useState } from 'react';
import { AlertCircle, Loader2, Mail, X } from 'lucide-react';
import { GnaneshLogo } from './BrandLogo.jsx';
import { api, resolveApiUrl } from '../services/api.js';

export default function AuthModal({
  isOpen,
  onClose,
  onAuthenticated,
  googleEnabled = false,
  reason = '',
  initialMode = 'login',
}) {
  const [step, setStep] = useState('choose'); // 'choose' | 'email'
  const [mode, setMode] = useState(initialMode); // 'login' | 'register'
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const handleGoogleContinue = () => {
    if (!googleEnabled) {
      setError(
        'Google Sign-In is not configured yet on the backend (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env).'
      );
      return;
    }
    window.location.href = resolveApiUrl('/api/auth/google');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (loading) return;
    setError('');
    setLoading(true);
    try {
      const data =
        mode === 'register'
          ? await api.auth.register({ name, email, password })
          : await api.auth.login({ email, password });

      if (data?.user) {
        onAuthenticated(data.user);
        onClose();
      }
    } catch (err) {
      const msg = err.message || 'Authentication failed.';
      if (msg.includes('DATABASE_URL')) {
        setError(
          'Email accounts require PostgreSQL DATABASE_URL in backend/.env. You can close this dialog and continue using all local features as a guest without signing in.'
        );
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Sign in to Gnanesh AI"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        background: 'rgba(5, 6, 10, 0.72)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        className="card"
        style={{
          width: '100%',
          maxWidth: 400,
          maxHeight: '90dvh',
          overflowY: 'auto',
          padding: 24,
          background: 'var(--bg-surface)',
          borderColor: 'var(--border-strong)',
          position: 'relative',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="btn-ghost"
          onClick={onClose}
          aria-label="Close modal"
          style={{ position: 'absolute', top: 14, right: 14, padding: 6 }}
        >
          <X size={16} />
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <GnaneshLogo size={36} />
          <div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>
              Gnanesh <span className="brand-title-ai">AI</span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              Your Personal AI Assistant
            </div>
          </div>
        </div>

        <h2 style={{ fontSize: 17, fontWeight: 600, marginBottom: 6 }}>
          {step === 'choose'
            ? 'Log in or sign up'
            : mode === 'login'
              ? 'Sign in with email'
              : 'Create your account'}
        </h2>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
          {reason ||
            'Save your chat history, unlock Coding Workspace, Document Studio, and higher usage limits.'}
        </p>

        {error && (
          <div className="alert alert-error" style={{ marginBottom: 14 }}>
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {step === 'choose' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <button
              type="button"
              className="btn-secondary"
              style={{ width: '100%', padding: '10px 14px', justifyContent: 'center' }}
              onClick={handleGoogleContinue}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#EA4335"
                  d="M12 10.2v3.9h5.5c-.2 1.3-1.5 3.9-5.5 3.9-3.3 0-6-2.7-6-6s2.7-6 6-6c1.9 0 3.1.8 3.9 1.5l2.7-2.6C16.9 3.3 14.7 2.4 12 2.4 6.7 2.4 2.4 6.7 2.4 12s4.3 9.6 9.6 9.6c5.5 0 9.2-3.9 9.2-9.4 0-.6-.1-1.1-.2-1.6H12z"
                />
              </svg>
              <span>Continue with Google</span>
            </button>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 12,
                color: 'var(--text-muted)',
                margin: '4px 0',
              }}
            >
              <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
              <span>or</span>
              <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
            </div>

            <button
              type="button"
              className="btn-primary"
              style={{ width: '100%', padding: '10px 14px' }}
              onClick={() => {
                setError('');
                setMode('login');
                setStep('email');
              }}
            >
              <Mail size={15} />
              <span>Continue with email</span>
            </button>

            <button
              type="button"
              className="btn-ghost"
              style={{ width: '100%', justifyContent: 'center', marginTop: 4 }}
              onClick={() => {
                setError('');
                setMode('register');
                setStep('email');
              }}
            >
              Create a new account
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="form-grid">
            {mode === 'register' && (
              <div className="form-field">
                <label className="form-label" htmlFor="modal-name">
                  Name
                </label>
                <input
                  id="modal-name"
                  type="text"
                  className="form-input"
                  placeholder="Your name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  minLength={2}
                />
              </div>
            )}

            <div className="form-field">
              <label className="form-label" htmlFor="modal-email">
                Email
              </label>
              <input
                id="modal-email"
                type="email"
                className="form-input"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="modal-password">
                Password
              </label>
              <input
                id="modal-password"
                type="password"
                className="form-input"
                placeholder="Minimum 8 characters"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              />
            </div>

            <button type="submit" className="btn-primary" disabled={loading} style={{ width: '100%' }}>
              {loading ? (
                <>
                  <Loader2 size={14} className="spin" />
                  <span>{mode === 'login' ? 'Signing in...' : 'Creating account...'}</span>
                </>
              ) : (
                <span>{mode === 'login' ? 'Sign In' : 'Create Account'}</span>
              )}
            </button>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 12,
                color: 'var(--text-secondary)',
                marginTop: 4,
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setStep('choose');
                }}
                style={{ color: 'var(--text-secondary)' }}
              >
                ← Back
              </button>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode(mode === 'login' ? 'register' : 'login');
                }}
                style={{ color: '#A78BFA', fontWeight: 500 }}
              >
                {mode === 'login' ? 'Create account' : 'Sign in instead'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
