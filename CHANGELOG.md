## 1.10.29 (2026-12-16)

- 修复互动语音反应慢：dsh-pet 桌宠窗口的 16 句点击/拖动/甩动台词加入固定台词磁盘缓存（重启后不再重新渲染 2-4 秒）；语音轮询 500ms → 300ms；桌宠对话（say）改为用户优先队列，不再排在工具气泡后面。
## 1.10.28 (2026-12-16)

- 语音缓存分区：固定台词（戳/拖台词、预设短语、工作状态气泡等）渲染一次后只存硬盘（`tts-local/*.wav`），不再常驻内存缓存；屏幕识别、动态气泡、自述等临时台词只放内存 LRU（96MB），渲染完即删除临时文件，不再无限写盘。`speakLocal` / `wavDurationMs` / 移动端 `/dsh-pet-voice/tts` 均兼容内存 Buffer 播放。
## 1.10.27 (2026-12-16)

- 修复说话卡顿、半句被换：语音改为串行队列，正在播放的句子不再被新台词强行打断。用户戳/拖台词优先；背景气泡（工作状态、碎碎念、自动播报）只保留最新一条、等当前句播完再说；相同文本去重；锁屏/进入 guard/唱歌时清空待播（唱歌还会让渲染中的旧语音失效）。
- 本地语音遇 CUDA / Accelerator 错误自动重启 worker 并重新预热，避免一次显存错误后本地语音一直失败。
## 1.10.26 (2026-12-16)

- 提速：`warmLocalVoice()` 在所有常用台词已命中缓存时也会后台预加载本地 TTS worker（`ensureLocalWorker()`），避免重启后第一条新台词才冷启动模型（实测约 36 秒）；失败 30 秒后重试。

## 1.10.25 (2026-12-16)

- 修复“孙尚香语音突然没声”：`refreshLockState()` 原先调 `tasklist` 查 LogonUI（超时 8s），系统 tasklist 卡慢到 70s 时把上一次真实锁屏的 `locked=true` 状态卡住，`speakText/singOnce` 全被当作锁屏跳过；改用 PowerShell `GetProcessesByName("LogonUI")`（实测 1.2s），并对并发刷新加保护。
- 清理：`startLockWatch()` 返回 stop 函数并挂到 ctx.effect 卸载；本地语音 worker 预热 cleanup 停止 worker，避免热重载残留 python 进程。
## 1.10.24 (2026-12-15)

- 唱歌停用开关：`singOnce()` 开头检查 `singEnabled`，关掉后自动唱、语音口令、手动 `pet_singing sing` 都不会再唱（`singEnabled=false` 已按用户要求写入 touch.json）。恢复需明确打开开关（设置或 `/touch sing on`）。
## 1.10.23 (2026-12-15)

- 唱歌不再逐字拼接：`sing.py render_voice_song()` 改为一次 Edge 整句合成（逗号分隔逐字取 WordBoundary 时间），pyworld 分析 f0/谱包络/非周期成分，按音符网格时间映射并只替换 f0 为音符音高后整句合成；保留本地克隆路径 `render_local_song` 未动。已清掉旧逐字缓存 `*-voice-*.wav`，实测 tigers 新渲染 5 秒出 11.17s 音频，`pet_singing sing tigers mode=voice` 已播放。
## 1.10.22 (2026-12-15)

- 唱歌「人声」模式修复：说话用本地克隆（如孙尚香 local:ssx）时，singMode=voice 之前会走本地克隆逐字变调唱（用户觉得难听），现在改为用 Edge 真人声 zh-CN-XiaoyiNeural 逐字配旋律唱（`singOnce` 里只对 local 音色替换演唱音色，说话音色保持 local:ssx）。
## 1.10.21 (2026-12-15)

