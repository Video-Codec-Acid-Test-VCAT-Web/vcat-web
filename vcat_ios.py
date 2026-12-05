#!/usr/bin/env python3
# vcat_web
#
# SPDX-FileCopyrightText: Copyright (C) 2020-2025 VCAT authors and RoncaTech
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This file is part of vcat_web.
#
# vcat_web is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# vcat_web is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with vcat_web. If not, see <https://www.gnu.org/licenses/gpl-3.0.html>.
#
# For proprietary/commercial use cases, a written GPL-3.0 waiver or
# a separate commercial license is required from RoncaTech LLC.
#
# All VCAT artwork is owned exclusively by RoncaTech LLC. Use of VCAT logos
# and artwork is permitted for the purpose of discussing, documenting,
# or promoting VCAT itself. Any other use requires prior written permission
# from RoncaTech LLC.
#
# Contact: legal@roncatech.com

"""
iOS device access via Xcode's `devicectl` (macOS only). Read-only: lists
connected devices, the vcat-d app installed on each, and the files in the app's
data container, and copies files out. iOS has no ADB, so there is no live
monitoring here — logs and playlists only.

On-device paths are relative to the app's data container, e.g.
"Documents/test_results/vcatd_log_1793945566000.csv". The container is only
readable for development-signed builds (devicectl reports containerAccessible).
"""

import fnmatch
import json
import os
import posixpath
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Optional

import vcat_logging

logger = vcat_logging.logger

# Where vcat-d keeps its data inside the app container. Same layout as the
# Android data folder: playlist/, test_results/, media/.
IOS_ROOT = "Documents"

_DEVICE_TTL_S = 4.0      # the browser polls the device list every 5s
_APP_TTL_S = 30.0
_CMD_TIMEOUT_S = 60

_lock = threading.Lock()
_devices_cache: tuple[float, list[dict]] = (0.0, [])
_app_cache: dict[str, tuple[float, Optional[str]]] = {}


def available() -> bool:
    return shutil.which("xcrun") is not None


