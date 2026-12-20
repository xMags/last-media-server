/**
 * Light or dark. The choice belongs to this browser (it is how one person
 * likes to look at the console, not a server setting), so it lives in
 * localStorage. "System" follows the device and updates when it changes.
 * index.html applies the same rule before the first paint, so there is no
 * flash of the wrong theme; keep the two in step.
 */
export type ThemeChoice = 'system' | 'light' | 'dark'

const KEY = 'lms-theme'
const media = window.matchMedia('(prefers-color-scheme: light)')

export function themeChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'light' || v === 'dark' ? v : 'system'
  } catch {
    return 'system'
  }
}

function apply(choice: ThemeChoice): void {
  const theme = choice === 'system' ? (media.matches ? 'light' : 'dark') : choice
  document.documentElement.dataset.theme = theme
}

export function setThemeChoice(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, choice)
  } catch {
    // Storage blocked: the choice still applies until the page reloads.
  }
  apply(choice)
}

/** Keeps "System" in step with the device. Call once at start. */
export function watchSystemTheme(): void {
  apply(themeChoice())
  media.addEventListener('change', () => {
    if (themeChoice() === 'system') apply('system')
  })
}
