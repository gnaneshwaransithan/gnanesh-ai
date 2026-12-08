import React from 'react';

export function GnaneshLogo({ size = 28 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="1"
        y="1"
        width="34"
        height="34"
        rx="9"
        fill="#131622"
        stroke="url(#gnanesh_border)"
        strokeWidth="1.25"
      />
      <path
        d="M23.5 13.5C22.1 11.7 19.9 10.7 17.5 10.7C13.3 10.7 10 14 10 18.1C10 22.2 13.3 25.5 17.5 25.5C21.3 25.5 24.3 22.9 24.8 19.2H18.2"
        stroke="url(#gnanesh_stroke)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="24.5" cy="11.5" r="2.1" fill="#22D3EE" />
      <defs>
        <linearGradient id="gnanesh_border" x1="2" y1="2" x2="34" y2="34" gradientUnits="userSpaceOnUse">
          <stop stopColor="#8B5CF6" stopOpacity="0.65" />
          <stop offset="1" stopColor="#22D3EE" stopOpacity="0.45" />
        </linearGradient>
        <linearGradient id="gnanesh_stroke" x1="10" y1="10" x2="25" y2="26" gradientUnits="userSpaceOnUse">
          <stop stopColor="#A78BFA" />
          <stop offset="1" stopColor="#22D3EE" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function AbstractAiOrb() {
  return (
    <div className="ai-orb-wrap" aria-hidden="true">
      <div className="ai-orb-glow" />
      <svg
        width="76"
        height="76"
        viewBox="0 0 80 80"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="ai-orb-svg"
      >
        <circle cx="40" cy="40" r="34" stroke="url(#orb_ring_1)" strokeWidth="1" strokeDasharray="4 4" />
        <circle cx="40" cy="40" r="24" stroke="url(#orb_ring_2)" strokeWidth="1.25" />
        <circle cx="40" cy="40" r="13" fill="url(#orb_core)" />
        <circle cx="57" cy="23" r="2.5" fill="#22D3EE" />
        <circle cx="22" cy="56" r="2" fill="#8B5CF6" />
        <defs>
          <linearGradient id="orb_ring_1" x1="6" y1="6" x2="74" y2="74" gradientUnits="userSpaceOnUse">
            <stop stopColor="#8B5CF6" stopOpacity="0.55" />
            <stop offset="1" stopColor="#22D3EE" stopOpacity="0.25" />
          </linearGradient>
          <linearGradient id="orb_ring_2" x1="16" y1="16" x2="64" y2="64" gradientUnits="userSpaceOnUse">
            <stop stopColor="#22D3EE" stopOpacity="0.6" />
            <stop offset="1" stopColor="#8B5CF6" stopOpacity="0.6" />
          </linearGradient>
          <radialGradient id="orb_core" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(36 36) rotate(45) scale(18)">
            <stop stopColor="#A78BFA" stopOpacity="0.95" />
            <stop offset="0.6" stopColor="#7C3AED" stopOpacity="0.55" />
            <stop offset="1" stopColor="#22D3EE" stopOpacity="0.15" />
          </radialGradient>
        </defs>
      </svg>
    </div>
  );
}
