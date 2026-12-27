# Third-party notices

本项目的构建产物组合了以下第三方组件：

- [retrom-project/miniJVM](https://github.com/retrom-project/miniJVM)，固定到 `d4225dd17f27a0a1475aaf4db4de6cd6814bdba5`（pthread 安全点与主线程代理排空、UTF-8 `PrintStream` 子串、每线程类加载深度、SoundFont 音频生命周期与 I/O 安全修复），基于 `digitalgust/miniJVM@ac94e62781deda037875ff69d78f272a327a72bc`。其顶层 LICENSE 声明 `/minijvm/java/` 为 GPL-2.0，其余部分为 MIT License；分发时不能把整个仓库笼统视为 MIT。
- [retrom-project/freej2meOnMinijvm](https://github.com/retrom-project/freej2meOnMinijvm)，固定到 `b453b1a60717c821db7e35bf96b4f8a45a5b16b5`（独立 `Graphics2D` 上下文、多字号 16px J2F2 CJK 点阵字库与基线度量对齐、1:1 无模糊 NanoVG Canvas 贴图及线程纹理安全修复），基于 `digitalgust/freej2meOnMinijvm@c6af07fffde51fe1b1959f584376dec8d912d456`。上游和当前 fork 均未附带顶层 LICENSE，公开分发前应向原作者确认适配层授权。
- [retrom-project/freej2me-plus](https://github.com/retrom-project/freej2me-plus)，固定到 `80b03a30eb05d8f5f2a1f36968b78d8fe9745afe`（Canvas 重绘生命周期、`Form->Canvas` 缓冲清理、`VCENTER` 垂直锚点及 LCDUI 顶底栏布局与状态隔离修复），基于 `TASEmulators/freej2me-plus@f68a12052532487f9606ba566b981aff19cc8887`。FreeJ2ME 声明为 GPL-3.0-or-later，并包含采用 ObjectWeb ASM License 的 ASM 代码。
- [TinySoundFont](https://github.com/schellingb/TinySoundFont)，固定到 `853a0a171759f1ddba0de1442133a75912bbeffa`，MIT License。构建使用其 `tsf.h` 与 `tml.h`。
- [TimGM6mb.sf2](https://github.com/musescore/musescore-old/blob/0c1f25dc3cdd2f9332118fa221a344eb8f6ee702/mscore/share/sound/TimGM6mb.sf2)，取自 MuseScore old 固定提交；MuseScore 文档将其标注为 GNU GPL v2。该文件被打包进 `runtime.data`。
- [Emscripten](https://github.com/emscripten-core/emscripten) 3.1.46 编译工具链及其运行时输出。
- [FFmpeg](https://github.com/FFmpeg/FFmpeg) 固定到 `db69d06eeeab4f46da15030a80d539efb4503ca8`（n7.1.1）。音频转码器只启用 libavformat、libavcodec、libavutil、libswresample 与 AMR/AAC/MP3/WAV(ADPCM/PCM) 解码，不启用 GPL 组件、x264、网络或视频编码，构建报告为 LGPL-2.1-or-later。
- `scripts/verify-media.mjs` 的 250 ms AMR-NB 回归向量截取自 [freej2me-web](https://github.com/zb3/freej2me-web) 的 `web/libmedia/test/d3theme.amr`，仅用于测试，不进入发布资产。

`public/runtime/runtime.data` 会包含 miniJVM Java 运行库、FreeJ2ME Plus、miniJVM 适配层（含由 miniJVM 内置 SIL OFL-1.1 `NotoEmoji+NotoSansCJKSC-Regular.ttf` 在构建期光栅化生成的 12px 扩展点阵字库 `12txt_ext.bin` 与 16px 点阵字库 `16txt.bin`）以及 TimGM6mb.sf2；`audio-transcoder.wasm` 包含上述裁剪后的 FFmpeg 库。公开提供构建产物时，应一并提供/指向相应源码，完整保留版权和许可证文本并满足 GPL/LGPL 对应源代码义务。由于 `freej2meOnMinijvm` 缺少明确许可证，在授权确认前不应把本说明理解为公开再分发许可。

本文件仅记录依赖来源与已发现的授权信息，不构成法律意见。

构建仅物化适配层所需的字体、图像、配置和 shader；不打包 freej2meOnMinijvm 上游附带的游戏 JAR 或预编译 FreeJ2ME JAR。FreeJ2ME Plus 由上述固定源码重新编译。此过滤不改变适配层授权尚待明确的说明。
