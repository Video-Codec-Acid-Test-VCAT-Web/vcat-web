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
Parser for VCAT telemetry CSV files exported from devices.
"""

import csv
from vcat_telemetry_data_models import *
import os
import re
from datetime import datetime
from io import StringIO
__all__ = ["read_telemetry_data", "read_ai_telemetry_data"]
import json
from typing import List, Optional
import vcat_logging

path = "/storage/emulated/0/Download/f720p-p7-crf50-av1-fd2.mp4"
filename = os.path.basename(path)
print(filename)

def parse_json_header(preamble_lines: list[str]) -> tuple[int, dict, dict, dict, str]:
    """
    Parses the entire preamble as a single JSON blob.
    Returns (header_version, device_info, session_info, test_conditions, execution_id).
    execution_id is a root-level key added in vcat-d 3006; "" for older logs.
    If no 'header_version' is present, treats it as invalid.
    """
    try:
        raw_json = json.loads("".join(preamble_lines))
        if "header_version" not in raw_json:
            return 0, {}, {}, {}, ""

        return (
            raw_json.get("header_version", 0),
            raw_json.get("device_info", {}),
            raw_json.get("session_info", {}),
            raw_json.get("test_conditions", {}),
            str(raw_json.get("execution_id") or ""),
        )
    except Exception as e:
        print(f"[warn] Failed to parse JSON header: {e}")
        return 0, {}, {}, {}, ""

def _read_telemetry_dicts(file_path: str) -> tuple[list[dict], int, DeviceInfo, SessionInfo, TestConditions]:
    with open(file_path, "r", encoding="utf-8") as f:
        lines = f.readlines()

    preamble_lines = []
    data_start_index = 0

    for i, line in enumerate(lines):
        if line.strip().startswith("test.timestamp"):
            data_start_index = i
            break
        preamble_lines.append(line)

    header_version, device_raw, session_raw, test_raw, execution_id = parse_json_header(
        preamble_lines
    )

    device_details = DeviceInfo.from_dict(device_raw)
    session_info = SessionInfo.from_dict(session_raw, execution_id)
    test_conditions = TestConditions.from_dict(test_raw)

    data_lines = lines[data_start_index:]
    rows = list(csv.DictReader(StringIO("".join(data_lines))))

    return rows, header_version, device_details, session_info, test_conditions



def parse_float(value) -> float:
    if value is None:
        raise ValueError("Expected float, got None")
    match = re.search(r"[-+]?\d*\.?\d+", value)
    return float(match.group()) if match else 0.0


def parse_int(value) -> int:
    if value is None:
        raise ValueError("Expected int, got None")
    return int(float(value))  # Accepts "123.0" as valid


def _blank(value) -> bool:
    return value is None or str(value).strip() == ""


def _int_or_zero(value) -> int:
    """iOS logs leave columns the platform can't measure (charge counter, battery
    current/temperature, per-core clocks) empty rather than omitting them."""
    if _blank(value):
        return 0
    try:
        return parse_int(value)
    except (ValueError, TypeError):
        return 0


def _float_or_zero(value) -> float:
    return 0.0 if _blank(value) else parse_float(value)


# BatteryEntry.level is a percentage (the ADB worker reads `dumpsys battery`
# level:, which is 0-100). Android logs write battery.level as a 0-1 fraction;
# iOS logs currently write 0-100. Pick the scale per file from the data rather
# than by platform, so it stays right when the iOS log format catches up.
def _battery_level_scale(rows: list[dict]) -> float:
    for row in rows:
        v = row.get("battery.level")
        if not _blank(v) and parse_float(v) > 1.0:
            return 1.0
    return 100.0


def _read_battery_row(elapsed_time: float, row: dict, level_scale: float = 100.0) -> BatteryEntry:
    return BatteryEntry(
        elapsed_time=elapsed_time,
        level=round(_float_or_zero(row.get("battery.level")) * level_scale, 2),
        current_ma=_float_or_zero(row.get("battery.milliamps")),
        charge_count=_int_or_zero(row.get("battery.charge_counter")),
        battery_temp=_float_or_zero(row.get("battery.temperature")),
    )


# Per-core clock columns. Logs up to header 3xxx write one instantaneous reading
# per core, cpu.freq<N>. Header 4001 replaced it with per-interval statistics —
# cpu.freq_mean<N> and cpu.freq_rms<N> — plus per-cluster columns (cpu.sm.*,
# cpu.lg.*). A bare "cpu.freq" prefix match picked up both new families as 16
# "cores", so the columns are matched exactly: cpu.freq<N> if present, else
# cpu.freq_mean<N> (the interval's mean clock, the closest to the old reading).
# Everything else is ignored.
_FREQ_COLUMN_FAMILIES = (re.compile(r"^cpu\.freq(\d+)$"), re.compile(r"^cpu\.freq_mean(\d+)$"))


def core_freq_columns(row: dict) -> dict:
    """{core index: value string} for the row's per-core clock columns."""
    for pattern in _FREQ_COLUMN_FAMILIES:
        found = {}
        for key, value in row.items():
            m = pattern.match(key or "")
            if m:
                found[int(m.group(1))] = value
        if found:
            return found
    return {}


