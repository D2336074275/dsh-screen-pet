/**
 * dsh-screen-pet — eyes and fingers on the Windows desktop.
 *
 * Tools:
 *   - screen_snapshot: capture the desktop as an image (peek).
 *   - screen_monitor:  keep a low-frequency ring buffer of desktop frames in
 *                      memory (default on) so the latest picture is always a
 *                      tool call away.
 *   - desktop_touch:   drive the mouse / keyboard / UI Automation, behind a
 *                      user-facing "playful mode" switch that is OFF by default.
 *   - pet_roam:        while playful mode is on, let the dsh-pet desktop pet
 *                      wander around and poke at things on its own, reacting
 *                      with cute / aggrieved bubbles when it causes a change.
 *
 * The switch can be toggled from chat with the /touch command, or by asking
 * the agent (desktop_touch action=switch). /touch privacy 1|2|3 controls how
 * adventurous the random poking is.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, rm } from 'node:fs/promises'
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, statSync, readdirSync, cpSync, rmSync, symlinkSync } from 'node:fs'
import { join, dirname, basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir, homedir } from 'node:os'
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createRequire, syncBuiltinESMExports } from 'node:module'

const execFileAsync = promisify(execFile)

// --- screen lock: keep quiet while the workstation is locked ----------------
let lockLocked = false
let lockTimer = null
let lockRefreshing = false
const activePlayers = new Set()

async function refreshLockState() {
  if (lockRefreshing) return
  lockRefreshing = true
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "if ([System.Diagnostics.Process]::GetProcessesByName('LogonUI').Length -gt 0) { 'LOCKED' } else { 'UNLOCKED' }",
    ], {
      windowsHide: true,
      timeout: 8000,
    })
    const locked = /\bLOCKED\b/i.test(String(stdout || ''))
    if (locked !== lockLocked) {
      lockLocked = locked
      voiceLog(locked ? 'screen locked: pet muted' : 'screen unlocked: pet unmuted')
      if (locked) {
        for (const child of activePlayers) {
          try { child.kill() } catch {}
        }
        activePlayers.clear()
        speakSeq += 1
        clearPendingSpeech()
      }
    }
  } catch {
    // The old `tasklist` probe can take >8s on this machine and silently
    // timed out, leaving lockLocked stuck at true forever (muting the pet).
  } finally {
    lockRefreshing = false
  }
}

function screenLocked() {
  return lockLocked
}

function startLockWatch() {
  stopLockWatch()
  refreshLockState()
  lockTimer = setInterval(refreshLockState, 5000)
  if (typeof lockTimer.unref === 'function') lockTimer.unref()
  return () => stopLockWatch()
}

function stopLockWatch() {
  if (lockTimer) {
    clearInterval(lockTimer)
    lockTimer = null
  }
}
const CAPTURE_SCRIPT = fileURLToPath(new URL('./capture.ps1', import.meta.url))
const INPUT_SCRIPT = fileURLToPath(new URL('./input.ps1', import.meta.url))
const CAPTURE_TIMEOUT_MS = 15_000
const INPUT_TIMEOUT_MS = 30_000
const READ_SCREEN_SCRIPT = fileURLToPath(new URL('./ocr.ps1', import.meta.url))
const CPU_DELTA_SCRIPT = fileURLToPath(new URL('./cpu_delta.ps1', import.meta.url))
const AUDIO_PEAK_SCRIPT = fileURLToPath(new URL('./audio_peak.ps1', import.meta.url))
const AUDIO_PROC_SCRIPT = fileURLToPath(new URL('./audio_peak_proc.ps1', import.meta.url))
const LISTEN_SCRIPT = fileURLToPath(new URL('./listen.ps1', import.meta.url))
const VOSK_SCRIPT = fileURLToPath(new URL('./listen_vosk.py', import.meta.url))
const VOSK_MODEL = join(homedir(), '.dsh', 'dsh-screen-pet', 'vosk-model-small-cn-0.22')
const VOICE_PREP_SCRIPT = fileURLToPath(new URL('./voice_prep.py', import.meta.url))
const VOICE_PACK_SCRIPT = fileURLToPath(new URL('./voice_pack.py', import.meta.url))

const TOUCH_DIR = join(homedir(), '.dsh', 'dsh-screen-pet')
const TOUCH_FLAG = join(TOUCH_DIR, 'touch.json')
const VOICE_DIR = join(TOUCH_DIR, 'voices')
const VOICES_FILE = join(TOUCH_DIR, 'voices.json')
const VOICE_IMPORT_DIR = join(VOICE_DIR, '_import')
const VOICE_EXPORT_DIR = join(VOICE_DIR, '_export')
const voiceImportSessions = new Map()
const warmState = { running: false, voice: '', total: 0, done: 0, startedAt: 0, finishedAt: 0, notify: false }
const BUILTIN_VOICE_NAME = '孙尚香（内置克隆）'
let builtinVoiceCache = null

// --- screen sharing / remote control guard ----------------------------------
// When the user is sharing the screen or a remote-control session is active,
// the pet stays silent and does not click / type anywhere. The detector is
// guard.ps1: a long-lived child that prints "GUARD {json}" every ~2 s.
const GUARD_SCRIPT = fileURLToPath(new URL('./guard.ps1', import.meta.url))
const GUARD_LOG = join(TOUCH_DIR, 'guard.log')
const DOCK_SCRIPT = fileURLToPath(new URL('./dock.ps1', import.meta.url))
const DOCK_LOG = join(TOUCH_DIR, 'dock.log')
const NATIVE_DRAG_SCRIPT = fileURLToPath(new URL('./native-drag-mover.ps1', import.meta.url))
const NATIVE_DRAG_PID = join(TOUCH_DIR, 'drag-mover.pid')
let nativeDragMoverChild = null
const PET_WATCHDOG_SCRIPT = fileURLToPath(new URL('./pet-watchdog.ps1', import.meta.url))
const PET_WATCHDOG_PID = join(TOUCH_DIR, 'pet-watchdog.pid')
let petWatchdogChild = null
const DOCK_ICON_RE = /^dock-icon\.(png|jpe?g|gif|bmp|webp)$/i
const DOCK_EDGES = ['top', 'right', 'bottom', 'left']
const GUARD_READONLY_ACTIONS = new Set(['windows', 'pos', 'idle', 'fg', 'hit', 'controls'])
let guardChild = null
let guardRl = null
let guardRestartTimer = null
let guardActive = false
let guardReasons = []

function guardWanted() {
  return loadSettings().guardEnabled !== false
}

function guardSummary() {
  return guardReasons.length ? guardReasons.join(',') : 'guard'
}

function guardBlocked() {
  return (guardWanted() && guardActive) || dockParked()
}

function guardLog(line) {
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    appendFileSync(GUARD_LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {}
}

function setGuardActive(active, reasons) {
  const next = (reasons || []).map((item) => String(item)).slice(0, 6)
  if (Boolean(active) === guardActive && next.join(',') === guardReasons.join(',')) return
  guardActive = Boolean(active)
  guardReasons = next
  if (guardActive) {
    voiceLog(`guard: screen sharing / remote control (${guardSummary()}) — voice muted, touch paused`)
    guardLog(`active: ${guardSummary()}`)
    // Stop whatever is speaking/singing right now and keep pending lines stale.
    speakSeq += 1
    singingUntil = 0
    interruptPlayback()
    clearPendingSpeech()
  } else {
    voiceLog('guard: screen sharing / remote control ended — voice and touch restored')
    guardLog('clear')
  }
}

function scheduleGuardRestart() {
  if (guardRestartTimer || !guardWanted()) return
  guardRestartTimer = setTimeout(() => {
    guardRestartTimer = null
    if (guardWanted()) startGuardWatch()
  }, 8000)
  guardRestartTimer.unref?.()
}

function startGuardWatch() {
  if (guardChild || !guardWanted()) return
  let child
  try {
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', GUARD_SCRIPT, '-IntervalMs', '2000', '-ParentPid', String(process.pid)],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (error) {
    voiceLog(`guard spawn failed: ${error?.message ?? error}`)
    scheduleGuardRestart()
    return
  }
  guardChild = child
  guardRl = createInterface({ input: child.stdout })
  guardRl.on('line', (line) => {
    const text = String(line).trim()
    if (!text.startsWith('GUARD ')) return
    try {
      const info = JSON.parse(text.slice(6))
      const reasons = Array.isArray(info?.reasons) ? info.reasons : []
      if (guardWanted()) setGuardActive(info?.active === true, reasons)
    } catch {}
  })
  if (child.stderr) {
    child.stderr.on('data', (data) => {
      const msg = String(data).trim()
      if (msg) guardLog('stderr: ' + msg.slice(0, 300))
    })
  }
  child.on('error', (error) => {
    if (guardChild !== child) return
    guardChild = null
    guardLog('spawn error: ' + String(error?.message ?? error))
    if (guardWanted()) {
      setGuardActive(false, [])
      scheduleGuardRestart()
    }
  })
  child.on('exit', (code) => {
    if (guardChild !== child) return
    guardChild = null
    guardLog(`detector exited (${code})`)
    if (guardWanted()) {
      setGuardActive(false, [])
      scheduleGuardRestart()
    }
  })
}

function stopGuardWatch() {
  if (guardRestartTimer) {
    clearTimeout(guardRestartTimer)
    guardRestartTimer = null
  }
  if (guardChild) {
    const child = guardChild
    guardChild = null
    try { child.kill() } catch {}
  }
  if (guardRl) {
    try { guardRl.close() } catch {}
    guardRl = null
  }
  if (guardActive) setGuardActive(false, [])
}

function syncGuardWatch() {
  if (guardWanted()) startGuardWatch()
  else stopGuardWatch()
}

// --- fixed-position dock: drag the pet to a screen edge to park it ----------
// While docked the pet helper window is hidden, a small edge icon stands in for
// it (default opacity 0, shown on hover; click restores the pet), and the same
// block path as the sharing/remote guard mutes speech and pauses all touch.
let dockChild = null
let dockRl = null
let dockRestartTimer = null

function dockWanted() {
  const settings = loadSettings()
  return settings.dockEnabled === true
}

function dockParked() {
  const settings = loadSettings()
  return settings.dockEnabled === true && settings.dockActive === true
}

function dockLog(line) {
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    appendFileSync(DOCK_LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {}
}

function scheduleDockRestart() {
  if (dockRestartTimer || !dockWanted()) return
  dockRestartTimer = setTimeout(() => {
    dockRestartTimer = null
    if (dockWanted()) startDockWatch()
  }, 4000)
  dockRestartTimer.unref?.()
}

function startDockWatch() {
  if (dockChild || !dockWanted()) return
  let child
  try {
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', DOCK_SCRIPT, '-Port', String(hostPort()), '-ParentPid', String(process.pid)],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (error) {
    dockLog('dock spawn failed: ' + String(error?.message ?? error))
    scheduleDockRestart()
    return
  }
  dockChild = child
  dockRl = createInterface({ input: child.stdout })
  dockRl.on('line', (line) => {
    const text = String(line).trim()
    if (text) dockLog('out: ' + text.slice(0, 200))
  })
  if (child.stderr) {
    child.stderr.on('data', (data) => {
      const msg = String(data).trim()
      if (msg) dockLog('stderr: ' + msg.slice(0, 300))
    })
  }
  child.on('error', (error) => {
    if (dockChild !== child) return
    dockChild = null
    dockLog('dock spawn error: ' + String(error?.message ?? error))
    if (dockWanted()) scheduleDockRestart()
  })
  child.on('exit', (code) => {
    if (dockChild !== child) return
    dockChild = null
    if (dockRl) {
      try { dockRl.close() } catch {}
      dockRl = null
    }
    dockLog('dock icon exited (' + code + ')')
    if (dockWanted()) scheduleDockRestart()
  })
}

function stopDockWatch() {
  if (dockRestartTimer) {
    clearTimeout(dockRestartTimer)
    dockRestartTimer = null
  }
  if (dockChild) {
    const child = dockChild
    dockChild = null
    try { child.kill() } catch {}
  }
  if (dockRl) {
    try { dockRl.close() } catch {}
    dockRl = null
  }
  // Restores helper windows hidden by a previous dock.ps1 process (if any).
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', DOCK_SCRIPT, '-RestoreOnly'], { windowsHide: true, stdio: 'ignore' })
  } catch {}
}

function syncDockWatch() {
  if (dockWanted()) {
    startDockWatch()
    return
  }
  if (dockRestartTimer) {
    clearTimeout(dockRestartTimer)
    dockRestartTimer = null
  }
  if (dockChild) {
    // Let dock.ps1 see touch.json dockActive=false and restore + exit on its own.
    return
  }
}

function dockIconPath() {
  try {
    let best = null
    let bestTime = -1
    for (const name of readdirSync(TOUCH_DIR)) {
      if (!DOCK_ICON_RE.test(name)) continue
      const file = join(TOUCH_DIR, name)
      try {
        const mtime = statSync(file).mtimeMs
        if (mtime > bestTime) {
          bestTime = mtime
          best = file
        }
      } catch {}
    }
    return best
  } catch {
    return null
  }
}

function dockIconStamp() {
  const file = dockIconPath()
  if (!file) return 0
  try { return Math.floor(statSync(file).mtimeMs) } catch { return 0 }
}

function dockIconMime(file) {
  const lower = String(file || '').toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  if (lower.endsWith('.webp')) return 'image/webp'
  return 'image/png'
}

function dockIconUpload(parsed) {
  try {
    const data = String(parsed?.data || '')
    if (!data) return { ok: false, message: '没有收到图片数据' }
    let buf
    try { buf = Buffer.from(data, 'base64') } catch { return { ok: false, message: '图片数据损坏' } }
    if (!buf.length) return { ok: false, message: '图片是空的' }
    if (buf.length > 8 * 1024 * 1024) return { ok: false, message: '图片太大（上限 8MB）' }
    const filename = String(parsed?.filename || 'icon.png')
    const ext = (filename.match(/\.(png|jpe?g|gif|bmp|webp)$/i)?.[0] || '.png').toLowerCase()
    mkdirSync(TOUCH_DIR, { recursive: true })
    for (const name of readdirSync(TOUCH_DIR)) {
      if (DOCK_ICON_RE.test(name)) {
        try { rmSync(join(TOUCH_DIR, name), { force: true }) } catch {}
      }
    }
    writeFileSync(join(TOUCH_DIR, 'dock-icon' + ext), buf)
    dockLog('icon uploaded ' + ext + ' ' + buf.length + 'B')
    return { ok: true, stamp: dockIconStamp() }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

async function dockScreenArea() {
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', DOCK_SCRIPT, '-InfoOnly'], {
      windowsHide: true,
      timeout: 15_000,
    })
    const m = String(stdout || '').trim().match(/(-?\d+),(-?\d+),(\d+),(\d+)/)
    if (!m) return null
    return { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) }
  } catch {
    return null
  }
}

async function dockCursor() {
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', DOCK_SCRIPT, '-CursorOnly'], {
      windowsHide: true,
      timeout: 8_000,
    })
    const m = String(stdout || '').trim().match(/(-?\d+),(-?\d+)/)
    if (!m) return null
    return { x: Number(m[1]), y: Number(m[2]) }
  } catch {
    return null
  }
}

let petRestoreSeq = Date.now()
let petRestoreCommand = null
function queuePetRestoreCommand() {
  try {
    const s = loadSettings()
    petRestoreSeq = Math.max(Date.now(), petRestoreSeq + 1)
    petRestoreCommand = {
      id: petRestoreSeq,
      edge: DOCK_EDGES.includes(s.dockEdge) ? s.dockEdge : 'right',
      offset: Number.isFinite(Number(s.dockOffset)) ? Math.max(0, Math.min(1, Number(s.dockOffset))) : 0.5,
    }
    writeFileSync(join(TOUCH_DIR, 'pet-command.json'), JSON.stringify(petRestoreCommand))
  } catch {}
}

function setDockActive(active, extra = {}) {
  saveSettings({ ...extra, dockActive: active === true })
  if (active) {
    speakSeq += 1
    singingUntil = 0
    interruptPlayback()
    clearPendingSpeech()
    const s = loadSettings()
    voiceLog(`dock: pet docked (${s.dockEdge}) — voice muted, touch paused`)
  } else {
    queuePetRestoreCommand()
    voiceLog('dock: pet undocked — voice and touch restored')
  }
  syncDockWatch()
}

async function dockDrop(parsed) {
  const settings = loadSettings()
  if (settings.dockEnabled === false) return { ok: false, message: '固定位置已关闭' }
  // Use the real cursor position (physical pixels, DPI aware) rather than Electron's
  // DIP coordinates from the renderer, so it matches dock.ps1's WorkingArea units.
  const cursor = await dockCursor()
  const x = cursor ? cursor.x : Number(parsed?.x)
  const y = cursor ? cursor.y : Number(parsed?.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, message: '缺少拖动位置' }
  const area = await dockScreenArea()
  if (!area) return { ok: false, message: '读取屏幕尺寸失败' }
  const distances = {
    left: x - area.x,
    right: area.x + area.w - x,
    top: y - area.y,
    bottom: area.y + area.h - y,
  }
  let edge = 'right'
  let nearest = Infinity
  for (const key of DOCK_EDGES) {
    if (distances[key] < nearest) {
      nearest = distances[key]
      edge = key
    }
  }
  if (settings.dockPositionMode !== 'follow' && settings.dockConfigured === true) {
    const edgeSetting = DOCK_EDGES.includes(settings.dockEdge) ? settings.dockEdge : 'right'
    const rawOffset = Number(settings.dockOffset)
    const offsetSetting = Number.isFinite(rawOffset) ? Math.max(0, Math.min(1, rawOffset)) : 0.5
    const rawSize = Number(settings.dockIconSize)
    let iconSize = Number.isFinite(rawSize) ? Math.round(rawSize) : 64
    iconSize = Math.max(16, Math.min(256, iconSize))
    const margin = 8
    let ix = area.x
    let iy = area.y
    if (edgeSetting === 'left') {
      ix = area.x + margin
      iy = area.y + Math.round(offsetSetting * Math.max(0, area.h - iconSize - 2 * margin)) + margin
    } else if (edgeSetting === 'right') {
      ix = area.x + area.w - iconSize - margin
      iy = area.y + Math.round(offsetSetting * Math.max(0, area.h - iconSize - 2 * margin)) + margin
    } else if (edgeSetting === 'top') {
      ix = area.x + Math.round(offsetSetting * Math.max(0, area.w - iconSize - 2 * margin)) + margin
      iy = area.y + margin
    } else {
      ix = area.x + Math.round(offsetSetting * Math.max(0, area.w - iconSize - 2 * margin)) + margin
      iy = area.y + area.h - iconSize - margin
    }
    const cx = ix + iconSize / 2
    const cy = iy + iconSize / 2
    // Match the whole visual vortex (dock.ps1 vortexSize 540 -> radius 270).
    if (Math.hypot(x - cx, y - cy) > 270) return { ok: false, message: '没到停靠图标位置，继续留在桌面' }
    setDockActive(true, { dockConfigured: true })
    return { ok: true, edge: edgeSetting, offset: offsetSetting, dockActive: true }
  }
  if (nearest > 200) return { ok: false, message: '没拖到屏幕边缘，继续留在桌面' }
  let offset = 0.5
  if (edge === 'left' || edge === 'right') offset = (y - area.y) / Math.max(1, area.h)
  else offset = (x - area.x) / Math.max(1, area.w)
  offset = Math.round(Math.max(0, Math.min(1, offset)) * 1000) / 1000
  setDockActive(true, { dockEdge: edge, dockOffset: offset, dockConfigured: true })
  return { ok: true, edge, offset, dockActive: true }
}

function dockPark() {
  const settings = loadSettings()
  if (settings.dockEnabled !== true) return { ok: false, message: '固定位置已关闭' }
  setDockActive(true, { dockConfigured: true })
  return { ok: true, edge: settings.dockEdge, offset: settings.dockOffset, dockActive: true }
}

function dockUndock() {
  setDockActive(false)
  return { ok: true, dockActive: false }
}

function dockDrag(parsed) {
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    writeFileSync(join(TOUCH_DIR, 'dock-drag.json'), JSON.stringify({
      active: parsed?.active === true,
      x: Number(parsed?.x) || 0,
      y: Number(parsed?.y) || 0,
      at: Date.now(),
    }))
  } catch {}
  return { ok: true }
}

// 内置孙尚香的 ref/prompt 在 tts_local.py 的 DEFAULTS 里（可被 local_tts.json 覆盖），
// 导出时由 voice_pack.py 自己解析，这里只缓存「有没有」给设置页用。
function builtinVoiceInfo() {
  return builtinVoiceCache || { name: BUILTIN_VOICE_NAME, available: true }
}

async function refreshBuiltinVoice() {
  try {
    const { stdout } = await execFileAsync(pythonExe(), [VOICE_PACK_SCRIPT, 'builtin'], { timeout: 30_000, windowsHide: true })
    const info = lastJsonLine(stdout)
    if (info && info.ok) {
      builtinVoiceCache = { name: BUILTIN_VOICE_NAME, available: !!info.available }
      return builtinVoiceCache
    }
  } catch (error) {
    voiceLog('builtin voice probe failed: ' + String(error?.message ?? error))
  }
  return builtinVoiceInfo()
}

const PET_PORTS = [...new Set([process.env.DSH_WEB_PORT, '56580', '57653'].filter(Boolean))]
let hostPortCache = null

// Desktop host 每次启动换随机 localhost 端口，`/dsh-pet-7340` 和 `/dsh-tts-api`
// 都挂在同一个 web server 上。用 netstat 按 host 自己的 pid 找出监听端口，
// 这样重启后桌宠气泡/语音不用改配置也能继续工作。
function hostPort() {
  if (hostPortCache) return hostPortCache
  try {
    const out = execFileSync('netstat', ['-ano'], { windowsHide: true, timeout: 4000, encoding: 'utf8' })
    for (const line of String(out).split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP') continue
      if (parts[4] !== String(process.pid)) continue
      if (!/:0$/.test(parts[2])) continue
      const m = /:(\d+)$/.exec(parts[1])
      if (m && Number(m[1]) > 0) {
        hostPortCache = m[1]
        break
      }
    }
  } catch {
    // best effort: fall back to known ports
  }
  return hostPortCache
}

const CLICK_COOLDOWN_MS = 30_000
const ROAM_START_DELAY_MS = 6_000
const ROAM_GAP_MIN_MS = 5_000
const ROAM_GAP_MAX_MS = 15_000
const WALK_WAIT_MIN_MS = 4_200
const WALK_WAIT_MAX_MS = 6_500
const IDLE_GUARD_MS = 8_000

const APPS_SCRIPT = fileURLToPath(new URL('./apps.ps1', import.meta.url))
const MEDIA_SCRIPT = fileURLToPath(new URL('./media.ps1', import.meta.url))
const PET_INSTALL_SCRIPT = fileURLToPath(new URL('./install-pet.ps1', import.meta.url))
const VOICE_SCRIPT = fileURLToPath(new URL('./speak.ps1', import.meta.url))
const VOICE_LOG = join(TOUCH_DIR, 'voice.log')
const LISTENER_LOCK = join(TOUCH_DIR, 'listener.lock')
const VOICE_POLL_MS = 300
const APPS_FILE = join(TOUCH_DIR, 'apps.json')
const AMBIENT_LOG = join(TOUCH_DIR, 'ambient.log')
const AMBIENT_INTERVAL_MS = 30_000
const AMBIENT_PAUSE_IDLE_MS = 3 * 60_000
const AMBIENT_PAUSE_COOLDOWN_MS = 15 * 60_000
const AMBIENT_OPEN_IDLE_MS = 5 * 60_000
const AMBIENT_OPEN_GAP_MIN_MS = 1 * 60_000
const AMBIENT_OPEN_GAP_MAX_MS = 120 * 60_000
const AMBIENT_MEDIA_TTL_MS = 15_000
const COMPANION_CATEGORIES = ['music', 'video', 'browser', 'game', 'office']

/** Cordis plugin name. */
export const name = 'tool-screen'
/** Tool registry, attachment store, and the slash-command registry. */
export const inject = ['tools', 'attachments', 'commands', 'webServer']

// ---------------------------------------------------------------------------
// switch / privacy state
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  enabled: false,
  privacy: 1,
  contextEnabled: true,
  readScreen: false,
  allowSensitive: false,
  ambientEnabled: true,
  guardEnabled: true,
  voiceEnabled: true,
  voiceEngine: 'edge',
  listenEnabled: true,
  autoPause: true,
  autoOpen: true,
  singEnabled: true,
  singMode: 'hum',
  voiceName: 'zh-CN-XiaoxuanNeural',
  voiceVolume: 1,
  touchEnabled: true,
  dockEnabled: false,
  dockConfigured: false,
  dockActive: false,
  dockPositionMode: 'fixed',
  dockEdge: 'right',
  dockOffset: 0.5,
  dockIconSize: 64,
  dockIconOpacity: 0,
  selfAware: true,
  selfChat: true,
  uacAuto: false,
  selfTtlHours: 24,
  selfMaxEvents: 0,
  monitorIntervalMs: 10_000,
}

// Cute / gentle Chinese voices users can switch between with /touch voice <alias>.
const VOICE_PRESETS = {
  xiaoyu: { name: 'zh-TW-HsiaoYuNeural', label: '小优（台湾甜妹，可爱）' },
  xiaochen: { name: 'zh-TW-HsiaoChenNeural', label: '晓臻（台湾，亲和）' },
  xiaoxiao: { name: 'zh-CN-XiaoxiaoNeural', label: '晓晓（温柔）' },
  xiaoyi: { name: 'zh-CN-XiaoyiNeural', label: '晓伊（活泼）' },
  dafeiyu: { name: 'zh-CN-XiaoxuanNeural', label: '大肥鱼（默认，和 DSH 朗读同款）' },
  ssx: { name: 'local:ssx', label: '孙尚香（本地克隆，清晰）' },
}

function voiceLabel(name) {
  const hit = Object.values(VOICE_PRESETS).find((item) => item.name === name)
  return hit ? hit.label : name
}

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(TOUCH_FLAG, 'utf8'))
    return {
      enabled: raw !== null && typeof raw === 'object' && raw.enabled === true,
      privacy: raw !== null && typeof raw === 'object' && [1, 2, 3].includes(raw.privacy) ? raw.privacy : 1,
      contextEnabled: raw === null || typeof raw !== 'object' || raw.contextEnabled !== false,
      readScreen: raw !== null && typeof raw === 'object' && raw.readScreen === true,
      allowSensitive: raw !== null && typeof raw === 'object' && raw.allowSensitive === true,
      ambientEnabled: raw === null || typeof raw !== 'object' || raw.ambientEnabled !== false,
      guardEnabled: raw === null || typeof raw !== 'object' || raw.guardEnabled !== false,
      voiceEnabled: raw === null || typeof raw !== 'object' || raw.voiceEnabled !== false,
      voiceEngine: raw !== null && typeof raw === 'object' && raw.voiceEngine === 'sapi' ? 'sapi' : 'edge',
      listenEnabled: raw === null || typeof raw !== 'object' || raw.listenEnabled !== false,
      autoPause: raw === null || typeof raw !== 'object' || raw.autoPause !== false,
      autoOpen: raw === null || typeof raw !== 'object' || raw.autoOpen !== false,
      singEnabled: raw === null || typeof raw !== 'object' || raw.singEnabled !== false,
      singMode: raw !== null && typeof raw === 'object' && raw.singMode === 'voice' ? 'voice' : 'hum',
      voiceName:
        raw !== null && typeof raw === 'object' && typeof raw.voiceName === 'string' && (/^[a-zA-Z-]+Neural$/.test(raw.voiceName) || /^local:[a-z0-9_-]+$/i.test(raw.voiceName))
          ? raw.voiceName
          : 'zh-CN-XiaoxuanNeural',
      touchEnabled: raw === null || typeof raw !== 'object' || raw.touchEnabled !== false,
      dockEnabled: raw !== null && typeof raw === 'object' && raw.dockEnabled === true,
      dockConfigured: raw !== null && typeof raw === 'object' && raw.dockConfigured === true,
      dockActive: raw !== null && typeof raw === 'object' && raw.dockActive === true,
      dockPositionMode: raw !== null && typeof raw === 'object' && raw.dockPositionMode === 'follow' ? 'follow' : 'fixed',
      dockEdge: raw !== null && typeof raw === 'object' && DOCK_EDGES.includes(raw.dockEdge) ? raw.dockEdge : 'right',
      dockOffset:
        raw !== null && typeof raw === 'object' && typeof raw.dockOffset === 'number' && raw.dockOffset >= 0 && raw.dockOffset <= 1
          ? raw.dockOffset
          : 0.5,
      dockIconSize:
        raw !== null && typeof raw === 'object' && typeof raw.dockIconSize === 'number' && raw.dockIconSize >= 16 && raw.dockIconSize <= 256
          ? Math.round(raw.dockIconSize)
          : 64,
      dockIconOpacity:
        raw !== null && typeof raw === 'object' && typeof raw.dockIconOpacity === 'number' && raw.dockIconOpacity >= 0 && raw.dockIconOpacity <= 1
          ? raw.dockIconOpacity
          : 0,
      selfAware: raw === null || typeof raw !== 'object' || raw.selfAware !== false,
      selfChat: raw === null || typeof raw !== 'object' || raw.selfChat !== false,
      uacAuto: raw !== null && typeof raw === 'object' && raw.uacAuto === true,
      selfTtlHours:
        raw !== null && typeof raw === 'object' && [0, 1, 6, 12, 24, 72, 168, 720].includes(raw.selfTtlHours) ? raw.selfTtlHours : 24,
      selfMaxEvents:
        raw !== null && typeof raw === 'object' && [0, 50, 100, 200, 500, 1000].includes(raw.selfMaxEvents) ? raw.selfMaxEvents : 0,
      voiceVolume:
        raw !== null && typeof raw === 'object' && typeof raw.voiceVolume === 'number' && raw.voiceVolume >= 0 && raw.voiceVolume <= 1
          ? raw.voiceVolume
          : 1,
      monitorIntervalMs:
        raw !== null && typeof raw === 'object' && [1000, 5000, 10000, 30000, 60000].includes(raw.monitorIntervalMs)
          ? raw.monitorIntervalMs
          : 10_000,
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch, updatedAt: new Date().toISOString() }
  mkdirSync(TOUCH_DIR, { recursive: true })
  writeFileSync(TOUCH_FLAG, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

const PRIVACY = {
  1: { label: '桌面（只点桌面空白，最安全）', chance: 0.4 },
  2: { label: '按钮（只点它身边的安全按钮）', chance: 0.5 },
  3: { label: '按钮（身边按钮，范围放宽）', chance: 0.55 },
}

// ---------------------------------------------------------------------------
// best-effort pet talk / movement (dsh-pet on the desktop host, localhost)
// ---------------------------------------------------------------------------

const DFY_PET_LINES = ['戳我干嘛？', '有事说事', '在呢在呢', '嘿嘿，别乱点', '来了来了']
const SSX_PET_LINES = ['干嘛戳本小姐？', '来抓我呀！', '本小姐在此！', '闪耀吧！', '哼，有点意思~']
let PET_LINES = DFY_PET_LINES
let ACK_LINE = '在，说'
const DFY_THROW_LINES = ['轻点扔！', '哎哟，我的腰', '飞起来了嘿', '这账我记下了', '扔就扔吧~']
const SSX_THROW_LINES = ['扔我？你是嫌命长了吧！', '哎哟——轻点扔！', '飞起来啦，接住本小姐！', '这一下，本小姐记你账上！', '大小姐会飞，怕不怕？']
let THROW_LINES = DFY_THROW_LINES
const DFY_BOUNCE_LINES = ['弹弹弹~', '哎哟喂', '接住我啊', '摔疼了', '地上凉，快接']
const SSX_BOUNCE_LINES = ['弹弹弹，好玩吗？', '哎哟喂，摔到啦！', '接住我呀笨蛋！', '本小姐的弹跳力，服不服？', '地上凉，快接住我！']
let BOUNCE_LINES = DFY_BOUNCE_LINES
const DFY_DROP_LINES = ['放就放吧', '我自己会走', '轻点放', '这就把我撂下了？', '行，我在这儿待着']
const SSX_DROP_LINES = ['放下就放下，哼！', '本小姐自己会走！', '轻点放，地板都被你震了！', '这就把我搁下了？', '放这儿吧，本小姐看着呢！']
let DROP_LINES = DFY_DROP_LINES
const DFY_SWING_LINES = ['晃晃晃，晕了', '再甩真飞了', '慢点晃', '荡秋千呢', '脑袋嗡嗡的']
const SSX_SWING_LINES = ['哎哟哟，晃得本小姐头晕！', '再甩，再甩我飞出去啦！', '慢点晃，本小姐要吐了！', '荡秋千呢你？', '轻点晃，脑袋嗡嗡的！']
let SWING_LINES = DFY_SWING_LINES
const DFY_PET_OOPS = ['不是我干的', '哎呀，手滑', '别凶我', '我从不闯祸', '行行行，我的锅']
const SSX_PET_OOPS = ['哼，才不是本小姐干的！', '哎呀，手滑了…', '别凶我嘛，本小姐给你赔不是~', '本小姐从不闯祸！', '呜…本小姐不是故意的']
let PET_OOPS = DFY_PET_OOPS
// 桌宠窗口（dsh-pet helper）里点击/拖动/甩动时说的固定台词（见 __pokeScreenPet）。
// 这些必须进“固定台词”磁盘缓存，否则每次重启后第一次互动都要现渲染 2-4 秒。
const DSH_PET_INTERACTION_LINES = [
  '戳什么戳，本小姐在呢～', '别戳啦，人家忙着呢！', '手指头拿开啦！', '再戳我可要生气了哦', '本小姐在这儿，随叫随到～',
  '哎哟！本小姐飞起来啦～', '你轻点扔啊！', '要晕啦要晕啦～', '天旋地转的，快接住我！',
  '地板都被你震了！', '总算落地了……', '轻点放啦，笨蛋！',
  '转起来啦～', '快放我下来！', '头晕眼花啦～', '飞一般的感觉！',
  '弹弹弹，好玩吗？', '哎哟喂，摔到啦！', '接住我呀笨蛋！', '本小姐的弹跳力，服不服？', '地上凉，快接住我！',
]
const PET_NORMAL_ANIMS = ['点击回应-开心跃动', '点击回应-挠痒咯咯笑', '点击回应-元气挥手']
const PET_OOPS_ANIMS = ['点击回应-害羞惊讶', '点击回应-傲娇生气']

async function petPost(path, body, timeoutMs = 1200) {
  for (const port of [hostPort(), ...PET_PORTS].filter(Boolean)) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/dsh-pet-7340/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) return port
    } catch {
      // pet not running / wrong port: decoration only, ignore
    }
  }
  return undefined
}

