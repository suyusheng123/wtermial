# WTerm

增强型 Windows 终端：Wails (Go + WebView2) + ConPTY + xterm.js。设计文档见 `C:\Users\saonan\.claude\plans\powershell-cmd-humming-treasure.md`。

当前进度：**M1 可用且流畅的终端** ✅、**M2 Shell 集成** ✅（命令历史、工作目录、退出码、命令标记）、**M3 搜索** ✅（滚动区搜索、历史面板）、**M4 补全** ✅（补全列表、历史预测）、**M5 打磨** ✅（设置文件、主题、分屏、通知）。

## 运行

```bash
go install github.com/wailsapp/wails/v2/cmd/wails@v2.10.1   # 一次性
wails dev                                                    # 开发
```

构建用 `build.cmd`（cmd / 资源管理器 / Git Bash 都能直接运行，内部调用 `build.ps1`）：

```bash
./build.cmd                          # go vet + gofmt 检查，wails build，再构建 build/tools 里的辅助工具
./build.cmd -Clean -Test -SelfTest   # 清空 build/bin、先跑 Go 测试、构建后跑窗口自检（约 2 分钟，会覆盖剪贴板）
```

其他参数：`-NoTools` 不构建辅助工具，`-CopyTo <目录>` 额外复制一份 `wterm.exe`。产物为 `build/bin/wterm.exe` 和 `build/tools/`（`flood.exe`、`tuiedit.exe`、`aisim.mjs`）。`build/bin/wterm.exe` 正在运行时脚本会直接报错退出，因为无法覆盖正在运行的文件。

应用图标由 `build/logo/draw-logo.ps1` 用 GDI+ 逐个尺寸绘制（16–256px，128px 起带 "terminal" 字样）。修改后运行下面的命令重新生成 `build/appicon.png` 与 `build/windows/icon.ico`，再 `wails build`：

```bash
powershell -NoProfile -ExecutionPolicy Bypass -File build/logo/draw-logo.ps1 -OutDir build/logo/out
```

然后把 `build/logo/out/appicon.png` 复制到 `build/`，把 `icon.ico` 复制到 `build/windows/`。

需要 Go 1.25、Node 18+、WebView2（Win10/11 自带）。`go.mod` 固定 `golang.org/x/sys v0.38.0`，更新版本要求 Go 1.26。

## 快捷键

| 键 | 作用 |
|---|---|
| Ctrl+Shift+T | 新建标签（默认 shell） |
| 拖动标签 | 在标签栏中拖动可调整顺序；拖到当前标签的终端区域的左/右/上/下边，会作为分屏窗格并入 |
| 拖动窗格 ⠿ | 分屏窗格右上角的 ⠿：拖到另一个窗格的边上可重新排布；拖到标签栏则成为独立标签 |
| 窗格右上角 × | 关闭该分屏窗格（与 Ctrl+Shift+W 相同） |
| Ctrl+Shift+W | 关闭当前窗格（最后一个窗格时关闭标签） |
| Alt+Shift+= / Alt+Shift+- / Alt+Shift+D | 向右 / 向下 / 自动分屏（新窗格在当前目录打开同一种 shell） |
| Alt+← → ↑ ↓ | 在窗格间移动焦点（仅在已分屏时占用） |
| Ctrl+, | 打开设置窗口（也可点标签栏右侧的 ⚙） |
| Ctrl+Shift+/ | 快捷键说明（也可点标签栏的 ⌨，或在 设置 → 快捷键 查看），可输入文字筛选 |
| Ctrl+Shift+1..9 | 用第 n 个 shell 新建标签 |
| Ctrl+Tab、Ctrl+PgUp/PgDn | 切换标签 |
| Ctrl+Alt+1..9 | 跳到第 n 个标签 |
| Ctrl+C | 有选中时复制，否则发送 ^C |
| Ctrl+Shift+C | 复制 |
| Delete / Backspace / Ctrl+X | 命令行里有选中文字时：删除 / 删除 / 剪切（像记事本一样）；选中后直接输入或粘贴会替换选中部分。输出内容只读，不受影响 |
| 鼠标选中文字 | 弹出小菜单：复制、剪切、删除（选中的是命令行时）、插入到命令行、查找 |
| 鼠标右键 | 菜单：复制、剪切、粘贴、全选、查找、命令历史、清除滚动区、分屏、关闭窗格、快捷键、设置 |
| Ctrl+V / Ctrl+Shift+V | 粘贴（自动 bracketed paste） |
| Shift+Enter | 程序运行中发送 `ESC CR`（Claude Code 换行），空闲提示符下为回车 |
| Ctrl+Shift+↑ / ↓ | 跳到上一条 / 下一条命令 |
| Ctrl+F / Ctrl+Shift+F | 在滚动区中查找（Enter / Shift+Enter 下一个 / 上一个，Alt+C/W/R 大小写/全字/正则）。中文输入法常占用 Ctrl+Shift+F，可用 Ctrl+F 或标签栏的 ⌕；全屏程序（vim、less）中 Ctrl+F 仍归程序 |
| F3 / Shift+F3 | 查找栏打开时：下一个 / 上一个（否则交给 shell，cmd 中是“重复上条命令”） |
| Ctrl+R | 交给 shell（PowerShell / bash 的反向搜索）或正在运行的程序，WTerm 不占用 |
| Ctrl+Shift+H | 任何时候打开历史面板 |
| Ctrl+Shift+O | 本标签的命令列表（跳转、复制某条命令的输出） |
| Tab / ↑ ↓ / Esc | 补全列表打开时：接受 / 选择 / 关闭；列表没打开时原样交给 shell（↑↓ 翻历史命令） |
| → 或 End / Ctrl+→ | 接受灰色历史预测：全部 / 下一个词 |
| Ctrl+Space | 打开补全列表（默认不随输入自动弹出，可在 设置 → 补全 开启） |
| Ctrl+鼠标滚轮 | 放大 / 缩小字号（仅本次运行；右键菜单“重置字号”还原）。Ctrl+= / Ctrl+- 不再缩放，原样交给 shell 和程序 |
| Ctrl+点击链接 | 在浏览器打开 |

