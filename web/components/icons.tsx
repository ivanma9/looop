const PATHS = {
  check: "M5 12.5l4.5 4.5L19 7.5",
  x: "M6 6l12 12M18 6L6 18",
  mic: "M12 3.5a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0v-5a3 3 0 0 0-3-3zM6 11.5a6 6 0 0 0 12 0M12 17.5v3",
  chat: "M4.5 5.5h15v10h-8l-4 3.5v-3.5h-3z",
  send: "M20 4L9.5 14.5M20 4l-6 16-4.5-5.5L4 10l16-6z",
  chevronDown: "M6 9.5l6 6 6-6",
  chevronRight: "M9.5 6l6 6-6 6",
  panel: "M4 5h16v14H4zM14.5 5v14",
  bolt: "M13 3L5.5 13.5H11L10 21l8-11h-5.5L13 3z",
  users: "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3.5 19c.5-3 3-4.5 5.5-4.5s5 1.5 5.5 4.5M16 6.5a2.5 2.5 0 0 1 0 5M17.5 14.7c1.8.4 3 1.8 3.4 4.3",
  alert: "M12 4l9 16H3L12 4zM12 10v4.5M12 17.5h.01",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5.5l3.5 2",
  stop: "M7.5 7.5h9v9h-9z",
  refresh: "M20 12a8 8 0 1 1-2.6-5.9M20 4.5V9h-4.5",
  plus: "M12 5v14M5 12h14",
  shield: "M12 3l7 3v5c0 5-3 8.5-7 10-4-1.5-7-5-7-10V6l7-3zM8.5 12l2.5 2.5 4.5-5",
  plug: "M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0V8zM12 17v4",
  ticket: "M4 8.5a1.5 1.5 0 0 0 0 3v0a1.5 1.5 0 0 1 0 3v2.5h16V14.5a1.5 1.5 0 0 1 0-3v0a1.5 1.5 0 0 0 0-3V6H4v2.5zM10 6v12",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none" className={`spinner ${className ?? ""}`}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
