<h1 align="center"><img src="docs/images/icon.png" width="42" alt=""> LavaTranslate</h1>

<p align="center"><a href="README.md">English</a> · <b>简体中文</b></p>

<p align="center">
  <b>框选屏幕上的外语，译文直接出现在原处；也能固定屏幕区域，实时动态翻译视频字幕与游戏对话。</b><br>
  图片、网页、生肉视频、RPG 台词、聊天消息都能翻。用中文写回复，LavaTranslate 会翻成对方的语言。
</p>

<p align="center">
  <a href="docs/media/watch-zh.md">
    <picture>
      <source type="image/avif" srcset="https://raw.githubusercontent.com/chengcczzjj/LavaTranslate/main/docs/media/tour-zh.avif">
      <img src="docs/media/tour-zh.webp" width="832" alt="60 秒看懂 LavaTranslate 如何框选翻译日文海报、钉住时刻表、回复外语消息，以及离线和安卓整屏翻译。">
    </picture>
  </a>
</p>

<p align="center">
  60 秒完整演示 · 静音循环 · <a href="https://github.com/chengcczzjj/LavaTranslate/raw/refs/heads/main/docs/media/demo-zh.mp4"><b>下载中文讲解版 · 1080p60</b></a> · <a href="docs/media/watch-zh.md">时间表与快捷键</a> · <a href="docs/media/watch-en.md">English</a><br>
  <sub>动画使用示例译文和 Windows 快捷键。桌面端下载模型后也能离线翻译。</sub>
</p>

<p align="center">
  <a href="https://github.com/chengcczzjj/LavaTranslate/releases/latest"><img src="https://img.shields.io/github/v/release/chengcczzjj/LavaTranslate?color=e23e9a&label=%E4%B8%8B%E8%BD%BD" alt="最新版本"></a>
  <a href="https://github.com/chengcczzjj/LavaTranslate/releases"><img src="https://img.shields.io/github/downloads/chengcczzjj/LavaTranslate/total?color=ff8c34&label=%E4%B8%8B%E8%BD%BD%E9%87%8F" alt="下载量"></a>
</p>

<p align="center">Windows x64 · macOS（Apple Silicon） · 安卓 arm64</p>

## 下载安装

