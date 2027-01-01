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

func TestParseVADSegments(t *testing.T) {
	segs := parseVADSegments("0.742 -- 5.132\n6.950 -- 11.308\n", 320000)
	if len(segs) != 2 || segs[0] != [2]int{11872 - onsetCompSamples, 82112} || segs[1] != [2]int{111200, 180928} {
		t.Fatalf("unexpected segments: %v", segs)
	}
	if got := parseVADSegments("0.100 -- 0.500\n", 16000); len(got) != 1 || got[0][0] != 0 {
		t.Fatalf("first segment must clamp at 0: %v", got)
	}
}

func TestABIStructLayout(t *testing.T) {
	if unsafe.Sizeof(offlineConfig{}) != 640 || unsafe.Sizeof(vadConfig{}) != 88 || unsafe.Sizeof(speechSegment{}) != 24 {
		t.Fatal("ABI size mismatch")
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
	for _, n := range []string{"pkg/bin/" + exeName("sherpa-onnx-offline"), "pkg/bin/" + exeName("sherpa-onnx-vad"), "pkg/bin/onnxruntime.dll", "pkg/bin/sherpa-onnx-example", "pkg/lib/a.so", "pkg/include/a.h", "../evil-outside"} {
		body := []byte(n)
		_ = tw.WriteHeader(&tar.Header{Name: n, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(body)
	}
	_ = tw.Close()
	dest := t.TempDir()
	if err := extractTar(context.Background(), bytes.NewReader(buf.Bytes()), dest); err != nil {
		t.Fatalf("extractTar: %v", err)
	}
	for _, p := range []string{
		filepath.Join(dest, "bin", exeName("sherpa-onnx-offline")),
		filepath.Join(dest, "bin", exeName("sherpa-onnx-vad")),
		filepath.Join(dest, "bin", "onnxruntime.dll"),
		filepath.Join(dest, "lib", "a.so"),
	} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("required runtime file missing: %s (%v)", p, err)
		}
	}
	for _, p := range []string{filepath.Join(dest, "bin", "sherpa-onnx-example"), filepath.Join(dest, "include"), filepath.Join(filepath.Dir(dest), "evil-outside")} {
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
	d := &daemon{stateDir: dir, platform: "windows/amd64", asset: asset{Size: 1, SHA256: "r"}}
	rtDir := filepath.Join(dir, "runtime", "windows-amd64")
	_ = os.MkdirAll(filepath.Join(rtDir, "bin"), 0o700)
	_ = os.WriteFile(filepath.Join(rtDir, ".verified"), []byte("r"), 0o600)
	_ = os.WriteFile(filepath.Join(rtDir, "bin", exeName("sherpa-onnx-offline")), []byte("x"), 0o700)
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