- 修复工作状态气泡没语音：给 dsh-pet 桌面 helper 的 events.js 打了补丁（`__reportWorkBubble`，启动时自动幂等补，备份 events.js.bak-bubblevoice），把实际显示的工作气泡文本（含 configured workStatusTexts 文案和「这工具是干嘛的」）上报给新接口 `POST /dsh-screen-pet/bubble`，由孙尚香语音念出来；去掉语音轮询里对「这工具是干嘛的」的屏蔽、把重复发言保护从 60s/90s 缩短到 0.8s/5s；预渲染队列加入 main-config.jsonc 的 16 句 workStatusTexts。
## 1.10.20 (2026-12-15)

- 唱歌支持本地克隆音色：`/touch singmode voice` 且说话出声为本地克隆时（孙尚香 `local:ssx` 或自定义语音包），用同一个 GPT-SoVITS 引擎逐字合成再按音符变调拼成旋律（保留音色；首次约 1-2 分钟，之后走缓存），失败自动回退哼唱。
- `tts_local.py` 支持 `segments` 分段输出（按标点切分 + 批量并行合成），供唱歌逐字取音频；`prepareSong` voice 模式超时放宽到 300 秒。
## 1.10.19 (2026-12-15)

- 修复哼唱跑调：render_song 的颤音相位原本用 2π·f·t，频率偏移随时间累积，长音符（如「两只老虎」的 5 长音）抖动幅度达 ±20%，听起来发飘、不和谐；改为逐样本积分相位，颤音稳定在 ±0.6%。已重新生成四首哼唱缓存。
## 1.10.18 (2026-12-15)

- 共享屏幕 / 远程控制保护（设置页新开关，默认开，/touch guard on|off 可切）：检测到 RDP、共享提示条（浏览器/Zoom/Teams 等）、Graphics Capture 捕获会话、ToDesk/向日葵/AweSun/GameViewer/AskLink/RCClient 等远控时，桌宠立即静音并打断正在播放的语音，同时屏蔽所有鼠标/键盘点击与漫游/自动关怀操作。
- 语音包管理：自定义语音包可删除；每个语音包的台词可预览、直接修改，点「保存台词」后才生效（台词变更会自动按新参考文本重建缓存并预热）。

## 1.10.17 (2026-12-15)

- 发布包真正瘦身：`files` 改为显式列 `lib/*.js`、`lib/*.ps1`、`lib/*.py` 等，`lib/index.js.bak-*` 旧备份和 `__pycache__` 不再打进 tarball（1.10.16 的 `.npmignore` 在 `files` 白名单下无效）。
## 1.10.16 (2026-12-15)

- DSH 0.3.x 下 `/dsh-screen-pet/*` 路由默认要求登录，本地脚本/自动化调用返回 401：主路由注册改为 `auth: anonymous`，并在 configRoute 里自己把关——只放行本机回环地址请求或带登录 cookie 的浏览器请求，其余 403。
- 实测：`POST /dsh-screen-pet/music` 返回 `{"ok":true,"app":"酷狗音乐","playing":true}`，audio_peak 由 0 升到 0.35+ 且持续。
## 1.10.15 (2026-12-15)

- 修放歌只打开酷狗播放列表、不点播放键：定位到 OCR 把左侧「最近播放」误配成「播放」按钮；现在只认孤立的「播放」按钮，并给播放验证加了系统音频峰值检测（audio_peak.ps1）：先聚焦窗口按空格，不行再点按钮、再媒体键，最后用音频电平确认真的响了。
- 语音「放歌 / 打开酷狗音乐 / 自动关怀放歌」统一走新流程，暂停/播放语音命令也会优先控制正在运行的酷狗。
## 1.10.14 (2026-12-14)

- 语音包导出/导入支持多选：导出可勾选任意多个本地克隆语音包打成一个 zip（每个包含 ref.wav + prompt.txt + name.txt），导入支持一次选多个 zip，解析后勾选要导入的包再确认。
- 预渲染进度与完成提示：设置页显示「预渲染中 N/M」，完成后显示「N 句已缓存」，并让桌宠气泡报一句「预渲染完成，N 句都备好啦」。

## 1.10.13 (2026-12-14)

- 重新发布（1.10.12 被 npm 暂存区占用）。

