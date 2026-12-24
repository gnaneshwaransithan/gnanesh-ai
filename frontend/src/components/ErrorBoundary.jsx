import React from 'react';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering error occurred.',
    };
  }

  componentDidCatch(error, info) {
    console.error('[Gnanesh AI ErrorBoundary]', error, info?.componentStack || '');
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: 'var(--bg-root, #EFF4FF)',
          color: 'var(--text-primary, #0F172A)',
          fontFamily: "var(--font-sans, 'Inter', sans-serif)",
        }}
      >
        <div
          style={{
            maxWidth: 460,
            width: '100%',
            padding: 28,
            borderRadius: 16,
            background: 'var(--bg-surface, #FFFFFF)',
            border: '1px solid var(--border-subtle, #E2E8F6)',
            boxShadow: '0 10px 30px rgba(15, 23, 42, 0.08)',
            textAlign: 'center',
          }}
        >
          <h1 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 700 }}>
            Something went wrong
          </h1>
          <p style={{ margin: '0 0 18px', fontSize: 13.5, color: 'var(--text-secondary, #475569)', lineHeight: 1.5 }}>
            {this.state.errorMessage || 'Please reload the page to continue.'}
          </p>
          <button
            type="button"
            className="btn-primary"
            style={{ justifyContent: 'center', margin: '0 auto' }}
            onClick={this.handleReload}
          >
            Reload Application
          </button>
        </div>
      </div>
    );
  }
}
