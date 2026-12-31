import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { DEFAULT_SETTINGS, type LocalModelState, type Settings as S, type SettingsPatch } from '../src/shared/types'
import { acceleratorLabel } from '../src/shared/hotkeys'

export async function checkSettingsHotkey(platform: 'Win32' | 'MacIntel') {
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true })
  let saved: S = structuredClone(DEFAULT_SETTINGS)
  saved.hotkey = platform === 'MacIntel' ? 'Alt+Space' : 'Super+Space'
  let localSt: LocalModelState = {
    engineReady: true,
    ready: false,
    loaded: false,
    totalBytes: 1348432160,
    downloadedBytes: 0,
    percent: 0,
    speedBytesPerSec: 0,
    phase: 'idle'
  }
  const listeners = new Set<(s: S) => void>()
  const localListeners = new Set<(s: LocalModelState) => void>()
  const off = () => () => {}
  let rejectNext = false
  let downloadCalls = 0
  let deleteCalls = 0
  let updateOpens = 0
  const resetCalls: Array<'screen' | 'input'> = []
  const emitSettings = () => { for (const cb of listeners) cb(saved) }
  const emitLocal = () => { for (const cb of localListeners) cb(localSt) }
  Object.assign(window, { lens: {
    uiLang: () => 'zh-Hans', onUiLang: off,
    getSettings: async () => saved,
    setSettings: async (patch: SettingsPatch) => {
      saved = {
        ...saved,
        ...patch,
        providers: patch.providers
          ? Object.fromEntries(Object.entries(saved.providers).map(([k, v]) => [k, { ...v, ...(patch.providers as Record<string, object>)[k] }])) as S['providers']
          : saved.providers
      }
      emitSettings()
      return saved
    },
    onSettings: (cb: (s: S) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
    appInfo: async () => ({ version: 'test' }), updateState: async () => ({ state: 'ready', version: '1.4.8', next: '1.4.9', manualInstall: platform === 'MacIntel' }), onUpdate: off,
    updateInstall: () => { updateOpens++ },
    engineStatus: async () => ({
      provider: saved.provider,
      ok: saved.localTranslate ? localSt.ready : true,
      local: saved.localTranslate,
      detail: saved.localTranslate ? '本地离线 · Hy-MT3-1.8B' : 'Ready'
    }),
    localState: async () => localSt,
    onLocalState: (cb: (s: LocalModelState) => void) => { localListeners.add(cb); return () => localListeners.delete(cb) },
    localDownload: async (autoEnable = true) => {
      downloadCalls++
      localSt = { ...localSt, ready: true, downloadedBytes: localSt.totalBytes, percent: 100, phase: 'idle' }
      emitLocal()
      if (autoEnable) {
        saved = { ...saved, localTranslate: true }
        emitSettings()
      }
      return { ok: true }
    },
    localCancel: () => {},
    localUnload: async () => { localSt = { ...localSt, loaded: false }; emitLocal(); return localSt },
    localDelete: async () => {
      deleteCalls++
      localSt = { ...localSt, ready: false, loaded: false, downloadedBytes: 0, percent: 0, phase: 'idle' }
      saved = { ...saved, localTranslate: false, localModelPath: '' }
      emitLocal()
      emitSettings()
      return localSt
    },
    localImport: async () => ({ ok: false, canceled: true }),
    openaiSources: async () => [],
    listModels: async () => ({ ok: true, models: [] }),
    testEngine: async () => ({ ok: true, message: 'OK' }),
    ocrInfo: async () => 'CPU',
    suspendHotkey: async () => {}, onHotkeyRecorded: off,
    macSettingsStatus: async () => platform === 'MacIntel' ? ({ screen: false, input: true, launchAtLogin: false }) : null,
    openMacSettings: async () => {},
    resetMacPermission: async (kind: 'screen' | 'input') => { resetCalls.push(kind); return { ok: true } },
    setHotkey: async (hotkey: string) => {
      if (rejectNext) return { ok: false, message: 'hotkey.taken' }
      saved = { ...saved, hotkey }
      emitSettings()
      return { ok: true }
    }
  } })
  const { Settings } = await import('../src/renderer/src/settings/Settings')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))
  const wait = async (f: () => boolean) => {
    for (let n = 0; n < 100; n++) { if (f()) return; await pause() }
    throw new Error(`Settings check timed out: ${host.textContent?.slice(0, 300)}`)
  }
  const keys = () => [...host.querySelectorAll('.hero-keys .keycap')].map((n) => n.textContent).join(' + ')
  const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message) }
  const click = (selector: string) => { const el = host.querySelector<HTMLButtonElement>(selector); assert(el, selector); el!.click() }
  try {
    flushSync(() => root.render(<Settings />))
    await wait(() => !!host.querySelector('.hero-keys'))
    const label = (acc: string) => acceleratorLabel(acc, platform === 'MacIntel' ? 'darwin' : 'win32', 'zh-Hans')
    assert(keys() === label(saved.hotkey), 'home must show saved default')
    assert(host.querySelectorAll('.nav-item').length === 5, 'sidebar must keep exact 5 tabs without separate local model tab')
    assert(!host.querySelector('.offline-survey'), 'offline survey must be removed from home')
    assert(host.querySelector('.local-card')?.textContent?.includes('开启本地翻译'), 'home must render local translation card')

    // Home Tile 1 is Region Translation and jumps straight to TranslatePage live pre-config section
    const firstTile = host.querySelector('.tiles .tile')
    assert(firstTile?.getAttribute('data-tile') === 'live', 'first home tile must be Region Translation')
    assert(firstTile?.textContent?.includes('区域翻译') && firstTile?.textContent?.includes('悬浮字幕'), 'first tile must display Region Translation and default live mode')
    click('[data-tile="live"]')
    await wait(() => !!host.querySelector('#live-settings-section'))
    assert(host.querySelector('.live-intro-card')?.textContent?.includes('区域翻译（实时动态字幕）'), 'translate page must render Region Live Translation guide card')
    const liveModeCards = host.querySelectorAll<HTMLButtonElement>('#live-settings-section .mode-card')
    assert(liveModeCards.length === 2, 'live settings must expose detached and overlay mode cards')
    liveModeCards[1].click()
    await wait(() => saved.liveMode === 'overlay')
    const liveSwitches = host.querySelectorAll<HTMLButtonElement>('#live-settings-section [role="switch"]')
    assert(liveSwitches.length === 2, 'live settings must expose bilingual and slow-typing switches')
    liveSwitches[0].click()
    await wait(() => saved.liveBilingual === true)
    liveSwitches[1].click()
    await wait(() => saved.liveSlowTyping === true)
    const stepBtns = host.querySelectorAll<HTMLButtonElement>('#live-settings-section .font-step-btn')
    stepBtns[1].click()
    await wait(() => saved.liveFontSize === 22)
    click('[data-page="home"]')
    await wait(() => !!host.querySelector('[data-tile="live"]'))
    assert(host.querySelector('[data-tile="live"]')?.textContent?.includes('原位覆盖'), 'home tile must reflect updated default live mode')

    // Resource & footprint Tips popover
    click('.local-tip-btn')
    await wait(() => !!host.querySelector('.local-tip-pop'))
    const tipText = host.querySelector('.local-tip-pop')?.textContent ?? ''
    assert(tipText.includes('1.26 GB') && tipText.includes('1.4–1.6 GB') && tipText.includes('0 MB'), 'tips must explain extra download and VRAM/RAM footprint')
    click('.local-tip-btn')

    // Toggling local translation downloads model and switches Home tiles to local offline mode
    click('.local-card .toggle')
    await wait(() => saved.localTranslate && !!host.querySelector('.local-card.on'))
    assert(downloadCalls === 1, 'toggling on when unready must trigger localDownload')
    assert(host.querySelector('.tiles')?.textContent?.includes('本地离线') && host.querySelector('.tiles')?.textContent?.includes('Hy-MT3-1.8B'), 'home tiles reflect active local model')

    // ServicePage also exposes the same local translation card & delete action
    click('[data-page="engine"]')
    await wait(() => !!host.querySelector('.local-card.on'))
    click('.local-card .link.danger')
    await wait(() => !saved.localTranslate && !host.querySelector('.local-card.on'))
    assert(deleteCalls === 1, 'delete action removes local model and disables local mode')

    click('[data-page="general"]')
    await wait(() => !!host.querySelector('.hotkey'))
    assert(!host.querySelector('.offline-survey'), 'offline survey must be absent from general page')
    if (platform === 'MacIntel') {
      await wait(() => [...host.querySelectorAll('button')].some((b) => b.textContent?.includes('重置权限')))
      const resetBtns = [...host.querySelectorAll('button')].filter((b) => b.textContent?.includes('重置权限'))
      assert(resetBtns.length === 1, 'only inactive macOS permission should render a Reset button')
      resetBtns[0].click()
      await wait(() => resetCalls.length === 1 && !!host.textContent?.includes('已重置旧的录屏与系统录音记录'))
      assert(resetCalls[0] === 'screen', 'reset button must reset screen recording permission')
    }
    click('.hotkey')
    await wait(() => !!host.querySelector('.hotkey.rec'))
    await pause()
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyK', key: 'K', ctrlKey: true, shiftKey: true, bubbles: true }))
    await wait(() => saved.hotkey === 'Ctrl+Shift+K' && !host.querySelector('.hotkey.rec'))
    click('[data-page="home"]')
    await wait(() => !!host.querySelector('.hero-keys'))
    assert(keys() === label('Ctrl+Shift+K'), 'home did not update after saving custom shortcut')
    rejectNext = true
    click('[data-page="general"]')
    await wait(() => !!host.querySelector('.hotkey'))
    click('.hotkey')
    await wait(() => !!host.querySelector('.hotkey.rec'))
    await pause()
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', key: 'J', ctrlKey: true, bubbles: true }))
    await wait(() => !!host.querySelector('.hk-hint.err'))
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    click('[data-page="home"]')
    await wait(() => !!host.querySelector('.hero-keys'))
    assert(keys() === label('Ctrl+Shift+K'), 'failed shortcut must not change the home hint')
    click('[data-page="about"]')
    await wait(() => !!host.querySelector('.update-card.ready button'))
    const button = host.querySelector('.update-card.ready button')!
    assert(button.textContent?.includes(platform === 'MacIntel' ? '查看更新包' : '重启'), 'update action must match install mode')
    assert(!host.textContent?.includes('Mac 预览版'), 'packaged Mac is not unconditionally labeled a preview')
    if (platform === 'MacIntel') assert(host.querySelector('.update-card')?.textContent?.includes('Finder'), 'Mac must explain the installation step')
    click('.update-card.ready button')
    assert(updateOpens === 1, 'update action must reach the main process')
    return `${platform}: shortcut synchronization, local translation card/tips, and update install mode`
  } finally { root.unmount(); host.remove() }
}

Object.assign(window, { checkSettingsHotkey })

