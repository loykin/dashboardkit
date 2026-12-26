// Browser globals for tests that render React. Import before React.
import { JSDOM } from 'jsdom'

const { window } = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
const globals = globalThis as Record<string, unknown>
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'SVGElement', 'MouseEvent', 'getComputedStyle']) {
  globals[key] ??= key === 'window' ? window : (window as unknown as Record<string, unknown>)[key]
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globals['ResizeObserver'] = ResizeObserverStub

type Entry = { isIntersecting: boolean }
const observers = new Map<Element, (entries: Entry[]) => void>()

class IntersectionObserverStub {
  private readonly callback: (entries: Entry[]) => void
  private readonly targets: Element[] = []
  constructor(callback: (entries: Entry[]) => void) {
    this.callback = callback
  }
  observe(el: Element) {
    this.targets.push(el)
    observers.set(el, this.callback)
  }
  disconnect() {
    for (const el of this.targets) observers.delete(el)
  }
}
globals['IntersectionObserver'] = IntersectionObserverStub

/** Moves an observed element into or out of the viewport. */
export function setVisible(el: Element, isIntersecting: boolean): void {
  observers.get(el)?.([{ isIntersecting }])
}
