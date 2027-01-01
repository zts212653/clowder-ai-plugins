package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
)

type offlineConfig struct {
	SampleRate int32
	FeatureDim int32
	_          [96]byte
	Tokens     *byte
	NumThreads int32
	Debug      int32
	Provider   *byte
	_          [32]byte
	SVModel    *byte
	SVLanguage *byte
	SVUseITN   int32
	_          [364]byte
	Decoding   *byte
	_          [88]byte
}

type vadConfig struct {
	SileroModel *byte
	Threshold   float32
	MinSilence  float32
	MinSpeech   float32
	WindowSize  int32
	MaxSpeech   float32
	_           [4]byte
	SampleRate  int32
	NumThreads  int32
	Provider    *byte
	Debug       int32
	_           [36]byte
}

type speechSegment struct {
	Start   int64
	Samples *float32
	N       int32
	_       [4]byte
}

type sherpaAPI struct {
	recognizer        func(*offlineConfig) uintptr
	destroyRecognizer func(uintptr)
	createStream      func(uintptr) uintptr
	destroyStream     func(uintptr)
	acceptWaveform    func(uintptr, int32, *float32, int32)
	decode            func(uintptr, uintptr)
	resultJSON        func(uintptr) unsafe.Pointer
	destroyJSON       func(unsafe.Pointer)
	vadCreate         func(*vadConfig, float32) uintptr
	vadDestroy        func(uintptr)
	vadAccept         func(uintptr, *float32, int32)
	vadEmpty          func(uintptr) int32
	vadFront          func(uintptr) unsafe.Pointer
	vadPop            func(uintptr)
	vadFlush          func(uintptr)
	vadReset          func(uintptr)
	segmentDestroy    func(unsafe.Pointer)
}

var api sherpaAPI
var apiMu sync.Mutex
var engine struct {
	sync.Mutex
	rec   uintptr
	vad   uintptr
	timer *time.Timer
	dir   string
	lang  string
	gen   uint64
}

func cstr(s string) *byte        { b := append([]byte(s), 0); return &b[0] }
func (a *sherpaAPI) ready() bool { return a.recognizer != nil && a.vadCreate != nil }

func registerSherpa(h uintptr, a *sherpaAPI) error {
	purego.RegisterLibFunc(&a.recognizer, h, "SherpaOnnxCreateOfflineRecognizer")
	purego.RegisterLibFunc(&a.destroyRecognizer, h, "SherpaOnnxDestroyOfflineRecognizer")
	purego.RegisterLibFunc(&a.createStream, h, "SherpaOnnxCreateOfflineStream")
	purego.RegisterLibFunc(&a.destroyStream, h, "SherpaOnnxDestroyOfflineStream")
	purego.RegisterLibFunc(&a.acceptWaveform, h, "SherpaOnnxAcceptWaveformOffline")
	purego.RegisterLibFunc(&a.decode, h, "SherpaOnnxDecodeOfflineStream")
	purego.RegisterLibFunc(&a.resultJSON, h, "SherpaOnnxGetOfflineStreamResultAsJson")
	purego.RegisterLibFunc(&a.destroyJSON, h, "SherpaOnnxDestroyOfflineStreamResultJson")
	purego.RegisterLibFunc(&a.vadCreate, h, "SherpaOnnxCreateVoiceActivityDetector")
	purego.RegisterLibFunc(&a.vadDestroy, h, "SherpaOnnxDestroyVoiceActivityDetector")
	purego.RegisterLibFunc(&a.vadAccept, h, "SherpaOnnxVoiceActivityDetectorAcceptWaveform")
	purego.RegisterLibFunc(&a.vadEmpty, h, "SherpaOnnxVoiceActivityDetectorEmpty")
	purego.RegisterLibFunc(&a.vadFront, h, "SherpaOnnxVoiceActivityDetectorFront")
	purego.RegisterLibFunc(&a.vadPop, h, "SherpaOnnxVoiceActivityDetectorPop")
	purego.RegisterLibFunc(&a.vadFlush, h, "SherpaOnnxVoiceActivityDetectorFlush")
	purego.RegisterLibFunc(&a.vadReset, h, "SherpaOnnxVoiceActivityDetectorReset")
	purego.RegisterLibFunc(&a.segmentDestroy, h, "SherpaOnnxDestroySpeechSegment")
	if !a.ready() {
		return fmt.Errorf("missing sherpa symbols")
	}
	return nil
}

func sherpaLibName() string {
	switch runtime.GOOS {
	case "windows":
		return "sherpa-onnx-c-api.dll"
	case "darwin":
		return "libsherpa-onnx-c-api.dylib"
	}
	return "libsherpa-onnx-c-api.so"
}

func loadSherpa(dir string) error {
	apiMu.Lock()
	defer apiMu.Unlock()
	if !api.ready() {
		if err := loadSherpaPlatform(filepath.Join(dir, "lib"), &api); err != nil {
			return fmt.Errorf("加载语音运行库失败: %w", err)
		}
	}
	return nil
}

func destroyEngineLocked() {
	if engine.rec != 0 {
		api.destroyRecognizer(engine.rec)
		engine.rec = 0
	}
	if engine.vad != 0 {
		api.vadDestroy(engine.vad)
		engine.vad = 0
	}
}

