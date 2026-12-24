package clowder

import _ "embed"

// EmbeddedChangelogJSON embeds the repository root changelog.json so the binary
// serves structured release history locally without duplicating or generating a
// second changelog file.
//
//go:embed changelog.json
var EmbeddedChangelogJSON []byte
