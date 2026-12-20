"""Serve the bundled web/ folder at http://localhost and open the default browser.

Used by the start launchers of the release bundle (FMSWEB-0199). Python 3 standard library only.
Exit codes: 0 stopped normally; 1 could not serve; 2 web/index.html missing.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
import sys
import webbrowser

root = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'web')
if not os.path.isfile(os.path.join(root, 'index.html')):
    print('Could not find web/index.html next to this launcher.', file=sys.stderr)
    sys.exit(2)

SimpleHTTPRequestHandler.extensions_map.update({
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.webmanifest': 'application/manifest+json',
})
handler = partial(SimpleHTTPRequestHandler, directory=root)

server = None
for port in range(8000, 8011):
    try:
        server = ThreadingHTTPServer(('127.0.0.1', port), handler)
        break
    except OSError:
        continue
if server is None:
    print('Could not open a local port between 8000 and 8010.', file=sys.stderr)
    sys.exit(1)

url = 'http://localhost:%d/' % server.server_address[1]
print('FastMediaSorter for Web is running at %s - close this window or press Ctrl+C to stop.' % url, flush=True)
webbrowser.open(url, new=2)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
finally:
    server.server_close()
sys.exit(0)
