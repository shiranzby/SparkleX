import '@testing-library/jest-dom'

if (typeof window !== 'undefined' && !window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    })
  })
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

if (typeof globalThis.FontFace === 'undefined') {
  globalThis.FontFace = class MockFontFace {
    family: string
    source: string
    status = 'loaded'
    constructor(family: string, source: string) {
      this.family = family
      this.source = source
    }
    async load() {
      return this
    }
  } as unknown as typeof FontFace
}

if (typeof document !== 'undefined' && !('fonts' in document)) {
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: {
      add: () => {},
      delete: () => {},
      clear: () => {}
    }
  })
}
