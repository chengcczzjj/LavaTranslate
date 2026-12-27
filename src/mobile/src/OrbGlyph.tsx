/** 一滴发光的熔岩，里面两行文字（与应用图标同一画法：scripts/icons/lava.py，1024 视口） */
export function OrbGlyph() {
  return (
    <svg className="m-orb-glyph" viewBox="236 106 552 786">
      <defs>
        <linearGradient id="og-lava" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FF2D2D" />
          <stop offset="0.55" stopColor="#FF5A1F" />
          <stop offset="1" stopColor="#FFB627" />
        </linearGradient>
        <radialGradient id="og-hl" cx="0.36" cy="0.42" r="0.32">
          <stop offset="0" stopColor="#fff" stopOpacity="0.55" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="og-sd" cx="0.7" cy="0.85" r="0.6">
          <stop offset="0.4" stopColor="#7A1400" stopOpacity="0" />
          <stop offset="1" stopColor="#7A1400" stopOpacity="0.35" />
        </radialGradient>
      </defs>
      <path d={DROP} fill="url(#og-lava)" />
      <path d={DROP} fill="url(#og-sd)" />
      <path d={DROP} fill="url(#og-hl)" />
      <rect x="392" y="600" width="240" height="50" rx="25" fill="#fff" fillOpacity="0.95" />
      <rect x="392" y="684" width="160" height="50" rx="25" fill="#fff" fillOpacity="0.95" />
    </svg>
  )
}

const DROP = 'M512,146 L307.91,497.5 A236,236 0 1 0 716.09,497.5 Z'
