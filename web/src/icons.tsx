import type { SVGProps } from 'react';

export type IconName =
  | 'home'
  | 'ai'
  | 'note'
  | 'task'
  | 'ws'
  | 'cards'
  | 'log'
  | 'svc'
  | 'plug'
  | 'dev'
  | 'sync'
  | 'plus'
  | 'up'
  | 'check'
  | 'clock'
  | 'ext'
  | 'palette'
  | 'grid'
  | 'lock'
  | 'settings';

export function Icon({
  name,
  small = false,
  className = '',
  ...props
}: { name: IconName; small?: boolean } & SVGProps<SVGSVGElement>) {
  const cls = `ic${small ? ' s' : ''}${className ? ' ' + className : ''}`;
  return (
    <svg className={cls} viewBox="0 0 24 24" aria-hidden="true" {...props}>
      {name === 'home' && <path d="M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z" />}
      {name === 'ai' && <path d="M12 3l2.2 6.3L21 12l-6.8 2.7L12 21l-2.2-6.3L3 12l6.8-2.7z" />}
      {name === 'note' && (
        <>
          <path d="M7 3h8l4 4v14H7z" />
          <path d="M14 3v5h5M10 13h6M10 17h6" />
        </>
      )}
      {name === 'task' && (
        <>
          <path d="M9 11l3 3 8-8" />
          <path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9" />
        </>
      )}
      {name === 'ws' && <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />}
      {name === 'cards' && (
        <>
          <rect x="3" y="3" width="8" height="8" rx="1" />
          <rect x="13" y="3" width="8" height="8" rx="1" />
          <rect x="3" y="13" width="8" height="8" rx="1" />
          <path d="M17 13v8M13 17h8" />
        </>
      )}
      {name === 'log' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </>
      )}
      {name === 'svc' && (
        <>
          <path d="M4 12a8 8 0 0 1 16 0M7.5 12a4.5 4.5 0 0 1 9 0" />
          <circle cx="12" cy="12" r="1.2" />
          <path d="M12 13v8" />
        </>
      )}
      {name === 'plug' && (
        <>
          <path d="M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0z" />
          <path d="M12 18v3" />
        </>
      )}
      {name === 'dev' && (
        <>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </>
      )}
      {name === 'sync' && (
        <path d="M20 11a8 8 0 0 0-14-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4l2-2M20 20v-5h-5" />
      )}
      {name === 'plus' && <path d="M12 5v14M5 12h14" />}
      {name === 'up' && <path d="M12 19V5M5 12l7-7 7 7" />}
      {name === 'check' && <path d="M5 12l5 5L20 7" />}
      {name === 'clock' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </>
      )}
      {name === 'ext' && <path d="M14 4h6v6M10 14L20 4M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />}
      {name === 'palette' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <circle cx="9.5" cy="9.5" r="1" />
          <circle cx="14.5" cy="9.5" r="1" />
          <circle cx="9" cy="14" r="1" />
          <path d="M14.5 14.5a2 2 0 0 1 0 3" />
        </>
      )}
      {name === 'grid' && (
        <>
          <rect x="3" y="3" width="7" height="7" />
          <rect x="14" y="3" width="7" height="7" />
          <rect x="3" y="14" width="7" height="7" />
          <rect x="14" y="14" width="7" height="7" />
        </>
      )}
      {name === 'lock' && (
        <>
          <rect x="4" y="11" width="16" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </>
      )}
      {name === 'settings' && (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </>
      )}
    </svg>
  );
}
