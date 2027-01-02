// SPDX-License-Identifier: MIT
// Command pcpair serves the isolated PC lab for its parent process.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

const endpoint = "127.0.0.1:31443"

var errService = errors.New("gateway stopped")

func main() {
	if len(os.Args) != 2 || !validHost() {
		fmt.Fprintln(os.Stderr, "pcpair: invalid host or arguments")
		os.Exit(2)
	}
	signal.Ignore(syscall.SIGPIPE)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	err := run(ctx, os.Args[1], os.Stdin, os.Stdout, func() (net.Listener, error) {
		return net.Listen("tcp4", endpoint)
	})
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "pcpair: gateway failed")
		os.Exit(1)
	}
}

func run(parent context.Context, dir string, in io.Reader, out io.Writer, listen func() (net.Listener, error)) (result error) {
	root, err := openDirectory(dir)
	if err != nil {
		return errHandover
	}
	defer root.Close()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	frames := make(chan frame)
	go readFrames(ctx, in, frames)
	var first frame
	select {
	case <-ctx.Done():
		return nil
	case first = <-frames:
		if first.err != nil || !first.initial() {
			return errView
		}
	}
	cert, bundle, err := identity(time.Now())
	if err != nil {
		return errService
	}
	listener, err := listen()
	if err != nil {
		return errService
	}
	defer listener.Close()
	host := listener.Addr().String()
	ip, _, err := net.SplitHostPort(host)
	if err != nil || ip != "127.0.0.1" {
		return errService
	}
	if ctx.Err() != nil {
		return nil
	}
	g := newGateway(host, bundle.Ticket, first.snapshot, out, time.Now)
	cleanup, err := publish(root, bundle)
	if err != nil {
		return errHandover
	}
	defer func() {
		if cleanup() != nil {
			result = errHandover
		}
	}()

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	server := &http.Server{
		Handler:   g,
		ErrorLog:  log.New(io.Discard, "", 0),
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{cert}, SessionTicketsDisabled: true},
		Protocols: protocols, DisableGeneralOptionsHandler: true,
		ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 6 * time.Second, WriteTimeout: 6 * time.Second,
		IdleTimeout: 15 * time.Second, MaxHeaderBytes: 8 << 10,
	}
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		_ = server.ServeTLS(listener, "", "")
	}()
	defer func() {
		g.stop()
		server.Close()
		<-exited
	}()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-exited:
			return errService
		case <-g.failed:
			return errService
		case f := <-frames:
			if f.err == io.EOF {
				return nil
			}
			if f.err != nil || !g.advance(f.snapshot) {
				return errView
			}
		}
	}
}
