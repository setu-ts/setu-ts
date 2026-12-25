"""Runs a command on a pseudo-terminal and closes the terminal once it asks a question.

Usage: python3 close-terminal.py <needle> <command> [args...]

Prints `exit <status>` (128 plus the number for a signal death) or `hung`, then the
command's standard error, which is a file and so outlives the terminal. With
CLOSE_TERMINAL_ERRORS=terminal it is that terminal instead, as in a real window.
"""

import os
import pty
import select
import sys
import tempfile
import time

needle, command = sys.argv[1].encode(), sys.argv[2:]
with tempfile.TemporaryFile() as errors:
    pid, terminal = pty.fork()
    if pid == 0:
        if os.environ.get("CLOSE_TERMINAL_ERRORS") != "terminal":
            os.dup2(errors.fileno(), 2)
        os.execvp(command[0], command)
    shown, started = b"", time.monotonic()
    while needle not in shown and time.monotonic() - started < 30:
        if select.select([terminal], [], [], 0.2)[0]:
            try:
                shown += os.read(terminal, 4096)
            except OSError:
                break
    if needle not in shown:
        print("no question:", shown.decode(errors="replace"))
    # Time for the question to start waiting for its answer.
    time.sleep(0.2)
    os.close(terminal)
    closed, status = time.monotonic(), None
    while status is None and time.monotonic() - closed < 20:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = os.waitstatus_to_exitcode(code)
        time.sleep(0.02)
    if status is None:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
        print("hung")
    else:
        print("exit", status if status >= 0 else 128 - status)
    errors.seek(0)
    print(errors.read().decode(errors="replace"))
