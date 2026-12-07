// The SSH and SFTP client core of FastMediaSorter for Web (FMSWEB-0018). A folder of another
// device of the account is reached through the exchange tunnel (DEVICE-EXCHANGE 7.5): this code
// runs the SSH conversation over the byte stream the page feeds it, checks the host key against
// the fingerprint of the opened sealed descriptor before the first byte of the handshake
// (DEVICE-EXCHANGE item DI, SHARE-SESSION rule 7 - never a silent accept, never a prompt to
// trust), authenticates with the password of the descriptor, and for a protected root answers
// the keyboard-interactive challenge of the Resource PIN authorization amendment (SHARE-SESSION
// 1.2) - the only method for a protected root, with the Resource, Password and PIN fields in the
// order the amendment freezes.
//
// Failure classes (SHARE-SESSION O2): the transport, the host key, the authentication and the
// SFTP status are distinct values, and the page reacts to each differently - a transport failure
// may reconnect, a host-key mismatch never reconnects and never accepts a new key, an
// authentication refusal is an ordinary refusal to show, an SFTP status is an application
// result. No log exists in this code, and no answer of the keyboard-interactive challenge is
// ever stringified: the PIN exists only as bytes inside the challenge handler.
package main

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// The failure classes of SHARE-SESSION O2, one value per required reaction.
const (
	FailTransport = "transport" // EOF, close, reset, timeout: the page may reconnect transparently
	FailHostKey   = "hostkey"   // presented fingerprint differs from the pin: never reconnect, never accept
	FailAuth      = "auth"      // the password or the PIN proof was refused: an ordinary refusal
	FailSftp      = "sftp"      // an SFTP status code: an ordinary application result
	FailArguments = "args"      // a request the client refuses before the connection opens
)

// ClassError carries one failure class; Message is the technical text for the page's diagnostic
// line, never a log entry, and never contains an answer of a challenge.
type ClassError struct {
	Class   string
	Message string
}

func (e *ClassError) Error() string { return e.Class + ": " + e.Message }

func classOf(err error) string {
	var ce *ClassError
	if errors.As(err, &ce) {
		return ce.Class
	}
	return FailTransport
}

func fail(class, format string, args ...any) error {
	return &ClassError{Class: class, Message: fmt.Sprintf(format, args...)}
}

// opClass classifies what an operation on an open session returned: our own refusals keep their
// class, an SFTP status is an application result (SHARE-SESSION O2, class four), and anything
// else is the wire failing under the operation - transport.
func opClass(err error) error {
	if err == nil {
		return nil
	}
	var ce *ClassError
	if errors.As(err, &ce) {
		return err
	}
	var status *sftp.StatusError
	if errors.As(err, &status) {
		return fail(FailSftp, "%v", err)
	}
	return fail(FailTransport, "%v", err)
}

// Entry is one item of a directory listing. ModTime is Unix milliseconds; zero when the server
// sent none.
type Entry struct {
	Name    string `json:"name"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"`
}

// Options are the values the page passes for one SSH session. HostKeyFingerprint is required and
// is the fingerprint of the opened sealed descriptor (item DI); an empty value is refused before
// any connection. For a protected root KeyboardInteractive is true and the challenge is answered
// from Answers in the frozen order Resource, Password, PIN; the shared password stays first
// because the amendment's second field is the same shared SFTP password.
type Options struct {
	HostKeyFingerprint  string
	Username            string
	Password            string
	KeyboardInteractive bool
	Answers             []string
}

// Client is one authenticated SSH session with one SFTP subsystem. Every operation that carries
// a name or a path refuses the forms a wire name refuses (DEVICE-EXCHANGE item BW): empty, "." or
// "..", or a path that escapes the descriptor's root is sent nowhere.
type Client struct {
	ssh     *ssh.Client
	sftp    *sftp.Client
	root    string
	handles map[uint64]*sftp.File
	next    uint64
}

// canonicalFingerprint renders the SHA-256 fingerprint of a marshalled public key in the fp form
// of item BA: "SHA256:" and standard base64 without padding.
func canonicalFingerprint(key ssh.PublicKey) string {
	sum := sha256.Sum256(key.Marshal())
	return "SHA256:" + base64.StdEncoding.WithPadding(base64.NoPadding).EncodeToString(sum[:])
}