## 1.10.12 (2026-12-14)

- 互动台词限流：点击 700ms、拖动/松手/甩出 900ms、甩动 1.4s 内最多一句，避免连点时台词排长队「反应慢」。
- 同一句在 1.2 秒内不重复触发（随机重抽一次）。
- 预先合成提前量：空闲门槛 60 秒改为 5 秒、预热步长 8 秒改为 1.5 秒，常用台词更快进缓存、点下去更跟手。
## 1.10.11 (2026-12-14)

- **补：拖着甩（不松手）也喊台词**。`onPointerMove` 里按指针轨迹算速度，超过 500px/s 就调用 `__pokeScreenPet('swing')`，1.4 秒最多一句（“转起来啦～/快放我下来！”）。旧版 1.10.10 已经补过的 dsh-pet 会在插件启动时自动升级，备份仍是 `.bak-pokescreen`。

## 1.10.10 (2026-12-14)

- **修复：戳/拖桌宠时听不到互动台词**。dsh-pet 0.4.x 的桌面小窗口不会向本插件上报“被戳/被拖”，孙尚香语音包自然没机会出声。现在插件启动时会给 dsh-pet 的 `runtime/electron-helper/sprite/input.js` 补一层钩子（带 `__POKE_PATCH_V1` 标记、幂等、首次写入前备份 `.bak-pokescreen`）：点击说一句、快速甩出说“飞起来”台词、慢慢放下说“落地”台词，经宿主 `/broadcast` 写气泡，再由语音轮询念出来。重新安装 dsh-pet 后插件启动会自动重打，不必再手工改 node_modules。
- 兼容旧版手打补丁：文件里已有 `__pokeScreenPet` 时直接跳过，不重复插桩。

## 1.10.9

- 设置页新增安装状态提示：宠物窗口（dsh-pet）未安装时会显示橙色提示条 + 「重试安装」按钮
- 设置页可通过 POST /dsh-screen-pet/pet-install 强制重试安装，失败细节写 ~/.dsh/dsh-screen-pet/pet-install.log

## 1.10.5 (2026-12-13)

- **放歌：真的去点播放键**。不再盲按媒体键（酷狗不上报系统媒体状态）：先用 CPU 占用判断是否在播；空闲则截屏 + 系统 OCR 定位「播放」按钮并鼠标点击，点后再次验证；找不到按钮才退回空格键。
- 语音「放歌」与 `/dsh-screen-pet/music` 路由共用这套逻辑。
- `ocr.ps1` 新增 `-Words`：输出单词级坐标，供点击定位用。

## 1.10.3 (2026-12-12)

- **默认音色换成「大肥鱼」**：内置 Edge `zh-CN-XiaoxuanNeural`（和 DSH 朗读同款），不再默认台湾腔；孙尚香改为可导入语音包。
- **语音包导入**：设置 → 桌宠伴侣 → 说话出声 新增「导入语音包（.zip，含 ref.wav + prompt.txt）」，导入后直接出现在下拉里，无需调试。
- **硬件检查**：用 nvidia-smi 检测显卡与显存；没有 NVIDIA 卡、显存 < 6GB、或剩余 < 2GB 时，设置页顶部给出提示（本地克隆音色是否可用 / 是否会影响其他软件）。

## 1.10.2 (2026-12-12)

- **说话时让麦克风**：语音口令监听在桌宠播放/朗读期间自动暂停，播完 0.8 秒恢复。修掉「音箱+麦克风一体」USB 设备全双工时由回声消除带出的沙沙声。
- 语音缓存峰值统一到 0.62（配合播放端音量），降低削波风险。

## 1.10.1 (2026-12-12)

