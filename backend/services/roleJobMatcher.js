export const UNCONFIGURED_JOB_ID = 'unconfigured';
export const JOB_NOT_CONFIGURED_PREFIX = 'Role Requirements Not Configured';

const TYPO_MAP = Object.freeze({
  desiner: 'designer',
  desginer: 'designer',
  desinger: 'designer',
  devloper: 'developer',
  developr: 'developer',
  enginerr: 'engineer',
  enginner: 'engineer',
  supportt: 'support',
  techincal: 'technical',
  wordpres: 'wordpress',
  analist: 'analyst',
});

const GENERIC_ROLE_WORDS = new Set([
  'developer',
  'engineer',
  'designer',
  'specialist',
  'associate',
  'executive',
  'intern',
  'trainee',
  'senior',
  'junior',
  'lead',
  'staff',
  'sr',
  'jr',
  'role',
  'opening',
  'position',
  'qa',
  'demo',
  'the',
  'and',
  'for',
  'of',
]);

export function normalizeRoleText(input) {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[\/\-_&,().]+/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split(/\s+/)
    .map((tok) => TYPO_MAP[tok] || tok)
    .join(' ');
}

export function extractCoreRoleTokens(input) {
  const norm = normalizeRoleText(input);
  if (!norm) return [];
  const allTokens = norm.split(/\s+/).filter(Boolean);
  const core = allTokens.filter((t) => !GENERIC_ROLE_WORDS.has(t));
  // Keep normalized tokens if stripping generic words would leave nothing
  return core.length > 0 ? Array.from(new Set(core)) : Array.from(new Set(allTokens));
}

export function formatJobNotConfiguredMessage(roleLabel) {
  const clean = String(roleLabel || 'this role').trim() || 'this role';
  return `${JOB_NOT_CONFIGURED_PREFIX} for "${clean}". Add a matching role profile or job opening and click Retry.`;
}

export function isJobNotConfiguredError(message) {
  const msg = String(message || '');
  return (
    msg.startsWith(JOB_NOT_CONFIGURED_PREFIX) ||
    msg.startsWith('Job Description Not Configured')
  );
}

/**
 * Strictly match an applicant's applied role/department to a configured job opening.
 * NEVER falls back to an unrelated default job (e.g. WordPress).
 */
export function matchJobForAppliedRole(appliedRole, jobs = []) {
  const roleNorm = normalizeRoleText(appliedRole);
  if (!roleNorm || !Array.isArray(jobs) || jobs.length === 0) {
    return null;
  }

  // 1. Exact normalized title match
  for (const job of jobs) {
    if (normalizeRoleText(job?.title) === roleNorm) {
      return job;
    }
  }

  const roleCore = extractCoreRoleTokens(appliedRole);
  if (roleCore.length === 0) return null;

  // 2. Exact core token set match (handles "Wordpress developer" <-> "wordpress",
  //    "UI/UX Desiner" <-> "UI/UX Designer", "Technical Support" <-> "technical support")
  const roleCoreSet = new Set(roleCore);
  for (const job of jobs) {
    const jobCore = extractCoreRoleTokens(job?.title);
    if (
      jobCore.length === roleCore.length &&
      jobCore.every((tok) => roleCoreSet.has(tok))
    ) {
      return job;
    }
  }

  // 3. Careful subset match when all core tokens of one match the other
  //    (e.g. "ui ux designer" vs "senior ui ux designer", never matching unrelated roles)
  let bestJob = null;
  let bestScore = 0;
  for (const job of jobs) {
    const jobCore = extractCoreRoleTokens(job?.title);
    if (jobCore.length === 0) continue;
    const jobCoreSet = new Set(jobCore);
    const overlap = roleCore.filter((tok) => jobCoreSet.has(tok));
    if (overlap.length === 0) continue;
    const allMatch =
      overlap.length === roleCore.length || overlap.length === jobCore.length;
    if (allMatch && overlap.length > bestScore) {
      bestScore = overlap.length;
      bestJob = job;
    }
  }

  return bestJob;
}

export function areRolesRelated(roleA, roleB) {
  const normA = normalizeRoleText(roleA);
  const normB = normalizeRoleText(roleB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const coreA = extractCoreRoleTokens(roleA);
  const coreB = extractCoreRoleTokens(roleB);
  if (coreA.length === 0 || coreB.length === 0) return false;
  const setB = new Set(coreB);
  const overlap = coreA.filter((t) => setB.has(t));
  return overlap.length === coreA.length || overlap.length === coreB.length;
}
