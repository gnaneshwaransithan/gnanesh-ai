import React, { useState } from 'react';
import { AlertCircle, Loader2 } from 'lucide-react';
import { GnaneshLogo } from '../components/BrandLogo.jsx';
import GoogleSignInButton from '../components/GoogleSignInButton.jsx';
import { api, resolveApiUrl } from '../services/api.js';

export default function AuthPage({ onAuthenticated, googleEnabled = false }) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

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
    setLoading(true);

    try {
      const data =
        mode === 'register'
          ? await api.auth.register({ name, email, password })
          : await api.auth.login({ email, password });

      if (data?.user) {
        onAuthenticated(data.user);
      }
    } catch (err) {
      setError(err.message || 'Authentication failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        background: 'var(--bg-root)',
      }}
    >
      <div
        className="card"
        style={{
          width: '100%',
          maxWidth: 400,
          padding: 28,
          background: 'var(--bg-surface)',
          borderColor: 'var(--border-strong)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
          <GnaneshLogo size={40} />
          <div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              Gnanesh <span className="brand-title-ai">AI</span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              Your Personal AI Assistant
            </div>
          </div>
        </div>

        <h1 style={{ fontSize: 16, fontWeight: 600, marginBottom: 6 }}>
          {mode === 'login' ? 'Sign in to your account' : 'Create your account'}
        </h1>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 18 }}>
          {mode === 'login'
            ? 'Access your private conversations, coding workspace, and saved projects.'
            : 'Start with your own private workspace and chat history.'}
        </p>

        <GoogleSignInButton onClick={handleGoogleContinue} disabled={loading} />

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            fontSize: 12,
            color: 'var(--text-muted)',
            margin: '14px 0',
          }}
        >
          <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
          <span>or</span>
          <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
        </div>

        <form onSubmit={handleSubmit} className="form-grid">
          {mode === 'register' && (
            <div className="form-field">
              <label className="form-label" htmlFor="auth-name">
                Name
              </label>
              <input
                id="auth-name"
                type="text"
                className="form-input"
                placeholder="Gnanesh"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                minLength={2}
              />
            </div>
          )}

          <div className="form-field">
            <label className="form-label" htmlFor="auth-email">
              Email
            </label>
            <input
              id="auth-email"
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
            <label className="form-label" htmlFor="auth-password">
              Password
            </label>
            <input
              id="auth-password"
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

          {error && (
            <div className="alert alert-error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}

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
        </form>

        <div
          style={{
            marginTop: 18,
            paddingTop: 14,
            borderTop: '1px solid var(--border-subtle)',
            textAlign: 'center',
            fontSize: 12.5,
            color: 'var(--text-secondary)',
          }}
        >
          {mode === 'login' ? (
            <>
              Don&apos;t have an account?{' '}
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError('');
                }}
                style={{ color: '#A78BFA', fontWeight: 500 }}
              >
                Create one
              </button>
            </>
          ) : (
            <>
              Already have an account?{' '}
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
                style={{ color: '#A78BFA', fontWeight: 500 }}
              >
                Sign in
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