def _read_cpu_freqs(elapsed_time: float, row: dict) -> CpuFreguencyEntry:
    # Blank clocks (iOS exposes none) are left out rather than plotted as 0 MHz.
    freqs = {
        f"freq{idx}": parse_int(value)
        for idx, value in core_freq_columns(row).items()
        if not _blank(value)
    }

    return CpuFreguencyEntry(elapsed_time=elapsed_time, frequencies=freqs)


# Decoder timing columns (header 4001+), read only when the log has them. They are
# decoder-specific and blank while another decoder plays, so blanks stay None
# (a gap on the graph) rather than 0. Other decoder.* columns are ignored.
_DECODER_TIME_COLUMNS = {
    "proc_ns": "decoder.proc_time_ns",
    "entropy_ns": "decoder.mlvc.entropy_time_ns",
    "inference_ns": "decoder.mlvc.inference_time_ns",
    "convert_ns": "decoder.mlvc.convert_time_ns",
}


def _int_or_none(value) -> Optional[int]:
    if _blank(value):
        return None
    try:
        return parse_int(value)
    except (ValueError, TypeError):
        return None


def _read_decoder_times(elapsed_time: float, row: dict) -> DecoderTimeEntry:
    return DecoderTimeEntry(
        elapsed_time=elapsed_time,
        **{field: _int_or_none(row.get(col)) for field, col in _DECODER_TIME_COLUMNS.items()},
    )


def _read_cpu_usages(elapsed_time: float, row: dict) -> CpuUsageEntry:
    usage: dict[str, float] = {}

    for key, value in row.items():
        if key == "cpu.usage.total":
            usage["cpu"] = _float_or_zero(value)
        elif key.startswith("cpu.usage."):
            suffix = key.split(".")[-1]
            if suffix != "total":
                usage[f"cpu{suffix}"] = _float_or_zero(value)

    if "cpu" not in usage:
        raise ValueError("Missing 'cpu.usage.total' (mapped to 'cpu')")

    return CpuUsageEntry(
        elapsed_time=elapsed_time,
        usage_pct=usage,
        raw_stats={},  # You can populate this later if needed
    )


def _read_gpu_usage(elapsed_time: float, row: dict):
    """Optional gpu.usage column (injected into vcat-web snapshots from ADB).
    Returns a CpuUsageEntry keyed 'gpu', or None if the column is absent/blank."""
    val = row.get("gpu.usage")
    if val is None or str(val).strip() == "":
        return None
    return CpuUsageEntry(
        elapsed_time=elapsed_time,
        usage_pct={"gpu": parse_float(val)},
        raw_stats={},
    )


def _read_frame_drops(elapsed_time: float, row: dict) -> FramedropEntry:
    value = row.get("video.frames_dropped")
    if value is None:
        raise ValueError("Missing 'video.frames_dropped'")

    # Added alongside frames_dropped in header 3004. Absent in older logs, where it
    # stays None so the chart can leave the series out rather than draw a flat zero.
    keyframe = row.get("video.dropped_to_keyframe")
    return FramedropEntry(
        elapsed_time=elapsed_time,
        delta_framedrops=parse_int(value),
        dropped_to_keyframe=None if keyframe in (None, "") else parse_int(keyframe),
    )


# The app logs memory in BYTES, while the ADB worker (/proc/meminfo, dumpsys
# meminfo) reports KB. MemoryEntry.used_kb is KB, so convert on the way in —
# otherwise a loaded log plots 1024x low against the same axis a live one does.
def _bytes_to_kb(value, field: str) -> int:
    if value is None:
        raise ValueError(f"Missing '{field}'")
    return parse_int(value) // 1024


def _read_system_memory(elapsed_time: float, row: dict):
    return MemoryEntry(
        elapsed_time=elapsed_time,
        used_kb=_bytes_to_kb(row.get("test.memory.system"), "test.memory.system"),
    )


def read_app_memory(elapsed_time: float, row: dict):
    return MemoryEntry(
        elapsed_time=elapsed_time,
        used_kb=_bytes_to_kb(row.get("test.memory.vcat"), "test.memory.vcat"),
    )