async function petSay(text, anim = '点击回应-开心跃动', duration = 2000) {
  const payload = { text, duration }
  if (anim) payload.anim = anim
  suppressHeardUntil = Math.max(suppressHeardUntil, Date.now() + Math.min(1200, Number(duration || 2000)) + 300)
  return petPost('broadcast?pet=main&surface=desktop', payload)
}

// --- spoken bubble (Windows SAPI, zh-CN voice) ------------------------------

let voiceTimer = null
let voiceState = { primed: false, counter: '', text: '', workCounter: '', workTask: '' }
let lastWorkSpeakAt = 0
let lastHelperBubbleAt = 0
let lastSaySpokenText = ''
let speakSeq = 0
let speechBusy = false
let currentSpeechText = ''
let currentSpeechPriority = ''
let pendingInteractionSpeech = ''
let pendingUserSpeech = ''
let pendingBgSpeech = ''
let lastInteractionAt = 0
let lastSaySpokenAt = 0
let lastTapSayAt = 0
let lastHandsOnAt = 0
const UAC_SCRIPT = fileURLToPath(new URL('./uac_auto.ps1', import.meta.url))
const UAC_APPLY_SCRIPT = fileURLToPath(new URL('./uac_apply.ps1', import.meta.url))
let lastThrowSayAt = 0

// --- self memory: remember what just happened, chat about it later ---------
const SELF_FILE = join(TOUCH_DIR, 'self_state.json')
const SELF_TTL_HOURS = [0, 1, 6, 12, 24, 72, 168, 720]
const SELF_MAX_EVENTS = [0, 50, 100, 200, 500, 1000]
let selfEvents = []
let lastSelfSaveAt = 0
let lastRecallAt = 0
let recallTimer = null

function pruneSelfEvents() {
  const st = loadSettings()
  const ttlHours = Math.max(0, Number(st.selfTtlHours) || 0)
  const ttl = ttlHours > 0 ? ttlHours * 3600 * 1000 : Infinity
  const rawMax = Number(st.selfMaxEvents)
  const max = rawMax > 0 ? rawMax : Infinity
  const now = Date.now()
  selfEvents = selfEvents.filter((e) => e && typeof e.at === 'number' && now - e.at <= ttl)
  if (Number.isFinite(max) && selfEvents.length > max) selfEvents.splice(0, selfEvents.length - max)
}

function loadSelfState() {
  try {
    const raw = JSON.parse(readFileSync(SELF_FILE, 'utf8'))
    selfEvents = Array.isArray(raw?.events) ? raw.events.filter((e) => e && typeof e.at === 'number') : []
    pruneSelfEvents()
    lastRecallAt = Number(raw?.lastRecallAt) || 0
  } catch {
    selfEvents = []
  }
}

function saveSelfState(force = false) {
  const now = Date.now()
  if (!force && now - lastSelfSaveAt < 3000) return
  lastSelfSaveAt = now
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    writeFileSync(SELF_FILE, JSON.stringify({ events: selfEvents, lastRecallAt }), 'utf8')
  } catch {
    // best effort
  }
}

let selfAwareEnabled = true

function rememberEvent(kind, text = '') {
  if (!selfAwareEnabled) return
  const now = Date.now()
  const last = selfEvents[selfEvents.length - 1]
  if (last && last.kind === kind && last.text === text && now - last.at < 45000) return
  selfEvents.push({ at: now, kind, text: String(text || '').slice(0, 60) })
  pruneSelfEvents()
  saveSelfState()
}

function selfAgoText(ms) {
  const mins = Math.max(1, Math.round(ms / 60000))
  if (mins >= 45) return '快一小时前'
  if (mins >= 25) return '半个多小时前'
  return `${mins} 分钟前`
}

function recallLine() {
  const now = Date.now()
  const recent = selfEvents.filter((e) => {
    const age = now - e.at
    return age >= 8 * 60000 && age <= 60 * 60000 && !e.toldAt
  })
  if (!recent.length) return ''
  const e = recent[Math.floor(Math.random() * recent.length)]
  e.toldAt = now
  saveSelfState(true)
  const when = selfAgoText(now - e.at)
  switch (e.kind) {
    case 'say':
      return `${when}我说过「${e.text}」，你还记得吗？`
    case 'sing':
      return `${when}我唱了首《${e.text || '小调'}》，嗓子还热着呢。`
    case 'tap':
      return `你${when}戳了我好几下，我都记着呢。`
    case 'throw':
      return `${when}你把我扔出去，这笔账还记着。`
    case 'drop':
      return `${when}你放下我，我到现在还没站稳呢。`
    case 'swing':
      return `${when}你晃得我头晕，现在还有点晕。`
    case 'wake':
      return `${when}你把我叫醒，我还没缓过神。`
    case 'open':
      return `${when}我帮你开了个「${e.text}」，现在还开着吗？`
    case 'pause':
      return `${when}我帮你按了暂停，这会儿还静着。`
    default:
      return ''
  }
}

function startRecallLoop() {
  stopRecallLoop()
  recallTimer = setInterval(() => {
    try {
      const s = loadSettings()
      const now = Date.now()
      if (!s.enabled) return
      if (!s.selfAware || !s.selfChat) return
      if (now - lastRecallAt < 8 * 60000) return
      if (now < singingUntil) return
      if (screenLocked()) return
      if (selfEvents.length === 0) return
      if (Math.random() > 0.55) return
      const line = recallLine()
      if (!line) return
      lastRecallAt = now
      saveSelfState(true)
      if (s.voiceEnabled) {
        lastSaySpokenText = line
        lastSaySpokenAt = now
        speakText(line)
      }
      void petSay(line, pick(PET_NORMAL_ANIMS), 4200)
    } catch (error) {
      voiceLog(`recall failed: ${error?.message ?? error}`)
    }
  }, 4 * 60000)
}

function stopRecallLoop() {
  if (recallTimer !== null) {
    clearInterval(recallTimer)
    recallTimer = null
  }
}


// 用户戳宠物（dsh-pet 桌面 helper 点击时 POST /dsh-screen-pet/tap）→ 说一句台词。
// 有声音就当场说并占住 lastSaySpoken*，避免语音轮询把同一句再播一遍。
function pokeSay(what = 'tap') {
  const now = Date.now()
  lastInteractionAt = now
  const pool = what === 'throw' ? THROW_LINES : what === 'bounce' ? BOUNCE_LINES : what === 'drop' ? DROP_LINES : what === 'swing' ? SWING_LINES : PET_LINES
  const gap = what === 'tap' ? 600 : what === 'swing' ? 2400 : 1200
  if (now - (what === 'tap' ? lastTapSayAt : lastThrowSayAt) < gap) return { ok: true, skipped: true }
  if (what === 'tap') lastTapSayAt = now
  else lastThrowSayAt = now
  rememberEvent(what)
  let line = pick(pool)
  if (loadSettings().voiceEnabled) {
    const vName = String(loadSettings().voiceName || '')
    const vId = vName.startsWith('local:') ? vName.slice(6) : ''
    const voice = vId && vId !== 'ssx' ? vId : ''
    let cold = false
    try { cold = !existsSync(localTtsPath(line, voice)) } catch { cold = false }
    if (cold) {
      // A cold line would block the voice worker for 20-60 s; answer with a
      // cached line right away and render this one in the background.
      const cached = pickCachedLine(pool) || pickCachedLine(PET_LINES)
      if (cached) {
        const wanted = line
        line = cached
        renderLocalVoice(wanted, voice).catch(() => {})
      }
    }
    lastSaySpokenText = line
    lastSaySpokenAt = now
    speakText(line, { priority: 'interaction' })
  }
  void petSay(line, pick(PET_NORMAL_ANIMS), 1800)
  return { ok: true, line }
}
let lastWorkSpokenText = ''
let lastWorkSpokenAt = 0
let speakChain = Promise.resolve()
let speakPending = 0

