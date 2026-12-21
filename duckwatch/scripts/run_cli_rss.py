#!/usr/bin/env python3
"""Запускает out/duckjs_cli (после scripts/build_duckjs.sh), замеряет пик RSS ребёнка."""
import os
import resource
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(ROOT, "out", "duckjs_cli")
q = sys.argv[1] if len(sys.argv) > 1 else "Say exactly OK"
model = sys.argv[2] if len(sys.argv) > 2 else "gpt-5.4-mini"
timeout = int(sys.argv[3]) if len(sys.argv) > 3 else 150

t0 = time.time()
proc = subprocess.Popen([CLI, q, model], cwd=ROOT,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    out, err = proc.communicate(timeout=timeout)
except subprocess.TimeoutExpired:
    proc.kill()
    out, err = proc.communicate()

rss_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
dt = time.time() - t0
print(f"--- exit={proc.returncode} time={dt:.1f}s peakRSS={rss_kb/1024:.1f} MB ---")
tail = err.decode(errors="replace").strip().splitlines()
for line in tail[-14:]:
    print("[err]", line)
print("[out]", out.decode(errors="replace").strip()[:600])
