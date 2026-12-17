//go:build js && wasm

// The browser bridge of the SSH and SFTP client core (FMSWEB-0018). Built once into
// web/vendor/sftp-wasm/sftp.wasm, loaded by web/data/sftp-client.js. The page owns the tunnel
// (the exchange data stream of DEVICE-EXCHANGE 7.5) and pumps both directions: it feeds incoming
// bytes with `feed`, drains outgoing ones with `takeOutgoing`, and reports the socket's end with
// `transportClosed`. The empty binary message that half-closes the stream is the page's own
// sending (WEB-BINDING websocket-binding), not this module's.
//
// Nothing in this module logs, and no answer of the keyboard-interactive challenge is ever
// stringified: the PIN of a protected root (SHARE-SESSION 1.2) exists only inside the challenge
// handler and inside the config string the page hands to `open`, which the page discards at once.
package main

import (
	"encoding/json"
	"io"
	"net"
	"sync"
	"syscall/js"
	"time"
)

// Version states the pinned versions of the build; web/vendor/sftp-wasm/README.md records the
// same values with the artifact's checksums.
const version = "fms-web sftp-wasm (Go 1.26.1, golang.org/x/crypto v0.59.0, github.com/pkg/sftp v1.13.12)"

// outgoingCap bounds the bytes this module queues for the page's pump: the page holds at most
// this much unsent, then a Write blocks, which is the backpressure the tunnel needs.
const outgoingCap = 128

type jsTransport struct {
	incoming chan []byte
	readBuf  []byte
	outgoing chan []byte
	done     chan struct{}
	once     sync.Once
}

func newTransport() *jsTransport {
	return &jsTransport{
		incoming: make(chan []byte, 128),
		outgoing: make(chan []byte, outgoingCap),
		done:     make(chan struct{}),
	}
}

func (t *jsTransport) Read(p []byte) (int, error) {
	for len(t.readBuf) == 0 {
		select {
		case bytes, ok := <-t.incoming:
			if !ok {
				return 0, io.EOF
			}
			t.readBuf = bytes
		case <-t.done:
			return 0, io.EOF
		}
	}
	n := copy(p, t.readBuf)
	t.readBuf = t.readBuf[n:]
	return n, nil
}

func (t *jsTransport) Write(p []byte) (int, error) {
	data := append([]byte(nil), p...)
	select {
	case t.outgoing <- data:
		return len(p), nil
	case <-t.done:
		return 0, io.ErrClosedPipe
	}
}

func (t *jsTransport) Close() error {
	t.once.Do(func() { close(t.done) })
	return nil
}

// The transport sits behind ssh.NewClientConn, which asks for the net.Conn shape; the addresses
// and deadlines of a tunnel have no meaning here.
func (t *jsTransport) LocalAddr() net.Addr  { return tunnelAddr{} }
func (t *jsTransport) RemoteAddr() net.Addr { return tunnelAddr{} }
func (t *jsTransport) SetDeadline(time.Time) error      { return nil }
func (t *jsTransport) SetReadDeadline(time.Time) error  { return nil }
func (t *jsTransport) SetWriteDeadline(time.Time) error { return nil }

type tunnelAddr struct{}

func (tunnelAddr) Network() string { return "fms-tunnel" }
func (tunnelAddr) String() string  { return "tunnel" }

type sessionState struct {
	mu        sync.Mutex
	client    *Client
	transport *jsTransport
}

var current = &sessionState{}

// openConfig is the JSON the page hands to open: the opened sealed descriptor's values (item DI)
// and, for a protected root, the three answers of the PIN amendment in its frozen order.
type openConfig struct {
	HostKeyFingerprint  string   `json:"hostKeyFingerprint"`
	Username            string   `json:"username"`
	Password            string   `json:"password"`
	KeyboardInteractive bool     `json:"keyboardInteractive"`
	Answers             []string `json:"answers"`
	Root                string   `json:"root"`
}

func resultJSON(value any) js.Value {
	encoded, err := json.Marshal(value)
	if err != nil {
		return js.ValueOf(`{"ok":false,"code":"args","message":"result did not encode"}`)
	}
	return js.ValueOf(string(encoded))
}

// promise runs work off the browser's call stack and answers one browser Promise.
func promise(work func() (js.Value, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			value, err := work()
			if err != nil {
				reject.Invoke(js.ValueOf(err.Error()))
				return
			}
			resolve.Invoke(value)
		}()
		return nil
	})
	return js.Global().Get("Promise").New(handler)
}

func withClient(fn func(c *Client) (js.Value, error)) func() (js.Value, error) {
	return func() (js.Value, error) {
		current.mu.Lock()
		client := current.client
		current.mu.Unlock()
		if client == nil {
			return js.ValueOf(""), fail(FailArguments, "no session is open")
		}
		return fn(client)
	}
}

// opError renders one operation result, classifying the error the core returned.
func opError(err error) js.Value {
	return resultJSON(map[string]any{"ok": false, "code": classOf(err), "message": err.Error()})
}

func byteValue(data []byte) js.Value {
	value := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(value, data)
	return value
}

