# 语音听写（voice-input）

离线本地语音识别：输入框点麦克风录音，停录后由本机 SenseVoice INT8 + Silero VAD 转写并插入光标，**本机离线处理、不保存听写历史、处理后清理临时文件**。

- 纯 Go `CGO_ENABLED=0` `voice-daemon`，通过 `purego` 加载官方 `sherpa-onnx` C API 动态库并常驻复用（默认 60 秒空闲自动释放，`CLOWDER_VOICE_IDLE` 可覆盖），零 Node/Python/VC++ 依赖；仅监听 `127.0.0.1:0`。
- 首次点「下载并准备」后下载约 261 MB 运行库与模型：SHA-256 锁定校验、`.part` 原子更名、可取消；`auto` 模式 3 秒并发 HEAD 探测双源，快者优先、大文件失败自动换源，手动设置只用所选源。
- 所有录音先经 Silero VAD 裁剪静音（每段均补 0.3 秒起音补偿且相邻段不重叠），纯静音返回空文本；热态约 0.2–0.4 秒、冷加载约 2 秒。
- 接口：`GET /status`、`POST/DELETE /prepare`、`POST /transcribe`（`Authorization: Bearer <token>`，16 kHz 单声道 PCM16 WAV，≤8 MiB / ≤120 秒）。
- 配置：`language`（auto/zh/en/ja/ko/yue）、`downloadSource`（auto/hf-mirror/huggingface）。
- 发布：推 tag `voice-input-v*` 自动产出 6 平台 `voice-daemon-*` 与 `SHA256SUMS.txt`；`CLOWDER_VOICE_RELEASE_BASE_URL` 可覆盖下载基址用于联调。二进制按 `bin/voice-daemon-v<version>-<os>-<arch>` 缓存，升级只换二进制、保留 `models/` 与 `runtime/`（v1.0.1 已有 `lib/` 动态库与 `.verified` 可直接复用，免重下）。
- Windows x64 本机实测；Linux x64 与 macOS 三端原生冒烟由 `.github/workflows/test-voice-daemon.yml` 覆盖，其余架构仅交叉编译验证。
