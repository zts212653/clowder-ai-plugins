package main

import (
	"archive/tar"
	"compress/bzip2"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxAudioBytes = int64(8 << 20)
const maxDurationSec = 120
const onsetCompSamples = 4800
const modelTotalBytes = int64(239233841 + 315894 + 1807522)
const sherpaReleaseBase = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4"

type asset struct {
	Name, Path string
	Size       int64
	SHA256     string
}

var runtimeAssets = map[string]asset{
	"windows/amd64": {"sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts.tar.bz2", "", 32427158, "156c0bc9d11c2e487988af145b1884e52b407930e4fbe5f0ff16fb65c7a639a8"},
	"windows/arm64": {"sherpa-onnx-v2.0.4-win-arm64-shared-MT-Release-no-tts.tar.bz2", "", 30531720, "ccf41308d53f7ffea7b17a8c41d8e0022b81be7500f80ed53b5bc01659414912"},
	"darwin/amd64":  {"sherpa-onnx-v2.0.4-osx-x64-shared-no-tts.tar.bz2", "", 33829674, "d91a4de138514c454adc7f5c684358e1a8d32b6478ea0ac53529b3ff0e72598c"},
	"darwin/arm64":  {"sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts.tar.bz2", "", 30081908, "3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824"},
	"linux/amd64":   {"sherpa-onnx-v2.0.4-linux-x64-shared-no-tts.tar.bz2", "", 41877951, "cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327"},
	"linux/arm64":   {"sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu.tar.bz2", "", 43867763, "e17a7c8a8871863f7d6ea5521d33b1ac9700dbf5ee131772834fbe17a1eced4e"},
}

var modelAssets = []asset{
	{"model.int8.onnx", "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx", 239233841, "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"},
	{"tokens.txt", "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt", 315894, "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"},
	{"silero_vad.onnx", "csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx", 1807522, "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28"},
}

var modelHosts = []string{"https://huggingface.co", "https://hf-mirror.com"}
var dlClient = &http.Client{Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext, TLSHandshakeTimeout: 5 * time.Second, ResponseHeaderTimeout: 10 * time.Second}}
var probeClient = &http.Client{Transport: dlClient.Transport, Timeout: 3 * time.Second}

func modelBases(ctx context.Context, pref string) []string {
	if idx, ok := map[string]int{"huggingface": 0, "hf-mirror": 1}[pref]; ok {
		return modelHosts[idx : idx+1]
	}
	ch := make(chan int, 2)
	for i := range modelHosts {
		go func(i int) {
			req, _ := http.NewRequestWithContext(ctx, http.MethodHead, modelHosts[i]+"/"+modelAssets[1].Path, nil)
			if resp, err := probeClient.Do(req); err == nil {
				resp.Body.Close()
				if resp.StatusCode < 300 {
					ch <- i
				}
			}
		}(i)
	}
	select {
	case i := <-ch:
		return []string{modelHosts[i], modelHosts[1-i]}
	case <-ctx.Done():
		return modelHosts
	case <-time.After(3500 * time.Millisecond):
		return modelHosts
	}
}

type daemon struct {
	stateDir, platform, token string
	asset                     asset
	mu, runMu                 sync.Mutex
	state, message            string
	total, done               int64
	cancel                    context.CancelFunc
}

func exeName(n string) string { return n + map[bool]string{true: ".exe"}[goruntime.GOOS == "windows"] }

func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (d *daemon) emit(msg string) {
	fmt.Fprintf(os.Stdout, "{\"clowderServiceStatus\":{\"state\":\"running\",\"message\":%q}}\n", msg)
}

func (d *daemon) modelPath(name string) string { return filepath.Join(d.stateDir, "models", name) }

