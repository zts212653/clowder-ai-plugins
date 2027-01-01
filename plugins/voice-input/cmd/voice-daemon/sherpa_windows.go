//go:build windows

package main

import (
	"path/filepath"
	"syscall"
)

var loadedDLLs []*syscall.DLL

func loadSherpaPlatform(dir string, a *sherpaAPI) error {
	ort, err := syscall.LoadDLL(filepath.Join(dir, "onnxruntime.dll"))
	if err != nil {
		return err
	}
	d, err := syscall.LoadDLL(filepath.Join(dir, sherpaLibName()))
	if err != nil {
		return err
	}
	loadedDLLs = append(loadedDLLs, ort, d)
	return registerSherpa(uintptr(d.Handle), a)
}
