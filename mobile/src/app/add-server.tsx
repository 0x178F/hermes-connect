import { useMemo } from 'react'
import {
  Keyboard,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'
import { useLocalSearchParams, useRouter } from 'expo-router'

import { ConnectionSetupView } from '@/components/connection/ConnectionSetupView'
import { InteractiveGlassCapsule } from '@/components/ui/InteractiveGlassCapsule'
import { useTranslation } from '@/core/i18n'
import {
  type ThemePalette,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

export default function AddServerScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const { t } = useTranslation()
  const params = useLocalSearchParams<{ mode?: string | string[] }>()
  const appTheme = useSettingsStore((s) => s.appTheme)
  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const modeParam = Array.isArray(params.mode) ? params.mode[0] : params.mode
  const isEdit = modeParam === 'edit'

  const goBack = () => {
    Keyboard.dismiss()
    if (router.canGoBack()) {
      router.back()
    } else {
      router.replace('/settings')
    }
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.navRow}>
        <InteractiveGlassCapsule
          style={styles.navBackBtn}
          borderRadius={99}
          hitSlop={12}
          colorScheme={colors.scheme}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(
              () => {},
            )
            goBack()
          }}
        >
          <Feather name="chevron-left" size={20} color={colors.textPrimary} />
          <Text style={styles.navBackText}>{t('settings.headerTitle')}</Text>
        </InteractiveGlassCapsule>
        <Text style={styles.navTitle}>{t('settings.connectionLabel')}</Text>
        <View style={{ width: 84 }} />
      </View>

      <KeyboardAvoidingView
        behavior="padding"
        keyboardVerticalOffset={insets.top + 50}
        style={{ flex: 1 }}
      >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: Math.max(insets.bottom, 24) },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <ConnectionSetupView resetForm={!isEdit} onConnected={goBack} />
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.background,
    },
    navRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      height: 50,
    },
    navBackBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
      height: 38,
      paddingHorizontal: 12,
      borderRadius: 99,
      borderCurve: 'continuous',
      backgroundColor: colors.glassChrome,
    },
    navBackText: {
      ...typography.body,
      fontSize: 15,
      fontWeight: '500',
      color: colors.textPrimary,
    },
    navTitle: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    scrollContent: {
      flexGrow: 1,
      paddingHorizontal: spacing.lg,
      paddingTop: 14,
    },
  })
}