def _devicectl(args: list[str], timeout: int = _CMD_TIMEOUT_S) -> dict:
    """Run `xcrun devicectl <args>` and return the parsed `result` object."""
    fd, out_path = tempfile.mkstemp(suffix=".json", prefix="devicectl_")
    os.close(fd)
    try:
        proc = subprocess.run(
            ["xcrun", "devicectl", *args, "-q", "--json-output", out_path],
            capture_output=True, text=True, timeout=timeout,
        )
        try:
            with open(out_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            data = {}
        if proc.returncode != 0:
            err = (data.get("error") or {}).get("userInfo", {}) if isinstance(data, dict) else {}
            msg = (err.get("NSLocalizedDescription") or {}).get("string") if isinstance(
                err.get("NSLocalizedDescription"), dict) else err.get("NSLocalizedDescription")
            raise RuntimeError(msg or proc.stderr.strip() or f"devicectl {args[0:3]} failed")
        return data.get("result") or {}
    finally:
        try:
            os.remove(out_path)
        except OSError:
            pass


def list_devices(refresh: bool = False) -> list[dict]:
    """Physical iOS/iPadOS devices that are connected now (cable, or a live
    network tunnel). Paired-but-asleep devices are left out: every file call
    against one stalls while devicectl tries to reach it."""
    global _devices_cache
    if not available():
        return []
    with _lock:
        stamp, cached = _devices_cache
        if not refresh and time.time() - stamp < _DEVICE_TTL_S:
            return cached
    try:
        result = _devicectl(["list", "devices"], timeout=20)
    except Exception as e:
        logger.debug(f"[ios] devicectl list devices failed: {e}")
        result = {}

    devices = []
    for d in result.get("devices") or []:
        hw = d.get("hardwareProperties") or {}
        props = d.get("deviceProperties") or {}
        conn = d.get("connectionProperties") or {}
        if hw.get("reality") != "physical":
            continue
        # CoreDevice opens the tunnel on demand, so an idle cabled device reports
        # "disconnected" until something talks to it; the first devicectl call
        # brings it up in ~2s. Only network-only idle devices are left out.
        tunnel = conn.get("tunnelState")
        if tunnel != "connected" and not (
                tunnel == "disconnected" and conn.get("transportType") == "wired"):
            continue
        udid = hw.get("udid")
        if not udid:
            continue
        devices.append({
            "id": udid,
            "name": props.get("name") or udid,
            "model": hw.get("marketingName") or hw.get("productType") or "",
            "product_type": hw.get("productType") or "",
            "device_type": hw.get("deviceType") or "",
            "os_version": props.get("osVersionNumber") or "",
            "platform": hw.get("platform") or "iOS",
            "storage_bytes": hw.get("internalStorageCapacity") or 0,
            "transport": conn.get("transportType") or "",
        })
    with _lock:
        _devices_cache = (time.time(), devices)
    return devices


def get_device(device_id: str) -> Optional[dict]:
    return next((d for d in list_devices() if d["id"] == device_id), None)


def is_ios_device(device_id: str) -> bool:
    """iOS UDIDs never collide with ADB serials, so membership in the devicectl
    list is enough. Checked against the cache so ADB-only setups pay nothing."""
    if not device_id or not available():
        return False
    return get_device(device_id) is not None


def find_vcat_app(device_id: str) -> Optional[str]:
    """Bundle id of the vcat-d build on the device, or None. Development builds
    carry a per-developer suffix (com.roncatech.vcat.ios.<who>), so match on the
    prefix and require the container to be readable."""
    with _lock:
        hit = _app_cache.get(device_id)
        if hit and time.time() - hit[0] < _APP_TTL_S:
            return hit[1]
    bundle = None
    try:
        apps = _devicectl(["device", "info", "apps", "--device", device_id]).get("apps") or []
        candidates = [
            a for a in apps
            if str(a.get("bundleIdentifier", "")).startswith("com.roncatech.vcat")
            and "vcat-ai" not in str(a.get("name", "")).lower()
            and ".ai" not in str(a.get("bundleIdentifier", ""))
        ]
        readable = [a for a in candidates if a.get("containerAccessible")]
        pick = (readable or candidates or [None])[0]
        if pick:
            bundle = pick["bundleIdentifier"]
            if not pick.get("containerAccessible"):
                logger.warning(f"[ios] {bundle} on {device_id}: app container not accessible "
                               "(only development-signed builds can be read)")
    except Exception as e:
        logger.warning(f"[ios] app lookup failed on {device_id}: {e}")
    with _lock:
        _app_cache[device_id] = (time.time(), bundle)
    return bundle


def _require_app(device_id: str) -> str:
    bundle = find_vcat_app(device_id)
    if not bundle:
        raise FileNotFoundError("vcat-d is not installed on this device")
    return bundle


def valid_path(path: str) -> bool:
    """Container-relative path under Documents/, with no way to climb out."""
    if not path:
        return False
    norm = posixpath.normpath(path)
    return (norm == IOS_ROOT or norm.startswith(IOS_ROOT + "/")) and ".." not in norm.split("/")


def list_files(device_id: str, pattern: str) -> list[dict]:
    """Files matching a container-relative glob such as
    "Documents/test_results/*.csv". Returns [{path, name, size, mtime}] with
    `path` container-relative and mtime as epoch seconds."""
    bundle = _require_app(device_id)
    directory, name_glob = posixpath.split(posixpath.normpath(pattern))
    result = _devicectl([
        "device", "info", "files", "--device", device_id,
        "--domain-type", "appDataContainer", "--domain-identifier", bundle,
        "--subdirectory", directory, "--no-recurse",
    ])
    out = []
    for f in result.get("files") or []:
        res = f.get("resources") or {}
        if res.get("isDirectory"):
            continue
        name = f.get("name") or posixpath.basename(f.get("relativePath") or "")
        if not fnmatch.fnmatch(name, name_glob or "*"):
            continue
        meta = f.get("metadata") or {}
        mtime = 0.0
        stamp = meta.get("lastModDate")
        if stamp:
            try:
                from datetime import datetime
                mtime = datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
            except ValueError:
                pass
        out.append({
            "path": f"{directory}/{name}",
            "name": name,
            "size": int(meta.get("size") or 0),
            "mtime": mtime,
        })
    return out


def copy_file(device_id: str, path: str, local_path: Optional[str] = None) -> str:
    """Copy a container-relative file to the host. Returns the local path."""
    if not valid_path(path):
        raise ValueError(f"Invalid iOS path: {path}")
    bundle = _require_app(device_id)
    if not local_path:
        import uuid
        local_path = os.path.join(
            tempfile.gettempdir(), f"{uuid.uuid4().hex}_{posixpath.basename(path)}")
    _devicectl([
        "device", "copy", "from", "--device", device_id,
        "--domain-type", "appDataContainer", "--domain-identifier", bundle,
        "--source", path, "--destination", local_path,
    ])
    if not os.path.isfile(local_path):
        raise FileNotFoundError(f"{path} was not copied from the device")
    return local_path


def read_file(device_id: str, path: str) -> bytes:
    local = copy_file(device_id, path)
    try:
        with open(local, "rb") as fh:
            return fh.read()
    finally:
        try:
            os.remove(local)
        except OSError:
            pass
