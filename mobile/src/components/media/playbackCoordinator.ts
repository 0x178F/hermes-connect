/**
 * Single-active-player coordinator: iOS caps concurrent native AVPlayer
 * instances per process, so only one active media card mounts a native player
 * at a time and activating another releases the previous one.
 */
interface PlaybackCoordinator {
  getActiveId: () => string | null
  setActiveId: (id: string | null) => void
  releaseIfActive: (id: string) => void
  subscribe: (listener: () => void) => () => void
  reset: () => void
}

function createPlaybackCoordinator(): PlaybackCoordinator {
  let activeId: string | null = null
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of listeners) {
      listener()
    }
  }

  return {
    getActiveId: () => activeId,
    setActiveId: (id: string | null) => {
      if (activeId === id) return
      activeId = id
      notify()
    },
    releaseIfActive: (id: string) => {
      if (activeId !== id) return
      activeId = null
      notify()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    reset: () => {
      activeId = null
      listeners.clear()
    },
  }
}

/** Shared across AudioPlayer and VideoPreviewCard so audio and video never overlap. */
export const mediaPlaybackCoordinator = createPlaybackCoordinator()
