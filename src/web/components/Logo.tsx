interface LogoProps {
  serif?: boolean;
  compact?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="logo-mark">
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path d="M22.5 9.8H15a6.2 6.2 0 0 0 0 12.4h7.5" stroke="var(--accent-ink)" strokeWidth="3.1" strokeLinecap="round" />
      <circle cx="23.3" cy="22.2" r="2.25" fill="var(--accent-ink)" />
    </svg>
  );
}

export function Logo({ serif = true, compact = false, size = 'md' }: LogoProps) {
  return (
    <div className={`brand brand-${size} ${compact ? 'brand-compact' : ''}`} aria-label="CodesSkal">
      <LogoMark size={size === 'lg' ? 38 : size === 'sm' ? 24 : 29} />
      {!compact && (
        <span className="brand-word">
          <span className="brand-codes">Codes</span>
          <span className={`brand-skal ${serif ? 'is-serif' : ''}`}>Skal</span>
        </span>
      )}
    </div>
  );
}
