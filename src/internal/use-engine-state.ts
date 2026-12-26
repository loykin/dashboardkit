import { useSyncExternalStore } from 'react'
import type { CoreEngineAPI } from '../schema'
import { getStore } from './store-access'
import type { EngineStore } from './store-access'

// Every hook reads engine state through here. `select` must return a value that
// keeps its identity until the state changes.
export function useEngineState<T>(engine: CoreEngineAPI, select: (state: EngineStore) => T): T {
  const store = getStore(engine)
  const read = () => select(store.getState())
  return useSyncExternalStore(store.subscribe, read, read)
}
