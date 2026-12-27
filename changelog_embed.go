package clowder

import "embed"

// EmbeddedChangelogJSON embeds the repository root changelog.json so the binary
// serves structured release history locally without duplicating or generating a
// second changelog file.
//
//go:embed changelog.json
var EmbeddedChangelogJSON []byte

// EmbeddedBuiltinSkills contains the skills shipped with Clowder.
//
//go:embed .agents/skills/rsi-evolution
var EmbeddedBuiltinSkills embed.FS
