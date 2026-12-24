//go:build !windows && !darwin

package netproxy

import "net/url"

func detectSystemProxy(_ *url.URL) (*url.URL, error) {
	return nil, nil
}
