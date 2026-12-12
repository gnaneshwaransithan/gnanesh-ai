import React, { useRef } from 'react';
import {
  ArrowRight,
  Clock,
  Code2,
  FileText,
  Folder,
  FolderGit2,
  Globe,
  Languages,
  MessageSquare,
  Play,
  Settings,
  ShoppingBag,
  Star,
  TrendingUp,
  Zap,
} from 'lucide-react';
import {
  QuickTipsBulbIllustration,
} from '../components/BrandLogo.jsx';

const FEATURE_CARDS = [
  {
    id: 'chat',
    title: 'AI Chat',
    desc: 'Chat with advanced AI models (Gemini, Ollama and more).',
    pill: 'Active',
    icon: MessageSquare,
    gradient: 'linear-gradient(135deg, #00D2FF, #2563EB)',
    tint: 'linear-gradient(180deg, rgba(0, 210, 255, 0.09) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'workspace',
    title: 'Coding Workspace',
    desc: 'Write, run and debug code with AI assistance.',
    pill: 'Multi-language',
    icon: Code2,
    gradient: 'linear-gradient(135deg, #2563EB, #0F172A)',
    tint: 'linear-gradient(180deg, rgba(37, 99, 235, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'documents',
    title: 'Document Studio',
    desc: 'Create, edit and manage documents easily.',
    pill: 'Collaborative',
    icon: FileText,
    gradient: 'linear-gradient(135deg, #6366F1, #8B5CF6)',
    tint: 'linear-gradient(180deg, rgba(99, 102, 241, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'auditor',
    title: 'Website Auditor',
    desc: 'Analyze and optimize any website.',
    pill: 'SEO & Speed',
    icon: Globe,
    gradient: 'linear-gradient(135deg, #00D2FF, #6366F1)',
    tint: 'linear-gradient(180deg, rgba(0, 210, 255, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'writing',
    title: 'Language & Writing',
    desc: 'Improve your writing with AI-powered tools.',
    pill: 'Natural Language',
    icon: Languages,
    gradient: 'linear-gradient(135deg, #8B5CF6, #EC4899)',
    tint: 'linear-gradient(180deg, rgba(236, 72, 153, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'prices',
    title: 'Product Price Comparison',
    desc: 'Find the best deals across multiple retailers.',
    pill: 'Market Analytics',
    icon: ShoppingBag,
    gradient: 'linear-gradient(135deg, #00D2FF, #8B5CF6)',
    tint: 'linear-gradient(180deg, rgba(139, 92, 246, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'projects',
    title: 'Saved Projects',
    desc: 'Access your saved work anytime.',
    pill: 'Cloud Sync',
    icon: FolderGit2,
    gradient: 'linear-gradient(135deg, #2563EB, #6366F1)',
    tint: 'linear-gradient(180deg, rgba(37, 99, 235, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'settings',
    title: 'Settings',
    desc: 'Customize your experience and preferences.',
    pill: 'Preferences',
    icon: Settings,
    gradient: 'linear-gradient(135deg, #6366F1, #EC4899)',
    tint: 'linear-gradient(180deg, rgba(99, 102, 241, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
];

const BAR_DATA = [
  { day: 'Mon', pct: 30, bg: 'linear-gradient(180deg, #00D2FF, #2563EB)' },
  { day: 'Tue', pct: 44, bg: 'linear-gradient(180deg, #2563EB, #6366F1)' },
  { day: 'Wed', pct: 56, bg: 'linear-gradient(180deg, #6366F1, #8B5CF6)' },
  { day: 'Thu', pct: 68, bg: 'linear-gradient(180deg, #8B5CF6, #EC4899)' },
  { day: 'Fri', pct: 80, bg: 'linear-gradient(180deg, #EC4899, #6366F1)' },
  { day: 'Sat', pct: 95, bg: 'linear-gradient(180deg, #FFF176, #00D2FF)' },
];

export default function DashboardPage({
  onNavigate,
  projectsCount = 0,
  conversationsCount = 0,
  isLocalGuest = false,
}) {
  const toolsRef = useRef(null);

  return (
    <div className="page-scroll">
      <div className="dashboard-page">
        {/* Hero Banner */}
        <section className="hero-banner">
          <div className="hero-content">
            <h1 className="hero-title">Welcome to Gnanesh AI! 👋</h1>
            <div className="hero-subtitle">Your All-in-One AI Productivity Platform</div>
            <p className="hero-desc">Work smarter, create better, and achieve more with AI.</p>
            <div className="hero-actions">
              <button
                type="button"
                className="hero-btn-primary"
                onClick={() => toolsRef.current?.scrollIntoView({ behavior: 'smooth' })}
              >
                <span>Explore All Tools</span>
                <ArrowRight size={14} />
              </button>
              <button
                type="button"
                className="hero-btn-secondary"
                onClick={() => onNavigate('chat')}
              >
                <Play size={13} />
                <span>Start AI Chat</span>
              </button>
            </div>
          </div>
          <img
            src="/hero-banner-art.png?v=15"
            alt="Gnanesh AI Assistant Robot"
            className="hero-robot-img"
          />
        </section>

        {/* 8 Feature Cards (4x2 Grid) */}
        <section ref={toolsRef} className="feature-grid" aria-label="AI Tools">
          {FEATURE_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                className="feature-card"
                style={{ backgroundImage: card.tint }}
                onClick={() => onNavigate(card.id)}
              >
                <div className="feature-card-top">
                  <div className="feature-icon-badge" style={{ background: card.gradient }}>
                    <Icon size={20} />
                  </div>
                  {card.pill && <span className="feature-pill">{card.pill}</span>}
                </div>

                <div>
                  <div className="feature-card-title">{card.title}</div>
                  <div className="feature-card-desc">{card.desc}</div>
                </div>

                <span className="feature-arrow-btn" aria-hidden="true">
                  <ArrowRight size={14} />
                </span>
              </button>
            );
          })}
        </section>

        {/* Bottom Productivity & Quick Tips Row */}
        <section className="dashboard-bottom-grid">
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <TrendingUp size={20} color="var(--accent-primary)" />
              <div>
                <div className="card-title" style={{ marginBottom: 0 }}>
                  Your Productivity at a Glance
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Track your activity and stay productive
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div className="stats-mini-grid" style={{ flex: '1 1 360px' }}>
                <div className="stat-mini-box">
                  <Zap size={16} color="#3B82F6" />
                  <div className="stat-mini-val">8</div>
                  <div className="stat-mini-label">Tools Available</div>
                </div>
                <div className="stat-mini-box">
                  <Folder size={16} color="#6366F1" />
                  <div className="stat-mini-val">{projectsCount}</div>
                  <div className="stat-mini-label">Projects</div>
                </div>
                <div className="stat-mini-box">
                  <Clock size={16} color="#7C3AED" />
                  <div className="stat-mini-val">{conversationsCount}</div>
                  <div className="stat-mini-label">Saved Chats</div>
                </div>
                <div className="stat-mini-box">
                  <Star size={16} color="#EC4899" />
                  <div className="stat-mini-val">100%</div>
                  <div className="stat-mini-label">Ready to Explore</div>
                </div>
              </div>

              {/* Clean Activity Bar Chart */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 10,
                  height: 92,
                  padding: '6px 8px 0',
                  flex: '0 1 210px',
                }}
                aria-hidden="true"
              >
                {BAR_DATA.map((b) => (
                  <div
                    key={b.day}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 4,
                      flex: 1,
                      height: '100%',
                      justifyContent: 'flex-end',
                    }}
                  >
                    <div
                      style={{
                        width: 14,
                        height: `${b.pct}%`,
                        borderRadius: '4px 4px 0 0',
                        background: b.bg,
                      }}
                    />
                    <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>{b.day}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div
            className="card"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              backgroundImage:
                'linear-gradient(135deg, rgba(255, 241, 118, 0.22) 0%, rgba(0, 210, 255, 0.08) 55%, rgba(255,255,255,0) 100%)',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
              <div className="card-title" style={{ marginBottom: 0 }}>
                💡 Quick Tips
              </div>
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                {isLocalGuest
                  ? 'Explore all features without any login during local development!'
                  : 'Use the top search bar or Cmd/Ctrl+K to jump straight to any AI tool.'}
              </p>
              <div>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ fontSize: 12.5, padding: '6px 12px' }}
                  onClick={() => onNavigate('documents')}
                >
                  <span>Learn More</span>
                  <ArrowRight size={13} />
                </button>
              </div>
            </div>
            <QuickTipsBulbIllustration />
          </div>
        </section>
      </div>
    </div>
  );
}
