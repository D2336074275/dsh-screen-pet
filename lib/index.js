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
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, rm } from 'node:fs/promises'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir, homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

const execFileAsync = promisify(execFile)
const CAPTURE_SCRIPT = fileURLToPath(new URL('./capture.ps1', import.meta.url))
const INPUT_SCRIPT = fileURLToPath(new URL('./input.ps1', import.meta.url))
const CAPTURE_TIMEOUT_MS = 15_000
const INPUT_TIMEOUT_MS = 30_000
const READ_SCREEN_SCRIPT = fileURLToPath(new URL('./ocr.ps1', import.meta.url))

const TOUCH_DIR = join(homedir(), '.dsh', 'dsh-screen-pet')
const TOUCH_FLAG = join(TOUCH_DIR, 'touch.json')
const PET_PORTS = [...new Set([process.env.DSH_WEB_PORT, '56580', '57653'].filter(Boolean))]

const CLICK_COOLDOWN_MS = 30_000
const ROAM_START_DELAY_MS = 6_000
const ROAM_GAP_MIN_MS = 5_000
const ROAM_GAP_MAX_MS = 15_000
const WALK_WAIT_MIN_MS = 4_200
const WALK_WAIT_MAX_MS = 6_500
const IDLE_GUARD_MS = 8_000

/** Cordis plugin name. */
export const name = 'tool-screen'
/** Tool registry, attachment store, and the slash-command registry. */
export const inject = ['tools', 'attachments', 'commands']