function voiceLog(line) {
  try {
    appendFileSync(VOICE_LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // logging is best effort
  }
}

async function petSayState() {
  for (const port of [hostPort(), ...PET_PORTS].filter(Boolean)) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/dsh-pet-7340/state`, { signal: AbortSignal.timeout(1200) })
      if (!res.ok) continue
      const data = await res.json()
      const pets = data?.pets ?? {}
      const pet = pets.main ?? pets[Object.keys(pets)[0]]
      if (pet && pet.say) {
        const ws = data?.sections?.workStatus
        return {
          counter: String(pet.say.counter ?? ''),
          text: String(pet.say.data?.text ?? ''),
          workCounter: String(ws?.counter ?? ''),
          workTask: String(ws?.data?.task ?? ''),
        }
      }
    } catch {
      // pet not running: ignore
    }
  }
  return undefined
}

function interruptPlayback() {
  for (const child of activePlayers) {
    try { child.kill() } catch {}
  }
  activePlayers.clear()
}

function clearPendingSpeech() {
  pendingInteractionSpeech = ''
  pendingUserSpeech = ''
  pendingBgSpeech = ''
}

function nextPendingSpeech() {
  if (pendingInteractionSpeech) {
    const text = pendingInteractionSpeech
    pendingInteractionSpeech = ''
    return { text, priority: 'interaction' }
  }
  if (pendingUserSpeech) {
    const text = pendingUserSpeech
    pendingUserSpeech = ''
    return { text, priority: 'user' }
  }
  if (pendingBgSpeech) {
    const text = pendingBgSpeech
    pendingBgSpeech = ''
    return { text, priority: 'bg' }
  }
  return null
}

function spokenSuppressMs(text, isAck) {
  return isAck ? 900 : 1200 + Math.min(8000, text.length * 260)
}

function speakWithEdge(clean, engine, token) {
  return new Promise((resolve) => {
    try {
      if (token !== speakSeq) { resolve(); return }
      if (screenLocked()) { voiceLog(`skip speech (locked): ${clean}`); resolve(); return }
      if (guardBlocked()) { voiceLog(`skip speech (guard: ${guardSummary()}): ${clean}`); resolve(); return }
      suppressHeardUntil = Math.max(suppressHeardUntil, Date.now() + spokenSuppressMs(clean, clean === ACK_LINE))
      voiceLog(`spoken (${engine}): ${clean}`)
      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          VOICE_SCRIPT,
          '-Text',
          clean,
          '-Engine',
          engine,
          '-Voice',
          loadSettings().voiceName || 'zh-CN-XiaoxuanNeural',
          '-Port',
          String(hostPort() ?? ''),
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      )
      activePlayers.add(child)
      holdMic(child)
      child.stdout.on('data', (data) => {
        const line = String(data).trim()
        if (line) voiceLog(`engine: ${line}`)
      })
      child.on('error', (error) => {
        releaseMic(child)
        voiceLog(`spawn failed: ${error?.message ?? error}`)
        resolve()
      })
      child.on('exit', (code) => {
        activePlayers.delete(child)
        if (code === 2) voiceLog('edge failed; staying silent (sapi fallback off)')
        releaseMic(child)
        // Playback just finished; the mic may still echo the tail for a
        // moment, so keep the listener muted a bit longer.
        suppressHeardUntil = Math.max(suppressHeardUntil, Date.now() + 700)
        resolve()
      })
    } catch (error) {
      voiceLog(`spawn failed: ${error?.message ?? error}`)
      resolve()
    }
  })
}

async function speakOne(clean) {
  const token = speakSeq
  const settings = loadSettings()
  if (!settings.voiceEnabled) return
  if (guardBlocked()) {
    voiceLog(`skip speech (guard: ${guardSummary()}): ${clean}`)
    return
  }
  if (screenLocked()) {
    voiceLog(`skip speech (locked): ${clean}`)
    return
  }
  if (Date.now() < singingUntil) {
    // do not talk over its own song
    voiceLog(`skip speech (singing): ${clean}`)
    return
  }
  const engine = settings.voiceEngine === 'sapi' ? 'sapi' : 'edge'
  const preferredVoice = String(settings.voiceName || '')
  if (preferredVoice.startsWith('local:')) {
    suppressHeardUntil = Math.max(suppressHeardUntil, Date.now() + spokenSuppressMs(clean, clean === ACK_LINE))
    voiceLog(`spoken (local): ${clean}`)
    await speakLocal(clean, token)
    return
  }
  await speakWithEdge(clean, engine, token)
}

async function drainSpeechQueue() {
  if (speechBusy) return
  speechBusy = true
  try {
    while (true) {
      const next = nextPendingSpeech()
      if (!next) break
      currentSpeechText = next.text
      currentSpeechPriority = next.priority
      try {
        await speakOne(next.text)
      } catch (error) {
        voiceLog(`speech failed: ${error?.message ?? error}`)
      }
      currentSpeechText = ''
      currentSpeechPriority = ''
    }
  } finally {
    speechBusy = false
    currentSpeechText = ''
    currentSpeechPriority = ''
  }
}

function speakText(text, opts = {}) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  if (!clean) return
  if (!loadSettings().voiceEnabled) return
  if (guardBlocked()) {
    voiceLog(`skip speech (guard: ${guardSummary()}): ${clean}`)
    return
  }
  if (screenLocked()) {
    voiceLog(`skip speech (locked): ${clean}`)
    return
  }
  if (Date.now() < singingUntil) {
    voiceLog(`skip speech (singing): ${clean}`)
    return
  }
  if (clean === currentSpeechText) return
  const isAck = clean === ACK_LINE
  const requested = opts && typeof opts.priority === 'string' ? opts.priority : ''
  const priority = requested === 'interaction' ? 'interaction' : requested === 'user' || isAck ? 'user' : 'bg'
  if (priority === 'interaction') {
    if (speechBusy && currentSpeechPriority === 'interaction') {
      if (pendingInteractionSpeech === clean) return
      voiceLog(`speech dropped (interaction busy): ${clean}`)
      return
    }
    pendingInteractionSpeech = clean
    pendingUserSpeech = ''
    pendingBgSpeech = ''
    if (speechBusy) {
      speakSeq += 1
      interruptPlayback()
      voiceLog(`speech preempted for interaction: ${clean}`)
      return
    }
    void drainSpeechQueue()
    return
  }
  if (priority === 'user') {
    if (pendingUserSpeech === clean) return
    pendingUserSpeech = clean
  } else {
    if (pendingBgSpeech === clean) return
    pendingBgSpeech = clean
  }
  if (speechBusy) {
    voiceLog(`speech queued (${priority}): ${clean}`)
    return
  }
  void drainSpeechQueue()
}

// --- singing ---------------------------------------------------------------
// The pet hums short built-in tunes (lib/sing.py renders them offline). The
// proactive loop only fires when the user is around but not busy: playful mode
// on, daytime, idle >= 2 min, no media playing, no game in the foreground.
const SING_SCRIPT = fileURLToPath(new URL('./sing.py', import.meta.url))
const SING_DIR = join(TOUCH_DIR, 'sing')
const SING_SONGS = {
  twinkle: '一闪一闪亮晶晶，满天都是小星星',
  tigers: '两只老虎，两只老虎，跑得快，跑得快',
  birthday: '祝你生日快乐，祝你生日快乐',
  bee: '嗡嗡嗡，嗡嗡嗡，大家一起勤做工',
}
const SING_LAST_MS = 22_000
const SING_IDLE_MS = 2 * 60_000
const SING_COOLDOWN_MIN_MS = 40 * 60_000
const SING_COOLDOWN_MAX_MS = 120 * 60_000
let singTimer = null
let lastSingAt = 0
let nextSingAt = 0
let singingUntil = 0

async function prepareSong(id, mode = 'hum', voiceName = '') {
  const voice = voiceName || loadSettings().voiceName || 'zh-CN-XiaoxuanNeural'
  const suffix = mode === 'voice' ? `-voice-${voice.replace(/[^a-zA-Z]/g, '').slice(0, 14)}` : ''
  const wav = join(SING_DIR, `${id}${suffix}.wav`)
  if (existsSync(wav)) return wav
  mkdirSync(SING_DIR, { recursive: true })
  const args = [SING_SCRIPT, '--song', id, '--out', wav]
  if (mode === 'voice') args.push('--mode', 'voice', '--voice', voice)
  // Rendering must never block the host event loop: voice mode can take a
  // minute or two, and a synchronous exec would freeze the whole DSH UI.
  await execFileAsync(pythonExe(), args, {
        timeout: mode === 'voice' ? 300000 : 20000,
    windowsHide: true,
  })
  return wav
}

function wavDurationMs(wav) {
  try {
    const buf = Buffer.isBuffer(wav) ? wav : readFileSync(wav)
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return 0
    const byteRate = buf.readUInt32LE(28)
    const dataLen = buf.readUInt32LE(40)
    if (!byteRate) return 0
    return Math.round((dataLen / byteRate) * 1000)
  } catch {
    return 0
  }
}

// 音量：SoundPlayer 没有音量参数，按设置把样本缩放一份到临时目录再播（按源文件 mtime 缓存）。
const VOLUME_CACHE_DIR = join(TOUCH_DIR, 'tts-local', '_vol')
const volumeCache = new Map()

function scaledVoiceWav(src, volume) {
  try {
    const st = statSync(src)
    const key = src + '|' + st.mtimeMs + '|' + volume.toFixed(2)
    const hit = volumeCache.get(key)
    if (hit && existsSync(hit)) return hit
    mkdirSync(VOLUME_CACHE_DIR, { recursive: true })
    const out = join(VOLUME_CACHE_DIR, basename(src, '.wav') + '-' + volume.toFixed(2) + '-' + Math.round(st.mtimeMs) + '.wav')
    if (!existsSync(out)) {
      const copy = Buffer.from(readFileSync(src))
      let pos = 12
      while (pos + 8 <= copy.length) {
        const id = copy.toString('ascii', pos, pos + 4)
        const size = copy.readUInt32LE(pos + 4)
        if (id === 'data') {
          const end = Math.min(copy.length, pos + 8 + size)
          for (let i = pos + 8; i + 1 < end; i += 2) {
            const v = Math.round(copy.readInt16LE(i) * volume)
            copy.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i)
          }
          break
        }
        pos += 8 + size + (size % 2)
      }
      writeFileSync(out, copy)
    }
    volumeCache.set(key, out)
    if (volumeCache.size > 40) volumeCache.delete(volumeCache.keys().next().value)
    return out
  } catch {
    return src
  }
}

function playWav(wav) {
  return new Promise((resolve) => {
    if (guardBlocked()) {
      voiceLog('skip play (guard)')
      resolve()
      return
    }
    if (screenLocked()) {
      voiceLog('skip play (locked)')
      resolve()
      return
    }
    const volume = loadSettings().voiceVolume
    const target = Math.abs(volume - 1) < 0.005 ? wav : scaledVoiceWav(wav, volume)
    const safe = target.replace(/'/g, "''")
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `$p = New-Object Media.SoundPlayer '${safe}'; $p.Load(); $p.PlaySync()`,
      ],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let err = ''
    activePlayers.add(child)
    holdMic(child)
    if (child.stderr) child.stderr.on('data', (data) => { err += String(data) })
    child.on('error', (error) => {
      activePlayers.delete(child)
      releaseMic(child)
      voiceLog(`play failed: ${error?.message ?? error}`)
      resolve()
    })
    child.on('exit', (code) => {
      activePlayers.delete(child)
      releaseMic(child)
      if (code !== 0) voiceLog(`play failed (exit ${code}): ${err.trim().slice(0, 160)}`)
      resolve()
    })
  })
}

// --- local voice (GPT-SoVITS, the pet's own cloned voice) -------------------
// Rendering runs in a long-lived python worker so the weights load once. Every
// line is cached by (voice, text, params); a repeated phrase plays instantly,
// a fresh one is rendered in the background (~20-60s on this machine).
const LOCAL_TTS_SCRIPT = fileURLToPath(new URL('./tts_local.py', import.meta.url))
const LOCAL_TTS_DIR = join(TOUCH_DIR, 'tts-local')
const LOCAL_TTS_CFG = join(TOUCH_DIR, 'local_tts.json')
const LOCAL_TTS_TIMEOUT_MS = 300_000
const DFY_LOCAL_TTS_PHRASES = [
  '在，说。',
  '戳我干嘛？',
  '来抓我呀！',
  '在呢！',
  '闪耀吧！',
  '哼，有点意思~',
  '大小姐驾到，统统闪开！',
  '你在忙，我安静点…',
  '在呢，随叫随到。',
]
const SSX_LOCAL_TTS_PHRASES = [
  '本小姐听着呢。',
  '干嘛戳本小姐？',
  '来抓我呀！',
  '本小姐在此！',
  '闪耀吧！',
  '哼，有点意思~',
  '大小姐驾到，统统闪开！',
  '你在忙，本小姐安静一点…',
  '本小姐在这儿，随叫随到。',
]
let LOCAL_TTS_PHRASES = DFY_LOCAL_TTS_PHRASES
let localTtsChild = null
let localTtsReady = null
let localTtsSeq = 0
const localTtsWaiters = new Map()
let localTtsChain = Promise.resolve()
let localTtsWarmTimer = null
let pluginDisposed = false

function localTtsConfig() {
  const fallback = { enabled: true, ref: '', prompt: '', temp: 0.75, topk: 15, speed: 1.03 }
  try {
    const raw = JSON.parse(readFileSync(LOCAL_TTS_CFG, 'utf8'))
    if (raw && typeof raw === 'object') return { ...fallback, ...raw }
  } catch {
    // no config yet: defaults live in tts_local.py
  }
  return fallback
}

function localTtsKey(text, tag = '') {
  const cfg = localTtsConfig()
  return createHash('sha1')
    .update(JSON.stringify([text, cfg.ref, cfg.prompt, cfg.temp, cfg.topk, cfg.speed, tag]))
    .digest('hex')
    .slice(0, 16)
}

function localTtsPath(text, tag = '') {
  mkdirSync(LOCAL_TTS_DIR, { recursive: true })
  return join(LOCAL_TTS_DIR, `${localTtsKey(text, tag)}.wav`)
}

function voiceCacheTag(voiceId) {
  const id = String(voiceId || '')
  if (!id) return ''
  const voice = loadVoices().find((item) => item.id === id)
  if (!voice) return id
  const sig = createHash('sha1').update(String(voice.ref || '') + '|' + String(voice.prompt || '')).digest('hex').slice(0, 8)
  return id + ':' + sig
}

function loadVoices() {
  try {
    const list = JSON.parse(readFileSync(VOICES_FILE, 'utf8'))
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function saveVoices(list) {
  mkdirSync(VOICE_DIR, { recursive: true })
  writeFileSync(VOICES_FILE, JSON.stringify(list, null, 2), 'utf8')
}

function voicePrep(fileIn, fileOut) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(pythonExe(), [VOICE_PREP_SCRIPT, fileIn, fileOut], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      })
    } catch (error) {
      resolve({ ok: false, err: String(error?.message ?? error) })
      return
    }
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += String(chunk) })
    child.stderr.on('data', (chunk) => { err += String(chunk) })
    child.on('error', (error) => resolve({ ok: false, err: String(error?.message ?? error) }))
    child.on('exit', () => {
      const line = out.trim().split('\n').filter(Boolean).pop()
      if (line) {
        try { resolve(JSON.parse(line)); return } catch {}
      }
      resolve({ ok: false, err: (err || 'audio prep failed').trim().slice(-300) })
    })
  })
}

async function voiceUpload(parsed) {
  try {
    const data = String(parsed?.data || '')
    const filename = String(parsed?.filename || 'upload')
    if (!data) return { ok: false, message: '没有收到音频数据' }
    let buf
    try { buf = Buffer.from(data, 'base64') } catch { return { ok: false, message: '音频数据损坏' } }
    if (!buf.length) return { ok: false, message: '音频是空的' }
    if (buf.length > 32 * 1024 * 1024) return { ok: false, message: '文件太大（上限 32MB）' }
    mkdirSync(VOICE_DIR, { recursive: true })
    const id = 'v' + Date.now().toString(36)
    const ext = (filename.match(/\.[a-z0-9]+$/i)?.[0] || '.bin').toLowerCase()
    const src = join(VOICE_DIR, id + '-src' + ext)
    writeFileSync(src, buf)
    const ref = join(VOICE_DIR, id + '.wav')
    const prep = await voicePrep(src, ref)
    if (!prep || !prep.ok) {
      rm(src, { force: true }).catch(() => {})
      rm(ref, { force: true }).catch(() => {})
      const msg = prep?.err === 'too long'
        ? '音频超过 2 分钟，换一段短一点的'
        : '音频处理失败：' + (prep?.err || '未知错误')
      return { ok: false, message: msg }
    }
    rm(src, { force: true }).catch(() => {})
    const list = loadVoices()
    const name = (filename.replace(/\.[^.]+$/, '') || '新音色').trim().slice(0, 20)
    list.push({
      id,
      name: name || '新音色',
      ref,
      prompt: String(prep.text || '').trim().slice(0, 120),
      duration: prep.duration,
      createdAt: new Date().toISOString(),
    })
    saveVoices(list)
    voiceLog('voice uploaded: ' + id + ' ' + prep.duration + 's prompt=' + JSON.stringify(String(prep.text || '').slice(0, 40)))
    return { ok: true, id, name: list[list.length - 1].name, duration: prep.duration, text: String(prep.text || '') }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

function voiceRename(parsed) {
  const id = String(parsed?.id || '')
  const list = loadVoices()
  const hit = list.find((item) => item.id === id)
  if (!hit) return { ok: false, message: '没找到这个音色' }
  if (typeof parsed?.name === 'string' && parsed.name.trim()) hit.name = parsed.name.trim().slice(0, 20)
  if (typeof parsed?.prompt === 'string') hit.prompt = parsed.prompt.trim().slice(0, 200)
  saveVoices(list)
  if (String(loadSettings().voiceName || '') === 'local:' + id) {
    warmState.voice = ''
    warmLocalVoice()
  }
  return { ok: true, id, name: hit.name, prompt: hit.prompt || '' }
}

function voiceDelete(parsed) {
  const id = String(parsed?.id || '')
  const list = loadVoices()
  const index = list.findIndex((item) => item.id === id)
  if (index < 0) return { ok: false, message: '没找到这个语音包' }
  const [hit] = list.splice(index, 1)
  const baseDir = resolve(VOICE_DIR)
  const inside = (target) => {
    const abs = resolve(target)
    return abs === baseDir || abs.startsWith(baseDir + '\\') || abs.startsWith(baseDir + '/')
  }
  try {
    if (hit.ref && inside(hit.ref)) rmSync(resolve(hit.ref), { force: true })
  } catch (error) {
    voiceLog('voice delete ref cleanup failed: ' + String(error?.message ?? error))
  }
  try {
    const dir = resolve(VOICE_DIR, id)
    if (inside(dir) && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  } catch (error) {
    voiceLog('voice delete dir cleanup failed: ' + String(error?.message ?? error))
  }
  saveVoices(list)
  if (String(loadSettings().voiceName || '') === 'local:' + id) {
    saveSettings({ voiceName: 'zh-CN-XiaoxuanNeural' })
  }
  voiceLog('voice deleted: ' + hit.name + ' (' + id + ')')
  return { ok: true, id, name: hit.name }
}

function stopLocalWorker() {
  if (localTtsChild) {
    try {
      localTtsChild.kill()
    } catch {}
  }
  localTtsChild = null
  localTtsReady = null
  for (const waiter of localTtsWaiters.values()) waiter.reject(new Error('worker stopped'))
  localTtsWaiters.clear()
}

function ensureLocalWorker() {
  if (pluginDisposed) return Promise.reject(new Error('local voice disposed'))
  if (localTtsReady) return localTtsReady
  localTtsReady = new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(pythonExe(), [LOCAL_TTS_SCRIPT], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', CUDAGraph: '0' },
      })
    } catch (error) {
      localTtsReady = null
      reject(error)
      return
    }
    localTtsChild = child
    let booted = false
    if (child.stdin) {
      child.stdin.on('error', (error) => {
        voiceLog('local voice stdin error: ' + (error && error.message ? error.message : error))
      })
    }
    const bootTimer = setTimeout(() => {
      if (!booted) {
        voiceLog('local voice: model load timeout')
      }
    }, LOCAL_TTS_TIMEOUT_MS)
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const raw = String(line).trim()
      if (!raw.startsWith('{')) return
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (msg.ready) {
        booted = true
        clearTimeout(bootTimer)
        voiceLog(`local voice ready (${msg.device}${msg.gpu ? ` ${msg.gpu}` : ''}, ${msg.loadMs}ms)`)
        resolve(child)
        return
      }
      if (msg.ready === false) {
        voiceLog(`local voice load failed: ${msg.error ?? 'unknown'}`)
        reject(new Error(String(msg.error ?? 'load failed')))
        return
      }
      const waiter = localTtsWaiters.get(msg.id)
      if (!waiter) return
      localTtsWaiters.delete(msg.id)
      if (msg.ok) waiter.resolve(msg)
      else waiter.reject(new Error(String(msg.err ?? 'render failed')))
    })
    child.stderr.on('data', (data) => {
      const text = String(data).trim()
      if (text) voiceLog(`local voice: ${text.slice(0, 300)}`)
    })
    child.on('error', (error) => {
      clearTimeout(bootTimer)
      voiceLog(`local voice spawn failed: ${error?.message ?? error}`)
      localTtsChild = null
      localTtsReady = null
      reject(error)
    })
    child.on('exit', (code) => {
      clearTimeout(bootTimer)
      if (localTtsChild === child) {
        localTtsChild = null
        localTtsReady = null
      }
      for (const waiter of localTtsWaiters.values()) waiter.reject(new Error(`worker exited ${code}`))
      localTtsWaiters.clear()
      if (!booted) reject(new Error(`worker exited ${code}`))
    })
  })
  return localTtsReady
}

function renderLocalVoice(text, voiceId = '') {
  const voice = voiceId ? loadVoices().find((item) => item.id === voiceId) : null
  const tag = voice ? voiceCacheTag(voice.id) : ''
  const cacheKey = localTtsPath(text, tag)
  const fixed = isFixedVoiceLine(text)
  // 固定台词存硬盘（预热一次，重启后直接读盘，不占内存）
  if (fixed && existsSync(cacheKey)) return Promise.resolve(cacheKey)
  // 临时新台词（屏幕识别、动态气泡、自述等）只存内存
  if (!fixed) {
    const hit = memGet(cacheKey)
    if (hit) return Promise.resolve(hit)
  }
  return ensureLocalWorker().then(
    (child) =>
      new Promise((resolve, reject) => {
        const id = ++localTtsSeq
        const cfg = localTtsConfig()
        mkdirSync(LOCAL_TTS_DIR, { recursive: true })
        const out = fixed ? cacheKey : join(LOCAL_TTS_DIR, `_mem_${process.pid}_${id}.wav`)
        const timer = setTimeout(() => {
          localTtsWaiters.delete(id)
          if (!fixed) { try { rmSync(out, { force: true }) } catch (e) {} }
          reject(new Error('render timeout'))
        }, LOCAL_TTS_TIMEOUT_MS)
        localTtsWaiters.set(id, {
          resolve: (msg) => {
            clearTimeout(timer)
            const result = msg.out || out
            if (fixed) {
              resolve(result)
              return
            }
            try {
              const buf = readFileSync(result)
              memPut(cacheKey, buf)
              resolve(buf)
            } catch (e) {
              resolve(result)
            } finally {
              try { rmSync(result, { force: true }) } catch (e) {}
            }
          },
          reject: (error) => {
            clearTimeout(timer)
            if (!fixed) { try { rmSync(out, { force: true }) } catch (e) {} }
            reject(error)
          },
        })
        if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
          clearTimeout(timer)
          localTtsWaiters.delete(id)
          reject(new Error('local voice worker stdin closed'))
          return
        }
        try {
          child.stdin.write(
            `${JSON.stringify({ id, text, out, temp: cfg.temp, topk: cfg.topk, speed: cfg.speed, ref: voice ? voice.ref : undefined, prompt: voice && voice.prompt ? voice.prompt : undefined })}\n`,
          )
        } catch (error) {
          clearTimeout(timer)
          localTtsWaiters.delete(id)
          reject(error)
        }
      }),
  )
}

function speakEdgeFallback(text, token) {
  const clean = String(text || '').trim()
  if (!clean || screenLocked() || guardBlocked()) return Promise.resolve()
  if (typeof token === 'number' && token !== speakSeq) {
    voiceLog('local voice stale, skipped: ' + text)
    return Promise.resolve()
  }
  const voice = String(loadSettings().voiceName || '')
  const voiceName = voice.startsWith('local:') ? VOICE_PRESETS.xiaoxuan.name : voice
  voiceLog(`spoken (edge fallback): ${clean}`)
  return new Promise((resolve) => {
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', VOICE_SCRIPT, '-Text', clean, '-Engine', 'edge',
        '-Voice', voiceName, '-Port', String(hostPort() ?? ''),
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      activePlayers.add(child)
      holdMic(child)
      child.stdout.on('data', (data) => {
        const line = String(data).trim()
        if (line) voiceLog(`engine: ${line}`)
      })
      child.on('error', (error) => {
        activePlayers.delete(child)
        releaseMic(child)
        voiceLog(`edge fallback spawn failed: ${error?.message ?? error}`)
        resolve()
      })
      child.on('exit', () => {
        activePlayers.delete(child)
        releaseMic(child)
        suppressHeardUntil = Math.max(suppressHeardUntil, Date.now() + 700)
        resolve()
      })
    } catch (error) {
      voiceLog(`edge fallback spawn failed: ${error?.message ?? error}`)
      resolve()
    }
  })
}

// --- in-memory hot layer for the current cloned voice (hybrid with disk cache)
const LOCAL_MEM_CAP = 96 * 1024 * 1024
const localMemCache = new Map()
let localMemBytes = 0

function memGet(key) {
  const hit = localMemCache.get(key)
  if (!hit) return undefined
  localMemCache.delete(key)
  localMemCache.set(key, hit)
  return hit
}

function memPut(key, buf) {
  if (!buf || !buf.length) return
  const old = localMemCache.get(key)
  if (old) {
    localMemBytes -= old.length
    localMemCache.delete(key)
  }
  localMemCache.set(key, buf)
  localMemBytes += buf.length
  while (localMemBytes > LOCAL_MEM_CAP && localMemCache.size > 1) {
    const first = localMemCache.entries().next().value
    localMemCache.delete(first[0])
    localMemBytes -= first[1].length
  }
}

function scaleWavBuffer(src, volume) {
  if (!(volume > 0) || Math.abs(volume - 1) < 0.005) return src
  const copy = Buffer.from(src)
  let pos = 12
  while (pos + 8 <= copy.length) {
    const id = copy.toString('ascii', pos, pos + 4)
    const size = copy.readUInt32LE(pos + 4)
    if (id === 'data') {
      const end = Math.min(copy.length, pos + 8 + size)
      for (let i = pos + 8; i + 1 < end; i += 2) {
        const v = Math.round(copy.readInt16LE(i) * volume)
        copy.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i)
      }
      break
    }
    pos += 8 + size + (size % 2)
  }
  return copy
}

function playWavBuffer(buf) {
  return new Promise((resolve) => {
    if (guardBlocked()) {
      voiceLog('skip play (guard)')
      resolve()
      return
    }
    const script = "[Console]::InputEncoding=[Text.Encoding]::ASCII;$b64=[Console]::In.ReadToEnd();$b=[Convert]::FromBase64String($b64);$s=New-Object IO.MemoryStream(,$b);$p=New-Object Media.SoundPlayer($s);$p.Load();$p.PlaySync()"
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    activePlayers.add(child)
    holdMic(child)
    // Killing this player (preemption/stop) while the base64 WAV is still being
    // written makes Node emit an async 'error' (write EOF) on child.stdin.
    // Without a listener that becomes an uncaught exception and kills the host.
    if (child.stdin) {
      child.stdin.on('error', (error) => {
        voiceLog('play stdin error: ' + (error && error.message ? error.message : error))
      })
    }
    if (child.stderr) child.stderr.on('data', (data) => { err += String(data) })
    child.on('error', (error) => {
      activePlayers.delete(child)
      releaseMic(child)
      voiceLog('play failed: ' + (error && error.message ? error.message : error))
      resolve()
    })
    child.on('exit', (code) => {
      activePlayers.delete(child)
      releaseMic(child)
      if (code !== 0) voiceLog('play failed (exit ' + code + '): ' + String(err).trim().slice(0, 160))
      resolve()
    })
    try {
      child.stdin.write(buf.toString('base64'))
      child.stdin.end()
    } catch (error) {
      try { child.kill() } catch (e) {}
      voiceLog('play write failed: ' + (error && error.message ? error.message : error))
      resolve()
    }
  })
}

function playWavHot(wav, volume) {
  try {
    let buf = memGet(wav)
    if (!buf) {
      buf = readFileSync(wav)
      memPut(wav, buf)
    }
    return playWavBuffer(scaleWavBuffer(buf, volume))
  } catch (error) {
    voiceLog('hot play fallback: ' + (error && error.message ? error.message : error))
    return playWavHot(wav, loadSettings().voiceVolume)
  }
}

function pickCachedLine(pool) {
  const vName = String(loadSettings().voiceName || '')
  const vId = vName.startsWith('local:') ? vName.slice(6) : ''
  const voice = vId && vId !== 'ssx' ? vId : ''
  const tag = voiceCacheTag(voice)
  const hits = (pool || []).filter((l) => {
    try { return existsSync(localTtsPath(l, tag)) } catch { return false }
  })
  return hits.length ? pick(hits) : ''
}

function speakLocal(text, token) {
  const voiceName = String(loadSettings().voiceName || '')
  const voiceId = voiceName.startsWith('local:') ? voiceName.slice(6) : ''
  const play = (wav) => {
    if (typeof token === 'number' && token !== speakSeq) {
      voiceLog('local voice stale, skipped: ' + text)
      return undefined
    }
    // Suppression must start when the audio actually plays, not when the
    // render was requested: a local line can take 20-60 s to synthesise, so
    // the window opened at request time has long expired by then.
    const duration = wavDurationMs(wav)
    suppressHeardUntil = Math.max(suppressHeardUntil, Date.now() + duration + 900)
    if (Buffer.isBuffer(wav)) {
      return playWavBuffer(scaleWavBuffer(wav, loadSettings().voiceVolume))
    }
    return playWav(wav)
  }
  const wantVoice = voiceId && voiceId !== 'ssx' ? voiceId : ''
  return renderLocalVoice(text, wantVoice)
    .then((wav) => {
      if (pluginDisposed) return undefined
      if (typeof token === 'number' && token !== speakSeq) {
        voiceLog('local voice stale, skipped: ' + text)
        return undefined
      }
      return play(wav)
    })
    .catch((error) => {
      if (pluginDisposed) return undefined
      const msg = String(error?.message ?? error)
      if (/worker (stopped|exited)/.test(msg)) {
        voiceLog(`local voice retry after: ${msg}`)
        return renderLocalVoice(text, wantVoice)
          .then((wav) => {
            if (pluginDisposed) return undefined
            if (typeof token === 'number' && token !== speakSeq) {
              voiceLog('local voice stale, skipped: ' + text)
              return undefined
            }
            return play(wav)
          })
          .catch((error2) => {
            const msg2 = String(error2?.message ?? error2)
            voiceLog(`local voice failed: ${msg2}`)
            return speakEdgeFallback(text, token)
          })
      }
      if (/CUDA|Accelerator|out of memory/i.test(msg)) {
        voiceLog('local voice cuda error, restarting worker: ' + msg)
        stopLocalWorker()
        localPreloadFailAt = 0
        if (!localTtsWarmTimer) warmLocalVoice()
      }
      voiceLog(`local voice failed: ${msg}`)
      return speakEdgeFallback(text, token)
    })
}

function warmVoiceQueue() {
  const warmName = String(loadSettings().voiceName || '')
  const warmRaw = warmName.startsWith('local:') ? warmName.slice(6) : ''
  const warmVoice = warmRaw && warmRaw !== 'ssx' ? warmRaw : ''
  const lines = [...fixedVoiceLineSet()]
  const tag = voiceCacheTag(warmVoice)
  const pending = lines.filter((line) => !existsSync(localTtsPath(line, tag)))
  return { voice: warmVoice, tag, pending, total: lines.length }
}

// 固定台词：写死/配置里的句子，渲染一次存硬盘，预加载便宜且不常驻内存。
// 其它（OCR 读屏、动态气泡、自述）按需渲染，只进内存 LRU。
function fixedVoiceLineSet() {
  return new Set(
    [
      ...dshPetWorkStatusLines(),
      ...PET_LINES,
      ...LOCAL_TTS_PHRASES,
      ...THROW_LINES,
      ...BOUNCE_LINES,
      ...DROP_LINES,
      ...SWING_LINES,
      ...PET_OOPS,
      ...DSH_PET_INTERACTION_LINES,
      ...(ACK_LINE ? [ACK_LINE] : []),
    ]
      .map((line) => String(line ?? '').trim())
      .filter(Boolean),
  )
}

function isFixedVoiceLine(text) {
  return fixedVoiceLineSet().has(String(text ?? '').trim())
}

// 工作状态气泡文案（dsh-pet main-config.jsonc 的 workStatusTexts）：语音预热时也把
// 这些固定句子预渲染，回答气泡时可以直接念出来。
const DSH_PET_MAIN_CONFIG = join(homedir(), '.dsh', 'dsh-pet', 'main-config.jsonc')
function dshPetWorkStatusLines() {
  try {
    const raw = readFileSync(DSH_PET_MAIN_CONFIG, 'utf8')
    const keyAt = raw.indexOf('"workStatusTexts"')
    if (keyAt < 0) return []
    const start = raw.indexOf('[', keyAt)
    if (start < 0) return []
    let depth = 0
    let inStr = false
    let esc = false
    let end = -1
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === '[') depth += 1
      else if (ch === ']') { depth -= 1; if (depth === 0) { end = i; break } }
    }
    if (end < 0) return []
    const arr = JSON.parse(raw.slice(start, end + 1))
    if (!Array.isArray(arr)) return []
    const lines = []
    for (const group of arr) {
      if (!Array.isArray(group)) continue
      for (const item of group) {
        const text = String(item ?? '').trim()
        if (text) lines.push(text)
      }
    }
    return lines
  } catch {
    return []
  }
}

let localPreloadBusy = false
let localPreloadFailAt = 0

function warmLocalVoice() {
  if (pluginDisposed) return
  if (localTtsWarmTimer) return
  const tick = () => {
    if (pluginDisposed) {
      localTtsWarmTimer = null
      return
    }
    // Never let background warming queue in front of a live line the user is
    // waiting for (the worker renders one at a time, ~20 s each).
    if (localTtsWaiters.size > 0 || Date.now() < suppressHeardUntil || Date.now() - lastInteractionAt < 5_000) {
      localTtsWarmTimer = setTimeout(tick, 5000)
      localTtsWarmTimer.unref?.()
      return
    }
    const queue = warmVoiceQueue()
    const queueKey = queue.voice + '|' + queue.tag
    if (warmState.voice !== queueKey) {
      warmState.voice = queueKey
      warmState.done = 0
      warmState.finishedAt = 0
      warmState.running = false
    }
    if (!queue.pending.length) {
      if (warmState.running) {
        warmState.running = false
        warmState.finishedAt = Date.now()
        voiceLog(`local voice warm finished: ${warmState.done} lines`)
        if (warmState.notify) {
          warmState.notify = false
          petSay(`预渲染完成，${warmState.done} 句都备好啦`, '点击回应-开心跃动', 2600).catch(() => {})
        }
      }
      // Even when every warm line is already cached, keep the local TTS
      // worker loaded so the first fresh line does not pay a 5-60 s cold
      // start (observed 2026-12-16: after restart the worker was not
      // started until the first uncached line, adding ~36 s).
      const st = loadSettings()
      const wantLocal = Boolean(st.voiceEnabled) && String(st.voiceName || '').startsWith('local:')
      if (wantLocal && !localTtsChild && !localTtsReady && !localPreloadBusy && Date.now() - localPreloadFailAt > 30_000) {
        localPreloadBusy = true
        ensureLocalWorker()
          .then(() => voiceLog('local voice preloaded'))
          .catch((error) => {
            localPreloadFailAt = Date.now()
            voiceLog(`local voice preload failed: ${error?.message ?? error}`)
          })
          .finally(() => {
            localPreloadBusy = false
          })
        if (!pluginDisposed) {
          localTtsWarmTimer = setTimeout(tick, 15000)
          localTtsWarmTimer.unref?.()
        }
        return
      }
      localTtsWarmTimer = null
      return
    }
    if (!warmState.running) {
      warmState.running = true
      warmState.total = queue.pending.length + warmState.done
      warmState.startedAt = Date.now()
      warmState.finishedAt = 0
      voiceLog(`local voice warm start: ${queue.pending.length} lines`)
    }
    const pending = queue.pending[0]
    renderLocalVoice(pending, queue.voice)
      .then(() => {
        warmState.done += 1
        voiceLog(`local voice warmed: ${pending}`)
      })
      .catch((error) => voiceLog(`local voice warm failed: ${error?.message ?? error}`))
      .finally(() => {
        if (!pluginDisposed) {
          localTtsWarmTimer = setTimeout(tick, 1500)
          localTtsWarmTimer.unref?.()
        }
      })
  }
  localTtsWarmTimer = setTimeout(tick, 1500)
  localTtsWarmTimer.unref?.()
}

// The local voice model stays resident (~1.7 GB VRAM). Give it back while a
// game owns the GPU or when free VRAM gets tight; the worker is restarted
// lazily by the next renderLocalVoice() call.
let localGuardTimer = null

function startLocalVoiceGuard() {
  if (pluginDisposed) return
  if (localGuardTimer) return
  localGuardTimer = setInterval(async () => {
    try {
      if (pluginDisposed) return
      if (!localTtsChild || activePlayers.size > 0 || localTtsWaiters.size > 0) return
      const fg = await getForeground().catch(() => null)
      const game = fg && classifyForeground(fg).category === '游戏'
      let free = null
      try {
        const { stdout } = await execFileAsync(
          'nvidia-smi',
          ['--query-gpu=memory.free', '--format=csv,noheader,nounits'],
          { timeout: 6000, windowsHide: true },
        )
        free = Number(String(stdout).trim())
      } catch {
        // no nvidia-smi: rely on the foreground check only
      }
      if (Number.isFinite(free) && free < 200 && Date.now() - lastInteractionAt > 600_000) {
        voiceLog(`local voice released (free ${free} MiB, idle)`)
        stopLocalWorker()
      }
    } catch (error) {
      voiceLog(`local voice guard failed: ${error?.message ?? error}`)
    }
  }, 30_000)
  localGuardTimer.unref?.()
}

function stopLocalVoiceGuard() {
  if (localGuardTimer) clearInterval(localGuardTimer)
  localGuardTimer = null
}

function scheduleNextSing() {
  const span = SING_COOLDOWN_MAX_MS - SING_COOLDOWN_MIN_MS
  nextSingAt = Date.now() + SING_COOLDOWN_MIN_MS + Math.random() * span
}

async function singOnce(songId, why = 'user', modeOverride = '') {
  if (!loadSettings().singEnabled) {
    voiceLog('skip sing: disabled by setting')
    return false
  }
  if (screenLocked()) {
    voiceLog('skip sing: screen locked')
    scheduleNextSing()
    return false
  }
  if (guardBlocked()) {
    voiceLog('skip sing: guard active')
    scheduleNextSing()
    return false
  }
  if (activePlayers.size > 0) {
    // it is already talking: do not start a song on top of that
    voiceLog('skip sing: voice busy')
    scheduleNextSing()
    return false
  }
  const ids = Object.keys(SING_SONGS)
  const id = songId && SING_SONGS[songId] ? songId : pick(ids)
  const settings = loadSettings()
  const mode = modeOverride || settings.singMode || 'hum'
  const rawVoice = settings.voiceName || 'zh-TW-HsiaoYuNeural'
  // 唱歌的「人声」模式用 Edge 真人声逐字配旋律；说话用的本地克隆音色不适合逐字变调唱。
  const voice = rawVoice.startsWith('local:') ? 'zh-CN-XiaoyiNeural' : rawVoice
  let wav
  try {
    wav = await prepareSong(id, mode, voice)
  } catch (error) {
    voiceLog(`sing render failed (${mode}): ${error?.message ?? error}`)
    if (mode === 'voice') {
      // voice mode needs the network + extra deps; never leave the user silent
      try {
        wav = await prepareSong(id, 'hum')
      } catch (fallbackError) {
        voiceLog(`sing hum fallback failed: ${fallbackError?.message ?? fallbackError}`)
        return false
      }
    } else {
      return false
    }
  }
  lastSingAt = Date.now()
  singingUntil = lastSingAt + SING_LAST_MS
  speakSeq += 1
  clearPendingSpeech()
  rememberEvent('sing', SING_SONGS[id] ?? '')
  suppressHeardUntil = Math.max(suppressHeardUntil, singingUntil)
  voiceLog(`sing (${why}, ${mode}${mode === 'voice' ? `/${voice}` : ''}): ${id}`)
  await petSay(`♪ ${SING_SONGS[id]}`, '点击回应-开心跃动', 5000)
  await playWav(wav)
  scheduleNextSing()
  return true
}

function startSingLoop() {
  if (singTimer) return
  if (!nextSingAt) scheduleNextSing()
  singTimer = setInterval(async () => {
    try {
      const settings = loadSettings()
      if (!settings.enabled || !settings.singEnabled) return
      if (Date.now() < nextSingAt || Date.now() < suppressHeardUntil) return
      const hour = new Date().getHours()
      if (hour < 8 || hour >= 22) return
      const idle = await getIdleMs().catch(() => 0)
      if (idle < SING_IDLE_MS) return
      const media = await mediaSessions(true).catch(() => [])
      if (media.some((item) => /playing/i.test(item.status))) return
      const fg = await getForeground().catch(() => null)
      if (fg && classifyForeground(fg).category === '游戏') return
      await singOnce('', 'idle')
    } catch (error) {
      voiceLog(`sing loop failed: ${error?.message ?? error}`)
    }
  }, 300_000)
  if (typeof singTimer.unref === 'function') singTimer.unref()
}

function stopSingLoop() {
  if (singTimer) clearInterval(singTimer)
  singTimer = null
}

function startVoiceLoop() {
  if (voiceTimer) return
  if (!loadSettings().voiceEnabled) return
  voiceState = { primed: false, counter: '', text: '', workCounter: '', workTask: '' }
  voiceTimer = setInterval(async () => {
    try {
      if (!loadSettings().voiceEnabled) {
        stopVoiceLoop()
        return
      }
      const say = await petSayState()
      if (!say) return
      const counter = String(say.counter ?? '')
      const text = String(say.text ?? '')
      const workCounter = String(say.workCounter ?? '')
      const workTask = String(say.workTask ?? '').trim()
      if (!voiceState.primed) {
        voiceState = { primed: true, counter, text, workCounter, workTask }
        return
      }
      const now = Date.now()
      const sayText = String(text).replace(/ 屏幕上写着「.*」$/, '').trim().slice(0, 80)
      const changed = counter !== voiceState.counter || text !== voiceState.text
      voiceState.counter = counter
      voiceState.text = text
      const repeatSay = sayText === lastSaySpokenText && now - lastSaySpokenAt < 800
      if (changed && sayText && !repeatSay) {
        lastSaySpokenText = sayText
        lastSaySpokenAt = now
        rememberEvent('say', sayText)
        speakText(sayText, { priority: DSH_PET_INTERACTION_LINES.includes(sayText) ? 'interaction' : 'user' })
      }
      if (
        now - lastHelperBubbleAt > 15000 &&
        workTask &&
        workTask !== voiceState.workTask &&
        now - lastWorkSpeakAt > 5000 &&
        !(workTask === lastWorkSpokenText && now - lastWorkSpokenAt < 5000)
      ) {
        lastWorkSpokenText = workTask
        lastWorkSpokenAt = now
        lastWorkSpeakAt = now
        speakText(workTask.slice(0, 60))
      }
      voiceState.workCounter = workCounter
      voiceState.workTask = workTask
    } catch (error) {
      voiceLog(`poll failed: ${error?.message ?? error}`)
    }
  }, VOICE_POLL_MS)
  if (typeof voiceTimer.unref === 'function') voiceTimer.unref()
}

function stopVoiceLoop() {
  if (voiceTimer) clearInterval(voiceTimer)
  voiceTimer = null
}

// ---------------------------------------------------------------------------
// voice commands: listen to the microphone, answer "xiaoyu shoudao", act
// ---------------------------------------------------------------------------

let listener = null
let listenerRL = null
let lastWakeAt = 0
let lastAckAt = 0
let suppressHeardUntil = 0
let listenerLogAt = 0

function listenerLog(line) {
  const now = Date.now()
  if (now - listenerLogAt < 2000) return
  listenerLogAt = now
  try {
    appendFileSync(VOICE_LOG, `${new Date().toISOString()} listen: ${String(line).slice(0, 300)}\n`)
  } catch {}
}

function readListenerLock() {
  try { return JSON.parse(readFileSync(LISTENER_LOCK, 'utf8')) } catch { return null }
}
function lockAlive(d) {
  if (!d || !d.pid) return false
  if (Date.now() - Number(d.at || 0) > 120_000) return false
  try { process.kill(Number(d.pid), 0); return true } catch { return false }
}
function writeListenerLock(pid) {
  try { writeFileSync(LISTENER_LOCK, JSON.stringify({ pid, at: Date.now() })) } catch {}
}
function clearListenerLock(pid) {
  try { const d = readListenerLock(); if (d && String(d.pid) === String(pid)) unlinkSync(LISTENER_LOCK) } catch {}
}

function pythonExe() {
  const candidates = [process.env.DSH_PYTHON, 'D:\\Python312\\python.exe', 'python']
  for (const candidate of candidates) {
    if (candidate && (candidate === 'python' || existsSync(candidate))) return candidate
  }
  return 'python'
}

function startListener() {
  if (pluginDisposed) return false
  if (listener) return true
  if (!loadSettings().listenEnabled) return false
  const lock = readListenerLock()
  if (lock && lockAlive(lock)) { listenerLog('skip spawn: another listener is running'); return false }
  try {
    const useVosk = existsSync(VOSK_SCRIPT) && existsSync(VOSK_MODEL)
    const command = useVosk ? pythonExe() : 'powershell.exe'
    const args = useVosk
      ? [VOSK_SCRIPT]
      : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LISTEN_SCRIPT]
    listener = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    listenerLog(`spawn failed: ${error?.message ?? error}`)
    return false
  }
  writeListenerLock(listener.pid)
  const myPid = listener.pid
  listener.on('error', (error) => {
    listenerLog(`listener spawn error: ${error?.message ?? error}`)
    clearListenerLock(myPid)
    listener = null
  })
  listenerRL = createInterface({ input: listener.stdout })
  listenerRL.on('line', (line) => {
    const text = String(line)
    if (text.startsWith('HEARD	')) { listenerLog('heard: ' + text.slice(6)); handleHeard(text.slice(6)) }
    else if (text.startsWith('CMD	')) { listenerLog('cmd: ' + text.slice(4)); handleHeard(text.slice(4), true) }
    else if (text === 'LISTEN_READY') listenerLog('listener ready')
    else if (text.startsWith('WAKE\t')) {
      onWakeLine(text.slice(5)).catch((error) => listenerLog('wake handler failed: ' + String(error)))
    }
    else if (text !== 'LISTEN_READY') listenerLog(text)
  })
  listener.stderr.on('data', (data) => listenerLog(String(data).trim()))
  listener.on('exit', (code, signal) => {
    listenerLog(`listener exited code=${code} signal=${signal}`)
    clearListenerLock(myPid)
    listener = null
    if (listenerRL) {
      try { listenerRL.close() } catch {}
      listenerRL = null
    }
    if (!pluginDisposed && loadSettings().listenEnabled && micHeld.size === 0) {
      setTimeout(() => { if (loadSettings().listenEnabled && micHeld.size === 0) startListener() }, 8000)
    }
  })
  return true
}

function stopListener() {
  if (listener) {
    try { listener.kill() } catch {}
    listener = null
  }
  if (listenerRL) {
    try { listenerRL.close() } catch {}
    listenerRL = null
  }
}

let micReleaseTimer = null
const micHeld = new Set()
function holdMic(child) {
  if (!child || micHeld.has(child)) return
  micHeld.add(child)
  if (micHeld.size === 1) {
    stopListener()
    listenerLog('mic hold: listener paused for playback')
  }
}
function releaseMic(child) {
  if (child) micHeld.delete(child)
  if (micHeld.size > 0) return
  if (micReleaseTimer) clearTimeout(micReleaseTimer)
  micReleaseTimer = setTimeout(() => {
    micReleaseTimer = null
    if (pluginDisposed) return
    if (micHeld.size > 0) return
    if (loadSettings().listenEnabled) {
      listenerLog('mic release: listener resumed')
      startListener()
    }
  }, 800)
}

async function onWakeLine(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return
  if (guardBlocked()) return
  if (Date.now() < suppressHeardUntil) {
    listenerLog('wake (muted): ' + text)
    return
  }
  lastWakeAt = Date.now()
  if (Date.now() - lastAckAt < 6000) return
  lastAckAt = Date.now()
  await petSay(ACK_LINE, '点击回应-开心跃动', 1600)
  rememberEvent('wake')
}

const SELF_ECHO = /^(在，说|本小姐听着呢|大小姐驾到|闪耀吧|来抓我呀|骄兵必败|送你个轰轰烈烈的退场|小鱼收到|小[鱼余玉雨宇]收到|收到|没听清|没听清再说一遍|没听清，再说一遍|再说一遍|好[，,]?(我安静|我不捣乱|打开|给你|帮你)|我回来啦|调皮模式开啦|暂停啦|播放|下一首|上一首|帮你按个暂停|帮你开个)/
const CAPTURE_WINDOW_MS = 9000

function normAppName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\-_.·・()（）【】\[\]《》<>"'“”‘’:：,，。.!！?？/\\|]/g, '')
}

function commonSubstring(a, b) {
  let best = 0
  const prev = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    let diag = 0
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j]
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diag + 1
        if (prev[j] > best) best = prev[j]
        diag = tmp
      } else {
        prev[j] = 0
        diag = tmp
      }
    }
  }
  return best
}

// ASR output rarely matches an app name exactly ("腾讯是贫" for "腾讯视频"),
// so pick the closest scanned app instead of requiring a substring hit.
function findApp(apps, spoken) {
  const spokenNorm = normAppName(spoken)
  if (!spokenNorm) return null
  let best = null
  let bestScore = 0
  for (const app of apps) {
    const nameNorm = normAppName(app?.name)
    if (!nameNorm) continue
    let score = 0
    if (nameNorm === spokenNorm) score = 1
    else if (nameNorm.includes(spokenNorm) || spokenNorm.includes(nameNorm)) score = 0.92
    else {
      const common = commonSubstring(nameNorm, spokenNorm)
      if (common >= 2) score = (common / Math.max(2, spokenNorm.length)) * 0.9
    }
    if (score > bestScore) {
      bestScore = score
      best = app
    }
  }
  return bestScore >= 0.6 ? best : null
}

async function handleHeard(raw, fromCmd = false) {
  const text = String(raw ?? '').trim()
  if (!text) return
  if (guardBlocked()) {
    listenerLog('heard (guard muted): ' + text)
    return
  }
  // The mic also hears the pet's own TTS (and the desktop speakers). Those
  // echoes used to be executed as commands ("收到" -> "没听清，再说一遍？").
  if (!fromCmd && SELF_ECHO.test(text)) {
    listenerLog('heard (self echo): ' + text)
    return
  }
  if (!fromCmd && Date.now() - lastWakeAt < CAPTURE_WINDOW_MS) {
    listenerLog('heard (capturing, whisper handles it): ' + text)
    return
  }
  if (Date.now() < suppressHeardUntil) {
    if (!/^(打开|启动|开一下|帮我开|暂停|停一下|播放|继续|下一首|切歌|关掉调皮|打开调皮)/.test(text)) {
      listenerLog('heard (muted): ' + text)
      return
    }
  }
  const hit = text.match(/大肥[鱼腴余玉渝于雨]|大[飞菲]鱼|打肥鱼|小鱼儿|小鱼|大黄鱼|小[余玉雨宇语]/)
  if (!hit) {
    if (Date.now() - lastWakeAt < 12_000 && /^(打开|启动|开一下|帮我开|暂停|别放了|停一下|播放|继续|开始放|下一首|切歌|上一首|前一首|状态|在干嘛|你在干嘛|放音乐|来点音乐|听歌|放歌|安静|别说话|闭嘴|静音|说话|出声|别安静|关掉调皮|关闭调皮|退出调皮|别捣乱|打开调皮|调皮模式)/.test(text)) {
      return handleHeard('大肥鱼' + text)
    }
    return
  }
  lastWakeAt = Date.now()
  const command = text
    .slice(text.indexOf(hit[0]) + hit[0].length)
    .replace(/^[，,。.！!？?\s]+/, '')
    .trim()
  try {
    if (!command) {
      if (!fromCmd) await petSay(ACK_LINE, '点击回应-开心跃动', 1600)
  rememberEvent('wake')
      return
    }
    if (/^(安静|别说话|闭嘴|静音)/.test(command)) {
      saveSettings({ voiceEnabled: false })
      stopVoiceLoop()
      await petSay('行，不吵你了。')
      return
    }
    if (/^(说话|出声|别安静)/.test(command)) {
      saveSettings({ voiceEnabled: true })
      startVoiceLoop()
      await petSay('我回来啦！')
      return
    }
    if (/^(关掉调皮|关闭调皮|退出调皮|别捣乱)/.test(command)) {
      saveSettings({ enabled: false })
      stopRoam()
      stopAmbient()
      await petSay('好，不捣乱~')
      return
    }
    if (/^(打开调皮|调皮模式)/.test(command)) {
      saveSettings({ enabled: true })
      syncRoam()
      syncAmbient()
      await petSay('大小姐驾到！')
      return
    }
    if (/^(暂停|别放了|停一下)/.test(command)) {
      const app = await runningMusicApp()
      if (app) {
        await runInput('focus', { window: app.name }).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 350))
        await runInput('key', { keys: 'space' }).catch(() => {})
      } else {
        await runInput('mediakey', { keys: 'playpause' }).catch(() => {})
      }
      await petSay('先停手~')
      return
    }
    if (/^(播放|继续|开始放)/.test(command)) {
      const app = await runningMusicApp()
      if (app) await startMusicPlayback(app)
      else await runInput('mediakey', { keys: 'play' }).catch(() => {})
      await petSay('放啦~')
      return
    }
    if (/^(下一首|切歌)/.test(command)) {
      await runInput('mediakey', { keys: 'next' }).catch(() => {})
      await petSay('下一首~')
      return
    }
    if (/^(上一首|前一首)/.test(command)) {
      await runInput('mediakey', { keys: 'prev' }).catch(() => {})
      await petSay('上一首~')
      return
    }
    if (/^(状态|在干嘛|你在干嘛)/.test(command)) {
      await petSay(selfLine(), '点击回应-元气挥手', 2200)
      return
    }
    if (/^(放音乐|来点音乐|听歌|放歌)/.test(command)) {
      await playMusicNow()
      return
    }
    if (/^(唱歌|唱首歌|唱一个|唱一首|来一个歌)/.test(command)) {
      const ok = await singOnce()
      if (!ok) await petSay('嗓子不舒服，下次再唱~', '点击回应-害羞惊讶', 2000)
      return
    }
    const open = command.match(/^(打开|启动|开一下|帮我开)(.+)$/)
    if (open) {
      const name = open[2].replace(/[吧呀啊哦了。.!！\s]$/g, '').trim()
      const apps = await scanApps()
      const app = findApp(apps, name)
      if (app && launchApp(app)) {
        if (app.category === 'music') {
          await petSay(`帮你开了：${app.name}`, '点击回应-元气挥手', 1500)
          setTimeout(() => {
            void startMusicPlayback(app).then((r) => {
              voiceLog(`music press (open): ${app.name} ${r.ok ? 'started (' + r.method + ')' : 'failed (' + r.method + ')'}`)
            })
          }, 3500)
        } else {
          await petSay(`帮你开了：${app.name}`, '点击回应-元气挥手', 2000)
        }
        return
      }
      await petSay(`没找到「${name}」…`, '点击回应-害羞惊讶', 2000)
      return
    }
    await petSay('没听清，再说一遍？', '点击回应-害羞惊讶', 2200)
  } catch (error) {
    listenerLog(`command failed: ${error?.message ?? error}`)
  }
}

function setSwitch(name, on) {
  const map = {
    voice: () => {
      saveSettings({ voiceEnabled: on })
      if (on) startVoiceLoop()
      else stopVoiceLoop()
      return on ? '桌宠说话带声音了' : '桌宠已静音'
    },
    listen: () => {
      saveSettings({ listenEnabled: on })
      if (on) startListener()
      else stopListener()
      return on ? '我开始听你说话了（说「大肥鱼」唤醒）' : '我关掉耳朵了'
    },
    ambient: () => {
      saveSettings({ ambientEnabled: on })
      syncAmbient()
      return on ? '自动关怀开了' : '自动关怀关了'
    },
    pause: () => {
      saveSettings({ autoPause: on })
      return on ? '会帮你按暂停' : '不再动播放键'
    },
    open: () => {
      saveSettings({ autoOpen: on })
      return on ? '闲置时会帮你开软件' : '不再自动开软件'
    },
    context: () => {
      saveSettings({ contextEnabled: on })
      if (on) startContextLoop()
      else stopContextLoop()
      return on ? '上下文感知开了' : '上下文感知关了'
    },
    screen: () => {
      saveSettings({ readScreen: on })
      return on ? '画面内容可读了（只在前台窗口）' : '画面内容不读了'
    },
    roam: () => {
      saveSettings({ enabled: on })
      if (on) syncRoam()
      else stopRoam()
      return on ? '桌宠会自己溜达了' : '桌宠不溜达了'
    },
    sensitive: () => {
      saveSettings({ allowSensitive: on })
      return on ? '敏感软件里的安全按钮也可以点了' : '敏感软件跳过'
    },
    sing: () => {
      saveSettings({ singEnabled: on })
      if (on) {
        scheduleNextSing()
        startSingLoop()
      } else {
        stopSingLoop()
      }
      return on ? '我自己唱歌的开关开了' : '我不主动唱歌了'
    },
    guard: () => {
      saveSettings({ guardEnabled: on })
      syncGuardWatch()
      return on ? '共享屏幕/远程控制时自动静音并暂停点击：开' : '共享屏幕/远程控制保护：关'
    },
    dock: () => {
      const settings = loadSettings()
      if (!on) {
        if (settings.dockActive) queuePetRestoreCommand()
        saveSettings({ dockEnabled: false, dockActive: false, dockConfigured: false })
        if (settings.dockActive) voiceLog('dock: enabled off while docked — undocked')
        syncDockWatch()
        return '固定位置关了' + (settings.dockActive ? '，桌宠已放出来' : '')
      }
      const turningOn = settings.dockEnabled !== true
      saveSettings(turningOn ? { dockEnabled: true, dockConfigured: false, dockActive: false } : { dockEnabled: true })
      syncDockWatch()
      return '固定位置开了：请先把桌宠拖到屏幕边缘设定位置'
    },
  }
  const fn = map[name]
  return fn ? fn() : null
}

let hwCache = { at: 0, value: null }
function hardwareInfo() {
  if (hwCache.value && Date.now() - hwCache.at < 60_000) return hwCache.value
  let gpu = ''
  let vramTotal = 0
  let vramFree = 0
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], { timeout: 5000, windowsHide: true, encoding: 'utf8' })
    const line = String(out).trim().split(/\r?\n/)[0] || ''
    const parts = line.split(',').map((item) => item.trim())
    gpu = parts[0] || ''
    vramTotal = Number(parts[1]) || 0
    vramFree = Number(parts[2]) || 0
  } catch {}
  let level = 'ok'
  let hint = ''
  if (!gpu) {
    level = 'no-local'
    hint = '没检测到 NVIDIA 显卡：本地克隆音色（孙尚香 / 自定义音色）不可用，语音会退回 Edge 在线音色。'
  } else if (vramTotal < 6000) {
    level = 'slow'
    hint = '显卡 ' + gpu + ' 只有 ' + vramTotal + 'MB 显存，本地语音合成会很慢（每句约 20-60 秒）。'
  } else if (vramFree < 2000) {
    level = 'heavy'
    hint = '显存只剩 ' + vramFree + 'MB / 共 ' + vramTotal + 'MB：本地语音要占 3-4GB，开着游戏/渲染软件时会明显影响它们，建议先关本地音色或换 Edge 音色。'
  }
  hwCache = { at: Date.now(), value: { gpu, vramTotal, vramFree, level, hint } }
  return hwCache.value
}


function applyVoiceLines() {
  const ssx = String(loadSettings().voiceName || '') === 'local:ssx'
  PET_LINES = ssx ? SSX_PET_LINES : DFY_PET_LINES
  THROW_LINES = ssx ? SSX_THROW_LINES : DFY_THROW_LINES
  BOUNCE_LINES = ssx ? SSX_BOUNCE_LINES : DFY_BOUNCE_LINES
  DROP_LINES = ssx ? SSX_DROP_LINES : DFY_DROP_LINES
  SWING_LINES = ssx ? SSX_SWING_LINES : DFY_SWING_LINES
  PET_OOPS = ssx ? SSX_PET_OOPS : DFY_PET_OOPS
  LOCAL_TTS_PHRASES = ssx ? SSX_LOCAL_TTS_PHRASES : DFY_LOCAL_TTS_PHRASES
  CONTEXT_LINES = ssx ? SSX_CONTEXT_LINES : DFY_CONTEXT_LINES
  ACK_LINE = ssx ? '本小姐听着呢' : '在，说'
}

function configState() {
  const settings = loadSettings()
  applyVoiceLines()
  return {
    ok: true,
    config: {
      enabled: settings.enabled,
      privacy: settings.privacy,
      voice: settings.voiceEnabled,
      listen: settings.listenEnabled,
      ambient: settings.ambientEnabled,
      pause: settings.autoPause,
      open: settings.autoOpen,
      context: settings.contextEnabled,
      screen: settings.readScreen,
      sensitive: settings.allowSensitive,
      sing: settings.singEnabled,
      singMode: settings.singMode,
      monitor: loadMonitorEnabled(),
      monitorIntervalMs: settings.monitorIntervalMs,
      naughty: !settings.enabled ? 'off' : settings.touchEnabled ? 'full' : 'roam',
      voiceName: settings.voiceName,
      customVoices: loadVoices().map((item) => ({ id: item.id, name: item.name, prompt: item.prompt || '' })),
      builtinVoice: builtinVoiceInfo(),
      volume: settings.voiceVolume,
      selfAware: settings.selfAware,
      selfChat: settings.selfChat,
      uacAuto: settings.uacAuto,
      selfTtlHours: settings.selfTtlHours,
      selfMaxEvents: settings.selfMaxEvents,
      guard: settings.guardEnabled,
      guardActive: guardWanted() && guardActive,
      guardReasons: guardWanted() && guardActive ? guardReasons.slice() : [],
      dock: settings.dockEnabled,
      dockConfigured: settings.dockConfigured,
      dockActive: settings.dockActive,
      dockPositionMode: settings.dockPositionMode,
      dockEdge: settings.dockEdge,
      dockOffset: settings.dockOffset,
      dockIconSize: settings.dockIconSize,
      dockIconOpacity: settings.dockIconOpacity,
      dockIconStamp: dockIconStamp(),
      hw: hardwareInfo(),
      petInstall: petInstallState(),
    },
  }
}

function applyConfigPatch(patch) {
  if (typeof patch?.volume === 'number' && patch.volume >= 0 && patch.volume <= 1) {
    saveSettings({ voiceVolume: patch.volume })
  }
  if (typeof patch?.selfAware === 'boolean') {
    saveSettings({ selfAware: patch.selfAware })
    selfAwareEnabled = patch.selfAware
    if (patch.selfAware) startRecallLoop()
    else stopRecallLoop()
  }
  if (typeof patch?.selfChat === 'boolean') {
    saveSettings({ selfChat: patch.selfChat })
  }
  if (typeof patch?.uacAuto === 'boolean') {
    saveSettings({ uacAuto: patch.uacAuto })
    void applyUacAuto(patch.uacAuto)
  }
  if (typeof patch?.selfTtlHours === 'number' && SELF_TTL_HOURS.includes(patch.selfTtlHours)) {
    saveSettings({ selfTtlHours: patch.selfTtlHours })
    pruneSelfEvents()
    saveSelfState(true)
  }
  if (typeof patch?.selfMaxEvents === 'number' && SELF_MAX_EVENTS.includes(patch.selfMaxEvents)) {
    saveSettings({ selfMaxEvents: patch.selfMaxEvents })
    pruneSelfEvents()
    saveSelfState(true)
  }
  if (typeof patch?.privacy === 'number' && [1, 2, 3].includes(patch.privacy)) {
    saveSettings({ privacy: patch.privacy })
    syncRoam()
  }
  if (patch?.naughty === 'off' || patch?.naughty === 'roam' || patch?.naughty === 'full') {
    const on = patch.naughty !== 'off'
    saveSettings({ enabled: on, touchEnabled: patch.naughty === 'full' })
    if (on) syncRoam()
    else stopRoam()
    syncAmbient()
  }
  if (typeof patch?.voice === 'string') {
    if (patch.voice === 'off') {
      saveSettings({ voiceEnabled: false })
      stopVoiceLoop()
    } else {
      saveSettings({ voiceEnabled: true, voiceName: patch.voice })
      startVoiceLoop()
      if (patch.voice.startsWith('local:')) warmLocalVoice()
    }
  }
  if (typeof patch?.ambient === 'boolean') {
    saveSettings({ ambientEnabled: patch.ambient, autoOpen: patch.ambient })
    syncAmbient()
  }
  if (DOCK_EDGES.includes(patch?.dockEdge)) {
    saveSettings({ dockEdge: patch.dockEdge })
    syncDockWatch()
  }
  if (typeof patch?.dockOffset === 'number' && patch.dockOffset >= 0 && patch.dockOffset <= 1) {
    saveSettings({ dockOffset: patch.dockOffset })
    syncDockWatch()
  }
  if (typeof patch?.dockIconSize === 'number' && patch.dockIconSize >= 16 && patch.dockIconSize <= 256) {
    saveSettings({ dockIconSize: Math.round(patch.dockIconSize) })
    syncDockWatch()
  }
  if (typeof patch?.dockIconOpacity === 'number' && patch.dockIconOpacity >= 0 && patch.dockIconOpacity <= 1) {
    saveSettings({ dockIconOpacity: patch.dockIconOpacity })
    syncDockWatch()
  }
  if (typeof patch?.dockConfigured === 'boolean') {
    saveSettings({ dockConfigured: patch.dockConfigured })
    syncDockWatch()
  }
  if (patch?.dockPositionMode === 'fixed' || patch?.dockPositionMode === 'follow') {
    saveSettings({ dockPositionMode: patch.dockPositionMode })
    syncDockWatch()
  }
  if (patch?.dockIconReset === true) {
    try {
      for (const name of readdirSync(TOUCH_DIR)) {
        if (DOCK_ICON_RE.test(name)) rmSync(join(TOUCH_DIR, name), { force: true })
      }
    } catch {}
    voiceLog('dock: icon reset to default')
    syncDockWatch()
  }
  const switchMap = [
    ['enabled', 'roam'],
    ['listen', 'listen'],
    ['pause', 'pause'],
    ['open', 'open'],
    ['context', 'context'],
    ['screen', 'screen'],
    ['sensitive', 'sensitive'],
    ['sing', 'sing'],
    ['guard', 'guard'],
    ['dock', 'dock'],
  ]
  for (const [key, name] of switchMap) {
    if (typeof patch?.[key] === 'boolean') setSwitch(name, patch[key])
  }
  if (patch?.singMode === 'voice' || patch?.singMode === 'hum') {
    saveSettings({ singMode: patch.singMode })
  }
  if (typeof patch?.monitorSpeed === 'string') {
    if (patch.monitorSpeed === 'off') {
      saveMonitorEnabled(false)
      stopMonitor(false)
    } else {
      const ms = Number(patch.monitorSpeed)
      if ([1000, 5000, 10000, 30000, 60000].includes(ms)) {
        saveSettings({ monitorIntervalMs: ms })
        saveMonitorEnabled(true)
        if (monitor.running) scheduleMonitorTick(ms)
        else startMonitor()
      }
    }
  }
  if (typeof patch?.monitor === 'boolean') {
    saveMonitorEnabled(patch.monitor)
    if (patch.monitor) startMonitor()
    else stopMonitor(false)
  }
  return configState()
}

async function configRoute(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const rest = url.pathname.replace(/^\/dsh-screen-pet\/?/, '')
  const method = req.method ?? 'GET'
  const send = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }
  // DSH 0.3.x 的 webServer 默认要求认证；此路由在注册处放开为 anonymous，
  // 这里只允许本机回环请求或带登录 cookie 的浏览器请求，避免局域网无认证调用。
  const remoteAddr = req.socket?.remoteAddress ?? ''
  const isLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1'
  if (!isLoopback && !req.headers.cookie) return send(403, { ok: false, message: 'forbidden' })
  let body = ''
  if (method === 'POST' || method === 'PUT') {
    for await (const chunk of req) body += chunk
  }
  try {
    if (rest === 'config' && method === 'GET') return send(200, configState())
    if (rest === 'pet-install' && method === 'POST') return send(200, { ok: true, state: ensurePetInstalled(true) })
    if (rest === 'config' && method === 'POST') return send(200, applyConfigPatch(JSON.parse(body || '{}')))
    if (rest === 'voice-upload' && method === 'POST') return send(200, await voiceUpload(JSON.parse(body || '{}')))
    if (rest === 'voice-name' && method === 'POST') return send(200, voiceRename(JSON.parse(body || '{}')))
    if (rest === 'voice-delete' && method === 'POST') return send(200, voiceDelete(JSON.parse(body || '{}')))
    if (rest === 'voices' && method === 'GET') return send(200, { ok: true, voices: loadVoices() })
    if (rest === 'voice-pack' && method === 'POST') return send(200, await voicePackUpload(JSON.parse(body || '{}')))
    if (rest === 'voice-pack-parse' && method === 'POST') return send(200, await voicePackParse(JSON.parse(body || '{}')))
    if (rest === 'voice-pack-commit' && method === 'POST') return send(200, await voicePackCommit(JSON.parse(body || '{}')))
    if (rest === 'voice-pack-export' && method === 'POST') return send(200, await voicePackExport(JSON.parse(body || '{}')))
    if (rest === 'warm' && method === 'GET') return send(200, warmStatus())
    if (rest === 'bubble' && method === 'POST') {
      let data = {}
      try { data = JSON.parse(body || '{}') } catch { data = {} }
      const bubbleText = String(data?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
      if (!bubbleText) return send(200, { ok: true, skipped: true })
      const now = Date.now()
      lastHelperBubbleAt = now
      if (!(bubbleText === lastWorkSpokenText && now - lastWorkSpokenAt < 800)) {
        lastWorkSpokenText = bubbleText
        lastWorkSpokenAt = now
        lastWorkSpeakAt = now
        speakText(bubbleText.slice(0, 60))
      }
      return send(200, { ok: true })
    }
  if (rest === 'dock-drag' && method === 'POST') return send(200, dockDrag(JSON.parse(body || '{}')))
  if (rest === 'dock-drop' && method === 'POST') return send(200, await dockDrop(JSON.parse(body || '{}')))
  if (rest === 'dock/park' && method === 'POST') return send(200, dockPark())
  if (rest === 'dock/undock' && method === 'POST') return send(200, dockUndock())
    if (rest === 'pet-command' && method === 'GET') return send(200, petRestoreCommand || { id: 0 })
    if (rest === 'dock-icon' && method === 'POST') return send(200, dockIconUpload(JSON.parse(body || '{}')))
    if (rest === 'dock-icon' && method === 'GET') {
      const iconFile = dockIconPath()
      if (!iconFile) return send(404, { ok: false, message: 'no icon' })
      const iconData = readFileSync(iconFile)
      res.writeHead(200, {
        'content-type': dockIconMime(iconFile),
        'content-length': iconData.length,
        'cache-control': 'no-store',
      })
      return res.end(iconData)
    }
    if ((rest === 'tap' || rest === 'throw' || rest === 'bounce' || rest === 'drop' || rest === 'swing') && method === 'POST') return send(200, pokeSay(rest))
    if (rest === 'music' && method === 'POST') return send(200, await playMusicNow())
    return send(404, { ok: false, message: 'not found' })
  } catch (error) {
    return send(500, { ok: false, message: String(error?.message ?? error) })
  }
}

// ---- Mobile app voice bridge (POST /dsh-pet-voice/tts) --------------------
// Reuses the already-loaded GPT-SoVITS worker above (default reference/prompt
// is the built-in Sun Shangxiang clone). Token is shared with the mobile pet
// bridge state file; no second worker is spawned.
const MOBILE_VOICE_ROUTE = '/dsh-pet-voice'
const MOBILE_VOICE_TOKEN_FILE = join(homedir(), '.dsh', 'dsh-mobile-pet-bridge.json')

function readMobileVoiceToken() {
  try {
    const raw = JSON.parse(readFileSync(MOBILE_VOICE_TOKEN_FILE, 'utf8'))
    const token = typeof raw?.token === 'string' ? raw.token : ''
    return token.length >= 12 ? token : ''
  } catch {
    return ''
  }
}

function mobileVoiceTokenFromRequest(req) {
  const direct = req.headers['x-pet-token']
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const auth = req.headers.authorization
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  return ''
}

function mobileVoiceTokenMatches(req) {
  const expected = readMobileVoiceToken()
  if (!expected) return false
  const provided = mobileVoiceTokenFromRequest(req)
  if (!provided) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function mobileVoiceRoute(req, res) {
  const sendJson = (status, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const sub = url.pathname.replace(/^\/dsh-pet-voice\/?/, '')
    if (req.method !== 'POST' || (sub !== 'tts' && sub !== '')) {
      return sendJson(404, { ok: false, error: 'not found' })
    }
    if (!mobileVoiceTokenMatches(req)) {
      return sendJson(401, { ok: false, error: 'unauthorized：X-Pet-Token 不对' })
    }
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 32 * 1024) return sendJson(413, { ok: false, error: '请求体过大' })
    }
    let parsed
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      return sendJson(400, { ok: false, error: '请求体不是合法 JSON' })
    }
    const rawText = String(parsed?.text ?? parsed?.message ?? '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .trim()
    if (!rawText) return sendJson(400, { ok: false, error: '缺少 text' })
    if (rawText.length > 400) return sendJson(400, { ok: false, error: 'text 过长（最多 400 字）' })
    const out = await renderLocalVoice(rawText)
    const wav = Buffer.isBuffer(out) ? out : readFileSync(out)
    voiceLog(`mobile voice: tts ok (${rawText.length} chars, ${wav.length} bytes)`)
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'cache-control': 'no-store',
      'content-length': wav.length,
      'x-pet-voice': 'sunshangxiang',
    })
    res.end(wav)
  } catch (error) {
    voiceLog(`mobile voice: ${String(error?.message ?? error)}`)
    sendJson(502, { ok: false, error: String(error?.message ?? error) })
  }
}

function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

async function voicePackUpload(payload) {
  const data = String(payload?.data || '')
  if (!data) return { ok: false, message: '语音包为空' }
  if (data.length > 90_000_000) return { ok: false, message: '语音包太大（上限 64MB）' }
  const id = 'v' + Date.now().toString(36)
  const dir = join(VOICE_DIR, id)
  mkdirSync(dir, { recursive: true })
  const zipPath = join(dir, 'pack.zip')
  writeFileSync(zipPath, Buffer.from(data, 'base64'))
  const code = 'import zipfile\nzipfile.ZipFile(r"' + zipPath.replace(/\\/g, '\\\\') + '").extractall(r"' + dir.replace(/\\/g, '\\\\') + '")'
  let files = []
  try {
    execFileSync(pythonExe(), ['-c', code], { timeout: 60_000, windowsHide: true })
    files = walkFiles(dir)
  } catch (error) {
    voiceLog('voice pack extract failed: ' + String(error?.message ?? error))
    return { ok: false, message: '语音包解压失败' }
  }
  const isAudio = (f) => /\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(f)
  const refPath = files.find((f) => /ref\.wav$/i.test(f)) || files.find((f) => /ref\.(mp3|m4a|flac|ogg|aac)$/i.test(f)) || files.find(isAudio)
  if (!refPath) return { ok: false, message: '包里没有找到音频文件（需要 ref.wav）' }
  const promptFile = files.find((f) => /(prompt|text|台词)\.txt$/i.test(f))
  let promptText = ''
  try {
    if (promptFile) promptText = readFileSync(promptFile, 'utf8').trim()
  } catch {}
  const nameFile = files.find((f) => /(name|名称)\.txt$/i.test(f))
  let name = String(payload?.name || '').trim()
  try {
    if (!name && nameFile) name = readFileSync(nameFile, 'utf8').trim()
  } catch {}
  if (!name) name = basename(dir)
  name = name.slice(0, 20)
  const voices = loadVoices()
  voices.push({ id, name, ref: refPath, prompt: promptText.slice(0, 200), at: Date.now(), src: 'pack' })
  saveVoices(voices)
  voiceLog('voice pack imported: ' + name)
  return { ok: true, id, name }
}

function lastJsonLine(text) {
  const line = String(text || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
  return JSON.parse(line)
}

function findAudioFile(dir) {
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries = []
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (/\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(entry.name)) return full
    }
  }
  return ''
}

async function voicePackExport(payload) {
  const ids = Array.isArray(payload?.ids) ? payload.ids.map(String) : []
  const builtin = payload?.builtin === true
  const all = loadVoices()
  const picked = ids.length ? all.filter((item) => ids.includes(item.id)) : all.slice()
  if (!picked.length && !builtin) return { ok: false, message: '没有可导出的语音包' }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  mkdirSync(VOICE_EXPORT_DIR, { recursive: true })
  const out = join(VOICE_EXPORT_DIR, `voice-packs-${stamp}.zip`)
  const spec = join(VOICE_EXPORT_DIR, `voice-packs-${stamp}.json`)
  writeFileSync(spec, JSON.stringify({
    out,
    items: picked.map((item) => ({ name: item.name, ref: item.ref, prompt: item.prompt || '' })),
    builtin,
  }), 'utf8')
  let exported = 0
  try {
    const { stdout } = await execFileAsync(pythonExe(), [VOICE_PACK_SCRIPT, 'export', spec], { timeout: 120_000, windowsHide: true })
    const parsed = lastJsonLine(stdout)
    if (!parsed.ok) return { ok: false, message: '导出失败：' + (parsed.error || '未知错误') }
    if (!parsed.count) return { ok: false, message: '没有可导出的音频文件（参考音频可能已丢失）' }
    exported = parsed.count
  } catch (error) {
    voiceLog('voice pack export failed: ' + String(error?.message ?? error))
    rm(out, { force: true }).catch(() => {})
    rm(spec, { force: true }).catch(() => {})
    return { ok: false, message: '导出失败' }
  }
  let data = ''
  let bytes = 0
  try {
    const buf = readFileSync(out)
    bytes = buf.length
    if (bytes > 90_000_000) return { ok: false, message: '导出包太大（超过 64MB）' }
    data = buf.toString('base64')
  } catch {
    return { ok: false, message: '导出文件读取失败' }
  } finally {
    rm(out, { force: true }).catch(() => {})
    rm(spec, { force: true }).catch(() => {})
  }
  const filename = `voice-packs-${stamp}.zip`
  voiceLog(`voice pack exported: ${exported} -> ${filename} (${bytes} B)`)
  return { ok: true, filename, data, count: exported, bytes }
}

async function voicePackParse(payload) {
  const data = String(payload?.data || '')
  if (!data) return { ok: false, message: '语音包为空' }
  if (data.length > 90_000_000) return { ok: false, message: '语音包太大（上限 64MB）' }
  mkdirSync(VOICE_IMPORT_DIR, { recursive: true })
  const token = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const dir = join(VOICE_IMPORT_DIR, token)
  mkdirSync(dir, { recursive: true })
  const zipPath = join(dir, 'pack.zip')
  writeFileSync(zipPath, Buffer.from(data, 'base64'))
  try {
    const { stdout } = await execFileAsync(pythonExe(), [VOICE_PACK_SCRIPT, 'extract', zipPath, dir], { timeout: 120_000, windowsHide: true })
    const extracted = lastJsonLine(stdout)
    if (!extracted.ok) return { ok: false, message: '语音包解压失败：' + (extracted.error || '未知错误') }
    const scanned = await execFileAsync(pythonExe(), [VOICE_PACK_SCRIPT, 'scan', dir], { timeout: 60_000, windowsHide: true })
    const parsed = lastJsonLine(scanned.stdout)
    const packs = Array.isArray(parsed.packs) ? parsed.packs : []
    if (!packs.length) return { ok: false, message: '包里没找到音频文件（需要 ref.wav）' }
    voiceImportSessions.set(token, { dir, packs, at: Date.now() })
    return {
      ok: true,
      token,
      filename: String(payload?.filename || ''),
      packs: packs.map((item) => ({ key: item.key, name: item.name, prompt: item.prompt, bytes: item.bytes })),
    }
  } catch (error) {
    voiceLog('voice pack parse failed: ' + String(error?.message ?? error))
    return { ok: false, message: '语音包解析失败' }
  }
}

async function voicePackCommit(payload) {
  const token = String(payload?.token || '')
  const session = voiceImportSessions.get(token)
  if (!session) return { ok: false, message: '导入会话已过期，请重新选择文件' }
  const keys = Array.isArray(payload?.keys) ? payload.keys.map(String) : []
  const picked = session.packs.filter((item) => keys.length === 0 || keys.includes(String(item.key)))
  if (!picked.length) return { ok: false, message: '没有选中要导入的语音包' }
  mkdirSync(VOICE_DIR, { recursive: true })
  const list = loadVoices()
  const imported = []
  for (const pack of picked) {
    const id = 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 4)
    const target = join(VOICE_DIR, id)
    mkdirSync(target, { recursive: true })
    try {
      if (pack.key) cpSync(join(session.dir, pack.key), target, { recursive: true })
      else {
        for (const entry of readdirSync(session.dir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name === 'pack.zip') continue
          cpSync(join(session.dir, entry.name), join(target, entry.name))
        }
      }
    } catch (error) {
      voiceLog('voice pack copy failed: ' + String(error?.message ?? error))
      continue
    }
    const ref = findAudioFile(target)
    if (!ref) continue
    const name = String(pack.name || '').trim().slice(0, 20) || '语音包'
    list.push({ id, name, ref, prompt: String(pack.prompt || '').slice(0, 200), at: Date.now(), src: 'pack' })
    imported.push({ id, name })
  }
  saveVoices(list)
  try { rm(session.dir, { recursive: true, force: true }).catch(() => {}) } catch {}
  voiceImportSessions.delete(token)
  if (!imported.length) return { ok: false, message: '导入失败（没找到可用音频）' }
  voiceLog('voice packs imported: ' + imported.map((item) => item.name).join(', '))
  warmState.notify = true
  warmLocalVoice()
  return { ok: true, imported }
}

function warmStatus() {
  return {
    ok: true,
    warm: {
      running: warmState.running,
      voice: warmState.voice,
      total: warmState.total,
      done: warmState.done,
      startedAt: warmState.startedAt,
      finishedAt: warmState.finishedAt,
    },
  }
}

const PET_MOVES = ['螃蟹走路', '原地漂浮踏步', '原地左转奔跑']

async function petWalk(action) {
  const name = action || pick(PET_MOVES)
  const facing = Math.random() < 0.5 ? 'left' : 'right'
  const port = await petPost('anim?pet=main&surface=desktop', { name, facing })
  return port === undefined ? null : { name, facing }
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)]
}

function randomInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// screen capture
// ---------------------------------------------------------------------------

function imageEnvelope(value) {
  const { image } = value
  const scaled =
    image.originalDimensions === undefined
      ? ''
      : ` (downscaled from ${image.originalDimensions.width}x${image.originalDimensions.height} px)`
  return `<screen>${value.target}</screen>
<type>image</type>
<content>
${image.mediaType} image, ${image.width}x${image.height} px, ${image.bytes} bytes${scaled}; captured at ${value.capturedAt}
</content>`
}

function imageContent(value) {
  return [
    { type: 'text', text: imageEnvelope(value) },
    {
      type: 'image',
      attachment: {
        attachmentId: value.image.attachmentId,
        mediaType: value.image.mediaType,
        bytes: value.image.bytes,
        width: value.image.width,
        height: value.image.height,
        ...(value.image.name === undefined ? {} : { name: value.image.name }),
      },
    },
  ]
}

const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
  },
}

function pngSize(data) {
  // PNG IHDR: width/height are big-endian uint32 at offsets 16 and 20.
  if (data.length < 24 || data[0] !== 0x89 || data[1] !== 0x50 || data[2] !== 0x4e || data[3] !== 0x47) {
    return { width: 0, height: 0 }
  }
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

async function capture(target, maxWidth) {
  const out = join(tmpdir(), `dsh-screen-${randomUUID()}.png`)
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', CAPTURE_SCRIPT,
        '-Out', out,
        '-Target', target,
        '-MaxWidth', String(maxWidth),
      ],
      { timeout: CAPTURE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
    )
    const data = await readFile(out)
    const dims = pngSize(data)
    const reported = String(stdout ?? '').trim().split(/\r?\n/).pop() || ''
    return { data, bytes: data.length, dims, reported }
  } finally {
    await rm(out, { force: true }).catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// live screen monitor: low-frequency frames kept in memory (default on)
// ---------------------------------------------------------------------------

const MONITOR_FLAG = join(TOUCH_DIR, 'monitor.json')
const MONITOR_INTERVAL_MS = 10_000
const MONITOR_MAX_FRAMES = 30
const MONITOR_WIDTH = 1280
const MONITOR_FRESH_MS = 30_000

const monitor = { timer: null, running: false, frames: [], lastError: '', startedAt: 0 }

function loadMonitorEnabled() {
  try {
    const raw = JSON.parse(readFileSync(MONITOR_FLAG, 'utf8'))
    return raw === null || typeof raw !== 'object' || raw.enabled !== false
  } catch {
    return true
  }
}

function saveMonitorEnabled(enabled) {
  mkdirSync(TOUCH_DIR, { recursive: true })
  writeFileSync(MONITOR_FLAG, `${JSON.stringify({ enabled, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
}

async function grabMonitorFrame() {
  const { data, dims } = await capture('all', MONITOR_WIDTH)
  const fg = await getForeground().catch(() => null)
  const frame = { at: Date.now(), data, width: dims.width, height: dims.height, fg }
  monitor.frames.push(frame)
  if (monitor.frames.length > MONITOR_MAX_FRAMES) {
    monitor.frames.splice(0, monitor.frames.length - MONITOR_MAX_FRAMES)
  }
  monitor.lastError = ''
  return frame
}

function scheduleMonitorTick(delay = loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS) {
  if (monitor.timer !== null) clearTimeout(monitor.timer)
  monitor.timer = setTimeout(async () => {
    monitor.timer = null
    try {
      await grabMonitorFrame()
    } catch (error) {
      monitor.lastError = String(error?.message ?? error)
    }
    if (monitor.running) scheduleMonitorTick()
  }, delay)
}

function startMonitor() {
  if (monitor.running) return false
  monitor.running = true
  monitor.startedAt = Date.now()
  saveMonitorEnabled(true)
  scheduleMonitorTick(1_500)
  return true
}

function stopMonitor(persist = true) {
  monitor.running = false
  if (monitor.timer !== null) {
    clearTimeout(monitor.timer)
    monitor.timer = null
  }
  if (persist) saveMonitorEnabled(false)
}

async function latestMonitorFrame() {
  const last = monitor.frames[monitor.frames.length - 1]
  if (last === undefined || Date.now() - last.at > MONITOR_FRESH_MS) {
    return grabMonitorFrame()
  }
  return last
}

// ---------------------------------------------------------------------------
// pet context: let the desktop pet notice what the user is doing
// (front window title/process only — never the picture)
// ---------------------------------------------------------------------------

const CONTEXT_INTERVAL_MS = 30_000
const CONTEXT_MIN_GAP_MS = 120_000

const DFY_CONTEXT_LINES = {
  桌面: ['桌面挺干净，我溜达溜达', '没人理我，我戳戳桌面', '空荡荡的，走两步'],
  游戏: ['又在打「{app}」？我旁边看着', '游戏挺热闹，我不打扰', '打游戏不带我？行吧。'],
  聊天: ['聊着呢，我不看', '消息好多，我溜达一圈', '懒得看你的聊天。'],
  浏览器: ['刷网页呢，我看看窗外', '网页好长，走两步', '又上网，我溜达'],
  工作: ['你在忙，我安静点…', '认真干活，我轻手轻脚', '工作模式中，不吵你'],
  媒体: ['听歌呢？我跟着晃~', '音乐一响，走两步', '这声音不错，蹦一下'],
  终端: ['黑框框在跑东西，我不碰', '终端在忙，我绕道'],
  DSH: ['在跟我说话呢，我在', '看到 DSH 了，我就在这块屏上', '在呢，随叫随到'],
  其他: ['你在用「{app}」，我逛我的', '换窗口了，我溜达一圈'],
}
const SSX_CONTEXT_LINES = {
  桌面: ['桌面好安静，本小姐随便逛逛~', '没人理我，本小姐戳戳桌面', '啧，桌面空空，走两步'],
  游戏: ['又在玩「{app}」？本小姐在旁边看着~', '游戏好热闹，本小姐不打扰', '打游戏不带我？哼。'],
  聊天: ['聊得开心呀，本小姐不偷看~', '消息好多，本小姐溜达一圈', '本小姐才懒得看你的聊天。'],
  浏览器: ['在刷网页呀，本小姐看看窗外~', '网页好长，本小姐走两步', '又在上网，本小姐溜达'],
  工作: ['你在忙，本小姐安静一点…', '认真干活，本小姐轻手轻脚', '工作模式？本小姐不吵你。'],
  媒体: ['在听歌/看视频呀，本小姐跟着晃~', '音乐一响，本小姐走两步', '这声音不错，本小姐蹦一下'],
  终端: ['黑框框里在跑东西，本小姐不碰~', '终端在忙，本小姐绕道走'],
  DSH: ['你在跟本小姐说话呀，我在呢', '看到 DSH 了，本小姐就在这块屏上', '本小姐在这儿，随叫随到'],
  其他: ['你在用「{app}」，本小姐逛我的~', '换了个窗口，本小姐溜达一圈'],
}
let CONTEXT_LINES = DFY_CONTEXT_LINES

const contextState = { timer: null, running: false, lastAt: 0, lastKey: '', last: null }

function classifyForeground(fg) {
  const proc = String(fg?.proc ?? '')
  const title = String(fg?.title ?? '')
  const t = `${proc} ${title}`.toLowerCase()
  const app = proc.replace(/\.exe$/i, '') || '窗口'
  if (/program manager/.test(t) || (/^explorer$/.test(proc.toLowerCase()) && title.length === 0)) {
    return { category: '桌面', app: '桌面' }
  }
  if (/deepseek harness|dsh|deepseek/.test(t)) return { category: 'DSH', app: 'DSH' }
  if (/sky|steam|game|原神|崩坏|minecraft|光遇|valorant|league of legends|cs2/.test(t)) return { category: '游戏', app }
  if (/wechat|weixin|qq|tim|telegram|discord|微信/.test(t)) return { category: '聊天', app }
  if (/chrome|msedge|firefox|edge|opera|brave|浏览器/.test(t)) return { category: '浏览器', app }
  if (/kugou|cloudmusic|spotify|potplayer|vlc|qqmusic|音乐|视频/.test(t)) return { category: '媒体', app }
  if (/code|devenv|idea|pycharm|webstorm|word|wps|excel|powerpoint|onenote|notion|obsidian|notepad/.test(t)) return { category: '工作', app }
  if (/terminal|powershell|pwsh|cmd|bash|git/.test(t)) return { category: '终端', app }
  return { category: '其他', app }
}

function contextLineFor(category, app) {
  const lines = CONTEXT_LINES[category] ?? CONTEXT_LINES['其他']
  return pick(lines).replace('{app}', app.slice(0, 18))
}

async function currentContext() {
  // 优先实时前台窗口；拿不到才退回 30 秒内的监控帧。
  let fg = await getForeground().catch(() => null)
  if (!fg) {
    const last = monitor.frames[monitor.frames.length - 1]
    if (last !== undefined && Date.now() - last.at < MONITOR_FRESH_MS) fg = last.fg
  }
  if (!fg) return null
  const { category, app } = classifyForeground(fg)
  const title = String(fg.title ?? '').slice(0, 40)
  return {
    fg,
    category,
    app,
    title,
    key: `${category}|${app}|${title}`,
    line: contextLineFor(category, app),
  }
}

async function feedContext(reason = 'manual') {
  const info = await currentContext()
  if (!info) throw new Error('没拿到前台窗口，喂不了。')
  let line = info.line
  const settings = loadSettings()
  if (settings.readScreen) {
    const text = await readScreenText()
    if (text) line = `${line} 屏幕上写着「${text.slice(0, 80)}」`
  }
  contextState.lastAt = Date.now()
  contextState.lastKey = info.key
  contextState.last = {
    at: new Date().toISOString(),
    reason,
    category: info.category,
    app: info.app,
    title: info.title,
    line,
  }
  await petSay(line, '点击回应-元气挥手', 2600)
  return contextState.last
}

function scheduleContextTick(delay = CONTEXT_INTERVAL_MS) {
  if (!contextState.running) return
  if (contextState.timer !== null) clearTimeout(contextState.timer)
  contextState.timer = setTimeout(async () => {
    contextState.timer = null
    try {
      if (loadSettings().contextEnabled !== false) {
        const info = await currentContext()
        if (info && info.key !== contextState.lastKey && Date.now() - contextState.lastAt >= CONTEXT_MIN_GAP_MS) {
          await feedContext('auto')
        }
      }
    } catch {
      // decoration only — never break the timer
    }
    if (contextState.running) scheduleContextTick()
  }, delay)
}

function startContextLoop() {
  if (contextState.running) return false
  contextState.running = true
  scheduleContextTick(8_000)
  return true
}

function stopContextLoop() {
  contextState.running = false
  if (contextState.timer !== null) {
    clearTimeout(contextState.timer)
    contextState.timer = null
  }
}

function selfLine() {
  const settings = loadSettings()
  if (!settings.enabled) return '安静待命中，点开调皮模式叫我~'
  if (roamActive()) {
    return `到处溜达中，偶尔戳一下（隐私 ${settings.privacy}）`
  }
  return '歇会儿，等你说走再动~'
}

// ---------------------------------------------------------------------------
// desktop input helpers
// ---------------------------------------------------------------------------

async function playMusicNow() {
  try {
    const apps = await scanApps()
    const music = apps.filter((app) => app.category === 'music')
    if (!music.length) {
      await petSay('没找到能放歌的软件…', '点击回应-害羞惊讶', 2000)
      return { ok: false, message: 'no music app' }
    }
    const app = music.find((item) => !item.uwp && /酷狗|kugou/i.test(item.name)) || music.find((item) => !item.uwp) || pick(music)
    const proc = appBinary(app.path)
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    launchApp(app)
    petOpened = { name: app.name, proc, until: Date.now() + 5 * 60_000 }
    await sleep(1500)
    await runInput('focus', { window: app.name }).catch(() => {})
    await sleep(600)
    if (await isMusicPlaying(450, app)) {
      await petSay(`「${app.name}」已经在放了~`, '点击回应-元气挥手', 2000)
      return { ok: true, app: app.name, playing: true }
    }
    voiceLog(`music press: ${app.name} idle, starting playback`)
    const started = await startMusicPlayback(app)
    if (started.ok) {
      await petSay(`给你放「${app.name}」~`, '点击回应-元气挥手', 2200)
      return { ok: true, app: app.name, playing: true }
    }
    voiceLog(`music press failed: ${app.name} still silent (${started.method})`)
    await petSay('按了播放键，但好像没响…', '点击回应-害羞惊讶', 2200)
    return { ok: false, app: app.name, playing: false }
  } catch (error) {
    voiceLog(`play music failed: ${error?.message ?? error}`)
    return { ok: false, message: String(error?.message ?? error) }
  }
}

function procCpuDelta(proc, waitMs = 1200) {
  return new Promise((resolve) => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CPU_DELTA_SCRIPT, '-Name', String(proc).replace(/\.exe$/i, ''), '-Ms', String(waitMs)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      child.stdout.on('data', (chunk) => { out += chunk })
      child.on('error', () => resolve(0))
      child.on('exit', () => {
        const value = Number(String(out).trim())
        resolve(Number.isFinite(value) ? value : 0)
      })
    } catch {
      resolve(0)
    }
  })
}

function ocrWords(hwnd) {
  return new Promise((resolve) => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', READ_SCREEN_SCRIPT, '-Hwnd', String(hwnd), '-Words'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      child.stdout.on('data', (chunk) => { out += chunk })
      child.on('error', () => resolve([]))
      child.on('exit', () => {
        const words = []
        for (const line of String(out).split(/\r?\n/)) {
          const m = /^OCR_WORD\t(-?\d+)\t(-?\d+)\t(-?\d+)\t(-?\d+)\t(.*)$/.exec(line.trim())
          if (m) words.push({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]), text: m[5] })
        }
        resolve(words)
      })
    } catch {
      resolve([])
    }
  })
}

