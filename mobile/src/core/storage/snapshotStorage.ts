import { createJSONStorage, type PersistStorage } from 'zustand/middleware'
import { shallow } from 'zustand/vanilla/shallow'
import { zustandMMKVStorage } from './mmkvStorage'

// One adapter per snapshot. Compare before JSON.stringify and the native write.
export function createSnapshotStorage<T>(equal: (a: T, b: T) => boolean = shallow): PersistStorage<T> {
  const storage = createJSONStorage<T>(() => zustandMMKVStorage)!
  let written: { state: T; version?: number } | undefined
  return {
    getItem: (name) => {
      written = undefined
      return storage.getItem(name)
    },
    setItem: (name, value) => {
      if (written && written.version === value.version && equal(written.state, value.state)) return
      const result = storage.setItem(name, value)
      written = value
      return result
    },
    removeItem: (name) => {
      written = undefined
      return storage.removeItem(name)
    },
  }
}
