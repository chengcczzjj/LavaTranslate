<h1 align="center"><img src="docs/images/icon.png" width="42" alt=""> LavaTranslate</h1>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <b>Drag over any part of your screen to translate it in place — or pin a screen region to stream live subtitles for videos and games.</b><br>
  Read text in images, web pages, unsubtitled videos, RPG dialogue, and live chats. Write replies in your language and send them in theirs.
</p>

<p align="center">
  <a href="docs/media/watch-en.md">
    <picture>
      <source type="image/avif" srcset="https://raw.githubusercontent.com/chengcczzjj/LavaTranslate/main/docs/media/tour-en.avif">
      <img src="docs/media/tour-en.webp" width="832" alt="Watch LavaTranslate translate a poster in place, pin a timetable, help write a reply, work offline and translate on Android.">
    </picture>
  </a>
</p>

<p align="center">
  60-second demo · Silent loop · <a href="https://github.com/chengcczzjj/LavaTranslate/raw/refs/heads/main/docs/media/demo-en.mp4"><b>Download with English narration · 1080p60</b></a> · <a href="docs/media/watch-en.md">Timeline and shortcuts</a> · <a href="docs/media/watch-zh.md">中文版</a><br>
  <sub>Animated examples use Windows shortcuts. On desktop, download the model once to translate offline.</sub>
</p>

<p align="center">
  <a href="https://github.com/chengcczzjj/LavaTranslate/releases/latest"><img src="https://img.shields.io/github/v/release/chengcczzjj/LavaTranslate?color=e23e9a&label=download" alt="Latest release"></a>
  <a href="https://github.com/chengcczzjj/LavaTranslate/releases"><img src="https://img.shields.io/github/downloads/chengcczzjj/LavaTranslate/total?color=ff8c34" alt="Downloads"></a>
</p>

<p align="center">Windows x64 · macOS (Apple Silicon) · Android arm64</p>

## Download and install

