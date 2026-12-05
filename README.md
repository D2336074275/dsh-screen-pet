# dsh-screen-pet

DeepSeek Harness（DSH）插件：**看屏幕 + 调皮模式（桌面点击/输入）+ 桌宠漫游**。

只在本机运行，截图和点击都走 Windows 原生接口（PowerShell + user32/UIAutomation），不联网。

## 功能

| 工具 | 作用 |
| --- | --- |
| `screen_snapshot` | 偷看一眼屏幕：`target=all/primary/window`，`maxWidth` 默认 1920（4K 屏自动缩放） |
| `desktop_touch` | 像手指一样操作桌面：列窗口、点坐标、按控件文字点击、输入、快捷键、滚轮、激活窗口、开关调皮模式 |
| `pet_roam` | 桌宠自主漫游：随机走路（螃蟹走路/原地漂浮踏步/原地左转奔跑）+ 按隐私等级随机戳一下，戳出影响会撒娇/委屈 |

`desktop_touch` 和 `pet_roam` 都受「调皮模式」总开关控制，**默认关闭**。

## 环境要求

- Windows 10 / 11
- DSH 桌面端（desktop profile），版本 >= 0.2.2-rc.1
- PowerShell 5.1（系统自带）
- 可选：`dsh-pet` 桌宠插件（用于点击时弹「戳一下~」气泡；没装也能用，只是没有气泡）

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

### 隐私等级（乱点的冒险程度）

- **1（默认）**：只点桌面空白，不碰任何窗口
- **2**：只点前台窗口里 UI Automation 能识别到的安全按钮（白名单；不含关闭/删除/确定）
- **3**：宠物附近随机点（避开任务栏、DSH 自身、危险标题窗口和窗口右上角关闭区）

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