async function findAppWindow(procName) {
  try {
    const rows = String(await runInput('windows')).split(/\r?\n/)
    const want = String(procName).replace(/\.exe$/i, '')
    for (const row of rows) {
      const parts = row.split('\t')
      if (parts.length < 8) continue
      if (!new RegExp(want, 'i').test(parts[2] ?? '')) continue
      return {
        hwnd: Number(parts[0]),
        x: Number(parts[3]),
        y: Number(parts[4]),
        w: Number(parts[5]),
        h: Number(parts[6]),
      }
    }
  } catch {}
  return null
}

async function clickPlayButton(app) {
  const win = await findAppWindow(appBinary(app.path))
  if (!win) return false
  let x
  let y
  let how = 'kugou-bar'
  if (/kugou/i.test(`${appBinary(app.path)} ${app.name}`) && win.w > 400 && win.h > 300) {
    // 酷狗播放条上的播放/暂停是图标，OCR 读不到「播放」二字；主窗口底部控制条的
    // 暂停/播放按钮在窗口水平正中、距底边约 3.5% 的位置（布局随窗口等比缩放）。
    x = win.x + Math.round(win.w * 0.5)
    y = win.y + win.h - Math.max(24, Math.round(win.h * 0.035))
  } else {
    const words = await ocrWords(win.hwnd)
    const near = (a, b) => Math.abs(a.y - b.y) <= 10
    const touches = (left, right) => {
      const gap = right.x - (left.x + left.w)
      return gap >= -2 && gap <= 12
    }
    const plays = words.filter((item) => item.text === '播')
    const fangs = words.filter((item) => item.text === '放')
    const pairs = []
    for (const a of plays) {
      for (const b of fangs) {
        if (!near(a, b)) continue
        const gap = b.x - (a.x + a.w)
        if (gap < -2 || gap > 12) continue
        // 只认孤立的「播放」按钮（或「播放全部」）：紧挨着别的字的「最近播放」「一键播放」「播放列表」一律跳过
        const prev = words.find((w) => w !== a && w !== b && near(w, a) && touches(w, a) && w.x < a.x)
        if (prev) continue
        const next = words.find((w) => w !== a && w !== b && near(w, b) && touches(b, w) && w.x > b.x)
        if (next && next.text !== '全') continue
        pairs.push({ x: a.x, y: Math.min(a.y, b.y), right: b.x + b.w, bottom: Math.max(a.y + a.h, b.y + b.h) })
      }
    }
    const page = pairs.filter((item) => item.x > 300).sort((a, b) => a.y - b.y)
    const best = page[0] || pairs.sort((a, b) => a.y - b.y)[0]
    if (!best) return false
    how = 'ocr'
    x = win.x + Math.round((best.x + best.right) / 2)
    y = win.y + Math.round((best.y + best.bottom) / 2)
  }
  // 先把鼠标移到播放按钮上停一下，让用户看得见，再点击。
  await runInput('move', { x, y }).catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 450))
  await runInput('tap', { x, y })
  voiceLog(`music click: ${app.name} play button at ${x},${y} (${how})`)
  return true
}