| 平台 | 下载入口 | 第一次翻译 |
| --- | --- | --- |
| Windows 10/11 · x64 | [Windows 安装程序（.exe），v2.1.3](https://github.com/chengcczzjj/LavaTranslate/releases/download/v2.1.3/LavaTranslate-Setup-2.1.3.exe) | 双击托盘图标打开设置：可直接打开「**开启本地翻译**」（免 API Key），或登录 ChatGPT / 粘贴任意 API Key。按 **Win + 空格** 框选屏幕即可翻译（按 **F4** 开启实时字幕）。 |
| macOS · Apple Silicon（M 系列） | [Mac 安装包（.dmg），v2.1.3](https://github.com/chengcczzjj/LavaTranslate/releases/download/v2.1.3/LavaTranslate-Mac-2.1.3-arm64.dmg) | 从菜单栏图标打开「设置」，启用本地离线翻译或配置云端服务。按 **Option + 空格**，按提示授予录屏权限后即可框选（按 **⌘ L** 开启实时字幕）。 |
| 安卓 10 及以上 · arm64 | [安卓测试包（调试签名 APK），v2.0.0](https://github.com/chengcczzjj/LavaTranslate/releases/download/v2.0.0/LavaTranslate-Android-2.0.0-arm64-test.apk) · [v1.4.7 正式签名版](https://github.com/chengcczzjj/LavaTranslate/releases/download/v1.4.7/LavaTranslate-Android-1.4.7.apk) | 打开应用填写 API Key 并允许悬浮窗权限，点「**开始翻译**」同意录屏即可（调试签名测试包无法覆盖 1.4.7，需先卸载旧版）。 |

Windows 安装程序尚未签名。如果 SmartScreen 显示「未知发布者」，确认文件来自上方发布链接后，点「更多信息 → 仍要运行」即可。

### 近期版本改动

- **Windows 和 Mac 2.1.3** — 升级实时字幕翻译「**原位覆盖**」渲染策略并将界面功能统一命名为直观的「**字幕翻译**」：原位覆盖不再受限于原文窄框排版、字号缩小或省略截断，改为**自动识别覆盖区域原文的实际字号（结合像素笔画高度与语种字形比例），以同等字号直接覆盖选区并流式完整展示全部译文**（多行长译文超出选区高度时自动自适应延展，贴近屏幕底边时自动上移防裁切）。[版本说明](docs/releases/v2.1.3.md)
- **Windows 和 Mac 2.1.2** — 全面升级区域实时翻译操控体验与设置中心：**悬停小锁胶囊即刻亮起翻译区域虚线框**，**按住小锁拖拽直接整体联动移动翻译区域与字幕条**（取消小锁单独脱离漂移，并接入 Win32 / macOS 硬件级鼠标松手检测与置顶保序，彻底解决免激活小窗松手丢事件或被遮挡点不动的问题）；同时在设置「概览」首页新增快捷磁贴直达说明与默认模式/双语/字号/慢速防抖预设。[版本说明](docs/releases/v2.1.2.md)
- **Windows 和 Mac 2.1.1** — 修复 Windows 打包版触发截屏时报 `Cannot find module './winapi'` 的问题，加固 Windows 实时字幕窗无黑框透明防自拍属性（`WDA_EXCLUDEFROMCAPTURE`），并在 CI 新增 `app.asar` 打包产物 `require(...)` 完整性门禁。[版本说明](docs/releases/v2.1.1.md)
- **Windows 和 Mac 2.1.0** — 新增桌面端**固定区域实时动态字幕翻译**（框选后点 `F4` / `⌘ L` 一键进入，黑幕即刻消失并默认 `🔒` 100% 鼠标穿透，点免抢焦迷你小锁 `🔓` 即可拖拽调框、切换双语/字号及零延迟互切「**悬浮字幕**」与「**原位覆盖**」）；内置自适应三段式画面稳定器同时覆盖视频硬切字幕、RPG 打字机逐字防抖与滚动弹幕/聊天 `0 ms` 块级复用，并配备云端/本地 `Hy-MT3-1.8B` 纯文本低延迟流式通道及双端原生自排除局部抓屏。[版本说明](docs/releases/v2.1.0.md)
- **Windows 和 Mac 2.0.2** — Windows 与 macOS 统一解耦「1:1 原亮度定格 + 十字准星瞬时上屏（`0 ms` 等待）」与「背景黑膜压暗（`190 ms` 双击观察期，移动鼠标或按下即刻浮现）」，同时实现单击秒进框选与双击快速输入零黑屏闪烁；并将 Windows 窗口吸附枚举替换为 `< 0.2 ms` 单次非阻塞 Win32/DWM Z 序遍历，彻底避免无响应后台程序拖慢截图。[版本说明](docs/releases/v2.0.2.md)
- **Windows 和 Mac 2.0.1** — macOS 截屏切换为基于 `ScreenCaptureKit`（`SCScreenshotManager`，`showsCursor = NO`）的原生截屏库 `liblavacapture.dylib`，彻底去除截屏画面中残留冻结的鼠标指针；同时移除 Mac 单击快捷键的 260 ms 等待延迟，以单次 `< 0.3 ms` 窗口快照 + `Accelerate` `vImage` SIMD 像素转换、启动空闲 XPC 预热及多屏光标屏优先呈现大幅提速快捷键框选响应。[版本说明](docs/releases/v2.0.1.md)
- **Windows、Mac 与安卓 2.0.0** — 桌面端 PP-OCRv6 迁入独立工作线程彻底消除首次截图与闲置重载卡顿；macOS 关闭 ORT CPU 内存池使截屏间内存占用由约 1170 MB 降至约 140 MB；安卓全面重构为单一录屏入口、触摸穿透自动重翻与 80% 颜色补偿译文层及全新界面；同时包含日英混排人名/`#标签`全量翻译与行尾 emoji 对齐修正。[版本说明](docs/releases/v2.0.0.md)
- **Windows 和 Mac 1.5.6** — 默认尽量翻译人名、物体名与品牌/软件/游戏名（仅跳过纯代码、命令、路径、链接、邮箱、`@账号`、版本号与带单位数字），在设置页新增可选的「保留专有名词与人名原文」开关（覆盖 12 国界面语言与安卓端），并修复本地离线引擎 `Hy-MT3-1.8B` 误跳过 `Sword/Shield`、`Yes/No` 等斜杠英文词的问题。[版本说明](docs/releases/v1.5.6.md)
- **Windows 和 Mac 1.5.5** — 修复紧凑卡片与表单界面的原位排版错位（消除窄标题与下方宽正文交叠导致的标题漏显与正文首行居中偏移、统一各行左对齐基线、修复带边框输入框浅色占位符字号放大与底色偏差），并彻底移除块级译文缓存 `LiveCache`，根治二次框选与滚动续翻后的串段、重影与复制语序错乱。[版本说明](docs/releases/v1.5.5.md)
- **Windows 和 Mac 1.5.4** — 在打包后的 macOS 版更新构建后自动清理失效的录屏与输入监控 TCC 记录，消除“系统开关仍显示已开启却无法截屏”的卡死问题（未来切换 Developer ID 签名后自动退场），并在设置页与授权弹窗新增手动「重置权限」按钮。[版本说明](docs/releases/v1.5.4.md)
- **Windows 和 Mac 1.5.3** — 将本地离线模型（`Hy-MT3-1.8B`）与云端模型的截图翻译动画统一为整段平滑高斯模糊渐显管线，修复本地翻译后松开 `Alt` 的恢复过渡，并在保持冷启动瞬开响应的前提下恢复暗色遮罩、窗口吸附与顶部提示条的入场动画。[版本说明](docs/releases/v1.5.3.md)
- **Windows 和 Mac 1.5.2** — 消除冷启动后首次按快捷键截图的界面弹出延迟：将 OCR、本地引擎与云端预热全量后置到遮罩首帧显示之后，懒加载重型模块，同时维持极低后台内存与显存占用。[版本说明](docs/releases/v1.5.2.md)
- **Windows 和 Mac 1.5.1** — 全链路降低本地离线翻译延迟，采用 `TCP_NODELAY` 本地回环直连、热键触发并发预热显存、KV 前缀复用与首屏极速微分批。[版本说明](docs/releases/v1.5.1.md)
- **Windows 和 Mac 1.5.0** — 新增桌面端**本地离线翻译**（内置 `llama.cpp` + 按需下载 `1.26 GB` 腾讯混元 `Hy-MT3-1.8B` 或导入 `.gguf`，支持 Vulkan / Metal / CPU 自动回退，闲置 5 分钟显存自动归 `0 MB`），并修复按住空格翻页后偶发卡在上一帧的问题。[版本说明](docs/releases/v1.5.0.md)

<details>
<summary>更早版本改动（1.4.1 – 1.4.16）</summary>

- **1.4.15 – 1.4.16** — 将双击呼出的快速输入翻译框重构为独立紧凑悬浮窗（`quick.html`），彻底移除全屏遮罩、点击框外不关闭且底层页面交互完全直达；修复多屏下按 `Esc` 取消后残留透明遮挡层的问题。[v1.4.16](docs/releases/v1.4.16.md) · [v1.4.15](docs/releases/v1.4.15.md)

- **1.4.14** — 修复 macOS 新安装/更新后双击快捷键触发录屏授权弹窗卡死的问题，加固 Windows 多屏保存截图防遮挡。[版本说明](docs/releases/v1.4.14.md)
- **1.4.13** — 快速输入翻译框去全屏遮罩、消除双击闪烁、跟随鼠标光标定位并支持流畅拖动。[版本说明](docs/releases/v1.4.13.md)
- **1.4.12** — 大幅降低后台常驻内存与显存（闲置自动卸载 OCR 会话、移除整屏常驻缓存），提速排版与拖动并新增跨语种块级缓存。[版本说明](docs/releases/v1.4.12.md)
- **1.4.11** — 加固 Windows 后台常驻后的遮罩顶置层级、显示恢复与休眠自愈。[版本说明](docs/releases/v1.4.11.md)
- **1.4.10** — 支持双击钉图收起为小方块、按住 Alt / Option 钉原图，精简工具条并新增 `?` 紧凑快捷键提示。[版本说明](docs/releases/v1.4.10.md)
- **1.4.9** — 补齐 Apple Silicon Mac 安装包（DMG/ZIP）、应用内检查更新与自动下载。[版本说明](docs/releases/v1.4.9.md)
- **1.4.8** — 加固 Windows 输入法与键盘钩子兼容性，异常时自动释放空格租期。[版本说明](docs/releases/v1.4.8.md)
- **1.4.7** — 改进竖排漫画气泡排版（横排目标语言整行顺时针旋转 90°、均衡列长并保留完整单词），加速 CPU 文字识别。[版本说明](docs/releases/v1.4.7.md)
- **1.4.6** — 修复截图后需再点一次才能用空格滚动的问题，仅在真正开始翻译时显示进度条。[版本说明](docs/releases/v1.4.6.md)
- **1.4.5** — 支持关闭自动翻译（仅 OCR 识别）、直接复制原文、选区已是目标语言时自动跳过，按住空格滚动时保留选区边框。[版本说明](docs/releases/v1.4.5.md)
- **1.4.4** — Windows 安装包随程序内置微软 VC++ x64 运行库并补充启动错误诊断。[版本说明](docs/releases/v1.4.4.md)
- **1.4.3** — Windows 默认截图快捷键改为 **Win + 空格**（按一次框选，连按两次输入翻译）。[版本说明](docs/releases/v1.4.3.md)
- **1.4.2** — 防止长译文盖住相邻小字、分栏或图标；空间不足时显示省略号，悬停即可查看全文。[版本说明](docs/releases/v1.4.2.md)
- **1.4.1** — 回复助手与输入翻译支持独立选择目标语言；Windows 新钉图自动错开排列在屏幕左上角。[版本说明](docs/releases/v1.4.1.md)

</details>

## 有什么不一样

<p align="center">
  <img src="docs/images/compare-wiki.png" alt="左：原网页；右：LavaTranslate 原位翻译">
</p>
<p align="center">
  <sub><b>原位排版还原：</b>左为原英文维基百科页面，右为 LavaTranslate 原位翻译效果——字号、粗细、链接颜色、对齐方式以及围绕右侧视频卡片的绕图排版均与原文保持一致。 · <a href="docs/media/watch-zh.md">▶ 60 秒演示 0:00</a></sub>
</p>

一般的截图翻译把结果列在另一个窗口里，你得一句句对回屏幕上去找。LavaTranslate 把每一段译文**放回原文所在的位置**：

- **位置、字号、颜色、粗细、对齐都和原文一致**：字号按笔画实际高度推算，文字颜色能抵消 ClearType 彩边，粗体常规分得清，左对齐、居中、右对齐和绕图段落都保持原样；长译文不会盖住相邻小字、分栏或图标，放不下时以省略号收尾，鼠标悬停可看全文。
- **图标与代码片段不会被盖掉**：箭头、星星、列表序号、文件夹路径、代码、命令、网址、`@用户名` 与品牌名保持原样不被涂抹。
- **本地 OCR + 视觉大模型 / 本地离线双路线**：文字识别在本地通过 PaddleOCR PP-OCRv6 完成（Windows 优先 DirectML 显卡加速并可回退 CPU，Mac 使用 CPU）。云端视觉模型会直接看截图纠错、合段并翻译；也可以一键开启内置 `Hy-MT3-1.8B` 彻底离线翻译。
- **瞬开且轻盈**：冷启动按快捷键即刻弹出遮罩，译文按完整段落平滑去模糊浮现；闲置后 OCR 会话与本地模型显存自动卸载归零。

<p align="center">
  <img src="docs/images/compare-github.png" alt="GitHub 页面翻译前后对比">
</p>
<p align="center">
  <sub><b>密集界面与代码保留（GitHub 仓库页）：</b>上方为原文、下方为原位译文——导航标签、提交说明与侧栏全部就地翻成中文，而图标、文件夹路径（<code>.agents/skills/launch</code>）、代码标记（<code>window.open</code>）、PR 编号（<code>#333215</code>）与品牌名均原样保留。</sub>
</p>

### 竖排文字与漫画气泡排版

LavaTranslate 支持识别中日直立竖排以及书脊、招牌等整行旋转文字。遇到漫画气泡时，会自动探测气泡的连续背景与曲线安全边界：

- 译为中文、日文等竖排语言时，保留直立竖排并从右向左流转；
- 译为英语、法语、德语、阿拉伯语、泰语等横排目标语言时，**整行顺时针旋转 90°**、按从右向左的均衡多列排入气泡内部，优先保留完整单词且绝不越出气泡描边或遮挡插图。

<p align="center">
  <img src="docs/images/compare-vertical.png" alt="左：竖排日文漫画气泡原文；右：顺时针旋转 90° 且自动均衡列长的英文译文">
</p>
<p align="center">
  <sub><b>竖排漫画气泡效果：</b>左为日文直立竖排对话，右为 LavaTranslate 实时排版输出——英文译文整行顺时针旋转 90°、从右向左均衡分列，完整保留单词并严格贴合气泡轮廓，不触碰中间插画。 · <a href="docs/media/watch-zh.md">▶ 60 秒演示 0:35</a></sub>
</p>

## 实时字幕翻译（桌面端）

看无字幕外语生肉视频、海外直播、外语在线会议，或是玩台词逐字蹦出的 RPG / 视觉小说时，不用每出一句台词就按一次截图键——把屏幕上的字幕/对话区**固定下来**，LavaTranslate 就会在后台持续监听并实时流式翻译：

- **一键开启，默认 `🔒` 100% 鼠标穿透**：按截图快捷键框选字幕区域后，点击选区工具条上的「**实时字幕翻译**」图标（或按 **F4**，Mac 按 **⌘ L**），全屏暗色遮罩即刻消失，选区与字幕条默认进入 `🔒` 锁定穿透态——底层视频进度条点击、游戏视角操作与网页滚动 **100% 原生直达零阻挡**，同时首帧无缝继承已有识别结果零等待出译文。
- **悬停显框 · 拖拽小锁联动挪框 · 单击解锁精细调整**：
  - **悬停即看范围**：锁定穿透状态下选区平时隐去边框零干扰；把鼠标移到右上角免抢焦（`WS_EX_NOACTIVATE` / `NSPanel`）的迷你 `🔒` 小锁胶囊上，屏幕立刻亮起**橙色虚线框**标出当前监听的翻译区域。
  - **拖拽直接挪位**：无需先解锁，**直接按住小锁胶囊拖动**即可带着翻译选区与悬浮字幕条一起平滑移到新位置，松手即刻识别新区域。
  - **单击 `🔓` 解锁微调**：轻点小锁展开工具条，支持拉动选区八向手柄自由缩放大小、单独拖动或拉宽悬浮字幕条，以及随时切换目标语种、暂停/继续或一键关闭（双击选区也可快速重新锁定）。
- **「悬浮字幕」与「原位覆盖」双形态零延迟互切（支持设置页提前预设）**：
  - **悬浮字幕（默认）**：监控区域保持完全透明，在选区下方独立的半透明毛玻璃字幕条中流式吐字，支持一键开启**双语对照**与**字号无级缩放（14–34 px）**，非常适合电影、生肉视频与直播。
  - **原位覆盖（等字号完整直显）**：自动识别覆盖区域内原文的实际字号与底色/字色，不再受原窄框槽位挤压或省略号截断，**直接以同等字号覆盖选区并流式完整展示全部译文**（长句多行超出选区高度时自动自适应延展；双端均采用系统级自排除局部抓屏：Windows GDI `BitBlt` + `WDA_EXCLUDEFROMCAPTURE`，macOS `ScreenCaptureKit` `sourceRect` + 进程级排除，**绝不把自己的译文当成原文重复识别**），非常适合内嵌硬字幕、游戏对话框与滚动群聊。
  - 打开「**设置 → 概览 → 字幕翻译**」（或「**设置 → 翻译 → 字幕翻译**」）即可查看完整操作说明，并提前预设默认展示模式、双语对照、默认字号与慢速打字防抖。
- **三段式自适应画面稳定器，一套引擎通吃三种动态场景**：
  1. **视频硬切字幕（`0 ms` 瞬时响应）**：`< 0.1 ms` 降采样像素差分 + 文字描边梯度门控（自动忽略字幕未变而背后 60fps 镜头剧烈晃动的废帧）+ `400 ms` 句间空帧防闪保持，切句平滑不闪烁。
  2. **RPG / 视觉小说打字机台词（智能句尾防抖）**：自动识别前缀逐字增长文本，默认等待 `280 ms` 句尾停稳再翻（遇到句末标点立即提交；复古慢速吐字游戏可一键开启「**慢速字**」放宽至 `480 ms`），彻底告别半句话反复重翻。
  3. **向上滚动聊天与直播弹幕（`0 ms` 块级记忆复用）**：在 OCR 段落聚合后内置会话级块记忆库（含字符抖动容错），列表上滚涌入新消息时，已翻译旧行 `0 ms` 命中缓存原位跟随，仅对新出现的消息发起增量翻译。同时支持云端快模型与本地离线 **`Hy-MT3-1.8B`** 纯文本低延迟流式输出（附最近 2 句滑动上下文保持人称连贯）。

<p align="center">
  <img src="docs/images/live-subtitle.png" width="832" alt="左：锁定穿透态下的分离式悬浮字幕条与角落迷你小锁胶囊；右：解锁调整态下的橙色虚线选区、双语对照字幕条与完整实时工具栏">
</p>
<p align="center">
  <sub><b>固定区域实时动态字幕翻译：</b>左为默认 <code>🔒</code> 锁定态——底层界面鼠标点击 100% 穿透无阻挡，右上角仅留半透明迷你小锁（鼠标放上去即显示选区虚线框，按住小锁即可直接整体拖动翻译区域）；右为单击小锁进入的 <code>🔓</code> 解锁调整态，支持八向缩放选区、开启<b>双语对照</b>、调节字号以及零延迟切换<b>悬浮字幕 / 原位覆盖</b>。</sub>
</p>

## 本地离线翻译（桌面端）

在 Windows 与 Apple Silicon Mac 上，无需联网、无需配置任何 API Key，即可直接在本机完成截图原位翻译、固定区域实时动态字幕翻译、对话回复助手与双击快速输入翻译：

- **内置引擎，一键开启**：安装包已随软件内置裁剪版 `llama.cpp`（`llama-server`，约 12 MB），免配驱动与 Python 环境。在「概览」首页或「翻译服务」顶部打开「**开启本地翻译**」，首次按需下载单档位腾讯混元 **`Hy-MT3-1.8B`**（`Q4_K_M`，1.26 GB，优先走国内源、支持断点续传与 SHA-256 校验），也支持点击「**导入已有模型**」直接加载本机 `.gguf` 文件。
- **硬件加速，闲置 5 分钟显存归零**：Windows 自动启用 Vulkan 跨厂商显卡加速（无兼容显卡自动回退 CPU），Apple Silicon Mac 启用 Metal 硬件加速。翻译时约占 1.4–1.6 GB 显存/内存，**连续 5 分钟无翻译请求自动卸载回 `0 MB`**（实时字幕开启期间自动保活常驻，关闭实时字幕后自动恢复闲置释放），也可随时一键「释放显存」或「删除模型」。
- **无损切回云端**：关闭开关即可立即切回已保存的 ChatGPT 或云端 API 配置，互不影响。
- **本地与云端差异说明**：`Hy-MT3-1.8B` 为纯文本翻译模型，在本地按版面几何聚合成段后基于 OCR 文字翻译；遇到本地 OCR 覆盖之外的文字（如韩文）或艺术字需要看图纠错时，切回支持看图的云端模型效果更佳。

<p align="center">
  <img src="docs/images/local-offline.png" width="760" alt="LavaTranslate 概览页开启本地离线翻译及资源与占用说明 Tips 浮层">
</p>
<p align="center">
  <sub><b>本地离线模式（「概览」页）：</b>状态磁贴实时显示「区域翻译」「Hy-MT3-1.8B」「目标语言」与「本地 OCR」；点击 ⓘ 展开的 <b>Tips</b> 浮层清晰列出约 12 MB 内置引擎、1.26 GB 断点续传模型以及闲置 5 分钟自动释放回 0 MB 显存的资源说明。 · <a href="docs/media/watch-zh.md">▶ 60 秒演示 0:40</a></sub>
</p>

## 回复助手

看懂了对方的消息，接下来就是回复。

<img src="docs/images/reply.png" width="480" align="right" alt="聊天截图原位翻译、新版精简工具条与回复助手（含语气切换与回译）">

- 截图是**聊天、私信、评论、邮件**这类对话时，翻译完成后工具条下方会自动弹出回复框（可在「设置 → 翻译」关闭）；任何时候按 <kbd>R</kbd> 也能打开或收起。
- 用自己的语言输入，停顿片刻自动开始翻译（按 <kbd>Enter</kbd> 也可立即翻译）。「自动」（`✨`）会译成截图里识别出的对方语言，也可点语言菜单手动切换为任意目标语言（当前截图内生效）。
- 语气可选「**跟随语境 / 正式 / 随意**」，模型会参照屏幕上的对话决定措辞与称呼。
- 译文下方附**回译**：再翻回你的语言，不懂对方的语言也能确认意思没走样。
- <kbd>Enter</kbd> 复制并关闭，回到聊天软件直接粘贴；**Ctrl + Enter**（Mac 上为 **⌘ + Enter**）只复制不关闭，**Shift + Enter** 换行，**↑ / ↓** 翻看发过的历史回复。

*图示说明：上方为聊天窗口原位译文与橙色选区框，中间为新版精简工具条（「回复」处于激活态），下方为回复框，展示目标语言路由、语气切换、英文译文与中文回译。（[▶ 60 秒演示 0:24](docs/media/watch-zh.md)）*

<br clear="right">

## 输入文字翻译

**连按两次截图快捷键**（Windows 默认 **Win + 空格**，Mac 默认 **Option + 空格**）即可在鼠标附近弹出**独立紧凑悬浮窗**，全程**无全屏暗色遮罩**，也不占用副屏：

- **底层画面与操作零遮挡**：卡片外全部是原生桌面——浏览网页、滚轮翻页、观看视频或复制后面软件的内容完全直达底层应用，点击框外悬浮窗保持置顶不关闭。
- **自由拖动、随叫随到**：按住标题栏、底栏或边框即可流畅拖动（支持跨显示器）；再次连按快捷键可重新聚焦并保留草稿；按 <kbd>Esc</kbd>、点 `×` 或按 <kbd>Enter</kbd> 即可复制并关闭。
- **双向自动互译**：「自动」（`⇄`）在界面语言与上次使用的外语之间智能互译；手动指定固定目标语言后会自动记住。同时支持云端模型与本地离线 `Hy-MT3-1.8B`。

<p align="center">
  <img src="docs/images/quick.png" width="600" alt="独立紧凑实色快速输入翻译悬浮窗，直接悬浮在亮色网页上方且无全屏暗色遮罩">
</p>
<p align="center">
  <sub><b>无遮罩独立紧凑悬浮窗：</b>纯不透明深色卡片直接悬浮在正常工作的网页上方，支持 <code>简体中文 ⇄ 英语</code> 双向自动互译、语气选择与回译核对，窗外点击与滚动完全直达底层软件。 · <a href="docs/media/watch-zh.md">▶ 60 秒演示 0:31</a></sub>
</p>

## 钉图、仅识别与工具条

### 钉在桌面与双击收起

按 **F3**（Mac 按 **⌘ T**）可将任意译好的选区直接钉在桌面上；钉图时按住 **Alt**（Mac 按 **Option**，即 **Alt + F3** / **Option + ⌘ T**，或按住 Alt 点击钉图按钮）可直接**钉原图**。

- 新钉图自动飞向当前显示器左上角并依次错开，不会互相遮盖。
- 支持拖动移动、**滚轮自由缩放**（30%–400%）、按住**空格**（或悬停眼睛按钮）随时查看原文，点击图钉按钮切换「**始终在最上层**」。
- **双击钉图可收起为可拖动的 56 × 56 缩略小方块**，再次双击恢复收起前的缩放尺寸；**右键或按 Esc 关闭**。

<p align="center">
  <img src="docs/images/pin.png" width="680" alt="左侧为展开态桌面钉图（含悬停工具条与 110% 缩放提示），右侧为双击收起后的 56x56 缩略小方块">
</p>
<p align="center">
  <sub><b>桌面钉图与双击收起：</b>左侧展示展开态钉图、悬停快捷栏（<b>看原文 / 复制文字 / 始终置顶 / 关闭</b>）与 <code>110%</code> 缩放角标；双击后即刻收起为右侧可拖动的 <code>56 × 56</code> 缩略方块，再次双击原样展开。 · <a href="docs/media/watch-zh.md">▶ 60 秒演示 0:16</a></sub>
</p>

### 精简工具条、仅识别模式与快捷操作提示

- **仅识别模式与同语种自动跳过**：取消勾选工具条语言按钮右侧的「**自动翻译**」复选框（或在「设置 → 翻译」关闭），即可将软件当作极速离线 OCR 取字工具——按 **Alt + C**（Mac 为 **Option + C**）直接复制识别文字，需要翻译时再手动点「翻译」按钮。选区文字已是目标语言时也会自动跳过多余翻译。
- **内置快捷操作面板**：悬停在关闭按钮左侧的 **`?`** 按钮上，随时查看当前所有截图快捷键，无需死记硬背。

<p align="center">
  <img src="docs/images/toolbar-help.png" width="560" alt="新版精简工具条与展开的问号快捷操作提示面板">
</p>
<p align="center">
  <sub><b>选区工具条与 <code>?</code> 快捷操作提示：</b>工具条从左到右依次为状态与目标语言选择、<b>自动翻译</b>勾选项、<b>重译 / 回复 / 并排对照</b>、<b>复制原文 / 复制译文 / 复制译图 / 实时区域翻译 / 钉图 / 保存图片</b>，以及<b>设置 / <code>?</code> 快捷操作面板 / 关闭</b>。</sub>
</p>

## 配置：本地离线、ChatGPT 登录或 API Key

Windows 上双击托盘图标，Mac 上点菜单栏图标并选择「设置」，打开「**翻译服务**」即可按需选择翻译方式。桌面界面默认跟随系统语言，也可在「设置 → 通用」中切换 12 种界面语言。

- **本地离线翻译（`Hy-MT3-1.8B`）**：直接打开页面顶部的「**开启本地翻译**」，零账号、免 Key 即可使用。
- **ChatGPT Plus / Pro 会员**：点击「**用 ChatGPT 登录**」，直接消耗会员额度，不需要 API Key（OpenAI 为开源软件提供的官方登录方式）。
- **任意一家的 API Key**：粘贴进来点「**识别并保存**」。软件优先按 Key 格式识别（`AIza…` Gemini、`sk-ant-…` Claude、`sk-or-…` OpenRouter、`sk-proj-…` OpenAI，以及智谱、豆包的固定格式），格式相同的几家（DeepSeek、OpenAI、通义、Kimi）会自动连通验证，无法识别时再由你手动选择。中转站或本地服务（Ollama、LM Studio 等）点开「使用中转站或自定义接口」填写地址即可，也可点「**从本机导入**」直接读取 Codex 或 CC Switch 里现成的配置。

接着在模型列表里选一个模型（按每千次截图估算费用从低到高排序，并标注「推荐」「快」「仅文字」），点「**测试翻译**」即可。保存过的服务都会以小标签列在「已保存」中，一键切换；页面底部提供各家获取 Key 的步骤与直达链接。

<p align="center">
  <img src="docs/images/settings-service.png" width="760" alt="LavaTranslate v1.5.3 翻译服务设置页，展示本地离线开关、ChatGPT 登录、API Key 自动识别、已保存服务标签与模型费用列表">
</p>
<p align="center">
  <sub><b>翻译服务设置页（v1.5.3）：</b>从上到下依次为当前状态与测试按钮、一键本地离线开关卡片、ChatGPT 会员登录、自动识别 API Key（支持本机导入）、已保存服务快速切换标签，以及按每千次截图费用排序的模型列表。 · <a href="docs/media/watch-zh.md">▶ 60 秒演示 0:47</a></sub>
</p>

**支持的云端与自定义服务商**

| 服务商 | 获取 Key | 推荐的快模型 | 说明 |
| --- | --- | --- | --- |
| ChatGPT 会员 | 登录即可，无需 Key | `gpt-6-luna`、`gpt-5-mini` | 消耗 Plus / Pro 会员额度 |
| Gemini | [Google AI Studio](https://aistudio.google.com/apikey) | `gemini-3.5-flash-lite` | 有免费额度，免费额度内的数据可能被 Google 使用；国内需要代理 |
| OpenAI | [OpenAI Platform](https://platform.openai.com/api-keys) | `gpt-6-luna`、`gpt-5-mini`、`gpt-5-nano` | ChatGPT 会员不包含 API 额度 |
| DeepSeek | [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) | `deepseek-flash` | 能看图，首字约 1 秒，非高峰时段半价，国内直连 |
| 通义千问 | [阿里云百炼](https://bailian.console.aliyun.com/?tab=model#/api-key) | `qwen3.8-flash` | 新用户有免费额度，国内直连 |
| 智谱 GLM | [智谱开放平台](https://bigmodel.cn/usercenter/proj-mgmt/apikeys) | `glm-4.6v-flash` | 免费且能看图（同一时间只处理一个请求） |
| Kimi | [Kimi 开放平台](https://platform.kimi.com/console/api-keys) | — | 国内直连 |
| 豆包 | [火山方舟](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) | `doubao-seed-2.0-mini` | 新用户有免费额度，国内直连 |
| Claude | [Claude Console](https://platform.claude.com/settings/keys) | `claude-haiku-4-5` | 只能用 API Key：Anthropic 不允许第三方软件使用 Claude Pro / Max 会员登录；通过 Anthropic OpenAI 兼容接口调用 |
| OpenRouter | [OpenRouter](https://openrouter.ai/settings/keys) | — | 一个 Key 用遍各家模型 |
| 自定义 | — | — | 任何兼容 OpenAI 接口的服务：中转站、Ollama、LM Studio 等 |

软件会自动让所有云端模型跳过「思考」直接作答（按各家原生参数设置，不支持时自动回退），让支持思考的 Flash 类模型提速 2–4 倍。不能看图的模型也能正常使用，仅根据本地 OCR 文字翻译（无法对照画面纠错）。

## 快捷键

| 桌面操作 | Windows | macOS |
| --- | --- | --- |
| 开始截图 | **Win + 空格**，或单击托盘图标 | **Option + 空格**，或菜单栏图标 →「截图翻译」 |
| 固定选区开启实时字幕翻译 | 框选后按 **F4**（或点工具条实时图标） | 框选后按 **⌘ L**（或点工具条实时图标） |
| 输入文字翻译（独立悬浮窗） | 连按两次截图快捷键 | 连按两次截图快捷键 |
| 打开设置 | 双击托盘图标 | 菜单栏图标 →「设置」，或应用激活时按 **⌘ ,** |
| 查看原文（暂停翻译） | 按住 **Alt** | 按住 **Option** |
| 操作 / 滚动下方软件 | 按住 **空格**（支持 `PageUp` / `PageDown` / 方向键翻页） | 按住 **空格** |
| 切换原位覆盖 / 并排对照 | **Tab** | **Tab** |
| 打开 / 聚焦回复助手 | **R** | **R** |
| 翻译 / 重新翻译选区 | **Ctrl + R** 或 **F5** | **⌘ R** 或 **F5** |
| 复制全部译文 / 识别原文 | **Ctrl + C** / **Alt + C** | **⌘ C** / **Option + C** |
| 复制译图 / 保存译图 | **Ctrl + Shift + C** / **Ctrl + S** | **⌘ Shift C** / **⌘ S** |
| 钉译图 / 钉原图 | **F3** / **Alt + F3** | **⌘ T** / **Option + ⌘ T** |
| 退出截图 | **右键** 或 **Esc** | **右键** 或 **Esc** |

- 拖动框选区域，或单击自动选中鼠标下的窗口；拖动选区或边缘手柄可移动与缩放。
- 按住**空格**可穿透操作或翻页滚动下层软件（选区边框保持可见），松开后自动重新截取同一区域并在画面变化时重译。
- 单击某段译文复制该段，**Enter** 复制全部译文并关闭；双击选区复制当前图片并关闭，按住 **Alt**（Mac 为 **Option**）双击直接复制原图。
- 钉图支持拖动、滚轮缩放、按住空格看原文、**双击收起为 56 × 56 缩略方块（再次双击恢复原尺寸）**，**右键或按 Esc 关闭**。

## Mac 版（Apple Silicon）

下载上方 DMG，将 **LavaTranslate** 拖入「应用程序」。

- **权限说明**：首次截图时，在「系统设置 → 隐私与安全 → 录屏与系统录音」（旧版称「屏幕录制」）中允许 LavaTranslate（若系统提示，按 **⌘ Q** 完全退出后重新打开）。「输入监控」为可选权限，仅在按住空格操作下层应用时需要。
- **本地离线翻译**：Apple Silicon Mac 通过内置 `llama-server` 原生启用 **Metal** 硬件加速运行 `Hy-MT3-1.8B`。
- **签名与更新**：当前默认包使用 ad-hoc 签名，未经 Apple 公证，仍遵循 macOS 安全检查。应用内可自动检查更新并下载新版本 ZIP，完成后点「查看更新包」，在 Finder 中解压并退出旧版后替换 Applications 中的应用。`1.4.8` 及更早旧预览版需先手动升级一次。

如需在 M 系列 Mac 从源码运行或打包（需要原生 `arm64` 版 Node.js 22.18+）：

```bash
npm ci
npm run models   # 下载 PP-OCRv6（约 30 MB）与 darwin-arm64 版 llama-server
npm run dev
```

运行 `npm run pack:mac` 生成本地 `.app`，运行 `npm run dist:mac` 生成 DMG 和 ZIP。详见 [Mac 构建与排查指南](docs/MACOS.md)。

## 安卓版

从[下载安装](#下载安装)获取 APK。

- **一个按钮开启**：打开应用点「打开悬浮球」，同意系统的录屏提示，屏幕边上就出现悬浮球；也可以用下拉快捷开关「翻译屏幕」直接翻译眼前这一屏。
- **点一下就翻译**：点悬浮球翻译当前屏幕，译文按原排版、原配色融进页面里；碰一下屏幕或再点一下就收起，滑动和点按照常传给下面的应用。每次都重新识别、翻译，不用旧译文。
- **自动翻译（可选，默认关闭）**：长按悬浮球或在应用首页打开，之后照常滑动，停下来就翻译新内容；点悬浮球暂停或继续。
- **悬浮球**：外圈显示翻译进度，译好后变成橙色。长按打开菜单（重新翻译、自动翻译、换语言、回复、复制、设置、关闭）。大小可选小、中、大。
- **操作引导**：第一次用到某个功能时说明一次，可以在「更多设置」里关闭或重新打开。
- **回复助手**：用自己的语言输入，自动译成对方的语言并附回译；下拉快捷开关「快捷回复」可以直接输入文字翻译。
- **锁屏后要重新开启**：较新的安卓系统锁屏时会收回录屏授权，解锁后点一下悬浮球即可。
- **本地识别与省电**：文字识别在手机本地完成（PP-OCRv6）；自动翻译暂停 5 分钟后停止录屏，长时间不用自动退出。
- **应用内更新**：自动检测新版本，Wi-Fi 下静默下载，一键安装。

## 隐私

- **本地离线模式（桌面端）**：OCR 与 `Hy-MT3-1.8B` 翻译**全部在本机完成**，截图、识别文字与回复内容完全不离开设备；仅在首次选择在线下载 `1.26 GB` 模型权重时联网一次（也可直接导入离线 `.gguf` 文件，全程零联网）。
- **云端模式**：文字识别仍在本机完成，只有你框选的区域（图片与识别文字）或主动输入的回复/翻译文字会直接发送给你配置的翻译服务；最近使用过的回复仅保存在本机供方向键回溯。
- **凭据存储**：
  - **Windows** 在系统加密可用时，通过 Electron 的 `safeStorage`（DPAPI）加密保存 API Key 与 ChatGPT 登录令牌。
  - **安卓** 使用 Android Keystore 中的密钥加密保存 API Key。
  - **Mac 版** 将凭据保存在本机 `settings.json` 中（权限 `0600`，设置界面打码，不再弹钥匙串密码）。请勿分享此配置文件；从旧版钥匙串预览升级时需重新填写一次 Key。

## 自动更新

**Windows 安装版**

- 软件在**启动 20 秒后检查一次，之后每 4 小时检查一次** GitHub Releases，也可从托盘菜单或「设置 → 关于」手动检查。
- 发现新版本在后台按 blockmap 差量下载，仅拉取变动部分。
- 下载完成后发出通知，托盘菜单与「关于」页出现「**重启并更新到 vX**」，不点也会在下次退出时自动安装；可在「设置 → 关于」关闭自动更新。

**Mac 版**在软件内检查并自动下载 ZIP，退出后在 Finder 中解压替换应用。**安卓版**通过独立更新索引检查新 APK 并在应用内安装。

## 常见问题

**可以不联网、不配置 API Key 直接使用吗？**
桌面端（Windows 与 Apple Silicon Mac）可以。打开「设置 → 概览」或「翻译服务」，开启「**开启本地翻译**」即可使用内置的腾讯混元 `Hy-MT3-1.8B` 离线翻译（首次需下载 1.26 GB 模型或导入本地 `.gguf`），支持 Vulkan / Metal 硬件加速与 CPU 自动回退，闲置 5 分钟自动释放显存回 `0 MB`。

**能用 ChatGPT / Codex 会员吗？**
ChatGPT Plus / Pro 可以：在「设置 → 翻译服务」点「**用 ChatGPT 登录**」，翻译直接消耗会员额度。Claude Pro / Max 不行——Anthropic 不允许第三方软件使用 claude.ai 登录，Claude 需使用 API Key。

**翻译比较慢？**
云端服务建议选择标着「快」的小模型（推理型模型作答前会花数秒思考）；有独立显卡、核显或 Apple Silicon Mac 时也可直接试用本地 `Hy-MT3-1.8B`。

**支持哪些语言？**
本地 PP-OCRv6 支持识别中、日、英等 50 种语言；OCR 未覆盖的文字（如韩文）由支持看图的云端模型直接从截图读取。工具条支持在 14 种常用目标语言之间随时切换（简/繁体中文、英、日、韩、法、德、西、俄、葡、意、越、泰、阿拉伯语）。

**Windows 版怎么卸载？**
前往「Windows 设置 → 应用 → LavaTranslate → 卸载」。如曾下载本地离线模型，卸载前可先在设置页点击「删除模型」回收空间。

## 从源码构建

环境要求：Windows 10/11 x64、Node.js 22 以上；安装 Python 3 与 `onnx` 时会自动给 OCR 识别模型打 `ArgMax` 加速补丁（可选）。Windows 打包会自动下载并校验固定版本的微软 VC++ x64 运行库随包分发（首次打包需联网，缓存后可离线打包），详见 [Windows 运行库与启动诊断](docs/DEVELOPMENT.md#windows-运行库与启动诊断)。

```bash
npm install
npm run models   # 下载 PP-OCRv6 模型（约 30 MB）与内置 llama-server 推理引擎
npm run dev      # 开发模式运行
npm run dist     # 打包 Windows NSIS 安装程序到 dist/
```

Apple Silicon Mac 构建见 [Mac 构建与排查指南](docs/MACOS.md)；安卓编译环境、本地模型与排版引擎实现以及回归测试命令见 [开发文档](docs/DEVELOPMENT.md)。

桌面版使用 Electron、React 与 Motion，通过 ONNX Runtime 运行本地 [PaddleOCR PP-OCRv6](https://github.com/PaddlePaddle/PaddleOCR) 模型，并通过内置 [llama.cpp](https://github.com/ggml-org/llama.cpp) 可选运行本地离线 [腾讯混元 Hy-MT3-1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF) 翻译模型。

## 许可证

[MIT](LICENSE) © 2026 chengcczzjj

---

<p align="center">问题和建议欢迎提 <a href="https://github.com/chengcczzjj/LavaTranslate/issues">Issues</a></p>
