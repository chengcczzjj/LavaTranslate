# LavaTranslate 开发文档

> 面向用户的说明见仓库首页的 [README](../README.md) / [中文 README](../README.zh-CN.md)。

按下快捷键，框选屏幕上任意区域：本地 OCR 找出每一行文字的位置，大模型看着截图纠错、合并段落并翻译，译文按**原来的位置、字号、颜色、粗细、对齐方式**直接覆盖在原文上。

看懂对方的消息后，可以直接用自己的语言写回复：**回复助手**会参照屏幕上的对话语气实时译成对方的语言，并附上回译让你确认意思，`Enter` 复制即可去发送。

## 使用

| 操作 | 说明 |
| --- | --- |
| `Win + Space`（Windows，可改）/ `Option + Space`（Mac） | 进入截图模式 |
| 拖动 / 单击 | 框选区域 / 选中鼠标下的窗口 |
| 拖动选区、拖动手柄 | 移动、调整选区，松开后自动重新翻译 |
| `Space`（按住） | 遮罩透明、鼠标穿透，可以操作下面的软件；松开后重新截图（抓图前彻底隐藏遮罩并做翻页/平滑滚动像素落稳重采样 `sameRegionRgba`），选区里画面变了就重译同一块。Windows 由独立键盘线程跟踪空格，按住期间拦截重复事件并在按 `PageUp` / `PageDown` / 方向键翻页时自动续期；主进程与界面必须持续续期，异常时自动放行。Mac 保留原有全局按键状态读取 |
| `Alt`（按住，有选区） | 显示原文、暂停翻译：请求照常进行，渲染进程把翻译事件攒着，松开后按顺序补上 |
| `Tab` | 切换「原位覆盖 / 并排对照」 |
| 单击某段译文 | 复制这一段 |
| `Ctrl C` / `Alt C` | 复制全部译文 / 原文 |
| `Ctrl Shift C` / `Ctrl S` | 复制 / 保存翻译后的截图 |
| `F4`（Mac 为 `⌘ L`） | 把选区固定下来，实时翻译里面的字幕（见[实时字幕翻译](#实时字幕翻译210-起)） |
| `F3` | 钉在桌面（可拖动、滚轮缩放；双击收起为 56×56 DIP 缩略方块，再次双击恢复收起前的尺寸；右键 / Esc 关闭）。收起后仍可拖动，展开时靠近屏幕边缘会移回可见区域。主进程把钉图从选区飞到这块屏幕工作区的左上角，按「没被拖走的钉图占着的位置」依次往右下错开 32px；飞行中置顶，落位后 `setAlwaysOnTop(false)` 停在普通窗口的最上面（钉图工具条可改成始终置顶） |
| `Alt F3`（或按着 Alt / 开着看原文时点钉图按钮） | 钉原图：`PinPayload.original`，不带译文层，复制按钮复制识别出的原文 |
| 双击选区 / 并排面板 | 按当前看到的样子复制成图片并退出（还没有译文、正在看原文时复制原图） |
| `Alt` + 双击 | 复制原图并退出（直接从截图数据裁，物理像素） |
| `Enter` | 复制译文并退出 |
| `R` | 打开 / 聚焦回复框 |
| 右键 / `Esc` | 同步立即隐藏全部显示器遮罩并退出（无淡出阻塞，保持鼠标穿透与非置顶，带 Win32 原生隐藏兜底，先藏非焦点屏再交还前台焦点） |

Windows 的 `Win + Space` 由独立线程上的低级键盘钩子处理（`win-space.ts` / `win-space-worker.ts`），因为系统保留键不能用 `globalShortcut.register` 注册。仅拦截该组合，长按不重复触发；录制时转交设置页，改用其他快捷键或退出后恢复系统输入语言切换。旧默认 `Alt + Q` 在加载配置时迁移，其他自定义快捷键保留。

1.4.8 起，普通自定义快捷键后台不安装低级键盘钩子；独立线程通过 Win32 定时器检查主进程与截图界面的 1.5 秒租期，截图启动阶段最多 3 秒。界面每 250ms 续期；多屏必须都正常响应。1.5.2 起空格捕获状态切换改为 `SharedArrayBuffer` 原子写入零跨线程往返。关闭截图、打开设置、渲染失败、锁屏、休眠会清理状态；Win + 空格用未分配的 VK_E8 屏蔽开始菜单，不再模拟 Ctrl。OCR 改为按需初始化并在闲置时自动卸载。

`npm run build` 后可在 Windows 运行 `npm run check:win-hotkey`：使用独立数据目录和无窗口进程，短暂模拟 Win + 空格，验证长按、连按、录制、释放按键、不误开开始菜单与退出清理。

工具条上可以切换目标语言（会记住）、显示方式、回复、重新翻译、打开设置。

语言按钮只显示目标语言；紧随其后的勾选框悬停提示「自动翻译」，与设置页的「识别后自动翻译」共用并保存同一设置。切换后当前选区立即重新处理（复用已识别文字）；关闭时只识别，仍可手动点击翻译。设置页和各屏工具条会同步勾选状态。

主要操作按「翻译 → 对话 → 对照」排列。对照是独立切换按钮，开启高亮，再点恢复原位覆盖；按住 Alt 看原文。关闭按钮左侧的问号悬停显示快捷操作列表，屏幕空间不足时可移入列表滚动查看。

`npm run build` 后运行 `npm run check:pin`，用隐藏 Electron 窗口和模拟翻译验证 Alt 钉原图、双击收起/还原、缩放尺寸保留、边缘展开和右键关闭；无需翻译服务。截图输出到 `.scratch/pin-check/`。

### 回复助手与独立输入翻译悬浮窗

- 模型判断截图是聊天、私信、评论或邮件时，翻译完成后自动在工具条旁弹出回复框（设置 → 翻译 里可关闭；任何时候按 `R` 都能打开）；
- 用自己的语言输入，停顿片刻就开始流式翻译；语气可选「跟随语境 / 正式 / 随意」；
- **独立紧凑悬浮窗（`quick.html` / `src/renderer/src/quick/QuickApp.tsx`，1.4.13–1.4.15）**：连按两次截图快捷键（或从托盘打开）时，保留 `400ms` 双击间隔并对单按遮罩 `show()` 延后 `260ms` 消除闪烁；打开独立悬浮窗仅贴合卡片与极小投影留白、无全屏遮罩、点击框外保持 `'floating'` 悬浮置顶且不吞空格；展开语言菜单时按需扩窗并保持卡片坐标不变，支持跨显示器 `16ms` 拖动与工作区自动钳制。
- 目标语言菜单：「自动」+ 全部语言（包括自己的语言）。「自己的语言」取界面语言（`i18n.lang`，默认跟随系统），**不取截图翻译的目标语言**——那个可能被临时改成外语。
  回复的「自动」= 截图识别出的对方语言，对方就是自己的语言时用常用外语（上次译成的外语，没有就英语）；手动选的语言这张截图内有效（`pick` ref，换截图回到自动）。
  输入翻译（连按两次快捷键）的「自动」= 自己的语言 ⇄ 常用外语互译（`ReplyStartMsg.both`，方向交给模型判断）；手动选的语言存在 `localStorage['lens.quick.to']`，一直有效；
- 译文下方附**回译**（再翻回你的语言），不懂对方语言也能确认意思没走样；
- `Enter` 复制并关闭（还没翻完会等翻完再复制）、`Ctrl Enter` 只复制、`Shift Enter` 换行、单击译文复制；`↑ / ↓` 翻看发过的回复；
- 输入框为空时，`Space` / `Enter` / `Tab` 等截图快捷键照常可用；有内容时 `Esc` 先收起回复框（保留草稿），空白时直接退出。

## 翻译服务

服务商目录在 `src/shared/providers.ts`：每家的接口地址、获取 Key 的网页与步骤、推荐模型、优先用哪种接口（Responses / Chat Completions），
以及在 Chat Completions 里关掉「思考」的参数（DeepSeek / 智谱 / 豆包：`thinking: {type: "disabled"}`，通义：`enable_thinking: false`；
其余用 `reasoning_effort` 从 none 逐档尝试）。设置按服务商分别保存 `providers[id] = { key, baseUrl, model }`，Key 用 safeStorage 加密
（密文绑定数据目录的 Local State，不能跨目录复制）；旧版的 `engine / openaiKey / apiKey` 在 `settings.load()` 里自动转换。

- 全部走 `openai` SDK（Claude 用 Anthropic 的 OpenAI 兼容接口 `https://api.anthropic.com/v1`，模型列表用原生 `/v1/models`）：先用 Responses API，服务商没有该接口（404）时改用 Chat Completions 并记住；
  模型不能看图时只发 OCR 文本；Key 无效（401，Gemini 是 400）统一提示「API Key 无效」。
- Gemini 的模型列表用原生接口 `/v1beta/models` 获取（OpenAI 兼容接口未必提供）。
- 价格来自 [models.dev](https://models.dev)，3 天刷新一次，离线时用安装包内置的快照。
- 不提供「Claude 账号」登录：Anthropic 不允许第三方软件使用 claude.ai 登录或订阅额度（见 Agent SDK 文档）。
- **识别 Key**（`credentials.ts` 的 `detectProvider`）：先按格式（`providers.ts` 里各家的 `keyPattern`），sk- 开头格式相同的几家并发请求 `/models`，通过的就是；都不行界面上让用户选。
- **ChatGPT 登录**（`src/main/chatgpt.ts`）：OpenAI 给开源软件的「使用 ChatGPT 会员额度」——动态注册（首次 `client_id=dynamic_agent_client`，回调带回 `oaiapp_…`）、PKCE、本机回调 `http://127.0.0.1:<端口>/callback`、每台设备固定的 `ext_agent_host_id`（`settings.installId`）；
  ID Token 用 `https://auth.openai.com/.well-known/jwks.json` 校验签名、iss、aud、exp、nonce，并要求授予 `chatgpt.tokens.use.direct`；令牌加密存在 `providers.chatgpt.key`，调用前快过期就刷新；
  请求必须 `store:false`、`stream:true`，不能带 `max_output_tokens` 等参数（见 preview limitations）。
- **思考对排版的影响**：同一批真实网页开 / 关思考对比，分块、语言、是否对话一致；关思考后模型常把照抄的原文漏标 keep，现由 `BlockParser` 在译文与原文相同时自动保留原图。

## Windows 运行库与启动诊断

- `electron-builder` 的 `afterPack` 钩子（`scripts/windows-runtime.cjs`）把 VC++ x64 DLL 放到 `LavaTranslate.exe` 及 ONNX Runtime 原生模块目录。Node 加载 `.node` 时使用不同的 DLL 搜索路径，仅放在 EXE 旁不够。NSIS 安装、解包版和应用内更新都包含这些文件；用户不需要另行安装运行库，也不增加管理员权限要求。
- 微软官方下载地址、版本和 EXE / DLL 的 SHA-256 固定在 `build/windows-runtime.json`。首次 Windows 打包自动下载并提取，既不运行运行库安装程序，也不读取本机 System32 的 DLL。缺失、损坏或架构不匹配会阻止打包。
- 可提前运行 `npm run runtime:win`。离线机器可设置 `LAVA_VC_REDIST_EXE` 指向同一版本的微软安装包，再运行该命令；校验值必须一致。缓存位于 `build/windows-runtime/`，不提交 Git。升级原生依赖时应同时检查并更新运行库版本、校验值和回归验证；应用自带运行库通过新版应用更新。
- `bootstrap.ts` 在加载原生模块之前注册日志，并捕获同步导入失败和异步启动失败。失败时弹窗显示原因和日志路径，再以非零状态退出。日志默认写到 `%APPDATA%\LavaTranslate\error.log`；目录不可写时回退到 `%TEMP%\LavaTranslate-error.log`。Windows 的页面加载、预加载和渲染进程错误也会记录。
- `npm run check:win-compat` 验证缺 DLL、异步启动失败、日志回退和打包校验；`npm run check:platform` 验证已有跨平台行为。仍需在干净的 Windows 10 x64 机器上做安装、首次启动和截图 OCR 验证；开发机加载成功不能代替该验证。
- 打包后运行 `npm run check:win-package -- dist/win-unpacked`：用产物自己的 Electron 加载三个原生模块，检查实际加载的 VC++ DLL 路径，并运行检测、识别模型的 CPU 推理。此检查可发现“开发机有运行库所以误以为安装包完整”的情况。
- 数字签名独立配置；捆绑运行库不能消除 SmartScreen 的未知发布者提示。

微软参考：[本地部署运行库](https://learn.microsoft.com/en-us/cpp/windows/deployment-in-visual-cpp)、[可再发行文件说明](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files)。

## 自动更新

Mac 1.4.9 起启用检查与 ZIP 自动下载。默认 ad-hoc 构建的 `autoInstallOnAppQuit` 为 false，下载后用 Finder 手动替换；Developer ID 签名/公证入口可开启原生自动安装。Mac 使用 GenericProvider 读取 GitHub 最新发行版中的 `latest-mac.yml`，允许清单中的绝对下载地址指向原来的 Release。发布脚本在只发 Windows 时保留已有 Mac 清单，并固定这些地址，避免下次更新找不到安装包；Windows 继续使用 GitHubProvider。`node --test scripts/updater.test.mjs scripts/retain-platform-update.test.mjs` 验证更新状态以及实际更新库对跨平台清单的解析。

安装版每 4 小时检查一次 GitHub Releases（`chengcczzjj/LavaTranslate`），在后台按块差量下载，下载完成后托盘与设置里出现「重启并更新」，不点也会在下次退出时安装。
发布新版本：桌面 CI 提供 `.github/workflows/win-build.yml`（Windows x64）、`.github/workflows/mac-build.yml`（Mac arm64）与可复用的 `.github/workflows/publish-release.yml`（校验 Windows/Mac SHA-256 与清单、保留安卓 `latest-android.json` 并发布 Release）；本地也可使用 `npm run release -- patch|minor|major|current`（需要 `gh auth login`），发布说明取 `docs/releases/v<版本>.md`。图标：`python scripts/make-icons.py` 一次生成桌面（exe、托盘、设置页）与安卓（自适应图标、单色图标、通知栏图标）的全部图标，图形定义在 `scripts/icons/lava.py`（黑底上一滴朱红到琥珀的发光熔岩，≤32px 用去掉文字的简化版），用 Electron 渲染 SVG。

改名说明：旧名「Lens 截图翻译」的配置会在首次启动时从 `%APPDATA%\Lens 截图翻译` 迁移到 `%APPDATA%\LavaTranslate`。

## 实现

```
快捷键 ──► 截屏 (node-screenshots, DXGI, ~80ms 双屏)
         └► 每个显示器一个预创建的遮罩窗口（无后台节流），透明度 0 → 画好帧 → 1
              └► 所有遮罩完成首帧显示后，再异步并发预热 OCR / llama-server / 云端连接（1.5.2）
框选 ──► PP-OCRv6 检测 + 识别（onnxruntime + DirectML GPU / CPU，闲置自动卸载）
         ├► 云端：模型（截图 + 每行坐标与 OCR 文字）流式返回 JSON：纠错、分段、语言识别、是否对话、翻译
         └► 本地：几何聚合成段 + llama-server (Hy-MT3-1.8B) 经 node:http TCP_NODELAY 流式输出 ⟦序号⟧ 段落
              └► 统一走整段背景淡入 + blur(6px) → blur(0px) 高斯模糊渐显管线（1.5.3）
```

**冷启动与内存控制（1.4.12 / 1.5.2）**

- `openai`、`electron-updater`、`koffi`、`node-screenshots`、`eld/small` 与 `opencc-js` 均按需懒加载，不阻塞主进程启动与首次快捷键弹窗；
- 隐藏遮罩不常驻整屏 RGBA 像素缓冲（仅按住空格穿透前保留选区小图），OCR 会话与本地 `llama-server` 分别在闲置后自动卸载释放内存/显存；
- OCR 的加载与推理都在独立线程（`ocr-worker.ts`，主进程经 `ocr-client.ts` 调用）：`onnxruntime-node` 的建会话和推理虽然返回 Promise，实际会同步占住调用线程，放在主进程会让遮罩、鼠标和框选一起卡住。不要在主进程直接使用 `ocr.ts`。模型没加载好时框选照常响应，加载好后只识别最后一次选区；退出时等当前一次原生调用结束，避免线程被强行终止而崩溃；
- Mac 的 OCR 关闭 ORT 内存池（`enableCpuMemArena: false`）：5 张真实截图连续识别后，进程占用由约 1170 MB 降到约 140 MB，识别结果一致，每次识别多约 2% 指令数（M2 实测）；Windows 的 CPU 后备路径未实测，仍开启；
- 模型能力缓存持久化减少重复探测请求。

**排版还原**（`src/renderer/src/lib/colors.ts`、`fit.ts`、`layout.ts`、`components/TranslationLayer.tsx`）

- 每行原文是一个"槽位"，多行译文按顺序流入这些槽位：绕图排列的段落、首行缩进、居中段落都保持原形状；
- OCR 记录每个字符的横坐标（CTC 时间步），补丁只盖住文字本身——被认成字符的图标（▲ ☆ &lt;&gt;）、没被识别的图标、列表序号都保留可见；
- 字号由笔画实际高度 + 文本里有无上伸/下伸字母推算（比 OCR 框高可靠得多）；
- 文字色逐通道取极值分位数，抵消 ClearType 次像素彩边；行内夹彩色链接时分段取色、以正文为准；
- 粗细用"每个笔画像素横纵连续段较短者"的中位数，方块字横笔不会被误判为粗体；
- 扫描两侧空白：译文更长时先占用空白再缩小字号；两侧空白相等判为居中、右侧贴边判为右对齐；
- 所有补丁画在下层、所有文字画在上层，相邻行的补丁不会遮住文字。
- 整条行高内的所有 OCR 框（包括保留原文、尚未翻译的小字）都参与避让，防止大标题的空白探针漏过旁边的小字；已排好的译文也会占位。
- 字号缩小后的换行限制在原栏和可用高度内，背景补丁裁去邻居范围。取消无限向下换行、无限横向展开以及覆盖图标的兜底。
- 最小字号仍放不下时显示省略号；完整译文保持不变，桌面悬停省略的块可查看，单击复制、并排对照和全部复制仍使用完整译文。极窄且连省略号也放不下的区域保留原图。

`npm run check:layout` 使用隐藏 Electron 窗口、实际 Canvas 字体测量和共享 React 组件运行回归，无需翻译服务或 API Key。
覆盖大标题与小字并排、两列、密集段落、居中/右对齐、OCR 框交叠、长网址、图标和竖排，测试 1 / 1.25 / 1.5 / 2 / 3 倍坐标缩放；
检查译文/补丁不覆盖邻居、译文不越出截图、流式到达不挪动已有块、窄行不会硬塞超宽字符。
目视复查图输出到 `.scratch/layout-check/regression.png`。测试数据随 `scripts/layout.test.tsx` 提交，Windows / Mac / 安卓 WebView 使用同一套排版逻辑；Mac 字体和安卓实机仍须在对应设备复查。

排版回归测试（测试素材在本地 `.scratch/`，未纳入仓库）：`.scratch/pages` 里是真实网页截图，`.scratch/fixtures/*.jsonl` 是按提示词写的模型输出，
`LENS_REVIEW=1 LENS_AUTOTEST_ROOT=. npx electron .` 回放并截图，`python .scratch/compare.py` 生成原图/译图对照。

- **OCR**：PaddleOCR PP-OCRv6 small（50 种语言）。识别模型的输出在图里追加了 `ArgMax`（`scripts/patch-rec.py`），GPU 直接给出逐帧最佳字符，避免回传 N×T×18710 的概率矩阵。OCR 认不出的文字（如韩文）保留位置，由能看图的模型补全。
- **网络**：云端模型请求走 Electron `net.fetch`（系统代理、HTTP/2），本地 `llama-server` 走直连 `node:http` `TCP_NODELAY` 回环客户端。
- 界面：Electron + React + Motion；Windows 11 Mica 设置窗口，跟随系统深浅色。

## 开发

打包配置中的 `win.files` / `mac.files` 必须保留正向条目 `package.json`。electron-builder 会将根级 `files` 规范化为独立 FileSet；
平台级如果只有排除项，会额外建立一个默认包含 `**/*` 的匹配器，把 `.scratch`、源码和旧安装包也带入应用。
`npm run check:platform` 使用规范化后的实际匹配器检查这条边界；打包后仍应核对 `app.asar` 的文件范围。

```bash
npm install
npm run models   # 下载 PP-OCRv6 模型（resources/models）与内置 llama-server 引擎（resources/llama）；支持 --ocr-only / --llama-only
npm run dev      # 开发模式
npm run dist     # 打包 NSIS 安装程序到 dist/
```

自测（离屏渲染，不打扰屏幕，使用独立的数据目录）：`LENS_AUTOTEST=1 LENS_MOCK=1 npx electron .`，截图输出到 `.scratch/shots/`；
包括聊天截图 + 回复框、按住空格回来后保留 / 重译选区、模型价格列表（本地假服务）、设置各页。
`LENS_AUTOTEST=keys LENS_MOCK=1 npx electron .` 只测框选后按住 Alt（看原文、暂停后补上译文）和双击 / Alt+双击复制图片，
剪贴板里的图存成 `.scratch/shots/keys-*.png`。离屏渲染按 1 倍缩放截图，所以「复制译文图片」比原图小，真窗口是物理像素。

按住空格穿透（真窗口，屏幕会闪几秒）：`LENS_PASSTEST=1 npx electron .`——模拟按下空格、另开一个窗口抢焦点、松开空格，
逐步打印遮罩的透明度、是否穿透、焦点是否抢回、空格有没有临时注册 / 释放。

真实引擎（独立数据目录，Key 不写盘）：
- 某家服务：`LENS_ENGINE_TEST=1 LENS_PROVIDER=<服务商> LENS_PROVIDER_KEY=<Key> LENS_OPENAI_MODEL=<模型> npx electron .`
- 本机 Codex / CC Switch 的中转：`LENS_ENGINE_TEST=1 LENS_OPENAI_SOURCE=ccs:<供应商名> LENS_OPENAI_MODEL=<模型> npx electron .`
- 可加 `LENS_ENGINE_IMAGE=chat.png`（换测试图）、`LENS_REPLY_TEST="要回复的话"`（同时测回复助手，`LENS_REPLY_TO=<语言>` 改目标、`LENS_REPLY_BOTH=1` 测输入翻译的自动互译）、
  `LENS_OPENAI_EFFORT=default`（不关思考，对照用）、`LENS_OPENAI_FAKE=1`（本地假服务，检查接口回退）。
- 旧格式设置迁移：`LENS_AUTOTEST=1 LENS_MOCK=1 LENS_AUTOTEST_SEED=<旧 settings.json> npx electron .`
- 识别 Key：`LENS_DETECT_TEST=<Key1,Key2…> npx electron .`（只打印识别结果，不打印 Key）
- ChatGPT 登录刷新与设置保存：`LENS_SIGNIN_TEST=1 npx electron .`（令牌接口在应用内换成假响应，不需要真账号；
  检查并发刷新只发一次、临时故障与登录失效的区分、刷新期间重新登录、设置文件原子写入与损坏另存）

## macOS 版（Apple Silicon）

macOS / Apple Silicon 的适配状态、源码转移和本机打包方式另见 [MACOS.md](MACOS.md)。

## 安卓版

与桌面版在同一个仓库：翻译引擎、提示词、流式解析、服务商目录、排版还原、回复助手两端共用，安卓只写系统相关的部分。

```
src/core/        两端共用、与平台无关：translator（提示词、JSONL 解析、接口回退）、detect（识别 Key）、prices、lang
                 网络由宿主注入（platform.ts）：桌面用 Electron net.fetch，安卓用原生 OkHttp 代发
src/mobile/      手机版网页：overlay.html（译文层、菜单、回复框）、settings.html（首页与设置），vite.mobile.config.ts 构建到 out/mobile
android/         Kotlin 原生壳（Gradle）：
  ConsentActivity  唯一的开启入口（透明页）：悬浮窗权限 → 系统录屏授权 → 交给 FloatService；应用里的「打开悬浮球」、悬浮球、
                   通知、下拉快捷开关都走这里
  FloatService     前台服务：持有录屏授权和悬浮翻译，管通知、暂停、自动退出
  LiveHost         悬浮翻译的状态机：点悬浮球（或自动等画面停下）→ 截屏、识别、翻译 → 盖上译文 → 手指一碰让开
  capture/ProjectionCapturer
                   录屏会话：截一帧（capture），或盯着屏幕给出稀疏采样（watch / Sample）判断画面在动还是停下了
  BubbleView, HintChip
                   原生悬浮球（状态、进度环、角标）和它旁边的小气泡（操作引导、报错）
  OverlayHost      译文层：全屏悬浮窗 + WebView。透明且不接触摸（等网页画好）、穿透（译文）、可交互（菜单、回复框）之间只改窗口参数
  SettingsActivity 应用界面（网页 settings.html）；桌面图标的组件名仍是 .MainActivity（别名）
  TranslateTileService / QuickReplyTileService
                   下拉快捷开关「翻译屏幕」「快捷回复」
  ocr/PaddleOcr    ocr.ts 的逐行移植（同一套 PP-OCRv6 模型，ONNX Runtime CPU 后端）
  web/Bridge       原生 ↔ 网页消息通道（WebMessageListener）；截图像素走 /frame/<id> 直接取，不走消息
  web/NetBridge    网页的模型请求由 OkHttp 代发并流式回传（WebView 里直接请求会被跨域拦截）
```

- **只有一种开启方式**：系统录屏授权。以前还有无障碍模式（到 1.5.x 源码为止），两套入口、两套界面让人搞不清怎么用，已整个去掉。
  Android 14 起每个录屏会话都要用户同意一次；Android 15 QPR1 起锁屏会结束会话，解锁后悬浮球变灰，点一下重新授权
  （解锁广播 `USER_PRESENT` 由系统界面发出，接收要 `RECEIVER_EXPORTED`）。
  授权期间状态栏的共享计时每秒刷新一次，屏幕降不到最低刷新率，所以暂停 5 分钟后主动结束会话。
- **手动与自动**（`LiveHost`，设置 `autoTranslate`，默认关）：每次都重新截屏、识别、翻译，不留历史译文。
  - 手动：打开后只出现悬浮球。点一下翻译这一屏；碰屏幕或再点一下，译文收起，不会自己重新翻译。下拉快捷开关、通知、变灰的悬浮球授权后直接翻译眼前这一屏。
  - 自动（长按菜单或首页的「自动翻译」）：手指一碰译文让开，停稳后重新翻译；点悬浮球暂停、继续。悬浮球外面多一道细圈。
  - 手指碰了屏幕：悬浮球窗口带 `FLAG_WATCH_OUTSIDE_TOUCH`，别处按下时收到一次 `ACTION_OUTSIDE`（只有按下那一下，没有坐标），
    译文立刻让开。译文窗口是穿透的，所以同一下就在滑动、点按下面的应用。
  - 停稳了：`ProjectionCapturer.watch` 只在画面有变化时给出采样，连续 `QUIET_MS` 没有明显变化就算停，并且离上次触摸至少 `TOUCH_MS`；
    视频、动画一直不停时最多等 `ENDLESS_MS`。
  - 译文出来以后页面才变（网页刚加载完、按着又拖了一下）：触摸后 `FOLLOW_MS` 内继续盯着译文以外的地方，变了就重来，每次触摸至多 `MAX_REDO` 次；
    手动时译文已经显示了就只收起。整页蒙了一层（见下）以后，网页用 `veil` 消息告诉原生蒙了多少，比较时按蒙上以后的颜色算，蒙的过程中不比较。
  - 输入法开着（在别的应用里打字）不翻译，收起后继续；自己的设置页开着时也不翻译。
  - 整屏都已经是目标语言时不请求模型。
- **半透明的译文层**（`see-through.ts`）：Android 12 起，触摸要能穿过普通悬浮窗，窗口的不透明度不能超过
  `InputManager.getMaximumObscuringOpacityForTouch()`（0.8），否则触摸被系统丢弃。译文直接画上去会和原文叠成重影，
  所以按截图逐像素反算出该画的颜色，抵消透上来的原文。代价是底色够不到纯白、纯黑：白底黑字的地方最亮 204，黑底白字的地方最暗 51。
  - 只有译文那几块变灰会像补丁，所以整页蒙上一层（`Veil`）：浅色页面压暗两成，深色页面提亮两成，译文的底色正好和旁边的页面一样。
    手动时点了就蒙上，兼作「正在翻译」的反馈；自动时确定有要翻译的才蒙。
  - 文字不直接画颜色，而是在底色那层上整体加深或提亮（`inkPaint`，CSS `mix-blend-mode`），笔画里不会透出原文的深浅条纹。
  - 渐变、照片上的文字：底色取四角的颜色平滑过渡（`cornerColors`），边缘渐隐。
  - 打开菜单、回复框时窗口可交互，不受限制，按不透明窗口画同样的颜色。
- **状态与引导**：进度只用悬浮球表示——白色是就绪，外圈转动是翻译中，整颗熔岩色是译好了，两道竖线是暂停，灰色是录屏已停止，红色叹号是出错，
  绿点是聊天页面（长按可以回复）。旁边的气泡只有三种：操作引导（`guide`，每件事只说一次，记在 `guideSeen`；更多设置里可以关，重新打开会从头再说）、
  报错、用户刚点的操作的简短结果（已复制、这里没有文字）。悬浮球默认 40dp，可以改成 48、56（`bubbleSize`）。长按打开菜单。
- **识别范围**：去掉顶部状态栏；底部不去（Android 15 起应用都画到导航条下面）。
- **OCR 性能**：检测图最长边 1280（手机截图字大，够用）；用时才载入，不预热（预热要多跑一遍完整识别）。XNNPACK 后端在 ORT 1.30 会崩溃，NNAPI 已弃用，只用 CPU。
  ORT 内存池开着：识别后按最大输入尺寸留着约 500 MB，但关掉它识别慢约 1.7 倍、CPU 多用约 50%（模拟器实测，`ocrBench` 的 `arena` 参数可复测），所以开着、用完整个释放。
  模拟器（x86_64，4 线程）上 20 行聊天截图检测约 270 ms、识别约 600 ms；真机待测。
- **回复助手**复用桌面组件（`window.lens` 由 `replyHost.ts` 在网页内实现）；「快捷回复」只输入文字，不需要录屏授权。
- **省电**：没在截屏、盯屏时虚拟显示器不接画面（`setSurface(null)`）；网页不在屏幕上时 `onPause` + `pauseTimers`（`LavaApp.webVisible`）；
  ONNX Runtime 关掉线程自旋（每次识别少用约 20% CPU，速度不变）。OCR 会话用完 3 分钟后关掉；暂停 3 分钟、手动模式 10 分钟没翻译（或关屏时）销毁 WebView。
  「关闭」（菜单、通知、应用里的「关闭悬浮球」）停掉前台服务；长时间不用（`idleExit` 分钟，默认 60，`AlarmManager.setWindow` 允许推迟 10 分钟）
  或系统打开省电模式（`saverExit`）时自动退出，留一条点了就重新打开的通知。
  `WebView.setWebContentsDebuggingEnabled` 会载入整个 WebView 引擎，所以放在 `createWebView` 里，不放 `Application.onCreate`。

编译环境：JDK 17+、Android SDK（platform 37、build-tools 37），在 `android/local.properties` 写 `sdk.dir`。先 `npm install`、`npm run models`。

```bash
cd android
./gradlew assembleDebug     # 调试版（arm64 + x86_64 一个包），会先自动 npm run build:mobile
./gradlew assembleRelease   # 正式版：按架构分包，手机装 app-arm64-v8a-release.apk
```

- **正式签名**：`android/keystore.properties`（不进仓库）写 `storeFile / storePassword / keyAlias / keyPassword`，指向仓库外的密钥文件。
  应用内更新要求每个版本签名相同，**密钥和密码丢了就再也发不了能覆盖安装的更新**，务必备份。没有这个文件时正式版退回调试签名（只能自己装）。
- **应用内更新**（`update/Updater.kt`）：读 `https://github.com/<owner>/<repo>/releases/latest/download/latest-android.json`
  （版本号、versionCode、APK 地址、大小、SHA-256、更新说明），有新版本就下载（断点续传、校验 SHA-256），交给系统安装器。
  打开应用、悬浮球开着时，至多每天自动检查一次；Wi-Fi 下自动下载好并发通知，流量下只提示。第一次要允许「安装未知应用」并确认一次；
  装过一次之后应用就是自己的安装来源，之后的更新不再弹确认（`UPDATE_PACKAGES_WITHOUT_USER_ACTION`，Android 12+）。
  装好后回到应用界面（`ReplacedReceiver`）；录屏授权随旧进程失效，要重新点「打开悬浮球」。
- **发版**：`npm run release` 同时打安卓正式包，把 `LavaTranslate-Android-<版本>.apk` 和 `latest-android.json` 一起传到同一个 Release
  （需要 `JAVA_HOME`、`android/local.properties`、`android/keystore.properties`；`LAVA_SKIP_ANDROID=1` 只发桌面版）。
  安卓的 versionCode = 主版本×10000 + 次版本×100 + 修订号，与 package.json 的版本号一一对应。
- 测试升级：`./gradlew assembleDebug -PlavaVersion=x.y.z` 打一个「更新的」包；调试版可在设置里写 `updateManifest` 指向本机的测试清单。

- 仓库路径含中文：`android/gradle.properties` 里 `android.overridePathCheck=true`（AGP 默认拒绝非 ASCII 路径，实测可以编译）。
- 调试版带一个演示页 `DemoActivity`（`adb shell am start -n com.lavatranslate.app/.DemoActivity -d <网址>`），可以在模拟器里翻译任意网页，不用装别的应用。
- 网页调试：`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>` 后用 Chrome DevTools 协议连接（调试版开启了 WebView 调试）；
  翻译界面里 `window.__lava` 是当前的识别、翻译结果，控制台有 `[lava] ocr / done` 的耗时。

## 说明

- 软件不内置任何 Key，用户填自己的。
- 只有框选的区域（以及你写的回复）会发送给你配置的服务；OCR 在本地完成，不保存任何会话记录。

## 本地离线翻译（Hy-MT3-1.8B，1.5.0 起）

桌面端（Windows x64 与 Apple Silicon Mac）内置本地离线翻译管线，零外部依赖、零 API Key：

- **内置推理引擎与模型管理（`src/main/local-model.ts`、`scripts/fetch-models.mjs`）**：
  - `npm run models` 自动拉取并校验裁剪后的 `llama.cpp`（`llama-server` `b13145`）到 `resources/llama/`（Windows 带 Vulkan + CPU 运行库、Mac 带 Metal 运行库且直接落盘为 `@rpath` 精确文件名便于 `codesign --deep --strict`）；打包时经 `extraResources` 随应用分发。
  - 模型为单档位腾讯混元 `Hy-MT3-1.8B-Q4_K_M.gguf`（`1.26 GB`），首次开启时按需下载（ModelScope 主源 + Hugging Face 自动回退），带磁盘空间预检、HTTP `Range` 断点续传、流式 SHA-256 校验、GGUF 文件头 `(size, mtimeMs)` 缓存及本机 `.gguf` 导入。
  - 按需启动 `llama-server`（`--no-warmup`、`--cache-reuse 64`、Windows 自动 Vulkan 并回退 `-ngl 0` CPU、Mac 启用 Metal），闲置 5 分钟自动退出将额外显存释放回 `0 MB`；Windows 通过 `koffi` 绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 作业对象防止残留子进程。
  - 回环通信使用 `nodeHttpLoopbackFetch`（`node:http` + `keepAlive` + `TCP_NODELAY`），绕过 Chromium `net.fetch` 代理评估与流帧聚合，取消时立即销毁底层套接字释放单槽位算力。
- **成段与单轮翻译引擎（`src/core/local-hymt.ts`）**：
  - `groupOcrLines` 按字高、行距与对齐几何关系将 OCR 行聚合成自然段落/竖排气泡，纯数字/时间/链接/代码自动标为 `keep` 跳过推理并按阅读顺序与已译段落同步定稿；
  - 遵循 `Hy-MT3` 无 `system` 单轮提示词协议，多段采用 `⟦序号⟧` 批量流式输出（首包 `1–2` 短段 `≤120` 字极速微分批 + 异常单段兜底），回复助手与快速输入拆为正向流式 + `⟲` 回译流式；
  - `eld/small` 语种检测与 `opencc-js` 简繁转换均按需懒加载，不阻塞冷启动。
- **界面入口（`Settings.tsx` `LocalTranslateCard`）**：直接在「概览」与「翻译服务」顶部展示开关卡片与 `Tips` 资源说明浮层，支持一键「释放显存」「删除模型」「导入已有模型」，关闭开关无损切回已保存云端服务。

## 实时字幕翻译（2.1.0 起）

桌面端把选区固定下来，持续识别并流式翻译里面变化的文字（视频字幕、游戏对话、滚动聊天）。

```
src/main/live.ts               LiveTranslationController：窗口布局、锁定 / 解锁、拖动与缩放、循环抓屏、发起翻译
src/main/live-capture.ts       只抓选区这一小块，并让自己的窗口不进画面
src/core/live-stabilizer.ts    判断画面、文字有没有变，什么时候该翻译；会话内的整块记忆
src/renderer/src/live/         字幕条、原位覆盖、小锁胶囊的界面（live.html）；overlay-style.ts 识别原文字号和颜色
```

- **窗口**：默认锁定，字幕和选区窗口鼠标穿透；小锁胶囊是单独的免激活小窗，始终在最上面。悬停显示选区虚线框，拖动超过 5px 时带着选区和字幕条一起移动，单击解锁后可以缩放（2.1.2）。
- **抓屏**：Windows 用 GDI `BitBlt`，窗口设 `WDA_EXCLUDEFROMCAPTURE`（需要 Windows 10 2004 及以上；不要用 Electron 的 `setContentProtection`，会截出黑块）。
  Mac 用 `liblavacapture.dylib` 的 `lava_mac_capture_region`（ScreenCaptureKit `sourceRect`，按进程排除自己）。这样不会把自己的译文当成原文再识别一遍。
- **什么时候翻译**（常态每 165ms 看一帧，等文字停稳时最快 95ms）：
  1. 稀疏采样比较像素，画面没变就跳过；
  2. 比较原来文字框里的笔画边缘，只有背景在动、字幕没换时不重新识别；
  3. 识别后看文字：换了一句立即翻译；逐字增长的等 280ms 停稳（「慢速字」480ms），遇到句末标点立即翻译；字幕短暂消失时保留 400ms，避免闪烁。
- **滚动聊天**：先用 `groupOcrLines` 把完整的 OCR 行聚合成段，再查 `SessionBlockMemory`（相似度 0.92 以上算同一段），翻过的段直接复用。记忆只在这次会话里有效。
- **翻译**：走纯文本的 `translateSubtitle`（云端与本地 `Hy-MT3-1.8B` 都支持），附最近 2 句作上下文。开启期间 OCR 和本地模型不会因为闲置而卸载，关闭后恢复。
- **两种显示方式**：悬浮字幕（`detached`，默认，可开双语对照）和原位覆盖（`overlay`）。原位覆盖按原文的实际字号显示全部译文，超出选区时窗口自动变高，贴近屏幕底边时向上移（2.1.3）。
- **设置**：`liveMode`、`liveBilingual`、`liveFontSize`（14–34，默认 20）、`liveSlowTyping`，设置页与实时工具条双向同步。
- **测试**：`node --test scripts/live.test.mjs`，已包含在 `npm run check:platform` 里。

## 离线翻译意向调查（已于 1.5.0 下线）

> v1.5.0 上线内置本地离线翻译（`Hy-MT3-1.8B`）后，设置界面已移除 `OfflineSurvey` 卡片并替换为 `LocalTranslateCard`。以下为历史归档说明，后端镜像与单元测试仍保留在仓库中：

- 统计页：https://lavatranslate-offline-votes.cracker111.chatgpt.site
- 后端实现与 D1 迁移镜像在 `services/offline-survey/`；回归测试：`node --test scripts/offline-survey.test.mjs`。