func (d *daemon) snapshot() map[string]any {
	d.mu.Lock()
	defer d.mu.Unlock()
	return map[string]any{"state": d.state, "pluginId": "voice-input", "provider": "sensevoice-local", "providerLabel": "本地 · SenseVoice", "stage": "", "downloadedBytes": d.done, "totalBytes": d.total, "message": d.message, "maxAudioBytes": maxAudioBytes, "maxDurationSeconds": maxDurationSec}
}

func (d *daemon) setting(key, def string) string {
	raw, _ := os.ReadFile(strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_SETTINGS_FILE")))
	var sf struct {
		Values map[string]string `json:"values"`
	}
	if json.Unmarshal(raw, &sf) == nil && sf.Values[key] != "" {
		return sf.Values[key]
	}
	return def
}

func (d *daemon) missing() (bool, []asset) {
	b, err := os.ReadFile(filepath.Join(d.stateDir, "runtime", strings.ReplaceAll(d.platform, "/", "-"), ".verified"))
	_, statErr := os.Stat(filepath.Join(d.stateDir, "runtime", strings.ReplaceAll(d.platform, "/", "-"), "bin", exeName("sherpa-onnx-offline")))
	rt := err == nil && statErr == nil && strings.TrimSpace(string(b)) == d.asset.SHA256
	var miss []asset
	for _, m := range modelAssets {
		p := d.modelPath(m.Name)
		if st, err := os.Stat(p); err != nil || st.Size() != m.Size || !fileSHA(p, m.SHA256) {
			_ = os.Remove(p)
			miss = append(miss, m)
		}
	}
	return rt, miss
}

func fileSHA(path, want string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return strings.EqualFold(hex.EncodeToString(h.Sum(nil)), want)
}

type progressWriter struct {
	n  int64
	fn func(int64)
}

func (p *progressWriter) Write(b []byte) (int, error) {
	p.n += int64(len(b))
	p.fn(p.n)
	return len(b), nil
}

func downloadWithSources(ctx context.Context, bases []string, rel, dest string, size int64, sha string, progress func(int64)) error {
	var err error
	for _, base := range bases {
		_ = os.MkdirAll(filepath.Dir(dest), 0o700)
		tmp := dest + ".part"
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, base+"/"+rel, nil)
		var resp *http.Response
		if resp, err = dlClient.Do(req); err == nil {
			if resp.StatusCode != 200 {
				err = fmt.Errorf("HTTP %d", resp.StatusCode)
			} else {
				h := sha256.New()
				pw := &progressWriter{fn: progress}
				var f *os.File
				if f, err = os.Create(tmp); err == nil {
					_, err = io.Copy(io.MultiWriter(f, h, pw), resp.Body)
					_ = f.Close()
					if err == nil && (pw.n != size || !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), sha)) {
						err = errors.New("文件大小或 SHA256 校验失败")
					}
					if err == nil {
						err = os.Rename(tmp, dest)
					}
				}
			}
			resp.Body.Close()
		}
		if err == nil {
			return nil
		}
		_ = os.Remove(tmp)
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return err
}