func register() {
	global := js.Global()
	global.Set("fmsSftp", js.ValueOf(map[string]any{
		"version": js.FuncOf(func(this js.Value, args []js.Value) any { return js.ValueOf(version) }),

		// open(configJSON) -> Promise<json> : runs the whole SSH opening with the host-key
		// check first. Resolves only when the SFTP subsystem is up. The transport is registered
		// before the handshake starts - feed and takeOutgoing must pump from the first byte - and
		// the lock is never held across the handshake.
		"open": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(func() (js.Value, error) {
				var config openConfig
				if err := json.Unmarshal([]byte(args[0].String()), &config); err != nil {
					return js.ValueOf(""), fail(FailArguments, "config is not readable")
				}
				transport := newTransport()
				current.mu.Lock()
				if current.transport != nil || current.client != nil {
					current.mu.Unlock()
					transport.Close()
					return js.ValueOf(""), fail(FailArguments, "a session is already open; close it first")
				}
				current.transport = transport
				current.mu.Unlock()
				client, err := Connect(transport, Options{
					HostKeyFingerprint:  config.HostKeyFingerprint,
					Username:            config.Username,
					Password:            config.Password,
					KeyboardInteractive: config.KeyboardInteractive,
					Answers:             config.Answers,
				}, config.Root)
				if err != nil {
					current.mu.Lock()
					if current.transport == transport {
						current.transport = nil
					}
					current.mu.Unlock()
					transport.Close()
					// Connect already classified the handshake; the classes reach the page as they are.
					return resultJSON(map[string]any{"ok": false, "code": classOf(err), "message": err.Error()}), nil
				}
				current.mu.Lock()
				if current.transport != transport {
					// close() raced the handshake and won; this one steps aside.
					current.mu.Unlock()
					_ = client.Close()
					return js.ValueOf(""), fail(FailArguments, "the session was closed while opening")
				}
				current.client = client
				current.mu.Unlock()
				return resultJSON(map[string]any{"ok": true}), nil
			})
		}),

		// feed(Uint8Array): incoming tunnel bytes towards the SSH client.
		"feed": js.FuncOf(func(this js.Value, args []js.Value) any {
			current.mu.Lock()
			transport := current.transport
			current.mu.Unlock()
			if transport != nil {
				data := make([]byte, args[0].Get("byteLength").Int())
				js.CopyBytesToGo(data, args[0])
				select {
				case transport.incoming <- data:
				case <-transport.done:
				}
			}
			return js.Undefined()
		}),

		// transportClosed(): the page saw the socket's end - the tunnel is gone.
		"transportClosed": js.FuncOf(func(this js.Value, args []js.Value) any {
			current.mu.Lock()
			transport := current.transport
			current.mu.Unlock()
			if transport != nil {
				transport.Close()
			}
			return js.Undefined()
		}),

		// takeOutgoing(max) -> Uint8Array | null : the next run of bytes for the page to write
		// to the tunnel socket, up to max, or null while none waits.
		"takeOutgoing": js.FuncOf(func(this js.Value, args []js.Value) any {
			current.mu.Lock()
			transport := current.transport
			current.mu.Unlock()
			if transport == nil {
				return js.Null()
			}
			max := 262144
			if len(args) > 0 && args[0].Int() > 0 {
				max = args[0].Int()
			}
			var pending []byte
			for len(pending) < max {
				select {
				case bytes := <-transport.outgoing:
					room := max - len(pending)
					if len(bytes) > room {
						pending = append(pending, bytes[:room]...)
						transport.outgoing <- bytes[room:]
					} else {
						pending = append(pending, bytes...)
					}
					continue
				default:
				}
				break
			}
			if len(pending) == 0 {
				return js.Null()
			}
			return byteValue(pending)
		}),

		// Operations of an open session; every result is json {ok, code?, message?} or bytes.
		"list": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				entries, err := c.List(args[0].String())
				if err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true, "entries": entries}), nil
			}))
		}),
		"openRead": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				handle, size, err := c.OpenRead(args[0].String())
				if err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true, "handle": handle, "size": size}), nil
			}))
		}),
		"readChunk": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				data, err := c.ReadChunk(uint64(args[0].Float()), int64(args[1].Float()), args[2].Int())
				if err != nil {
					return opError(err), nil
				}
				return byteValue(data), nil
			}))
		}),
		"openWrite": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				handle, err := c.OpenWrite(args[0].String())
				if err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true, "handle": handle}), nil
			}))
		}),
		"writeChunk": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				data := make([]byte, args[2].Get("byteLength").Int())
				js.CopyBytesToGo(data, args[2])
				if err := c.WriteChunk(uint64(args[0].Float()), int64(args[1].Float()), data); err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true}), nil
			}))
		}),
		"closeHandle": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				if err := c.CloseHandle(uint64(args[0].Float())); err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true}), nil
			}))
		}),
		"rename": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				if err := c.Rename(args[0].String(), args[1].String()); err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true}), nil
			}))
		}),
		"mkdir": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				if err := c.Mkdir(args[0].String()); err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true}), nil
			}))
		}),
		"remove": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				if err := c.Remove(args[0].String()); err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true}), nil
			}))
		}),
		"removeDir": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(withClient(func(c *Client) (js.Value, error) {
				if err := c.RemoveDir(args[0].String()); err != nil {
					return opError(err), nil
				}
				return resultJSON(map[string]any{"ok": true}), nil
			}))
		}),

		// close() -> Promise<json> : ends the session and drops the transport. The page then
		// half-closes and closes the tunnel socket.
		"close": js.FuncOf(func(this js.Value, args []js.Value) any {
			return promise(func() (js.Value, error) {
				current.mu.Lock()
				client := current.client
				transport := current.transport
				current.client = nil
				current.transport = nil
				current.mu.Unlock()
				if transport != nil {
					transport.Close()
				}
				if client != nil {
					if err := client.Close(); err != nil {
						return opError(err), nil
					}
				}
				return resultJSON(map[string]any{"ok": true}), nil
			})
		}),
	}))
}

func main() {
	register()
	// The bridge stays resident for the page's lifetime. A pending timer keeps the Go runtime
	// from reading its own idleness as a deadlock while every goroutine waits on the page's
	// pump callbacks.
	for {
		time.Sleep(time.Hour)
	}
}
