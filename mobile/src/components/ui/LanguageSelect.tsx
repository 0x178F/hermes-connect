import React, { useEffect, useRef, useState } from 'react'
import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import { GlassSurface } from '@/components/ui/GlassSurface'
import { PressableScale } from '@/components/ui/PressableScale'
import { useTranslation } from '@/core/i18n'
import { LANGUAGE_CATALOG } from '@/core/i18n/translations'
import {
  overlays,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

export function LanguageSelect() {
  const { setLanguage } = useTranslation()
  const appTheme = useSettingsStore((s) => s.appTheme)
  const appLanguage = useSettingsStore((s) => s.appLanguage)
  const colors = useEffectivePalette(appTheme)

  const [open, setOpen] = useState(false)
  const [anchorTop, setAnchorTop] = useState(96)
  const triggerRef = useRef<React.ComponentRef<typeof View>>(null)

  const currentLang =
    LANGUAGE_CATALOG.find((l) => l.id === appLanguage) ?? LANGUAGE_CATALOG[0]!

  const { height: screenH } = useWindowDimensions()
  const mountedRef = useRef(true)
  useEffect(
    () => () => {
      mountedRef.current = false
    },
    [],
  )

  const handleOpen = () => {
    void Haptics.selectionAsync().catch(() => {})
    const openMenuAt = (rawY: number) => {
      if (!mountedRef.current) return
      setAnchorTop(Math.min(Math.max(rawY + 18, 64), screenH - 260))
      setOpen(true)
    }
    const node = triggerRef.current
    if (!node) {
      openMenuAt(96)
      return
    }
    node.measure((_x, _y, _w, h, _pageX, pageY) => {
      openMenuAt((pageY ?? 0) + h)
    })
  }

  return (
    <>
      <View ref={triggerRef} collapsable={false}>
        <PressableScale
          variant="glass"
          haptic={false}
          hitSlop={8}
          accessibilityLabel={currentLang.label}
          accessibilityState={{ expanded: open }}
          onPress={handleOpen}
          style={[styles.trigger, { backgroundColor: colors.vibrantPillFill }]}
        >
          <Feather name="globe" size={13} color={colors.textSecondary} />
          <Text style={[styles.triggerLabel, { color: colors.textPrimary }]}>
            {currentLang.label}
          </Text>
          <Feather
            name={open ? 'chevron-up' : 'chevron-down'}
            size={13}
            color={colors.textSecondary}
          />
        </PressableScale>
      </View>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <View style={styles.backdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            onPress={() => setOpen(false)}
          />
          <GlassSurface
            palette={colors}
            borderRadius={18}
            tint="regular"
            style={[styles.menuSurface, { top: anchorTop }]}
          >
            <View style={styles.menuCol}>
              {LANGUAGE_CATALOG.map((lang, idx) => {
                const active = appLanguage === lang.id
                return (
                  <React.Fragment key={lang.id}>
                    {idx > 0 ? (
                      <View
                        style={[
                          styles.menuSeparator,
                          { backgroundColor: colors.border },
                        ]}
                      />
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={lang.label}
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {})
                        setLanguage(lang.id)
                        setOpen(false)
                      }}
                      style={({ pressed }) => [
                        styles.menuRowBtn,
                        (pressed || active) && {
                          backgroundColor: colors.glassPillFill,
                        },
                      ]}
                    >
                      <View style={styles.menuRow}>
                        <View style={styles.menuRowLeft}>
                          <Text
                            style={[
                              styles.menuIso,
                              { color: colors.textMuted },
                            ]}
                          >
                            {lang.shortLabel}
                          </Text>
                          <Text
                            style={[
                              styles.menuLabel,
                              {
                                color: active
                                  ? colors.textPrimary
                                  : colors.textSecondary,
                                fontWeight: active ? '600' : '400',
                              },
                            ]}
                          >
                            {lang.label}
                          </Text>
                        </View>
                        {active ? (
                          <Feather
                            name="check"
                            size={15}
                            color={colors.textPrimary}
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  </React.Fragment>
                )
              })}
            </View>
          </GlassSurface>
        </View>
      </Modal>
    </>
  )
}

const styles = StyleSheet.create({
  trigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderCurve: 'continuous',
  },
  triggerLabel: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  backdrop: {
    flex: 1,
    backgroundColor: overlays.scrimSubtle,
  },
  menuSurface: {
    position: 'absolute',
    right: 16,
    width: 196,
  },
  menuCol: {
    width: '100%',
    paddingHorizontal: 5,
    paddingVertical: 5,
  },
  menuSeparator: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
  },
  menuRowBtn: {
    borderRadius: 10,
    borderCurve: 'continuous',
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 11,
    paddingVertical: 10.5,
  },
  menuRowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  menuIso: {
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    minWidth: 22,
  },
  menuLabel: {
    fontSize: 14.5,
  },
})
