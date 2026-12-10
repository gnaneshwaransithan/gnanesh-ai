/**
 * Gnanesh AI – Intelligent Document Design Engine
 * Detects document categories from user prompts and supplies distinct,
 * topic-appropriate visual design profiles (colors, typography, spacing,
 * cover styles, callout styles, tables, and recommended diagram types).
 */

export const DOCUMENT_CATEGORIES = {
  business_report: {
    id: 'business_report',
    name: 'Business Report',
    description: 'Executive reporting, quarterly reviews, market analysis, and KPI summaries.',
    keywords: [
      'business report',
      'annual report',
      'quarterly report',
      'financial report',
      'market analysis',
      'executive summary',
      'revenue',
      'kpi',
      'performance report',
      'business plan',
    ],
    coverStyle: 'executive-split',
    palette: {
      primary: '#1E3A8A',
      secondary: '#475569',
      accent: '#D97706',
      surface: '#F8FAFC',
      calloutBg: '#FEF3C7',
      border: '#CBD5E1',
      text: '#0F172A',
      muted: '#64748B',
    },
    typography: {
      headingFont: 'Georgia, serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 26,
      h1Size: 16,
      h2Size: 13,
      bodySize: 10.5,
      lineHeight: 1.5,
    },
    spacing: { pageMargin: 52, sectionGap: 20, paragraphGap: 8 },
    calloutStyle: 'top-accent-card',
    tableStyle: 'striped-executive',
    recommendedVisuals: ['bar_chart', 'pie_chart', 'infographic', 'timeline'],
    layoutNotes: 'Lead with executive KPIs, structured financial/metric tables, and clear data charts.',
  },

  educational_guide: {
    id: 'educational_guide',
    name: 'Educational Guide',
    description: 'Comprehensive study guides, textbooks, courseware, and concept explainers.',
    keywords: [
      'educational',
      'study guide',
      'learning guide',
      'course',
      'curriculum',
      'textbook',
      'lesson',
      'fundamentals',
      'introduction to',
      'explained',
    ],
    coverStyle: 'academic-band',
    palette: {
      primary: '#4338CA',
      secondary: '#059669',
      accent: '#0EA5E9',
      surface: '#EEF2FF',
      calloutBg: '#ECFDF5',
      border: '#C7D2FE',
      text: '#1E1B4B',
      muted: '#4B5563',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 25,
      h1Size: 15.5,
      h2Size: 12.5,
      bodySize: 10.5,
      lineHeight: 1.55,
    },
    spacing: { pageMargin: 50, sectionGap: 18, paragraphGap: 9 },
    calloutStyle: 'learning-objective-box',
    tableStyle: 'clean-bordered',
    recommendedVisuals: ['cycle', 'mindmap', 'infographic', 'flowchart', 'comparison'],
    layoutNotes: 'Include learning objectives, concept breakdowns, key-takeaway callouts, and summary tables.',
  },

  technical_documentation: {
    id: 'technical_documentation',
    name: 'Technical Documentation',
    description: 'Developer handbooks, WordPress/CMS guides, API references, and configuration manuals.',
    keywords: [
      'technical',
      'documentation',
      'developer guide',
      'wordpress',
      'api reference',
      'sdk',
      'configuration',
      'manual',
      'handbook',
      'specification',
      'cms',
      'plugin',
    ],
    coverStyle: 'minimal-grid',
    palette: {
      primary: '#0F172A',
      secondary: '#0284C7',
      accent: '#10B981',
      surface: '#F1F5F9',
      calloutBg: '#E0F2FE',
      border: '#CBD5E1',
      text: '#0F172A',
      muted: '#475569',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 24,
      h1Size: 15,
      h2Size: 12,
      bodySize: 10,
      lineHeight: 1.48,
    },
    spacing: { pageMargin: 46, sectionGap: 16, paragraphGap: 7 },
    calloutStyle: 'left-border-spec',
    tableStyle: 'compact-mono-header',
    recommendedVisuals: ['flowchart', 'architecture', 'hierarchy', 'comparison'],
    layoutNotes: 'Use crisp hierarchy, parameter/configuration tables, and technical callout notes.',
  },

  project_proposal: {
    id: 'project_proposal',
    name: 'Project Proposal',
    description: 'Client proposals, scope of work, solution pitches, and commercial engagement plans.',
    keywords: [
      'proposal',
      'pitch',
      'scope of work',
      'rfp',
      'client proposal',
      'statement of work',
      'deliverables',
      'engagement',
      'quotation',
    ],
    coverStyle: 'editorial-sidebar',
    palette: {
      primary: '#0F766E',
      secondary: '#1E293B',
      accent: '#B45309',
      surface: '#F0FDFA',
      calloutBg: '#FEF3C7',
      border: '#99F6E4',
      text: '#134E4A',
      muted: '#475569',
    },
    typography: {
      headingFont: 'Georgia, serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 26,
      h1Size: 15.5,
      h2Size: 12.5,
      bodySize: 10.5,
      lineHeight: 1.5,
    },
    spacing: { pageMargin: 52, sectionGap: 20, paragraphGap: 8 },
    calloutStyle: 'value-highlight-box',
    tableStyle: 'striped-teal',
    recommendedVisuals: ['timeline', 'comparison', 'flowchart', 'bar_chart'],
    layoutNotes: 'Emphasize problem statement, proposed solution, deliverables matrix, and delivery timeline.',
  },

  learning_roadmap: {
    id: 'learning_roadmap',
    name: 'Learning Roadmap',
    description: 'Career paths, skill progression tracks, developer roadmaps, and milestone blueprints.',
    keywords: [
      'roadmap',
      'career path',
      'learning path',
      'full stack',
      'developer path',
      'skill tree',
      'progression',
      'curriculum map',
    ],
    coverStyle: 'gradient-ribbon',
    palette: {
      primary: '#6D28D9',
      secondary: '#0891B2',
      accent: '#F59E0B',
      surface: '#F5F3FF',
      calloutBg: '#ECFEFF',
      border: '#DDD6FE',
      text: '#1E1B4B',
      muted: '#4C1D95',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 25,
      h1Size: 15.5,
      h2Size: 12.5,
      bodySize: 10.5,
      lineHeight: 1.5,
    },
    spacing: { pageMargin: 48, sectionGap: 18, paragraphGap: 8 },
    calloutStyle: 'milestone-badge',
    tableStyle: 'phase-matrix',
    recommendedVisuals: ['roadmap', 'hierarchy', 'timeline', 'comparison'],
    layoutNotes: 'Organize by progressive stages/phases with prerequisite notes, skills, and capstone projects.',
  },

  mind_map: {
    id: 'mind_map',
    name: 'Mind Map',
    description: 'Concept maps, radial topic breakdowns, brainstorming trees, and memory aids.',
    keywords: ['mind map', 'mindmap', 'concept map', 'brainstorm', 'topic map', 'knowledge map'],
    coverStyle: 'radial-minimal',
    palette: {
      primary: '#7E22CE',
      secondary: '#0EA5E9',
      accent: '#EC4899',
      surface: '#FAF5FF',
      calloutBg: '#F0F9FF',
      border: '#E9D5FF',
      text: '#3B0764',
      muted: '#6B21A8',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 24,
      h1Size: 15,
      h2Size: 12,
      bodySize: 10,
      lineHeight: 1.48,
    },
    spacing: { pageMargin: 44, sectionGap: 16, paragraphGap: 7 },
    calloutStyle: 'branch-pill',
    tableStyle: 'clean-bordered',
    recommendedVisuals: ['mindmap', 'hierarchy', 'infographic'],
    layoutNotes: 'Lead with a central mind-map diagram followed by concise branch-by-branch breakdowns.',
  },

  research_document: {
    id: 'research_document',
    name: 'Research Document',
    description: 'Whitepapers, academic papers, literature reviews, and empirical studies.',
    keywords: [
      'research',
      'whitepaper',
      'academic',
      'paper',
      'study',
      'methodology',
      'hypothesis',
      'literature review',
      'findings',
    ],
    coverStyle: 'classic-academic',
    palette: {
      primary: '#1F2937',
      secondary: '#881337',
      accent: '#4B5563',
      surface: '#F9FAFB',
      calloutBg: '#FFF1F2',
      border: '#D1D5DB',
      text: '#111827',
      muted: '#4B5563',
    },
    typography: {
      headingFont: 'Georgia, serif',
      bodyFont: 'Georgia, serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 24,
      h1Size: 14.5,
      h2Size: 12,
      bodySize: 10.5,
      lineHeight: 1.6,
    },
    spacing: { pageMargin: 56, sectionGap: 18, paragraphGap: 9 },
    calloutStyle: 'abstract-frame',
    tableStyle: 'academic-rule',
    recommendedVisuals: ['bar_chart', 'pie_chart', 'comparison', 'hierarchy'],
    layoutNotes: 'Formal abstract, numbered sections, structured findings, and analytical tables.',
  },

  company_profile: {
    id: 'company_profile',
    name: 'Company Profile',
    description: 'Corporate overviews, capability decks, brand introductions, and service portfolios.',
    keywords: [
      'company profile',
      'organization profile',
      'corporate overview',
      'about us',
      'capabilities',
      'portfolio',
      'brand profile',
    ],
    coverStyle: 'corporate-hero',
    palette: {
      primary: '#172554',
      secondary: '#E11D48',
      accent: '#2563EB',
      surface: '#EFF6FF',
      calloutBg: '#FFF1F2',
      border: '#BFDBFE',
      text: '#0F172A',
      muted: '#475569',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 27,
      h1Size: 16,
      h2Size: 13,
      bodySize: 10.5,
      lineHeight: 1.5,
    },
    spacing: { pageMargin: 50, sectionGap: 20, paragraphGap: 8 },
    calloutStyle: 'stat-highlight',
    tableStyle: 'striped-navy',
    recommendedVisuals: ['infographic', 'hierarchy', 'timeline', 'comparison'],
    layoutNotes: 'Showcase mission, vision, core services, leadership hierarchy, and milestone timeline.',
  },

  marketing_document: {
    id: 'marketing_document',
    name: 'Marketing Document',
    description: 'Campaign strategies, go-to-market plans, product brochures, and growth playbooks.',
    keywords: [
      'marketing',
      'campaign',
      'go-to-market',
      'gtm',
      'brand strategy',
      'growth strategy',
      'seo plan',
      'social media strategy',
      'brochure',
    ],
    coverStyle: 'bold-diagonal',
    palette: {
      primary: '#BE123C',
      secondary: '#4F46E5',
      accent: '#F59E0B',
      surface: '#FFF1F2',
      calloutBg: '#EEF2FF',
      border: '#FECDD3',
      text: '#1F2937',
      muted: '#6B7280',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 26,
      h1Size: 16,
      h2Size: 13,
      bodySize: 10.5,
      lineHeight: 1.5,
    },
    spacing: { pageMargin: 48, sectionGap: 18, paragraphGap: 8 },
    calloutStyle: 'campaign-spotlight',
    tableStyle: 'vibrant-header',
    recommendedVisuals: ['infographic', 'bar_chart', 'pie_chart', 'comparison'],
    layoutNotes: 'Highlight audience personas, value propositions, channel mix charts, and funnel steps.',
  },

  software_architecture: {
    id: 'software_architecture',
    name: 'Software Architecture Documentation',
    description: 'System design docs, microservice blueprints, API flows, and deployment topologies.',
    keywords: [
      'software architecture',
      'system architecture',
      'system design',
      'microservices',
      'database design',
      'api flow',
      'deployment architecture',
      'infrastructure',
      'backend architecture',
    ],
    coverStyle: 'blueprint-dark-header',
    palette: {
      primary: '#1E293B',
      secondary: '#10B981',
      accent: '#38BDF8',
      surface: '#F8FAFC',
      calloutBg: '#ECFDF5',
      border: '#CBD5E1',
      text: '#0F172A',
      muted: '#475569',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 24,
      h1Size: 15,
      h2Size: 12.5,
      bodySize: 10,
      lineHeight: 1.48,
    },
    spacing: { pageMargin: 46, sectionGap: 18, paragraphGap: 7 },
    calloutStyle: 'architecture-decision',
    tableStyle: 'compact-mono-header',
    recommendedVisuals: ['architecture', 'flowchart', 'hierarchy', 'comparison'],
    layoutNotes: 'Include layered system diagrams, data-flow flowcharts, component tables, and trade-offs.',
  },

  project_plan: {
    id: 'project_plan',
    name: 'Project Plan',
    description: 'Execution plans, sprint schedules, risk registers, and resource allocation docs.',
    keywords: [
      'project plan',
      'project management',
      'implementation plan',
      'sprint plan',
      'rollout plan',
      'milestone',
      'gantt',
      'schedule',
    ],
    coverStyle: 'structured-header',
    palette: {
      primary: '#1D4ED8',
      secondary: '#EA580C',
      accent: '#0D9488',
      surface: '#EFF6FF',
      calloutBg: '#FFF7ED',
      border: '#BFDBFE',
      text: '#0F172A',
      muted: '#475569',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 25,
      h1Size: 15.5,
      h2Size: 12.5,
      bodySize: 10.5,
      lineHeight: 1.5,
    },
    spacing: { pageMargin: 48, sectionGap: 18, paragraphGap: 8 },
    calloutStyle: 'risk-milestone-box',
    tableStyle: 'striped-blue',
    recommendedVisuals: ['timeline', 'roadmap', 'flowchart', 'comparison'],
    layoutNotes: 'Center on phases, timelines, owners, deliverables, dependencies, and risk mitigation.',
  },

  step_by_step_guide: {
    id: 'step_by_step_guide',
    name: 'Tutorial & Step-by-Step Guide',
    description: 'Actionable how-to tutorials, setup walkthroughs, and practical implementation guides.',
    keywords: [
      'step-by-step',
      'step by step',
      'tutorial',
      'how to',
      'walkthrough',
      'getting started',
      'setup guide',
      'build a',
    ],
    coverStyle: 'clean-numbered',
    palette: {
      primary: '#15803D',
      secondary: '#0D9488',
      accent: '#D97706',
      surface: '#F0FDF4',
      calloutBg: '#FEFCE8',
      border: '#BBF7D0',
      text: '#14532D',
      muted: '#4B5563',
    },
    typography: {
      headingFont: 'Inter, Helvetica, Arial, sans-serif',
      bodyFont: 'Inter, Helvetica, Arial, sans-serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 24,
      h1Size: 15,
      h2Size: 12,
      bodySize: 10.5,
      lineHeight: 1.52,
    },
    spacing: { pageMargin: 48, sectionGap: 16, paragraphGap: 8 },
    calloutStyle: 'tip-warning-step',
    tableStyle: 'clean-bordered',
    recommendedVisuals: ['flowchart', 'roadmap', 'infographic'],
    layoutNotes: 'Use numbered steps, prerequisites box, troubleshooting tips, and process flowcharts.',
  },

  biography: {
    id: 'biography',
    name: 'Biography & Life Story',
    description: 'Editorial biographies, historical profiles, career milestones, and legacy tributes.',
    keywords: [
      'biography',
      'life story',
      'autobiography',
      'life of',
      'abdul kalam',
      'scientist',
      'historical figure',
      'tribute',
      'legacy',
      'early life',
      'career milestones',
    ],
    coverStyle: 'editorial-biography',
    palette: {
      primary: '#1E293B',
      secondary: '#B45309',
      accent: '#0F766E',
      surface: '#FFFBEB',
      calloutBg: '#FEF3C7',
      border: '#E5E7EB',
      text: '#111827',
      muted: '#4B5563',
    },
    typography: {
      headingFont: 'Georgia, serif',
      bodyFont: 'Georgia, serif',
      monoFont: 'JetBrains Mono, monospace',
      titleSize: 27,
      h1Size: 16,
      h2Size: 13,
      bodySize: 10.5,
      lineHeight: 1.58,
    },
    spacing: { pageMargin: 52, sectionGap: 20, paragraphGap: 9 },
    calloutStyle: 'quote-legacy-box',
    tableStyle: 'striped-executive',
    recommendedVisuals: ['timeline', 'infographic', 'hierarchy'],
    layoutNotes: 'Lead with an editorial biography cover, life timeline, milestone cards, achievements, and notable quotes.',
  },
};

