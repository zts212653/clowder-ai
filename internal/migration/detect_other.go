//go:build !windows

package migration

func extraDefaultRoots() []string {
	return nil
}