| Platform | Download | First translation |
| --- | --- | --- |
| Windows 10/11 · x64 | [Windows installer (.exe), v2.1.3](https://github.com/chengcczzjj/LavaTranslate/releases/download/v2.1.3/LavaTranslate-Setup-2.1.3.exe) | Double-click the tray icon to turn on **Local offline translation** (no API key required) or connect ChatGPT / an API key. Press **Win + Space** and drag over text to translate (press **F4** for live subtitles). |
| macOS · Apple Silicon (M-series) | [Mac installer (.dmg), v2.1.3](https://github.com/chengcczzjj/LavaTranslate/releases/download/v2.1.3/LavaTranslate-Mac-2.1.3-arm64.dmg) | Open **Settings** from the menu bar to enable local offline translation or add a cloud service. Press **Option + Space**, grant Screen Recording permission, then drag over text (press **⌘ L** for live subtitles). |
| Android 10+ · arm64 | [Android APK (test, debug-signed), v2.1.3](https://github.com/chengcczzjj/LavaTranslate/releases/download/v2.1.3/LavaTranslate-Android-2.1.3-arm64-test.apk) · [v1.4.7 signed](https://github.com/chengcczzjj/LavaTranslate/releases/download/v1.4.7/LavaTranslate-Android-1.4.7.apk) | Open the app, add an API key, grant overlay permission, then tap **打开悬浮球 (Show the orb)** and accept screen recording. Tap the orb to translate the current screen (uninstall any earlier version before installing the debug-signed test APK). |

The Windows installer is unsigned. If SmartScreen shows **Unknown publisher**, verify the file comes from the release linked above and choose **More info → Run anyway**.

### Recent changes

- **Android 2.1.3** — Translates only when you tap the orb, with **Auto-translate** now an optional switch. Hints no longer cover the screen: each guide bubble appears once and can be turned off. The orb is smaller by default (small, medium or large), and the orb, hint bubble and menu are redesigned. Translations blend into the page without the original showing through. [Release notes](docs/releases/v2.1.3-android.md)
- **Windows and Mac 2.1.3** — Redesigned live subtitle **In-Place Overlay** rendering and unified UI feature naming to **"Subtitle translate"**: Overlay mode now **detects the source text's actual font size (using pixel stroke bounds and cross-script visual ratio) and streams the entire translated text completely at that exact same font size** without squeezing into narrow OCR slots or truncating with `…` — automatically expanding the overlay card and transparent window height (with bottom-of-screen upward clamping) whenever multi-line translations exceed the selected region's height. [Release notes](docs/releases/v2.1.3.md)
- **Windows and Mac 2.1.2** — Upgraded live subtitle region interaction and Settings pre-configuration: **hovering over the corner lock capsule now previews the dashed translation region**, **dragging the lock capsule moves the entire translation region and subtitle bar together** (removing detached pill drift, keeping the pill strictly above the render layer, and adding OS-level Win32/macOS physical mouse-release detection so drags never stick on non-activating windows), plus an Overview shortcut tile jumping straight to persistent defaults for display mode, bilingual captions, font size, and slow-typing debounce. [Release notes](docs/releases/v2.1.2.md)
- **Windows and Mac 2.1.1** — Fixed `Cannot find module './winapi'` when triggering screenshot capture in packaged Windows builds, hardened Windows live subtitle window capture exclusion (`WDA_EXCLUDEFROMCAPTURE` without Chromium `WDA_MONITOR` black-box override), and added `app.asar` bundle `require(...)` verification in CI. [Release notes](docs/releases/v2.1.1.md)
- **Windows and Mac 2.1.0** — Added desktop **Real-Time Pinned-Region Dynamic Subtitle Translation** (`F4` / `⌘ L` from the capture toolbar dismisses the dark mask into a `🔒` 100% click-through pinned region, with a non-activating `🔓` mini lock capsule for dragging/resizing, bilingual & font controls, and zero-delay switching between **Detached Subtitle Bar** and **In-Place Overlay**), powered by a unified 3-stage adaptive stabilizer (hard-cut video subtitles, typewriter dialogue debounce, and `0 ms` scrolling chat block reuse), pure-text low-latency cloud & local `Hy-MT3-1.8B` subtitle streaming, and self-excluded native ROI capture. [Release notes](docs/releases/v2.1.0.md)
- **Windows and Mac 2.0.2** — Decoupled instant 1:1 frozen-screen + crosshair activation (`0 ms` wait) from background mask dimming (`190 ms` double-press observation window, cleared immediately on pointer motion or click) across Windows and macOS so single-press selection is instant while double-pressing into Quick Translate never flashes a dark screen, and replaced Windows' `O(N²)` blocking `Window.all()` queries with a `< 0.2 ms` single-pass non-blocking Win32/DWM Z-order walk immune to hung background apps. [Release notes](docs/releases/v2.0.2.md)
- **Windows and Mac 2.0.1** — Switched macOS screen capture to a native `ScreenCaptureKit` (`SCScreenshotManager`) helper with `showsCursor = NO` so the mouse pointer is never frozen into screenshots, and cut macOS hotkey-to-selection latency by removing the 260 ms single-press hold, replacing `O(N²)` `WindowServer` window queries with a `< 0.3 ms` single-pass snapshot + `Accelerate` `vImage` SIMD pixel unpack, pre-warming `replayd` XPC on granted startup, and revealing the cursor's display first on multi-monitor setups. [Release notes](docs/releases/v2.0.1.md)
- **Windows, Mac and Android 2.0.0** — Moved desktop PP-OCRv6 onto a dedicated worker thread to eliminate first-capture and post-idle UI freezes, cut macOS OCR memory between captures (~1170 MB → ~140 MB) by disabling the ORT CPU arena, rebuilt Android around a single screen-recording entry with touch-through live translation and color-compensated 80% patches, and included mixed-language name/hashtag translation and trailing-emoji alignment fixes. [Release notes](docs/releases/v2.0.0.md)
- **Windows and Mac 1.5.7** — Mixed-language screenshots such as Japanese and English no longer skip English names, bilingual lines or `#hashtags`, with both cloud and local offline engines. Fixed lines ending in an emoji being wrongly right-aligned. [Release notes](docs/releases/v1.5.7.md)
- **Windows and Mac 1.5.6** — Translates people's names, object/item names, and product/brand/game titles by default (only skipping code, commands, paths, URLs, emails, `@handles`, version strings, and numbers with units), adds an opt-in **Keep proper nouns and names untranslated** setting across desktop (12 languages) and Android, and fixes offline `Hy-MT3-1.8B` skipping slash-separated ordinary words like `Sword/Shield` or `Yes/No`. [Release notes](docs/releases/v1.5.6.md)
- **Windows and Mac 1.5.5** — Fixed dense UI card alignment (preventing narrow headings above wider descriptions from dropping or pushing body lines to the center, eliminating left-margin jitter, and keeping bordered low-contrast input placeholders at natural font size and fill) and removed partial block-level `LiveCache` splicing so repeat/scrolled captures always translate and lay out cleanly in reading order. [Release notes](docs/releases/v1.5.5.md)
- **Windows and Mac 1.5.4** — Automatically resets stale macOS Screen Recording and Input Monitoring TCC grants on packaged build updates when ad-hoc signatures change (eliminating the "switch already ON yet stuck without permission" loop while automatically stepping aside once Developer ID signing is enabled), and adds a manual **Reset** button in Settings and the permission prompt. [Release notes](docs/releases/v1.5.4.md)
- **Windows and Mac 1.5.3** — Unified local (`Hy-MT3-1.8B`) and cloud screenshot translation into a single smooth blur-to-sharp block-reveal animation, fixed `Alt` peek-restore transitions for local translations, and restored smooth capture mask, window-snap, and hint entrance animations alongside instant cold-start response. [Release notes](docs/releases/v1.5.3.md)
- **Windows and Mac 1.5.2** — Eliminated cold-start first-capture UI lag by deferring OCR/model warm-up until after overlays appear and lazy-loading heavy modules while keeping idle memory and VRAM minimal. [Release notes](docs/releases/v1.5.2.md)
- **Windows and Mac 1.5.1** — Accelerated local offline translation end-to-end with a direct `TCP_NODELAY` loopback transport, concurrent hotkey pre-warming, KV-cache prefix reuse, and fast-first micro-batching. [Release notes](docs/releases/v1.5.1.md)
- **Windows and Mac 1.5.0** — Added built-in desktop **local offline translation** powered by Tencent Hunyuan `Hy-MT3-1.8B` (`1.26 GB` on-demand download or `.gguf` import) with Vulkan / Metal / CPU support and automatic 5-minute idle VRAM release to `0 MB`, and fixed `Space` page-turn recapturing. [Release notes](docs/releases/v1.5.0.md)

<details>
<summary>Earlier releases (1.1.0 – 1.4.16)</summary>

- **1.4.15 – 1.4.16** — Moved double-press quick translation into a dedicated compact floating window (`quick.html`) with no full-screen mask (staying open while you scroll or click behind it), and fixed lingering transparent overlays after `Esc` dismiss on multi-monitor setups. [v1.4.16](docs/releases/v1.4.16.md) · [v1.4.15](docs/releases/v1.4.15.md)
- **1.4.14** — Fixed macOS permission modal lockup on double-press after fresh install/update and hardened Windows multi-monitor Save dialogs. [Release notes](docs/releases/v1.4.14.md)
- **1.4.13** — Redesigned quick-translate to float near the cursor with an opaque card, zero double-press flash, and smooth dragging. [Release notes](docs/releases/v1.4.13.md)
- **1.4.12** — Cut idle RAM/VRAM usage (auto OCR session unload, zero persistent screen buffers), sped up layout/dragging, and added multi-language block caching. [Release notes](docs/releases/v1.4.12.md)
- **1.4.11** — Hardened Windows overlay Z-order, reveal fallback, and self-healing across GPU restarts and sleep/resume. [Release notes](docs/releases/v1.4.11.md)
- **1.4.10** — Added double-click collapsible pin tiles, Alt/Option original-image pinning, a streamlined toolbar with an Auto-translate toggle, and the `?` compact shortcut guide. [Release notes](docs/releases/v1.4.10.md)
- **1.4.9** — Added downloadable Apple Silicon Mac DMG/ZIP packages and in-app Mac update checks/downloads. [Release notes](docs/releases/v1.4.9.md)
- **1.4.8** — Hardened Windows keyboard/IME handling and Space key lease recovery. [Release notes](docs/releases/v1.4.8.md)
- **1.4.7** — Improved vertical manga speech-bubble layout with 90°-rotated balanced word-preserving columns and faster CPU OCR. [Release notes](docs/releases/v1.4.7.md)
- **1.4.6** — Fixed extra click previously required to scroll after capture; progress bar appears only during active translation. [Release notes](docs/releases/v1.4.6.md)
- **1.4.5** — Added OCR-only mode (disable auto-translate), copy recognized text, same-language auto-skip, and visible selection frame while holding Space. [Release notes](docs/releases/v1.4.5.md)
- **1.4.4** — Bundled the Microsoft VC++ x64 runtime beside the Windows app and added startup diagnostics. [Release notes](docs/releases/v1.4.4.md)
- **1.4.3** — Switched default Windows shortcut to **Win + Space** (once for capture, twice for typed translation). [Release notes](docs/releases/v1.4.3.md)
- **1.4.2** — Prevented long translations from covering adjacent captions, columns, or icons; hover over ellipses to read full text. [Release notes](docs/releases/v1.4.2.md)
- **1.4.1** — Added target-language picker to replies and typed translation; desktop pins land neatly in the top-left corner. [Release notes](docs/releases/v1.4.1.md)
- **1.4.0** — Holding **Alt** on desktop now reveals the original from top to bottom. Android no longer needs the system accessibility button; tap the app icon to open the floating panel. [Release notes](docs/releases/v1.4.0.md)
- **1.3.9** — Swapped **Space** and **Alt** on desktop: hold Space to use the app underneath, hold Alt to see the original. Double-click a selection to copy it as an image. System screenshots and screen recording work while translating on Android. [Release notes](docs/releases/v1.3.9.md)
- **1.3.8** — Brought back full-screen translation on Android. Scrolling and taps pass through, and the new screen is translated when you stop. The panel and capsule are smaller. [Release notes](docs/releases/v1.3.8.md)
- **1.3.7** — Added 12 interface languages on desktop, switchable from the tray menu, and a prompt to sign in again when a ChatGPT login expires. [Release notes](docs/releases/v1.3.7.md)
- **1.3.6** — Added a frosted-glass floating panel and live translation on Android, reading text directly from ordinary app screens. [Release notes](docs/releases/v1.3.6.md)
- **1.3.5** — Added accessibility mode and the "翻译屏幕 (Translate screen)" and "快捷回复 (Quick reply)" Quick Settings tiles on Android, with nothing running while idle. (Accessibility mode was removed in 2.0.0.) [Release notes](docs/releases/v1.3.5.md)
- **1.3.4** — Reply and typed translation wait longer after you pause, so they no longer start before you finish writing. [Release notes](docs/releases/v1.3.4.md)
- **1.3.3** — Hold a key to use the app underneath while capturing, and right-click to exit, on desktop. Android gained a long-press menu, an exit option and automatic power-saving shutdown. Switched to lava-red accents. [Release notes](docs/releases/v1.3.3.md)
- **1.3.2** — Added the Android app: tap the floating button to translate the whole screen in place, with the reply assistant and typed translation. Introduced the lava icon. [Release notes](docs/releases/v1.3.2.md)
- **1.3.1** — Long translations reflow instead of overlapping, list markers stay intact, and ordinary words are no longer split. [Release notes](docs/releases/v1.3.1.md)
- **1.3.0** — Added typed translation (press the shortcut twice), ChatGPT sign-in, one API key box that detects the provider, and update checks in the tray menu. [Release notes](docs/releases/v1.3.0.md)
- **1.2.0** — Put every translation service on one settings page, added Gemini, made many models 2–4× faster by skipping "thinking", and opened Settings on a tray double-click. [Release notes](docs/releases/v1.2.0.md)
- **1.1.1** — Released the source under the MIT license and fixed the shortcut going dead after a translation engine error. [Release notes](docs/releases/v1.1.1.md)
- **1.1.0** — First public release (Windows): in-place screenshot translation, local OCR with vision-model correction, reply assistant, bring-your-own API key, and automatic updates. [Release notes](docs/releases/v1.1.0.md)

</details>

## Why LavaTranslate

<p align="center">
  <img src="docs/images/compare-wiki.png" alt="Original Wikipedia page on the left and LavaTranslate's in-place translation on the right">
</p>
<p align="center">
  <sub><b>In-place layout preservation:</b> original page (left) vs. LavaTranslate overlay (right) — matching font size, bold weight, link colors, alignment, and text wrapping around the embedded video card. · <a href="docs/media/watch-en.md">▶ 0:00 in the 60s demo</a></sub>
</p>

Most screenshot translators dump a list of sentences into a separate box, forcing your eyes to jump back and forth. LavaTranslate puts every translated paragraph **directly where the original stood**:

- **Exact visual fidelity.** Each line matches the original font size (measured from actual stroke height), text color (robust to ClearType color fringes), bold or regular weight, and left/center/right alignment. Paragraphs wrapped around images keep their shape, and long translations never spill over neighboring columns or captions (hover over an ellipsis to read the full block).
- **Icons and technical tokens stay untouched.** Arrows, stars, list badges, folder paths, code snippets, commands, URLs, `@handles`, and brand names are preserved instead of painted over.
- **On-device OCR + vision or offline translation.** PaddleOCR PP-OCRv6 runs locally (DirectML GPU with CPU fallback on Windows; CPU on Mac). Cloud vision models inspect the screenshot itself to fix OCR mistakes and merge wrapped lines; or run 100% offline with the built-in `Hy-MT3-1.8B` engine.
- **Fast and light.** Cold-start capture opens immediately with zero warm-up lag, blocks stream in with a unified blur-to-sharp reveal, and idle OCR/LLM sessions unload automatically so background RAM and VRAM return to near zero.

<p align="center">
  <img src="docs/images/compare-github.png" alt="Before and after in-place translation on a GitHub repository page">
</p>
<p align="center">
  <sub><b>Dense UI &amp; code preservation (GitHub):</b> navigation tabs, commit summaries, and sidebar labels translate cleanly in place while icons, folder paths (<code>.agents/skills/launch</code>), code tokens (<code>window.open</code>), PR numbers (<code>#333215</code>), and brand names stay untouched.</sub>
</p>

### Vertical text & manga speech bubbles

LavaTranslate detects upright vertical CJK text as well as rotated signs and spines. Inside comic speech bubbles, it detects the continuous bubble boundary and available margins:

- CJK targets stay upright vertical (top-to-bottom, right-to-left columns).
- Horizontal target languages (English, French, German, Arabic, Thai, etc.) rotate whole lines **90° clockwise** into balanced right-to-left columns, keeping whole words intact and staying strictly inside curved bubble outlines without covering artwork.

<p align="center">
  <img src="docs/images/compare-vertical.png" alt="Original vertical Japanese speech bubbles on the left and rotated balanced English columns on the right">
</p>
<p align="center">
  <sub><b>Vertical speech-bubble layout:</b> original upright Japanese dialogue (left) translated into 90°-rotated, word-preserving English columns (right) that flow right-to-left inside each curved bubble without touching the center artwork. · <a href="docs/media/watch-en.md">▶ 0:35 in the 60s demo</a></sub>
</p>

## Real-time subtitle translation (Desktop)

Watching unsubtitled foreign videos, livestreams, or meetings — or playing RPGs and visual novels where dialogue appears line by line? Instead of pressing a capture hotkey for every sentence, **pin any screen region once** and let LavaTranslate monitor and stream translations continuously:

- **One-click entry, `🔒` 100% mouse click-through by default.** Select any subtitle or dialogue area and click the **Live subtitle translation** button on the capture toolbar (or press **F4** on Windows, **⌘ L** on Mac). The dark capture mask disappears immediately while the pinned region and subtitle bar enter `🔒` Locked mode — every click, hover, and scroll passes **100% unobstructed** to the underlying video player or game, reusing the initial captured frame for an instant first caption.
- **Hover to preview · Drag the lock pill to move · Click to unlock and resize:**
  - **Hover dashed preview:** While locked, the capture border fades away for zero visual clutter. Move your cursor onto the non-activating (`WS_EX_NOACTIVATE` / `NSPanel`) corner `🔒` lock pill to immediately highlight the monitored region with a **dashed orange outline**.
  - **Unified drag-to-move:** Drag the `🔒` lock pill directly (without even unlocking first) to glide the entire translation region and floating subtitle bar together to a new spot on screen.
  - **Click `🔓` to fine-tune:** Click the lock pill to reveal 8-direction region resize handles, independently move or widen the subtitle bar, or switch target language, pause/resume, and close (double-click the region to re-lock).
- **Instant dual-mode switching & Settings pre-configuration:**
  - **Floating Subtitle Bar (`Detached`, default):** Keeps the monitored region completely clear while streaming live tokens into a frosted-glass caption bar underneath, with one-click **Bilingual** toggle and **font-size scaling (`14–34 px`)** — ideal for movies, videos, and streams.
  - **In-Place Overlay (`Overlay`, matched font-size full-text display):** Automatically detects the actual font size and background/text colors of the covered region, and **streams the entire translated text completely at that exact same font size** without squeezing into narrow OCR slots or truncating with ellipses (auto-expanding vertically when multi-line translations exceed the selected region's height, backed by OS-level self-excluded native ROI capture — Win32 GDI `BitBlt` + `WDA_EXCLUDEFROMCAPTURE` on Windows 10 2004+, and `ScreenCaptureKit` `sourceRect` + process-level `SCContentFilter` exclusion on macOS — **guaranteeing the overlay never re-captures its own rendered translation**), ideal for embedded subtitles, game dialogue boxes, and scrolling chat.
  - Open **Settings → Overview → Subtitle translate** (or **Settings → Translation → Subtitle translation**) anytime to view the interactive guide and pre-configure your default display mode, bilingual captions, font size, and slow-typing debounce.
- **Unified 3-stage adaptive stabilizer across three dynamic scenarios:**
  1. **Hard-cut video subtitles (`0 ms` commit):** Combines `< 0.1 ms` subsampled pixel-diff gating, a stroke-edge gradient signature gate (ignoring 60fps background camera motion when subtitle glyphs haven't changed), and a `400 ms` inter-line blank-frame hold for flicker-free transitions.
  2. **Typewriter RPG / visual-novel dialogue (smart tail-settle debounce):** Automatically detects prefix-growing lines and waits `280 ms` for typing to settle (committing immediately on terminal punctuation, with a one-click `480 ms` **Slow typing** toggle for retro games) so half-printed sentences are never re-translated repeatedly.
  3. **Scrolling live chat & captions (`0 ms` block memory reuse):** Matches grouped OCR paragraphs against a session-scoped `SessionBlockMemory` (tolerant to minor OCR jitter) so previously translated chat lines reposition in `0 ms` while only newly arrived lines are translated. Works seamlessly with both fast cloud models and local offline **`Hy-MT3-1.8B`** low-latency streaming (with a 2-sentence sliding context window for pronoun consistency).

<p align="center">
  <img src="docs/images/live-subtitle.png" width="832" alt="Left: Locked click-through floating subtitle bar with corner mini lock capsule; Right: Unlocked adjustment mode with dashed orange region frame, bilingual subtitle bar, and live control toolbar">
</p>
<p align="center">
  <sub><b>Real-time pinned-region subtitle translation:</b> default <code>🔒</code> Locked mode (left) passes 100% of mouse clicks straight through to the underlying app while keeping a subtle corner lock pill (hover to preview the dashed region, drag the pill to move the region directly); clicking the pill enters <code>🔓</code> Unlocked mode (right) with 8-direction resize handles, <b>Bilingual</b> captions, font-size controls, and instant <b>Floating Subtitles ⇄ In-Place Overlay</b> switching.</sub>
</p>

## Local offline translation (Desktop)

Translate screenshots, stream live pinned-region subtitles, write bilingual replies, and use double-press quick translation **completely offline with no API key** on Windows and Apple Silicon Mac:

- **One-switch setup, bundled engine.** The installer includes a trimmed `llama.cpp` (`llama-server`, ~12 MB) runtime with zero driver or Python setup. Flip on **Enable local translation** on **Overview** or at the top of **Translation service** to download Tencent Hunyuan **`Hy-MT3-1.8B`** (`Q4_K_M`, 1.26 GB) on demand (with HTTP resume and SHA-256 verification), or click **Import existing model** to select a local `.gguf` file.
- **Hardware acceleration & zero idle VRAM.** Runs on Vulkan GPU (with automatic CPU fallback) on Windows and Metal on Apple Silicon Mac. Uses ~1.4–1.6 GB VRAM/RAM while actively translating and **automatically unloads back to `0 MB` after 5 minutes of inactivity** (staying pinned warm throughout active live subtitle sessions and resuming idle release once closed), or immediately via **Free VRAM** / **Delete model**.
- **Seamless switching.** Turn the switch off anytime to jump straight back to your saved ChatGPT or cloud API configuration.
- **Local vs. cloud vision.** Because `Hy-MT3-1.8B` is text-only, it groups local OCR lines geometrically into paragraphs and translates from OCR text alone. When translating scripts outside local OCR (such as Korean) or stylized graphics where pixel inspection corrects OCR errors, switch to a cloud vision model.

<p align="center">
  <img src="docs/images/local-offline.png" width="760" alt="LavaTranslate Overview with local offline Hy-MT3-1.8B enabled and resource footprint Tips popover open">
</p>
<p align="center">
  <sub><b>Overview with local offline mode active:</b> status tiles highlight <b>Region translate</b>, <b>Hy-MT3-1.8B</b>, target language, and on-device OCR; the interactive <b>Tips</b> popover details the ~12 MB bundled engine, 1.26 GB resumable download, and automatic 5-minute idle release to 0 MB VRAM. · <a href="docs/media/watch-en.md">▶ 0:40 in the 60s demo</a></sub>
</p>

## Reply assistant

Once you read the other person's message, LavaTranslate helps you answer right away.

<img src="docs/images/reply.png" width="480" align="right" alt="Translated chat screenshot with the v1.5.3 toolbar and Reply assistant showing translation and back-translation">

- When a screenshot is a **chat, DM, comment thread, or email**, the reply box opens automatically under the toolbar once translation finishes (toggle in **Settings → Translation**). Press <kbd>R</kbd> to open or hide it anytime.
- Write in your own language; translation starts after a short pause (or immediately on <kbd>Enter</kbd>). **Auto** (`✨`) targets the language detected on screen, or open the language menu to pick any other language for the current screenshot.
- Choose a tone: **Match**, **Formal**, or **Casual**. The model reads the conversation on screen to match register and forms of address.
- A **back-translation** underneath translates your draft back into your language so you can double-check the exact meaning before sending.
- <kbd>Enter</kbd> copies and closes so you can paste straight into the chat. **Ctrl + Enter** (Mac: **⌘ + Enter**) copies without closing, **Shift + Enter** adds a new line, and **↑ / ↓** recall previous replies.

*In the screenshot: the translated chat selection sits above the streamlined v1.5.3 toolbar (with Reply active) and the reply composer showing tone pills, translated output, and back-translation. ([▶ 0:24 in the 60s demo](docs/media/watch-en.md))*

<br clear="right">

## Type to translate

Press your capture shortcut **twice** (**Win + Space** on Windows, **Option + Space** on Mac) to open a **dedicated compact floating window** right near your cursor — with **no full-screen dark mask** and no secondary-monitor takeover:

- **Stays live and unobtrusive.** Everything outside the card stays 100% interactive — scroll documents, hover links, watch video, or copy text from underlying apps while the card stays floating on top.
- **Draggable & persistent.** Drag the header, footer, or frame to move it anywhere (including across monitors). Double-press the shortcut again to re-focus without losing your draft; press <kbd>Esc</kbd>, click `×`, or press <kbd>Enter</kbd> to copy and close.
- **Bidirectional Auto mode.** **Auto** (`⇄`) translates between your interface language and your last-used foreign language; pick a fixed target language from the menu to remember it across sessions. Works with both cloud models and local `Hy-MT3-1.8B`.

<p align="center">
  <img src="docs/images/quick.png" width="600" alt="Compact solid opaque quick-translate floating window hovering directly over a bright webpage without any fullscreen dark mask">
</p>
<p align="center">
  <sub><b>Maskless compact floating window:</b> hovers cleanly over underlying apps with a solid dark surface, bidirectional <b>Auto</b> language routing (<code>Simplified Chinese ⇄ English</code>), tone pills, and back-translation. · <a href="docs/media/watch-en.md">▶ 0:31 in the 60s demo</a></sub>
</p>

## Desktop pins, OCR-only mode & toolbar

### Pin screenshots to your desktop

Press **F3** (Mac: **⌘ T**) to float any translated selection onto your desktop — or hold **Alt** (Mac: **Option**) while pinning (**Alt + F3** / **Option + ⌘ T**, or Alt-click the pin button) to pin the **original untranslated image**.

- New pins glide to the top-left corner of the current display, staggered neatly so they never stack blindly on top of each other.
- Drag to move, **scroll to zoom** (30%–400%), hold **Space** (or the hover eye button) to peek at the original text, and click the pin icon to toggle **Always on top**.
- **Double-click a pin to collapse it into a compact 56 × 56 draggable tile**; double-click again to restore its previous zoom size. **Right-click or press Esc to close.**

<p align="center">
  <img src="docs/images/pin.png" width="680" alt="Expanded translated desktop pin with hover toolbar and 110% zoom badge on the left, and its double-click collapsed 56x56 compact tile on the right">
</p>
<p align="center">
  <sub><b>Desktop pinning &amp; collapsible tiles:</b> expanded pin (left) showing the hover toolbar (<b>Peek original</b>, <b>Copy text</b>, <b>Always on top</b>, <b>Close</b>) and <code>110%</code> zoom indicator; double-clicking collapses it into a draggable <code>56 × 56</code> tile (right) and double-clicking again restores it. · <a href="docs/media/watch-en.md">▶ 0:16 in the 60s demo</a></sub>
</p>

### Streamlined toolbar, OCR-only mode & shortcut guide

- **OCR-only mode & same-language skip.** Uncheck the **Auto-translate** box beside the language picker (or in **Settings → Translation**) to use LavaTranslate as an instant offline OCR extractor — copy recognized text with **Alt + C** (`Option + C`), or click **Translate** manually whenever you need a translation. Selections already in your target language skip redundant translation automatically.
- **Built-in shortcut reference.** Hover over the **`?`** button next to Close anytime to view all capture actions without memorizing hotkeys.

<p align="center">
  <img src="docs/images/toolbar-help.png" width="560" alt="Streamlined v1.5.3 capture toolbar with the built-in shortcut guide popover open">
</p>
<p align="center">
  <sub><b>Selection toolbar &amp; <code>?</code> shortcut guide:</b> from left to right — status &amp; target language picker, <b>Auto-translate</b> checkbox, <b>Translate / Reply / Side-by-side compare</b>, <b>Copy OCR text / Copy translation / Copy image / Live region translate / Pin / Save</b>, and <b>Settings / <code>?</code> Shortcut guide / Close</b>.</sub>
</p>

## Setup: local offline, ChatGPT sign-in, or any API key

On Windows, double-click the tray icon. On Mac, choose **Settings** from the menu bar icon. Open **Translation service** to choose how you want to translate. The desktop interface follows your system language by default and supports 12 interface languages under **Settings → General**.

- **Local offline (`Hy-MT3-1.8B`)** — Toggle **Enable local translation** at the top of the page. No account or API key needed.
- **ChatGPT Plus / Pro** — Click **Sign in with ChatGPT** to use your ChatGPT subscription instead of an API key (OpenAI's official sign-in flow for open-source apps).
- **Any API key** — Paste a key and click **Detect and save**. LavaTranslate identifies the provider from the key format (`AIza…` Gemini, `sk-ant-…` Claude, `sk-or-…` OpenRouter, `sk-proj-…` OpenAI, Zhipu, and Doubao), or by probing DeepSeek, OpenAI, Qwen, and Kimi. For relays and local servers (Ollama, LM Studio, etc.), expand **Use a relay or custom endpoint** and fill in the base URL, or click **Import from this PC** to pull an existing configuration from Codex or CC Switch.

Pick a model (sorted by estimated cost per 1,000 screenshots, with **Pick**, **Fast**, and **Text only** badges) and click **Test**. Every configured provider is kept as a one-click chip under **Saved**, and step-by-step key instructions appear at the bottom of the page.

<p align="center">
  <img src="docs/images/settings-service.png" width="760" alt="LavaTranslate v1.5.3 Translation service settings page showing local offline toggle, ChatGPT sign-in, API key auto-detection, saved provider chips, and model pricing table">
</p>
<p align="center">
  <sub><b>Translation service settings (v1.5.3):</b> test bar, one-switch local offline card, ChatGPT sign-in, auto-detect API key field with local import, saved provider chips, and model list ranked by estimated cost per 1,000 screenshots. · <a href="docs/media/watch-en.md">▶ 0:47 in the 60s demo</a></sub>
</p>

**Cloud & custom providers**

| Provider | Get a key | Fast recommended models | Notes |
| --- | --- | --- | --- |
| ChatGPT Plus / Pro | Sign in — no key | `gpt-6-luna`, `gpt-5-mini` | Uses your subscription quota. |
| Gemini | [Google AI Studio](https://aistudio.google.com/apikey) | `gemini-3.5-flash-lite` | Free tier available (free-tier data may be used by Google). Needs a proxy in mainland China. |
| OpenAI | [OpenAI Platform](https://platform.openai.com/api-keys) | `gpt-6-luna`, `gpt-5-mini`, `gpt-5-nano` | ChatGPT plans do not include API credit. |
| DeepSeek | [DeepSeek Platform](https://platform.deepseek.com/api_keys) | `deepseek-flash` | Vision-capable, ~1 s to first token, half price off-peak. |
| Qwen (Alibaba Cloud) | [Model Studio](https://bailian.console.aliyun.com/?tab=model#/api-key) | `qwen3.8-flash` | Free quota for new users. |
| Zhipu GLM | [BigModel](https://bigmodel.cn/usercenter/proj-mgmt/apikeys) | `glm-4.6v-flash` | Free vision model (one concurrent request). |
| Kimi | [Kimi Platform](https://platform.kimi.com/console/api-keys) | — | Direct access in China. |
| Doubao (Volcano Engine) | [Ark console](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) | `doubao-seed-2.0-mini` | Free quota for new users. |
| Claude | [Claude Console](https://platform.claude.com/settings/keys) | `claude-haiku-4-5` | API key only — Anthropic does not allow third-party apps to use Claude Pro/Max logins. Uses Anthropic's OpenAI-compatible endpoint. |
| OpenRouter | [OpenRouter](https://openrouter.ai/settings/keys) | — | One key for many vendors. |
| Custom | — | — | Any OpenAI-compatible endpoint: relays, Ollama, LM Studio, etc. |

LavaTranslate automatically asks cloud models to disable "thinking" mode (using each provider's native parameter, with automatic fallback), cutting latency 2–4× on reasoning-capable flash models. Text-only models still work by translating OCR text without visual OCR correction.

## Shortcuts

| Desktop action | Windows | macOS |
| --- | --- | --- |
| Start a capture | **Win + Space** or click the tray icon | **Option + Space** or menu bar → **Translate screenshot** |
| Pin region for live subtitle translation | Select region, then **F4** (or Live toolbar icon) | Select region, then **⌘ L** (or Live toolbar icon) |
| Type to translate (floating window) | Press capture shortcut twice | Press capture shortcut twice |
| Open Settings | Double-click the tray icon | Menu bar → **Settings**, or **⌘ ,** while active |
| Peek at the original (pauses translation) | Hold **Alt** | Hold **Option** |
| Interact with / scroll app underneath | Hold **Space** (supports `PageUp` / `PageDown` / arrows) | Hold **Space** |
| Switch overlay / side-by-side view | **Tab** | **Tab** |
| Open / focus Reply assistant | **R** | **R** |
| Translate / translate again | **Ctrl + R** or **F5** | **⌘ R** or **F5** |
| Copy all translations / recognized text | **Ctrl + C** / **Alt + C** | **⌘ C** / **Option + C** |
| Copy / save translated image | **Ctrl + Shift + C** / **Ctrl + S** | **⌘ Shift C** / **⌘ S** |
| Pin translated / original image | **F3** / **Alt + F3** | **⌘ T** / **Option + ⌘ T** |
| Exit capture | **Right-click** or **Esc** | **Right-click** or **Esc** |

- Drag to select a region, or click to snap to a window. Drag the selection or its handles to move or resize it.
- Hold **Space** to scroll or turn pages in the underlying app (the selection frame stays visible); release **Space** to recapture and re-translate the same area automatically.
- Click a single block to copy its translation. Press **Enter** to copy all translations and close. Double-click the selection to copy it as an image and close; hold **Alt** (Mac: **Option**) while double-clicking to copy the original image.
- On a desktop pin: drag to move, scroll to zoom, hold **Space** to peek at the original, **double-click to collapse/expand as a 56 × 56 tile**, and **right-click or press Esc to close**.

## macOS (Apple Silicon)

Download the DMG above and drag **LavaTranslate** into **Applications**.

- **Permissions:** On first capture, allow **Screen & System Audio Recording** under **System Settings → Privacy & Security** (quit with **⌘ Q** and reopen if prompted). **Input Monitoring** is optional and only required for holding **Space** to scroll the app underneath.
- **Local offline translation:** Apple Silicon Macs run `Hy-MT3-1.8B` natively with **Metal** hardware acceleration via the bundled `llama-server`.
- **Signing & updates:** Default Mac builds use ad-hoc signing and are not Apple-notarized, so macOS security prompts still apply. In-app updates check GitHub Releases and download the new ZIP automatically; click **Show update package**, unzip it in Finder, quit LavaTranslate, and replace it in **Applications**. Older previews (`≤ 1.4.8`) require one manual upgrade first.

To run or package from source on an Apple Silicon Mac (native `arm64` Node.js 22.18+):

```bash
npm ci
npm run models   # downloads PP-OCRv6 (~30 MB) and darwin-arm64 llama-server
npm run dev
```

Use `npm run pack:mac` for a local `.app` or `npm run dist:mac` for a DMG and ZIP. See the [Mac setup and troubleshooting guide (Chinese)](docs/MACOS.md) for details.

## Android

Get the APK from [Download and install](#download-and-install).

- **One button to start.** Open the app, tap **打开悬浮球 (Show the orb)** and accept Android's screen-recording prompt; a small orb appears at the edge of the screen. The "翻译屏幕 (Translate screen)" Quick Settings tile translates the current screen directly.
- **Tap to translate.** Tap the orb to translate the current screen. Translations blend into the page with its own layout and colors. Touch the screen or tap the orb again to dismiss them; scrolling and taps go through to the app. Every screen is recognized and translated afresh; old translations are never reused.
- **Auto-translate (optional, off by default).** Turn it on from the orb's menu or the app's home page, then scroll as usual: new content is translated whenever you stop. Tap the orb to pause or resume.
- **Floating orb.** Its ring shows progress, and the orb turns orange when the translation is ready. Long-press for the menu (translate again, auto-translate, language, reply, copy, settings, close). Choose small, medium or large.
- **One-time guide.** Each feature is explained once, the first time you use it. Turn the guide off or replay it in **更多设置 (More settings)**.
- **Reply assistant.** Write in your own language to get a reply in the other person's language with a back-translation. The "快捷回复 (Quick reply)" tile translates typed text directly.
- **Turn it back on after locking.** Recent Android versions end screen recording when the phone locks; tap the orb after unlocking.
- **On-device text recognition, low battery use.** PP-OCRv6 runs on the phone. Screen recording stops 5 minutes after you pause auto-translate, and the app quits after a long idle period.
- **In-app updates.** Checks for new releases automatically, downloads APKs over Wi-Fi, and installs with one tap.

## Privacy

- **Local offline mode (Desktop):** Both OCR and `Hy-MT3-1.8B` translation run **100% on your device** — no screenshots, text, or replies leave your computer. Network access is only used once if you choose to download the `1.26 GB` weights (or import a local `.gguf` file completely offline).
- **Cloud mode:** OCR still runs locally on your device. Only the selected region (image and recognized text) or the text you type into Reply / Quick Translate is sent directly to the translation service you configured. Recent replies are stored locally for arrow-key recall.
- **Credential storage:**
  - **Windows** encrypts API keys and ChatGPT tokens via Electron's `safeStorage` (DPAPI) when system encryption is available.
  - **Android** encrypts API keys with a key backed by Android Keystore.
  - **macOS** stores credentials in local `settings.json` with mode `0600` (masked in Settings UI, no Keychain prompts). Keep this file private; upgrading from older Keychain previews requires re-entering your key once.

## Updates

**Windows installer**

- Checks GitHub Releases **20 seconds after startup and every 4 hours thereafter** (or manually via tray menu → **Check for updates** / **Settings → About**).
- Downloads differential blockmap updates quietly in the background.
- When ready, notifies you and shows **Restart & update to vX** in the tray menu and **About** page — or installs automatically the next time you quit. Automatic checks can be turned off under **Settings → About**.

**macOS** checks and downloads ZIP updates in-app (unzip and replace in **Applications** via Finder after quitting). **Android** checks its own update manifest and installs new APKs in-app.

## FAQ

**Can I use LavaTranslate completely offline without an API key?**
Yes on Windows and Apple Silicon Mac. Open **Settings → Overview** or **Translation service** and toggle **Enable local translation** to use Tencent Hunyuan `Hy-MT3-1.8B` locally (1.26 GB one-time download or `.gguf` import). It accelerates via Vulkan / Metal (falling back to CPU automatically) and releases VRAM back to `0 MB` after 5 minutes idle.

**Can I use my ChatGPT / Codex subscription?**
Yes, with ChatGPT Plus or Pro: go to **Settings → Translation service → Sign in with ChatGPT**. Translations count against your plan's usage. Claude Pro/Max logins cannot be used because Anthropic prohibits third-party apps from using claude.ai subscriptions — Claude requires an API key.

**The translation feels slow.**
Pick a smaller cloud model marked **Fast** (reasoning models spend extra seconds thinking before writing), or enable the local `Hy-MT3-1.8B` model if you have a Vulkan-capable GPU or Apple Silicon Mac.

**Which languages are supported?**
Local PP-OCRv6 recognizes 50 languages including Chinese, Japanese, English and other Latin scripts, Cyrillic, and more. Cloud vision models also read scripts outside local OCR (such as Korean) straight from the screenshot. You can translate into any of the 14 languages on the toolbar (including Simplified/Traditional Chinese, English, Japanese, Korean, French, German, Spanish, Russian, Portuguese, Italian, Vietnamese, Thai, and Arabic).

**How do I uninstall on Windows?**
Open **Windows Settings → Apps → LavaTranslate → Uninstall**. If you downloaded the local offline model, you can delete it beforehand via **Delete model** in Settings (or remove the app's local data directory).

## Build from source

Requirements: Windows 10/11 x64, Node.js 22+, and Python 3 with `onnx` (optional, patches the OCR recognition model with `ArgMax` for faster inference). Windows packaging downloads and verifies a pinned Microsoft VC++ x64 runtime beside the executable (first build requires internet; cached afterwards). See [runtime preparation and diagnostics](docs/DEVELOPMENT.md#windows-运行库与启动诊断).

```bash
npm install
npm run models   # download PP-OCRv6 (~30 MB) and the bundled llama-server runtime
npm run dev      # run in development mode
npm run dist     # build the Windows NSIS installer into dist/
```

For Apple Silicon Macs, see [docs/MACOS.md](docs/MACOS.md). For Android builds, layout/local-model internals, and test suites, see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

The desktop app is built with Electron, React, and Motion, running local [PaddleOCR PP-OCRv6](https://github.com/PaddlePaddle/PaddleOCR) via ONNX Runtime and optional offline [Tencent Hunyuan Hy-MT3-1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF) inference via bundled [llama.cpp](https://github.com/ggml-org/llama.cpp).

## License

[MIT](LICENSE) © 2026 chengcczzjj

---

<p align="center">Bug reports and ideas: <a href="https://github.com/chengcczzjj/LavaTranslate/issues">Issues</a></p>