const DESIGN_STYLE_OVERRIDES = {
  auto: null,
  modern: {
    coverStyle: 'gradient-ribbon',
    calloutStyle: 'top-accent-card',
  },
  executive: {
    coverStyle: 'executive-split',
    tableStyle: 'striped-executive',
  },
  minimal: {
    coverStyle: 'minimal-grid',
    calloutStyle: 'left-border-spec',
  },
  academic: {
    coverStyle: 'classic-academic',
    tableStyle: 'academic-rule',
  },
};

/**
 * Automatically detect the best document category from the user's topic/instructions.
 */
export function detectDocumentCategory(topic = '', explicitCategory = 'auto') {
  const normalizedExplicit = String(explicitCategory || 'auto')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

  if (normalizedExplicit && normalizedExplicit !== 'auto' && DOCUMENT_CATEGORIES[normalizedExplicit]) {
    return normalizedExplicit;
  }

  const text = String(topic || '').toLowerCase();
  if (!text.trim()) return 'technical_documentation';

  let bestId = 'educational_guide';
  let bestScore = 0;

  for (const cat of Object.values(DOCUMENT_CATEGORIES)) {
    let score = 0;
    for (const kw of cat.keywords) {
      if (text.includes(kw)) {
        // Multi-word exact phrases carry stronger intent than single words
        score += kw.includes(' ') ? 4 : 2;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = cat.id;
    }
  }

  return bestId;
}

/**
 * Return the full design configuration for a given category and optional style override.
 */
export function getDesignProfile(categoryId, styleOverride = 'auto') {
  const base = DOCUMENT_CATEGORIES[categoryId] || DOCUMENT_CATEGORIES.educational_guide;
  const override = DESIGN_STYLE_OVERRIDES[String(styleOverride || 'auto').toLowerCase()] || null;

  return {
    categoryId: base.id,
    categoryName: base.name,
    description: base.description,
    coverStyle: override?.coverStyle || base.coverStyle,
    palette: { ...base.palette },
    typography: { ...base.typography },
    spacing: { ...base.spacing },
    calloutStyle: override?.calloutStyle || base.calloutStyle,
    tableStyle: override?.tableStyle || base.tableStyle,
    headerFooter: {
      showHeader: true,
      showFooter: true,
      showPageNumbers: true,
    },
    recommendedVisuals: [...base.recommendedVisuals],
    layoutNotes: base.layoutNotes,
  };
}

/**
 * List all 12 supported categories for UI selectors and prompt planning.
 */
export function listDocumentCategories() {
  return Object.values(DOCUMENT_CATEGORIES).map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    recommendedVisuals: c.recommendedVisuals,
  }));
}
