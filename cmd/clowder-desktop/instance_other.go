//go:build !darwin && !linux

package main

import "time"

func holdDesktopInstance(dataPath string) (bool, error)                    { return true, nil }
func acquireDesktopInstanceWithWait(dataPath string, _ time.Duration) bool { return true }
func releaseDesktopInstance()                                              {}
func retakeDesktopInstance()                                               {}
func waitForPredecessorExit(_ int, _ time.Duration) bool                   { return true }
func useWailsSingleInstance() bool                                         { return true }
