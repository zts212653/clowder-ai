//go:build !windows

package server

import "context"

func unlinkJunctions(context.Context, string, func() error) (map[string]bool, error) { return nil, nil }
