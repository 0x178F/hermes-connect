import { de } from './locales/de'
import { en } from './locales/en'
import { es } from './locales/es'
import { fr } from './locales/fr'
import { tr } from './locales/tr'

interface LanguageOption {
  id: SupportedLocale
  label: string
  shortLabel: string
}

export const LANGUAGE_CATALOG: LanguageOption[] = [
  { id: 'en', label: 'English', shortLabel: 'EN' },
  { id: 'tr', label: 'Türkçe', shortLabel: 'TR' },
  { id: 'de', label: 'Deutsch', shortLabel: 'DE' },
  { id: 'es', label: 'Español', shortLabel: 'ES' },
  { id: 'fr', label: 'Français', shortLabel: 'FR' },
]

export const translations = {
  en,
  tr,
  de,
  es,
  fr,
} as const

export type SupportedLocale = keyof typeof translations
type TranslationSchema = typeof en
type TranslationSectionKey = keyof TranslationSchema
export type TranslationKey = {
  [S in TranslationSectionKey]: `${S}.${Extract<keyof TranslationSchema[S], string>}`
}[TranslationSectionKey]
