#!/bin/sh
# Start FastMediaSorter for Web on macOS: serves web/ locally and opens the browser.
cd "$(dirname "$0")" || exit 2
if command -v python3 >/dev/null 2>&1 && python3 -c 'import sys' >/dev/null 2>&1; then
  exec python3 serve.py
fi
echo "Python 3 is needed: run  xcode-select --install  in Terminal (or install it from python.org), then open this file again."
exit 2
