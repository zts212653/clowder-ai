package main

import "testing"

func TestBuildServeOptionsDoesNotSeedCwdProject(t *testing.T) {
	t.Parallel()
	opts := buildServeOptions("127.0.0.1:0", "/tmp/clowder-test.db", "/tmp/clowder", false)
	if opts.SeedCwdProject {
		t.Fatalf("expected CLI serve options to align with desktop (SeedCwdProject=false), got true")
	}
}