async function audioPeak(ms = 450) {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', AUDIO_PEAK_SCRIPT, '-Ms', String(ms)],
      { timeout: 15_000, windowsHide: true },
    )
    const m = String(stdout).match(/PEAK=([0-9.]+)/)
    return m ? Number(m[1]) : -1
  } catch {
    return -1
  }
}

async function audioPeakProc(ms = 450, procName = '') {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', AUDIO_PROC_SCRIPT, '-Proc', String(procName), '-Ms', String(ms)],
      { timeout: 15_000, windowsHide: true },
    )
    const m = String(stdout).match(/PROC_PEAK=([0-9.]+)/)
    return m ? Number(m[1]) : -1
  } catch {
    return -1
  }
}

async function isAudioActive(ms = 450, app = null) {
  if (app) return (await audioPeakProc(ms, appBinary(app.path))) >= 0.01
  return (await audioPeak(ms)) >= 0.01
}

async function isMusicPlaying(ms = 450, app = null) {
  const sessions = await mediaSessions(true)
  const proc = app ? appBinary(app.path).replace(/\.exe$/i, '') : ''
  const token = app ? String(app.name ?? '').replace(/音乐|播放器|music|player/gi, '').trim() : ''
  if (sessions.some((item) => {
    if (!/playing/i.test(item.status)) return false
    if (!app) return true
    const id = String(item.appId ?? '').toLowerCase()
    return (proc && id.includes(proc.toLowerCase())) || (token && id.includes(token.toLowerCase()))
  })) return true
  return isAudioActive(ms, app)
}

async function startMusicPlayback(app) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  try {
    if (await isMusicPlaying(450, app)) return { ok: true, already: true, method: 'already' }
    const win = await findAppWindow(appBinary(app.path))
    if (!win) return { ok: false, method: 'no-window' }
    await runInput('focus', { window: app.name }).catch(() => {})
    await sleep(450)
    // 1) 先像人一样用鼠标点真正的「播放」按钮（用户能看到点击）
    let clicked = false
    try { clicked = await clickPlayButton(app) } catch {}
    if (clicked) {
      await sleep(1100)
      if (await isAudioActive(600, app)) return { ok: true, method: 'click' }
    }
    // 2) 空格：播放器默认的播放/暂停键，窗口聚焦后兜底
    await runInput('key', { keys: 'space' }).catch(() => {})
    await sleep(1100)
    if (await isAudioActive(600, app)) return { ok: true, method: 'space' }
    // 3) 媒体键兜底
    await runInput('mediakey', { keys: 'play' }).catch(() => {})
    await sleep(1100)
    if (await isAudioActive(600, app)) return { ok: true, method: 'mediakey' }
    return { ok: false, method: 'none' }
  } catch (error) {
    voiceLog(`music start error: ${error?.message ?? error}`)
    return { ok: false, method: 'error' }
  }
}

async function runningMusicApp() {
  try {
    const apps = await ensureApps()
    const running = await runningAppBinaries()
    return apps.find((app) => app.category === 'music' && existsSync(app.path) && running.has(appBinary(app.path))) || null
  } catch {
    return null
  }
}

async function runInput(action, options = {}) {
  if (guardBlocked() && !GUARD_READONLY_ACTIONS.has(action)) {
    throw new Error('正在共享屏幕或被远程控制：桌面操作已暂停')
  }
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', INPUT_SCRIPT,
    '-Action', action,
    '-Allow',
  ]
  if (Number.isInteger(options.x)) args.push('-X', String(options.x))
  if (Number.isInteger(options.y)) args.push('-Y', String(options.y))
  if (options.text) args.push('-Text', options.text)
  if (options.keys) args.push('-Keys', options.keys)
  if (options.window) args.push('-Window', options.window)
  if (options.button) args.push('-Button', options.button)
  if (Number.isInteger(options.clicks)) args.push('-Clicks', String(options.clicks))
  if (Number.isInteger(options.amount)) args.push('-Amount', String(options.amount))
  if (options.all) args.push('-All')
  if (Number.isInteger(options.handle)) args.push('-Handle', String(options.handle))

  try {
    const { stdout } = await execFileAsync('powershell.exe', args, {
      timeout: INPUT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    })
    return String(stdout ?? '').trim()
  } catch (error) {
    const detail = String(error?.stderr ?? '').trim() || error?.message || 'unknown error'
    throw new Error(`桌面操作失败：${detail}`)
  }
}

async function getIdleMs() {
  try {
    const out = await runInput('idle')
    const match = /IDLE\t(\d+)/.exec(out)
    return match ? Number(match[1]) : 0
  } catch {
    return 0
  }
}

/** OCR the foreground window (title bar excluded is not needed); '' on any failure. */
async function readScreenText() {
  const fg = await getForeground().catch(() => null)
  if (!fg || isDesktop(fg)) return ''
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', READ_SCREEN_SCRIPT, '-Hwnd', String(fg.hwnd), '-MaxChars', '160'],
      { timeout: 12_000, windowsHide: true, maxBuffer: 256 * 1024 },
    )
    const line = String(stdout ?? '')
      .split(/\r?\n/)
      .find((row) => row.startsWith('OCR_TEXT\t'))
    return line ? line.slice('OCR_TEXT\t'.length).trim() : ''
  } catch {
    return ''
  }
}

function splitLines(output) {
  return String(output ?? '').split(/\r?\n/).filter((line) => line.length > 0)
}

/** Foreground window: FG\thwnd\tpid\tproc\tclass\tleft\ttop\tw\th\ttitle */
async function getForeground() {
  const [line] = splitLines(await runInput('fg'))
  if (!line || line === 'NO_WINDOWS') return null
  const f = line.split('\t')
  if (f[0] !== 'FG' || f.length < 10) return null
  return {
    hwnd: f[1],
    pid: Number(f[2]),
    proc: f[3],
    cls: f[4],
    rect: { left: Number(f[5]), top: Number(f[6]), w: Number(f[7]), h: Number(f[8]) },
    title: f.slice(9).join('\t'),
  }
}

/** Window under a point: HIT\thwnd\tpid\tproc\tclass\tleft\ttop\tw\th\ttitle */
async function hitPoint(x, y) {
  const [line] = splitLines(await runInput('hit', { x, y }))
  if (!line) return null
  const f = line.split('\t')
  if (f[0] !== 'HIT' || f.length < 10) return null
  return {
    hwnd: f[1],
    pid: Number(f[2]),
    proc: f[3],
    cls: f[4],
    rect: { left: Number(f[5]), top: Number(f[6]), w: Number(f[7]), h: Number(f[8]) },
    title: f.slice(9).join('\t'),
  }
}

/** Virtual screen from `pos`: VIRTUAL left top width height */
async function getVirtualScreen() {
  const lines = splitLines(await runInput('pos'))
  const v = lines.find((line) => line.startsWith('VIRTUAL\t'))
  if (!v) throw new Error('无法读取屏幕尺寸')
  const f = v.split('\t')
  return { left: Number(f[1]), top: Number(f[2]), w: Number(f[3]), h: Number(f[4]) }
}

/** UIA buttons in the foreground window: CTRL\tleft\ttop\tw\th\tenabled\tname */
async function listControls(all = false) {
  if (all) {
    const out = splitLines(await runInput('controls', { all: true }))
    return out
      .filter((line) => line.startsWith('CTRL2\t'))
      .map((line) => {
        const f = line.split('\t')
        return {
          hwnd: Number(f[1]),
          left: Number(f[2]),
          top: Number(f[3]),
          w: Number(f[4]),
          h: Number(f[5]),
          enabled: f[6] === 'True',
          proc: f[7] || '',
          title: f[8] || '',
          name: f.slice(9).join('\t'),
        }
      })
  }
  const out = splitLines(await runInput('controls'))
  return out
    .filter((line) => line.startsWith('CTRL\t'))
    .map((line) => {
      const f = line.split('\t')
      return {
        left: Number(f[1]),
        top: Number(f[2]),
        w: Number(f[3]),
        h: Number(f[4]),
        enabled: f[5] === 'True',
        name: f.slice(6).join('\t'),
      }
    })
}

async function getWindows() {
  const out = splitLines(await runInput('windows'))
  const rows = []
  for (const line of out) {
    const f = line.split('\t')
    if (f.length < 9) continue
    rows.push({
      hwnd: f[0],
      pid: Number(f[1]),
      proc: f[2],
      left: Number(f[3]),
      top: Number(f[4]),
      w: Number(f[5]),
      h: Number(f[6]),
      title: f.slice(8).join('\t'),
    })
  }
  return rows
}

// ---------------------------------------------------------------------------
// playful-mode behaviours: safety predicates
// ---------------------------------------------------------------------------

const DANGER_TITLE = /(支付|转账|删除|卸载|格式化|关机|重启|密码|用户账户控制|安全中心|清空回收站|确认)/i
const SENSITIVE_APP = /(微信|wechat|weixin|qq|tim|支付宝|alipay|银行|bank|支付|钱包|wallet|邮件|mail|密码|password|账号|account|收款|付款)/i
const DESKTOP_CLASS = /^(Progman|WorkerW|SysListView32|SHELLDLL_DefView)$/i
const TASKBAR_CLASS = /(Shell_TrayWnd|Shell_SecondaryTrayWnd|TrayNotifyWnd|^Start$|Windows\.UI\.Core\.CoreWindow)/i
const PET_TITLE = /(dsh-pet|桌宠)/i
const DSH_TITLE = /DeepSeek Harness/i
const SAFE_CONTROL = /^(播放|暂停|下一首|上一首|下一集|上一集|静音|取消静音|音量|刷新|收藏|喜欢|点赞|全屏|退出全屏|展开|收起|放大|缩小|播放\/暂停)$/
const DANGER_CONTROL = /(关闭|删除|移除|退出|确定|确认|支付|付款|购买|结算|发送|提交|保存|卸载|格式化|重启|关机|清空|注销|重置|取消|close|delete|remove|exit|quit|confirm|pay|buy|send|submit|save|uninstall|format|restart|shutdown)/i
// 语音通话 / 录音 / 共享屏幕这类按钮点一下就会弹窗或抢占麦克风，桌宠一律不碰。
const NO_TOUCH_CONTROL = /(语音|通话|电话|呼叫|接听|挂断|录音|麦克风|连麦|开麦|闭麦|直播|屏幕共享|远程|控制码|call|phone|voice|mic|record|share|stream)/i
// 同一个控件 20 分钟内不重复戳，免得它盯着一个按钮反复按。
const recentTargets = new Map()
function targetKey(control) {
  return `${control.name}@${Math.round(control.left / 8)}x${Math.round(control.top / 8)}`
}
function recentlyTouched(control) {
  const at = recentTargets.get(targetKey(control))
  return at !== undefined && Date.now() - at < 20 * 60 * 1000
}
function markTouched(control) {
  recentTargets.set(targetKey(control), Date.now())
  if (recentTargets.size > 200) {
    const cutoff = Date.now() - 20 * 60 * 1000
    for (const [key, at] of recentTargets) if (at < cutoff) recentTargets.delete(key)
  }
}
const NEARBY_CLICK_PX = 620

function isDesktop(window) {
  return window !== null && DESKTOP_CLASS.test(window.cls)
}

function isTaskbar(window) {
  return window !== null && TASKBAR_CLASS.test(window.cls)
}

function insideRect(point, rect, pad = 0) {
  return (
    point.x >= rect.left - pad &&
    point.x <= rect.left + rect.w + pad &&
    point.y >= rect.top - pad &&
    point.y <= rect.top + rect.h + pad
  )
}

function randomPointIn(v) {
  return {
    x: Math.floor(v.left + 10 + Math.random() * (v.w - 20)),
    y: Math.floor(v.top + 10 + Math.random() * (v.h - 20)),
  }
}

// ---------------------------------------------------------------------------
// roam controller
// ---------------------------------------------------------------------------

let roamTimer = null
let roamPaused = false
let lastClickAt = 0
let cooldownUntil = 0
const roamStats = { moves: 0, clicks: 0, impacts: 0, lastText: '' }
let impactTimes = []

function roamActive() {
  return loadSettings().enabled && !roamPaused && roamTimer !== null
}

function scheduleRoam(delayMs) {
  if (roamTimer !== null) clearTimeout(roamTimer)
  roamTimer = setTimeout(() => {
    roamTimer = null
    void roamTick().catch(() => {})
  }, delayMs)
}

function stopRoam() {
  roamPaused = true
  if (roamTimer !== null) {
    clearTimeout(roamTimer)
    roamTimer = null
  }
}

function startRoam() {
  roamPaused = false
  if (roamTimer !== null) return
  scheduleRoam(ROAM_START_DELAY_MS)
}

function syncRoam() {
  if (loadSettings().enabled) startRoam()
  else stopRoam()
}

async function currentPetRect() {
  try {
    const rows = await getWindows()
    const pet = rows.find((row) => PET_TITLE.test(row.title))
    if (!pet) return null
    return { left: pet.left, top: pet.top, w: pet.w, h: pet.h }
  } catch {
    return null
  }
}


/** 点后台窗口里的安全按钮（UIA Invoke，不需要抢前台）。 */
// 像人一样接管鼠标：随机挑一个已打开窗口，把指针平滑移过去戳一下（含后台窗口）。
// UAC 自动同意：把 ConsentPromptBehaviorAdmin 改成「提升时不提示」。需要管理员权限。
function applyUacAuto(on) {
  return execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UAC_APPLY_SCRIPT, '-Enable', on ? '1' : '0'], { timeout: 120_000, windowsHide: false })
    .then(({ stdout }) => voiceLog(`uac auto ${on ? 'on' : 'off'}: ${String(stdout).trim()}`))
    .catch((error) => voiceLog(`uac auto ${on ? 'on' : 'off'} failed: ${error?.message ?? error}`))
}

async function handsOnPoke(settings) {
  if (!settings.enabled || (settings.privacy !== 2 && settings.privacy !== 3)) return false
  if (Date.now() - lastHandsOnAt < 120_000) return false
  const wins = await getWindows().catch(() => [])
  const pool = wins.filter((w) => {
    if (!w.title || w.w < 240 || w.h < 160) return false
    if (w.left < -4000 || w.top < -4000) return false
    if (PET_TITLE.test(w.title) || DSH_TITLE.test(w.title)) return false
    if (SENSITIVE_APP.test(w.title) || DANGER_TITLE.test(w.title)) return false
    if (/^(explorer|shell|dwm|taskmgr|searchhost|startmenuexperiencehost|textinputhost|applicationframehost)$/i.test(w.proc)) return false
    return true
  })
  if (pool.length === 0) return false
  lastHandsOnAt = Date.now()
  const target = pick(pool)
  const x = Math.round(target.left + 24 + Math.random() * Math.max(1, target.w - 48))
  const y = Math.round(target.top + 44 + Math.random() * Math.max(1, target.h - 88))
  await runInput('mouse', { x, y, clicks: 1 }).catch(() => '')
  ambientLog(`poke ${String(target.title).slice(0, 30)} (${target.proc})`)
  roamStats.lastText = `戳了 ${target.proc}`
  await petSay(pick(['戳一下~', '这里也能点？', '手痒~']), '点击回应-开心跃动', 1600).catch(() => {})
  return true
}

async function tryBackgroundClick(settings) {
  const petRect = await currentPetRect()
  const controls = await listControls(true).catch(() => [])
  const now = Date.now()
  const safe = controls.filter((c) => {
    if (!c.enabled || c.w < 16 || c.h < 12) return false
    if (!c.name || NO_TOUCH_CONTROL.test(c.name) || DANGER_CONTROL.test(c.name) || recentlyTouched(c)) return false
    if (settings.privacy === 2 && !SAFE_CONTROL.test(c.name)) return false
    if (SENSITIVE_APP.test(`${c.proc} ${c.title}`)) return false
    if (DANGER_TITLE.test(c.title)) return false
    if (PET_TITLE.test(c.title) || DSH_TITLE.test(c.title)) return false
    if (petRect && c.left + c.w / 2 >= petRect.left - 20 && c.left + c.w / 2 <= petRect.left + petRect.w + 20 &&
        c.top + c.h / 2 >= petRect.top - 20 && c.top + c.h / 2 <= petRect.top + petRect.h + 20) return false
    return true
  })
  if (safe.length === 0) return false
  const control = pick(safe)
  markTouched(control)
  await runInput('invoke', { handle: control.hwnd, text: control.name })
  roamStats.clicks += 1
  roamStats.lastText = `戳了后台的「${control.name}」`
  lastClickAt = now
  await petSay(pick(PET_LINES), pick(PET_NORMAL_ANIMS), 1800)
  return true
}

