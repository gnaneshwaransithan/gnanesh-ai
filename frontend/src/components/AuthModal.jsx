import React, { useEffect, useState } from 'react';
import { AlertCircle, Loader2, X } from 'lucide-react';
import { GnaneshLogo } from './BrandLogo.jsx';
import GoogleSignInButton from './GoogleSignInButton.jsx';
import { api, resolveApiUrl } from '../services/api.js';

export default function AuthModal({
  isOpen,
  onClose,
  onAuthenticated,
  googleEnabled = false,
  reason = '',
  initialMode = 'login',
}) {
  const [mode, setMode] = useState(initialMode); // 'login' | 'register'
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [infoMsg, setInfoMsg] = useState('');

  useEffect(() => {
    if (isOpen) {
      setMode(initialMode);
      setError('');
      setInfoMsg('');
      setLoading(false);
    }
  }, [isOpen, initialMode]);

  const handleGoogleContinue = () => {
    if (!googleEnabled) {
      setError(
        'Google Sign-In is not configured yet on the backend server. Please use email sign-in or contact the administrator.'
      );
      return;
    }
    window.location.href = resolveApiUrl('/api/auth/google');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (loading) return;
    setError('');
    setInfoMsg('');
    setLoading(true);
    try {
      const data =
        mode === 'register'
          ? await api.auth.register({ name: name.trim(), email: email.trim(), password })
          : await api.auth.login({ email: email.trim(), password });

      if (data?.pendingApproval) {
        setName('');
        setPassword('');
        setInfoMsg(
          data.message ||
            'Your account has been created and is awaiting administrator approval. You will be able to sign in once approved.'
        );
        setMode('login');
      } else if (data?.user) {
        setName('');
        setEmail('');
        setPassword('');
        onAuthenticated(data.user);
        onClose();
      } else {
        setError('Sign-in succeeded but user session data was missing. Please refresh.');
      }
    } catch (err) {
      const msg = err.message || 'Authentication failed.';
      if (msg.includes('DATABASE_URL')) {
        setError(
          'Email accounts require PostgreSQL DATABASE_URL in backend/.env. You can close this dialog to continue using Dashboard and AI Chat as a guest.'
        );
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-heading"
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

        <h2 id="auth-modal-heading" style={{ fontSize: 17, fontWeight: 600, marginBottom: 6 }}>
          {mode === 'login' ? 'Sign in to Gnanesh AI' : 'Create your account'}
        </h2>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
          {reason ||
            'Save your chat history, unlock Coding Workspace, Document Studio, and higher usage limits.'}
        </p>

        {error && (
          <div className="alert alert-error" role="alert" style={{ marginBottom: 14 }}>
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}
        {infoMsg && (
          <div className="alert alert-success" role="status" style={{ marginBottom: 14 }}>
            <span>{infoMsg}</span>
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <GoogleSignInButton onClick={handleGoogleContinue} disabled={loading} />

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 12,
              color: 'var(--text-muted)',
            }}
          >
            <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
            <span>or</span>
            <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
          </div>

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
                placeholder={mode === 'register' ? 'Minimum 8 characters' : 'Enter your password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={mode === 'register' ? 8 : undefined}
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
                justifyContent: 'center',
                fontSize: 12.5,
                color: 'var(--text-secondary)',
                marginTop: 2,
                gap: 6,
              }}
            >
              <span>
                {mode === 'login' ? "Don't have an account?" : 'Already have an account?'}
              </span>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setInfoMsg('');
                  setMode(mode === 'login' ? 'register' : 'login');
                }}
                style={{ color: 'var(--accent-primary)', fontWeight: 600 }}
              >
                {mode === 'login' ? 'Create one' : 'Sign in'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
