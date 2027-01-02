/** 一滴熔岩，里面两行文字：悬浮球上的图案（与原生 BubbleView 同一画法，形状同应用图标，1024 视口） */
export function OrbGlyph() {
  return (
    <svg viewBox="236 106 552 786">
      <defs>
        <linearGradient id="og-lava" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FF4A33" />
          <stop offset="1" stopColor="#FFA82E" />
        </linearGradient>
      </defs>
      <path d={DROP} fill="url(#og-lava)" stroke="url(#og-lava)" strokeWidth="40" strokeLinejoin="round" />
      <rect x="400" y="560" width="224" height="56" rx="28" fill="#fff" />
      <rect x="400" y="664" width="140" height="56" rx="28" fill="#fff" />
    </svg>
  )
}

const DROP = 'M512,146 L307.91,497.5 A236,236 0 1 0 716.09,497.5 Z'