def _read_proc_time_ns(elapsed_time: float, row: dict, key: str) -> ProcTimeNs:
    # Missing/unparseable value -> 0 (keeps the series aligned per-row).
    value = row.get(key)
    if value is None or value == "":
        return ProcTimeNs(elapsed_time=elapsed_time, value_ns=0)
    try:
        return ProcTimeNs(elapsed_time=elapsed_time, value_ns=parse_int(value))
    except (ValueError, TypeError):
        return ProcTimeNs(elapsed_time=elapsed_time, value_ns=0)


def _read_system_thermal(elapsed_time: float, row: dict) -> SystemThermalStatus:
    # Android thermal status (0-5). Missing/unparseable (iOS logs "NONE") -> 0.
    value = row.get("system.thermal_status")
    if value is None or value == "":
        return SystemThermalStatus(elapsed_time=elapsed_time, status=0)
    try:
        return SystemThermalStatus(elapsed_time=elapsed_time, status=parse_int(value))
    except (ValueError, TypeError):
        return SystemThermalStatus(elapsed_time=elapsed_time, status=0)


def _read_timestamp(row) -> int:
    return int(
        float(row["test.timestamp"])
    )  # Handles integers and float strings like "1716308013.245"


# iOS logs are still on their own header numbering (header_version 1) until the
# Android log changes are merged into the iOS app, so the Android minimum of 2
# only applies to Android logs.
_MIN_HEADER_VERSION = {"android": 2, "ios": 1}


def _check_header_version(header_version: int, device_info: DeviceInfo) -> None:
    if header_version < _MIN_HEADER_VERSION.get(device_info.platform, 2):
        raise ValueError("Missing or unsupported header version")


def identify_blob_type(blob: dict) -> Optional[str]:
    first_key = next(iter(blob), None)
    if first_key == "manufacturer":
        return "device_info"
    elif first_key == "playlist":
        return "test_details"
    elif first_key == "test_conditions":
        return "test_conditions"
    return None

def read_telemetry_data(session_id, telemetry_file) -> VcatdTelemetryData:

    # code here

    battery_data: list[BatteryEntry] = []
    system_memory: list[MemoryEntry] = []
    app_memory: list[MemoryEntry] = []
    frame_drops: list[FramedropEntry] = []
    cpu_freq: List[CpuFreguencyEntry] = []
    cpu_usage: List[CpuUsageEntry] = []
    system_thermal: List[SystemThermalStatus] = []
    decoder_times: List[DecoderTimeEntry] = []

    rows, header_version, device_info, session_info, test_conditions = _read_telemetry_dicts(telemetry_file)
    has_decoder_times = bool(rows) and any(col in rows[0] for col in _DECODER_TIME_COLUMNS.values())

    # handle unsupported versions of header
    _check_header_version(header_version, device_info)
    level_scale = _battery_level_scale(rows)

    start_time = _read_timestamp(rows[0])

    for row in rows:
        cur_time = _read_timestamp(row)
        elapsed_time = (cur_time - start_time) / 1000.0
        battery_data.append(_read_battery_row(elapsed_time, row, level_scale))
        cpu_freq.append(_read_cpu_freqs(elapsed_time, row))
        cpu_usage.append(_read_cpu_usages(elapsed_time, row))
        frame_drops.append(_read_frame_drops(elapsed_time, row))
        system_memory.append(_read_system_memory(elapsed_time, row))
        app_memory.append(read_app_memory(elapsed_time, row))
        system_thermal.append(_read_system_thermal(elapsed_time, row))
        if has_decoder_times:
            decoder_times.append(_read_decoder_times(elapsed_time, row))

    test_start_time = datetime.fromtimestamp(start_time / 1000.0).isoformat()

    filename = rows[0].get(
        "video.filename",
        rows[0].get("test.filename", "invalid")
    )
    if filename == "invalid":
        # handle missing filename case explicitly:
        vcat_logging.logger.warning("Log row missing filename field")

    # build test details
    current_video = CurrentTestVideo(
        fileName=os.path.basename(filename),
        startTime=test_start_time,
        videoCodec=normalize_codec_name(rows[0]["video.codec_name"]),
        videoDecoder=rows[0]["video.decoder_name"],
        resolution=rows[0]["video.resolution"],
        # Default was the literal string "None", which rendered as the word "None"
        # in Test Details for every log without a video.mime column (all of them).
        mimeType=rows[0].get("video.mime", "") or "",
        bitrate=rows[0]["video.bitrate"],
        framerate=parse_float(rows[0]["video.framerate"]),
    )

    test_details = TestDetails(
        testState="Completed",
        startTime=test_start_time,
        playlist=session_info.playlist,
        currentTestVideo=current_video,
    )

    telemetry = make_empty_telemetry_data()
    telemetry.version = header_version
    telemetry.owner_session_id = session_id
    telemetry.device_info = device_info
    telemetry.session_info = session_info
    telemetry.start_time = start_time
    telemetry.battery_data = battery_data
    telemetry.system_memory = system_memory
    telemetry.app_memory = app_memory
    telemetry.cpu_freq = cpu_freq
    telemetry.cpu_usage = cpu_usage
    telemetry.frame_drops = frame_drops
    telemetry.system_thermal_status = system_thermal
    telemetry.test_conditions = test_conditions
    telemetry.test_details = test_details
    # Only when some sample actually has a value: a column present but blank
    # throughout (that decoder never ran) shouldn't produce an empty graph.
    telemetry.decoder_times = decoder_times if any(
        getattr(e, f) is not None for e in decoder_times for f in _DECODER_TIME_COLUMNS
    ) else []

    return telemetry


