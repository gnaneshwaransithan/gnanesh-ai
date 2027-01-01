import React, { useRef } from 'react';
import {
  ArrowRight,
  BellRing,
  Clock,
  Code2,
  FileText,
  Folder,
  FolderGit2,
  Globe,
  Image,
  Languages,
  MessageSquare,
  Mic,
  Play,
  Settings,
  ShieldCheck,
  ShoppingBag,
  Star,
  StickyNote,
  TrendingUp,
  Users,
  Wand2,
  Zap,
} from 'lucide-react';
import {
  QuickTipsBulbIllustration,
} from '../components/BrandLogo.jsx';

const FEATURE_CARDS = [
  {
    id: 'chat',
    title: 'AI Chat',
    desc: 'AI Chat Assistant powered by Gemini and local Ollama models.',
    pill: 'Active',
    icon: MessageSquare,
    gradient: 'linear-gradient(135deg, #00D2FF, #2563EB)',
    tint: 'linear-gradient(180deg, rgba(0, 210, 255, 0.09) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'workspace',
    title: 'Coding Workspace',
    desc: 'AI Coding Assistant to write, run, and debug multi-language code.',
    pill: 'Multi-language',
    icon: Code2,
    gradient: 'linear-gradient(135deg, #2563EB, #0F172A)',
    tint: 'linear-gradient(180deg, rgba(37, 99, 235, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'documents',
    title: 'Document Studio',
    desc: 'AI Document Assistant to analyze, summarize, and export files.',
    pill: 'Collaborative',
    icon: FileText,
    gradient: 'linear-gradient(135deg, #6366F1, #8B5CF6)',
    tint: 'linear-gradient(180deg, rgba(99, 102, 241, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'images',
    title: 'Image Studio',
    desc: 'AI Image Generator to create custom visuals from text prompts.',
    pill: 'FLUX Schnell',
    icon: Image,
    gradient: 'linear-gradient(135deg, #EC4899, #8B5CF6)',
    tint: 'linear-gradient(180deg, rgba(236, 72, 153, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'auditor',
    title: 'Website Auditor',
    desc: 'Analyze any website for SEO, speed, accessibility, and mobile health.',
    pill: 'SEO & Speed',
    icon: Globe,
    gradient: 'linear-gradient(135deg, #00D2FF, #6366F1)',
    tint: 'linear-gradient(180deg, rgba(0, 210, 255, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'security',
    title: 'AI Security Auditor',
    desc: 'Inspect SSL/TLS, security headers, DNS, SPF/DMARC, cookies, and WordPress risks.',
    pill: 'Security',
    icon: ShieldCheck,
    gradient: 'linear-gradient(135deg, #0EA5E9, #4F46E5)',
    tint: 'linear-gradient(180deg, rgba(14, 165, 233, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'notes',
    title: 'Notes & Library',
    desc: 'Organize prompts, code snippets, documents, images, and ideas in nested folders.',
    pill: 'Personal',
    icon: StickyNote,
    gradient: 'linear-gradient(135deg, #6366F1, #0EA5E9)',
    tint: 'linear-gradient(180deg, rgba(99, 102, 241, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'shortlister',
    title: 'Resume Shortlister',
    desc: 'Screen candidate resumes, review score breakdowns, and export evaluation PDFs.',
    pill: 'Recruiting',
    icon: Users,
    gradient: 'linear-gradient(135deg, #10B981, #2563EB)',
    tint: 'linear-gradient(180deg, rgba(16, 185, 129, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'writing',
    title: 'Language & Writing',
    desc: 'Translate, rewrite, and polish content across multiple languages.',
    pill: 'Natural Language',
    icon: Languages,
    gradient: 'linear-gradient(135deg, #8B5CF6, #EC4899)',
    tint: 'linear-gradient(180deg, rgba(236, 72, 153, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'prices',
    title: 'Product Price Comparison',
    desc: 'Compare live product prices and deals across online retailers.',
    pill: 'Market Analytics',
    icon: ShoppingBag,
    gradient: 'linear-gradient(135deg, #00D2FF, #8B5CF6)',
    tint: 'linear-gradient(180deg, rgba(139, 92, 246, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'voice',
    title: 'Voice-to-Voice Chat',
    desc: 'Real-time multilingual voice conversations with your AI assistant.',
    pill: 'Multilingual',
    icon: Mic,
    gradient: 'linear-gradient(135deg, #06B6D4, #3B82F6)',
    tint: 'linear-gradient(180deg, rgba(6, 182, 212, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'compare',
    title: 'Image Tools Studio',
    desc: 'Resize, convert, enhance, and clean up images in your browser.',
    pill: 'Media Utilities',
    icon: Wand2,
    gradient: 'linear-gradient(135deg, #8B5CF6, #3B82F6)',
    tint: 'linear-gradient(180deg, rgba(139, 92, 246, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'reminders',
    title: 'Smart Reminders',
    desc: 'Schedule recurring tasks with Web Push, email, and in-app alerts.',
    pill: 'Automation',
    icon: BellRing,
    gradient: 'linear-gradient(135deg, #F59E0B, #EC4899)',
    tint: 'linear-gradient(180deg, rgba(245, 158, 11, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'projects',
    title: 'Saved Projects',
    desc: 'Access, organize, and resume your saved workspaces anytime.',
    pill: 'Cloud Sync',
    icon: FolderGit2,
    gradient: 'linear-gradient(135deg, #2563EB, #6366F1)',
    tint: 'linear-gradient(180deg, rgba(37, 99, 235, 0.08) 0%, rgba(255,255,255,0) 65%)',
  },
  {
    id: 'settings',
    title: 'Settings',
    desc: 'Customize AI models, language, theme, and account preferences.',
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
            <div className="hero-subtitle">Your All-in-One AI Personal Assistant &amp; Productivity Platform</div>
            <p className="hero-desc">
              Work smarter with an AI Chat Assistant, AI Coding Assistant, AI Document Assistant,
              AI Image Generator, and smart AI Productivity Tools.
            </p>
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
          <picture>
            <source srcSet="/hero-banner-art.webp?v=1" type="image/webp" />
            <img
              src="/hero-banner-art.jpg"
              alt="Gnanesh AI Assistant Robot"
              width={1024}
              height={576}
              fetchpriority="high"
              decoding="async"
              className="hero-robot-img"
            />
          </picture>
        </section>

        {/* Feature Cards Grid */}
        <section ref={toolsRef} className="feature-grid" aria-labelledby="ai-tools-heading">
          <h2
            id="ai-tools-heading"
            style={{
              position: 'absolute',
              width: 1,
              height: 1,
              overflow: 'hidden',
              clip: 'rect(0, 0, 0, 0)',
              whiteSpace: 'nowrap',
              border: 0,
            }}
          >
            AI Productivity Tools &amp; Assistants
          </h2>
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
                  <h3 className="feature-card-title" style={{ marginTop: 0 }}>
                    {card.title}
                  </h3>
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
                <h2 className="card-title" style={{ margin: 0 }}>
                  Your Productivity at a Glance
                </h2>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Track your activity and stay productive
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div className="stats-mini-grid" style={{ flex: '1 1 360px' }}>
                <div className="stat-mini-box">
                  <Zap size={16} color="#3B82F6" />
                  <div className="stat-mini-val">{FEATURE_CARDS.length}</div>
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
              <h2 className="card-title" style={{ margin: 0 }}>
                💡 Quick Tips
              </h2>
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
