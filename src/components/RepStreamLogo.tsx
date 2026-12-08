import React from 'react';

interface RepStreamLogoProps {
  size?: 'lg' | 'sm';
  onClick?: () => void;
}

const LETTERS: Array<{ ch: string; cls: string }> = [
  { ch: 'R', cls: 'g-blue' },
  { ch: 'e', cls: 'g-red' },
  { ch: 'p', cls: 'g-yellow' },
  { ch: 'S', cls: 'g-blue' },
  { ch: 't', cls: 'g-green' },
  { ch: 'r', cls: 'g-red' },
  { ch: 'e', cls: 'g-blue' },
  { ch: 'a', cls: 'g-yellow' },
  { ch: 'm', cls: 'g-green' },
];

export const RepStreamLogo: React.FC<RepStreamLogoProps> = ({ size = 'lg', onClick }) => {
  return (
    <span
      className={`rs-logo rs-logo-${size}`}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') onClick();
            }
          : undefined
      }
      aria-label="RepStream"
    >
      {LETTERS.map((l, idx) => (
        <span key={idx} className={l.cls}>
          {l.ch}
        </span>
      ))}
    </span>
  );
};
