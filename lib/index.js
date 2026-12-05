/**
 * dsh-screen-pet — eyes and fingers on the Windows desktop.
 *
 * Tools:
 *   - screen_snapshot: capture the desktop as an image (peek).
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

const TOUCH_DIR = join(homedir(), '.dsh', 'dsh-screen-pet')
const TOUCH_FLAG = join(TOUCH_DIR, 'touch.json')
const PET_PORTS = [...new Set([process.env.DSH_WEB_PORT, '56580', '57653'].filter(Boolean))]

const CLICK_COOLDOWN_MS = 30_000
const ROAM_START_DELAY_MS = 6_000
const ROAM_GAP_MIN_MS = 9_000
const ROAM_GAP_MAX_MS = 30_000
const WALK_WAIT_MIN_MS = 4_200
const WALK_WAIT_MAX_MS = 6_500

/** Cordis plugin name. */
export const name = 'tool-screen'
/** Tool registry, attachment store, and the slash-command registry. */
export const inject = ['tools', 'attachments', 'commands']

// ---------------------------------------------------------------------------
// switch / privacy state
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = { enabled: false, privacy: 1 }

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(TOUCH_FLAG, 'utf8'))
    return {
      enabled: raw !== null && typeof raw === 'object' && raw.enabled === true,
      privacy: raw !== null && typeof raw === 'object' && [1, 2, 3].includes(raw.privacy) ? raw.privacy : 1,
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
  2: { label: '按钮（只点安全按钮）', chance: 0.5 },
  3: { label: '任意（整屏随机，较危险）', chance: 0.55 },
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
const DESKTOP_CLASS = /^(Progman|WorkerW|SysListView32|SHELLDLL_DefView)$/i
const TASKBAR_CLASS = /(Shell_TrayWnd|Shell_SecondaryTrayWnd|TrayNotifyWnd|^Start$|Windows\.UI\.Core\.CoreWindow)/i
const PET_TITLE = /(dsh-pet|桌宠)/i
const DSH_TITLE = /DeepSeek Harness/i
const SAFE_CONTROL = /^(播放|暂停|下一首|上一首|下一集|上一集|静音|取消静音|音量|刷新|收藏|喜欢|点赞|全屏|退出全屏|展开|收起|放大|缩小|播放\/暂停)$/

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

function pointNearPet(v, petRect) {
  if (!petRect) return randomPointIn(v)
  const cx = petRect.left + petRect.w / 2
  const cy = petRect.top + petRect.h / 2
  const radius = 260 + Math.random() * 320
  const angle = Math.random() * Math.PI * 2
  const x = Math.round(cx + Math.cos(angle) * radius)
  const y = Math.round(cy + Math.sin(angle) * radius)
  return {
    x: Math.min(v.left + v.w - 10, Math.max(v.left + 10, x)),
    y: Math.min(v.top + v.h - 10, Math.max(v.top + 10, y)),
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

async function tryClickPoint(point, privacy) {
  const before = await getForeground().catch(() => null)
  if (!before) return null
  if (DANGER_TITLE.test(before.title)) return null

  let target = point
  if (privacy === 2) {
    const controls = await listControls()
    const safe = controls.filter((control) => control.enabled && control.w >= 16 && control.h >= 12 && SAFE_CONTROL.test(control.name))
    if (safe.length === 0) return null
    const control = pick(safe)
    target = { x: Math.round(control.left + control.w / 2), y: Math.round(control.top + control.h / 2) }
    const again = await getForeground().catch(() => null)
    if (!again || again.hwnd !== before.hwnd) return null
  }

  if (!loadSettings().enabled) return null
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
    } else if (privacy === 2) {
      await tryClickPoint(null, 2)
      scheduleRoam(nextGap())
      return
    } else {
      for (let attempt = 0; attempt < 25; attempt++) {
        const candidate = pointNearPet(v, petRect)
        const hit = await hitPoint(candidate.x, candidate.y).catch(() => null)
        if (!hit) continue
        if (petRect && insideRect(candidate, petRect, 20)) continue
        if (isTaskbar(hit)) continue
        if (PET_TITLE.test(hit.title) || DSH_TITLE.test(hit.title)) continue
        if (DANGER_TITLE.test(hit.title)) continue
        if (candidate.y <= hit.rect.top + 55 && candidate.x >= hit.rect.left + hit.rect.w - 200) continue
        point = candidate
        break
      }
    }

    if (point !== null) await tryClickPoint(point, privacy)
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
        '调皮模式里的桌宠自主漫游：让 DSH 桌宠自己在屏幕上走动、随机戳东西（隐私等级控制冒险程度），戳出反应时会撒娇/委屈。绑定调皮模式：模式开启时自动运行；off 立即停止。status=状态，start/stop=手动暂停/恢复，set_privacy=设置等级（1 只点桌面、2 只点安全按钮、3 整屏随机），move=让它走一段真实走路动画，tick=走一段并尝试戳一下。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['status', 'start', 'stop', 'set_privacy', 'move', 'tick'],
          description: '要做的动作',
        },
        privacy: {
          type: 'integer',
          description: '隐私等级：1=只点桌面空白，2=只点安全按钮，3=整屏随机（默认 1）',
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
        if (action === 'status') {
          return touchResult(
            action,
            `调皮模式：${settings.enabled ? '开启' : '关闭'}；隐私等级 ${settings.privacy}（${privacyLabel(settings.privacy)}）；漫游：${roamActive() ? '运行中' : '未运行'}；累计移动 ${roamStats.moves} 次、戳 ${roamStats.clicks} 次、闯祸 ${roamStats.impacts} 次${roamStats.lastText ? `；最后：${roamStats.lastText}` : ''}${Date.now() < cooldownUntil ? '；冷却中' : ''}`,
          )
        }
        if (!settings.enabled) throw new Error('调皮模式未开启（默认关闭）。先 /touch on 或让用户说「打开调皮模式」。')
        if (action === 'stop') {
          stopRoam()
          return touchResult(action, '桌宠先歇着，不再乱跑乱点。')
        }
        if (action === 'start') {
          startRoam()
          return touchResult(action, '桌宠又开始溜达了（每 9–30 秒走一段，动作和时长随机）。')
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
            input: { hint: 'on | off | status | privacy 1|2|3' },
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
                text: `调皮模式当前：${s.enabled ? '开启' : '关闭'}；隐私等级 ${s.privacy}（${privacyLabel(s.privacy)}）（/touch on 开启，/touch off 关闭，/touch privacy 2 改等级）`,
              }
            },
          }),
        'dsh-screen-pet: /touch switch',
      )
    }
  } catch (error) {
    console.warn('[dsh-screen-pet] /touch 命令注册失败：', error?.message ?? error)
  }

  // Roam lifecycle is bound to the switch; stop when the plugin disposes.
  ctx.effect(
    () => {
      if (loadSettings().enabled) startRoam()
      return () => stopRoam()
    },
    'dsh-screen-pet: pet roam timer',
  )
}
