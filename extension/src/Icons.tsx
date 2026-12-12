const common = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const
}

export function PlusIcon(): JSX.Element {
  return (
    <svg {...common}>
      <path d="M8 3v10M3 8h10" />
    </svg>
  )
}

export function HistoryIcon(): JSX.Element {
  return (
    <svg {...common}>
      <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" />
      <path d="M2.5 2.5v2.2h2.2" />
      <path d="M8 5.2V8l2 1.4" />
    </svg>
  )
}

export function PaperclipIcon(): JSX.Element {
  return (
    <svg {...common}>
      <path d="M13.2 7.6 8 12.8a3.2 3.2 0 0 1-4.5-4.5l5.6-5.6a2.1 2.1 0 0 1 3 3L6.5 11.3a1.1 1.1 0 0 1-1.5-1.5l5-5" />
    </svg>
  )
}

export function FileIcon(): JSX.Element {
  return (
    <svg {...common} width={14} height={14}>
      <path d="M9.5 1.8H4.6a1 1 0 0 0-1 1v10.4a1 1 0 0 0 1 1h6.8a1 1 0 0 0 1-1V4.7L9.5 1.8Z" />
      <path d="M9.5 1.8v2.9h2.9" />
    </svg>
  )
}

// A page with a copy mark: copy this page's content.
export function ScrapeIcon(): JSX.Element {
  return (
    <svg {...common} width={14} height={14}>
      <rect x="5.5" y="5.5" width="8" height="8.5" rx="1.5" />
      <path d="M3.5 10.5h-.5A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5h5A1.5 1.5 0 0 1 9.5 3v.5" />
      <path d="M7.8 8.3h3.4M7.8 10.6h3.4" />
    </svg>
  )
}

export function CheckIcon(): JSX.Element {
  return (
    <svg {...common} width={14} height={14}>
      <path d="M3 8.5 6.5 12 13 4.5" />
    </svg>
  )
}

export function SettingsIcon(): JSX.Element {
  return (
    <svg {...common}>
      <circle cx="8" cy="8" r="2" />
      <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" />
    </svg>
  )
}

export function PinIcon({ filled = false }: { filled?: boolean }): JSX.Element {
  return (
    <svg {...common} fill={filled ? 'currentColor' : 'none'}>
      <path d="M6 2.5h4l-.6 3.6 2.1 2.1v1.3H4.5V8.2l2.1-2.1L6 2.5z" />
      <path d="M8 9.5v4" />
    </svg>
  )
}
