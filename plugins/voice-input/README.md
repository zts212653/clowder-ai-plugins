# 语音听写（voice-input）

离线本地语音识别：输入框点麦克风录音，停录后由本机 SenseVoice INT8 + Silero VAD 转写并插入光标，**本机离线处理、不保存听写历史、处理后清理临时文件**。

- 纯 Go `CGO_ENABLED=0` `voice-daemon`，零 Node/Python/VC++ 依赖；仅监听 `127.0.0.1:0`，sherpa CLI 只读本地 WAV，不监听任何端口。
- 首次点「下载并准备」后下载约 261 MB 运行库与模型：SHA-256 锁定校验、`.part` 原子更名、可取消；`auto` 模式 3 秒并发 HEAD 探测双源，快者优先、大文件失败自动换源，手动设置只用所选源。
- ≤30 秒整段识别；>30 秒先用 Silero VAD 分段（仅首段补 0.3 秒起音补偿）再批量识别。
- 接口：`GET /status`、`POST/DELETE /prepare`、`POST /transcribe`（`Authorization: Bearer <token>`，16 kHz 单声道 PCM16 WAV，≤8 MiB / ≤120 秒）。
- 配置：`language`（auto/zh/en/ja/ko/yue）、`downloadSource`（auto/hf-mirror/huggingface）。
- 发布：推 tag `voice-input-v*` 自动产出 6 平台 `voice-daemon-*` 与 `SHA256SUMS.txt`；`CLOWDER_VOICE_RELEASE_BASE_URL` 可覆盖下载基址用于联调。二进制按 `bin/voice-daemon-v<version>-<os>-<arch>` 缓存，升级只换二进制、保留 `models/` 与 `runtime/`。
- 仅 Windows x64 真机实测；其余平台仅交叉编译与官方压缩包结构核验。
