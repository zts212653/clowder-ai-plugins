//go:build !windows

package main

import (
	"path/filepath"
	"runtime"

	"github.com/ebitengine/purego"
)

func loadSherpaPlatform(dir string, a *sherpaAPI) error {
	ext := ".so"
	if runtime.GOOS == "darwin" {
		ext = ".dylib"
	}
	_, _ = purego.Dlopen(filepath.Join(dir, "libonnxruntime"+ext), purego.RTLD_NOW|purego.RTLD_GLOBAL)
	h, err := purego.Dlopen(filepath.Join(dir, sherpaLibName()), purego.RTLD_NOW|purego.RTLD_GLOBAL)
	if err != nil {
		return err
	}
	return registerSherpa(h, a)
}
