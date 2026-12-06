# dsh-screen-pet

DeepSeek Harness（DSH）插件：**看屏幕 + 调皮模式（桌面点击/输入）+ 桌宠漫游**。

只在本机运行，截图和点击都走 Windows 原生接口（PowerShell + user32/UIAutomation），不联网。

## 功能

| 工具 | 作用 |
| --- | --- |
| `screen_snapshot` | 偷看一眼屏幕：`target=all/primary/window`，`maxWidth` 默认 1920（4K 屏自动缩放） |
| `screen_monitor` | 实时监控：每 10 秒抓一帧放内存（滚动 12 帧，不落盘），`latest` 取最近一帧 + 前台窗口；默认开启，可 stop |
| `desktop_touch` | 像手指一样操作桌面：列窗口、点坐标、按控件文字点击、输入、快捷键、滚轮、激活窗口、开关调皮模式 |
| `pet_roam` | 桌宠自主漫游：随机走路（螃蟹走路/原地漂浮踏步/原地左转奔跑）+ 按隐私等级随机戳一下；等级 2 只点**身边**的安全按钮；`set_sensitive true` 可选允许点敏感软件（微信/QQ/支付/银行等，默认跳过） |
| `pet_context` | 让桌宠「知道你在干嘛」：读监控帧的前台窗口标题/进程，归类后说一句相关的话；`now` 立即看一眼、`auto` 自动察觉（默认开）、`self` 自报、`screen on/off` 画面内容 OCR（默认关） |
| `pet_apps` | 扫描本机可启动软件（开始菜单快捷方式 + 注册表卸载项），按音乐/视频/浏览器/游戏/办公/敏感/其他归档；`scan` 重新扫描、`list` 看摘要 |
| `pet_companion` | 自动陪伴（等级 2/3）：闲置 10 分钟后自动打开音乐/视频/浏览器；你在放音乐/视频时帮忙按暂停；启动时缺 dsh-pet 会自动安装并启用。`status/on/off/tick/apps/pet` |

`desktop_touch` 和 `pet_roam` 都受「调皮模式」总开关控制，**默认关闭**。`screen_monitor` 默认开启（每 10 秒一帧，只存内存），`screen_monitor action=stop` 可关。

自动陪伴（v1.6.0）也绑定调皮模式：等级 2/3 且电脑闲置时才会替你开软件；等级 1 只走路不碰窗口。启动时会扫描一次已安装软件并缓存到 `%USERPROFILE%\.dsh\dsh-screen-pet\apps.json`；缺 `dsh-pet` 时用 npm 自动安装。

## 环境要求

- Windows 10 / 11
- DSH 桌面端（desktop profile），版本 >= 0.2.2-rc.1
- PowerShell 5.1（系统自带）
- `dsh-pet` 桌宠插件（v1.6.0 起：插件加载时自动检查并安装/启用；没装时先用本地临时宠物）

## 安装

### 方式 A：让 DSH 的 agent 装（推荐）

把本仓库放到本机任意目录，然后在 DSH 里说：

```
用 plugin_manager 把 file:<本仓库绝对路径> 装成 bundle
```

### 方式 B：手动

1. 把仓库放到例如 `D:\plugins\dsh-screen-pet`
2. 编辑 `%USERPROFILE%\.dsh\profiles\desktop\package.json`：
   - `dependencies` 加 `"dsh-screen-pet": "link:D:/plugins/dsh-screen-pet"`
   - `dsh.profile.bundles` 加 `"dsh-screen-pet"`
3. 在 profile 目录跑 `pnpm install`，重启 DSH

> 注意：DSH 安装插件时是把插件**复制**进 `node_modules`。改完源码要重新
> `remove_bundle` + `install_bundle`，只开关 bundle 加载的还是旧副本。

## 调皮模式

开关文件：`%USERPROFILE%\.dsh\dsh-screen-pet\touch.json`

```json
{ "enabled": true, "privacy": 1 }
```

- 斜杠命令：`/touch on`、`/touch off`、`/touch status`、`/touch privacy 1|2|3`
- 或 `desktop_touch` 的 `action=switch` / `action=status`
- 关闭时点击/输入类动作会直接拒绝执行

### 自动陪伴（v1.6.0）

- 插件加载时检查 `dsh-pet`：没装就 `npm install dsh-pet@latest` 并写进 desktop profile 的 bundles（日志 `~/.dsh/dsh-screen-pet/pet-install.log`）。
- 首次/按需扫描已安装软件（开始菜单 + 注册表），缓存 `apps.json`（分类：music/video/browser/game/office/sensitive/other）。
- 调皮模式等级 2/3 且电脑**闲置 ≥10 分钟**时：随机打开音乐/视频/浏览器（音乐、视频优先；音乐类打开后若无播放会按一次播放键；每天最多 6 次，间隔 ≥30 分钟）。
- 检测到你在放音乐/视频且**闲置 ≥3 分钟**时，按一次播放/暂停键（帮你暂停），15 分钟冷却。
- 桌宠自己打开的窗口 5 分钟内绝不点击；**只有你主动打开的前台窗口**才会被"手贱"戳。敏感软件（微信/QQ/支付/银行等）默认完全跳过；关闭/确认/删除/支付类按钮永不点。

### 说话有声音 + 语音口令（v1.7.0）

- 桌宠弹气泡时用「大肥鱼」的 Edge TTS 声音（`zh-CN-XiaoxuanNeural`）朗读；失败自动回退 Windows SAPI。引擎可切：`voiceEngine: edge|sapi`。
- 监听麦克风：说「小鱼，打开微信」「小鱼，放音乐」「小鱼，暂停」「小鱼，安静」等，桌宠答「小鱼收到」并执行；唤醒词：小鱼/小余/小鱼儿/大肥鱼。
- **所有开关**：`/touch <名字> on|off`，`/touch status` 看全部；也可直接说「小鱼，把语音关掉」等。
  `voice`（说话）、`listen`（听口令）、`ambient`（自动关怀）、`pause`（自动暂停）、`open`（自动开软件）、`context`（上下文感知）、`screen`（画面 OCR）、`roam`（桌宠溜达）、`sensitive`（敏感软件）。
- 默认：voice/listen/ambient/pause/open/context 开；screen 关；sensitive 关；roam 跟随调皮模式。

### 隐私等级（乱点的冒险程度）

- **1（默认）**：只点桌面空白，不碰任何窗口
- **2**：只点它身边（620px 内）UI Automation 能识别到的安全按钮（白名单；不含关闭/删除/确定）
- **3**：只点它身边（620px 内）的按钮，范围放宽（不限白名单，但关闭/删除/支付/确认这类危险按钮仍不点）

## 安全说明

- 点击自动化可能触发真实操作（发送、删除、支付等），**默认关闭**，等级默认 1。
- 请在自己能兜底的场景使用；不要在网银/支付/生产环境开着玩。
- 截图会包含屏幕上的内容，注意隐私。

## 卸载

```
plugin_manager remove_bundle target=dsh-screen-pet
```

然后从 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 里删掉依赖和 bundle 项。

## License

MIT
