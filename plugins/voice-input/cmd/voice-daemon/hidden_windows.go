//go:build windows

package main

import "os/exec"
import "syscall"

func hideWindow(c *exec.Cmd) { c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }
