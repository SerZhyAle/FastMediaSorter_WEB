#!/bin/sh
# Start FastMediaSorter for Web on Linux: serves web/ locally and opens the browser.
cd "$(dirname "$0")" || exit 2
if command -v python3 >/dev/null 2>&1; then
  exec python3 serve.py
fi
echo "Python 3 is needed: install the python3 package of your distribution, then run this file again."
exit 2
