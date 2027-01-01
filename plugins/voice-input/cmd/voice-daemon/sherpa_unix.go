//go:build !windows

package main

import (
	"fmt"
	"github.com/ebitengine/purego"
)

func loadSherpaPlatform(dir string, a *sherpaAPI) error {
	h, e := purego.Dlopen(dir+"/libsherpa-onnx-c-api.so", purego.RTLD_NOW|purego.RTLD_GLOBAL)
	if e != nil {
		return e
	}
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
	purego.RegisterLibFunc(&a.segmentDestroy, h, "SherpaOnnxDestroySpeechSegment")
	if a.recognizer == nil {
		return fmt.Errorf("missing sherpa symbols")
	}
	return nil
}