def read_ai_telemetry_data(session_id, telemetry_file) -> VcataiTelemetryData:
    """
    Reads a vcat-ai telemetry CSV. Shares the common fields with vcat-d
    (battery, cpu freq/usage, memory) but has NO frame-drop column, uses
    different video/test-detail fields, and adds AI processing-time series
    (frame_proc / inference / inference_cpu), so it is parsed separately.
    """
    battery_data: list[BatteryEntry] = []
    system_memory: list[MemoryEntry] = []
    app_memory: list[MemoryEntry] = []
    cpu_freq: List[CpuFreguencyEntry] = []
    cpu_usage: List[CpuUsageEntry] = []
    gpu_usage: List[CpuUsageEntry] = []
    frame_proc_time: List[ProcTimeNs] = []
    inf_time_ns: List[ProcTimeNs] = []
    inf_cpu_time_ns: List[ProcTimeNs] = []
    system_thermal: List[SystemThermalStatus] = []

    rows, header_version, device_info, session_info, test_conditions = _read_telemetry_dicts(telemetry_file)

    _check_header_version(header_version, device_info)
    level_scale = _battery_level_scale(rows)

    start_time = _read_timestamp(rows[0])

    for row in rows:
        cur_time = _read_timestamp(row)
        elapsed_time = (cur_time - start_time) / 1000.0
        battery_data.append(_read_battery_row(elapsed_time, row, level_scale))
        cpu_freq.append(_read_cpu_freqs(elapsed_time, row))
        cpu_usage.append(_read_cpu_usages(elapsed_time, row))
        gpu = _read_gpu_usage(elapsed_time, row)
        if gpu is not None:
            gpu_usage.append(gpu)
        system_memory.append(_read_system_memory(elapsed_time, row))
        app_memory.append(read_app_memory(elapsed_time, row))
        system_thermal.append(_read_system_thermal(elapsed_time, row))
        # NOTE: vcat-ai has no frame-drop data — intentionally not read.

        frame_proc_time.append(_read_proc_time_ns(elapsed_time, row, "transform.frame_proc_time_ns"))
        inf_time_ns.append(_read_proc_time_ns(elapsed_time, row, "transform.inference_time_ns"))
        # Inference CPU time column gained an "_ns" suffix in newer logs.
        cpu_key = ("transform.inference_cpu_time_ns"
                   if "transform.inference_cpu_time_ns" in row
                   else "transform.inference_cpu_time")
        inf_cpu_time_ns.append(_read_proc_time_ns(elapsed_time, row, cpu_key))

    test_start_time = datetime.fromtimestamp(start_time / 1000.0).isoformat()

    filename = rows[0].get("test.filename", "")
    resolution = rows[0].get(
        "video.input.resolution", rows[0].get("video.render.resolution", "")
    )

    current_video = CurrentTestVideo(
        fileName=os.path.basename(filename),
        startTime=test_start_time,
        videoCodec="",
        videoDecoder="",
        resolution=resolution,
        mimeType="",
        bitrate="",
        framerate=0.0,
    )

    test_details = TestDetails(
        testState="Completed",
        startTime=test_start_time,
        playlist=session_info.playlist,
        currentTestVideo=current_video,
    )

    telemetry = make_empty_ai_telemetry_data()
    telemetry.version = header_version
    telemetry.owner_session_id = session_id
    telemetry.device_info = device_info
    telemetry.session_info = session_info
    telemetry.start_time = start_time
    telemetry.battery_data = battery_data
    telemetry.system_memory = system_memory
    telemetry.app_memory = app_memory
    telemetry.cpu_freq = cpu_freq
    telemetry.cpu_usage = cpu_usage
    telemetry.gpu_usage = gpu_usage
    telemetry.system_thermal_status = system_thermal
    telemetry.frameProcTime = frame_proc_time
    telemetry.infTimeNs = inf_time_ns
    telemetry.infCpuTimeNs = inf_cpu_time_ns
    telemetry.test_conditions = test_conditions
    telemetry.test_details = test_details

    return telemetry
