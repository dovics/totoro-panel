/**
 * Inline SVG glyphs — HYPE-91 forbids emoji and dingbat characters
 * (✓/✗/⚠/🍥) in the UI, so every glyph is a small stroke-based SVG that
 * inherits currentColor. Keep this the only place pictographs are defined.
 */

type IconProps = { className?: string };

const base = "inline-block align-[-0.125em]";

export function IconCheck({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg
      className={`${base} ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 12.5l5 5L20 6.5" />
    </svg>
  );
}

export function IconCross({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg
      className={`${base} ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M6 6l12 12" />
      <path d="M18 6L6 18" />
    </svg>
  );
}

export function IconWarn({ className = "h-3.5 w-3.5" }: IconProps) {
  return (
    <svg
      className={`${base} ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 3.5L22 20H2L12 3.5Z" />
      <path d="M12 10v4.5" />
      <path d="M12 17.4v.2" />
    </svg>
  );
}

/**
 * Brand glyph (abstract Totoro face). The same drawing ships standalone as
 * web/public/favicon.svg — keep the two in sync.
 */
export function BrandMark({ className = "h-6 w-6" }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 64 64" role="img" aria-label="Totoro Panel">
      <rect width="64" height="64" rx="14" fill="#4f46e5" />
      <path d="M22 27 L26.5 11 L33 24 Z" fill="#e0e7ff" />
      <path d="M42 27 L37.5 11 L31 24 Z" fill="#e0e7ff" />
      <ellipse cx="32" cy="39" rx="16" ry="17" fill="#e0e7ff" />
      <circle cx="25.5" cy="37" r="2.4" fill="#312e81" />
      <circle cx="38.5" cy="37" r="2.4" fill="#312e81" />
      <path d="M27 45 Q32 48 37 45" stroke="#312e81" strokeWidth="2.4" fill="none" strokeLinecap="round" />
    </svg>
  );
}
