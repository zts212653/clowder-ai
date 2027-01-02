// SPDX-License-Identifier: MIT
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"net"
	"time"
)

type pairing struct {
	Version int    `json:"v"`
	CA      string `json:"ca"`
	Pin     string `json:"pin"`
	Ticket  string `json:"ticket"`
}

func token() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

type grant struct {
	digest [sha256.Size]byte
	until  time.Time
}

func newGrant(value string, until time.Time) grant {
	return grant{sha256.Sum256([]byte(value)), until}
}

func (g grant) accepts(value string, now time.Time) bool {
	candidate := sha256.Sum256([]byte(value))
	return now.Before(g.until) && subtle.ConstantTimeCompare(g.digest[:], candidate[:]) == 1
}

// A separate signing key is discarded once the only leaf has been issued.
func identity(now time.Time) (tls.Certificate, pairing, error) {
	var cert tls.Certificate
	var bundle pairing
	issuer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return cert, bundle, err
	}
	ca := &x509.Certificate{
		Subject:   pkix.Name{CommonName: "PC Lab Ephemeral CA"},
		NotBefore: now.Add(-5 * time.Minute), NotAfter: now.Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign,
	}
	root, err := x509.CreateCertificate(rand.Reader, ca, ca, &issuer.PublicKey, issuer)
	if err != nil {
		return cert, bundle, err
	}
	ca, err = x509.ParseCertificate(root)
	if err != nil {
		return cert, bundle, err
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return cert, bundle, err
	}
	server := &x509.Certificate{
		Subject:   pkix.Name{CommonName: "PC Lab Loopback"},
		NotBefore: ca.NotBefore, NotAfter: ca.NotAfter,
		IPAddresses:           []net.IP{net.IPv4(127, 0, 0, 1)},
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, server, ca, &key.PublicKey, issuer)
	if err != nil {
		return cert, bundle, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return cert, bundle, err
	}
	pin := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
	cert = tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
	bundle = pairing{
		Version: 1,
		CA:      string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: root})),
		Pin:     base64.StdEncoding.EncodeToString(pin[:]),
		Ticket:  token(),
	}
	return cert, bundle, nil
}
