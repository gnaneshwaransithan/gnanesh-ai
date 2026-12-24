import { normalizeRoleText, matchJobForAppliedRole } from './roleJobMatcher.js';

export const ROLE_PROFILE_ID_PREFIX = 'role_profile:';

/**
 * Centralized, reusable baseline role requirement profiles.
 * Clearly flagged `isSystemBaseline: true` so recruiters always know these are
 * standard baseline evaluation criteria rather than approved company-specific JDs.
 * NO catch-all fallback exists: unknown/unsupported roles return null.
 */
export const SYSTEM_ROLE_PROFILES = Object.freeze([
  {
    id: 'role_profile:ui_ux_designer',
    key: 'ui_ux_designer',
    title: 'UI/UX Designer',
    aliases: [
      'ui ux designer',
      'ui ux desiner',
      'ui ux',
      'ux ui designer',
      'ux designer',
      'ui designer',
      'product designer',
      'web designer ui ux',
    ],
    experienceRequirement: '1+ years of hands-on UI/UX or product design experience (or strong portfolio)',
    requiredSkills: [
      'UI/UX Design',
      'Figma',
      'Wireframing',
      'Prototyping',
      'User Research',
      'Usability Testing',
      'Design Systems',
      'Responsive Design',
      'Adobe XD',
    ],
    description:
      'System Baseline Requirements (not a company-approved JD): Design intuitive user interfaces and user flows for web and mobile products. Evaluate portfolio/project evidence in wireframing, interactive prototyping, Figma/Adobe XD, design systems, typography, accessibility, responsive layouts, user research, and usability testing.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:wordpress_developer',
    key: 'wordpress_developer',
    title: 'WordPress Developer',
    aliases: [
      'wordpress developer',
      'wordpress',
      'wp developer',
      'wp',
      'wordpress web developer',
      'word press developer',
    ],
    experienceRequirement: '1+ years of hands-on WordPress website development experience',
    requiredSkills: [
      'WordPress',
      'PHP',
      'HTML',
      'CSS',
      'JavaScript',
      'MySQL',
      'Theme Development',
      'Plugin Development',
      'Elementor',
      'WooCommerce',
    ],
    description:
      'System Baseline Requirements (not a company-approved JD): Build, customize, and maintain WordPress websites. Evaluate hands-on evidence in custom themes, plugins, Elementor/page builders, WooCommerce, PHP, HTML, CSS, JavaScript, MySQL, performance optimization, SEO basics, and website security.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:technical_support',
    key: 'technical_support',
    title: 'Technical Support',
    aliases: [
      'technical support',
      'tech support',
      'technical support engineer',
      'support engineer',
      'customer support technical',
      'it support',
      'hosting support',
    ],
    experienceRequirement: '1+ years of technical troubleshooting or customer/IT support experience',
    requiredSkills: [
      'Troubleshooting',
      'Customer Support',
      'cPanel',
      'DNS',
      'SSL',
      'Linux',
      'Web Hosting',
      'Server Management',
      'Ticketing Systems',
    ],
    description:
      'System Baseline Requirements (not a company-approved JD): Diagnose and resolve customer technical issues across web hosting, domains, email, and servers. Evaluate evidence in troubleshooting, DNS/SSL/cPanel configuration, Linux basics, server management, WordPress/website issue resolution, communication, and ticketing workflows.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:frontend_developer',
    key: 'frontend_developer',
    title: 'Frontend Developer',
    aliases: ['frontend developer', 'front end developer', 'frontend', 'react developer', 'ui developer'],
    experienceRequirement: '1+ years of frontend web development experience',
    requiredSkills: ['HTML', 'CSS', 'JavaScript', 'React', 'TypeScript', 'Responsive Design', 'Git', 'REST APIs'],
    description:
      'System Baseline Requirements (not a company-approved JD): Develop responsive, accessible client-side web interfaces. Evaluate hands-on evidence in HTML5, CSS3, modern JavaScript/TypeScript, React or equivalent framework, state management, REST API integration, performance, and Git.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:backend_developer',
    key: 'backend_developer',
    title: 'Backend Developer',
    aliases: ['backend developer', 'back end developer', 'backend', 'node developer', 'nodejs developer', 'api developer'],
    experienceRequirement: '1+ years of backend API or server-side development experience',
    requiredSkills: ['Node.js', 'REST APIs', 'SQL', 'PostgreSQL', 'Authentication', 'Git', 'Debugging'],
    description:
      'System Baseline Requirements (not a company-approved JD): Build reliable server-side APIs, databases, and integrations. Evaluate evidence in backend frameworks (Node.js/Python/Java/PHP), relational or NoSQL databases, authentication/security, error handling, and deployment.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:fullstack_developer',
    key: 'fullstack_developer',
    title: 'Full Stack Developer',
    aliases: ['full stack developer', 'fullstack developer', 'full stack', 'fullstack', 'software developer', 'software engineer'],
    experienceRequirement: '1+ years of end-to-end web or software development experience',
    requiredSkills: ['JavaScript', 'React', 'Node.js', 'HTML', 'CSS', 'SQL', 'REST APIs', 'Git'],
    description:
      'System Baseline Requirements (not a company-approved JD): Deliver features across frontend UI, backend APIs, and databases. Evaluate practical experience across modern frontend frameworks, server-side languages, database design, API integration, and version control.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:graphic_designer',
    key: 'graphic_designer',
    title: 'Graphic Designer',
    aliases: ['graphic designer', 'graphic design', 'visual designer', 'brand designer'],
    experienceRequirement: '1+ years of graphic or visual design experience',
    requiredSkills: ['Photoshop', 'Illustrator', 'Canva', 'Typography', 'Color Theory', 'Branding', 'Layout Design'],
    description:
      'System Baseline Requirements (not a company-approved JD): Create visual assets for digital and print campaigns. Evaluate portfolio evidence in Adobe Photoshop, Illustrator, layout, typography, color theory, social media creatives, and brand consistency.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:digital_marketing',
    key: 'digital_marketing',
    title: 'Digital Marketing / SEO Specialist',
    aliases: ['digital marketing', 'digital marketer', 'seo specialist', 'seo executive', 'seo analyst', 'seo', 'social media marketing'],
    experienceRequirement: '1+ years of digital marketing or SEO experience',
    requiredSkills: ['SEO', 'Google Analytics', 'Search Console', 'Keyword Research', 'Content Strategy', 'Social Media Marketing', 'Paid Ads'],
    description:
      'System Baseline Requirements (not a company-approved JD): Drive organic and paid growth across search and social channels. Evaluate evidence in on-page/off-page SEO, keyword research, Google Analytics/Search Console, campaign management, and measurable traffic/conversion outcomes.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:qa_tester',
    key: 'qa_tester',
    title: 'QA / Software Tester',
    aliases: ['qa tester', 'qa engineer', 'software tester', 'quality assurance', 'manual tester', 'automation tester'],
    experienceRequirement: '1+ years of software testing or QA experience',
    requiredSkills: ['Manual Testing', 'Test Cases', 'Bug Reporting', 'Regression Testing', 'API Testing', 'Automation Testing'],
    description:
      'System Baseline Requirements (not a company-approved JD): Ensure software quality through structured manual and automated testing. Evaluate evidence in test plan design, bug tracking, regression testing, Postman/API testing, and Selenium/Playwright/Cypress automation.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
  {
    id: 'role_profile:content_writer',
    key: 'content_writer',
    title: 'Content Writer',
    aliases: ['content writer', 'copywriter', 'technical writer', 'blog writer'],
    experienceRequirement: '1+ years of professional writing or content creation experience',
    requiredSkills: ['Copywriting', 'SEO Writing', 'Editing', 'Research', 'Proofreading', 'Content Strategy'],
    description:
      'System Baseline Requirements (not a company-approved JD): Write clear, engaging, and accurate web, blog, or technical content. Evaluate evidence in SEO writing, research depth, grammar/editing accuracy, tone adaptation, and published portfolio pieces.',
    shortlistThreshold: 75,
    isSystemBaseline: true,
    requirementSource: 'system_baseline',
  },
]);

export function getRoleRequirementById(jobId) {
  const id = String(jobId || '').trim();
  if (!id.startsWith(ROLE_PROFILE_ID_PREFIX)) return null;
  const found = SYSTEM_ROLE_PROFILES.find((p) => p.id === id);
  return found ? { ...found, requiredSkills: [...found.requiredSkills] } : null;
}

export function matchSystemRoleProfile(appliedRole) {
  const norm = normalizeRoleText(appliedRole);
  if (!norm) return null;

  // 1. Exact alias or title match (after typo normalization)
  for (const profile of SYSTEM_ROLE_PROFILES) {
    if (normalizeRoleText(profile.title) === norm) {
      return { ...profile, requiredSkills: [...profile.requiredSkills] };
    }
    if (profile.aliases.some((alias) => normalizeRoleText(alias) === norm)) {
      return { ...profile, requiredSkills: [...profile.requiredSkills] };
    }
  }

  // 2. Careful token-based match (no default fallback)
  const candidates = SYSTEM_ROLE_PROFILES.map((p) => ({ id: p.id, title: p.title, _profile: p }));
  const matched = matchJobForAppliedRole(appliedRole, candidates);
  if (matched?._profile) {
    return { ...matched._profile, requiredSkills: [...matched._profile.requiredSkills] };
  }

  return null;
}

export function isSubstantiveCompanyJob(job) {
  if (!job) return false;
  const skillsCount = Array.isArray(job.requiredSkills) ? job.requiredSkills.length : 0;
  const descLen = String(job.description || '').trim().length;
  return skillsCount > 0 || descLen >= 60;
}

/**
 * Automatically resolve requirements for a Google Form applicant's role:
 * 1. Verified company-provided job in shortlist_jobs (if substantive).
 * 2. Centralized System Baseline Role Requirement profile (clearly flagged).
 * 3. Any matching company job in shortlist_jobs (even brief).
 * 4. null -> "Role Requirements Not Configured" (NO fallback to WordPress or unrelated roles!).
 */
export function resolveRoleRequirements(appliedRole, companyJobs = []) {
  const matchedCompanyJob = matchJobForAppliedRole(appliedRole, companyJobs);
  if (matchedCompanyJob && isSubstantiveCompanyJob(matchedCompanyJob)) {
    return {
      ...matchedCompanyJob,
      isSystemBaseline: false,
      requirementSource: 'company_jd',
    };
  }

  const baseline = matchSystemRoleProfile(appliedRole);
  if (baseline) {
    return baseline;
  }

  if (matchedCompanyJob) {
    return {
      ...matchedCompanyJob,
      isSystemBaseline: false,
      requirementSource: 'company_jd',
    };
  }

  return null;
}
