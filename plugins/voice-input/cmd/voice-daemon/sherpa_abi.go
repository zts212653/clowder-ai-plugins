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
	resultJSON        func(uintptr) uintptr
	destroyJSON       func(uintptr)
	vadCreate         func(*vadConfig, float32) uintptr
	vadDestroy        func(uintptr)
	vadAccept         func(uintptr, *float32, int32)
	vadEmpty          func(uintptr) int32
	vadFront          func(uintptr) uintptr
	vadPop            func(uintptr)
	vadFlush          func(uintptr)
	vadReset          func(uintptr)
	segmentDestroy    func(uintptr)
}

var api sherpaAPI
var apiMu sync.Mutex
var engine struct {
	sync.Mutex
	rec   uintptr
	vad   uintptr
	timer *time.Timer
	dir   string
}

func cstr(s string) *byte        { b := append([]byte(s), 0); return &b[0] }
func (a *sherpaAPI) ready() bool { return a.recognizer != nil && a.vadCreate != nil }
func loadSherpa(dir string) error {
	apiMu.Lock()
	defer apiMu.Unlock()
	if api.ready() {
		return nil
	}
	return loadSherpaPlatform(filepath.Join(dir, "lib"), &api)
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
func ensureEngine(stateDir string) error {
	engine.Lock()
	defer engine.Unlock()
	if engine.rec != 0 {
		if engine.timer != nil {
			engine.timer.Reset(idleDuration())
		}
		return nil
	}
	if err := loadSherpa(filepath.Join(stateDir, "runtime", strings.ReplaceAll(runtimePlatform(), "/", "-"))); err != nil {
		return err
	}
	model := filepath.Join(stateDir, "models")
	cfg := offlineConfig{SampleRate: 16000, FeatureDim: 80, Tokens: cstr(filepath.Join(model, "tokens.txt")), NumThreads: 2, Provider: cstr("cpu"), SVModel: cstr(filepath.Join(model, "model.int8.onnx")), SVLanguage: cstr("auto"), SVUseITN: 1, Decoding: cstr("greedy_search")}
	engine.rec = api.recognizer(&cfg)
	if engine.rec == 0 {
		return fmt.Errorf("create recognizer failed")
	}
	vc := vadConfig{SileroModel: cstr(filepath.Join(model, "silero_vad.onnx")), Threshold: .25, MinSilence: .5, MinSpeech: .1, WindowSize: 512, MaxSpeech: 20, SampleRate: 16000, NumThreads: 1, Provider: cstr("cpu")}
	engine.vad = api.vadCreate(&vc, 30)
	if engine.vad == 0 {
		destroyEngineLocked()
		return fmt.Errorf("create VAD failed")
	}
	engine.dir = stateDir
	engine.timer = time.AfterFunc(idleDuration(), func() { engine.Lock(); defer engine.Unlock(); destroyEngineLocked() })
	return nil
}
func idleDuration() time.Duration {
	if s := os.Getenv("CLOWDER_VOICE_IDLE"); s != "" {
		if d, e := time.ParseDuration(s); e == nil {
			return d
		}
	}
	return 60 * time.Second
}
func runtimePlatform() string { return runtime.GOOS + "/" + runtime.GOARCH }
func transcribeNative(stateDir string, pcm []int16, lang string) (string, error) {
	if err := ensureEngine(stateDir); err != nil {
		return "", err
	}
	engine.Lock()
	defer engine.Unlock()
	if engine.timer != nil {
		engine.timer.Reset(idleDuration())
	}
	if len(pcm) == 0 {
		return "", nil
	}
	f := make([]float32, len(pcm))
	for i, v := range pcm {
		f[i] = float32(v) / 32768
	}
	for i := 0; i < len(f); i += 512 {
		end := i + 512
		if end > len(f) {
			end = len(f)
		}
		api.vadAccept(engine.vad, &f[i], int32(end-i))
	}
	api.vadFlush(engine.vad)
	defer api.vadReset(engine.vad)
	var out string
	for api.vadEmpty(engine.vad) == 0 {
		seg := api.vadFront(engine.vad)
		if seg == 0 {
			break
		}
		s := (*speechSegment)(unsafe.Pointer(seg))
		if s.N > 0 {
			stream := api.createStream(engine.rec)
			api.acceptWaveform(stream, 16000, s.Samples, s.N)
			api.decode(engine.rec, stream)
			j := api.resultJSON(stream)
			if j != 0 {
				var r struct {
					Text string `json:"text"`
				}
				if err := json.Unmarshal([]byte(goString(j)), &r); err == nil {
					out += strings.TrimSpace(r.Text)
				}
				api.destroyJSON(j)
			}
			api.destroyStream(stream)
		}
		api.segmentDestroy(seg)
		api.vadPop(engine.vad)
	}
	return out, nil
}
func goString(p uintptr) string {
	if p == 0 {
		return ""
	}
	b := unsafe.Slice((*byte)(unsafe.Pointer(p)), 1<<20)
	n := 0
	for n < len(b) && b[n] != 0 {
		n++
	}
	return string(b[:n])
}
