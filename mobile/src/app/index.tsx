
import { usePathname } from 'expo-router'

import { ChatScreen } from '@/components/chat/ChatScreen'
import { ConnectionSetupView } from '@/components/connection/ConnectionSetupView'
import { useSettingsStore } from '@/store/useSettingsStore'

export default function IndexRoute() {
  const pathname = usePathname()
  const hydrated = useSettingsStore((s) => s.hydrated)
  const gatewayUrl = useSettingsStore((s) => s.gatewayUrl) ?? ''

  if (!hydrated) {
    return null
  }

  if (!gatewayUrl.trim()) {
    return <ConnectionSetupView fullScreen />
  }

  return <ChatScreen isFocused={pathname === '/'} />
}