func extractTar(ctx context.Context, r io.Reader, dest string) error {
	tr := tar.NewReader(r)
	for h, err := tr.Next(); err != io.EOF; h, err = tr.Next() {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		name := strings.ReplaceAll(h.Name, "\\", "/")
		parts := strings.SplitN(name, "/", 3)
		safe := len(parts) == 3 && (parts[1] == "bin" || parts[1] == "lib") && h.Typeflag == tar.TypeReg && !strings.Contains("/"+name+"/", "/../") && !filepath.IsAbs(name)
		want := safe && (parts[1] == "lib" ||
			parts[2] == "sherpa-onnx-offline" || parts[2] == "sherpa-onnx-offline.exe" ||
			parts[2] == "sherpa-onnx-vad" || parts[2] == "sherpa-onnx-vad.exe" ||
			strings.HasSuffix(strings.ToLower(parts[2]), ".dll"))
		if want {
			target := filepath.Join(dest, filepath.FromSlash(parts[1]+"/"+parts[2]))
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(f, tr)
			closeErr := f.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
	}
	return nil
}

func (d *daemon) startPrepare() map[string]any {
	d.mu.Lock()
	if d.state != "not_ready" && d.state != "error" {
		d.mu.Unlock()
		return d.snapshot()
	}
	ctx, cancel := context.WithCancel(context.Background())
	d.cancel, d.state, d.message, d.total, d.done = cancel, "preparing", "正在下载运行库与模型", 0, 0
	d.mu.Unlock()
	go d.runPrepare(ctx)
	return d.snapshot()
}

func (d *daemon) cancelPrepare() map[string]any {
	d.mu.Lock()
	if d.cancel != nil {
		d.cancel()
	}
	d.mu.Unlock()
	return d.snapshot()
}

func (d *daemon) runPrepare(ctx context.Context) {
	var err error
	defer func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		if err == nil && ctx.Err() != nil {
			err = ctx.Err()
		}
		switch {
		case err == nil:
			d.state, d.message = "ready", "本地语音模型已就绪"
			d.total, d.done = d.asset.Size+modelTotalBytes, d.asset.Size+modelTotalBytes
		case ctx.Err() != nil:
			d.state, d.message = "not_ready", "已取消下载"
			d.total, d.done = d.asset.Size+modelTotalBytes, 0
		default:
			d.state, d.message = "error", "准备失败："+err.Error()
		}
		d.emit(d.message)
	}()
	rt, miss := d.missing()
	var total int64
	if !rt {
		total += d.asset.Size
	}
	for _, m := range miss {
		total += m.Size
	}
	d.mu.Lock()
	d.total, d.done = total, 0
	d.mu.Unlock()
	var base int64
	progress := func(n int64) {
		d.mu.Lock()
		d.done = base + n
		d.mu.Unlock()
	}
	if !rt {
		tarFile := filepath.Join(d.stateDir, d.asset.Name)
		if err = downloadWithSources(ctx, []string{sherpaReleaseBase}, d.asset.Name, tarFile, d.asset.Size, d.asset.SHA256, progress); err != nil {
			return
		}
		base += d.asset.Size
		rtDir := filepath.Join(d.stateDir, "runtime", strings.ReplaceAll(d.platform, "/", "-"))
		_ = os.MkdirAll(rtDir, 0o700)
		_ = os.Remove(filepath.Join(rtDir, ".verified"))
		f, ferr := os.Open(tarFile)
		if ferr != nil {
			err = ferr
			return
		}
		err = extractTar(ctx, bzip2.NewReader(f), rtDir)
		_ = f.Close()
		if err == nil {
			err = os.WriteFile(filepath.Join(rtDir, ".verified"), []byte(d.asset.SHA256), 0o600)
		}
		_ = os.Remove(tarFile)
		if err != nil {
			return
		}
	}
	if len(miss) > 0 {
		bases := modelBases(ctx, d.setting("downloadSource", "auto"))
		for _, m := range miss {
			if err = downloadWithSources(ctx, bases, m.Path, d.modelPath(m.Name), m.Size, m.SHA256, progress); err != nil {
				return
			}
			base += m.Size
		}
	}
}

// First VAD segment gets up to 0.3s (4800 samples) onset compensation; later ones stay exact.
func parseVADSegments(out string, total int) [][2]int {
	var segs [][2]int
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) != 3 || f[1] != "--" {
			continue
		}
		s, _ := strconv.ParseFloat(f[0], 64)
		e, _ := strconv.ParseFloat(f[2], 64)
		start := max(0, int(s*16000+0.5)-map[bool]int{true: onsetCompSamples}[len(segs) == 0])
		if end := min(total, int(e*16000+0.5)); end > start {
			segs = append(segs, [2]int{start, end})
		}
	}
	return segs
}

