// Test double for react-native AppState with live subscribe/transition/remove.

export type AppStateStatus = 'active' | 'background' | 'inactive' | (string & {})

export interface AppStateSubscription {
  remove(): void
}

export type AppStateChangeHandler = (state: AppStateStatus) => void

export class AppStateFake {
  currentState: AppStateStatus = 'active'
  private listeners = new Map<string, Set<AppStateChangeHandler>>()

  addEventListener(type: string, handler: AppStateChangeHandler): AppStateSubscription {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(handler)
    return {
      remove: () => {
        set?.delete(handler)
      },
    }
  }

  transition(next: AppStateStatus): void {
    this.currentState = next
    for (const handler of [...(this.listeners.get('change') ?? [])]) {
      handler(next)
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

export function createAppStateFake(): AppStateFake {
  return new AppStateFake()
}