## Shell 集成（M2）

启动 shell 时注入集成脚本（`internal/shellinteg/scripts`），不修改用户 profile，且包裹而非替换用户自定义的 prompt（oh-my-posh 等）：

| Shell | 注入方式 | 命令文本 | 退出码 | 工作目录 |
|---|---|---|---|---|
| Windows PowerShell / pwsh | `-NoExit -EncodedCommand`（不受执行策略限制） | ✅ PSReadLine | ✅ | ✅ |
| Git Bash | `--init-file`（先加载 /etc/profile、~/.bash_profile） | ✅ PS0 | ✅ | ✅ |
| cmd | `PROMPT` 环境变量 | ✅ 回车时从屏幕读取 | ❌ cmd 无法提供 | ✅ |
| WSL | 暂无 | — | — | — |

- 标记协议为 OSC 133（A/B/C/D）+ OSC 633（E 命令行、P;Cwd）。携带数据的标记带每会话随机 nonce，程序输出无法伪造历史记录。
- **Win10 ConPTY 会把这些标记提前于周围文本发出**，所以它们只当作事件使用；命令标记的位置在输出稳定后（或用户开始输入时）按光标行确定。
- 非 ASCII 字符在 PowerShell 端以 UTF-8 `\xNN` 传输，避开 PowerShell 5.1 控制台代码页导致的中文变 `?`。
- **历史**：`%LOCALAPPDATA%\WTerm\history.db`（SQLite + FTS5 trigram，支持中文/路径子串搜索），单写协程不阻塞 PTY。以空格开头的命令不记录（同 bash `ignorespace`）。
- **界面**：标签名显示当前目录或正在运行的程序（Claude Code 等程序自设标题优先）；左侧细条 + 滚动条标记每条命令（绿=成功、红=失败、灰=未知）；底部状态栏显示目录、运行中命令及耗时、上条退出码。
- **多行粘贴确认**：在 shell 提示符下粘贴多行会先确认；在 Claude Code 等程序中直接粘贴。

- **UTF-8 控制台**：PowerShell 会话把控制台代码页设为 UTF-8（65001，无 BOM）。否则在代码页 437 等系统上，PSReadLine 2.0 会把输入的中文回显成 `??`。设置环境变量 `WTERM_LEGACY_CODEPAGE=1` 可保留系统代码页。cmd 与 Git Bash 不受影响、未做改动。

## 搜索（M3）

