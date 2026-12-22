(() => {
  try {
    const storedTheme =
      localStorage.getItem('prismline-theme') ?? localStorage.getItem('sparklex-theme')
    const mode =
      storedTheme === 'light' || storedTheme === 'dark'
        ? storedTheme
        : matchMedia('(prefers-color-scheme:dark)').matches
          ? 'dark'
          : 'light'
    const el = document.documentElement
    el.dataset.skin = 'sparkle'
    el.dataset.mode = mode
    el.dataset.theme = mode
    el.style.colorScheme = mode
    el.classList.toggle('dark', mode === 'dark')
  } catch (_) {}
})()
