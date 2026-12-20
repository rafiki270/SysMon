"""Collect Linux host telemetry over SSH using the system Python."""
import json
import os
import platform
import re
import subprocess
import time
from pathlib import Path


def cpu_ticks():
    text = Path("/proc/stat").read_text().splitlines()[0].split()
    ticks = [int(value) for value in text[1:9]]
    return sum(ticks), ticks[3] + ticks[4]


def read_int(path):
    try:
        return int(path.read_text())
    except (OSError, ValueError):
        return None


def integrated_gpu(cards, before, elapsed):
    busy = [
        value for card in cards
        if (value := read_int(card / "device/gpu_busy_percent")) is not None
    ]
    for path, idle_before in before.items():
        idle_after = read_int(path)
        if idle_after is not None and idle_after >= idle_before:
            busy.append(100 * (1 - (idle_after - idle_before) / elapsed))
    return max(0, min(100, max(busy))) if busy else None


def command(args):
    try:
        return subprocess.check_output(
            args, text=True, timeout=4, stderr=subprocess.DEVNULL,
            env={**os.environ, "LC_ALL": "C"},
        )
    except (OSError, subprocess.SubprocessError):
        return ""


def collect():
    cards = [card for card in Path("/sys/class/drm").glob("card*") if re.fullmatch(r"card\d+", card.name)]
    idle_paths = [card / stat for card in cards for stat in ("gt/gt0/rc6_residency_ms", "power/rc6_residency_ms")]
    idle = {path: value for path in idle_paths if (value := read_int(path)) is not None}
    total_before, idle_before = cpu_ticks()
    start = time.monotonic()
    time.sleep(1)
    total_after, idle_after = cpu_ticks()
    gpu = integrated_gpu(cards, idle, 1000 * (time.monotonic() - start))
    cpu = None
    if total_after > total_before:
        busy = 1 - (idle_after - idle_before) / (total_after - total_before)
        cpu = 100 * max(0, min(1, busy))

    memory = dict(re.findall(r"^(MemTotal|MemAvailable):\s+(\d+)", Path("/proc/meminfo").read_text(), re.MULTILINE))
    mem_total = int(memory["MemTotal"]) * 1024
    mem_used = mem_total - int(memory["MemAvailable"]) * 1024
    disk = os.statvfs("/")
    top = command(["/bin/ps", "-A", "-o", "pcpu=,comm=", "--sort=-pcpu"]).splitlines()
    process = top[0].strip().split(maxsplit=1) if top else []
    try:
        distro = platform.freedesktop_os_release()["ID"]
    except (AttributeError, OSError):
        distro = None
    return {
        **({"distro": distro} if distro else {}),
        "cores": os.cpu_count(),
        "cpu": cpu,
        "gpu": gpu,
        "nvidia": command(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]),
        "mem": 100 * mem_used / mem_total,
        "memUsed": mem_used / 1e9,
        "memTotal": mem_total / 1e9,
        "disk": 100 * (1 - disk.f_bavail / disk.f_blocks) if disk.f_blocks else None,
        "diskFree": disk.f_bavail * disk.f_frsize / 1e9,
        "uptime": float(Path("/proc/uptime").read_text().split()[0]),
        "load": os.getloadavg()[0],
        "topProc": process[1] if len(process) == 2 else None,
        "topPct": float(process[0]) if len(process) == 2 else None,
        "sampledAt": int(time.time() * 1000),
    }


print(json.dumps(collect(), allow_nan=False))
