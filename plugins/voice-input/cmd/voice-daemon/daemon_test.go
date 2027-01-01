package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"unsafe"
)

func TestABIStructLayout(t *testing.T) {
	var off offlineConfig
	var vc vadConfig
	var seg speechSegment
	if unsafe.Sizeof(off) != 640 || unsafe.Sizeof(vc) != 88 || unsafe.Sizeof(seg) != 24 {
		t.Fatalf("ABI size mismatch: offline=%d vad=%d segment=%d", unsafe.Sizeof(off), unsafe.Sizeof(vc), unsafe.Sizeof(seg))
	}
	checks := []struct {
		name      string
		got, want uintptr
	}{
		{"offline.sample_rate", unsafe.Offsetof(off.SampleRate), 0},
		{"offline.feature_dim", unsafe.Offsetof(off.FeatureDim), 4},
		{"offline.tokens", unsafe.Offsetof(off.Tokens), 104},
		{"offline.num_threads", unsafe.Offsetof(off.NumThreads), 112},
		{"offline.debug", unsafe.Offsetof(off.Debug), 116},
		{"offline.provider", unsafe.Offsetof(off.Provider), 120},
		{"offline.sv_model", unsafe.Offsetof(off.SVModel), 160},
		{"offline.sv_language", unsafe.Offsetof(off.SVLanguage), 168},
		{"offline.sv_use_itn", unsafe.Offsetof(off.SVUseITN), 176},
		{"offline.decoding", unsafe.Offsetof(off.Decoding), 544},
		{"vad.silero_model", unsafe.Offsetof(vc.SileroModel), 0},
		{"vad.threshold", unsafe.Offsetof(vc.Threshold), 8},
		{"vad.min_silence", unsafe.Offsetof(vc.MinSilence), 12},
		{"vad.min_speech", unsafe.Offsetof(vc.MinSpeech), 16},
		{"vad.window_size", unsafe.Offsetof(vc.WindowSize), 20},
		{"vad.max_speech", unsafe.Offsetof(vc.MaxSpeech), 24},
		{"vad.sample_rate", unsafe.Offsetof(vc.SampleRate), 32},
		{"vad.num_threads", unsafe.Offsetof(vc.NumThreads), 36},
		{"vad.provider", unsafe.Offsetof(vc.Provider), 40},
		{"vad.debug", unsafe.Offsetof(vc.Debug), 48},
		{"seg.start", unsafe.Offsetof(seg.Start), 0},
		{"seg.samples", unsafe.Offsetof(seg.Samples), 8},
		{"seg.n", unsafe.Offsetof(seg.N), 16},
	}
	for _, c := range checks {
		if c.got != c.want {
			t.Errorf("%s offset = %d, want %d", c.name, c.got, c.want)
		}
	}
}

