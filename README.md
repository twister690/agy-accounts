# AGY Accounts

Antigravity 2.0 原生多 Google 账号管理与实时额度监控插件（Windows）。无需安装外部桌面客户端，直接在 Antigravity 左下角与右侧边栏查看 Gemini / Claude 5h 与周额度，并一键热切换当前登录态。

## 效果预览

| 左下角融合卡片 & 紧凑浮层 | 右侧边栏完整面板 |
| :---: | :---: |
| <img src="docs/preview-dock.png" alt="左下角融合卡片与紧凑浮层" width="280" /> | <img src="docs/preview-panel.png" alt="右侧边栏完整面板" width="340" /> |

## 核心特性

- **左下角原生融合账号卡片**
  - 紧贴「设置」上方无缝融入，自动同步 Antigravity 深色 / 浅色外观主题。
  - 展示当前账号头像、名称、Google 官方蓝 `Pro` / `Plus` / `Ultra` 订阅标签与邮箱。
  - 右侧集成 **2×2 迷你额度四环**：左列 Gemini（5h / 周）采用匹配 Gemini 标志的彩色渐变环，右列 Claude（5h / 周）采用 Claude 品牌橙色环。
- **276px 紧凑弹出浮层 & 侧边栏完整面板**
  - 点击左下角卡片弹出紧凑浮层，支持一键刷新、添加账号与切换账号。
  - 左右对称两列同时展示 Gemini 与 Claude 的 **5h / 周** 剩余百分比、进度环与精确重置倒计时。
  - 侧边栏「账号与额度」面板提供按默认 / Gemini 5h / Gemini 周排序、账号别名编辑、代理设置与状态诊断。
- **无重启热切换**
  - 通过本地 Language Server RPC 与 Windows 凭据管理器联动，切换账号无需重启 Antigravity。
  - 切换过程锁定当前稳定状态防 UI 跳变，待切号彻底完成后更新显示；自动过掉切号后弹出的「开始前的最后几项说明...」确认框（不勾选遥测与订阅项）。
- **三种添加账号方式**
  - Google OAuth 浏览器授权登录
  - 一键同步当前 Antigravity 已登录账号
  - 导入 `refresh_token`
- **自动 / 自定义代理支持**：自动读取系统代理与常见代理环境变量，也支持在面板内指定自定义代理。

## 安装方式

### 方式一：PowerShell 一键安装（推荐）

```powershell
irm https://raw.githubusercontent.com/twister690/agy-accounts/main/install.ps1 | iex
```

### 方式二：下载 Release 压缩包

1. 前往 [Releases](https://github.com/twister690/agy-accounts/releases) 下载最新版压缩包（如 `agy-accounts-v1.0.4.zip`）。
2. 解压后将 `agy-accounts` 文件夹放入 `%USERPROFILE%\.gemini\config\plugins\agy-accounts`。
3. 在 Antigravity 插件列表启用 **AGY Accounts**。

### 方式三：Git Clone 安装

```powershell
git clone https://github.com/twister690/agy-accounts.git "$env:USERPROFILE\.gemini\config\plugins\agy-accounts"
```

## 首次启用左下角卡片

1. 安装并启用插件后，打开 Antigravity 右侧边栏 **「账号与额度」** 面板。
2. 点击顶部横幅中的 **「一键开启」**，插件会自动为 Antigravity 快捷方式添加 `--remote-debugging-port=0` 并重启一次。
3. 重启完成后，左下角「设置」上方即可直接显示账号卡片与 4 个迷你额度环，之后切号均无需再重启。

## 隐私与本地存储

- 所有账号配置与刷新令牌仅保存在本机 `%USERPROFILE%\.gemini\config\agy-accounts\vault.json` 与 Windows 凭据管理器（`gemini:antigravity` / `gemini:antigravity-unified`）。
- 请求仅直连 Google OAuth / Cloud Code 接口及本机 Antigravity 进程，无任何第三方服务器中转或遥测上报。

## 目录结构

```text
agy-accounts/
├─ plugin.json                 # 插件清单
├─ install.ps1                 # Windows 一键安装脚本
├─ assets/
│  └─ logo.svg                 # 插件图标
├─ core/
│  ├─ dock_injector.mjs        # CDP 左下角卡片、紧凑浮层与切号确认自动跳过
│  ├─ oauth.mjs                # OAuth 授权与 Gemini / Claude 额度拉取
│  ├─ proxy.mjs                # 系统代理探测与 HTTP 请求封装
│  ├─ switcher.mjs             # 凭据切换、LS 热重载与快捷方式修补
│  ├─ updater.mjs              # 面板内检查更新与安全原子热更新
│  ├─ vault.mjs                # 本地 vault.json 原子读写
│  └─ wincred.ps1              # Windows 凭据管理器读写脚本
├─ sidecars/agy_accounts/
│  ├─ sidecar.json             # Sidecar 声明
│  └─ server.mjs               # 本地 API 服务与文件热重载
└─ ui/
   └─ app.html                 # 右侧边栏「账号与额度」完整管理面板
```

## 更新日志

### v1.0.4 (2026-12-20)
- 修复非当前活跃账号的 Gemini 5h 与周额度一直显示假 `100%`（以及伪重置时间）的问题。
- 配额主查询切换回 `daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`（`cloudcode-pa` 与 `aicode` 作为兜底），并补齐 Antigravity `2.41.2` 所需的 `X-Aicode-Account-Track: consumer` 与 Hub `User-Agent` 请求头，同时兼容 Unified 与 Legacy Token，精准获取 Gemini 4（Neon / Carbon / Helium / Hydrogen）与 Claude 实时配额。

### v1.0.3 (2026-12-17)
- 新增面板内自动/手动检查更新与一键安全热更新功能（侧边栏底部 `检查更新` 按钮 + 顶部更新横幅 + 左下角浮层轻量更新条）。
- 支持通过系统代理 / 自定义代理下载 Release 压缩包，GitHub API 匿名限流时自动降级读取 `raw.githubusercontent.com`；更新前校验包完整性并备份旧文件，失败自动回滚，完成后自动热重载无需重启 Antigravity，且不触碰本地 `vault.json`。

### v1.0.2 (2026-12-16)
- 修复 Antigravity `2.41.1` 新版 Unified OAuth Token 刷新配额报 `#3501`（`You do not have a valid license of this product`）的问题。
- 配额与订阅查询切换至新接口 `aicode.googleapis.com/v1alpha:fetchQuotaStatus` 与 `fetchLicenses`（兼容 `refreshWindowLabel` 字段并保留旧接口兜底），Unified 与 Legacy 账号均可正常刷新。

### v1.0.1 (2026-12-16)
- 适配 Antigravity `2.41.1` 双槽位凭据存储（`gemini:antigravity-unified` + `~/.gemini/antigravity-unified-session` 标记文件）。
- 支持新版 Unified OAuth Client 与旧版 Legacy Client 自动识别与回退刷新，已有老账号无需重新授权即可继续无重启热切换，新授权账号默认走新版 Unified 流程。

### v1.0.0 (2026-12-13)
- 首个正式版本：左下角融合账号卡片（Google 蓝订阅标签 + 2×2 Gemini 彩环 / Claude 橙环）、276px 紧凑浮层、右侧边栏完整管理面板、无重启热切换及切号确认弹窗自动跳过。

## 适用环境

- Windows 10 / 11
- Antigravity 2.0
- Node.js（用于运行插件 Sidecar）

## License

[MIT](LICENSE)
