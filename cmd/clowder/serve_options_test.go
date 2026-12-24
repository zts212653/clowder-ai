package main

import (
	"slices"
	"testing"
)

func TestBuildServeOptionsDoesNotSeedCwdProject(t *testing.T) {
	t.Parallel()
	opts := buildServeOptions("127.0.0.1:0", "/tmp/clowder-test.db", "/tmp/clowder", false)
	if opts.SeedCwdProject {
		t.Fatalf("expected CLI serve options to align with desktop (SeedCwdProject=false), got true")
	}
	managedOpts := buildServeOptions("127.0.0.1:0", "/tmp/clowder-test.db", "/tmp/clowder", true)
	if !managedOpts.ManagedByDesktop {
		t.Fatal("expected ManagedByDesktop=true to propagate into localserver.Options")
	}
}

func TestDetachedServeArgsPropagatesManagedByDesktop(t *testing.T) {
	t.Parallel()
	plain := detachedServeArgs("127.0.0.1:3030", "/tmp/clowder.db", false)
	if slices.Contains(plain, "--managed-by-desktop") {
		t.Fatalf("did not expect --managed-by-desktop in %v", plain)
	}
	managed := detachedServeArgs("127.0.0.1:3030", "/tmp/clowder.db", true)
	if !slices.Contains(managed, "--managed-by-desktop") {
		t.Fatalf("expected --managed-by-desktop in %v", managed)
	}
}