- **鼠标接管**：调皮模式（隐私 2/3）下每 120 秒一次，随机挑一个可见窗口，把光标平滑移过去（6–50 步、每步 10ms）再点一下，像人在操作；排除 DSH、桌宠、敏感软件和系统窗口。
- **UAC 自动同意开关**：设置 → 桌宠伴侣 → 陪伴 新增「UAC 自动同意（提权不弹窗）」。开启时首次点一次 UAC 授权，之后把 `ConsentPromptBehaviorAdmin` 置 0（提权不再弹窗）；关闭恢复默认值。
- **后台点击防呆**：启动校验失败的 App 进入黑名单（本次运行内不再试）、不再连续两次挑同一个 App、DSH 窗口在最前面时不点。
- **音乐优先**：发现音乐 App 在运行就直接按播放键（`mediakey playpause`）并说一句，不再新开播放器。

## 1.10.0 (2026-12-11)

- **自定义音色**：设置 → 桌宠伴侣 → 说话出声 下新增「自定义音色」。选一个 ≤2 分钟的音频，自动截取最清晰的 8 秒、峰值归一、转 32kHz 单声道，同时用本地 Vosk 识别台词；确认备注名（参考台词可改）后即可在「说话出声」下拉里选用，和内置孙尚香并列。
- **语音更干净**：本地 TTS 改为整句单段合成（`text_split_method: cut0`），去掉分段拼接产生的破音/咔哒；同一句合成耗时从 74–100 秒降到约 32 秒。
- **气泡与语音对齐**：`speakText` 用递增 token，后说的优先；旧的本地渲染结果直接丢弃，不再出现“声音还在念上一条、气泡已经换下一条”。
- **拖动/甩出/放下都有台词**：拖动速度超过 500px/s 时每 1.2 秒说一句（晃晕台词）；松手快说扔出去台词，松手慢说放下台词；点击台词与气泡同步。
- **能点后台窗口**：`input.ps1` 的 `controls` 增加 `-All`，枚举所有可见窗口的按钮（带窗口句柄）；新增 `invoke` 动作，用 UI Automation InvokePattern 直接按后台窗口的按钮，不再抢焦点。
- **主动开软件放宽**：闲置阈值 10 分钟→5 分钟、冷却 30 分钟→15 分钟、每天上限 6→8 次。
- **自主意识**：记住自己最近做过的动作（说话、唱歌、被戳/被甩、开软件等，默认保留 24 小时），空闲时主动提起；保留时长与条数都可在设置里选，各自支持「不限」。
- **语音音量滑条**：0–100% 实时生效（播放时生成缩放副本，不改原缓存）。
- **点击音效**：开启 main.clickSoundEnabled，点宠物有「啾」声。
- **修复**：显存守卫每 30 秒误杀语音 worker（阈值 900MB→200MB，且仅在长时间无交互后回收）；本地播放失败会记 `play failed (exit N)`。
- **修复**：抖音等启动器直接 spawn 会静默退出，`launchApp` 改用 explorer ShellExecute 并在 15 秒后校验进程是否存在。

## 1.8.5 (2026-12-07)

- Speech fallback now ends at the TTS plugin default pipeline: after the dedicated voice and my own voice, the last Edge attempt sends no `voice` so the plugin applies its configured provider/voice (edge-tts default, or RVC/cloud if configured).

## 1.7.10

## 1.8.4 (2026-12-07)

- 语音去重：同一句气泡 60 秒内只念一次；dsh-pet 的通用工具气泡「这工具是干嘛的」不再反复念；工作气泡同句 90 秒内不重复。
- 「小鱼收到」等唤醒应答不受去重限制，连续喊也会每次回应。


## 1.8.2 (2026-12-07)

- 桌宠自带的「工作状态/工具气泡」（如「这工具是干嘛的」）不走 `say` 状态，之前只出字不出声；现在语音轮询同时读 `/state` 的 `sections.workStatus`，任务文本变化时也朗读（12 秒节流，避免连播）。


## 1.8.1 (2026-12-07)

- 唤醒应答统一改成「小鱼收到」：听到唤醒词（含大飞鱼/大菲鱼/小鱼等变体）先答这句，再执行后面的指令；只说唤醒词不带指令也答「小鱼收到」。


- fix: speech listener went deaf after 3s of silence (SpeechRecognitionEngine `RecognizeCompleted` stopped the engine and never restarted); now restarts recognition on completion, logs `DETECTED` on speech start.

