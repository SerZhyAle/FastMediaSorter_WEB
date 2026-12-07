//go:build !js

// A local stand-in for the producer's SFTP boundary (FMSWEB-0018, phase 1 measurement only):
// one ed25519 host key, the shared login, the three-field Resource PIN proof of SHARE-SESSION
// 1.2, and an SFTP subsystem over a temp directory that holds one small file and one 1 MiB file.
// It prints its host-key fingerprint and the directory it serves, then listens until stopped.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"path/filepath"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

func sha256Sum(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

func base64NoPad(b []byte) string {
	return base64.StdEncoding.WithPadding(base64.NoPadding).EncodeToString(b)
}

const (
	user     = "share-user"
	password = "shared-password"
	pin      = "1234"
	rootName = "demo-root"
)

func fingerprintOf(key ssh.PublicKey) string {
	return "SHA256:" + base64NoPad(sha256Sum(key.Marshal()))
}

func main() {
	dir, err := os.MkdirTemp("", "fms-fakeworker")
	if err != nil {
		panic(err)
	}
	root := filepath.Join(dir, rootName)
	if err := os.MkdirAll(root, 0o755); err != nil {
		panic(err)
	}
	if err := os.WriteFile(filepath.Join(root, "hello.txt"), []byte("hello tunnel"), 0o644); err != nil {
		panic(err)
	}
	big := make([]byte, 1048576)
	for i := range big {
		big[i] = byte(i)
	}
	if err := os.WriteFile(filepath.Join(root, "one-mib.bin"), big, 0o644); err != nil {
		panic(err)
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	_ = pub
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		panic(err)
	}
	config := &ssh.ServerConfig{
		PasswordCallback: func(meta ssh.ConnMetadata, attempt []byte) (*ssh.Permissions, error) {
			if meta.User() == user && string(attempt) == password {
				return nil, nil
			}
			return nil, fmt.Errorf("password rejected")
		},
		KeyboardInteractiveCallback: func(meta ssh.ConnMetadata, challenge ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			answers, err := challenge("Resource PIN proof", "", []string{"Resource", "Password", "PIN"}, []bool{false, false, false})
			if err != nil {
				return nil, err
			}
			if len(answers) == 3 && answers[0] == rootName && answers[1] == password && answers[2] == pin {
				return nil, nil
			}
			return nil, fmt.Errorf("the proof was refused")
		},
	}
	config.AddHostKey(signer)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	fmt.Printf("FINGERPRINT %s\n", fingerprintOf(signer.PublicKey()))
	fmt.Printf("ROOT %s\n", root)
	fmt.Printf("LISTEN %s\n", listener.Addr().String())
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		go serve(conn, config, dir)
	}
}

func serve(conn net.Conn, config *ssh.ServerConfig, dir string) {
	serverConn, chans, requests, err := ssh.NewServerConn(conn, config)
	if err != nil {
		_ = conn.Close()
		return
	}
	go ssh.DiscardRequests(requests)
	for newChannel := range chans {
		if newChannel.ChannelType() != "session" {
			newChannel.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		channel, channelRequests, err := newChannel.Accept()
		if err != nil {
			continue
		}
		go func(in <-chan *ssh.Request) {
			for req := range in {
				name := ""
				if len(req.Payload) >= 4 {
					length := int(binary.BigEndian.Uint32(req.Payload[:4]))
					if 4+length <= len(req.Payload) {
						name = string(req.Payload[4 : 4+length])
					}
				}
				req.Reply(req.Type == "subsystem" && name == "sftp", nil)
			}
		}(channelRequests)
		server, err := sftp.NewServer(channel)
		if err != nil {
			continue
		}
		go func() {
			_ = server.Serve()
			_ = server.Close()
		}()
	}
	_ = serverConn.Close()
}
