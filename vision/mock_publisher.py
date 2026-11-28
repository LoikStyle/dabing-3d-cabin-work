#!/usr/bin/env python3
"""Publish deterministic mock positions to exercise the classroom Worker end-to-end."""
import json
import math
import os
import time
import urllib.request

endpoint = os.environ.get("CLASSROOM_API", "").rstrip("/")
key = os.environ.get("CLASS_TRACKER_KEY", "")
if not endpoint or not key:
    raise SystemExit("Set CLASSROOM_API and CLASS_TRACKER_KEY in the server environment.")
started = time.time()
sequence = 0
while True:
    t = time.time() - started
    positions = []
    for seat in range(1, 43):
        row, col = divmod(seat - 1, 6)
        u = min(0.98, max(0.02, (col + 0.5) / 6))
        v = min(0.98, max(0.02, (row + 0.5) / 7))
        if seat in (3, 4, 9, 10):
            u = min(0.98, max(0.02, u + 0.08 * math.sin(t * 0.8 + seat)))
            v = min(0.98, max(0.02, v + 0.05 * math.cos(t * 0.6 + seat)))
            state = "walking"
        else:
            state = "seated"
        positions.append({"seat": seat, "u": u, "v": v, "state": state, "confidence": 0.96})
    packet = {"v": 1, "classId": "qieman", "sequence": sequence, "positions": positions}
    request = urllib.request.Request(
        endpoint + "/api/class/position/batch",
        data=json.dumps(packet).encode(),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        print(response.status, response.read().decode())
    sequence += 1
    time.sleep(0.1)
