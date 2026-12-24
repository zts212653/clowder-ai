//go:build !darwin

package updater

import "io"

// ResolveMacCodesignIdentity returns ad-hoc on non-macOS platforms.
func ResolveMacCodesignIdentity() MacCodesignIdentity {
	return MacCodesignIdentity{Value: "-", Display: "ad-hoc (-)"}
}

// SignMacAppBundle is a no-op on non-macOS platforms.
func SignMacAppBundle(string, io.Writer) error { return nil }

// MaybeResignAdHocMacAppBundle is a no-op on non-macOS platforms.
func MaybeResignAdHocMacAppBundle(string, io.Writer) error { return nil }

// MaybeSignStandaloneMacCLI is a no-op on non-macOS platforms.
func MaybeSignStandaloneMacCLI(string, io.Writer) error { return nil }
