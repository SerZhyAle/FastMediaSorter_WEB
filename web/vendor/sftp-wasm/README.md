# sftp-wasm - the vendored SSH and SFTP client of FMSWEB-0018

A build artifact, like every other vendored dependency: the served tree keeps no build step (the
stack decision of CLAUDE.md section 3). The Go sources, the build command and the local
measurement stand-in live in `tools/sftp-wasm/` of this repository.

- Source: `tools/sftp-wasm/` (module `fmsweb/sftpwasm`).
- Toolchain: Go 1.26.1 (`C:\Program Files (x86)\Go`, go1.26.1 windows/386).
- Build: `cd tools/sftp-wasm && GOOS=js GOARCH=wasm go build -trimpath -o ../../web/vendor/sftp-wasm/sftp.wasm .`
- `wasm_exec.js` is copied unchanged from that Go's `lib/wasm/`.

| File | SHA-256 |
| --- | --- |
| `sftp.wasm` | `d8c3208645e965d77e8f617186aa6b62cd512a0ca09d34c19c5c37fb92a7c318` |
| `wasm_exec.js` | `0c949f4996f9a89698e4b5c586de32249c3b69b7baadb64d220073cc04acba14` |

Pinned module versions (go.mod): `github.com/pkg/sftp` v1.13.12, `golang.org/x/crypto` v0.59.0;
indirect `github.com/kr/fs` v0.1.0, `golang.org/x/sys` v0.50.0.

Licences of the bundled code: BSD-3-Clause (Go, golang.org/x/crypto), BSD-2-Clause
(github.com/pkg/sftp, github.com/kr/fs) - the notices file beside the served tree lists them.