## 1.7.9 (2026-12-07)

- 修“只出字不出声”：桌面 host 每次启动换随机端口，插件还按旧端口 56580 找 `/dsh-pet-7340` 和 `/dsh-tts-api`，重启后全部落空。现在用 `netstat -ano` 按 host 自己的 pid 自动探测当前监听端口（进程内缓存），`speak.ps1` 也支持 `-Port` 传入；重启后气泡和语音继续工作。
## 1.7.8 (2026-12-07)

- 修严重崩溃：自动关怀打开软件时，`spawn` 的异步 `error`（如 `kwailive.exe` 的 EACCES）没有监听，会作为未捕获异常把整个 DSH host 打挂。现在 launchApp、语音监听、自动装 dsh-pet 三处都挂了 error 处理，失败只记录并跳过，不再影响宿主。
- 自动打开前先检查可执行文件是否存在；打开失败过的路径加入跳过列表，不再反复重试。
- `voice.log` 会记录 `launch failed: ...`，方便排查。

## 1.7.7 (2026-12-07)

- 合成超时收紧：总预算 22 秒、单请求 8 秒、每音色最多 2 次；避免网络卡住时语音进程挂几分钟（这就是“有时候不说话”的主因）。
- 朗读前去掉“屏幕上写着…”的 OCR 尾巴，并截到 80 字，念起来不再像读报。

## 1.7.6 (2026-12-07)

- 桌宠换用专属活泼音色 `zh-CN-XiaoyiNeural`（与界面 TTS 的晓萱分开）；Edge 失败时自动依次尝试晓萱等备用音色（3 端口 × 3 次），仍失败才回退系统音，不再静默。

## 1.7.5 (2026-12-06)

- 语音轮询 1.5s→0.5s，短气泡不再漏读；语音积压超过 2 条时跳过新句，避免延迟念旧话。
- 监听进程加 PID 锁（`listener.lock`），多 fiber 不再重复 spawn 抢麦克风。

## 1.7.4 (2026-12-06)

- 去掉 `listen.ps1` 的全局互斥量（它会把监听进程秒退，日志里只有 listener started 没有 ready）；监听恢复，单实例交给插件层控制。

## 1.7.3 (2026-12-06)

- 彻底去掉 SAPI 回退：Edge TTS 失败时重试后保持安静并记 `SPOKEN_FAIL`，不会再冒出系统 Huihui 的声音；要系统音必须显式 `-Engine sapi`。
- 更新工具描述里的音色名（晓萱）。

## 1.7.2 (2026-12-06)

- 语音监听改为单实例：`listen.ps1` 用全局互斥量 `Global\DshPetListenerV1`，多次重载后不会出现多个监听进程抢麦克风；失败重启间隔 20 秒。

## 1.7.1 (2026-12-06)

- 桌宠语音改用大肥鱼实际使用的 `zh-CN-XiaoxuanNeural`（此前误用 Xiaoyi）；边缘合成失败会重试两次再回退，日志记录 `SPOKEN_EDGE`/`SPOKEN_SAPI`，不再悄悄变系统音。

## 1.7.0 (2026-12-06)

- 桌宠说话改用「大肥鱼」的 Edge TTS 声音（zh-CN-XiaoyiNeural），失败回退 SAPI；`lib/speak.ps1` 重写，播放用 WPF MediaPlayer。
- 新增语音口令监听（`lib/listen.ps1`，zh-CN 听写）：「小鱼，打开微信 / 放音乐 / 暂停 / 安静 / 打开调皮模式…」，听到唤醒词先答「小鱼收到」再执行。
- `/touch` 支持全部开关：voice/listen/ambient/pause/open/context/screen/roam/sensitive；`/touch status` 汇总显示。
- 自动关怀新增独立开关 autoPause / autoOpen。

# Changelog

## 1.6.1 (2026-12-06)

