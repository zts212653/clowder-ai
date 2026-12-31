//go:build testversion

package accounts

func init() { disableHostKeychain = true }
