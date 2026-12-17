//go:build !js

// The client core against an in-process SSH and SFTP server (the producer's gate of
// DEVICE-EXCHANGE item AH, the SFTP boundary of SHARE-SESSION). These are the checks the page
// cannot make without a live server: the host-key pin, the two authentications, and the file
// operations the folder surface drives.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const (
	testUser    = "share-user"
	testPass    = "shared-password"
	testPin     = "1234"
	testRoot    = "demo-root"
	testWallPin = "pin-protected"
)

// fixture is one in-process server: an ed25519 host key, one shared login, one PIN-protected
// proof, and an SFTP subsystem over the OS filesystem under a temp directory.
type fixture struct {
	fp         string
	dir        string
	clientConn net.Conn // the client's side of the pipe to the in-process server
	answerLog  []string // the keyboard-interactive answers the server saw, in order
}

func fingerprintOf(key ssh.PublicKey) string { return canonicalFingerprint(key) }

func startFixture(t *testing.T) *fixture {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, testRoot), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, testRoot, "hello.txt"), []byte("hello tunnel"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, testRoot, testWallPin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, testRoot, testWallPin, "secret.txt"), []byte("behind the pin"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	fx := &fixture{fp: fingerprintOf(signer.PublicKey()), dir: dir}
	config := &ssh.ServerConfig{
		PasswordCallback: func(meta ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
			if meta.User() == testUser && string(password) == testPass {
				return nil, nil
			}
			return nil, fmt.Errorf("password rejected for %s", meta.User())
		},
		KeyboardInteractiveCallback: func(meta ssh.ConnMetadata, challenge ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			answers, err := challenge("Resource PIN proof", "", []string{"Resource", "Password", "PIN"}, []bool{false, false, false})
			if err != nil {
				return nil, err
			}
			fx.answerLog = answers
			if len(answers) == 3 && answers[0] == testRoot && answers[1] == testPass && answers[2] == testPin {
				return nil, nil
			}
			return nil, fmt.Errorf("the proof was refused")
		},
	}
	config.AddHostKey(signer)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go serveListener(listener, config, dir)
	clientConn, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	fx.clientConn = clientConn
	t.Cleanup(func() { _ = clientConn.Close() })
	return fx
}

func serveListener(listener net.Listener, config *ssh.ServerConfig, dir string) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		go serveSftp(conn, config, dir)
	}
}