// ---------------------------------------------------------------------------
// switch / privacy state
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = { enabled: false, privacy: 1, contextEnabled: true, readScreen: false, allowSensitive: false }

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(TOUCH_FLAG, 'utf8'))
    return {
      enabled: raw !== null && typeof raw === 'object' && raw.enabled === true,
      privacy: raw !== null && typeof raw === 'object' && [1, 2, 3].includes(raw.privacy) ? raw.privacy : 1,
      contextEnabled: raw === null || typeof raw !== 'object' || raw.contextEnabled !== false,
      readScreen: raw !== null && typeof raw === 'object' && raw.readScreen === true,
      allowSensitive: raw !== null && typeof raw === 'object' && raw.allowSensitive === true,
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

const PET_LINES = ['戳一下~', '嘿咻~', '碰！', '点这里~', '小手一拍']
const PET_OOPS = ['诶…不是我干的！', '呜…闯祸了', '哼，才不是故意的', '别凶我嘛，贴贴~', '啊呀，手滑了…']
const PET_NORMAL_ANIMS = ['点击回应-开心跃动', '点击回应-挠痒咯咯笑', '点击回应-元气挥手']
const PET_OOPS_ANIMS = ['点击回应-害羞惊讶', '点击回应-傲娇生气']

async function petPost(path, body, timeoutMs = 1200) {
  for (const port of PET_PORTS) {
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
  return petPost('broadcast?pet=main&surface=desktop', payload)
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
const MONITOR_MAX_FRAMES = 12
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

function scheduleMonitorTick(delay = MONITOR_INTERVAL_MS) {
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

const CONTEXT_LINES = {
  桌面: ['桌面好安静，我随便逛逛~', '没人理我，我戳戳桌面', '桌面空空，走两步'],
  游戏: ['看到你在玩「{app}」，我在旁边走走~', '又在游戏里摸鱼呀，我负责溜达', '游戏好热闹，我不打扰'],
  聊天: ['你在聊天，我不偷看~', '消息好多，我溜达一圈', '聊得开心呀，我安静路过'],
  浏览器: ['在刷网页呀，我看看窗外~', '网页好长，我走两步', '又在上网，我溜达'],
  工作: ['你在忙，我安静一点…', '认真干活中，我小步走', '工作模式，我轻手轻脚'],
  媒体: ['在听歌/看视频呀，我跟着晃~', '音乐一响，我走两步', '这个声音好听，我蹦一下'],
  终端: ['黑框框里在跑东西，我不碰~', '终端在忙，我绕道走'],
  DSH: ['你在跟我说话呀，我在呢', '看到 DSH 了，我就在这块屏上', '我在这儿，随叫随到'],
  其他: ['你在用「{app}」，我逛我的~', '换了个窗口，我溜达一圈'],
}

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
  if (!settings.enabled) return '我现在安静待命，等你点开调皮模式~'
  if (roamActive()) {
    return `我在到处溜达，偶尔戳一下（隐私 ${settings.privacy}）`
  }
  return '我歇会儿，等你说走再动~'
}

// ---------------------------------------------------------------------------
// desktop input helpers
// ---------------------------------------------------------------------------

async function runInput(action, options = {}) {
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
async function listControls() {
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

async function tryClickPoint(point, privacy, petRect) {
  if (await getIdleMs() < IDLE_GUARD_MS) return null
  const before = await getForeground().catch(() => null)
  if (!before) return null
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
      // 等级 2 只点安全白名单；等级 3 放宽到附近的按钮，但危险按钮一律不点。
      if (privacy === 2 && !SAFE_CONTROL.test(control.name)) return false
      if (privacy === 3 && (!control.name || DANGER_CONTROL.test(control.name))) return false
      const cx = control.left + control.w / 2
      const cy = control.top + control.h / 2
      return Math.hypot(cx - petCx, cy - petCy) <= NEARBY_CLICK_PX
    })
    if (safe.length === 0) return null
    const control = pick(safe)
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

  // 用户正在打字/动鼠标时绝不抢焦点（否则点桌面会把输入焦点抢走）。
  if (await getIdleMs() < IDLE_GUARD_MS) {
    scheduleRoam(nextGap())
    return
  }

  if (Date.now() - lastClickAt >= CLICK_COOLDOWN_MS && Math.random() <= (PRIVACY[settings.privacy]?.chance ?? 0.4)) {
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
      await tryClickPoint(null, privacy, petRect)
      scheduleRoam(nextGap())
      return
    }

    if (point !== null) await tryClickPoint(point, privacy, petRect)
  }

  scheduleRoam(nextGap())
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
        '后台低频屏幕监控（默认开启）：每 10 秒抓一帧放进内存环形缓冲（不落盘），并记录前台窗口。latest=取最近一帧（附前台窗口标题），status=状态，start/stop=开关。只在需要看屏幕或排查问题时调用 latest，不要用它轮询。',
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
            detail: '屏幕监控已开启：每 10 秒抓一帧，只放内存（12 帧滚动），不落盘。',
            running: true,
            intervalMs: MONITOR_INTERVAL_MS,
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
            intervalMs: MONITOR_INTERVAL_MS,
            frames: monitor.frames.length,
          }
        }
        if (action === 'status') {
          const last = monitor.frames[monitor.frames.length - 1]
          const detail = `屏幕监控：${monitor.running ? '运行中' : '已停止'}；间隔 10 秒；缓冲 ${monitor.frames.length}/${MONITOR_MAX_FRAMES} 帧${last ? `；最近一帧 ${new Date(last.at).toLocaleTimeString()}` : ''}${monitor.lastError ? `；最后错误：${monitor.lastError}` : ''}`
          return {
            ok: true,
            action,
            detail,
            running: monitor.running,
            intervalMs: MONITOR_INTERVAL_MS,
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
            intervalMs: MONITOR_INTERVAL_MS,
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
        '让 DSH 桌宠「知道你在干什么」：实时读前台窗口（默认识别进程名/标题；screen on 后额外 OCR 画面正文，截断后只在内存），归类成桌面/游戏/聊天/浏览器/工作/媒体/终端/DSH，再用气泡让桌宠说一句相关的话。now=立即让它看一眼并说一句；status=看它现在知道什么；auto on/off=自动察觉开关（默认开，窗口类别变化且≥2 分钟才说）；self=让它自报在干嘛；screen on/off=是否读屏幕画面内容（OCR，默认关）。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['now', 'status', 'auto', 'self', 'screen'],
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
          void petSay(args.enabled ? '我会留意你在干嘛~' : '好，我闭眼~')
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
          void petSay(args.enabled ? '我偷看一眼屏幕上的内容~' : '好，我不看内容~')
          return touchResult(action, `画面内容读取已${args.enabled ? '开启' : '关闭'}（默认关闭）`)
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
            `调皮模式：${settings.enabled ? '开启' : '关闭'}；隐私等级 ${settings.privacy}（${privacyLabel(settings.privacy)}）；漫游：${roamActive() ? '运行中' : '未运行'}（开关文件 ${TOUCH_FLAG}）`,
          )
        }
        if (action === 'switch') {
          if (typeof args.enabled !== 'boolean') throw new Error('switch 需要 enabled=true/false')
          saveSettings({ enabled: args.enabled })
          syncRoam()
          void petSay(args.enabled ? '调皮模式开啦~' : '小手收回来啦')
          return touchResult(action, `调皮模式已${args.enabled ? '开启' : '关闭'}${args.enabled ? '，桌宠会开始自己溜达' : ''}`)
        }

        const gated = ['tap', 'click_text', 'type', 'key', 'scroll', 'focus']
        if (gated.includes(action) && !settings.enabled) {
          throw new Error('调皮模式未开启（默认关闭）。请用户说「打开调皮模式」或输入 /touch on 后再试。')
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

  // /touch on|off|status|privacy N — the user-facing switch.
  try {
    const commands = ctx.get('commands', false)
    if (commands !== undefined && typeof commands.register === 'function') {
      ctx.effect(
        () =>
          commands.register({
            name: 'touch',
            description: '开关「调皮模式」：允许桌宠自己溜达、戳屏幕，也能让我像手指一样操作本机应用',
            input: { hint: 'on | off | status | privacy 1|2|3 | sensitive on|off' },
            handler: ({ rawInput }) => {
              const arg = String(rawInput ?? '').trim().toLowerCase()
              const parts = arg.split(/\s+/).filter(Boolean)
              if (parts[0] === 'privacy') {
                const level = Number(parts[1])
                if (![1, 2, 3].includes(level)) {
                  return { kind: 'error', text: '用法：/touch privacy 1|2|3（1 桌面、2 按钮、3 任意）' }
                }
                saveSettings({ privacy: level })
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
              if (arg === 'on') {
                saveSettings({ enabled: true })
                syncRoam()
                void petSay('调皮模式开啦~')
                return { kind: 'success', text: '调皮模式已开启 🐟 桌宠会自己溜达、戳东西；/touch off 收回小手' }
              }
              if (arg === 'off') {
                saveSettings({ enabled: false })
                stopRoam()
                void petSay('小手收回来啦')
                return { kind: 'success', text: '调皮模式已关闭，桌宠回来了。' }
              }
              const s = loadSettings()
              return {
                kind: 'success',
                text: `调皮模式当前：${s.enabled ? '开启' : '关闭'}；隐私等级 ${s.privacy}（${privacyLabel(s.privacy)}）；敏感软件：${s.allowSensitive ? '可点' : '不点'}（/touch on 开启，/touch off 关闭，/touch privacy 2 改等级，/touch sensitive on 允许敏感软件）`,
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
}
