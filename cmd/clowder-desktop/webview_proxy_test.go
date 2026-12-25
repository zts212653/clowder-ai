package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestBuildWebViewProxyArgsEmptyServer(t *testing.T) {
	t.Parallel()
	if args := buildWebViewProxyArgs("", "localhost;127.0.0.1"); args != nil {
		t.Fatalf("expected nil args for empty proxy server, got %v", args)
	}
	if args := buildWebViewProxyArgs("   ", "<-loopback>"); args != nil {
		t.Fatalf("expected nil args for blank proxy server, got %v", args)
	}
}

func TestBuildWebViewProxyArgsSkipsWithoutSubtractLoopback(t *testing.T) {
	t.Parallel()
	for _, override := range []string{
		"",
		"*.corp.example;10.*;127.0.0.1*;localhost;<local>",
		"localhost;127.0.0.1;[::1]",
	} {
		if args := buildWebViewProxyArgs("proxy.example.com:8080", override); args != nil {
			t.Fatalf("expected nil args when <-loopback> is absent (%q), got %v", override, args)
		}
	}
}

func TestBuildWebViewProxyArgsRestoresLoopbackBypass(t *testing.T) {
	t.Parallel()
	args := buildWebViewProxyArgs(
		"proxy.example.com:8080",
		"*.corp.example;10.*;127.0.0.1*;localhost;<-loopback>;<local>",
	)
	want := []string{
		"--proxy-server=proxy.example.com:8080",
		"--proxy-bypass-list=localhost;127.0.0.1;[::1];*.corp.example;10.*;127.0.0.1*;<local>",
	}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("got %v, want %v", args, want)
	}
	if strings.Contains(strings.Join(args, " "), "<-loopback>") {
		t.Fatalf("<-loopback> must be dropped from bypass list: %v", args)
	}
}

func TestBuildWebViewProxyArgsDedupesLoopbackRules(t *testing.T) {
	t.Parallel()
	args := buildWebViewProxyArgs("proxy:8080", "LOCALHOST, 127.0.0.1; <-LOOPBACK> ; localhost ;[::1]")
	want := "--proxy-bypass-list=localhost;127.0.0.1;[::1]"
	if len(args) != 2 || args[1] != want {
		t.Fatalf("got %v, want second arg %q", args, want)
	}
}