// sameFingerprint compares two fp values by their decoded bytes, so padding differences cannot
// decide the comparison. Anything undecodable never matches.
func sameFingerprint(pinned, presented string) bool {
	decode := func(value string) []byte {
		value = strings.TrimPrefix(strings.TrimSpace(value), "SHA256:")
		value = strings.TrimRight(value, "=")
		raw, err := base64.StdEncoding.WithPadding(base64.NoPadding).DecodeString(value)
		if err != nil || len(raw) != sha256.Size {
			return nil
		}
		return raw
	}
	pinBytes, givenBytes := decode(pinned), decode(presented)
	if len(pinBytes) != sha256.Size || len(givenBytes) != sha256.Size {
		return false
	}
	mismatch := 0
	for i := range pinBytes {
		mismatch |= int(pinBytes[i] ^ givenBytes[i])
	}
	return mismatch == 0
}

// cleanPath refuses the forms item BW refuses and keeps the path inside the descriptor's root
// when one is set. The server enforces the root too; this is the client's own gate. A relative
// path lands under the root; a traversal that would leave it is refused.
func (c *Client) cleanPath(path string) (string, error) {
	if strings.ContainsAny(path, "\x00") {
		return "", fail(FailArguments, "path carries a control character")
	}
	joined := path
	if !strings.HasPrefix(joined, "/") && c.root != "" && c.root != "/" {
		joined = c.root + "/" + joined
	}
	absolute := strings.HasPrefix(joined, "/")
	parts := strings.Split(joined, "/")
	stack := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part {
		case "", ".":
		case "..":
			if len(stack) == 0 {
				return "", fail(FailArguments, "path escapes the root")
			}
			stack = stack[:len(stack)-1]
		default:
			stack = append(stack, part)
		}
	}
	if len(stack) == 0 {
		if c.root == "" {
			return "/", nil
		}
		return c.root, nil
	}
	inside := strings.Join(stack, "/")
	if absolute {
		inside = "/" + inside
	}
	if c.root != "" && c.root != "/" && !strings.HasPrefix(inside, c.root) {
		return "", fail(FailArguments, "path escapes the root")
	}
	return inside, nil
}

// Connect runs the whole opening: the host-key check inside the handshake callback, the one
// authentication the options name, and the SFTP subsystem. A returned error carries one failure
// class. The host key is checked against the pinned fingerprint only - there is no fallback and
// no second chance.
func Connect(transport net.Conn, options Options, root string) (*Client, error) {
	if options.HostKeyFingerprint == "" {
		return nil, fail(FailArguments, "no host key fingerprint to check against")
	}
	if options.Username == "" {
		return nil, fail(FailArguments, "no user to authenticate as")
	}
	config := &ssh.ClientConfig{
		User: options.Username,
		HostKeyCallback: func(hostname string, remote net.Addr, key ssh.PublicKey) error {
			presented := canonicalFingerprint(key)
			if !sameFingerprint(options.HostKeyFingerprint, presented) {
				return fail(FailHostKey, "host key fingerprint differs from the sealed descriptor")
			}
			return nil
		},
		Timeout: 10 * time.Second,
	}
	if options.KeyboardInteractive {
		if len(options.Answers) != 3 {
			return nil, fail(FailArguments, "a protected root needs the three answers of the amendment")
		}
		answers := options.Answers
		config.Auth = []ssh.AuthMethod{ssh.KeyboardInteractive(func(name, instruction string, questions []string, echos []bool) ([]string, error) {
			// The amendment freezes three non-echo fields in this order: Resource, Password,
			// PIN. Anything else is not the producer's gate this client proves against.
			if len(questions) != 3 {
				return nil, fail(FailAuth, "the challenge is not the three fields of the amendment")
			}
			return []string{answers[0], answers[1], answers[2]}, nil
		})}
	} else {
		config.Auth = []ssh.AuthMethod{ssh.Password(options.Password)}
	}
	conn, channels, requests, err := ssh.NewClientConn(transport, "", config)
	if err != nil {
		// The host-key callback's error comes through as ours; the rest of the handshake is one
		// of the other two classes (SHARE-SESSION O2): an authentication refusal is auth,
		// everything else on the wire is transport.
		var ce *ClassError
		if errors.As(err, &ce) {
			return nil, err
		}
		if strings.Contains(err.Error(), "unable to authenticate") {
			return nil, fail(FailAuth, "%v", err)
		}
		if options.KeyboardInteractive {
			// The proof was the only method offered, so a wire end here is the producer's
			// refusal of the proof, not a network event; the worker never drops a live idle
			// connection (SHARE-SESSION guarantees 1 and 5).
			return nil, fail(FailAuth, "%v", err)
		}
		return nil, fail(FailTransport, "%v", err)
	}
	client := &Client{
		ssh:     ssh.NewClient(conn, channels, requests),
		root:    root,
		handles: make(map[uint64]*sftp.File),
	}
	sftpClient, err := sftp.NewClient(client.ssh)
	if err != nil {
		client.ssh.Close()
		return nil, fail(FailSftp, "the SFTP subsystem did not open (%v)", err)
	}
	client.sftp = sftpClient
	return client, nil
}

