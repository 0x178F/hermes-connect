import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Image,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { CommandCard, DirectServerForm } from '@/components/connection/DirectServerForm'
import { PressableScale } from '@/components/ui/PressableScale'
import Animated, {
  FadeInDown,
  FadeInRight,
  FadeOutLeft,
  LinearTransition,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Feather from '@expo/vector-icons/Feather'
import {
  type BarcodeScanningResult,
  CameraView,
  useCameraPermissions,
} from 'expo-camera'
import * as Haptics from 'expo-haptics'

import {
  parseHermesPairPayload,
  type ParsedGatewayPairing,
} from '@/core/gateway/pairPayload'
import {
  pairGateway,
  pairingErrorKey,
  sameGatewayUrl,
} from '@/core/gateway/pairing'
import { LanguageSelect } from '@/components/ui/LanguageSelect'
import { useTranslation } from '@/core/i18n'
import {
  THEME_PALETTES,
  type ThemePalette,
  overlays,
  spacing,
  typography,
  useEffectivePalette,
} from '@/core/theme/tokens'
import { useSettingsStore } from '@/store/useSettingsStore'

const APP_ICON_ASSET = require('../../../assets/icon.png')

interface ConnectionSetupViewProps {
  fullScreen?: boolean
  resetForm?: boolean
  onConnected?: () => void
}

const PAIR_COMMAND = 'hermes mobile'
const INSTALL_PLUGIN_COMMAND =
  'curl -fsSL https://raw.githubusercontent.com/0x178F/hermes-connect/main/install.sh | bash'

export function ConnectionSetupView({
  fullScreen = false,
  resetForm = false,
  onConnected,
}: ConnectionSetupViewProps) {
  const insets = useSafeAreaInsets()
  const { t } = useTranslation()

  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl) ?? ''
  const sessionToken = useSettingsStore((s) => s.sessionToken) ?? ''
  const serverPublicKey = useSettingsStore((s) => s.serverPublicKey) ?? ''
  const profile = useSettingsStore((s) => s.profile) ?? 'default'
  const rawSavedServers = useSettingsStore((s) => s.savedServers)
  const savedServers = Array.isArray(rawSavedServers) ? rawSavedServers : []
  const appTheme = useSettingsStore((s) => s.appTheme)
  const setConnection = useSettingsStore((s) => s.setConnection)

  const colors = useEffectivePalette(appTheme)
  const styles = useMemo(() => createStyles(colors), [colors])

  const activeSaved = savedServers.find(
    (s) => Boolean(s?.url) && sameGatewayUrl(s.url, gatewayUrl),
  )

  const [connMethod, setConnMethod] = useState<'quick' | 'direct' | null>(
    fullScreen ? null : 'quick',
  )
  const [quickStep, setQuickStep] = useState<1 | 2>(1)
  const [showPluginInstall, setShowPluginInstall] = useState(
    savedServers.length === 0,
  )
  const [cameraPermission, requestCameraPermission] = useCameraPermissions()
  const scanLockedRef = useRef(false)
  const lastFailedScanRef = useRef<{ raw: string; at: number } | null>(null)
  const [isVerifying, setIsVerifying] = useState(false)
  const [connError, setConnError] = useState<string | null>(null)

  const handleGoToStep2 = async () => {
    setConnError(null)
    try {
      if (!cameraPermission?.granted) {
        const res = await requestCameraPermission()
        if (!res.granted) {
          setConnError(t('settings.cameraPermissionDenied'))
          return
        }
      }
      scanLockedRef.current = false
      void Haptics.selectionAsync().catch(() => {})
      setQuickStep(2)
    } catch {
      setConnError(t('settings.cameraPermissionDenied'))
    }
  }

  const verifyingRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(
    () => () => {
      mountedRef.current = false
    },
    [],
  )

  const connectAfterVerification = async (
    targetUrl: string,
    targetToken: string,
    targetProfile: string,
    targetName?: string,
    pairing?: ParsedGatewayPairing,
  ): Promise<boolean> => {
    if (verifyingRef.current) return false
    verifyingRef.current = true
    setIsVerifying(true)
    setConnError(null)
    try {
      const result = await pairGateway({
        ...pairing,
        url: targetUrl,
        token: targetToken,
      })
      if (!mountedRef.current) return false
      if (!result.ok) {
        void Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Error,
        ).catch(() => {})
        setConnError(t(pairingErrorKey(result.reason)))
        return false
      }

      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success,
      ).catch(() => {})
      await setConnection(
        result.url,
        result.token ?? '',
        targetProfile,
        targetName,
        result.serverPublicKey,
      )
      if (result.profiles && result.profiles.length > 0) {
        useSettingsStore.getState().setAvailableProfiles(result.profiles)
      }
      if (!mountedRef.current) return true
      onConnected?.()
      return true
    } catch {
      if (mountedRef.current) {
        setConnError(t('settings.unreachableError'))
      }
      return false
    } finally {
      verifyingRef.current = false
      if (mountedRef.current) {
        setIsVerifying(false)
      }
      scanLockedRef.current = false
    }
  }

  const handleBarcodeScanned = async (result: BarcodeScanningResult) => {
    if (scanLockedRef.current || verifyingRef.current || isVerifying) return
    const raw = (result?.data ?? '').trim()
    if (!raw) return
    const lastFailed = lastFailedScanRef.current
    if (lastFailed && lastFailed.raw === raw && Date.now() - lastFailed.at < 3000) {
      return
    }
    const parsed = parseHermesPairPayload(raw)
    if (!parsed || !parsed.url) return

    scanLockedRef.current = true
    const sameHost = sameGatewayUrl(parsed.url, gatewayUrl)
    const samePinnedKey =
      !parsed.pk?.trim() ||
      (Boolean(serverPublicKey.trim()) &&
        parsed.pk.trim() === serverPublicKey.trim())
    const sameServer = sameHost && samePinnedKey
    const ok = await connectAfterVerification(
      parsed.url,
      parsed.token ?? (sameServer ? sessionToken : ''),
      parsed.profile ?? (parsed.claim || !sameServer ? 'default' : profile),
      undefined,
      parsed,
    )
    if (ok) {
      lastFailedScanRef.current = null
    } else {
      lastFailedScanRef.current = { raw, at: Date.now() }
    }
  }

  const handleBackNavigation = () => {
    void Haptics.selectionAsync().catch(() => {})
    setConnError(null)
    if (connMethod === 'quick' && quickStep === 2) {
      setQuickStep(1)
      return
    }
    setQuickStep(1)
    if (fullScreen) {
      setConnMethod(null)
    }
  }

  const handleShareCommand = async (cmd: string) => {
    void Haptics.selectionAsync().catch(() => {})
    try {
      await Share.share({ message: cmd })
    } catch {}
  }

  const renderMethodHeader = (active: 'quick' | 'direct') =>
    fullScreen ? (
      <View style={styles.iosNavBar}>
        <PressableScale
          hitSlop={12}
          variant="glass"
          haptic={false}
          style={styles.iosBackBtn}
          pressedStyle={styles.btnPressed}
          onPress={handleBackNavigation}
        >
          <Feather
            name="chevron-left"
            size={22}
            color={colors.textPrimary}
          />
          <Text style={styles.iosBackBtnText}>
            {t('settings.backToStep1Btn')}
          </Text>
        </PressableScale>
        <Text style={styles.iosNavTitle}>
          {t(active === 'quick' ? 'settings.tabQuickPair' : 'settings.tabDirectServer')}
        </Text>
        <View style={{ width: 64 }} />
      </View>
    ) : (
      <View style={styles.inlineSegmentedRow}>
        <Pressable
          hitSlop={6}
          style={[
            styles.inlineSegmentTab,
            active === 'quick' && styles.inlineSegmentTabActive,
          ]}
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {})
            setConnError(null)
            setQuickStep(1)
            setConnMethod('quick')
          }}
        >
          <Text
            style={[
              styles.inlineSegmentText,
              active === 'quick' && styles.inlineSegmentTextActive,
            ]}
          >
            {t('settings.tabQuickPair')}
          </Text>
        </Pressable>
        <Pressable
          hitSlop={6}
          style={[
            styles.inlineSegmentTab,
            active === 'direct' && styles.inlineSegmentTabActive,
          ]}
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {})
            setConnError(null)
            setConnMethod('direct')
          }}
        >
          <Text
            style={[
              styles.inlineSegmentText,
              active === 'direct' && styles.inlineSegmentTextActive,
            ]}
          >
            {t('settings.tabDirectServer')}
          </Text>
        </Pressable>
      </View>
    )

  const body = (
    <View
      style={[
        styles.container,
        fullScreen && {
          flex: 1,
          justifyContent: 'space-between',
          paddingTop: insets.top + 8,
          paddingBottom: Math.max(insets.bottom, 20),
          paddingHorizontal: spacing.lg,
        },
      ]}
    >
      {connMethod === null ? (
        <>
          <View style={styles.welcomeTopBar}>
            <View style={{ flex: 1 }} />
            <LanguageSelect />
          </View>

          <Animated.View
            key="welcome-hero"
            entering={FadeInDown.duration(220)}
            layout={LinearTransition.springify().damping(22).stiffness(280)}
            style={styles.welcomeCenterHero}
          >
            <Image source={APP_ICON_ASSET} style={styles.appIcon} />
            <Text style={styles.welcomeTitle}>
              {t('settings.onboardingTitle')}
            </Text>
            <Text style={styles.welcomeSubtitle}>
              {t('settings.onboardingSubtitle')}
            </Text>

            <View style={styles.higInsetGroupCard}>
              <Pressable
                style={({ pressed }) => [
                  styles.higActionRow,
                  pressed && styles.higActionRowPressed,
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  setConnError(null)
                  setQuickStep(1)
                  setConnMethod('quick')
                }}
              >
                <Feather
                  name="maximize"
                  size={18}
                  color={colors.textSecondary}
                />
                <View style={styles.higRowTextCol}>
                  <Text style={styles.higRowTitle}>
                    {t('settings.tabQuickPair')}
                  </Text>
                  <Text style={styles.higRowSubtitle}>
                    {t('settings.methodQrDesc')}
                  </Text>
                </View>
                <Feather
                  name="chevron-right"
                  size={18}
                  color={colors.textMuted}
                />
              </Pressable>

              <View style={styles.higInsetDivider} />

              <Pressable
                style={({ pressed }) => [
                  styles.higActionRow,
                  pressed && styles.higActionRowPressed,
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  setConnError(null)
                  setConnMethod('direct')
                }}
              >
                <Feather
                  name="sliders"
                  size={18}
                  color={colors.textSecondary}
                />
                <View style={styles.higRowTextCol}>
                  <Text style={styles.higRowTitle}>
                    {t('settings.tabDirectServer')}
                  </Text>
                  <Text style={styles.higRowSubtitle}>
                    {t('settings.methodManualDesc')}
                  </Text>
                </View>
                <Feather
                  name="chevron-right"
                  size={18}
                  color={colors.textMuted}
                />
              </Pressable>
            </View>
          </Animated.View>

          <View style={{ height: 24 }} />
        </>
      ) : connMethod === 'quick' ? (
        <Animated.View
          key={`quick-step-${quickStep}`}
          entering={FadeInRight.duration(220)}
          exiting={FadeOutLeft.duration(150)}
          layout={LinearTransition.springify().damping(22).stiffness(280)}
          style={styles.subPageWrap}
        >
          <View style={styles.subPageTop}>
            {renderMethodHeader('quick')}

            {quickStep === 1 ? (
              <View style={styles.stepContentBlock}>
                <View style={styles.stepHeader}>
                  <Text style={styles.stepMainTitle}>
                    {t('settings.step1Title')}
                  </Text>
                  <Text style={styles.stepDesc}>{t('settings.step1Desc')}</Text>
                </View>

                {showPluginInstall ? (
                  <View style={styles.iosFormGroup}>
                    <Text style={styles.iosGroupHeader}>
                      {t('settings.installPluginHeader')}
                    </Text>
                    <CommandCard
                      command={INSTALL_PLUGIN_COMMAND}
                      colors={colors}
                      onShare={() => {
                        void handleShareCommand(INSTALL_PLUGIN_COMMAND)
                      }}
                    />
                  </View>
                ) : (
                  <Pressable
                    style={({ pressed }) => [
                      styles.iosInsetTable,
                      styles.iosInfoRow,
                      pressed && styles.btnPressed,
                    ]}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {})
                      setShowPluginInstall(true)
                    }}
                  >
                    <Feather
                      name="download"
                      size={16}
                      color={colors.textSecondary}
                    />
                    <Text style={styles.iosInfoRowText}>
                      {t('settings.installPluginToggle')}
                    </Text>
                    <Feather
                      name="chevron-down"
                      size={16}
                      color={colors.textMuted}
                    />
                  </Pressable>
                )}

                <View style={styles.iosFormGroup}>
                  <Text style={styles.iosGroupHeader}>
                    {t('settings.manualServerCmdLabel')}
                  </Text>
                  <CommandCard
                    command={PAIR_COMMAND}
                    colors={colors}
                    onShare={() => {
                      void handleShareCommand(PAIR_COMMAND)
                    }}
                  />
                </View>

                <View style={styles.iosInsetTable}>
                  <View style={styles.iosInfoRow}>
                    <Feather
                      name="terminal"
                      size={16}
                      color={colors.textSecondary}
                    />
                    <Text style={styles.iosInfoRowText}>
                      {t('settings.step1Guide1')}
                    </Text>
                  </View>
                  <View style={[styles.iosInfoRow, styles.iosTableRowBorder]}>
                    <Feather
                      name="maximize"
                      size={16}
                      color={colors.textSecondary}
                    />
                    <Text style={styles.iosInfoRowText}>
                      {t('settings.step1Guide2')}
                    </Text>
                  </View>
                </View>

                {connError ? (
                  <View style={styles.iosErrorBox}>
                    <Text style={styles.errorLabel}>{connError}</Text>
                  </View>
                ) : null}
              </View>
            ) : (
              <View style={styles.stepContentBlock}>
                <View style={styles.stepHeader}>
                  <Text style={styles.stepMainTitle}>
                    {t('settings.step2Title')}
                  </Text>
                  <Text style={styles.stepDesc}>{t('settings.step2Desc')}</Text>
                </View>

                <View style={styles.scannerSurface}>
                  <CameraView
                    style={StyleSheet.absoluteFill}
                    facing="back"
                    barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                    onBarcodeScanned={(res) => {
                      void handleBarcodeScanned(res)
                    }}
                  />
                  <View pointerEvents="none" style={styles.reticleBox}>
                    <View
                      style={[
                        styles.corner,
                        styles.cornerTL,
                        isVerifying && { borderColor: colors.success },
                        connError ? { borderColor: colors.danger } : null,
                      ]}
                    />
                    <View
                      style={[
                        styles.corner,
                        styles.cornerTR,
                        isVerifying && { borderColor: colors.success },
                        connError ? { borderColor: colors.danger } : null,
                      ]}
                    />
                    <View
                      style={[
                        styles.corner,
                        styles.cornerBL,
                        isVerifying && { borderColor: colors.success },
                        connError ? { borderColor: colors.danger } : null,
                      ]}
                    />
                    <View
                      style={[
                        styles.corner,
                        styles.cornerBR,
                        isVerifying && { borderColor: colors.success },
                        connError ? { borderColor: colors.danger } : null,
                      ]}
                    />
                  </View>
                  <View pointerEvents="none" style={styles.scannerBottomPill}>
                    <Text style={styles.scannerBottomPillText}>
                      {isVerifying
                        ? t('settings.verifyingConnection')
                        : t('settings.qrScannerLiveHint')}
                    </Text>
                  </View>
                </View>

                {connError ? (
                  <View style={styles.iosErrorBox}>
                    <Text style={styles.errorLabel}>{connError}</Text>
                  </View>
                ) : null}
              </View>
            )}
          </View>

          <View style={styles.bottomFooter}>
            {quickStep === 1 ? (
              <PressableScale
                variant="solid"
                style={styles.primaryActionBtn}
                pressedStyle={styles.btnPressed}
                onPress={() => {
                  void handleGoToStep2()
                }}
              >
                <Text style={styles.primaryActionBtnText}>
                  {t('settings.openQrScannerBtn')}
                </Text>
              </PressableScale>
            ) : (
              <PressableScale
                variant="solid"
                haptic={false}
                style={styles.secondaryActionBtn}
                pressedStyle={styles.btnPressed}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {})
                  setConnError(null)
                  setConnMethod('direct')
                }}
              >
                <Text style={styles.secondaryActionBtnText}>
                  {t('settings.tabDirectServer')}
                </Text>
              </PressableScale>
            )}
          </View>
        </Animated.View>
      ) : (
        <Animated.View
          key="manual-setup"
          entering={FadeInRight.duration(220)}
          exiting={FadeOutLeft.duration(150)}
          layout={LinearTransition.springify().damping(22).stiffness(280)}
          style={styles.subPageWrap}
        >
          <View style={styles.subPageTop}>
            {renderMethodHeader('direct')}

            <DirectServerForm
              initialName={resetForm ? '' : (activeSaved?.name ?? '')}
              initialUrl={resetForm ? '' : gatewayUrl}
              initialToken={resetForm ? '' : sessionToken}
              initialServerPublicKey={resetForm ? '' : serverPublicKey}
              profile={profile}
              colors={colors}
              isVerifying={isVerifying}
              connError={connError}
              onError={setConnError}
              onShareCommand={(cmd) => {
                void handleShareCommand(cmd)
              }}
              onConnect={async (
                targetUrl,
                targetToken,
                targetProfile,
                targetName,
                pairing,
              ) => {
                await connectAfterVerification(
                  targetUrl,
                  targetToken,
                  targetProfile,
                  targetName,
                  pairing,
                )
              }}
            />
          </View>
        </Animated.View>
      )}
    </View>
  )

  if (!fullScreen) {
    return body
  }

  if (connMethod !== 'direct') {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        {body}
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      behavior="padding"
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      <ScrollView
        contentContainerStyle={{ flexGrow: 1 }}
        bounces={false}
        overScrollMode="never"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {body}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

function createStyles(colors: ThemePalette) {
  return StyleSheet.create({
    container: {
      flex: 1,
      paddingTop: 4,
      gap: 18,
    },
    welcomeTopBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      minHeight: 40,
      zIndex: 30,
    },
    welcomeCenterHero: {
      alignItems: 'center',
      width: '100%',
      gap: 8,
    },
    appIcon: {
      width: 76,
      height: 76,
      borderRadius: 18,
      marginBottom: 12,
    },
    welcomeTitle: {
      fontSize: 28,
      fontWeight: '700',
      letterSpacing: -0.7,
      color: colors.textPrimary,
      textAlign: 'center',
    },
    welcomeSubtitle: {
      ...typography.body,
      fontSize: 15,
      lineHeight: 22,
      color: colors.textSecondary,
      textAlign: 'center',
      maxWidth: 270,
    },
    higInsetGroupCard: {
      marginTop: 22,
      width: '100%',
      backgroundColor: colors.surfaceElevated,
      borderRadius: 14,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    higActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 13,
      paddingHorizontal: 15,
      paddingVertical: 14,
    },
    higActionRowPressed: {
      backgroundColor: colors.surface,
    },
    higInsetDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginLeft: 62,
    },
    higRowTextCol: {
      flex: 1,
      gap: 2,
    },
    higRowTitle: {
      ...typography.bodyMedium,
      fontSize: 15.5,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    higRowSubtitle: {
      ...typography.caption,
      fontSize: 12.5,
      color: colors.textSecondary,
    },
    primaryActionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: colors.textPrimary,
      borderRadius: 14,
      borderCurve: 'continuous',
      height: 50,
    },
    primaryActionBtnText: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      letterSpacing: -0.2,
      color: colors.background,
    },
    secondaryActionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: colors.surfaceElevated,
      borderRadius: 14,
      borderCurve: 'continuous',
      height: 50,
    },
    secondaryActionBtnText: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '500',
      letterSpacing: -0.2,
      color: colors.textPrimary,
    },
    subPageWrap: {
      flex: 1,
      justifyContent: 'space-between',
      gap: 20,
    },
    subPageTop: {
      gap: 16,
    },
    iosNavBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: 44,
    },
    iosBackBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
      minWidth: 64,
      marginLeft: -6,
    },
    iosBackBtnText: {
      ...typography.body,
      fontSize: 16,
      color: colors.textPrimary,
    },
    iosNavTitle: {
      ...typography.bodyMedium,
      fontSize: 16,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    inlineSegmentedRow: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceElevated,
      borderRadius: 9,
      borderCurve: 'continuous',
      padding: 2,
      gap: 2,
    },
    inlineSegmentTab: {
      flex: 1,
      paddingVertical: 7,
      borderRadius: 7,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
    },
    inlineSegmentTabActive: {
      backgroundColor: colors.textPrimary,
    },
    inlineSegmentText: {
      ...typography.caption,
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.textSecondary,
    },
    inlineSegmentTextActive: {
      color: colors.background,
    },
    stepContentBlock: {
      gap: 18,
      paddingTop: 4,
    },
    stepHeader: {
      gap: 6,
    },
    stepMainTitle: {
      fontSize: 24,
      fontWeight: '700',
      letterSpacing: -0.6,
      color: colors.textPrimary,
    },
    stepDesc: {
      ...typography.body,
      fontSize: 15,
      lineHeight: 21,
      color: colors.textSecondary,
    },
    scannerSurface: {
      height: 300,
      borderRadius: 24,
      borderCurve: 'continuous',
      overflow: 'hidden',
      backgroundColor: THEME_PALETTES.dark.background,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    reticleBox: {
      width: 176,
      height: 176,
      position: 'relative',
    },
    corner: {
      position: 'absolute',
      width: 28,
      height: 28,
      borderColor: THEME_PALETTES.dark.textPrimary,
    },
    cornerTL: {
      top: 0,
      left: 0,
      borderTopWidth: 3.5,
      borderLeftWidth: 3.5,
      borderTopLeftRadius: 14,
    },
    cornerTR: {
      top: 0,
      right: 0,
      borderTopWidth: 3.5,
      borderRightWidth: 3.5,
      borderTopRightRadius: 14,
    },
    cornerBL: {
      bottom: 0,
      left: 0,
      borderBottomWidth: 3.5,
      borderLeftWidth: 3.5,
      borderBottomLeftRadius: 14,
    },
    cornerBR: {
      bottom: 0,
      right: 0,
      borderBottomWidth: 3.5,
      borderRightWidth: 3.5,
      borderBottomRightRadius: 14,
    },
    scannerBottomPill: {
      position: 'absolute',
      bottom: 16,
      backgroundColor: overlays.cameraPill,
      paddingHorizontal: 14,
      paddingVertical: 7,
      borderRadius: 999,
      borderCurve: 'continuous',
    },
    scannerBottomPillText: {
      ...typography.caption,
      fontSize: 12.5,
      fontWeight: '500',
      color: THEME_PALETTES.dark.textPrimary,
    },
    iosErrorBox: {
      backgroundColor: colors.dangerMuted,
      borderRadius: 12,
      borderCurve: 'continuous',
      paddingHorizontal: 14,
      paddingVertical: 11,
    },
    errorLabel: {
      ...typography.caption,
      fontSize: 13,
      lineHeight: 18,
      color: colors.danger,
    },
    bottomFooter: {
      paddingTop: 8,
    },
    iosFormGroup: {
      gap: 6,
    },
    iosGroupHeader: {
      ...typography.caption,
      fontSize: 12,
      fontWeight: '400',
      color: colors.textSecondary,
      paddingHorizontal: 14,
    },
    iosInsetTable: {
      backgroundColor: colors.surfaceElevated,
      borderRadius: 12,
      borderCurve: 'continuous',
      overflow: 'hidden',
    },
    iosInfoRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 11,
      minHeight: 44,
      paddingHorizontal: 15,
      paddingVertical: 10,
    },
    iosInfoRowText: {
      ...typography.caption,
      flex: 1,
      fontSize: 13.5,
      color: colors.textSecondary,
    },
    iosTableRowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    btnPressed: {
      opacity: 0.78,
    },
  })
}
