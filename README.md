# j2me-web

[![Quality](https://github.com/retrom-project/j2me-web/actions/workflows/quality.yml/badge.svg)](https://github.com/retrom-project/j2me-web/actions/workflows/quality.yml)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933)](package.json)
[![WebAssembly](https://img.shields.io/badge/WebAssembly-pthreads%20%2B%20WebGL2-654FF0)](docs/ARCHITECTURE.md)

**开源、无 CheerpJ 依赖的 J2ME（Java ME / MIDP）浏览器运行时。**

`j2me-web` 将 [miniJVM](https://github.com/retrom-project/miniJVM) 编译为 WebAssembly（pthreads），结合 [FreeJ2ME Plus](https://github.com/retrom-project/freej2me-plus) 与适配层 [freej2meOnMinijvm](https://github.com/retrom-project/freej2meOnMinijvm)，在浏览器中直接运行标准 `.jar` 应用，并提供宿主无关的公共 ESM API 与可独立运行的本地 Demo 页面。

---

## 核心特性

- **纯开源 Wasm 运行链路**：基于 Emscripten + miniJVM + FreeJ2ME Plus 构建，无需 CheerpJ 或商业闭源运行时，支持 Docker 可复现构建。
- **2D 与 3D 渲染**：支持 CLDC/MIDP 2D、非标准分辨率及旋转配置、JAR 清单分辨率识别、`INTEGER_NEAREST` / `SHARP_FIT` / `SCALE2X` 缩放，以及 M3G（JSR-184）与 Mascot Capsule v3 的 WebGL2 硬件加速（支持软件回退）。
- **多格式音频**：内置 TinySoundFont（GM SoundFont）MIDI 合成与 Web Audio 播放；支持原生 WAV/PCM，以及通过独立 FFmpeg Wasm Worker 回退解码 AMR-NB、AMR-WB、AAC 与 MP3。
- **完整输入体系**：支持物理键盘、触屏虚拟按键（含持续长按与重复事件）、指针/触控转发与标准 Gamepad，暂停/失焦时自动释放按键状态。
- **安全的生命周期与存档**：基于 JVM GC 安全点实现真暂停/恢复；支持单机 `BROWSER`（按 JAR SHA-256 隔离的 IDBFS）与嵌入式 `HOST` 两种 RMS 存储模式，提供 `j2me-rms-bundle-v1` 二进制存档导入导出与变更检测。
- **独立宿主嵌入**：提供干净的状态机控制器、加载进度与多 MIDlet 入口选择事件、逻辑分辨率 PNG 截图、音量控制以及跨 frame 隔离加载，不污染全局 `window.Module`。

> **关于存档语义**：当前 checkpoint 保存的是游戏完整的 **RMS 文件树**（游戏内存档数据），而非 JVM 堆/线程执行快照；导入后仍需通过游戏自身菜单读档。详见 [docs/CHECKPOINTS.md](docs/CHECKPOINTS.md)。

---

## 架构概览

```text
Web 宿主 / Demo 页面 / JAR URL
          │
          ▼
   web/runtime-api.js          公共 ESM 入口（配置校验、缓存、音频、缩放、存储适配）
          │
          ▼
   web/runtime-controller.js   生命周期状态机、事件订阅、操作串行化
          │
          ▼
   Emscripten MEMFS / IDBFS    JAR 与 RMS 虚拟文件系统
          │
          ▼
   miniJVM (Wasm + pthreads) ─ WebLauncher ─ freej2meOnMinijvm ─ FreeJ2ME Plus
                                                                     ├── WebGL2 / Canvas
                                                                     └── Web Audio / FFmpeg Worker
```

更详细的分层边界、状态转换与安全点协议见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 环境要求

### 本地构建

- **Node.js** `>= 18`
- **Docker**（用于可复现编译 JDK 8 类库、Emscripten Wasm 运行时与 FFmpeg 音频转码器）
- **Git** 与 **curl**

### 浏览器运行

- 支持 WebAssembly Threads 与 `SharedArrayBuffer`（站点必须开启 Cross-Origin Isolation）
- 支持 **WebGL2** 与 **Web Audio**
- 推荐使用现代 Chromium / Chrome 内核浏览器

---

## 快速开始

```bash
# 1. 安装 Node 开发依赖
npm ci

# 2. 构建 Wasm 运行时与音频转码器（产物输出至 public/runtime/）
npm run build:runtime

# 3. 启动内置本地 Demo 服务（已配置 COOP/COEP 响应头）
npm run dev
```

启动后访问 [http://127.0.0.1:4173](http://127.0.0.1:4173)，选择本地合法获取的 `.jar` 文件即可运行。Demo 页面内置了分辨率/缩放切换、暂停/继续、触屏按键、全屏以及 `.j2mecp` 存档导入导出。

> **免责声明**：本仓库不分发任何商业 JAR 或受版权保护的游戏文件。`fixture/` 仅作为维护者本地可选目录（已被 `.gitignore` 忽略）；使用者请自行准备合法获取的 JAR 文件。

---

## 嵌入到你的 Web 应用

源码入口为 [`web/runtime-api.js`](web/runtime-api.js)，Release 分发包中的单文件 ESM 入口为 `j2me-runtime.js`。

```js
import { createRuntime } from "./j2me-runtime.js";

const runtime = createRuntime(
  {
    sessionId: crypto.randomUUID(),
    contentDigest: jarSha256,
    source: {
      kind: "J2ME_JAR_V1",
      name: "game.jar",
      url: jarUrl,
      sizeBytes: jarSize,
      sha256: jarSha256
    },
    adapter: {
      adapterKind: "J2ME_MINIJVM_WEB",
      adapterId: "j2me-minijvm-web",
      runtimeBaseUrl: "https://assets.example.com/j2me/",
      storage: "HOST", // 单机页面可使用 "BROWSER"（IDBFS）
      viewport: { width: 240, height: 320 }, // 可省略，自动识别清单分辨率或回退 240×320
      scalingMode: "SHARP_FIT"
    }
  },
  {
    frameWindow: iframe.contentWindow,
    restorePayload, // 可选：Uint8Array（j2me-rms-bundle-v1）
    onDiagnostic: ({ message }) => console.info(message)
  }
);

runtime.subscribe((event) => {
  switch (event.type) {
    case "LOAD_PROGRESS":
      break;
    case "STARTUP_INTERACTION":
      // 多 MIDlet 包等待选择入口，调用 runtime.respondToStartupInteraction(id, choiceId)
      break;
    case "READY":
      break;
    case "CHECKPOINT_AVAILABILITY_CHANGED":
      // event.availability.available 为 true 时可调用 await runtime.checkpoint()
      break;
    case "FATAL_ERROR":
    case "EXIT_REQUESTED":
      break;
  }
});

await runtime.mount(container);
```

公共控制器提供 `mount`、`pause`、`resume`、`checkpoint`、`acknowledgeCheckpoint`、`screenshot`、`setInput`、`setVolume`、`setScalingMode`、`setViewport`、`getFrameCount`、`exit` 等接口。完整契约与多实例 frame 隔离实践见 [docs/HOST_INTEGRATION.md](docs/HOST_INTEGRATION.md)。

---

## 默认操控与显示模式

| 功能 | 默认行为 / 快捷键 |
| --- | --- |
| 方向键 | `↑` `↓` `←` `→` 或 `W` `A` `S` `D` |
| 确认 / 发射 | `Enter` |
| 左软键 / 右软键 | `Q`（或 `F1`） / `E`（或 `F2`） |
| 数字键 / `*` / `#` | 主键盘或小键盘 `0`–`9`、`*`（`Shift+8`）、`#`（`Shift+3` / `R`） |
| 显示缩放模式 | `SHARP_FIT`（锐利等比铺满）、`INTEGER_NEAREST`（整数倍像素）、`SCALE2X`（像素边缘平滑） |
| 存储模式 | `BROWSER`（Demo 本地 IDBFS，按 JAR 摘要隔离）/ `HOST`（由宿主显式导入导出 checkpoint） |

---

## 部署要求与 Release 产物

### HTTP 隔离响应头

WebAssembly pthreads 依赖 `SharedArrayBuffer`，托管页面与运行时静态资产必须返回以下响应头：

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

### Release 资产

每个正式标签（`vX.Y.Z`）通过 GitHub Actions 发布：

- `j2me-web-vX.Y.Z-runtime.zip`：包含唯一公共入口 `j2me-runtime.js`、旁置资产（`runtime.js`、`runtime-loader.js`、`runtime.wasm`、`runtime.data`、`runtime.worker.js`、`audio-transcoder.wasm`、`audio-transcoder.worker.js`）、`runtime-manifest.json`、文档与第三方许可声明。
- `j2me-web-vX.Y.Z-runtime.zip.sha256`：压缩包校验和。
- `j2me-runtime-release.json`：记录归档与全部解压资产大小、SHA-256 及固定源码提交的 metadata（schema v2）。

---

## 开发、测试与自定义构建

### 常用命令

```bash
npm run check                  # JS 语法检查 + 全部单元测试（无需 Docker 或商业游戏）
npm run build:runtime          # 从固定提交构建 Wasm 运行时与自有测试夹具
npm run test:lifecycle         # 真实 Chrome 生命周期、输入、截图、暂停与 RMS 回归
npm run test:presentation      # 渲染提交节流、缩放模式与空闲零开销回归
npm run test:rms-persistence   # RMS 增量事务与数据持久化回归
npm run test:native-io         # 原生 I/O、ZIP 与 GC 安全点并发暂停回归
npm run release:build          # 打包 Release 归档与校验清单
npm run test:release           # 在真实 Chrome 中验收 Release 打包产物
```

### 使用本地 Fork 覆盖构建

`scripts/build-runtime.sh` 默认固定拉取指定完整提交，开发调试时可通过环境变量覆盖上游仓库或提交：

```bash
MINIJVM_REPOSITORY=/path/to/miniJVM \
FREEJ2ME_REPOSITORY=/path/to/freej2meOnMinijvm \
FREEJ2ME_PLUS_REPOSITORY=/path/to/freej2me-plus \
npm run build:runtime
```

更多测试说明、本地样本规范与发布流程见 [docs/TESTING.md](docs/TESTING.md) 和 [docs/MAINTENANCE.md](docs/MAINTENANCE.md)。

---

## 目录结构

```text
.
├── web/                        # 公共 JS 运行时 API、控制器、缩放/存档/转码模块与本地 Demo
├── src/java/org/j2me/web/      # miniJVM WebLauncher 启动桥接
├── third_party/audio-transcoder/ # FFmpeg 音频转码 Wasm C 封装
├── scripts/                    # 运行时构建、打包与浏览器自动化验收脚本
├── test/                       # 单元测试与项目自有 Java 测试 MIDlet
├── docs/                       # 架构、宿主集成、存档格式、兼容性、测试与维护文档
├── runtime-manifest.json       # 运行时能力、ABI 与资产清单
└── THIRD_PARTY_NOTICES.md      # 第三方依赖来源与许可证声明
```

---

## 文档导航

- [架构与运行时契约](docs/ARCHITECTURE.md)
- [宿主集成指南](docs/HOST_INTEGRATION.md)
- [Checkpoint 格式与存储语义](docs/CHECKPOINTS.md)
- [兼容性与已知限制](docs/COMPATIBILITY.md)
- [测试与验证说明](docs/TESTING.md)
- [维护与发布流程](docs/MAINTENANCE.md)

---

## 第三方组件与许可说明

构建产物组合了以下上游开源组件（固定完整提交，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）：

| 组件 | 用途 | 许可说明 |
| --- | --- | --- |
| [miniJVM](https://github.com/retrom-project/miniJVM) | Java 虚拟机与 Wasm/GLFW 运行层 | `/minijvm/java/` 为 GPL-2.0，其余部分为 MIT |
| [FreeJ2ME Plus](https://github.com/retrom-project/freej2me-plus) | CLDC/MIDP 与厂商扩展 API 实现 | GPL-3.0-or-later（含 ObjectWeb ASM License） |
| [freej2meOnMinijvm](https://github.com/retrom-project/freej2meOnMinijvm) | miniJVM 平台 AWT / 音频 / 3D 适配层 | 上游与当前 fork 暂未附带顶层 LICENSE，公开再分发前需确认授权 |
| [TinySoundFont](https://github.com/schellingb/TinySoundFont) | MIDI 软波表合成 | MIT |
| [TimGM6mb.sf2](https://github.com/musescore/musescore-old/blob/0c1f25dc3cdd2f9332118fa221a344eb8f6ee702/mscore/share/sound/TimGM6mb.sf2) | General MIDI 音色库 | GPL-2.0 |
| [FFmpeg](https://github.com/FFmpeg/FFmpeg) | 裁剪版纯音频转码 Wasm（AMR/AAC/MP3） | LGPL-2.1-or-later |

> **分发提示**：公开分发编译后的运行时产物时，请遵循上述各组件的 GPL/LGPL 对应源代码与声明义务；在 `freej2meOnMinijvm` 顶层许可证尚未明确前，请勿将组合产物笼统视为 MIT 许可。完整声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