- 桌宠说话有声音：新增 `lib/speak.ps1`，用 Windows SAPI 中文语音朗读桌宠气泡（默认开启）。
- `pet_context voice on|off` / `/touch voice off` 可静音或恢复；日志 `~/.dsh/dsh-screen-pet/voice.log`。

## 1.6.0 (2026-12-06)

- 新增自动关怀（绑定调皮模式，等级 2/3）：
  - 插件加载时自动检查 `dsh-pet`，缺失则用 npm 安装并写进 desktop profile bundles（日志 `~/.dsh/dsh-screen-pet/pet-install.log`）。
  - 自动扫描本机可启动软件（开始菜单 + 注册表），分类缓存 `apps.json`；新增 `pet_apps` 工具。
  - 电脑闲置 ≥10 分钟后自动打开音乐/视频/浏览器（优先音乐/视频），音乐类若没在播会补按播放键；每天 ≤6 次、间隔 ≥30 分钟。
  - 检测到音乐/视频在播且闲置 ≥3 分钟时按一次播放/暂停键（15 分钟冷却）。
  - 自己打开的窗口 5 分钟内不点；只戳用户主动打开的前台窗口；敏感软件与危险按钮永不操作。
  - 新增 `pet_companion` 工具（status/on/off/tick/apps/pet）。
- `input.ps1` 新增 `mediakey`（playpause/next/prev/stop）；新增 `apps.ps1`、`media.ps1`、`install-pet.ps1`。
- 修复 `apps.ps1` 的 BOM 与 PowerShell 5.1 中文注释坑；过滤「卸载 xxx」类快捷方式。

## 1.5.2 (2026-12-06)

- 隐私等级 3 改为「只点桌宠身边的按钮（范围放宽）」；不再随机点屏幕空白。
- 危险按钮（关闭 / 删除 / 支付 / 确认 / 发送 / 卸载等）在等级 2、3 都永不点击。
- 等级 2 / 3 都限制在宠物中心 620px 范围内。
- 敏感软件（微信 / QQ / 支付 / 银行等）默认跳过；`pet_roam set_sensitive true` 或 `/touch sensitive on` 可放行安全按钮。

## 1.5.1 (2026-12-06)

- 新增 `allowSensitive` 设置与 `pet_roam set_sensitive`、`/touch sensitive on|off`。
- 等级 2 只在宠物附近（620px）找可点的安全按钮。

## 1.5.0 (2026-12-06)

- `pet_context` 新增 `screen on|off`（默认关）：OCR 前台窗口正文（PrintWindow + WinRT，截 160 字，仅内存，不落盘）。
- 漫游间隔改为 5–15 秒；点击前检查用户空闲（8 秒内有输入则只走不点），修复打字时焦点被抢跳桌面。
- 焦点切换用 AttachThreadInput 修复；`input.ps1 idle` 查询空闲毫秒。

## 1.4.0 (2026-12-05)

- 新增 `pet_context`：实时读前台窗口标题/进程，分类后让桌宠说相关话；`now / status / auto / self`。
- 自动察觉默认开启（类别变化且间隔 ≥2 分钟）。

## 1.3.0 (2026-12-05)

- 新增 `screen_monitor`：默认开启，每 10 秒抓一帧到内存环形缓冲（12 帧，不落盘），`latest` 取最近一帧 + 前台窗口。

## 1.2.1 (2026-12-05)

- 漫游改为真实走路动画（螃蟹走路 / 原地漂浮踏步 / 原地左转奔跑），不再瞬移；间隔随机。

## 1.2.0 (2026-12-05)

- 新增 `pet_roam`：自主漫游、随机点击、隐私等级、闯祸反应；绑定调皮模式开关。

## 1.1.0 (2026-12-05)

- 新增 `desktop_touch`：点击 / 输入 / 快捷键 / 滚轮 / UIA 按控件文字点击；调皮模式开关（默认关）。

## 1.0.0 (2026-12-05)

- 初始版本：`screen_snapshot` 截图（DPI-aware，支持整屏 / 主屏 / 前台窗口）。
