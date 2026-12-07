export function Logo({
  size = 26,
  variant = "light",
  className,
}: {
  size?: number;
  variant?: "light" | "dark";
  className?: string;
}) {
  const hubFill = variant === "dark" ? "#FFFFFF" : "#0F172A";
  const hubInner = variant === "dark" ? "#13213D" : "#FFFFFF";
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="48 38 416 416"
      aria-hidden="true"
    >
      <path
        d="M 148 214 Q 168 308 216 336 M 364 214 Q 344 308 296 336"
        fill="none"
        stroke="#FF4D2D"
        strokeWidth="50"
        strokeLinecap="round"
      />
      <path
        d="M 218.697 128.557 A 80 80 0 1 1 156.97 86.504 A 38 54 24 1 0 218.697 128.557 Z"
        fill="#FF4D2D"
      />
      <path
        d="M 293.303 128.557 A 80 80 0 1 0 355.03 86.504 A 38 54 -24 1 1 293.303 128.557 Z"
        fill="#FF4D2D"
      />
      <rect x="144" y="294" width="224" height="112" rx="56" fill={hubFill} />
      <line x1="208" y1="350" x2="304" y2="350" stroke={hubInner} strokeWidth="10" strokeLinecap="round" />
      <circle cx="206" cy="350" r="15" fill="#FF4D2D" stroke={hubInner} strokeWidth="7" />
      <circle cx="256" cy="350" r="15" fill={hubInner} />
      <circle cx="306" cy="350" r="15" fill="#FF4D2D" stroke={hubInner} strokeWidth="7" />
    </svg>
  );
}
