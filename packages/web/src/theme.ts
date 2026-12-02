import { useEffect, useState } from 'react';

export type ThemeId =
  | 'studio-paper'
  | 'github-light'
  | 'solarized-light'
  | 'catppuccin-latte'
  | 'rose-pine-dawn'
  | 'studio-obsidian'
  | 'tokyo-night'
  | 'catppuccin-mocha'
  | 'dracula'
  | 'nord'
  | 'gruvbox-dark';

export type ThemeMode = 'light' | 'dark';

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  mode: ThemeMode;
  origin: string;
  swatches: [string, string, string]; // [bg, surface, accent]
}

export const THEMES: ThemeDefinition[] = [
  // Light Themes
  {
    id: 'studio-paper',
    name: 'Studio Paper',
    mode: 'light',
    origin: 'Default Light',
    swatches: ['#f6f4ef', '#ffffff', '#0f6a62'],
  },
  {
    id: 'github-light',
    name: 'GitHub Light',
    mode: 'light',
    origin: 'GitHub',
    swatches: ['#f6f8fa', '#ffffff', '#0969da'],
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    mode: 'light',
    origin: 'iTerm2 / Classic',
    swatches: ['#fdf6e3', '#eee8d5', '#268bd2'],
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    mode: 'light',
    origin: 'VS Code / macOS',
    swatches: ['#eff1f5', '#ffffff', '#1e66f5'],
  },
  {
    id: 'rose-pine-dawn',
    name: 'Rosé Pine Dawn',
    mode: 'light',
    origin: 'Editorial',
    swatches: ['#faf4ed', '#fffaf3', '#286983'],
  },
  // Dark Themes
  {
    id: 'studio-obsidian',
    name: 'Studio Obsidian',
    mode: 'dark',
    origin: 'Default Dark',
    swatches: ['#121417', '#191c21', '#4ecdc4'],
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    mode: 'dark',
    origin: 'iTerm2 / VS Code',
    swatches: ['#1a1b26', '#24283b', '#7aa2f7'],
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    mode: 'dark',
    origin: 'VS Code / Neovim',
    swatches: ['#1e1e2e', '#28283d', '#89b4fa'],
  },
  {
    id: 'dracula',
    name: 'Dracula',
    mode: 'dark',
    origin: 'Classic Dark',
    swatches: ['#282a36', '#313444', '#bd93f9'],
  },
  {
    id: 'nord',
    name: 'Nord',
    mode: 'dark',
    origin: 'Arctic Dark',
    swatches: ['#2e3440', '#3b4252', '#88c0d0'],
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    mode: 'dark',
    origin: 'Retro Warm',
    swatches: ['#282828', '#32302f', '#fe8019'],
  },
];

const THEME_MAP = new Map<ThemeId, ThemeDefinition>(THEMES.map((t) => [t.id, t]));
const STORAGE_KEY = 'contextdeck_theme';

export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return THEME_MAP.get(id) ?? THEMES[0];
}

export function getInitialTheme(): ThemeId {
  if (typeof window === 'undefined') return 'studio-obsidian';
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'light') return 'studio-paper';
    if (saved === 'dark') return 'studio-obsidian';
    if (saved && THEME_MAP.has(saved as ThemeId)) return saved as ThemeId;
  } catch {
    // ignore storage errors
  }
  return 'studio-obsidian';
}

function persistThemePreference(id: ThemeId): void {
  try {
    const value = id === 'studio-paper' ? 'light' : id === 'studio-obsidian' ? 'dark' : id;
    window.localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // ignore storage errors
  }
}

export type FontSizeId = 'standard' | 'comfortable' | 'large' | 'xlarge';

export interface FontSizeDefinition {
  id: FontSizeId;
  label: string;
  shortLabel: string;
  rootPx: number;
}

export const FONT_SIZES: FontSizeDefinition[] = [
  { id: 'standard', label: 'Default', shortLabel: '100%', rootPx: 16 },
  { id: 'comfortable', label: 'Comfortable', shortLabel: '115%', rootPx: 18.4 },
  { id: 'large', label: 'Large', shortLabel: '130%', rootPx: 20.8 },
  { id: 'xlarge', label: 'Extra Large', shortLabel: '145%', rootPx: 23.2 },
];

const FONT_SIZE_MAP = new Map<FontSizeId, FontSizeDefinition>(FONT_SIZES.map((f) => [f.id, f]));
const FONT_SIZE_STORAGE_KEY = 'contextdeck_font_size';

export function getFontSizeDefinition(id: FontSizeId): FontSizeDefinition {
  return FONT_SIZE_MAP.get(id) ?? FONT_SIZES[0];
}

export function getInitialFontSize(): FontSizeId {
  if (typeof window === 'undefined') return 'standard';
  try {
    const saved = window.localStorage.getItem(FONT_SIZE_STORAGE_KEY);
    if (saved && FONT_SIZE_MAP.has(saved as FontSizeId)) {
      return saved as FontSizeId;
    }
  } catch {
    // ignore storage errors
  }
  return 'standard';
}

export function useFontSize() {
  const [fontSize, setFontSizeState] = useState<FontSizeId>(getInitialFontSize);
  const definition = getFontSizeDefinition(fontSize);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-font-size', fontSize);
  }, [fontSize]);

  const setFontSize = (next: FontSizeId) => {
    setFontSizeState(next);
    try {
      window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  return {
    fontSize,
    fontSizeDefinition: definition,
    setFontSize,
  };
}

export function useTheme() {
  const [themeId, setThemeIdState] = useState<ThemeId>(getInitialTheme);
  const definition = getThemeDefinition(themeId);
  const mode: ThemeMode = definition.mode;

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', themeId);
    root.setAttribute('data-color-mode', mode);
    root.classList.toggle('dark', mode === 'dark');
    root.classList.toggle('light', mode === 'light');
  }, [themeId, mode]);

  const setThemeId = (nextId: ThemeId) => {
    setThemeIdState(nextId);
    persistThemePreference(nextId);
  };

  const toggleTheme = () => {
    setThemeIdState((prev) => {
      const curr = getThemeDefinition(prev);
      const next: ThemeId = curr.mode === 'light' ? 'studio-obsidian' : 'studio-paper';
      persistThemePreference(next);
      return next;
    });
  };

  return {
    themeId,
    theme: mode,
    definition,
    setThemeId,
    toggleTheme,
  };
}
