/** The logo: a sheet of paper with a folded corner. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
      <path d="M5.5 2h8.9L20 7.6v12.9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 20.5v-17A1.5 1.5 0 0 1 5.5 2Z" fill="currentColor" />
      <path d="M14.4 2v4.1a1.5 1.5 0 0 0 1.5 1.5H20Z" fill="var(--bg)" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M8 12.5h8M8 16.5h5" stroke="var(--bg)" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}
