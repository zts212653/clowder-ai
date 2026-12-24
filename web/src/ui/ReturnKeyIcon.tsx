interface ReturnKeyIconProps {
  size?: number;
  className?: string;
}

export function ReturnKeyIcon({ size = 11.5, className }: ReturnKeyIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M13 3.5V8.5C13 9.6 12.1 10.5 11 10.5H3.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M6.4 7.6L3.5 10.5L6.4 13.4"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
