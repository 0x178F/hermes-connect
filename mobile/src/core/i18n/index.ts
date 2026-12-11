import { useCallback } from 'react'
import i18n from 'i18next'
import { setI18n, useTranslation as useI18NextTranslation } from 'react-i18next'

import { detectDeviceLanguage } from '@/core/i18n/translate'
import {
  type SupportedLocale,
  type TranslationKey,
} from '@/core/i18n/translations'
import { useSettingsStore } from '@/store/useSettingsStore'

const deviceLang = detectDeviceLanguage()

// The shared singleton lives in translate.ts (expo-free); here we only bind the
// React layer and align the language with the device. translate.ts initializes
// the singleton at import time; i18next wires third-party modules (initReactI18next)
// only during init(), so use() here would be a silent no-op and useTranslation()
// would render raw keys. setI18n matches what initReactI18next.init() does
// on an already-initialized instance.
setI18n(i18n)
if (i18n.language !== deviceLang) {
  void i18n.changeLanguage(deviceLang)
}

export function syncI18nLanguage(locale: SupportedLocale) {
  if (i18n.language !== locale) {
    void i18n.changeLanguage(locale)
  }
}

export function useTranslation() {
  const locale = useSettingsStore(s => s.appLanguage)
  const setAppLanguage = useSettingsStore(s => s.setAppLanguage)
  const { t: i18nT } = useI18NextTranslation()

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>): string =>
      params ? String(i18nT(key, params)) : String(i18nT(key)),
    [i18nT],
  )

  return {
    t,
    locale,
    setLanguage: (next: SupportedLocale) => {
      void i18n.changeLanguage(next)
      setAppLanguage(next)
    },
  }
}
