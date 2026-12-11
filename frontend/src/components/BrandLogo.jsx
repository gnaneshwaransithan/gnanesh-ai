import React from 'react';

export function GnaneshLogo({ size = 34 }) {
  return (
    <img
      src="/gnanesh-icon.jpg"
      alt="Gnanesh AI"
      width={size}
      height={size}
      className="brand-logo-img"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        objectFit: 'cover',
        flexShrink: 0,
      }}
    />
  );
}

export function AbstractAiOrb() {
  return (
    <div className="ai-orb-wrap" aria-hidden="true">
      <div className="ai-orb-glow" />
      <img
        src="/gnanesh-icon.jpg"
        alt="Gnanesh AI"
        width={76}
        height={76}
        className="ai-orb-logo"
      />
    </div>
  );
}

export function HeroRobotIllustration() {
  return (
    <svg
      width="210"
      height="156"
      viewBox="0 0 210 156"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="hero-robot-svg"
    >
      <circle cx="136" cy="84" r="60" fill="url(#robot_halo)" opacity="0.55" />
      {/* Floating AI chip */}
      <g transform="translate(158 76) rotate(-10)">
        <rect x="0" y="0" width="32" height="32" rx="7" fill="url(#chip_bg)" stroke="#93C5FD" strokeWidth="1.2" />
        <text x="16" y="21" textAnchor="middle" fill="#FFFFFF" fontSize="13" fontWeight="700" fontFamily="Inter, sans-serif">
          AI
        </text>
      </g>
      {/* Waving left arm */}
      <path d="M98 118C84 114 73 102 68 90" stroke="#E2E8F0" strokeWidth="12" strokeLinecap="round" />
      <circle cx="65" cy="85" r="8" fill="#F8FAFC" stroke="#94A3B8" strokeWidth="1.2" />
      {/* Robot body */}
      <rect x="102" y="102" width="56" height="44" rx="18" fill="url(#robot_shell)" stroke="#CBD5E1" strokeWidth="1.5" />
      <rect x="118" y="114" width="24" height="14" rx="7" fill="#1E293B" />
      <circle cx="130" cy="121" r="4" fill="#38BDF8" />
      {/* Antenna */}
      <line x1="130" y1="32" x2="130" y2="20" stroke="#93C5FD" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="130" cy="17" r="4" fill="#38BDF8" />
      {/* Ear domes */}
      <rect x="86" y="54" width="10" height="24" rx="5" fill="#6366F1" />
      <rect x="164" y="54" width="10" height="24" rx="5" fill="#3B82F6" />
      {/* Robot head */}
      <rect x="93" y="32" width="74" height="62" rx="26" fill="url(#robot_shell)" stroke="#E2E8F0" strokeWidth="1.5" />
      {/* Visor */}
      <rect x="103" y="45" width="54" height="36" rx="15" fill="#0F172A" />
      {/* Glowing eyes & smile */}
      <path d="M113 60C115 56 121 56 123 60" stroke="#38BDF8" strokeWidth="3" strokeLinecap="round" />
      <path d="M137 60C139 56 145 56 147 60" stroke="#38BDF8" strokeWidth="3" strokeLinecap="round" />
      <path d="M124 70C127 73 133 73 136 70" stroke="#38BDF8" strokeWidth="2.2" strokeLinecap="round" />
      {/* Sparkles */}
      <circle cx="48" cy="48" r="2.2" fill="#A5B4FC" />
      <circle cx="182" cy="36" r="2.5" fill="#38BDF8" />
      <circle cx="192" cy="124" r="2" fill="#C4B5FD" />
      <defs>
        <radialGradient id="robot_halo" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(136 84) rotate(90) scale(60)">
          <stop stopColor="#38BDF8" stopOpacity="0.45" />
          <stop offset="1" stopColor="#6366F1" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="robot_shell" x1="93" y1="32" x2="167" y2="146" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#CBD5E1" />
        </linearGradient>
        <linearGradient id="chip_bg" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop stopColor="#6366F1" />
          <stop offset="1" stopColor="#0EA5E9" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function QuickTipsBulbIllustration() {
  return (
    <svg width="64" height="72" viewBox="0 0 64 72" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="32" cy="28" r="24" fill="url(#bulb_glow)" opacity="0.45" />
      <path
        d="M32 10C22.6 10 15 17.6 15 27C15 33.1 18.2 38.4 23 41.4V47C23 48.7 24.3 50 26 50H38C39.7 50 41 48.7 41 47V41.4C45.8 38.4 49 33.1 49 27C49 17.6 41.4 10 32 10Z"
        fill="url(#bulb_fill)"
        stroke="#F59E0B"
        strokeWidth="1.5"
      />
      <rect x="25" y="52" width="14" height="4" rx="2" fill="#94A3B8" />
      <rect x="27" y="58" width="10" height="4" rx="2" fill="#64748B" />
      <defs>
        <radialGradient id="bulb_glow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(32 28) rotate(90) scale(24)">
          <stop stopColor="#FDE047" />
          <stop offset="1" stopColor="#F59E0B" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="bulb_fill" x1="20" y1="12" x2="44" y2="48" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FEF08A" />
          <stop offset="1" stopColor="#F59E0B" />
        </linearGradient>
      </defs>
    </svg>
  );
}
