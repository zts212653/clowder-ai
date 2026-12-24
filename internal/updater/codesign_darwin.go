//go:build darwin

package updater

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// ResolveMacCodesignIdentity resolves the macOS codesigning identity from
// CLOWDER_CODESIGN_IDENTITY or auto-discovers the conventional
// "Clowder AI Local" self-signed certificate in the login keychain.
// Falls back to ad-hoc ("-") when none is configured.
func ResolveMacCodesignIdentity() MacCodesignIdentity {
	return resolveMacCodesignIdentityFrom(os.Getenv(MacCodesignIdentityEnv), listLocalMacCodesignIdentities)
}

func listLocalMacCodesignIdentities() []codesignIdentityEntry {
	if testing.Testing() {
		return nil
	}
	out, err := exec.Command("security", "find-identity", "-p", "codesigning").CombinedOutput()
	if err != nil {
		return nil
	}
	return parseSecurityFindIdentityOutput(string(out))
}

func runCodesign(identity, identifier, target string) error {
	args := []string{"--force", "--sign", identity}
	if strings.TrimSpace(identifier) != "" {
		args = append(args, "--identifier", identifier)
	}
	args = append(args, target)
	if out, err := exec.Command("codesign", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("codesign %s (%s): %w (%s)", filepath.Base(target), identity, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func signMacAppBundleWithIdentity(appPath, identity string) error {
	cliPath := filepath.Join(appPath, "Contents", "Resources", "bin", "clowder")
	if fi, err := os.Stat(cliPath); err == nil && !fi.IsDir() {
		if err := runCodesign(identity, MacCLIBundleIdentifier, cliPath); err != nil {
			return err
		}
	}
	return runCodesign(identity, "", appPath)
}

// SignMacAppBundle strips extended attributes and signs the embedded clowder
// CLI and outer .app bundle using the resolved macOS codesign identity.
// When an auto-discovered local certificate fails (e.g. locked keychain), it
// logs a warning and falls back to ad-hoc signing so updates remain reliable.
func SignMacAppBundle(appPath string, out io.Writer) error {
	_ = exec.Command("xattr", "-cr", appPath).Run()
	id := ResolveMacCodesignIdentity()
	if !id.IsAdHoc() {
		if err := signMacAppBundleWithIdentity(appPath, id.Value); err == nil {
			if out != nil {
				fmt.Fprintf(out, "已使用代码签名证书 %s 签名桌面应用（升级将保留 macOS 权限）\n", id.Display)
			}
			return nil
		} else if id.Explicit {
			return fmt.Errorf("使用指定证书 %s 签名失败: %w", id.Display, err)
		} else if out != nil {
			fmt.Fprintf(out, "警告：本机证书 %s 签名失败（%v），已回退到 ad-hoc 签名\n", id.Display, err)
		}
	}
	if err := signMacAppBundleWithIdentity(appPath, "-"); err != nil {
		return fmt.Errorf("codesign app bundle: %w", err)
	}
	return nil
}

// MaybeResignAdHocMacAppBundle re-signs an ad-hoc .app bundle (e.g. extracted
// from an unsigned GitHub Release DMG) with the local persistent certificate
// when one is available, preserving macOS TCC permissions across upgrades.
// Official TeamIdentifier-signed bundles are left untouched unless the user
// explicitly set CLOWDER_CODESIGN_IDENTITY.
func MaybeResignAdHocMacAppBundle(appPath string, out io.Writer) error {
	id := ResolveMacCodesignIdentity()
	if id.IsAdHoc() {
		return nil
	}
	if !id.Explicit && !isPathAdHocSigned(appPath) {
		return nil
	}
	return SignMacAppBundle(appPath, out)
}

// MaybeSignStandaloneMacCLI signs a standalone macOS clowder CLI binary with
// the resolved persistent certificate when available and the binary is
// unsigned/ad-hoc signed.
func MaybeSignStandaloneMacCLI(binPath string, out io.Writer) error {
	id := ResolveMacCodesignIdentity()
	if id.IsAdHoc() {
		return nil
	}
	if !id.Explicit && !isPathAdHocSigned(binPath) {
		return nil
	}
	if err := runCodesign(id.Value, MacCLIBundleIdentifier, binPath); err != nil {
		if id.Explicit {
			return fmt.Errorf("使用指定证书 %s 签名 CLI 失败: %w", id.Display, err)
		}
		if out != nil {
			fmt.Fprintf(out, "警告：本机证书 %s 签名 CLI 失败（%v），保留默认签名\n", id.Display, err)
		}
	}
	return nil
}

func isPathAdHocSigned(path string) bool {
	out, _ := exec.Command("codesign", "-dvv", path).CombinedOutput()
	return isAdHocCodesignOutput(string(out))
}