func ensureEngineLocked(stateDir, lang string) error {
	if lang == "" {
		lang = "auto"
	}
	if engine.rec != 0 && engine.vad != 0 && engine.dir == stateDir && engine.lang == lang {
		return nil
	}
	destroyEngineLocked()
	if err := loadSherpa(filepath.Join(stateDir, "runtime", strings.ReplaceAll(runtimePlatform(), "/", "-"))); err != nil {
		return err
	}
	model := filepath.Join(stateDir, "models")
	cfg := offlineConfig{SampleRate: 16000, FeatureDim: 80, Tokens: cstr(filepath.Join(model, "tokens.txt")), NumThreads: 2, Provider: cstr("cpu"), SVModel: cstr(filepath.Join(model, "model.int8.onnx")), SVLanguage: cstr(lang), SVUseITN: 1, Decoding: cstr("greedy_search")}
	engine.rec = api.recognizer(&cfg)
	runtime.KeepAlive(&cfg)
	if engine.rec == 0 {
		return fmt.Errorf("create recognizer failed")
	}
	vc := vadConfig{SileroModel: cstr(filepath.Join(model, "silero_vad.onnx")), Threshold: .25, MinSilence: .5, MinSpeech: .1, WindowSize: 512, MaxSpeech: 20, SampleRate: 16000, NumThreads: 1, Provider: cstr("cpu")}
	engine.vad = api.vadCreate(&vc, 30)
	runtime.KeepAlive(&vc)
	if engine.vad == 0 {
		destroyEngineLocked()
		return fmt.Errorf("create VAD failed")
	}
	engine.dir, engine.lang = stateDir, lang
	return nil
}

func idleDuration() time.Duration {
	if d, e := time.ParseDuration(os.Getenv("CLOWDER_VOICE_IDLE")); e == nil {
		return d
	}
	return 60 * time.Second
}

func runtimePlatform() string { return runtime.GOOS + "/" + runtime.GOARCH }

func transcribeNative(stateDir string, pcm []int16, lang string) (string, error) {
	engine.Lock()
	defer engine.Unlock()
	if engine.timer != nil {
		engine.timer.Stop()
		engine.timer = nil
	}
	if err := ensureEngineLocked(stateDir, lang); err != nil {
		return "", err
	}
	defer func() {
		engine.gen++
		gen := engine.gen
		engine.timer = time.AfterFunc(idleDuration(), func() {
			engine.Lock()
			defer engine.Unlock()
			if engine.gen == gen {
				destroyEngineLocked()
				engine.timer = nil
			}
		})
	}()
	if len(pcm) == 0 {
		return "", nil
	}
	f := make([]float32, len(pcm))
	for i, v := range pcm {
		f[i] = float32(v) / 32768
	}
	for i := 0; i < len(f); i += 512 {
		api.vadAccept(engine.vad, &f[i], int32(min(len(f), i+512)-i))
	}
	api.vadFlush(engine.vad)
	defer api.vadReset(engine.vad)
	var parts []string
	prevEnd := 0
	for api.vadEmpty(engine.vad) == 0 {
		seg := api.vadFront(engine.vad)
		if seg == nil {
			break
		}
		s := (*speechSegment)(seg)
		if s.N > 0 {
			start := int(s.Start)
			end := start + int(s.N)
			start = max(prevEnd, start-onsetCompSamples)
			end = min(len(f), end)
			samples, n := s.Samples, s.N
			if start < end {
				samples, n = &f[start], int32(end-start)
			}
			stream := api.createStream(engine.rec)
			api.acceptWaveform(stream, 16000, samples, n)
			runtime.KeepAlive(f)
			runtime.KeepAlive(s)
			api.decode(engine.rec, stream)
			j := api.resultJSON(stream)
			if j != nil {
				var r struct {
					Text string `json:"text"`
				}
				if err := json.Unmarshal([]byte(goString(j)), &r); err == nil {
					parts = append(parts, r.Text)
				}
				api.destroyJSON(j)
			}
			api.destroyStream(stream)
			prevEnd = end
		}
		api.segmentDestroy(seg)
		api.vadPop(engine.vad)
	}
	return joinSegments(parts), nil
}

func joinSegments(parts []string) string {
	var b strings.Builder
	var last byte
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if b.Len() > 0 && asciiJoin(last, p[0]) {
			b.WriteByte(' ')
		}
		b.WriteString(p)
		last = p[len(p)-1]
	}
	return b.String()
}

func asciiJoin(prev, next byte) bool {
	return (prev >= 'a' && prev <= 'z' || prev >= 'A' && prev <= 'Z' || prev >= '0' && prev <= '9' || strings.IndexByte(".,!?;:", prev) >= 0) &&
		(next >= 'a' && next <= 'z' || next >= 'A' && next <= 'Z' || next >= '0' && next <= '9')
}

func goString(p unsafe.Pointer) string {
	if p == nil {
		return ""
	}
	var b []byte
	for n := 0; n < 1<<20; n++ {
		c := *(*byte)(unsafe.Add(p, n))
		if c == 0 {
			break
		}
		b = append(b, c)
	}
	return string(b)
}
