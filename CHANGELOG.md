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