func parseOffline(stdout string) []string {
	var texts []string
	for _, line := range strings.Split(stdout, "\n") {
		var r struct {
			Text string `json:"text"`
		}
		if json.Unmarshal([]byte(line), &r) == nil {
			texts = append(texts, strings.TrimSpace(r.Text))
		}
	}
	return texts
}

func runHelper(ctx context.Context, exe string, args []string) (string, string, error) {
	c := exec.CommandContext(ctx, exe, args...)
	hideWindow(c)
	c.WaitDelay = 2 * time.Second
	var out, errb strings.Builder
	c.Stdout, c.Stderr = &out, &errb
	err := c.Run()
	return out.String(), errb.String(), err
}

func (d *daemon) transcribeLegacy(ctx context.Context, raw []byte, lang string) (string, error) {
	tmp := filepath.Join(d.stateDir, "tmp", fmt.Sprintf("job-%d", time.Now().UnixNano()))
	_ = os.MkdirAll(tmp, 0o700)
	defer os.RemoveAll(tmp)
	bin := filepath.Join(d.stateDir, "runtime", strings.ReplaceAll(d.platform, "/", "-"), "bin")
	input := filepath.Join(tmp, "in.wav")
	_ = os.WriteFile(input, raw, 0o600)
	args := []string{"--sense-voice-model=" + d.modelPath("model.int8.onnx"), "--tokens=" + d.modelPath("tokens.txt"), "--num-threads=2", "--sense-voice-language=" + lang, "--sense-voice-use-itn=true"}
	paths := []string{input}
	if float64(len(raw)-44)/32000 > 30 {
		_, stderr, err := runHelper(ctx, filepath.Join(bin, exeName("sherpa-onnx-vad")), []string{"--silero-vad-model=" + d.modelPath("silero_vad.onnx"), "--silero-vad-max-speech-duration=20", input, filepath.Join(tmp, "vad.wav")})
		if err != nil {
			return "", fmt.Errorf("语音分段失败：%w", err)
		}
		pcm := raw[44:]
		paths = nil
		for i, s := range parseVADSegments(stderr, len(pcm)/2) {
			p := filepath.Join(tmp, fmt.Sprintf("seg-%03d.wav", i))
			seg := pcm[s[0]*2 : s[1]*2]
			wav := make([]byte, 44+len(seg))
			copy(wav, "RIFF\x00\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
			binary.LittleEndian.PutUint32(wav[4:], uint32(36+len(seg)))
			binary.LittleEndian.PutUint32(wav[40:], uint32(len(seg)))
			copy(wav[44:], seg)
			_ = os.WriteFile(p, wav, 0o600)
			paths = append(paths, p)
		}
		if len(paths) == 0 {
			return "", nil
		}
	}
	out, _, err := runHelper(ctx, filepath.Join(bin, exeName("sherpa-onnx-offline")), append(args, paths...))
	if err != nil {
		return "", fmt.Errorf("本地识别失败：%w", err)
	}
	return strings.Join(parseOffline(out), ""), nil
}

func (d *daemon) transcribe(ctx context.Context, raw []byte, lang string) (string, error) {
	pcm := make([]int16, (len(raw)-44)/2)
	for i := range pcm {
		pcm[i] = int16(binary.LittleEndian.Uint16(raw[44+i*2:]))
	}
	return transcribeNative(d.stateDir, pcm, lang)
}

func (d *daemon) handleTranscribe(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	state, msg := d.state, d.message
	d.mu.Unlock()
	if state != "ready" {
		ec := "not_ready"
		if state == "unsupported" {
			ec = "unsupported_platform"
		}
		reply(w, 503, map[string]string{"error": msg, "code": ec})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxAudioBytes+1))
	if int64(len(body)) > maxAudioBytes {
		reply(w, 413, map[string]string{"error": "录音文件超过大小上限", "code": "audio_too_large"})
		return
	}
	if err != nil || len(body) < 46 || string(body[0:4]) != "RIFF" || string(body[8:16]) != "WAVEfmt " || string(body[36:40]) != "data" || binary.LittleEndian.Uint16(body[20:22]) != 1 || binary.LittleEndian.Uint16(body[22:24]) != 1 || binary.LittleEndian.Uint32(body[24:28]) != 16000 || binary.LittleEndian.Uint16(body[34:36]) != 16 || float64(len(body)-44)/32000 > maxDurationSec {
		reply(w, 400, map[string]string{"error": "录音不是有效的 120 秒内 16 kHz 单声道 PCM16 WAV", "code": "invalid_wav"})
		return
	}
	d.runMu.Lock()
	defer d.runMu.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	start := time.Now()
	text, err := d.transcribe(ctx, body, d.setting("language", "auto"))
	if err != nil {
		if ctx.Err() == nil {
			if rt, miss := d.missing(); !rt || len(miss) > 0 {
				d.mu.Lock()
				d.state, d.message, d.total, d.done = "not_ready", "本地语音文件损坏，请重新下载修复", d.asset.Size+modelTotalBytes, 0
				d.mu.Unlock()
				d.emit("本地语音文件损坏，请重新下载修复")
			}
		}
		reply(w, 500, map[string]string{"error": "本地识别失败：" + err.Error(), "code": "inference_failed"})
		return
	}
	reply(w, 200, map[string]any{"text": text, "audioSeconds": float64(len(body)-44) / 32000, "inferenceSeconds": time.Since(start).Seconds()})
}