- **滚动区搜索**（`frontend/src/searchBar.ts`，xterm search addon，按需加载）：高亮全部匹配（最多 1000 处）并显示“第 i / 共 n”，滚动条上有标记；支持大小写、全字、正则（无效正则会提示）。切换标签时自动在新标签中重新搜索。
- **历史面板**（`frontend/src/palette.ts`）：
  - *全部历史*：所有标签、所有 shell 的命令（SQLite FTS5，同一命令只显示最近一次）。Enter 替换当前输入，Shift+Enter 直接执行，Ctrl+C 复制，Shift+Del 删除该条。不在提示符时（例如 Claude Code 正在运行）改为复制到剪贴板。
  - *本标签*：当前滚动区里的命令及其退出码。Enter 跳转，Ctrl+C 复制该命令的**输出**，Ctrl+Shift+C 复制命令。
  - 过滤：仅失败（Alt+F）、当前目录（Alt+D）、时间（Alt+T：全部 / 今天 / 7 天）；Tab 切换范围。
  - 替换当前输入时，PowerShell / cmd 发送 Ctrl+End、Ctrl+Home（删除到行尾 / 行首），bash 发送 Ctrl+E、Ctrl+U。不用单独的 Esc：Esc 紧跟文字时可能被 ConPTY 识别成 Alt+键。
- **命令标记自校正**：Win10 ConPTY 在快速滚动时会重绘并丢掉已滚出的行，导致内容相对标记整体上移。每个命令块记住自己的提示符和命令文本，使用前会在附近重新定位，并把左侧标记一起移过去。

## 补全（M4）

只在 shell 提示符下工作；命令运行中（如 Claude Code）、全屏程序、滚动查看历史时自动关闭。

- **补全列表**（`internal/complete`，`frontend/src/completer.ts`）：
  - 命令规格（`internal/complete/specs/*.json`，Fig 规格的简化格式）：git、npm/pnpm、go、docker、claude、winget、pip，以及 cd、code 等接受路径的命令。
  - 动态生成器：git 分支（按最近提交排序）、git 远程、git 改动文件、npm scripts、npm 依赖；5 秒缓存，400ms 超时，不弹控制台窗口。
  - 路径：按 shell 加引号（PowerShell 单引号、cmd 双引号、bash 反斜杠转义）；目录补全后光标停在闭合引号内，可继续补全，随时按 Enter 都是完整命令。
  - 命令名：PATH 中的程序 + 各 shell 内置命令。
  - PowerShell：后台隐藏的 `powershell.exe -NoProfile` 进程跑 `TabExpansion2`（cmdlet、参数、参数值），低优先级，启动时预热，热态 2–3ms。不包含你 profile 或当前会话里定义的函数和变量。
- **历史预测**（灰字）：前缀匹配，按 频次 × 新近度 × 是否同一目录 排序，总是失败的命令降权。输入与预测一致时灰字即时缩短，不等后端。
- **不会错删字符**：补全列表与灰字都记录自己基于哪一行算出；按键尚未回显时，Tab / → 会等到屏幕追上、拿到新结果后再应用。
- 延迟：按键到出现补全 p50 约 2.5ms，最大约 11ms（真实窗口内测得）。

### 命令开始事件

Win10 ConPTY 会把透传标记攒到下一次重绘才发出；不产生输出的命令（Start-Sleep、等待输入的程序）的“开始”标记可能到命令结束才到。因此在提示符下按 Enter 时，后端立刻标记“运行中”，命令文本随后补上；空行或 Ctrl+C 不计入历史，也不改变状态栏。

## 设置、主题、分屏、通知（M5）

**设置文件** `%APPDATA%\WTerm\config.json`（Ctrl+, 或 ▾ 菜单 → 设置… 打开）。保存后约 1 秒内自动生效；写错时保留上一次有效设置并提示错误。缺省的项使用默认值：

```json
{
  "fontFamily": "'Cascadia Mono', Consolas, 'Microsoft YaHei Mono', monospace",
  "fontSize": 14,
  "lineHeight": 1.15,
  "cursorStyle": "bar",
  "cursorBlink": true,
  "theme": "dark",
  "themes": {
    "mine": { "background": "#1e1e2e", "foreground": "#cdd6f4", "red": "#f38ba8", "ui.accent": "#89b4fa" }
  },
  "scrollback": 10000,
  "defaultShell": "powershell",
  "copyOnSelect": false,
  "pasteWarning": true,
  "completion": { "enabled": true, "ghost": true },
  "notifications": { "bell": true, "osc": true, "longCommandSeconds": 10, "flashTaskbar": true }
}
```

- **主题**：内置 `dark`、`light`、`contrast`（高对比）。自定义主题写在 `themes` 里：xterm 颜色键（background、foreground、red、brightBlue……）加可选的界面颜色 `ui.*`（ui.accent、ui.bar、ui.bg……）；没写的颜色按背景亮度取自内置深色或浅色主题。
- `defaultShell` 取 shell id：`powershell`、`pwsh`、`cmd`、`gitbash`、`wsl`；它也决定预热哪个 shell（重启后生效）。
- Ctrl+= / Ctrl+- 的字号缩放只在本次运行有效，不写回设置文件。

