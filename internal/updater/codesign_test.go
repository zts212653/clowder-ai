package updater

import "testing"

func TestParseSecurityFindIdentityOutput(t *testing.T) {
	t.Parallel()
	sample := `
Policy: Code Signing
  Matching identities
  1) 1A905929CDB9168FAA6F57A9BB6097870D7D1144 "Clowder AI Local" (CSSMERR_TP_NOT_TRUSTED)
  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Expired Cert" (CSSMERR_TP_CERT_EXPIRED)
  3) CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC "Developer ID Application: Example (TEAM123456)"
     3 identities found

  Valid identities only
  1) CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC "Developer ID Application: Example (TEAM123456)"
     1 valid identities found
`
	entries := parseSecurityFindIdentityOutput(sample)
	if len(entries) != 3 {
		t.Fatalf("got %d entries, want 3: %#v", len(entries), entries)
	}
	if entries[0].Hash != "1A905929CDB9168FAA6F57A9BB6097870D7D1144" ||
		entries[0].Name != "Clowder AI Local" ||
		entries[0].Status != "CSSMERR_TP_NOT_TRUSTED" {
		t.Fatalf("unexpected entry[0]: %#v", entries[0])
	}
	if entries[1].Status != "CSSMERR_TP_CERT_EXPIRED" {
		t.Fatalf("unexpected entry[1]: %#v", entries[1])
	}
	if entries[2].Name != "Developer ID Application: Example (TEAM123456)" || entries[2].Status != "" {
		t.Fatalf("unexpected entry[2]: %#v", entries[2])
	}
}

func TestResolveMacCodesignIdentity(t *testing.T) {
	t.Parallel()
	entries := []codesignIdentityEntry{
		{Hash: "1111111111111111111111111111111111111111", Name: DefaultMacCodesignIdentity, Status: "CSSMERR_TP_CERT_EXPIRED"},
		{Hash: "2222222222222222222222222222222222222222", Name: DefaultMacCodesignIdentity, Status: "CSSMERR_TP_NOT_TRUSTED"},
		{Hash: "3333333333333333333333333333333333333333", Name: DefaultMacCodesignIdentity, Status: ""},
		{Hash: "4444444444444444444444444444444444444444", Name: "Custom Local Cert", Status: "CSSMERR_TP_NOT_TRUSTED"},
	}
	lookup := func() []codesignIdentityEntry { return entries }

	// 1. Default auto-discovery skips expired and prefers trusted over untrusted self-signed.
	id := resolveMacCodesignIdentityFrom("", lookup)
	if id.Value != "3333333333333333333333333333333333333333" || id.Explicit || id.IsAdHoc() {
		t.Fatalf("unexpected auto-discovered identity: %#v", id)
	}

	// 2. Falls back to untrusted self-signed when no trusted copy exists.
	id = resolveMacCodesignIdentityFrom("", func() []codesignIdentityEntry { return entries[:2] })
	if id.Value != "2222222222222222222222222222222222222222" || id.Explicit {
		t.Fatalf("expected self-signed fallback, got %#v", id)
	}

	// 3. Explicit "-" forces ad-hoc without using keychain cert.
	id = resolveMacCodesignIdentityFrom("-", lookup)
	if !id.IsAdHoc() || !id.Explicit {
		t.Fatalf("expected explicit ad-hoc, got %#v", id)
	}

	// 4. Explicit cert name resolves to its SHA-1 hash.
	id = resolveMacCodesignIdentityFrom("Custom Local Cert", lookup)
	if id.Value != "4444444444444444444444444444444444444444" || !id.Explicit {
		t.Fatalf("expected custom cert hash, got %#v", id)
	}

	// 5. Explicit unknown identity passes through untouched.
	id = resolveMacCodesignIdentityFrom("Developer ID Application: Acme", lookup)
	if id.Value != "Developer ID Application: Acme" || !id.Explicit {
		t.Fatalf("expected pass-through identity, got %#v", id)
	}

	// 6. Empty keychain falls back to ad-hoc.
	id = resolveMacCodesignIdentityFrom("", func() []codesignIdentityEntry { return nil })
	if !id.IsAdHoc() || id.Explicit {
		t.Fatalf("expected implicit ad-hoc, got %#v", id)
	}
}

func TestIsAdHocCodesignOutput(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		want bool
	}{
		{
			name: "adhoc bundle",
			raw:  "Executable=/Applications/Clowder AI.app/Contents/MacOS/clowder-desktop\nCodeDirectory v=20400 size=81743 flags=0x2(adhoc)\nSignature=adhoc\nTeamIdentifier=not set\n",
			want: true,
		},
		{
			name: "linker-signed binary",
			raw:  "CodeDirectory v=20400 size=298814 flags=0x20002(adhoc,linker-signed)\nSignature=adhoc\nTeamIdentifier=not set\n",
			want: true,
		},
		{
			name: "unsigned",
			raw:  "/tmp/foo: code object is not signed at all\n",
			want: true,
		},
		{
			name: "self-signed local cert",
			raw:  "CodeDirectory v=20400 size=236 flags=0x0(none)\nAuthority=Clowder AI Local\nTeamIdentifier=not set\n",
			want: false,
		},
		{
			name: "official Apple Developer ID",
			raw:  "CodeDirectory v=20500 size=1024 flags=0x10000(runtime)\nAuthority=Developer ID Application: Example\nTeamIdentifier=ABCD123456\n",
			want: false,
		},
	}
	for _, tc := range cases {
		if got := isAdHocCodesignOutput(tc.raw); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}