// Close ends the session: the SFTP subsystem, the SSH connection and the transport under it.
func (c *Client) Close() error {
	var first error
	if c.sftp != nil {
		first = c.sftp.Close()
	}
	if c.ssh != nil {
		if err := c.ssh.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// List returns the entries of one directory, sorted by name; the page sorts or groups as its
// surface orders.
func (c *Client) List(path string) ([]Entry, error) {
	clean, err := c.cleanPath(path)
	if err != nil {
		return nil, err
	}
	items, err := c.sftp.ReadDir(clean)
	if err != nil {
		return nil, opClass(err)
	}
	entries := make([]Entry, 0, len(items))
	for _, item := range items {
		entries = append(entries, Entry{
			Name:    item.Name(),
			IsDir:   item.IsDir(),
			Size:    item.Size(),
			ModTime: item.ModTime().UnixMilli(),
		})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	return entries, nil
}

// OpenRead opens one file for reading in chunks and reports its size, so the page can show a
// progress line and hand the browser a complete Blob.
func (c *Client) OpenRead(path string) (uint64, int64, error) {
	clean, err := c.cleanPath(path)
	if err != nil {
		return 0, 0, err
	}
	file, err := c.sftp.Open(clean)
	if err != nil {
		return 0, 0, opClass(err)
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return 0, 0, opClass(err)
	}
	c.next++
	c.handles[c.next] = file
	return c.next, info.Size(), nil
}

// ReadChunk reads at most length bytes of an open file at one offset. A short read is a valid
// result, not an error; the page drives chunks until it has the size OpenRead reported.
func (c *Client) ReadChunk(handle uint64, offset int64, length int) ([]byte, error) {
	file := c.handles[handle]
	if file == nil {
		return nil, fail(FailArguments, "no such open file")
	}
	if length <= 0 || length > 4*1048576 {
		return nil, fail(FailArguments, "chunk length out of bounds")
	}
	buf := make([]byte, length)
	read, err := file.ReadAt(buf, offset)
	if err != nil && err != io.EOF {
		return nil, opClass(err)
	}
	return buf[:read], nil
}

// OpenWrite creates or truncates one file for writing in chunks.
func (c *Client) OpenWrite(path string) (uint64, error) {
	clean, err := c.cleanPath(path)
	if err != nil {
		return 0, err
	}
	file, err := c.sftp.OpenFile(clean, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return 0, opClass(err)
	}
	c.next++
	c.handles[c.next] = file
	return c.next, nil
}

// WriteChunk writes one chunk of an open file at one offset.
func (c *Client) WriteChunk(handle uint64, offset int64, data []byte) error {
	file := c.handles[handle]
	if file == nil {
		return fail(FailArguments, "no such open file")
	}
	if offset < 0 {
		return fail(FailArguments, "offset out of bounds")
	}
	written := 0
	for written < len(data) {
		n, err := file.WriteAt(data[written:], offset+int64(written))
		written += n
		if err != nil {
			return opClass(err)
		}
	}
	return nil
}

// CloseHandle ends one open file, read or write.
func (c *Client) CloseHandle(handle uint64) error {
	file := c.handles[handle]
	if file == nil {
		return fail(FailArguments, "no such open file")
	}
	delete(c.handles, handle)
	return opClass(file.Close())
}

// Rename moves one entry inside the remote folder. The server decides whether a target that
// already exists is refused; the refusal reaches the page as an SFTP status (O2, class four).
func (c *Client) Rename(from, to string) error {
	source, err := c.cleanPath(from)
	if err != nil {
		return err
	}
	target, err := c.cleanPath(to)
	if err != nil {
		return err
	}
	return opClass(c.sftp.PosixRename(source, target))
}

// Mkdir creates one directory.
func (c *Client) Mkdir(path string) error {
	clean, err := c.cleanPath(path)
	if err != nil {
		return err
	}
	return opClass(c.sftp.Mkdir(clean))
}

// Remove deletes one file.
func (c *Client) Remove(path string) error {
	clean, err := c.cleanPath(path)
	if err != nil {
		return err
	}
	return opClass(c.sftp.Remove(clean))
}

// RemoveDir deletes one directory, which the server refuses unless it is empty.
func (c *Client) RemoveDir(path string) error {
	clean, err := c.cleanPath(path)
	if err != nil {
		return err
	}
	return opClass(c.sftp.RemoveDirectory(clean))
}