async function tryClickPoint(point, privacy, petRect) {
  if (await getIdleMs() < IDLE_GUARD_MS) return null
  const before = await getForeground().catch(() => null)
  if (!before) return null
  if (petOpenedForeground(before)) return null
  if (DSH_TITLE.test(String(before.title ?? '')) || /deepseek harness/i.test(String(before.proc ?? ''))) return null
  const settings = loadSettings()
  if (!settings.enabled) return null
  const sensitive = SENSITIVE_APP.test(`${before.proc} ${before.title}`)
  if (sensitive && !settings.allowSensitive) return null
  if (DANGER_TITLE.test(before.title) && !(sensitive && settings.allowSensitive)) return null

  let target = point
  if (privacy === 2 || privacy === 3) {
    if (!petRect) return null
    const petCx = petRect.left + petRect.w / 2
    const petCy = petRect.top + petRect.h / 2
    const controls = await listControls()
    const safe = controls.filter((control) => {
      if (!control.enabled || control.w < 16 || control.h < 12) return false
      if (!control.name || NO_TOUCH_CONTROL.test(control.name) || recentlyTouched(control)) return false
      // 等级 2 只点安全白名单；等级 3 放宽到附近的按钮，但危险按钮一律不点。
      if (privacy === 2 && !SAFE_CONTROL.test(control.name)) return false
      if (privacy === 3 && DANGER_CONTROL.test(control.name)) return false
      const cx = control.left + control.w / 2
      const cy = control.top + control.h / 2
      return Math.hypot(cx - petCx, cy - petCy) <= NEARBY_CLICK_PX
    })
    if (safe.length === 0) return null
    const control = pick(safe)
    markTouched(control)
    target = { x: Math.round(control.left + control.w / 2), y: Math.round(control.top + control.h / 2) }
    const again = await getForeground().catch(() => null)
    if (!again || again.hwnd !== before.hwnd) return null
  }
  await runInput('tap', { x: target.x, y: target.y })
  roamStats.clicks += 1

  await new Promise((resolve) => setTimeout(resolve, 650))
  const after = await getForeground().catch(() => null)
  const desktopAfter = after === null || isDesktop(after)
  const happened = after !== null && (after.hwnd !== before.hwnd || after.title !== before.title) && !desktopAfter

  lastClickAt = Date.now()
  roamStats.lastText = happened ? '点到有反应的东西了' : '戳了一下'

  if (happened) {
    roamStats.impacts += 1
    impactTimes.push(Date.now())
    impactTimes = impactTimes.filter((t) => Date.now() - t < 10 * 60 * 1000)
    if (impactTimes.length >= 3) {
      cooldownUntil = Date.now() + 5 * 60 * 1000
      impactTimes = []
      await petSay('先躲一会…', '点击回应-害羞惊讶', 2200)
      return 'impact'
    }
  }

  const oops = happened
  await petSay(oops ? pick(PET_OOPS) : pick(PET_LINES), oops ? pick(PET_OOPS_ANIMS) : pick(PET_NORMAL_ANIMS), oops ? 2600 : 1800)
  return oops ? 'impact' : 'poke'
}

async function roamTick() {
  if (!loadSettings().enabled || roamPaused) return
  if (screenLocked()) {
    // never send clicks/keys into the lock screen
    scheduleRoam(60_000)
    return
  }
  if (guardBlocked()) {
    scheduleRoam(60_000)
    return
  }
  const settings = loadSettings()
  const nextGap = () => randomInt(ROAM_GAP_MIN_MS, ROAM_GAP_MAX_MS)

  if (Date.now() < cooldownUntil) {
    scheduleRoam(nextGap())
    return
  }

  const v = await getVirtualScreen().catch(() => null)
  if (!v) {
    scheduleRoam(nextGap())
    return
  }

  // 走一段真实的走路动画（螃蟹走路/原地漂浮踏步/原地左转奔跑），
  // 动画本身带行进时间，走完之前不瞬移、不重复触发。
  if (await petWalk()) roamStats.moves += 1
  await sleep(randomInt(WALK_WAIT_MIN_MS, WALK_WAIT_MAX_MS))
  if (!loadSettings().enabled || roamPaused) return
  if (guardBlocked()) {
    scheduleRoam(nextGap())
    return
  }

  // 用户正在打字/动鼠标时绝不抢焦点（否则点桌面会把输入焦点抢走）。
  if (await getIdleMs() < IDLE_GUARD_MS) {
    scheduleRoam(nextGap())
    return
  }

  if (settings.touchEnabled && Date.now() - lastClickAt >= CLICK_COOLDOWN_MS && Math.random() <= (PRIVACY[settings.privacy]?.chance ?? 0.4)) {
    const petRect = await currentPetRect()
    const privacy = settings.privacy
    let point = null
    if (privacy === 1) {
      for (let attempt = 0; attempt < 30; attempt++) {
        const candidate = randomPointIn(v)
        if (petRect && insideRect(candidate, petRect, 30)) continue
        const hit = await hitPoint(candidate.x, candidate.y).catch(() => null)
        if (isDesktop(hit)) {
          point = candidate
          break
        }
      }
    } else if (privacy === 2 || privacy === 3) {
      const didBg = Math.random() < 0.5 ? await tryBackgroundClick(settings).catch(() => false) : false
      const didHands = didBg ? false : await handsOnPoke(settings).catch(() => false)
      if (!didBg && !didHands) await tryClickPoint(null, privacy, petRect)
      scheduleRoam(nextGap())
      return
    }

    if (point !== null) await tryClickPoint(point, privacy, petRect)
  }

  scheduleRoam(nextGap())
}

// ---------------------------------------------------------------------------
// companion: app scan + media detection + idle auto-open
// ---------------------------------------------------------------------------

const APP_CATEGORY_RULES = [
  ['music', /(音乐|酷狗|酷我|网易云|qq音乐|spotify|foobar|千千|汽水|music|kugou|kuwo|cloudmusic)/i],
  ['video', /(视频|哔哩|bilibili|爱奇艺|优酷|腾讯视频|vlc|potplayer|mpc|播放器|player|抖音|快手|youtube)/i],
  ['browser', /(浏览器|chrome|msedge|edge|firefox|opera|brave)/i],
  ['game', /(游戏|steam|epic|wegame|game)/i],
  ['office', /(word|excel|powerpoint|wps|office|记事本|notepad|onenote)/i],
  ['sensitive', /(微信|wechat|weixin|qq|tim|钉钉|飞书|邮件|邮箱|支付宝|alipay|银行|bank|支付|钱包|wallet|证券|交易|炒股|密码|账号|账户|保险|理财|京东|淘宝|拼多多|美团|携程|12306)/i],
]

function classifyApp(name = '', path = '') {
  const text = `${name} ${path}`
  for (const [category, re] of APP_CATEGORY_RULES) {
    if (re.test(text)) return category
  }
  return 'other'
}

function appBinary(path = '') {
  return String(path).split(/[\\/]/).pop()?.toLowerCase() ?? ''
}

// 旧版 Windows Media Player 首次启动会弹“初始设置”向导；桌宠自动关怀永远不要碰它。
function isLegacyWmpApp(app) {
  const path = String(app?.path ?? '').trim()
  const name = String(app?.name ?? '').trim()
  if (path.toLowerCase().startsWith('uwp:')) return false
  if (appBinary(path) === 'wmplayer.exe') return true
  if (/\\windows media player\\/i.test(path)) return true
  return /旧版\s*windows\s*media\s*player|legacy windows media player/i.test(name)
}

function isAutoOpenedMediaFile(path = '') {
  return /\.(wav|mp3|wma|m4a|aac|flac|ogg|opus|mp4|mkv|avi|mov|webm)$/i.test(String(path).trim())
}

async function scanApps() {
  let list = []
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', APPS_SCRIPT],
      { timeout: 120_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
    )
    const parsed = JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim() || '[]')
    list = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    list = []
  }
  const seen = new Set()
  const apps = []
  for (const item of list) {
    const name = String(item?.name ?? '').trim()
    const path = String(item?.path ?? '').trim()
    if (!name || !path) continue
    if (/^(卸载|卸载程序|uninstall|remove)/i.test(name)) continue
    if (/(^|[\\/])(unins|uninstall)[^\\/]*$/i.test(path)) continue
    if (isLegacyWmpApp({ name, path })) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    apps.push({ name, path, category: classifyApp(name, path) })
  }
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    writeFileSync(APPS_FILE, JSON.stringify({ at: Date.now(), apps }, null, 2), 'utf8')
  } catch {
    // cache write is best effort
  }
  return apps
}

function readAppsFile() {
  try {
    const raw = JSON.parse(readFileSync(APPS_FILE, 'utf8'))
    if (Array.isArray(raw?.apps)) return raw.apps.filter((app) => !isLegacyWmpApp(app))
  } catch {
    // no cache yet
  }
  return []
}

async function ensureApps() {
  const apps = readAppsFile()
  if (apps.length > 0) return apps
  return scanApps()
}

let mediaCache = { at: 0, items: [] }

async function mediaSessions(force = false) {
  if (!force && Date.now() - mediaCache.at < AMBIENT_MEDIA_TTL_MS) return mediaCache.items
  let items = []
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', MEDIA_SCRIPT],
      { timeout: 25_000, windowsHide: true },
    )
    for (const line of splitLines(stdout)) {
      const parts = String(line).split('\t')
      if (parts[0] === 'MEDIA' && parts.length >= 3) {
        items.push({ status: parts[1] ?? '', appId: parts[2] ?? '', title: parts[3] ?? '', artist: parts[4] ?? '' })
      }
    }
  } catch {
    items = []
  }
  mediaCache = { at: Date.now(), items }
  return items
}

async function runningAppBinaries() {
  const set = new Set()
  try {
    const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    for (const line of splitLines(stdout)) {
      const m = String(line).match(/^"([^"]+)"/)
      if (m) set.add(m[1].toLowerCase())
    }
  } catch {
    // tasklist unavailable: assume nothing running
  }
  return set
}

const failedOpens = new Set()

function launchApp(app) {
  if (!app || typeof app.path !== 'string' || !app.path) return false
  if (isLegacyWmpApp(app)) {
    ambientLog(`launch skipped, legacy Windows Media Player blocked: ${app.name ?? app.path}`)
    return false
  }
  if (isAutoOpenedMediaFile(app.path)) {
    ambientLog(`launch skipped, never auto-open media files: ${app.name ?? app.path}`)
    return false
  }
  if (failedOpens.has(app.path)) return false
  if (!app.path.startsWith('uwp:') && !existsSync(app.path)) {
    failedOpens.add(app.path)
    ambientLog(`launch skipped, file missing: ${app.path}`)
    return false
  }
  try {
    if (app.path.startsWith('uwp:')) {
      const appId = app.path.slice(4)
      const child = spawn('explorer.exe', ['shell:AppsFolder\\' + appId], { detached: true, stdio: 'ignore', windowsHide: false })
      child.on('error', (error) => {
        failedOpens.add(app.path)
        ambientLog(`launch failed: ${app.name ?? app.path}: ${error?.message ?? error}`)
      })
      child.unref()
      return true
    }
    // 不少启动器（如抖音）用 spawn(exe) 会静默退出，走 ShellExecute 语义（explorer 打开）才稳。
    const child = spawn('explorer.exe', [app.path], { detached: true, stdio: 'ignore', windowsHide: false })
    // spawn 的失败是异步 error 事件，不挂监听会作为未捕获异常把整个 host 打挂。
    child.on('error', (error) => {
      failedOpens.add(app.path)
      ambientLog(`launch failed: ${app.name ?? app.path}: ${error?.message ?? error}`)
    })
    child.unref()
    setTimeout(() => {
      try {
        execFile('tasklist', ['/FI', `IMAGENAME eq ${appBinary(app.path)}`], { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
          if (error) return
          const text = String(stdout ?? '').toLowerCase()
          if (!text.includes(appBinary(app.path))) { failedOpens.add(app.path); ambientLog(`launch failed: ${app.name ?? app.path} did not start`) }
        })
      } catch { }
    }, 15_000).unref?.()
    return true
  } catch {
    failedOpens.add(app.path)
    return false
  }
}

let petOpened = null
let lastOpenName = ''
let ambientTimer = null
let ambientPaused = false
let lastOpenAt = 0
let lastPauseAt = 0
let opensToday = 0
let nextOpenAt = 0

function petOpenedForeground(before) {
  if (!petOpened || Date.now() > petOpened.until || !before) return false
  return String(before.proc ?? '').toLowerCase() === petOpened.proc
}

function ambientWanted() {
  const settings = loadSettings()
  return settings.enabled && (settings.privacy === 2 || settings.privacy === 3) && settings.ambientEnabled
}

function stopAmbient() {
  ambientPaused = true
  if (ambientTimer !== null) {
    clearTimeout(ambientTimer)
    ambientTimer = null
  }
}

function scheduleAmbient(delay = AMBIENT_INTERVAL_MS) {
  if (ambientTimer !== null) clearTimeout(ambientTimer)
  ambientTimer = setTimeout(() => {
    ambientTimer = null
    void ambientTick().catch(() => {})
  }, delay)
}

function startAmbient() {
  ambientPaused = false
  if (ambientTimer === null) scheduleAmbient(8_000)
}

function syncAmbient() {
  if (ambientWanted()) startAmbient()
  else stopAmbient()
}

function ambientLog(text) {
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    writeFileSync(AMBIENT_LOG, `${new Date().toISOString()} ${text}\n`, { flag: 'a' })
  } catch {
    // logging is best effort
  }
}

function profileRoot() {
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let i = 0; i < 6; i += 1) {
      dir = dirname(dir)
      if (basename(dirname(dir)) === 'profiles' && existsSync(join(dir, 'package.json'))) return dir
    }
  } catch {}
  return join(homedir(), '.dsh', 'profiles', 'desktop')
}

// Runtime copy of dsh-pet's Electron helper. We never modify the installed
// dsh-pet package on disk; at plugin start we copy its helper, patch the copy,
// and redirect dsh-pet's in-process spawn() calls to that copy.
function petRuntimeRoot() {
  return join(TOUCH_DIR, 'dsh-pet-runtime')
}

function petHelperRoot() {
  return join(petRuntimeRoot(), 'runtime', 'electron-helper')
}

function ensurePetRuntimeCopy() {
  const source = join(profileRoot(), 'node_modules', 'dsh-pet')
  const srcHelper = join(source, 'runtime', 'electron-helper')
  const destRoot = petRuntimeRoot()
  const destHelper = petHelperRoot()
  if (!existsSync(join(srcHelper, 'main.js'))) return false
  try {
    const sigFile = join(destRoot, 'runtime-source.json')
    const srcPkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
    const sig = JSON.stringify({
      version: srcPkg.version ?? '',
      mainMtime: statSync(join(srcHelper, 'main.js')).mtimeMs,
      mainSize: statSync(join(srcHelper, 'main.js')).size,
      pkgMtime: statSync(join(source, 'package.json')).mtimeMs,
    })
    if (existsSync(join(destHelper, 'main.js')) && existsSync(sigFile) && readFileSync(sigFile, 'utf8') === sig) {
      return true
    }
    mkdirSync(dirname(destHelper), { recursive: true })
    cpSync(srcHelper, destHelper, { recursive: true, force: true })
    const linkDir = (name, target) => {
      const link = join(destRoot, name)
      try {
        if (!existsSync(link)) symlinkSync(target, link, 'junction')
      } catch {
        try { cpSync(target, link, { recursive: true, force: true }) } catch {}
      }
    }
    linkDir('assets', join(source, 'assets'))
    linkDir('node_modules', join(source, 'node_modules'))
    try {
      if (!existsSync(join(destRoot, 'package.json'))) {
        writeFileSync(join(destRoot, 'package.json'), readFileSync(join(source, 'package.json')))
      }
    } catch {}
    writeFileSync(sigFile, sig)
    return existsSync(join(destHelper, 'main.js'))
  } catch (error) {
    petInstallLog('runtime copy failed: ' + (error?.message ?? error))
    return false
  }
}

let helperSpawnRedirectInstalled = false
let originalHelperCleanupDone = false

function installHelperSpawnRedirect() {
  if (helperSpawnRedirectInstalled) return
  try {
    const require = createRequire(import.meta.url)
    const cp = require('node:child_process')
    if (!cp.__screenPetSpawnRedirect) {
      const origSpawn = cp.spawn
      const runtimeMain = join(petHelperRoot(), 'main.js')
      cp.spawn = function screenPetRedirectSpawn(command, args, options) {
        try {
          if (Array.isArray(args)) {
            let hit = false
            const out = args.map((arg) => {
              if (typeof arg === 'string' && /dsh-pet[\\/]+runtime[\\/]+electron-helper[\\/]+main\.js$/i.test(arg)) {
                hit = true
                return runtimeMain
              }
              return arg
            })
            if (hit) return origSpawn.call(this, command, out, options)
          }
        } catch {}
        return origSpawn.call(this, command, args, options)
      }
      cp.__screenPetSpawnRedirect = true
      try { syncBuiltinESMExports() } catch {}
      petInstallLog('helper spawn redirect installed -> ' + runtimeMain)
    }
    helperSpawnRedirectInstalled = true
  } catch (error) {
    petInstallLog('spawn redirect failed: ' + (error?.message ?? error))
  }
}

function stopOriginalHelpersOnce() {
  if (originalHelperCleanupDone) return
  originalHelperCleanupDone = true
  setTimeout(() => {
    try {
      const command = [
        "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\"",
        "| Where-Object { $_.CommandLine -like '*electron-helper\\main.js*' -and $_.CommandLine -notlike '*dsh-pet-runtime*' }",
        '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      ].join(' ')
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true,
        timeout: 8000,
      })
    } catch {}
  }, 700)
}

function profilePackagePath() {
  return join(profileRoot(), 'package.json')
}

function petInstallState() {
  try {
    const pkg = JSON.parse(readFileSync(profilePackagePath(), 'utf8'))
    const dep = pkg?.dependencies?.['dsh-pet'] ?? null
    const bundle = Array.isArray(pkg?.dsh?.profile?.bundles) && pkg.dsh.profile.bundles.includes('dsh-pet')
    const present = existsSync(join(dirname(profilePackagePath()), 'node_modules', 'dsh-pet', 'package.json'))
    return { dep, bundle, present, ok: Boolean(dep && bundle && present) }
  } catch {
    return { dep: null, bundle: false, present: false, ok: false }
  }
}

function npmCliPath() {
  const candidates = [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return null
}

function petInstallLog(text) {
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    appendFileSync(join(TOUCH_DIR, 'pet-install.log'), `${new Date().toISOString()} ${text}\n`)
  } catch {}
}

function installPetInBackground() {
  const profile = profileRoot()
  const pkgPath = join(profile, 'package.json')
  try {
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      pkg.dsh = pkg.dsh || {}
      pkg.dsh.profile = pkg.dsh.profile || {}
      const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
      if (!bundles.includes('dsh-pet')) {
        bundles.push('dsh-pet')
        pkg.dsh.profile.bundles = bundles
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
        petInstallLog('bundle entry added to ' + pkgPath)
      }
    }
  } catch (error) {
    petInstallLog('bundle edit failed: ' + (error?.message ?? error))
  }
  const cli = npmCliPath()
  if (!cli) {
    petInstallLog('npm CLI not found; falling back to tarball download')
    void installPetFromTarball().catch((error) => petInstallLog('tarball install failed: ' + (error?.message ?? error)))
    return
  }
  petInstallLog(`installing dsh-pet@latest into ${profile} via ${cli}`)
  try {
    const child = spawn(process.execPath, [cli, 'install', 'dsh-pet@latest', '--prefix', profile, '--no-audit', '--no-fund'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (data) => petInstallLog(String(data).trim().slice(0, 400)))
    child.stderr.on('data', (data) => petInstallLog(String(data).trim().slice(0, 400)))
    child.on('error', (error) => petInstallLog('spawn error: ' + (error?.message ?? error)))
    child.on('exit', (code) => {
      petInstallLog(`install exited code=${code}`)
      if (code === 0) {
        petInstallLog('restart DSH to load dsh-pet')
      } else {
        void installPetFromTarball().catch((error) => petInstallLog('tarball install failed: ' + (error?.message ?? error)))
      }
    })
  } catch (error) {
    petInstallLog('install failed: ' + (error?.message ?? error))
  }
}

async function installPetFromTarball() {
  const profile = profileRoot()
  const mirrors = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
  let meta = null
  for (const base of mirrors) {
    try {
      const res = await fetch(`${base}/dsh-pet/latest`, { signal: AbortSignal.timeout(20_000) })
      if (!res.ok) throw new Error(`status ${res.status}`)
      const json = await res.json()
      if (json?.version && json?.dist?.tarball) {
        meta = json
        break
      }
    } catch (error) {
      petInstallLog(`registry ${base} failed: ${error?.message ?? error}`)
    }
  }
  if (!meta) throw new Error('no registry reachable')
  const version = String(meta.version)
  const tgz = join(tmpdir(), `dsh-pet-${Date.now()}.tgz`)
  const work = join(tmpdir(), `dsh-pet-${Date.now()}-x`)
  petInstallLog(`downloading dsh-pet@${version}`)
  let buf = null
  for (const url of [meta.dist.tarball, String(meta.dist.tarball).replace('registry.npmjs.org', 'registry.npmmirror.com')]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(180_000) })
      if (!res.ok) throw new Error(`status ${res.status}`)
      buf = Buffer.from(await res.arrayBuffer())
      break
    } catch (error) {
      petInstallLog(`tarball ${url} failed: ${error?.message ?? error}`)
    }
  }
  if (!buf) throw new Error('tarball download failed')
  writeFileSync(tgz, buf)
  mkdirSync(work, { recursive: true })
  await execFileAsync('tar', ['-xzf', tgz, '-C', work])
  const root = join(work, 'package')
  if (!existsSync(join(root, 'package.json'))) throw new Error('bad tarball layout')
  const target = join(profile, 'node_modules', 'dsh-pet')
  rmSync(target, { recursive: true, force: true })
  mkdirSync(dirname(target), { recursive: true })
  cpSync(root, target, { recursive: true })
  const pkgPath = join(profile, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.dependencies = pkg.dependencies || {}
  pkg.dependencies['dsh-pet'] = version
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!bundles.includes('dsh-pet')) bundles.push('dsh-pet')
  pkg.dsh.profile.bundles = bundles
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  rmSync(work, { recursive: true, force: true })
  petInstallLog(`installed dsh-pet@${version} via tarball (${target}); restart DSH`)
}

/**
 * dsh-pet 的桌面小窗口不会向本插件上报「被戳/被拖动」，孙尚香台词就永远听不到。
 * 这里在启动时给它的 input.js 补一层：点击/甩出/放下/甩动时写一条 say 气泡，
 * 语音轮询会把气泡念出来。补丁带标记，幂等；首次写入前留 .bak-pokescreen 备份。
 */
const POKE_MARK = '__POKE_PATCH_V1'
const POKE_HELPER = `/**
 * __POKE_PATCH_V1 by dsh-screen-pet：点击/拖动/甩动宠物时说一句互动台词。
 * 桌面 helper 走 bridge 模式（裸 HTTP 会被宿主 403），所以改用 /broadcast 写 say 气泡，
 * 由 dsh-screen-pet 的语音轮询念出来（本地克隆音色）。
 */
const __POKE_LINES = {
  tap: ['戳什么戳，本小姐在呢～', '别戳啦，人家忙着呢！', '手指头拿开啦！', '再戳我可要生气了哦', '本小姐在这儿，随叫随到～'],
  throw: ['哎哟！本小姐飞起来啦～', '你轻点扔啊！', '要晕啦要晕啦～', '天旋地转的，快接住我！'],
  drop: ['地板都被你震了！', '总算落地了……', '轻点放啦，笨蛋！'],
  swing: ['转起来啦～', '快放我下来！', '头晕眼花啦～', '飞一般的感觉！'],
};
let __pokeSwingAt = 0;
let __pokeTapAt = 0;
let __pokeThrowAt = 0;
let __pokeLastText = "";
let __pokeLastAt = 0;
function __pokeScreenPet(kind, petId) {
  try {
    const at = Date.now();
    if (kind === 'swing') {
      if (at - __pokeSwingAt < 1400) return;
      __pokeSwingAt = at;
    } else if (kind === 'tap') {
      if (at - __pokeTapAt < 700) return;
      __pokeTapAt = at;
    } else {
      if (at - __pokeThrowAt < 900) return;
      __pokeThrowAt = at;
    }
    const list = __POKE_LINES[kind] || __POKE_LINES.tap;
    let text = list[Math.floor(Math.random() * list.length)];
    if (text === __pokeLastText && at - __pokeLastAt < 1200) text = list[Math.floor(Math.random() * list.length)];
    __pokeLastText = text;
    __pokeLastAt = at;
    S.postAction(BASE + '/broadcast?pet=' + encodeURIComponent(petId || 'main') + '&surface=desktop', {
      text,
      duration: 2600,
    });
  } catch {}
}

`

function applyPetPokePatch() {
  try {
    const file = join(petHelperRoot(), 'sprite', 'input.js')
    if (!existsSync(file)) return false
    let src = readFileSync(file, 'utf8')
    const eol = src.includes('\r\n') ? '\r\n' : '\n'
    const swingCall = "__pokeScreenPet('swing'"
    if (src.includes(swingCall)) {
      const cleaned = src.split(eol).filter((line) => !line.includes(swingCall)).join(eol)
      if (cleaned !== src) {
        writeFileSync(file, cleaned)
        src = cleaned
      }
    }
    const hasHook = src.includes('__pokeScreenPet')
    const hasSwing = src.includes('__pokeSwingAt')
    const hasThrottle = src.includes('__pokeTapAt')
    if (hasHook && hasSwing && hasThrottle) return true
    let out = src
    let applied = 0
    const apply = (anchor, replacement) => {
      if (!out.includes(anchor)) return
      out = out.replace(anchor, replacement)
      applied += 1
    }
    // 甩动台词：拖动中速度超过 500px/s，1.4 秒最多一句
    const swingHook = [
      '    this.dragTrail = S.trimTrail(this.dragTrail, now);',
      [
        '    this.dragTrail = S.trimTrail(this.dragTrail, now);',
        '    // 甩动（不松手）：轨迹速度够快就隔 1.4 秒喊一句甩动台词',
        '    if (d.dragging && this.dragTrail.length >= 2) {',
        '      const ta = this.dragTrail[this.dragTrail.length - 2];',
        '      const tb = this.dragTrail[this.dragTrail.length - 1];',
        '      const dt = Math.max(1, tb.t - ta.t) / 1000;',
        "      if (Math.hypot(tb.x - ta.x, tb.y - ta.y) / dt > 500) __pokeScreenPet('swing', this.pet.id);",
        '    }',
      ].join(eol),
    ]
    if (!hasHook) {
      const strict = "'use strict';" + eol
      if (!out.includes(strict)) return false
      out = out.replace(strict, strict + eol + POKE_HELPER.replace(/\n/g, eol))
      const hooks = [
        ['    playClickSound();' + eol, '    playClickSound();' + eol + "    __pokeScreenPet('tap', this.pet.id);" + eol],
        ['        this.startThrow(px, py, v.vx, v.vy);', "        __pokeScreenPet('throw', this.pet.id);" + eol + '        this.startThrow(px, py, v.vx, v.vy);'],
        ['          this.startThrow(px, py, vel.vx, vel.vy);', "          __pokeScreenPet('throw', this.pet.id);" + eol + '          this.startThrow(px, py, vel.vx, vel.vy);'],
        ['          this.customPos = { rx: (px + this.halfW) / VIEW.w, ry: (py + this.halfH) / VIEW.h };', "          __pokeScreenPet('drop', this.pet.id);" + eol + '          this.customPos = { rx: (px + this.halfW) / VIEW.w, ry: (py + this.halfH) / VIEW.h };'],
      ]
      for (const [anchor, replacement] of hooks) apply(anchor, replacement)
    } else {
      if (hasHook && !hasThrottle) {
        const swingOnly = "    if (kind === 'swing') {" + eol + "      const at = Date.now();" + eol + "      if (at - __pokeSwingAt < 1400) return;" + eol + "      __pokeSwingAt = at;" + eol + "    }"
        const throttled = [
          "    const at = Date.now();",
          "    if (kind === 'swing') {",
          "      if (at - __pokeSwingAt < 1400) return;",
          "      __pokeSwingAt = at;",
          "    } else if (kind === 'tap') {",
          "      if (at - __pokeTapAt < 700) return;",
          "      __pokeTapAt = at;",
          "    } else {",
          "      if (at - __pokeThrowAt < 900) return;",
          "      __pokeThrowAt = at;",
          "    }",
        ].join(eol)
        apply('let __pokeSwingAt = 0;', 'let __pokeSwingAt = 0;' + eol + 'let __pokeTapAt = 0;' + eol + 'let __pokeThrowAt = 0;' + eol + 'let __pokeLastText = "";' + eol + 'let __pokeLastAt = 0;')
        apply(swingOnly, throttled)
        apply("    const text = list[Math.floor(Math.random() * list.length)];", [
          "    let text = list[Math.floor(Math.random() * list.length)];",
          "    if (text === __pokeLastText && at - __pokeLastAt < 1200) text = list[Math.floor(Math.random() * list.length)];",
          "    __pokeLastText = text;",
          "    __pokeLastAt = at;",
        ].join(eol))
      }
      // 旧版只补了点击/甩出/放下：补甩动台词
      const dropLine = "  drop: ['地板都被你震了！', '总算落地了……', '轻点放啦，笨蛋！'],"
      if (!out.includes('swing:')) {
        apply(dropLine, dropLine + eol + "  swing: ['转起来啦～', '快放我下来！', '头晕眼花啦～', '飞一般的感觉！'],")
      }
      if (!out.includes('__pokeSwingAt')) {
        const fnHead = 'function __pokeScreenPet(kind, petId) {' + eol + '  try {' + eol
        apply(fnHead, 'let __pokeSwingAt = 0;' + eol + fnHead + "    if (kind === 'swing') {" + eol + '      const at = Date.now();' + eol + '      if (at - __pokeSwingAt < 1400) return;' + eol + '      __pokeSwingAt = at;' + eol + '    }' + eol)
      }
      out = out.split(eol).filter((line) => !line.includes(swingCall)).join(eol)
    }
    if (applied === 0) return false
    writeFileSync(file + '.bak-pokescreen', src)
    writeFileSync(file, out)
    petInstallLog(`poke patch applied (${applied} hooks) -> ${file}`)
    return true
  } catch (error) {
    petInstallLog('poke patch failed: ' + (error?.message ?? error))
    return false
  }
}

const BUBBLE_MARK = '__BUBBLE_VOICE_PATCH_V2'
const BUBBLE_HELPER = `/**
 * __BUBBLE_VOICE_PATCH_V2 by dsh-screen-pet：把实际显示的工作状态气泡文本上报给桌宠语音。
 */
function __reportWorkBubble(petId, state, text) {
  try {
    if (typeof fetch !== 'function') return;
    var __base = (typeof BRIDGE !== 'undefined' && BRIDGE) ? 'dsh-pet-bridge://dsh-pet' : ORIGIN;
    if (!__base) return;
    fetch(__base + '/dsh-screen-pet/bubble', {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ source: 'work', pet: petId, state: state, text: String(text) }),
    }).catch(function () {});
  } catch (e) {}
}`

function applyPetBubblePatch() {
  try {
    const file = join(petHelperRoot(), 'events.js')
    if (!existsSync(file)) return false
    const src = readFileSync(file, 'utf8')
    if (src.includes(BUBBLE_MARK)) return true
    const eol = src.includes('\r\n') ? '\r\n' : '\n'
    let out = src
    if (out.includes('function __reportWorkBubble')) {
      const start = out.indexOf('function __reportWorkBubble')
      const blockStart = out.lastIndexOf('/**', start)
      const end = out.indexOf('\n}', start)
      if (blockStart < 0 || end < 0) return false
      out = out.slice(0, blockStart) + BUBBLE_HELPER.replace(/\n/g, eol) + out.slice(end + 2)
    } else {
      const head = 'PetSprite.prototype.onWorkTick = function onWorkTick(snapshot, tick) {'
      if (!out.includes(head)) return false
      out = out.replace(head, BUBBLE_HELPER.replace(/\n/g, eol) + eol + eol + head)
      const workAnchor = '  this.workText = (snapshot && snapshot.task) || configuredText || null;'
      if (!out.includes(workAnchor)) return false
      out = out.replace(workAnchor, [
        workAnchor,
        '  try {',
        "    const __voiceKey = String(state) + '|' + String(this.workText || '');",
        '    if (this.workText && this.__voiceBubbleKey !== __voiceKey) {',
        '      this.__voiceBubbleKey = __voiceKey;',
        '      __reportWorkBubble(this.pet && this.pet.id, state, this.workText);',
        '    }',
        '  } catch (e) {}',
      ].join(eol))
      const nullAnchor = '    this.workText = null;'
      if (!out.includes(nullAnchor)) return false
      out = out.replace(nullAnchor, nullAnchor + eol + '    this.__voiceBubbleKey = null;')
    }
    writeFileSync(file + '.bak-bubblevoice', src)
    writeFileSync(file, out)
    petInstallLog(`bubble voice patch applied -> ${file}`)
    return true
  } catch (error) {
    petInstallLog('bubble voice patch failed: ' + (error?.message ?? error))
    return false
  }
}

