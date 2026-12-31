import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  CaptureFrame,
  EngineStatus,
  LiveConfigPatch,
  LivePillLayoutMsg,
  LivePointerBeginMsg,
  LiveRenderUpdate,
  LiveSessionState,
  LiveStartPayload,
  LocalModelState,
  ModelInfo,
  OpenAISource,
  PinPayload,
  ProviderId,
  QuickBoxMsg,
  QuickLayoutMsg,
  QuickOpenMsg,
  QuickShowMsg,
  Rect,
  ReplyEvent,
  ReplyStartMsg,
  Settings,
  SettingsPatch,
  TranslateEvent,
  TranslateRequestMsg,
  UpdateState
} from '../shared/types'

function on<T>(channel: string, cb: (data: T) => void) {
  const fn = (_e: IpcRendererEvent, data: T) => cb(data)
  ipcRenderer.on(channel, fn)
  return () => {
    ipcRenderer.removeListener(channel, fn)
  }
}

function bufferedChannel<T>(channel: string, resetChannels: string[]) {
  let hasPending = false
  let pending: T | undefined
  const listeners = new Set<(data: T) => void>()
  ipcRenderer.on(channel, (_e: IpcRendererEvent, data: T) => {
    if (listeners.size === 0) {
      hasPending = true
      pending = data
      return
    }
    for (const cb of [...listeners]) cb(data)
  })
  for (const resetChannel of resetChannels) {
    ipcRenderer.on(resetChannel, () => {
      hasPending = false
      pending = undefined
    })
  }
  return (cb: (data: T) => void) => {
    listeners.add(cb)
    if (hasPending) {
      const data = pending as T
      hasPending = false
      pending = undefined
      queueMicrotask(() => {
        if (listeners.has(cb)) cb(data)
      })
    }
    return () => {
      listeners.delete(cb)
    }
  }
}

const onBufferedFrame = bufferedChannel<CaptureFrame>('overlay:frame', ['overlay:reset', 'overlay:quick'])
const onBufferedShown = bufferedChannel<void>('overlay:shown', ['overlay:reset', 'overlay:quick'])
const onBufferedQuickShow = bufferedChannel<QuickShowMsg>('quick:show', ['quick:reset'])
const onBufferedLiveState = bufferedChannel<LiveSessionState>('live:state', ['live:reset'])
const onBufferedLiveRender = bufferedChannel<LiveRenderUpdate>('live:render', ['live:reset'])