func (d *daemon) server() http.Handler {
	mux := http.NewServeMux()
	auth := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if strings.TrimPrefix(strings.TrimSpace(r.Header.Get("Authorization")), "Bearer ") != d.token {
				reply(w, 401, map[string]string{"error": "未授权的本地语音请求", "code": "unauthorized"})
				return
			}
			next(w, r)
		}
	}
	mux.HandleFunc("GET /status", auth(func(w http.ResponseWriter, r *http.Request) { reply(w, 200, d.snapshot()) }))
	mux.HandleFunc("POST /prepare", auth(func(w http.ResponseWriter, r *http.Request) { reply(w, 200, d.startPrepare()) }))
	mux.HandleFunc("DELETE /prepare", auth(func(w http.ResponseWriter, r *http.Request) { reply(w, 200, d.cancelPrepare()) }))
	mux.HandleFunc("POST /transcribe", auth(d.handleTranscribe))
	return mux
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	stateDir := strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_STATE_DIR"))
	must(os.MkdirAll(stateDir, 0o700))
	_ = os.RemoveAll(filepath.Join(stateDir, "tmp"))
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(err)
	tb := make([]byte, 32)
	_, _ = rand.Read(tb)
	d := &daemon{stateDir: stateDir, platform: goruntime.GOOS + "/" + goruntime.GOARCH, token: hex.EncodeToString(tb), state: "unsupported", message: "当前平台暂不支持本地语音识别"}
	if ra, ok := runtimeAssets[d.platform]; ok {
		total := ra.Size + modelTotalBytes
		d.asset, d.state, d.message, d.total = ra, "not_ready", fmt.Sprintf("本地语音尚未准备（需下载约 %d MB 运行库与模型）", (total+524288)/1048576), total
		if rt, miss := d.missing(); rt && len(miss) == 0 {
			d.state, d.message, d.done = "ready", "本地语音模型已就绪", d.total
		}
	}
	ep, _ := json.Marshal(map[string]any{"port": ln.Addr().(*net.TCPAddr).Port, "token": d.token, "pid": os.Getpid()})
	must(os.WriteFile(filepath.Join(stateDir, "endpoint.json.tmp"), ep, 0o600))
	must(os.Rename(filepath.Join(stateDir, "endpoint.json.tmp"), filepath.Join(stateDir, "endpoint.json")))
	go func() { _ = (&http.Server{Handler: d.server(), ReadHeaderTimeout: 5 * time.Second}).Serve(ln) }()
	d.emit(d.message)
	select {}
}
