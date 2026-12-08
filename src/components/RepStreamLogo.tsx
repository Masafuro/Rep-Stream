import React from 'react';

interface RepStreamLogoProps {
  size?: 'lg' | 'sm';
  onClick?: () => void;
}

const LETTERS: Array<{ ch: string; cls: string }> = [
  { ch: 'R', cls: 'c-blue' },
  { ch: 'e', cls: 'c-red' },
  { ch: 'p', cls: 'c-yellow' },
  { ch: 'S', cls: 'c-blue' },
  { ch: 't', cls: 'c-green' },
  { ch: 'r', cls: 'c-red' },
  { ch: 'e', cls: 'c-blue' },
  { ch: 'a', cls: 'c-yellow' },
  { ch: 'm', cls: 'c-green' },
];

export const RepStreamLogo: React.FC<RepStreamLogoProps> = ({ size = 'lg', onClick }) => {
  return (
    <span
      className={`classic-logo classic-logo-${size}`}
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