**分屏**：每个标签是一棵窗格树。新窗格使用当前窗格的 shell，并在其当前目录启动；拖动分隔条调整大小；所有窗格同时可见、共享 WebGL 池；标签名后显示窗格数，例如 `terminal (2)`。进程以 0 退出时只关闭它所在的窗格。

**通知**（为 Claude Code 等长时间运行的程序设计）：
- 程序发送 OSC 9（`ESC ] 9 ; 消息 BEL`，Claude Code 的 iterm2 通知方式）或 OSC 777 `notify`：
- 终端响铃 BEL（Claude Code 的 terminal_bell 方式）；
- 运行超过 `longCommandSeconds` 秒的命令结束。

当你没在看该窗格时：标签上出现橙点；WTerm 在前台（只是在别的标签）时，窗口内右下角弹出可点击的提示；**WTerm 不在前台或最小化时，弹出 Windows 系统通知**（屏幕右下角，显示 WTerm 名称和图标，并保留在通知中心），点击会把 WTerm 带到前台并切到对应窗格，同时任务栏按钮闪烁。同一窗格 8 秒内最多一条系统通知。正在看的窗格不会打扰。设置 → 通知 →“Windows 系统通知”可关闭。

系统通知直接调用 Windows 的 WinRT 通知接口（[go-toast](https://git.sr.ht/~jackmordaunt/go-toast) 的 wintoast 包，MIT/Unlicense，不经过 PowerShell）。为了让通知显示 WTerm 的名称和图标，首次启动会在 `HKCU\Software\Classes\AppUserModelId\WTerm` 写入显示名称、图标路径（`%LOCALAPPDATA%\WTerm\wterm.png`）和点击回调；不写入任何全局或管理员级别的注册表项。WTerm 关闭后再点击旧通知不会重新启动它。
- **进度**：OSC 9;4（ConEmu / Windows Terminal 约定，winget 等工具使用）在标签下方显示进度条：普通 / 错误 / 忙碌 / 暂停。

**Claude Code 默认不发终端通知**（它只在识别出的终端里自动开启）。在 Claude Code 中输入 `/config`，把通知方式（Notifications）设为 Terminal Bell 或 iTerm2，它等待输入或完成回答时才会触发上述提醒。Claude Code 本身一直在运行，不会触发“长命令结束”。设置 → 通知 里有“发送测试通知”按钮，可直接检查 Windows 通知是否被系统设置或专注助手拦截。

## 流畅度设计（M1）

- **单条二进制 WebSocket** 承载所有会话 I/O（`internal/transport`），Wails 绑定只做低频控制。每个前端实例有自己的 client id，只收到自己会话的帧。
- **自适应合批**（`internal/session`）：空闲后的首个输出块立即发送，持续输出时可见标签 8ms 合批、后台 50ms。
- **背压**：前端解析完才 ack；可见会话 1MB / 后台 128KB 窗口，超出即暂停读 ConPTY。
- **后台解析限流**（`frontend/src/bgWriter.ts`）：隐藏标签的输出 16KB 一块串行解析，避免长任务阻塞可见标签的输入回显。
- **后台进程降优先级**：隐藏标签的 conhost、shell 及其所有子进程（claude、node……）设为 BELOW_NORMAL，切回恢复。
- **WebGL 池**（8 个上下文，LRU）；切到冷标签先用 DOM 渲染出首帧，空闲时再升级 WebGL。
- **预热 shell**：后台常驻一个默认 shell，新标签直接接管。

## 日志

日志都在数据目录 `%LOCALAPPDATA%\WTerm` 下（设置 → 高级 里可以直接打开）：

- `log\wterm.log`：运行日志，分 `INFO` / `WARN` / `ERROR` 三级（设置项 `logLevel`，默认 `info`），记录启动、会话启停、连接、功能降级、Wails/WebView2 消息和前端未捕获的错误。按天或每满 10 MB 轮转，轮转出的文件 gzip 压缩到 `log\archive\`，保留最近 50 份、30 天、合计 200 MB 以内。同时开多个 WTerm 时，后启动的写 `wterm.<pid>.log`，退出后由下一次清理归档。
- `panic\panic-<时间>-<pid>.log`：崩溃报告。用 `debug.SetCrashOutput` 捕获任意 goroutine 中未恢复的 panic 和 fatal error（如 concurrent map writes），包含版本、系统版本和所有 goroutine 的调用栈。运行中写在 `panic\running-*.tmp`，正常退出时删除；下次启动时把有崩溃内容的整理成 `panic-*.log`（并提示一次），只有头部的（进程被强制结束）直接删除。保留最近 50 份、180 天。

## 测试

```bash
go test ./internal/...    # 解析器、历史库、真实 PowerShell / cmd / Git Bash 端到端
```

真实窗口中的自检（输入命令、检查状态栏/标签/命令标记/粘贴确认/历史）：

```bash
cd build/bin
WTERM_DATA_DIR=/tmp/wterm-test WTERM_STRESS='{"selftest":true}' WTERM_STRESS_OUT=selftest.json ./wterm.exe
```

`WTERM_DATA_DIR` 指向临时目录，避免写入 WTerm 自己的历史；自检/压测模式下启动的 shell 还会自动设置 `WTERM_NO_SHELL_HISTORY=1`，不写入 PSReadLine / bash 的历史文件。自检共 82 项，覆盖 M2–M5（M5 部分会通过 `WriteConfigForTest` 改写测试目录里的设置文件，以验证真实的文件监视路径；该接口只在自检模式且设置了 `WTERM_DATA_DIR` 时可用）；其中复制输出那一项会覆盖系统剪贴板，并会在 `%TEMP%` 下创建 `wterm-cpl-test\sub dir` 目录。

## 压测

```bash
cd build/bin
WTERM_STRESS='{"total":30,"flood":5,"seconds":5,"shell":"cmd"}' WTERM_STRESS_OUT=stress.json ./wterm.exe
```

真实窗口里开 30 个会话、5 个用 `flood.exe` 持续刷彩色输出（模拟 Claude Code 流式输出，`"rainbow":true` 测上千种颜色的最坏情况），结果写入 JSON 后自动退出。开发者工具里也可以 `await __wterm.stress()`。

本机（4 核，Win10 19045，内置新版 ConPTY）最近一次结果：

| 指标 | 结果 | 预算 |
|---|---|---|
| 无负载按键回显 | p50 0.9ms | — |
| 5 个后台刷屏时可见标签回显 | p50 0.7ms / p95 8.2ms | 额外 < 5ms |
| 可见标签帧率（后台刷屏 / 自身刷屏） | 62 / 64 fps | 60 |
| 可见刷屏标签吞吐 | 9.4 MB/s（Win10 自带 ConPTY 时 0.55 MB/s） | — |
| 切换标签（同步耗时，冷 / 热） | 4.6 / 2.3ms | < 16ms |
| 新标签出提示符（预热 PowerShell） | 19–24ms | < 300ms |
| 空闲会话的终端内存开销 | 11.1MB / 个 | < 15MB |

后台标签刻意限速（M1 的后台解析限流 + 128KB 流控窗口），合计约 2.3 MB/s，以保证正在看的标签流畅。

## 内置新版 ConPTY

Windows 10 自带的 ConPTY 是 2019 年的版本：每会话约 1MB/s，透传标记会攒到下一次重绘才发出，滚动时会重绘丢行。WTerm 内置了 Microsoft 发布的 `Microsoft.Windows.Console.ConPTY` 1.25.261109001（`conpty.dll` + `OpenConsole.exe`，来自 Windows Terminal 源码，MIT 许可；来源、哈希和许可见 `third_party/conpty/NOTICE.md`）。

- 两个文件嵌入在 `wterm.exe` 中；启动时写到 `%LOCALAPPDATA%\WTerm\conpty\<版本>\`，加载前逐个核对 SHA256，不一致就重写；任何一步失败都回退到 Windows 自带的 ConPTY。
- 设置里 `"conpty": "system"` 改用 Windows 自带版本（重启生效）。▾ 菜单底部显示当前使用的是哪个。
- 使用内置版本时，前端告诉 xterm.js 这是新版 ConPTY（build ≥ 21376），从而启用调整大小时的重排、关闭针对旧 ConPTY 的换行猜测。

同一台机器上的对比（`WTERM_COMPARE=1 go test ./internal/session -run TestCompareBackends -v`）：

| | Windows 10 自带 | 内置新版 |
|---|---|---|
| 单会话吞吐 | 0.93 MB/s | 20.1 MB/s |
| 静默命令的“开始”标记延迟（最大） | 661ms | 73ms |
| 回显 p50 / p95 | 1.05 / 11.4ms | 1.0 / 8.1ms |

整套会话测试可用 `WTERM_TEST_CONPTY=bundled go test ./internal/session` 在内置版本上运行。M2–M4 里针对旧 ConPTY 的补偿（按 Enter 即标记命令开始、命令标记自校正）保留，用于 `"conpty": "system"` 的情况。