/**
 * Fixed-position dock: when the pet is dropped near a screen edge (the slow
 * "put down" release in dsh-pet's input.js), tell dsh-screen-pet so it can
 * park the pet, hide it and show the edge icon.
 */
const DOCK_HELPER_MARK = '__DOCK_DRAG_PATCH_V9'
const DOCK_HELPER = `/**
 * __DOCK_DRAG_PATCH_V9 by dsh-screen-pet：慢速放下位置上report给插件，并接收主进程推送的恢复位置指令。
 * 拖拽开始/结束由 native-drag-mover.ps1 直接写 dock-drag.json，渲染端不再发 fetch（避免主进程卡顿）。
 * 慢速放下才上报 dock-drop；抛掷飞出去由 dsh-pet 的 startThrow 接管。
 */
function __reportDockDrop(x, y) {
  try {
    if (typeof fetch !== 'function') return;
    var __base = (typeof BRIDGE !== 'undefined' && BRIDGE) ? 'dsh-pet-bridge://dsh-pet' : ORIGIN;
    if (!__base) return;
    fetch(__base + '/dsh-screen-pet/dock-drop', {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ x: Number(x) || 0, y: Number(y) || 0 }),
    }).catch(function () {});
  } catch (e) {}
}
window.__screenPetApplyRestore = function (cmd) {
  try {
    if (!cmd || typeof cmd !== 'object') return;
    if (typeof sprites === 'undefined' || !sprites || !sprites.length) return;
    var sp = null;
    for (var i = 0; i < sprites.length; i++) {
      if (sprites[i] && sprites[i].pet && sprites[i].pet.id === 'main') { sp = sprites[i]; break; }
    }
    if (!sp || typeof sp.moveToCenter !== 'function') return;
    if (sp.dragState && sp.dragState.active) return;
    var hw = sp.halfW || 0;
    var hh = sp.halfH || 0;
    var margin = 28;
    var minX = VIEW.x + hw + margin;
    var maxX = VIEW.x + VIEW.w - hw - margin;
    var minY = VIEW.y + hh + margin;
    var maxY = VIEW.y + VIEW.h - hh - margin;
    if (maxX < minX) { minX = maxX = VIEW.x + VIEW.w / 2; }
    if (maxY < minY) { minY = maxY = VIEW.y + VIEW.h / 2; }
    var edge = cmd.edge || 'right';
    var offset = Number(cmd.offset);
    if (!isFinite(offset)) offset = 0.5;
    offset = Math.max(0, Math.min(1, offset));
    var cx = VIEW.x + VIEW.w / 2;
    var cy = VIEW.y + VIEW.h / 2;
    if (edge === 'left') { cx = minX; cy = VIEW.y + offset * VIEW.h; }
    else if (edge === 'right') { cx = maxX; cy = VIEW.y + offset * VIEW.h; }
    else if (edge === 'top') { cy = minY; cx = VIEW.x + offset * VIEW.w; }
    else { cy = maxY; cx = VIEW.x + offset * VIEW.w; }
    cx = Math.max(minX, Math.min(maxX, cx));
    cy = Math.max(minY, Math.min(maxY, cy));
    sp.moveToCenter((cx - VIEW.x) / VIEW.w, (cy - VIEW.y) / VIEW.h, 'instant', 0);
  } catch (e) {}
}`

function applyPetDockPatch() {
  try {
    const file = join(petHelperRoot(), 'sprite', 'input.js')
    if (!existsSync(file)) return false
    const src = readFileSync(file, 'utf8')
    if (src.includes(DOCK_HELPER_MARK)) return true
    const eol = src.includes('\r\n') ? '\r\n' : '\n'
    let out = src
    const pokeDecl = 'const __POKE_LINES = {'
    if (out.includes('__reportDockDrag') || out.includes('__reportDockDrop')) {
      const start = out.includes('__reportDockDrag') ? out.indexOf('__reportDockDrag') : out.indexOf('__reportDockDrop')
      const blockStart = out.lastIndexOf('/**', start)
      const pokeAt = out.indexOf(pokeDecl, start)
      if (blockStart < 0 || pokeAt < 0) return false
      out = out.slice(0, blockStart) + out.slice(pokeAt)
    }
    if (!out.includes(pokeDecl)) return false
    out = out.replace(pokeDecl, DOCK_HELPER.replace(/\n/g, eol) + eol + eol + pokeDecl)
    const dropCall = 'try { if (e && Number.isFinite(e.screenX)) __reportDockDrop(e.screenX, e.screenY); } catch (e2) {}'
    out = out.split(eol).filter((line) => !line.includes(dropCall)).join(eol)
    const dropAnchor = "          __pokeScreenPet('drop', this.pet.id);" + eol
    if (!out.includes(dropAnchor)) return false
    out = out.replace(dropAnchor, '          ' + dropCall + eol + dropAnchor)
    out = out.split(eol).filter((line) => !line.includes('__reportDockDrag') && !line.includes('__startDockMovePoll')).join(eol)
    if (out === src) return false
    writeFileSync(file + '.bak-dockdrop', src)
    writeFileSync(file, out)
    petInstallLog(`dock drop patch applied -> ${file}`)
    return true
  } catch (error) {
    petInstallLog('dock drop patch failed: ' + (error?.message ?? error))
    return false
  }
}

const PET_BOUNCE_MARK = '__PET_BOUNCE_PATCH_V1'
const PET_BOUNCE_HELPER = `/**
 * __PET_BOUNCE_PATCH_V1 by dsh-screen-pet: say a short line when the thrown pet hits a wall or floor.
 */
const __SCREEN_PET_BOUNCE_LINES = [
  '弹弹弹，好玩吗？',
  '哎哟喂，摔到啦！',
  '接住我呀笨蛋！',
  '本小姐的弹跳力，服不服？',
  '地上凉，快接住我！',
];
function __screenPetBounceVoice(petId) {
  try {
    const at = Date.now();
    if (at - (window.__screenPetBounceAt || 0) < 700) return;
    window.__screenPetBounceAt = at;
    const text = __SCREEN_PET_BOUNCE_LINES[Math.floor(Math.random() * __SCREEN_PET_BOUNCE_LINES.length)];
    S.postAction(BASE + '/broadcast?pet=' + encodeURIComponent(petId || 'main') + '&surface=desktop', { text, duration: 2600 });
  } catch (e) {}
}`

function applyPetBouncePatch() {
  try {
    const file = join(petHelperRoot(), 'sprite', 'motion.js')
    if (!existsSync(file)) return false
    const src = readFileSync(file, 'utf8')
    if (src.includes(PET_BOUNCE_MARK)) return true
    const eol = src.includes('\r\n') ? '\r\n' : '\n'
    let out = src
    const head = 'Object.assign(PetSprite.prototype, {'
    if (!out.includes(head)) return false
    if (!out.includes('function __screenPetBounceVoice')) {
      out = out.replace(head, PET_BOUNCE_HELPER.replace(/\n/g, eol) + eol + eol + head)
    }
    const hitAnchor = '      if (res.hit !== null) this.playImpactAnim(res.hit.speed);'
    if (!out.includes(hitAnchor)) return false
    out = out.replace(hitAnchor, [
      '      if (res.hit !== null) {',
      '        this.playImpactAnim(res.hit.speed);',
      '        try { __screenPetBounceVoice(this.pet.id); } catch (e2) {}',
      '      }',
    ].join(eol))
    writeFileSync(file + '.bak-bounce', src)
    writeFileSync(file, out)
    petInstallLog(`bounce voice patch applied -> ${file}`)
    return true
  } catch (error) {
    petInstallLog('bounce voice patch failed: ' + (error?.message ?? error))
    return false
  }
}

const PET_BRIDGE_MARK = '__SCREEN_PET_BRIDGE_V1'
const PET_RESTORE_WATCH_MARK = '__SCREEN_PET_RESTORE_WATCH_V1'
const PET_BRIDGE_PATCH = `    /* __SCREEN_PET_BRIDGE_V1: let helper main reach local screen-pet HTTP routes */
    if (url.pathname.startsWith('/dsh-screen-pet/')) {
      try {
        const __headers = {};
        const __ct = request.headers.get('content-type');
        if (__ct) __headers['content-type'] = __ct;
        const __body = method === 'POST' || method === 'PUT' || method === 'PATCH' ? await request.text() : undefined;
        const __resp = await fetch(origin + url.pathname + url.search, { method, headers: __headers, body: __body });
        const __text = await __resp.text();
        return new Response(__text, { status: __resp.status, headers: { 'access-control-allow-origin': '*', 'content-type': __resp.headers.get('content-type') || 'application/json' } });
      } catch (__err) {
        return new Response(JSON.stringify({ ok: false, message: String(__err && __err.message ? __err.message : __err) }), { status: 502, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
      }
    }`
const PET_RESTORE_WATCH_PATCH = `    /* __SCREEN_PET_RESTORE_WATCH_V1: watch restore command file and push to pet renderers */
    try {
      const __fs = require('node:fs');
      const __path = require('node:path');
      const __os = require('node:os');
      const { BrowserWindow } = require('electron');
      const __spDir = __path.join(__os.homedir(), '.dsh', 'dsh-screen-pet');
      const __spFile = __path.join(__spDir, 'pet-command.json');
      let __spLast = 0;
      try {
        const cur = JSON.parse(__fs.readFileSync(__spFile, 'utf8'));
        if (cur && Number(cur.id)) __spLast = Number(cur.id);
      } catch {}
      const __spApply = () => {
        try {
          const cur = JSON.parse(__fs.readFileSync(__spFile, 'utf8'));
          const id = Number(cur && cur.id) || 0;
          if (!id || id <= __spLast) return;
          __spLast = id;
          const cmd = JSON.stringify({ edge: cur.edge, offset: cur.offset });
          const js = 'window.__screenPetApplyRestore && window.__screenPetApplyRestore(' + cmd + ');';
          for (const w of BrowserWindow.getAllWindows()) {
            if (!w || w.isDestroyed()) continue;
            try { w.webContents.executeJavaScript(js).catch(() => {}); } catch {}
          }
        } catch {}
      };
      try {
        __fs.watch(__spDir, { persistent: false }, (ev, name) => {
          if (!name || String(name).indexOf('pet-command') === 0) __spApply();
        });
      } catch {}
  } catch {}`

const PET_RELOAD_WATCH_MARK = '__SCREEN_PET_RELOAD_WATCH_V1'
const PET_RELOAD_WATCH_PATCH = `    /* __SCREEN_PET_RELOAD_WATCH_V1: reload helper renderers when watchdog reports missing content */
    try {
      const __rfs = require('node:fs');
      const __rpath = require('node:path');
      const __ros = require('node:os');
      const __relFile = __rpath.join(__ros.homedir(), '.dsh', 'dsh-screen-pet', 'pet-reload.json');
      const __relAck = __rpath.join(__ros.homedir(), '.dsh', 'dsh-screen-pet', 'pet-reload.ack');
      let __relLast = 0;
      try {
        const cur = JSON.parse(__rfs.readFileSync(__relFile, 'utf8'));
        if (cur && Number(cur.id)) __relLast = Number(cur.id);
      } catch {}
      const __relApply = () => {
        try {
          const cur = JSON.parse(__rfs.readFileSync(__relFile, 'utf8'));
          const id = Number(cur && cur.id) || 0;
          if (!id || id <= __relLast) return;
          __relLast = id;
          const { BrowserWindow } = require('electron');
          for (const w of BrowserWindow.getAllWindows()) {
            if (!w || w.isDestroyed()) continue;
            try { w.webContents.reload(); } catch {}
          }
          try { __rfs.writeFileSync(__relAck, String(id)); } catch {}
          try { console.error('[dsh-pet] reload by pet-watchdog id=' + id); } catch {}
        } catch {}
      };
      try {
        __rfs.watch(__rpath.dirname(__relFile), { persistent: false }, (ev, name) => {
          if (!name || String(name).indexOf('pet-reload') === 0) __relApply();
        });
      } catch {}
    } catch {}`

function applyPetBridgePatch() {
  try {
    const file = join(petHelperRoot(), 'main', 'bridge.js')
    if (!existsSync(file)) return false
    const src = readFileSync(file, 'utf8')
    const eol = src.includes('\r\n') ? '\r\n' : '\n'
    let out = src
    if (!out.includes(PET_BRIDGE_MARK)) {
      const anchor = "    const method = request.method || 'GET';" + eol
      if (!out.includes(anchor)) return false
      out = out.replace(anchor, anchor + PET_BRIDGE_PATCH.replace(/\n/g, eol) + eol)
    }
    if (!out.includes(PET_RESTORE_WATCH_MARK)) {
      const watchAnchor = '  function startBridgeCallback() {' + eol
      if (!out.includes(watchAnchor)) return false
      out = out.replace(watchAnchor, watchAnchor + PET_RESTORE_WATCH_PATCH.replace(/\n/g, eol) + eol)
    }
    if (!out.includes(PET_RELOAD_WATCH_MARK)) {
      const watchAnchor = '  function startBridgeCallback() {' + eol
      if (!out.includes(watchAnchor)) return false
      out = out.replace(watchAnchor, watchAnchor + PET_RELOAD_WATCH_PATCH.replace(/\n/g, eol) + eol)
    }
    if (out === src) return true
    writeFileSync(file + '.bak-screen-pet', src)
    writeFileSync(file, out)
    petInstallLog(`screen-pet bridge patch applied -> ${file}`)
    return true
  } catch (error) {
    petInstallLog('screen-pet bridge patch failed: ' + (error?.message ?? error))
    return false
  }
}

const PET_RAW_INPUT_MARK = '__SCREEN_PET_DRAG_RAW_V3'
const PET_DIRECT_SEND_MARK = '__SCREEN_PET_DRAG_RAW_V3'

function applyPetDragRawPatch() {
  try {
    const dir = join(petHelperRoot(), 'sprite')
    const initFile = join(dir, 'init.js')
    const inputFile = join(dir, 'input.js')
    if (!existsSync(initFile) || !existsSync(inputFile)) return false
    let changed = false
    const initSrc = readFileSync(initFile, 'utf8')
    if (initSrc.includes('pointerrawupdate') || initSrc.includes('__SCREEN_PET_DRAG_RAW') || initSrc.includes('_rawPointerAt')) {
      const eol = initSrc.includes('\r\n') ? '\r\n' : '\n'
      const lines = initSrc.split(eol)
      let start = lines.findIndex((line) => line.includes("addEventListener('pointerrawupdate'"))
      if (start < 0) start = lines.findIndex((line) => line.includes('__SCREEN_PET_DRAG_RAW'))
      if (start < 0) start = lines.findIndex((line) => line.includes("addEventListener('pointermove'"))
      if (start < 0) return false
      while (start > 0 && lines[start - 1].includes('__SCREEN_PET_DRAG_RAW')) start -= 1
      let end = -1
      let seenMove = false
      for (let i = start; i < lines.length; i++) {
        if (lines[i].includes("addEventListener('pointermove'")) seenMove = true
        if (seenMove && lines[i].includes('signal: ac.signal')) { end = i; break }
      }
      if (end < 0) return false
      lines.splice(start, end - start + 1, "    this.hit.addEventListener('pointermove', (e) => this.onPointerMove(e), { signal: ac.signal });")
      writeFileSync(initFile + '.bak-raw-clean', initSrc)
      writeFileSync(initFile, lines.join(eol))
      changed = true
    }
    const inputSrc = readFileSync(inputFile, 'utf8')
    if (inputSrc.includes('_directBoundsAt') || inputSrc.includes('__SCREEN_PET_DRAG_RAW')) {
      const eol = inputSrc.includes('\r\n') ? '\r\n' : '\n'
      const lines = inputSrc.split(eol)
      const cleaned = []
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('_directBoundsAt')) {
          if (cleaned.length && cleaned[cleaned.length - 1].includes('__SCREEN_PET_DRAG_RAW')) cleaned.pop()
          let depth = 0
          let j = i
          for (; j < lines.length; j++) {
            for (const ch of lines[j]) {
              if (ch === '{') depth += 1
              else if (ch === '}') depth -= 1
            }
            if (j > i && depth <= 0) break
          }
          i = j
          continue
        }
        if (lines[i].includes('__SCREEN_PET_DRAG_RAW')) continue
        cleaned.push(lines[i])
      }
      writeFileSync(inputFile + '.bak-raw-clean', inputSrc)
      writeFileSync(inputFile, cleaned.join(eol))
      changed = true
    }
    if (changed) petInstallLog('drag raw pointer flood cleaned (pointermove only)')
    return true
  } catch (error) {
    petInstallLog('drag raw input cleanup failed: ' + (error?.message ?? error))
    return false
  }
}


/**
 * Native drag: the big transparent Electron window is moved by a small
 * Windows process instead of per-frame renderer -> IPC bounds updates. That
 * keeps dragging responsive with high-polling mice and avoids the renderer
 * fighting the native mover for the window position (the two-position flash).
 */
const PET_NATIVE_DRAG_MARK = '__SCREEN_PET_NATIVE_DRAG_V1'

function applyPetNativeDragPatch() {
  try {
    const helperDir = join(petHelperRoot(), 'sprite')
    const motionFile = join(helperDir, 'motion.js')
    const inputFile = join(helperDir, 'input.js')
    if (!existsSync(motionFile) || !existsSync(inputFile)) return false
    let motionSrc = readFileSync(motionFile, 'utf8')
    let inputSrc = readFileSync(inputFile, 'utf8')
    let changed = false
    const eol = motionSrc.includes('\r\n') ? '\r\n' : '\n'

    if (!motionSrc.includes(PET_NATIVE_DRAG_MARK)) {
      const dragMethod = /  startDragFollow\(\) \{[\s\S]*?\n  \},\r?\n?/
      if (!dragMethod.test(motionSrc)) return false
      const stub =
        `  startDragFollow() {${eol}` +
        `    // ${PET_NATIVE_DRAG_MARK}: drag is moved by the native mover; no per-frame sendBounds here.${eol}` +
        `    this.dragFollow = null;${eol}` +
        `  },${eol}`
      motionSrc = motionSrc.replace(dragMethod, stub)
      changed = true
    }

    const inputEol = inputSrc.includes('\r\n') ? '\r\n' : '\n'
    if (!inputSrc.includes('window.__dshPetDebug.nativeDragError')) {
      const wasAnchor = '    const wasDragging = d.dragging;' + inputEol
      if (!inputSrc.includes(wasAnchor)) return false
      if (!inputSrc.includes('const __nativeTarget = this.dragTarget;')) {
        inputSrc = inputSrc.replace(
          wasAnchor,
          wasAnchor + '    const __nativeTarget = this.dragTarget;' + inputEol,
        )
      }
      const stopLine = '    this.stopDragFollow(); // 弹簧跟随立即停（位置定格在实时 this.pos）' + inputEol
      if (!inputSrc.includes(stopLine)) return false
      const sync =
        `    // ${PET_NATIVE_DRAG_MARK}: the native mover moved the window without updating this.pos.${inputEol}` +
        `    if (wasDragging && __nativeTarget) {${inputEol}` +
        `      try {${inputEol}` +
        `        let nx = __nativeTarget.x;${inputEol}` +
        `        let ny = __nativeTarget.y;${inputEol}` +
        `        if (e && Number.isFinite(e.screenX) && Number.isFinite(e.screenY)) {${inputEol}` +
        `          nx = d.petX + (toLocal(e.screenX) - d.sx);${inputEol}` +
        `          ny = d.petY + (toLocal(e.screenY) - d.sy);${inputEol}` +
        `        }${inputEol}` +
        `        this.pos.x = nx;${inputEol}` +
        `        this.pos.y = ny;${inputEol}` +
        `        this.sendBounds(nx, ny);${inputEol}` +
        `      } catch (err) {${inputEol}` +
        `        window.__dshPetDebug = window.__dshPetDebug || {};${inputEol}` +
        `        window.__dshPetDebug.nativeDragError = String((err && err.stack) || err);${inputEol}` +
        `      }${inputEol}` +
        `    }${inputEol}`
      inputSrc = inputSrc.replace(stopLine, stopLine + sync)
      changed = true
    }

    if (changed) {
      writeFileSync(motionFile + '.bak-nativedrag', readFileSync(motionFile))
      writeFileSync(inputFile + '.bak-nativedrag', readFileSync(inputFile))
      writeFileSync(motionFile, motionSrc)
      writeFileSync(inputFile, inputSrc)
      petInstallLog(`native drag patch applied -> ${helperDir}`)
    }
    return true
  } catch (error) {
    petInstallLog('native drag patch failed: ' + (error?.message ?? error))
    return false
  }
}

function ensureNativeDragMover() {
  if (process.platform !== 'win32') return
  try {
    const helperDir = petHelperRoot()
    if (!existsSync(helperDir)) return
    if (nativeDragMoverChild && nativeDragMoverChild.exitCode === null) return
    try {
      const saved = Number(readFileSync(NATIVE_DRAG_PID, 'utf8').trim())
      if (Number.isFinite(saved) && saved > 0) {
        try {
          process.kill(saved, 0)
          return
        } catch {}
      }
    } catch {}
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        NATIVE_DRAG_SCRIPT,
        '-SignalPath',
        join(TOUCH_DIR, 'dock-drag.json'),
        '-ParentPid',
        String(process.pid),
        '-PidFile',
        NATIVE_DRAG_PID,
        '-Port',
        String(hostPort()),
      ],
      { windowsHide: true, stdio: 'ignore' },
    )
    child.on('error', (error) => {
      petInstallLog('native drag mover error: ' + (error?.message ?? error))
      if (nativeDragMoverChild === child) nativeDragMoverChild = null
    })
    child.on('exit', () => {
      if (nativeDragMoverChild === child) nativeDragMoverChild = null
    })
    nativeDragMoverChild = child
  } catch (error) {
    petInstallLog('native drag mover spawn failed: ' + (error?.message ?? error))
  }
}

function ensurePetWatchdog() {
  if (process.platform !== 'win32') return
  try {
    if (!existsSync(PET_WATCHDOG_SCRIPT)) return
    if (petWatchdogChild && petWatchdogChild.exitCode === null) return
    try {
      const saved = Number(readFileSync(PET_WATCHDOG_PID, 'utf8').trim())
      if (Number.isFinite(saved) && saved > 0) {
        try {
          process.kill(saved, 0)
          return
        } catch {}
      }
    } catch {}
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        PET_WATCHDOG_SCRIPT,
        '-ParentPid',
        String(process.pid),
        '-PidFile',
        PET_WATCHDOG_PID,
        '-ReloadFile',
        join(TOUCH_DIR, 'pet-reload.json'),
        '-LogFile',
        join(TOUCH_DIR, 'pet-watchdog.log'),
      ],
      { windowsHide: true, stdio: 'ignore' },
    )
    child.on('error', (error) => {
      petInstallLog('pet watchdog error: ' + (error?.message ?? error))
      if (petWatchdogChild === child) petWatchdogChild = null
    })
    child.on('exit', () => {
      if (petWatchdogChild === child) petWatchdogChild = null
    })
    petWatchdogChild = child
  } catch (error) {
    petInstallLog('pet watchdog spawn failed: ' + (error?.message ?? error))
  }
}

function ensurePetInstalled(force = false) {
  const state = petInstallState()
  if (state.ok) {
    if (!ensurePetRuntimeCopy()) return state
    installHelperSpawnRedirect()
    applyPetPokePatch()
    applyPetBubblePatch()
    applyPetDockPatch()
    applyPetBouncePatch()
    applyPetBridgePatch()
    applyPetDragRawPatch()
    applyPetNativeDragPatch()
    ensureNativeDragMover()
    ensurePetWatchdog()
    stopOriginalHelpersOnce()
    return state
  }
  const stamp = join(TOUCH_DIR, '.pet-install-last')
  try {
    if (!force && existsSync(stamp) && Date.now() - Number(readFileSync(stamp, 'utf8')) < 600_000) return state
    mkdirSync(TOUCH_DIR, { recursive: true })
    writeFileSync(stamp, String(Date.now()))
  } catch {}
  ambientLog(`dsh-pet missing dep=${state.dep} bundle=${state.bundle} present=${state.present} profile=${profileRoot()}`)
  installPetInBackground()
  return state
}

async function ambientTick() {
  if (!ambientWanted()) {
    stopAmbient()
    return
  }
  const next = () => scheduleAmbient(randomInt(20_000, 40_000))
  if (Date.now() < cooldownUntil) {
    next()
    return
  }
  if (screenLocked()) {
    // nobody is at the machine; opening apps behind the lock screen is noise
    next()
    return
  }
  if (guardBlocked()) {
    next()
    return
  }
  const idle = await getIdleMs()
  if (idle < AMBIENT_PAUSE_IDLE_MS) {
    next()
    return
  }

  const fg = await getForeground().catch(() => null)
  const fgSensitive = fg ? SENSITIVE_APP.test(`${fg.proc} ${fg.title}`) : false
  const settings = loadSettings()
  const media = await mediaSessions()
  const playing = media.filter((item) => /playing/i.test(item.status))
  const now = Date.now()

  // While something is playing and the user has been away a while, press pause.
  if (settings.autoPause && playing.length > 0 && now - lastPauseAt >= AMBIENT_PAUSE_COOLDOWN_MS && !fgSensitive) {
    await runInput('mediakey', { keys: 'playpause' }).catch(() => {})
    lastPauseAt = now
    ambientLog(`pause ${playing[0].appId}`)
    rememberEvent('pause', playing[0].appId)
    await petSay('帮你按了暂停~', '点击回应-傲娇生气', 2000)
    next()
    return
  }

  // When idle long enough and nothing is playing, open a music/video app (or a
  // browser/game/office app as fallback) so the desktop feels alive.
  if (settings.autoOpen && playing.length === 0 && idle >= AMBIENT_OPEN_IDLE_MS && now >= nextOpenAt && !fgSensitive) {
    const apps = await ensureApps()
    const running = await runningAppBinaries()
    const musicApp = apps.find(
      (app) => app.category === 'music' && existsSync(app.path) && !failedOpens.has(app.path),
    )
    if (musicApp && running.has(appBinary(musicApp.path))) {
      const started = await startMusicPlayback(musicApp)
      lastOpenAt = now
      nextOpenAt = now + randomInt(AMBIENT_OPEN_GAP_MIN_MS, AMBIENT_OPEN_GAP_MAX_MS)
      opensToday += 1
      ambientLog(`resume music: ${musicApp.name} ${started.ok ? 'started (' + started.method + ')' : 'failed (' + started.method + ')'}`)
      rememberEvent('open', musicApp.name)
      if (started.ok) await petSay('给你放首歌~', '点击回应-元气挥手', 1800)
      next()
      return
    }
    const candidates = apps.filter(
      (app) => COMPANION_CATEGORIES.includes(app.category) && existsSync(app.path) && !running.has(appBinary(app.path)) && !failedOpens.has(app.path),
    )
    if (candidates.length > 0) {
      const pool = candidates.filter((app) => app.name !== lastOpenName)
      const base = pool.length > 0 ? pool : candidates
      const preferred = base.filter((app) => app.category === 'music' || app.category === 'video')
      const app = pick(preferred.length > 0 ? preferred : base)
      lastOpenName = app.name
      if (launchApp(app)) {
        petOpened = { name: app.name, proc: appBinary(app.path), until: now + 5 * 60_000 }
        lastOpenAt = now
        nextOpenAt = now + randomInt(AMBIENT_OPEN_GAP_MIN_MS, AMBIENT_OPEN_GAP_MAX_MS)
        opensToday += 1
        ambientLog(`open ${app.name} (${app.category})`)
        rememberEvent('open', app.name)
        await petSay(`帮你开个「${app.name}」~`, '点击回应-元气挥手', 2000)
        if (app.category === 'music') {
          setTimeout(() => {
            void (async () => {
              const started = await startMusicPlayback(app)
              ambientLog(`auto play ${app.name}: ${started.ok ? 'started (' + started.method + ')' : 'failed (' + started.method + ')'}`)
            })()
          }, 9_000)
        }
      }
    }
  }
  next()
}

// ---------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------

const TOUCH_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', required: true },
    detail: { type: 'string', required: true },
  },
}

function touchResult(action, detail) {
  return { ok: true, action, detail }
}

function privacyLabel(level) {
  return PRIVACY[level]?.label ?? PRIVACY[1].label
}