func TestJoinSegments(t *testing.T) {
	cases := []struct {
		in   []string
		want string
	}{
		{[]string{"开饭时间早上9点至下午5点。", "派饭时间早上9点至下午5点。"}, "开饭时间早上9点至下午5点。派饭时间早上9点至下午5点。"},
		{[]string{"the boy.", "The chief"}, "the boy. The chief"},
		{[]string{"code", "50"}, "code 50"},
		{[]string{"中文", "English"}, "中文English"},
		{[]string{"hello,", "world!"}, "hello, world!"},
	}
	for _, c := range cases {
		if got := joinSegments(c.in); got != c.want {
			t.Errorf("joinSegments(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestDownloadFailoverAndHashReject(t *testing.T) {
	data := []byte("voice-daemon-payload")
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if strings.Contains(r.URL.Path, "bad") {
			_, _ = w.Write([]byte("corrupted"))
			return
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	dest := filepath.Join(t.TempDir(), "bin", "voice-daemon")
	noop := func(int64) {}
	if err := downloadWithSources(context.Background(), []string{srv.URL + "/bad"}, "a", dest, int64(len(data)), sha, noop); err == nil {
		t.Fatal("bad source must fail")
	}
	if _, err := os.Stat(dest + ".part"); !os.IsNotExist(err) {
		t.Fatal("part file must be cleaned after failure")
	}
	if err := downloadWithSources(context.Background(), []string{srv.URL + "/bad", srv.URL + "/good"}, "a", dest, int64(len(data)), sha, noop); err != nil {
		t.Fatalf("auto failover: %v", err)
	}
	if got, err := os.ReadFile(dest); err != nil || !bytes.Equal(got, data) || hits != 3 {
		t.Fatalf("result=%v err=%v hits=%d", got, err, hits)
	}
}

func TestExtractTarSafety(t *testing.T) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, n := range []string{"pkg/lib/sherpa-onnx-c-api.dll", "pkg/lib/libonnxruntime.so", "pkg/bin/sherpa-onnx-offline", "pkg/include/a.h", "../evil-outside"} {
		body := []byte(n)
		_ = tw.WriteHeader(&tar.Header{Name: n, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(body)
	}
	_ = tw.Close()
	dest := t.TempDir()
	if err := extractTar(context.Background(), bytes.NewReader(buf.Bytes()), dest); err != nil {
		t.Fatalf("extractTar: %v", err)
	}
	for _, p := range []string{filepath.Join(dest, "lib", "sherpa-onnx-c-api.dll"), filepath.Join(dest, "lib", "libonnxruntime.so")} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("required runtime lib missing: %s (%v)", p, err)
		}
	}
	for _, p := range []string{filepath.Join(dest, "bin"), filepath.Join(dest, "include"), filepath.Join(filepath.Dir(dest), "evil-outside")} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("unexpected or unsafe path extracted: %s", p)
		}
	}
}

func TestHTTPContracts(t *testing.T) {
	plat := goruntime.GOOS + "/" + goruntime.GOARCH
	ra := runtimeAssets[plat]
	d := &daemon{stateDir: t.TempDir(), platform: plat, token: "tok", state: "not_ready", asset: ra, total: ra.Size + modelTotalBytes, message: "本地语音尚未准备（需下载约 261 MB 运行库与模型）"}
	h := d.server()
	do := func(method, path, token string, body []byte) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
	if w := do("GET", "/status", "", nil); w.Code != 401 {
		t.Fatal("missing auth must 401")
	}
	w := do("GET", "/status", "tok", nil)
	wantTotal := fmt.Sprintf(`"totalBytes":%d`, ra.Size+modelTotalBytes)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"state":"not_ready"`) || !strings.Contains(w.Body.String(), `"providerLabel":"本地 · SenseVoice"`) || !strings.Contains(w.Body.String(), wantTotal) {
		t.Fatalf("status: %s", w.Body)
	}
	if w := do("POST", "/transcribe", "tok", []byte("bad")); w.Code != 503 || !strings.Contains(w.Body.String(), `"code":"not_ready"`) {
		t.Fatalf("not_ready: %d %s", w.Code, w.Body)
	}
	d.state = "ready"
	if w := do("POST", "/transcribe", "tok", []byte("bad")); w.Code != 400 || !strings.Contains(w.Body.String(), `"code":"invalid_wav"`) {
		t.Fatalf("invalid wav: %d %s", w.Code, w.Body)
	}
	if w := do("POST", "/transcribe", "tok", make([]byte, maxAudioBytes+1)); w.Code != 413 || !strings.Contains(w.Body.String(), `"code":"audio_too_large"`) {
		t.Fatalf("oversized audio: %d %s", w.Code, w.Body)
	}
}

func TestSetting(t *testing.T) {
	p := filepath.Join(t.TempDir(), "settings.json")
	_ = os.WriteFile(p, []byte(`{"version":1,"values":{"language":"en","downloadSource":"hf-mirror"}}`), 0o600)
	t.Setenv("CLOWDER_PLUGIN_SETTINGS_FILE", p)
	d := &daemon{}
	if d.setting("language", "auto") != "en" || d.setting("downloadSource", "auto") != "hf-mirror" || d.setting("x", "def") != "def" {
		t.Fatal("settings values mismatch")
	}
}

func TestMissingDetectsOneByteTamper(t *testing.T) {
	data := []byte("tokens-payload")
	sum := sha256.Sum256(data)
	original := modelAssets
	modelAssets = []asset{{"tokens.txt", "p", int64(len(data)), hex.EncodeToString(sum[:])}}
	defer func() { modelAssets = original }()
	dir := t.TempDir()
	plat := goruntime.GOOS + "/" + goruntime.GOARCH
	d := &daemon{stateDir: dir, platform: plat, asset: asset{Size: 1, SHA256: "r"}}
	rtDir := filepath.Join(dir, "runtime", strings.ReplaceAll(plat, "/", "-"))
	_ = os.MkdirAll(filepath.Join(rtDir, "lib"), 0o700)
	_ = os.WriteFile(filepath.Join(rtDir, ".verified"), []byte("r"), 0o600)
	_ = os.WriteFile(filepath.Join(rtDir, "lib", sherpaLibName()), []byte("x"), 0o700)
	tok := d.modelPath("tokens.txt")
	_ = os.MkdirAll(filepath.Dir(tok), 0o700)
	_ = os.WriteFile(tok, data, 0o600)
	if rt, miss := d.missing(); !rt || len(miss) != 0 {
		t.Fatalf("healthy assets: rt=%v miss=%v", rt, miss)
	}
	data[0] ^= 0xff
	_ = os.WriteFile(tok, data, 0o600)
	if rt, miss := d.missing(); !rt || len(miss) != 1 || miss[0].Name != "tokens.txt" {
		t.Fatalf("tampered asset must be missing: rt=%v miss=%v", rt, miss)
	}
}

func TestMissingRuntimeCompat(t *testing.T) {
	original := modelAssets
	modelAssets = nil
	defer func() { modelAssets = original }()
	dir := t.TempDir()
	plat := goruntime.GOOS + "/" + goruntime.GOARCH
	ra := runtimeAssets[plat]
	d := &daemon{stateDir: dir, platform: plat, asset: ra}
	rtDir := filepath.Join(dir, "runtime", strings.ReplaceAll(plat, "/", "-"))
	_ = os.MkdirAll(filepath.Join(rtDir, "lib"), 0o700)
	_ = os.WriteFile(filepath.Join(rtDir, ".verified"), []byte(ra.SHA256), 0o600)
	if rt, miss := d.missing(); rt || len(miss) != 0 {
		t.Fatalf("runtime without lib must be incomplete: rt=%v miss=%v", rt, miss)
	}
	_ = os.WriteFile(filepath.Join(rtDir, "lib", sherpaLibName()), []byte("x"), 0o600)
	if rt, miss := d.missing(); !rt || len(miss) != 0 {
		t.Fatalf("v1.0.1-compatible runtime cache must be reusable: rt=%v miss=%v", rt, miss)
	}
	_ = os.WriteFile(filepath.Join(rtDir, ".verified"), []byte("wrong"), 0o600)
	if rt, _ := d.missing(); rt {
		t.Fatal("wrong verified SHA256 must be incomplete")
	}
}
