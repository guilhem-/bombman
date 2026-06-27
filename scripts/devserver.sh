#!/usr/bin/env bash
# Bombman C server lifecycle wrapper.
#
# One canonical way to get the dev server into a known clean state so you
# (or an agent) can drive a browser / probe / test against it without
# fighting a stale process. Idempotent: invoke any subcommand at any time.
#
# Subcommands:
#   start         build (if needed) + start on :8080 in background.
#                 If already running on :8080, leaves it alone.
#   restart       kill any running bombman-server then start fresh.
#                 Use this when you've changed C engine code and need the
#                 binary reloaded — the harness will NOT hot-reload C.
#   stop          kill the running server (no-op if none).
#   status        report whether a server is running and on what port.
#   tail          stream the server log (Ctrl-C to exit).
#
# State files:
#   /tmp/bombman-server.pid     pid of the running server
#   /tmp/bombman-server.log     stdout+stderr of the running server
#
# Always uses port 8080 (matches vite's /ws proxy in vite.config.js).
# Pass extra args to override: scripts/devserver.sh restart -m 1 -b 2

set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$REPO/server-c/build/bombman-server"
PIDFILE=/tmp/bombman-server.pid
LOGFILE=/tmp/bombman-server.log
PORT=8080

build_if_needed() {
    # Rebuild whenever any C source is newer than the binary.
    if [[ ! -x "$BIN" ]] || find "$REPO/server-c/src" -name '*.c' -newer "$BIN" -print -quit | grep -q .; then
        echo "build: server-c sources newer than binary, rebuilding..."
        make -C "$REPO/server-c" >&2 || return $?
    fi
}

is_running() {
    [[ -f "$PIDFILE" ]] || return 1
    local pid; pid=$(cat "$PIDFILE" 2>/dev/null) || return 1
    [[ -n "$pid" ]] || return 1
    kill -0 "$pid" 2>/dev/null
}

stop_server() {
    if [[ -f "$PIDFILE" ]]; then
        local pid; pid=$(cat "$PIDFILE" 2>/dev/null || true)
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            # Wait up to 1.5s for clean exit, then SIGKILL.
            for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
                kill -0 "$pid" 2>/dev/null || break
                sleep 0.1
            done
            kill -9 "$pid" 2>/dev/null || true
        fi
        rm -f "$PIDFILE"
    fi
    # Belt-and-braces: kill any stray bombman-server on :8080. Other
    # subcommands may leave a process around if the pidfile was lost.
    if command -v ss >/dev/null 2>&1; then
        local stray
        stray=$(ss -tlnp 2>/dev/null | awk -v p=":$PORT" '$0 ~ p {print $0}' | grep -oP 'pid=\K[0-9]+' | head -n1 || true)
        if [[ -n "${stray:-}" ]]; then
            kill "$stray" 2>/dev/null || true
        fi
    fi
}

start_server() {
    build_if_needed || { echo "build failed" >&2; return 1; }
    if is_running; then
        echo "already running: pid=$(cat "$PIDFILE") log=$LOGFILE"
        return 0
    fi
    # Default args; user can append more after the subcommand.
    local args=(-p "$PORT" -m 0)
    if (( $# > 0 )); then args=("$@"); fi
    : >"$LOGFILE"
    "$BIN" "${args[@]}" >"$LOGFILE" 2>&1 &
    local pid=$!
    echo "$pid" >"$PIDFILE"
    # Wait until "listening" appears in the log (or fail after 2s).
    for _ in $(seq 1 40); do
        if grep -q "listening" "$LOGFILE" 2>/dev/null; then
            echo "started: pid=$pid port=$PORT log=$LOGFILE"
            return 0
        fi
        if ! kill -0 "$pid" 2>/dev/null; then
            echo "server died before 'listening' — log tail:" >&2
            tail -n 20 "$LOGFILE" >&2
            rm -f "$PIDFILE"
            return 1
        fi
        sleep 0.05
    done
    echo "started but no 'listening' line yet — pid=$pid log=$LOGFILE" >&2
    return 0
}

cmd=${1:-status}; shift || true
case "$cmd" in
    start)   start_server "$@" ;;
    restart) stop_server; start_server "$@" ;;
    stop)    stop_server; echo "stopped" ;;
    status)
        if is_running; then
            pid=$(cat "$PIDFILE")
            echo "running: pid=$pid port=$PORT log=$LOGFILE"
        else
            echo "stopped"
        fi
        ;;
    tail)    tail -n 50 -F "$LOGFILE" ;;
    *)
        echo "usage: $0 {start|restart|stop|status|tail} [extra server args]" >&2
        exit 2
        ;;
esac
