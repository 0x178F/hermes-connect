import { Appearance, Platform, useColorScheme } from 'react-native'
import {
  isGlassEffectAPIAvailable,
  isLiquidGlassAvailable,
} from 'expo-glass-effect'

export function canUseNativeLiquidGlass(): boolean {
  if (Platform.OS !== 'ios') return false
  try {
    return isLiquidGlassAvailable() && isGlassEffectAPIAvailable()
  } catch {
    return false
  }
}

export type AppThemeMode = 'auto' | 'dark' | 'light'

export interface ThemePalette {
  /** Resolved light/dark scheme for native chrome (GlassView colorScheme, glass
   * tints); do not derive from raw `appTheme`, since 'auto' follows the system. */
  scheme: 'dark' | 'light'
  background: string
  surface: string
  surfaceElevated: string
  surfaceSubtle: string
  glassChrome: string
  glassChromeBorder: string
  vibrantPillFill: string
  /** Neutral pill fill on top of native liquid glass. */
  glassPillFill: string
  /** GlassView tint; undefined lets light glass render untinted. */
  glassTint: string | undefined
  glassTintStrong: string | undefined
  userBubble: string
  border: string
  borderFocused: string
  accent: string
  textPrimary: string
  textSecondary: string
  textMuted: string
  success: string
  warning: string
  danger: string
  dangerMuted: string
  /** Glyph drawn on top of a `danger` fill. */
  onDanger: string
  /** Native iOS UIVisualEffectView tint matching this palette. */
  blurTint: 'systemChromeMaterialDark' | 'systemChromeMaterialLight'
  /** Subtle translucent wash layered over native BlurView surfaces. */
  sidebarOverlayBg: string
  /** GPU LinearGradient stops for the floating header ScrollEdge fade. */
  scrollEdgeStops: readonly [string, string, string, string]
  /** Syntax highlighting tones for fenced code blocks. */
  syntaxKeyword: string
  syntaxString: string
  syntaxFunction: string
  syntaxNumber: string
  syntaxComment: string
  diffAddBg: string
  diffAddText: string
  diffDelBg: string
  diffDelText: string
}

export const THEME_PALETTES: Record<'dark' | 'light', ThemePalette> = {
  dark: {
    scheme: 'dark',
    background: '#000000',
    surface: '#141416',
    surfaceElevated: '#1F1F22',
    surfaceSubtle: '#262629',
    glassChrome: '#141416',
    glassChromeBorder: 'rgba(255, 255, 255, 0.13)',
    vibrantPillFill: '#242426',
    glassPillFill: 'rgba(120, 120, 128, 0.24)',
    glassTint: 'rgba(24, 24, 28, 0.55)',
    glassTintStrong: 'rgba(24, 24, 28, 0.72)',
    userBubble: '#1F1F22',
    border: 'rgba(255, 255, 255, 0.07)',
    borderFocused: '#FFFFFF',
    accent: '#FFFFFF',
    textPrimary: '#FFFFFF',
    textSecondary: '#A1A1AA',
    textMuted: '#71717A',
    success: '#30D158',
    warning: '#FF9F0A',
    danger: '#FF453A',
    dangerMuted: 'rgba(255, 69, 58, 0.18)',
    onDanger: '#FFFFFF',
    blurTint: 'systemChromeMaterialDark',
    sidebarOverlayBg: 'rgba(18, 18, 21, 0.62)',
    scrollEdgeStops: [
      'rgba(0, 0, 0, 1)',
      'rgba(0, 0, 0, 0.94)',
      'rgba(0, 0, 0, 0.42)',
      'rgba(0, 0, 0, 0)',
    ],
    syntaxKeyword: '#E4E4E7',
    syntaxString: '#86EFAC',
    syntaxFunction: '#93C5FD',
    syntaxNumber: '#FCD34D',
    syntaxComment: '#71717A',
    diffAddBg: 'rgba(48, 209, 88, 0.14)',
    diffAddText: '#86EFAC',
    diffDelBg: 'rgba(255, 69, 58, 0.14)',
    diffDelText: '#FCA5A5',
  },
  light: {
    scheme: 'light',
    background: '#F2F2F7',
    surface: '#FFFFFF',
    surfaceElevated: '#E5E5EA',
    surfaceSubtle: '#D1D1D6',
    glassChrome: 'rgba(248, 248, 252, 0.86)',
    glassChromeBorder: 'rgba(0, 0, 0, 0.10)',
    vibrantPillFill: 'rgba(118, 118, 128, 0.14)',
    glassPillFill: 'rgba(120, 120, 128, 0.14)',
    glassTint: undefined,
    glassTintStrong: undefined,
    userBubble: '#E5E5EA',
    border: 'rgba(60, 60, 67, 0.12)',
    borderFocused: '#000000',
    accent: '#000000',
    textPrimary: '#000000',
    textSecondary: 'rgba(60, 60, 67, 0.65)',
    textMuted: 'rgba(60, 60, 67, 0.45)',
    success: '#28CD41',
    warning: '#FF9500',
    danger: '#FF3B30',
    dangerMuted: 'rgba(255, 59, 48, 0.14)',
    onDanger: '#FFFFFF',
    blurTint: 'systemChromeMaterialLight',
    sidebarOverlayBg: 'rgba(248, 248, 252, 0.68)',
    scrollEdgeStops: [
      'rgba(242, 242, 247, 1)',
      'rgba(242, 242, 247, 0.94)',
      'rgba(242, 242, 247, 0.42)',
      'rgba(242, 242, 247, 0)',
    ],
    syntaxKeyword: '#18181B',
    syntaxString: '#15803D',
    syntaxFunction: '#1D4ED8',
    syntaxNumber: '#B45309',
    syntaxComment: '#71717A',
    diffAddBg: 'rgba(40, 205, 65, 0.14)',
    diffAddText: '#166534',
    diffDelBg: 'rgba(255, 59, 48, 0.12)',
    diffDelText: '#B91C1C',
  },
}

export function resolveEffectiveTheme(
  mode: AppThemeMode,
  systemScheme?: 'light' | 'dark' | null,
): 'dark' | 'light' {
  if (mode === 'light') return 'light'
  if (mode === 'dark') return 'dark'
  const scheme = systemScheme ?? Appearance.getColorScheme()
  return scheme === 'light' ? 'light' : 'dark'
}

export function useEffectivePalette(mode: AppThemeMode): ThemePalette {
  const systemScheme = useColorScheme()
  const normalized = systemScheme === 'light' ? 'light' : 'dark'
  const effective = resolveEffectiveTheme(mode, normalized)
  return THEME_PALETTES[effective]
}

export const overlays = {
  scrimSubtle: 'rgba(0, 0, 0, 0.28)',
  scrimStrong: 'rgba(0, 0, 0, 0.65)',
  lightboxBackdrop: 'rgba(0, 0, 0, 0.94)',
  cameraPill: 'rgba(28, 28, 30, 0.78)',
} as const

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 28,
} as const

export const radius = {
  sm: 8,
  md: 12,
  lg: 18,
  pill: 999,
} as const

export const typography = {
  titleLg: { fontSize: 21, fontWeight: '600' as const, letterSpacing: -0.4 },
  titleMd: { fontSize: 16, fontWeight: '600' as const, letterSpacing: -0.2 },
  body: { fontSize: 15.5, fontWeight: '400' as const, lineHeight: 23 },
  bodyMedium: { fontSize: 15, fontWeight: '500' as const, lineHeight: 21 },
  caption: { fontSize: 12, fontWeight: '500' as const, lineHeight: 16 },
  mono: {
    fontSize: 12.5,
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    lineHeight: 18,
  },
} as const
