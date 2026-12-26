import { parseRefreshInterval } from '../query/refresh-interval'
import type { CoreEngineAPI } from '../schema'

export interface AutoRefreshAddon {
  start(): void
  stop(): void
  isRunning(): boolean
}

export function createAutoRefreshAddon(engine: CoreEngineAPI): AutoRefreshAddon {
  let timer: ReturnType<typeof setTimeout> | null = null
  let running = false
  let scheduledInterval: number | null = null

  function clearTimer(): void {
    if (timer) clearTimeout(timer)
    timer = null
  }

  function schedule(): void {
    clearTimer()
    if (!running) return

    scheduledInterval = parseRefreshInterval(engine.getRefresh())
    if (scheduledInterval === null) return

    timer = setTimeout(() => {
      timer = null
      void Promise.resolve(engine.refreshAll()).finally(schedule)
    }, scheduledInterval)
  }

  engine.subscribe((event) => {
    // load() sets the interval without a refresh-changed event
    if (event.type !== 'refresh-changed' && event.type !== 'config-changed') return
    if (parseRefreshInterval(engine.getRefresh()) !== scheduledInterval) schedule()
  })

  return {
    start() {
      if (running) return
      running = true
      schedule()
    },

    stop() {
      running = false
      scheduledInterval = null
      clearTimer()
    },

    isRunning() {
      return running && timer !== null
    },
  }
}