const api = {
  // 界面语言：加载时同步取（首帧就是对的语言），之后变化由主进程推送
  uiLang: (): string => ipcRenderer.sendSync('ui:lang'),
  onUiLang: (cb: (lang: string) => void) => on('ui:lang', cb),

  // 遮罩
  onFrame: (cb: (f: CaptureFrame) => void) => onBufferedFrame(cb),
  onShown: (cb: () => void) => onBufferedShown(() => cb()),
  onSpaceHold: (cb: (point: { x: number; y: number }) => void) => on('overlay:space-hold', cb),
  setSpaceEditing: (editing: boolean) => ipcRenderer.send('overlay:space-editing', editing),
  onPassing: (cb: (rect: Rect | null) => void) => on('overlay:passing', cb),
  onReset: (cb: () => void) => on('overlay:reset', cb),
  /** 连按两次快捷键：进入输入翻译（附带当前鼠标位置与工作区） */
  onQuick: (cb: (msg: QuickOpenMsg) => void) => on('overlay:quick', cb),
  frameReady: () => ipcRenderer.send('overlay:frame-ready'),
  overlayReady: () => ipcRenderer.send('overlay:ready'),
  visible: () => ipcRenderer.send('overlay:visible'),
  focusOverlay: () => ipcRenderer.send('overlay:focus'),
  /** 按住空格：遮罩暂时透明、鼠标穿透，松开后重新截图（只在空格按着时生效） */
  passthrough: (rect: Rect) => ipcRenderer.send('overlay:passthrough', rect),
  close: () => ipcRenderer.send('overlay:close'),

  // 独立快速输入悬浮窗（不铺全屏，窗口外画面变化与鼠标操作完全直达原软件）
  onQuickShow: (cb: (msg: QuickShowMsg) => void) => onBufferedQuickShow(cb),
  onQuickBox: (cb: (box: QuickBoxMsg) => void) => on('quick:box', cb),
  onQuickFocus: (cb: () => void) => on('quick:focus', cb),
  onQuickReset: (cb: () => void) => on('quick:reset', cb),
  quickLoaded: () => ipcRenderer.send('quick:loaded'),
  quickReady: () => ipcRenderer.send('quick:ready'),
  quickLayout: (msg: QuickLayoutMsg) => ipcRenderer.send('quick:layout', msg),
  quickDrag: (on: boolean) => ipcRenderer.send('quick:drag', on),
  quickClose: () => ipcRenderer.send('quick:close'),

  // 实时区域动态翻译（双窗：LiveViewWin 渲染层 + LivePillWin 迷你小锁胶囊层）
  liveStart: (payload: LiveStartPayload) => ipcRenderer.send('live:start', payload),
  liveReady: () => ipcRenderer.send('live:ready'),
  livePatch: (patch: LiveConfigPatch) => ipcRenderer.send('live:patch', patch),
  livePillLayout: (msg: LivePillLayoutMsg) => ipcRenderer.send('live:pill-layout', msg),
  livePillHover: (hovered: boolean) => ipcRenderer.send('live:pill-hover', hovered),
  liveSubtitleHeight: (height: number) => ipcRenderer.send('live:subtitle-height', height),
  livePointerBegin: (msg: LivePointerBeginMsg) => ipcRenderer.send('live:pointer-begin', msg),
  livePointerEnd: () => ipcRenderer.send('live:pointer-end'),
  liveClose: () => ipcRenderer.send('live:close'),
  onLiveState: (cb: (state: LiveSessionState) => void) => onBufferedLiveState(cb),
  onLiveRender: (cb: (update: LiveRenderUpdate) => void) => onBufferedLiveRender(cb),
  onLiveReset: (cb: () => void) => on('live:reset', cb),

  // 翻译
  translate: (msg: TranslateRequestMsg) => ipcRenderer.send('translate:start', msg),
  cancel: () => ipcRenderer.send('translate:cancel'),
  onTranslate: (cb: (d: { requestId: number; event: TranslateEvent }) => void) => on('translate:event', cb),

  // 回复助手
  replyStart: (msg: ReplyStartMsg) => ipcRenderer.send('reply:start', msg),
  replyCancel: () => ipcRenderer.send('reply:cancel'),
  onReply: (cb: (d: { requestId: number; event: ReplyEvent }) => void) => on('reply:event', cb),

  // 输出
  copyText: (text: string) => ipcRenderer.send('clipboard:text', text),
  copyImage: (rect: Rect): Promise<boolean> => ipcRenderer.invoke('image:copy', rect),
  /** 选区原图（rect 是截图里的物理像素），不含译文 */
  copyRaw: (rect: Rect): Promise<boolean> => ipcRenderer.invoke('image:copy-raw', rect),
  saveImage: (rect: Rect): Promise<boolean> => ipcRenderer.invoke('image:save', rect),
  pin: (p: PinPayload) => ipcRenderer.send('pin:create', p),

  // 钉图
  onPinData: (cb: (p: PinPayload) => void) => on('pin:data', cb),
  pinReady: () => ipcRenderer.send('pin:ready'),
  pinClose: () => ipcRenderer.send('pin:close'),
  pinDrag: (on: boolean) => ipcRenderer.send('pin:drag', on),
  pinZoom: (factor: number) => ipcRenderer.send('pin:zoom', factor),
  pinCompact: (on: boolean) => ipcRenderer.send('pin:compact', on),
  pinTop: (on: boolean) => ipcRenderer.send('pin:top', on),

  // 设置
  getSettings: (): Promise<Settings> => ipcRenderer.invoke('settings:get'),
  setSettings: (patch: SettingsPatch): Promise<Settings> => ipcRenderer.invoke('settings:set', patch),
  onSettings: (cb: (s: Settings) => void) => on('settings:changed', cb),
  openSettings: () => ipcRenderer.send('settings:open'),
  openOfflineSurvey: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('survey:offline'),
  engineStatus: (): Promise<EngineStatus> => ipcRenderer.invoke('engine:status'),
  localState: (): Promise<LocalModelState> => ipcRenderer.invoke('local:state'),
  onLocalState: (cb: (s: LocalModelState) => void) => on('local:state', cb),
  localDownload: (autoEnable = true): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke('local:download', autoEnable),
  localCancel: () => ipcRenderer.send('local:cancel'),
  localUnload: (): Promise<LocalModelState> => ipcRenderer.invoke('local:unload'),
  localDelete: (): Promise<LocalModelState> => ipcRenderer.invoke('local:delete'),
  localImport: (): Promise<{ ok: boolean; canceled?: boolean; message?: string }> => ipcRenderer.invoke('local:import'),
  macSettingsStatus: (): Promise<{ screen: boolean; input: boolean; launchAtLogin: boolean } | null> => ipcRenderer.invoke('mac:settings-status'),
  openMacSettings: (pane: 'screen' | 'input' | 'login' | 'keyboard'): Promise<void> => ipcRenderer.invoke('mac:open-settings', pane),
  resetMacPermission: (kind: 'screen' | 'input'): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('mac:reset-permission', kind),
  testEngine: (): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('engine:test'),
  openaiSources: (): Promise<OpenAISource[]> => ipcRenderer.invoke('openai:sources'),
  openaiImport: (id: string): Promise<Settings> => ipcRenderer.invoke('openai:import', id),
  listModels: (provider?: ProviderId): Promise<{ ok: boolean; models: ModelInfo[]; message?: string }> => ipcRenderer.invoke('models:list', provider),
  openExternal: (url: string) => ipcRenderer.send('shell:open', url),
  detectKey: (key: string): Promise<{ provider: ProviderId; by: 'format' | 'probe' } | { provider: null; tried: ProviderId[] }> =>
    ipcRenderer.invoke('key:detect', key),
  chatgptSignIn: (): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke('chatgpt:signin'),
  chatgptCancel: () => ipcRenderer.send('chatgpt:cancel'),
  chatgptSignOut: (): Promise<Settings> => ipcRenderer.invoke('chatgpt:signout'),

  // 更新
  updateState: (): Promise<UpdateState> => ipcRenderer.invoke('update:state'),
  updateCheck: (): Promise<UpdateState> => ipcRenderer.invoke('update:check'),
  updateInstall: () => ipcRenderer.send('update:install'),
  onUpdate: (cb: (s: UpdateState) => void) => on('update:state', cb),
  setHotkey: (hotkey: string): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke('hotkey:set', hotkey),
  suspendHotkey: (on: boolean) => ipcRenderer.invoke('hotkey:suspend', on),
  onHotkeyRecorded: (cb: (hotkey: string) => void) => on('hotkey:recorded', cb),
  appInfo: (): Promise<{ version: string }> => ipcRenderer.invoke('app:info'),
  ocrInfo: (): Promise<string> => ipcRenderer.invoke('ocr:info'),
  startCapture: () => ipcRenderer.send('capture:start')
}

export type LensApi = typeof api

contextBridge.exposeInMainWorld('lens', api)