func serveSftp(conn net.Conn, config *ssh.ServerConfig, dir string) {
	serverConn, chans, requests, err := ssh.NewServerConn(conn, config)
	if err != nil {
		return
	}
	go ssh.DiscardRequests(requests)
	for newChannel := range chans {
		if newChannel.ChannelType() != "session" {
			newChannel.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		channel, requests, err := newChannel.Accept()
		if err != nil {
			continue
		}
		// The subsystem request must be answered before the client's SFTP handshake proceeds.
		go func(in <-chan *ssh.Request) {
			for req := range in {
				name := ""
				if len(req.Payload) >= 4 {
					length := int(req.Payload[0])<<24 | int(req.Payload[1])<<16 | int(req.Payload[2])<<8 | int(req.Payload[3])
					if length >= 0 && 4+length <= len(req.Payload) {
						name = string(req.Payload[4 : 4+length])
					}
				}
				req.Reply(req.Type == "subsystem" && name == "sftp", nil)
			}
		}(requests)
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

func connectOptions(fx *fixture) Options {
	return Options{
		HostKeyFingerprint: fx.fp,
		Username:           testUser,
		Password:           testPass,
	}
}

// rootOnWindows is the temp directory in the forward-slash form the client joins paths against.
func rootOnWindows(dir string) string { return filepath.ToSlash(dir) }

func TestConnectHostKeyChecked(t *testing.T) {
	fx := startFixture(t)
	clientConn := fx.clientConn
	// The pin is another key's fingerprint: the handshake ends before any byte of the session.
	options := connectOptions(fx)
	options.HostKeyFingerprint = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	options.Answers = nil
	_, err := Connect(clientConn, options, rootOnWindows(fx.dir))
	if err == nil {
		t.Fatal("a wrong fingerprint connected")
	}
	if classOf(err) != FailHostKey {
		t.Fatalf("class: expected %s, got %s (%v)", FailHostKey, classOf(err), err)
	}
}

func TestConnectMissingFingerprintRefused(t *testing.T) {
	fx := startFixture(t)
	clientConn := fx.clientConn
	options := connectOptions(fx)
	options.HostKeyFingerprint = ""
	_, err := Connect(clientConn, options, rootOnWindows(fx.dir))
	if err == nil || classOf(err) != FailArguments {
		t.Fatalf("an empty pin must be refused before the connection: %v", err)
	}
}

func TestPasswordAuthAndFileOperations(t *testing.T) {
	fx := startFixture(t)
	clientConn := fx.clientConn
	client, err := Connect(clientConn, connectOptions(fx), rootOnWindows(fx.dir))
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer client.Close()

	entries, err := client.List(testRoot)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 2 || entries[0].Name != "hello.txt" {
		t.Fatalf("list: %+v", entries)
	}
	if !entries[1].IsDir || entries[1].Name != testWallPin {
		t.Fatalf("list order or kind: %+v", entries)
	}

	handle, size, err := client.OpenRead(testRoot + "/hello.txt")
	if err != nil {
		t.Fatalf("openRead: %v", err)
	}
	if size != int64(len("hello tunnel")) {
		t.Fatalf("size: %d", size)
	}
	chunk, err := client.ReadChunk(handle, 0, int(size))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(chunk) != "hello tunnel" {
		t.Fatalf("read: %q", chunk)
	}
	if err := client.CloseHandle(handle); err != nil {
		t.Fatalf("closeHandle: %v", err)
	}

	writeHandle, err := client.OpenWrite(testRoot + "/uploaded.txt")
	if err != nil {
		t.Fatalf("openWrite: %v", err)
	}
	if err := client.WriteChunk(writeHandle, 0, []byte("uploaded bytes")); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := client.CloseHandle(writeHandle); err != nil {
		t.Fatalf("close write: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(fx.dir, testRoot, "uploaded.txt"))
	if err != nil || string(data) != "uploaded bytes" {
		t.Fatalf("uploaded content: %q (%v)", data, err)
	}

	if err := client.Mkdir(testRoot + "/made-here"); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(fx.dir, testRoot, "made-here")); err != nil {
		t.Fatalf("mkdir landed nowhere: %v", err)
	}

	if err := client.Rename(testRoot+"/uploaded.txt", testRoot+"/moved.txt"); err != nil {
		t.Fatalf("rename: %v", err)
	}
	if _, err := os.Stat(filepath.Join(fx.dir, testRoot, "moved.txt")); err != nil {
		t.Fatalf("rename landed nowhere: %v", err)
	}

	if err := client.Remove(testRoot + "/moved.txt"); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if err := client.RemoveDir(testRoot + "/made-here"); err != nil {
		t.Fatalf("removeDir: %v", err)
	}

	// An escape leaves the root and is refused before anything is sent.
	if _, err := client.List(testRoot + "/../outside"); err == nil {
		t.Fatal("a traversal above the root was sent")
	}
	if _, err := client.List("../sibling"); err == nil {
		t.Fatal("a relative traversal above the root was sent")
	}
}

func TestKeyboardInteractiveProof(t *testing.T) {
	fx := startFixture(t)
	clientConn := fx.clientConn
	options := connectOptions(fx)
	options.KeyboardInteractive = true
	// The amendment's order: Resource (the root name without its leading slash), Password, PIN.
	options.Answers = []string{testRoot, testPass, testPin}
	client, err := Connect(clientConn, options, rootOnWindows(fx.dir))
	if err != nil {
		t.Fatalf("connect with the proof: %v", err)
	}
	defer client.Close()
	if len(fx.answerLog) != 3 || fx.answerLog[2] != testPin {
		t.Fatalf("the answers the server saw: %v", fx.answerLog)
	}
	entries, err := client.List(testRoot + "/" + testWallPin)
	if err != nil {
		t.Fatalf("list inside the protected root: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "secret.txt" {
		t.Fatalf("protected root contents: %+v", entries)
	}
}

func TestWrongPinRefused(t *testing.T) {
	fx := startFixture(t)
	clientConn := fx.clientConn
	options := connectOptions(fx)
	options.KeyboardInteractive = true
	options.Answers = []string{testRoot, testPass, "9999"}
	_, err := Connect(clientConn, options, rootOnWindows(fx.dir))
	if err == nil || classOf(err) != FailAuth {
		t.Fatalf("a wrong PIN must be an auth refusal: %v", err)
	}
	if strings.Contains(err.Error(), testPin) || strings.Contains(err.Error(), "9999") {
		t.Fatal("the refusal text names an answer of the challenge")
	}
}

func TestWrongPasswordRefused(t *testing.T) {
	fx := startFixture(t)
	clientConn := fx.clientConn
	options := connectOptions(fx)
	options.Password = "not-it"
	_, err := Connect(clientConn, options, rootOnWindows(fx.dir))
	if err == nil || classOf(err) != FailAuth {
		t.Fatalf("a wrong password must be an auth refusal: %v", err)
	}
}

func TestFingerprintFormMatches(t *testing.T) {
	// The fp form of item BA: SHA256 and standard base64 without padding, 43 characters.
	fx := startFixture(t)
	body := strings.TrimPrefix(fx.fp, "SHA256:")
	if len(body) != 43 || strings.Contains(body, "=") {
		t.Fatalf("fingerprint form: %q", fx.fp)
	}
	if !sameFingerprint(fx.fp, fx.fp) {
		t.Fatal("the same fingerprint did not match itself")
	}
	if sameFingerprint(fx.fp, fx.fp+"=") {
		t.Log("padding tolerated")
	}
	if sameFingerprint("SHA256:" + strings.Repeat("A", 43), fx.fp) {
		t.Fatal("a different fingerprint matched")
	}
}
