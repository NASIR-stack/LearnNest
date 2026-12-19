#!/bin/bash
set -e

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"

echo "========================================"
echo "  LearnNest Offline Server Launcher"
echo "========================================"

if [ ! -x ".venv/bin/uvicorn" ]; then
  echo "Error: Virtual environment (.venv) not found in $APP_DIR."
  echo "Run: python3 -m venv .venv && .venv/bin/pip install -r requirements-local.txt"
  read -r -p "Press Enter to close..."
  exit 1
fi

# Start Ollama in the background if not already running
if ! pgrep -x "ollama" >/dev/null 2>&1; then
  if [ -d "/Applications/Ollama.app" ]; then
    echo "Starting Ollama app..."
    open -a Ollama
  elif command -v ollama >/dev/null 2>&1; then
    echo "Starting Ollama service..."
    ollama serve >/dev/null 2>&1 &
  fi
  sleep 2
fi

# Replace only a stale/temporary listening server on port 8000 (never touch browser PIDs)
PIDS="$(lsof -nP -tiTCP:8000 -sTCP:LISTEN 2>/dev/null || true)"
if [ -n "$PIDS" ]; then
  echo "Restarting port 8000 under this standalone launcher..."
  echo "$PIDS" | xargs kill 2>/dev/null || true
  sleep 1
fi

# Open LearnNest in browser once the server is ready
(
  for _ in $(seq 1 20); do
    if curl -fsS http://127.0.0.1:8000/health >/dev/null 2>&1; then
      open "http://127.0.0.1:8000"
      break
    fi
    sleep 0.5
  done
) &

echo "LearnNest is starting at http://127.0.0.1:8000 (keep this window open while studying)."
echo "Press Ctrl+C to stop the server."
exec .venv/bin/uvicorn server:app --host 127.0.0.1 --port 8000