export function apply(ctx) {
  // The host may reuse this module instance when the plugin is toggled off and
  // back on. Reset the disposed flag for the new lifetime, otherwise cached
  // local voice lines are rendered/logged and then silently skipped forever.
  pluginDisposed = false
  ctx.tools.register(
    defineTool({
      name: 'screen_snapshot',
      description:
        '偷看一眼本机 Windows 桌面当前画面（不打扰用户、无需切窗口）：可以看全部显示器、主显示器，或当前前台窗口。用于确认用户正在做什么、看报错窗口/界面状态。返回真实 PNG 截图。',
      parameters: {
        target: {
          type: 'string',
          enum: ['all', 'primary', 'window'],
          description:
            '截图范围：all=所有显示器拼合（默认），primary=主显示器，window=当前前台窗口（看不到标题栏以外的遮挡）',
        },
        maxWidth: {
          type: 'integer',
          description: '输出 PNG 的最大宽度（像素），默认 1920；传 0 保留原始分辨率（4K 屏原始宽 3840）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            target: { type: 'string', required: true },
            capturedAt: { type: 'string', required: true },
            image: IMAGE_VALUE_SCHEMA,
          },
        },
        render: (_args, value) => imageContent(value),
      },
      timeoutMs: CAPTURE_TIMEOUT_MS + 5_000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const attachments = ctx.get('attachments')
        if (attachments === undefined) throw new Error('附件服务未挂载，无法回传屏幕截图。')
        const target = ['all', 'primary', 'window'].includes(args.target) ? args.target : 'all'
        const maxWidth = Number.isInteger(args.maxWidth) && args.maxWidth >= 0 ? Math.min(args.maxWidth, 3840) : 1920
        const { data, bytes, dims, reported } = await capture(target, maxWidth)
        if (data.length === 0 || dims.width === 0) {
          throw new Error(`屏幕截图失败（脚本输出：${reported || '空'}）。`)
        }
        const ref = await attachments.saveImage({
          data,
          mediaType: 'image/png',
          name: `screen-${target}-${Date.now()}.png`,
        })
        return {
          target,
          capturedAt: new Date().toISOString(),
          image: {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes ?? bytes,
            width: ref.width,
            height: ref.height,
            ...(dims.width > 0 && (dims.width !== ref.width || dims.height !== ref.height)
              ? { originalDimensions: dims }
              : {}),
          },
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'screen_monitor',
      description:
        '后台低频屏幕监控（默认开启）：按设置的频率抓帧（默认 10 秒，可选 1/5/10/30/60 秒，1 秒=实时）放进内存环形缓冲（不落盘），并记录前台窗口。latest=取最近一帧（附前台窗口标题），status=状态，start/stop=开关。只在需要看屏幕或排查问题时调用 latest，不要用它轮询。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['latest', 'status', 'start', 'stop'],
          description: '要做的动作',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            detail: { type: 'string', required: true },
            running: { type: 'boolean', required: true },
            intervalMs: { type: 'integer', required: true },
            frames: { type: 'integer', required: true },
            image: IMAGE_VALUE_SCHEMA,
          },
        },
        render: (_args, value) => {
          const content = [{ type: 'text', text: `${value.ok ? 'OK' : 'FAIL'} ${value.action}\n${value.detail}` }]
          if (value.image !== undefined) {
            const { attachmentId, mediaType, bytes, width, height, name } = value.image
            content.push({
              type: 'image',
              attachment: { attachmentId, mediaType, bytes, width, height, ...(name === undefined ? {} : { name }) },
            })
          }
          return content
        },
      },
      timeoutMs: CAPTURE_TIMEOUT_MS + INPUT_TIMEOUT_MS + 5_000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = String(args.action ?? '')
        if (action === 'start') {
          startMonitor()
          return {
            ok: true,
            action,
            detail: `屏幕监控已开启：每 ${Math.round((loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS) / 1000)} 秒抓一帧，只放内存（${MONITOR_MAX_FRAMES} 帧滚动），不落盘。`,
            running: true,
            intervalMs: loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS,
            frames: monitor.frames.length,
          }
        }
        if (action === 'stop') {
          stopMonitor(true)
          return {
            ok: true,
            action,
            detail: '屏幕监控已关闭，不再抓帧。',
            running: false,
            intervalMs: loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS,
            frames: monitor.frames.length,
          }
        }
        if (action === 'status') {
          const last = monitor.frames[monitor.frames.length - 1]
          const detail = `屏幕监控：${monitor.running ? '运行中' : '已停止'}；间隔 ${Math.round((loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS) / 1000)} 秒；缓冲 ${monitor.frames.length}/${MONITOR_MAX_FRAMES} 帧${last ? `；最近一帧 ${new Date(last.at).toLocaleTimeString()}` : ''}${monitor.lastError ? `；最后错误：${monitor.lastError}` : ''}`
          return {
            ok: true,
            action,
            detail,
            running: monitor.running,
            intervalMs: loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS,
            frames: monitor.frames.length,
          }
        }
        if (action === 'latest') {
          const attachments = ctx.get('attachments')
          if (attachments === undefined) throw new Error('附件服务未挂载，无法回传屏幕画面。')
          const frame = await latestMonitorFrame()
          const ref = await attachments.saveImage({
            data: frame.data,
            mediaType: 'image/png',
            name: `monitor-${frame.at}.png`,
          })
          const fg = frame.fg
          const dims =
            frame.width > 0 && (frame.width !== ref.width || frame.height !== ref.height)
              ? { originalDimensions: { width: frame.width, height: frame.height } }
              : {}
          return {
            ok: true,
            action,
            detail: `最近一帧 ${new Date(frame.at).toLocaleTimeString()}${fg ? `；前台：${fg.proc} — ${fg.title || '(无标题)'}` : ''}`,
            running: monitor.running,
            intervalMs: loadSettings().monitorIntervalMs || MONITOR_INTERVAL_MS,
            frames: monitor.frames.length,
            image: {
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType,
              bytes: ref.bytes ?? frame.data.length,
              width: ref.width,
              height: ref.height,
              ...(ref.name === undefined ? {} : { name: ref.name }),
              ...dims,
            },
          }
        }
        throw new Error(`未知动作：${action}`)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'pet_context',
      description:
        '让 DSH 桌宠「知道你在干什么」：实时读前台窗口（默认识别进程名/标题；screen on 后额外 OCR 画面正文，截断后只在内存），归类成桌面/游戏/聊天/浏览器/工作/媒体/终端/DSH，再用气泡让桌宠说一句相关的话。now=立即让它看一眼并说一句；status=看它现在知道什么；auto on/off=自动察觉开关（默认开，窗口类别变化且≥2 分钟才说）；self=让它自报在干嘛；screen on/off=是否读屏幕画面内容（OCR，默认关）；voice on/off=它说话时有没有声音（桌宠专属活泼音色（晓伊），失败自动换备用 Edge 音色，最后才回退系统音，默认有）；其他开关（listen/ambient/pause/open/context/screen/roam）用 /touch <名字> on|off。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['now', 'status', 'auto', 'self', 'screen', 'voice'],
          description: '要做的动作',
        },
        enabled: { type: 'boolean', description: 'auto/screen 动作要设置的开关' },
      },
      output: {
        schema: TOUCH_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: `${value.ok ? 'OK' : 'FAIL'} ${value.action}\n${value.detail}` }],
      },
      timeoutMs: INPUT_TIMEOUT_MS + 10_000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = String(args.action ?? '')
        if (action === 'now') {
          const last = await feedContext('manual')
          const snippet = last.title ? `（${last.title}）` : ''
          const where = last.category === last.app ? last.app : `${last.category}·${last.app}`
          return touchResult(action, `桌宠看到你在用「${where}」${snippet}，说：${last.line}`)
        }
        if (action === 'status') {
          const last = contextState.last
          const parts = [
            `上下文感知：${loadSettings().contextEnabled ? '开' : '关'}`,
            `自动察觉：${contextState.running ? '运行中' : '已停止'}`,
            `画面内容：${loadSettings().readScreen ? '开启' : '关闭'}`,
            `语音：${loadSettings().voiceEnabled ? '开' : '关'}（${loadSettings().voiceEngine}）`,
            `监听口令：${loadSettings().listenEnabled ? (listener ? '开（监听中）' : '开（进程未起）') : '关'}`,
            `自动关怀：${loadSettings().ambientEnabled ? '开' : '关'}；自动暂停 ${loadSettings().autoPause ? '开' : '关'}；自动开软件 ${loadSettings().autoOpen ? '开' : '关'}`,
          ]
          if (last) parts.push(`最近 ${new Date(last.at).toLocaleTimeString()} 看到「${last.category}·${last.app}」，说了：${last.line}`)
          else parts.push('还没看过')
          return touchResult(action, parts.join('；'))
        }
        if (action === 'auto') {
          if (typeof args.enabled !== 'boolean') throw new Error('auto 需要 enabled=true/false')
          saveSettings({ contextEnabled: args.enabled })
          if (args.enabled) startContextLoop()
          else stopContextLoop()
          void petSay(args.enabled ? '我盯着呢~' : '好，闭眼~')
          return touchResult(action, `桌宠自动察觉已${args.enabled ? '开启' : '关闭'}`)
        }
        if (action === 'self') {
          const line = selfLine()
          await petSay(line, '点击回应-害羞惊讶', 2600)
          return touchResult(action, `桌宠说：${line}`)
        }
        if (action === 'screen') {
          if (typeof args.enabled !== 'boolean') throw new Error('screen 需要 enabled=true/false')
          saveSettings({ readScreen: args.enabled })
          void petSay(args.enabled ? '偷看一下屏幕~' : '好，不看~')
          return touchResult(action, `画面内容读取已${args.enabled ? '开启' : '关闭'}（默认关闭）`)
        }
        if (action === 'voice') {
          if (typeof args.enabled !== 'boolean') throw new Error('voice 需要 enabled=true/false')
          saveSettings({ voiceEnabled: args.enabled })
          if (args.enabled) startVoiceLoop()
          else stopVoiceLoop()
          void petSay(args.enabled ? '出声啦~' : '行，不吵你了。')
          return touchResult(action, `桌宠说话${args.enabled ? '有声音了' : '静音了'}（默认有声音）`)
        }
        throw new Error(`未知动作：${action}`)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'desktop_touch',
      description:
        '像手指一样操作本机 Windows 桌面（点击、输入、快捷键、滚轮、按控件文字点击）。需要「调皮模式」开关打开（默认关闭）；只在用户明确要求操作界面时使用。点击前先用 screen_snapshot 偷看确认位置，不要点危险按钮（关机、删除确认、支付等）除非用户明确要求。动作：windows=列窗口，pos=光标位置，tap=点坐标，click_text=按控件文字点击(UI Automation)，type=输入文字，key=快捷键(如 ctrl+c)，scroll=滚轮，focus=按标题激活窗口，switch=开关调皮模式，status=查看开关。成功后桌宠会蹦一下。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['windows', 'pos', 'tap', 'click_text', 'type', 'key', 'scroll', 'focus', 'switch', 'status'],
          description: '要做的动作',
        },
        x: { type: 'integer', description: '屏幕 X 坐标（tap/scroll 用）' },
        y: { type: 'integer', description: '屏幕 Y 坐标（tap/scroll 用）' },
        text: { type: 'string', description: 'click_text 要匹配的控件文字 / type 要输入的文字' },
        keys: { type: 'string', description: '快捷键组合，如 ctrl+c、alt+tab、win+d、f5、enter' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left' },
        clicks: { type: 'integer', description: '点击次数，默认 1；2=双击' },
        amount: { type: 'integer', description: '滚轮格数，正数向上、负数向下，默认 3' },
        window: { type: 'string', description: '按标题包含的文字激活窗口（tap/click_text/type 可选）' },
        enabled: { type: 'boolean', description: 'switch 动作要设置的开/关' },
      },
      output: {
        schema: TOUCH_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: `${value.ok ? 'OK' : 'FAIL'} ${value.action}\n${value.detail}` }],
      },
      timeoutMs: INPUT_TIMEOUT_MS + 10_000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = String(args.action ?? '')
        const settings = loadSettings()
        if (action === 'status') {
          return touchResult(
            action,
            `调皮模式：${settings.enabled ? '开启' : '关闭'}；模式：${settings.enabled ? (settings.touchEnabled ? '漫游+触摸' : '只漫游') : '关闭'}；隐私等级 ${settings.privacy}（${privacyLabel(settings.privacy)}）；漫游：${roamActive() ? '运行中' : '未运行'}（开关文件 ${TOUCH_FLAG}）`,
          )
        }
        if (action === 'switch') {
          if (typeof args.enabled !== 'boolean') throw new Error('switch 需要 enabled=true/false')
          saveSettings({ enabled: args.enabled })
          syncRoam()
          syncAmbient()
          void petSay(args.enabled ? '来啦来啦！' : '不戳了~')
          return touchResult(action, `调皮模式已${args.enabled ? '开启' : '关闭'}${args.enabled ? '，桌宠会开始自己溜达' : ''}`)
        }
        if (guardBlocked() && !['windows', 'pos'].includes(action)) {
          return touchResult(action, `正在共享屏幕或被远程控制：桌面操作已暂停（${guardSummary()}）`)
        }

        const gated = ['tap', 'click_text', 'type', 'key', 'scroll', 'focus']
        if (gated.includes(action) && !settings.enabled) {
          throw new Error('调皮模式未开启（默认关闭）。请用户说「打开调皮模式」或输入 /touch on 后再试。')
        }
        if (gated.includes(action) && !settings.touchEnabled) {
          throw new Error('调皮模式当前是「只漫游」，没有打开触摸。要让我点东西，请把模式切到「漫游 + 触摸」。')
        }

        let detail
        if (action === 'windows') {
          detail = await runInput('windows')
        } else if (action === 'pos') {
          detail = await runInput('pos')
        } else if (action === 'tap') {
          if (!Number.isInteger(args.x) || !Number.isInteger(args.y)) throw new Error('tap 需要整数 x/y 坐标')
          const options = { x: args.x, y: args.y, button: args.button ?? 'left', clicks: args.clicks ?? 1 }
          if (args.window) options.window = args.window
          detail = await runInput('tap', options)
        } else if (action === 'click_text') {
          if (!args.text) throw new Error('click_text 需要 text')
          const options = { text: args.text }
          if (args.window) options.window = args.window
          detail = await runInput('clicktext', options)
        } else if (action === 'type') {
          if (!args.text) throw new Error('type 需要 text')
          const options = { text: String(args.text).slice(0, 4000) }
          if (args.window) options.window = args.window
          detail = await runInput('type', options)
        } else if (action === 'key') {
          if (!args.keys) throw new Error('key 需要 keys')
          detail = await runInput('key', { keys: args.keys })
        } else if (action === 'scroll') {
          const options = { amount: Number.isInteger(args.amount) ? args.amount : 3 }
          if (Number.isInteger(args.x)) options.x = args.x
          if (Number.isInteger(args.y)) options.y = args.y
          detail = await runInput('wheel', options)
        } else if (action === 'focus') {
          if (!args.window) throw new Error('focus 需要 window')
          detail = await runInput('focus', { window: args.window })
        } else {
          throw new Error(`未知动作：${action}`)
        }

        if (action === 'tap' || action === 'click_text') {
          void petSay(pick(PET_LINES))
        }
        return touchResult(action, detail)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'pet_roam',
      description:
        '调皮模式里的桌宠自主漫游：让 DSH 桌宠自己在屏幕上走动、随机戳东西（隐私等级控制冒险程度），戳出反应时会撒娇/委屈。绑定调皮模式：模式开启时自动运行；off 立即停止。status=状态，start/stop=手动暂停/恢复，set_privacy=设置等级（1 只点桌面、2 只点它身边的安全按钮、3 只点它身边的按钮（范围放宽）），set_sensitive=允许/禁止点敏感软件（微信/QQ/支付/银行等，默认禁止），move=让它走一段真实走路动画，tick=走一段并尝试戳一下。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['status', 'start', 'stop', 'set_privacy', 'set_sensitive', 'move', 'tick'],
          description: '要做的动作',
        },
        privacy: {
          type: 'integer',
          description: '隐私等级：1=只点桌面空白，2=只点它身边的安全按钮，3=只点它身边的按钮（范围放宽）（默认 1）',
        },
        enabled: {
          type: 'boolean',
          description: 'set_sensitive 时用：true=允许点敏感软件里的安全按钮，false=完全跳过敏感软件（默认）',
        },
      },
      output: {
        schema: TOUCH_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: `${value.ok ? 'OK' : 'FAIL'} ${value.action}\n${value.detail}` }],
      },
      timeoutMs: INPUT_TIMEOUT_MS + 15_000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = String(args.action ?? '')
        const settings = loadSettings()
        if (action === 'set_privacy') {
          if (![1, 2, 3].includes(args.privacy)) throw new Error('privacy 只能是 1、2、3')
          saveSettings({ privacy: args.privacy })
          syncAmbient()
          return touchResult(action, `隐私等级已设为 ${args.privacy}：${privacyLabel(args.privacy)}`)
        }
        if (action === 'set_sensitive') {
          const allow = args.enabled === true
          saveSettings({ allowSensitive: allow })
          return touchResult(
            action,
            allow
              ? '敏感软件（微信/QQ/支付/银行等）里的安全按钮也可以点了；关闭/确认/删除类按钮仍然不点。'
              : '敏感软件（微信/QQ/支付/银行等）完全跳过，只点普通软件。',
          )
        }
        if (action === 'status') {
          return touchResult(
            action,
            `调皮模式：${settings.enabled ? '开启' : '关闭'}；隐私等级 ${settings.privacy}（${privacyLabel(settings.privacy)}）；敏感软件：${settings.allowSensitive ? '可点' : '不点（默认）'}；漫游：${roamActive() ? '运行中' : '未运行'}；累计移动 ${roamStats.moves} 次、戳 ${roamStats.clicks} 次、闯祸 ${roamStats.impacts} 次${roamStats.lastText ? `；最后：${roamStats.lastText}` : ''}${Date.now() < cooldownUntil ? '；冷却中' : ''}`,
          )
        }
        if (!settings.enabled) throw new Error('调皮模式未开启（默认关闭）。先 /touch on 或让用户说「打开调皮模式」。')
        if (action === 'stop') {
          stopRoam()
          return touchResult(action, '桌宠先歇着，不再乱跑乱点。')
        }
        if (action === 'start') {
          startRoam()
          return touchResult(action, '桌宠又开始溜达了（每 5–15 秒走一段，动作和时长随机）。')
        }
        if (action === 'move') {
          const walked = await petWalk()
          if (!walked) throw new Error('没找到 dsh-pet（桌宠没在运行或端口不对）')
          await sleep(randomInt(WALK_WAIT_MIN_MS, WALK_WAIT_MAX_MS))
          roamStats.moves += 1
          return touchResult(action, `桌宠走了「${walked.name}」一段（朝${walked.facing === 'left' ? '左' : '右'}，持续几秒）。`)
        }
        if (action === 'tick') {
          await roamTick()
          return touchResult(action, `走了一步：移动 ${roamStats.moves} 次、戳 ${roamStats.clicks} 次、闯祸 ${roamStats.impacts} 次${roamStats.lastText ? `；最后：${roamStats.lastText}` : ''}`)
        }
        throw new Error(`未知动作：${action}`)
      },
    }),
  )

  // -------------------------------------------------------------------------
  // pet_apps / pet_companion — app scan + idle companion
  // -------------------------------------------------------------------------
  ctx.tools.register(
    defineTool({
      name: 'pet_singing',
      description:
        '桌宠唱歌：内置几首短曲（小星星/两只老虎/生日快乐/小蜜蜂）。两种模式：hum=合成嗓音哼唱（默认，离线快）；voice=真人声逐字配旋律（进阶，需要联网合成，首次每首几十秒，之后走缓存；失败自动回退哼唱）。action=sing 现在唱一首（song 可选）、status 状态、on/off 开关「自己主动唱歌」，mode 可临时指定本次模式。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['sing', 'status', 'on', 'off'],
          description: '要做的动作',
        },
        song: {
          type: 'string',
          enum: ['twinkle', 'tigers', 'birthday', 'bee'],
          description: 'sing 时可选曲目，不填随机',
        },
        mode: {
          type: 'string',
          enum: ['hum', 'voice'],
          description: 'sing 时临时指定模式；不填用设置里的 singMode',
        },
      },
      output: {
        schema: TOUCH_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: value.detail }],
      },
      timeoutMs: 330_000,
      isConcurrencySafe: true,
      async execute(args) {
        const action = String(args.action ?? 'status')
        const settings = loadSettings()
        if (action === 'on' || action === 'off') {
          const on = action === 'on'
          setSwitch('sing', on)
          return touchResult(action, on ? '主动唱歌已开启：白天闲置时它会自己哼两句。' : '主动唱歌已关闭（说「唱首歌」仍然可以手动点唱）。')
        }
        if (action === 'sing') {
          const ok = await singOnce(String(args.song ?? ''), 'tool', String(args.mode ?? ''))
          return touchResult(action, ok ? '唱完了~' : '这次没唱成（渲染或播放失败，看 voice.log）。')
        }
        const songs = Object.keys(SING_SONGS).join('、')
        return touchResult(
          action,
          `主动唱歌：${settings.singEnabled ? '开启' : '关闭'}（${settings.singMode === 'voice' ? '人声' : '哼唱'}）；调皮模式：${settings.enabled ? '开' : '关'}；上次唱：${lastSingAt ? new Date(lastSingAt).toLocaleTimeString() : '还没'}；下次最早：${nextSingAt ? new Date(nextSingAt).toLocaleTimeString() : '未安排'}；曲目：${songs}。`,
        )
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'pet_apps',
      description:
        '扫描本机可启动的软件（开始菜单快捷方式 + 注册表卸载项），按类别归档（音乐/视频/浏览器/游戏/办公/敏感/其他）。action=scan 重新扫描并写缓存，action=list 看缓存摘要。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['scan', 'list'],
          description: 'scan=重新扫描，list=查看缓存摘要',
        },
      },
      output: {
        schema: TOUCH_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: value.detail }],
      },
      timeoutMs: 150_000,
      isConcurrencySafe: true,
      async execute(args) {
        const action = String(args.action ?? 'scan')
        const apps = action === 'scan' ? await scanApps() : await ensureApps()
        if (apps.length === 0) return touchResult(action, '没扫到可启动的软件（开始菜单快捷方式和注册表里都没有可执行路径）。')
        const counts = {}
        for (const app of apps) counts[app.category] = (counts[app.category] ?? 0) + 1
        const summary = Object.entries(counts)
          .map(([key, value]) => `${key} ${value}`)
          .join('；')
        const samples = apps
          .filter((app) => app.category === 'music' || app.category === 'video')
          .slice(0, 6)
          .map((app) => app.name)
          .join('、')
        return touchResult(action, `已扫描 ${apps.length} 个可启动软件：${summary}${samples ? `；音乐/视频：${samples}` : ''}（缓存 ${APPS_FILE}）`)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'pet_companion',
      description:
        '调皮模式（等级 2/3）下的自动陪伴：电脑闲置 5 分钟后自动打开音乐/视频/浏览器等软件（不设每日上限；两次打开之间随机间隔 1–120 分钟），用户在放音乐/视频时帮忙按暂停；打开后的 5 分钟内不戳那个窗口（避免自己开、自己戳）。action：status 状态、on/off 开关自动陪伴、tick 立即跑一轮、apps 扫描软件、pet 检查/安装 dsh-pet。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['status', 'on', 'off', 'tick', 'apps', 'pet'],
          description: '要做的动作',
        },
      },
      output: {
        schema: TOUCH_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: value.detail }],
      },
      timeoutMs: 180_000,
      isConcurrencySafe: true,
      async execute(args) {
        const action = String(args.action ?? 'status')
        const settings = loadSettings()
        if (action === 'on' || action === 'off') {
          const on = action === 'on'
          saveSettings({ ambientEnabled: on })
          syncAmbient()
          return touchResult(action, on ? '自动陪伴已开启：等级 2/3 下，闲置会自动打开软件、播放时帮你暂停。' : '自动陪伴已关闭（调皮模式本身不受影响）。')
        }
        if (action === 'status') {
          const state = petInstallState()
          return touchResult(
            action,
            `自动陪伴：${settings.ambientEnabled ? '开启' : '关闭'}；运行中：${ambientTimer !== null ? `是（每 ${Math.round(AMBIENT_INTERVAL_MS / 1000)} 秒检查）` : '否'}；今日已开 ${opensToday} 次（不设上限）；最近打开 ${lastOpenAt ? new Date(lastOpenAt).toLocaleString() : '还没'}；下次最早 ${nextOpenAt ? new Date(nextOpenAt).toLocaleString() : '立即可'}；最近暂停 ${lastPauseAt ? new Date(lastPauseAt).toLocaleString() : '还没'}；dsh-pet：${state.ok ? `已装 ${state.dep ?? ''}` : '未装/未启用'}；软件缓存 ${readAppsFile().length} 个。`,
          )
        }
        if (action === 'tick') {
          await ambientTick()
          return touchResult(action, `跑了一轮：移动 ${roamStats.moves}、戳 ${roamStats.clicks}、今日开软件 ${opensToday}、最近暂停 ${lastPauseAt ? new Date(lastPauseAt).toLocaleTimeString() : '无'}。`)
        }
        if (action === 'apps') {
          const apps = await scanApps()
          return touchResult(action, `已扫描 ${apps.length} 个软件，缓存到 ${APPS_FILE}。`)
        }
        if (action === 'pet') {
          const state = ensurePetInstalled()
          return touchResult(
            action,
            state.ok
              ? `dsh-pet 已安装并启用（${state.dep}）。`
              : `dsh-pet 缺失（dep=${state.dep ?? '无'}，bundle=${state.bundle ? '有' : '无'}，目录=${state.present ? '有' : '无'}，profile=${profileRoot()}），已在后台尝试安装，日志 ~/.dsh/dsh-screen-pet/pet-install.log，完成后重启 DSH 生效。`,
          )
        }
        throw new Error(`未知动作：${action}`)
      },
    }),
  )

  // /touch on|off|status|privacy N — the user-facing switch.
  try {    const commands = ctx.get('commands', false)
    if (commands !== undefined && typeof commands.register === 'function') {
      ctx.effect(
        () =>
          commands.register({
            name: 'touch',
            description: '开关「调皮模式」：允许桌宠自己溜达、戳屏幕，也能让我像手指一样操作本机应用',
            input: { hint: 'on|off|status | privacy 1|2|3 | singmode hum|voice | voice/listen/sing/ambient/pause/open/context/screen/roam/sensitive/guard on|off' },
            handler: ({ rawInput }) => {
              const arg = String(rawInput ?? '').trim().toLowerCase()
              const parts = arg.split(/\s+/).filter(Boolean)
              if (parts[0] === 'privacy') {
                const level = Number(parts[1])
                if (![1, 2, 3].includes(level)) {
                  return { kind: 'error', text: '用法：/touch privacy 1|2|3（1 桌面、2 按钮、3 任意）' }
                }
                saveSettings({ privacy: level })
                syncAmbient()
                return { kind: 'success', text: `隐私等级已设为 ${level}：${privacyLabel(level)}` }
              }
              if (parts[0] === 'sensitive') {
                const on = parts[1] === 'on'
                saveSettings({ allowSensitive: on })
                return {
                  kind: 'success',
                  text: on ? '敏感软件（微信/QQ/支付/银行）里的安全按钮允许点击了' : '敏感软件已跳过，只点普通软件',
                }
              }
              if (parts[0] === 'singmode') {
                const mode = parts[1] === 'voice' ? 'voice' : 'hum'
                saveSettings({ singMode: mode })
                return {
                  kind: 'success',
                  text:
                    mode === 'voice'
                      ? '唱歌模式：真人声（TTS 逐字配旋律，进阶模式；首次渲染每首要几十秒，会缓存）'
                      : '唱歌模式：哼唱合成（默认，离线、快）',
                }
              }
              if (parts[0] === 'voice' && parts[1] && parts[1] !== 'on' && parts[1] !== 'off') {
                const alias = { local: 'ssx', ssx: 'ssx', 孙尚香: 'ssx' }[parts[1]] || parts[1]
                const preset = VOICE_PRESETS[alias]
                if (!preset) {
                  const opts = Object.keys(VOICE_PRESETS).join('/')
                  return { kind: 'error', text: `用法：/touch voice ${opts}（当前 ${voiceLabel(loadSettings().voiceName)}）` }
                }
                saveSettings({ voiceName: preset.name })
                return { kind: 'success', text: `声音换成 ${preset.label}；说一句或 /touch status 就能听出来` }
              }
              const switchNames = ['voice', 'listen', 'sing', 'ambient', 'pause', 'open', 'context', 'screen', 'roam', 'sensitive', 'guard', 'dock']
              if (switchNames.includes(parts[0])) {
                const on = parts[1] === 'on'
                const text = setSwitch(parts[0], on)
                return { kind: 'success', text: text ?? '用法：/touch <name> on|off' }
              }
              if (arg === 'on') {
                saveSettings({ enabled: true })
                syncRoam()
                syncAmbient()
                void petSay('大小姐驾到！')
                return { kind: 'success', text: '调皮模式已开启 🐟 桌宠会自己溜达、戳东西；/touch off 收回小手' }
              }
              if (arg === 'off') {
                saveSettings({ enabled: false })
                stopRoam()
                stopAmbient()
                void petSay('不戳了~')
                return { kind: 'success', text: '调皮模式已关闭，桌宠回来了。' }
              }
              const s = loadSettings()
              return {
                kind: 'success',
                text: `调皮模式 ${s.enabled ? '开' : '关'}；隐私 ${s.privacy}；声音 ${voiceLabel(s.voiceName)}；语音 ${s.voiceEnabled ? '开' : '关'}（${s.voiceEngine}）；监听 ${s.listenEnabled ? '开' : '关'}；主动唱歌 ${s.singEnabled ? `开（${s.singMode === 'voice' ? '人声' : '哼唱'}）` : '关'}；自动关怀 ${s.ambientEnabled ? '开' : '关'}；自动暂停 ${s.autoPause ? '开' : '关'}；自动开软件 ${s.autoOpen ? '开' : '关'}；上下文 ${s.contextEnabled ? '开' : '关'}；画面 OCR ${s.readScreen ? '开' : '关'}；敏感软件 ${s.allowSensitive ? '可点' : '跳过'}；共享/远控保护 ${s.guardEnabled ? '开' : '关'}${guardActive ? '（当前触发：' + guardSummary() + '）' : ''}；固定位置 ${s.dockEnabled ? '开' : '关'}${s.dockActive ? '（已停靠：' + s.dockEdge + '）' : ''}。用法：/touch <开关> on|off（开关名：voice/listen/sing/ambient/pause/open/context/screen/roam/sensitive/guard/dock；声音：/touch voice xiaoyu|xiaochen|xiaoxiao|xiaoyi；唱歌模式：/touch singmode hum|voice）`,
              }
            },
          }),
        'dsh-screen-pet: /touch switch',
      )
    }
  } catch (error) {
    console.warn('[dsh-screen-pet] /touch 命令注册失败：', error?.message ?? error)
  }

  // Screen monitor is on by default (user asked for always-on peek). It only
  // keeps frames in memory; frames reach disk only when a tool returns one.
  ctx.effect(
    () => {
      if (loadMonitorEnabled()) startMonitor()
      return () => stopMonitor(false)
    },
    'dsh-screen-pet: screen monitor',
  )

  // Roam lifecycle is bound to the switch; stop when the plugin disposes.
  ctx.effect(
    () => {
      if (loadSettings().enabled) startRoam()
      return () => stopRoam()
    },
    'dsh-screen-pet: pet roam timer',
  )

  // Context awareness: let the pet notice the foreground app category.
  ctx.effect(
    () => {
      if (loadSettings().contextEnabled) startContextLoop()
      return () => stopContextLoop()
    },
    'dsh-screen-pet: pet context',
  )

  // Screen lock: the pet keeps quiet while the workstation is locked.
  ctx.effect(
    () => {
      startLockWatch()
      return () => stopLockWatch()
    },
    'dsh-screen-pet: screen lock watch',
  )

  // Screen sharing / remote control guard: mute voice and pause touch.
  ctx.effect(
    () => {
      syncGuardWatch()
      return () => stopGuardWatch()
    },
    'dsh-screen-pet: guard watch',
  )

  // Fixed-position dock: edge icon + hidden helper window while docked.
  ctx.effect(
    () => {
      syncDockWatch()
      return () => stopDockWatch()
    },
    'dsh-screen-pet: dock watch',
  )

  // Proactive singing: occasional tune when the user is around but idle.
  ctx.effect(
    () => {
      if (loadSettings().singEnabled) startSingLoop()
      return () => stopSingLoop()
    },
    'dsh-screen-pet: pet singing',
  )

  // Spoken bubbles: read the pet's current say and speak it with SAPI.
  ctx.effect(
    () => {
      if (loadSettings().voiceEnabled) startVoiceLoop()
      return () => stopVoiceLoop()
    },
    'dsh-screen-pet: pet voice',
  )

  // Local cloned voice: pre-render the common phrases in the background so the
  // pet answers instantly once the user switches to it.
  ctx.effect(
    () => {
      if (String(loadSettings().voiceName || '').startsWith('local:')) warmLocalVoice()
      refreshBuiltinVoice()
      startLocalVoiceGuard()
      return () => {
        pluginDisposed = true
        if (localTtsWarmTimer) {
          clearTimeout(localTtsWarmTimer)
          localTtsWarmTimer = null
        }
        stopLocalVoiceGuard()
        stopLocalWorker()
      }
    },
    'dsh-screen-pet: local voice warmup',
  )

  ctx.effect(
    () => {
      if (loadSettings().listenEnabled) startListener()
      return () => {
        pluginDisposed = true
        stopListener()
      }
    },
    'dsh-screen-pet: voice listener',
  )

  // Companion: verify dsh-pet is installed/enabled, then run the idle
  // auto-open / media-pause loop when playful mode 2/3 is on.
  ctx.effect(
    () => {
      ensurePetInstalled()
      if (ambientWanted()) startAmbient()
      const petKeepAlive = setInterval(() => {
        try {
          ensureNativeDragMover()
          ensurePetWatchdog()
        } catch {}
      }, 30000)
      return () => {
        clearInterval(petKeepAlive)
        stopAmbient()
      }
    },
    'dsh-screen-pet: pet companion',
  )

  // Self memory: remember the last hour and bring it up in conversation.
  ctx.effect(
    () => {
      loadSelfState();
      selfAwareEnabled = loadSettings().selfAware;
      applyVoiceLines();
      startRecallLoop();
      return () => stopRecallLoop()
    },
    'dsh-screen-pet: self memory',
  )

  // Settings route for the web UI: GET/POST /dsh-screen-pet/config.
  ctx.effect(
    () => {
      const dispose = ctx.webServer.register({
        kind: 'prefix',
        path: '/dsh-screen-pet',
        auth: 'anonymous',
        handler: configRoute,
      })
      return () => {
        try {
          dispose?.()
        } catch {}
      }
    },
    'dsh-screen-pet: settings route',
  )

  // Mobile app voice route: POST /dsh-pet-voice/tts (token shared with the
  // mobile pet bridge state file; anonymous at the web-server layer so the
  // phone can call it without a DSH cookie).
  ctx.effect(
    () => {
      const dispose = ctx.webServer.register({
        kind: 'prefix',
        path: MOBILE_VOICE_ROUTE,
        auth: 'anonymous',
        handler: mobileVoiceRoute,
      })
      return () => {
        try {
          dispose?.()
        } catch {}
      }
    },
    'dsh-screen-pet: mobile voice route',
  )
}
