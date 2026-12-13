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
Data models for telemetry entries, device info, and test configuration.
"""

import json
import re
from collections import OrderedDict
from typing import cast

from dataclasses import dataclass, field
from typing import Dict, Generic, List, Optional, OrderedDict, Tuple, TypeVar, Union


__all__ = [
    "BatteryEntry",
    "CoreInfo",
    "CPUInfo",
    "CpuFreguencyEntry",
    "CpuUsageEntry",
    "CurrentTestVideo",
    "normalize_codec_name",
    "DeviceInfo",
    "DisplayResolution",
    "FramedropEntry",
    "GpuFrameStatsEntry",
    "LRUCache",
    "MemoryEntry",
    "MemoryInfo",
    "parse_cores",
    "parse_device_info",
    "playlist_name",
    "playlist_ref",
    "ProcTimeNs",
    "DecoderTimeEntry",
    "SessionInfo",
    "VcatdTelemetryData",
    "VcataiTelemetryData",
    "ThermalStatus",
    "TestConditions",
    "TestDetails",
    "SystemThermalStatus",
    "make_empty_telemetry_data",
    "make_empty_ai_telemetry_data"
]

from dataclasses import dataclass
from typing import Optional, Dict


@dataclass
class DecoderConfig:
    video_avc: Optional[str] = None
    video_hevc: Optional[str] = None
    video_vp9: Optional[str] = None
    video_av1: Optional[str] = None
    video_vvc: Optional[str] = None

    @staticmethod
    def from_dict(d: Dict[str, str]) -> "DecoderConfig":
        return DecoderConfig(
            video_avc=d.get("video/avc"),
            video_hevc=d.get("video/hevc"),
            video_vp9=d.get("video/x-vnd.on2.vp9"),
            video_av1=d.get("video/av01"),
            video_vvc=d.get("video/vvc"),
        )

    def to_dict(self) -> Dict[str, str]:
        result = {}
        if self.video_avc: result["video/avc"] = self.video_avc
        if self.video_hevc: result["video/hevc"] = self.video_hevc
        if self.video_vp9: result["video/x-vnd.on2.vp9"] = self.video_vp9
        if self.video_av1: result["video/av01"] = self.video_av1
        if self.video_vvc: result["video/vvc"] = self.video_vvc
        return result


@dataclass
class TestConditions:
    decoderConfig: DecoderConfig
    runLimit: int
    runMode: str
    screenBrightness: int
    threads: int
    # Whether the run drove playback off the audio clock. Added in header 3004, so
    # None (not False) for anything older — "the log never said" and "the log said
    # off" have to stay distinguishable, or every pre-3004 run reads as audio-clock
    # off. Detected by presence rather than by header_version >= 3004, following
    # the playlist-object lesson below: a pre-release build can emit a field before
    # the header version that formalises it.
    audioClock: Optional[bool] = None

    @staticmethod
    def empty() -> "TestConditions":
        return TestConditions(
            decoderConfig=DecoderConfig(),  # all fields None by default
            runLimit=0,
            runMode="",
            screenBrightness=0,
            threads=0,
            audioClock=None,
        )

    @staticmethod
    def from_dict(d: Dict) -> "TestConditions":
        # vcat-ai logs (and some vcat-d logs) have no test_conditions block.
        if not d:
            return TestConditions.empty()
        decoder_dict = d.get("decoderCfg", {}).get("decoderConfig", {})
        raw_clock = d.get("audioClock")
        return TestConditions(
            decoderConfig=DecoderConfig.from_dict(decoder_dict),
            runLimit=d.get("runLimit", 0),
            runMode=d.get("runMode", ""),
            screenBrightness=d.get("screenBrightness", 0),
            threads=d.get("threads", 0),
            audioClock=None if raw_clock is None else bool(raw_clock),
        )

    def to_dict(self) -> Dict:
        return {
            "decoderCfg": {
                "decoderConfig": self.decoderConfig.to_dict()
            },
            "runLimit": self.runLimit,
            "runMode": self.runMode,
            "screenBrightness": self.screenBrightness,
            "threads": self.threads
        }

@dataclass
class CoreInfo:
    core_id: int = 0
    core_type: str = ""
    frequency_mhz: int = 0


@dataclass
class CPUInfo:
    architecture: str = ""
    cores: List[CoreInfo] = field(default_factory=list)
    # iOS describes the CPU as clusters ([{"count": 2, "type": "performance"}, ...])
    # with no per-core clocks; empty for Android.
    core_groups: List[dict] = field(default_factory=list)


@dataclass
class DisplayResolution:
    width: int = 0
    height: int = 0


@dataclass
class MemoryInfo:
    total: str = ""
    available: str = ""


@dataclass
class StorageInfo:
    total: str = ""
    available: str = ""


def detect_platform(device_info: dict) -> str:
    """"ios" or "android" from a log header's device_info block. iOS logs have no
    android_version and report os_version as "iOS x.y" with Apple as maker."""
    d = device_info or {}
    os_version = str(d.get("os_version", "") or "").strip().lower()
    if os_version.startswith(("ios", "ipados")):
        return "ios"
    if not d.get("android_version") and str(d.get("manufacturer", "")).strip().lower() == "apple":
        return "ios"
    return "android"


def _format_bytes(value) -> str:
    gb = value / (1024 ** 3)
    return f"{gb:.2f} GB"


def _size_fields(d) -> dict:
    """memory/storage total+available. Android logs write preformatted strings
    ("11.18 GB"); iOS logs write raw byte counts, so format those the same way."""
    out = {}
    for key in ("total", "available"):
        v = (d or {}).get(key, "")
        out[key] = _format_bytes(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else str(v or "")
    return out


@dataclass
class DeviceInfo:
    manufacturer: str = ""
    model: str = ""
    soc_manufacturer: str = ""
    soc: str = ""
    android_version: str = ""
    # "android" or "ios". Android logs carry android_version; iOS logs carry
    # os_version ("iOS 27.0.1"). os_version is filled for both so callers that
    # just want "the OS string" don't have to care which platform wrote the log.
    platform: str = "android"
    os_version: str = ""
    ip_addr: str = "none"
    cpu: CPUInfo = field(default_factory=CPUInfo)
    display_resolution: DisplayResolution = field(default_factory=DisplayResolution)
    memory: MemoryInfo = field(default_factory=MemoryInfo)
    storage: StorageInfo = field(default_factory=StorageInfo)

    @classmethod
    def from_dict(cls, data: dict, ip_addr: str = "none") -> "DeviceInfo":
        cpu_data = data.get("cpu", {}) or {}
        # iOS logs describe the CPU as coreGroups (count/type, no clocks) rather
        # than per-core descriptors, so there is nothing for parse_cores to read.
        core_objs = parse_cores(cpu_data.get("cores", {}))
        platform = detect_platform(data)
        android_version = str(data.get("android_version", "") or "")
        os_version = str(data.get("os_version", "") or "") or android_version

        return cls(
            manufacturer=data.get("manufacturer", ""),
            model=data.get("model", ""),
            soc_manufacturer=data.get("soc_manufacturer", ""),
            soc=data.get("soc", ""),
            android_version=android_version,
            platform=platform,
            os_version=os_version,
            ip_addr=ip_addr,
            cpu=CPUInfo(
                architecture=cpu_data.get("architecture", ""),
                cores=core_objs,
                core_groups=[g for g in (cpu_data.get("coreGroups") or []) if isinstance(g, dict)],
            ),
            display_resolution=DisplayResolution(**data.get("display_resolution", {})),
            memory=MemoryInfo(**_size_fields(data.get("memory"))),
            storage=StorageInfo(**_size_fields(data.get("storage")))
        )

    def to_dict(self) -> dict:
        return {
            "manufacturer": self.manufacturer,
            "model": self.model,
            "soc_manufacturer": self.soc_manufacturer,
            "soc": self.soc,
            "ip_addr" : self.ip_addr,
            "android_version": self.android_version,
            "platform": self.platform,
            "os_version": self.os_version,
            "cpu": {
                "architecture": self.cpu.architecture,
                "cores": {
                    f"core{core.core_id}": f"{core.core_type}, {core.frequency_mhz} MHz"
                    for core in self.cpu.cores
                },
                "core_groups": self.cpu.core_groups,
            },
            "display_resolution": {
                "width": self.display_resolution.width,
                "height": self.display_resolution.height,
            },
            "memory": {"total": self.memory.total, "available": self.memory.available},
            "storage": {
                "total": self.storage.total,
                "available": self.storage.available,
            },
        }


@dataclass
class BatteryEntry:
    elapsed_time: float = 0.0
    level: float = 0
    current_ma: float = 0
    charge_count: int = 0
    battery_temp : float = 0


@dataclass
class FramedropEntry:
    elapsed_time: float = 0.0
    delta_framedrops: int = 0
    # Drops severe enough that playback resynced at the next keyframe. Logged from
    # header 3004 on; None for older logs, which is not the same as a run that
    # reported zero of them.
    dropped_to_keyframe: Optional[int] = None


@dataclass
class ProcTimeNs:
    """A timed processing/inference measurement in nanoseconds (vcat-ai)."""
    elapsed_time: float = 0.0
    value_ns: int = 0


@dataclass
class MemoryEntry:
    elapsed_time: float = 0.0
    used_kb: int = 0


@dataclass
class CpuUsageEntry:
    elapsed_time: float = 0
    usage_pct: Dict[str, float] = field(default_factory=dict)
    raw_stats: Dict[
        str, List[int]
    ]  = field(default_factory=dict)


@dataclass
class CpuFreguencyEntry:
    elapsed_time: float = 0.0
    frequencies: Dict[str, int] = field(default_factory=dict)

@dataclass
class ThermalStatus:
    elapsed_time: float = 0.0
    cpu: Optional[float] = None
    gpu: Optional[float] = None
    npu: Optional[float] = None
    skin: Optional[float] = None
    soc: Optional[float] = None


@dataclass
class GpuFrameStatsEntry:
    elapsed_time: float = 0.0
    new_frames: int = 0
    avg_gpu_ms: float = 0.0
    max_gpu_ms: float = 0.0
    janky_frames: int = 0
    p50_ms: float = 0.0
    p90_ms: float = 0.0
    p95_ms: float = 0.0
    p99_ms: float = 0.0


@dataclass
class SystemThermalStatus:
    elapsed_time: float = 0.0
    status: int = 0


def normalize_codec_name(value: str) -> str:
    """Canonicalise a logged codec to its mime form.

    Some logs record a bare "AV1" where the others record a mime type (vcat-d-ios
    writes its display name in video.codec_name). They are brought into line here,
    otherwise one codec carries two spellings through chart legends, export file
    names and comparison grouping, and the same codec reads as two different runs.

    The canonical AV1 mime is "video/av01": Android's MIMETYPE_VIDEO_AV1, the
    av01 sample entry, and what vcat-d writes. This used to map to "video/av1",
    which matches nothing, so an iOS log and an Android log of the same AV1 clip
    still compared as two codecs ("AV1 vs. AV01").

    Deliberately narrow: any other value is passed through exactly as logged
    rather than guessed at.
    """
    v = (value or "").strip()
    return "video/av01" if v.lower() in ("av1", "video/av1") else v


@dataclass
class CurrentTestVideo:
    fileName: str = ""
    startTime: str = ""
    videoCodec: str = ""
    videoDecoder: str = ""
    resolution: str = ""
    mimeType: str = ""
    bitrate: str = ""
    framerate: float = 0.0


@dataclass
class TestDetails:
    testState: str = ""
    startTime: str = ""
    playlist: str = ""
    currentTestVideo: CurrentTestVideo = field(default_factory=CurrentTestVideo)


@dataclass
class SessionBatteryInfo:
    capacity_ma: float = 0.0
    initial_level_ma: float = 0.0
    initial_level_pct: float = 0.0

    @staticmethod
    def from_dict(d: dict) -> "SessionBatteryInfo":
        return SessionBatteryInfo(
            capacity_ma=d.get("capacity_ma", 0.0),
            initial_level_ma=d.get("initial_level_ma", 0.0),
            initial_level_pct=d.get("initial_level_pct", 0.0),
        )


@dataclass
class StartTime:
    unix_time_ms: float = 0.0
    local_date: str = ""
    local_time: str = ""

    @staticmethod
    def from_dict(d: dict) -> "StartTime":
        return StartTime(
            unix_time_ms=d.get("unix_time_ms", 0.0),
            local_date=d.get("local_date", ""),
            local_time=d.get("local_time", ""),
        )


def playlist_ref(value) -> Tuple[str, str]:
    """A playlist field as (name, id), in either log format.

    vcat-d <= 3004 logs/reports `playlist` as a plain filename; 3006 and later send
    an object ({"id": ..., "name": "av2-1080p30.xspf"}). Both are accepted, keyed on
    the shape rather than header_version — a pre-release build was already emitting
    the object under 3004, so version-gating would miss it. Older logs simply have
    no id.
    """
    if isinstance(value, dict):
        return str(value.get("name") or ""), str(value.get("id") or "")
    return ("" if value is None else str(value)), ""


def playlist_name(value) -> str:
    """Playlist as a display name (falls back to the id if that is all there is)."""
    name, pid = playlist_ref(value)
    return name or pid


@dataclass
class SessionInfo:
    playlist: str = ""
    # Identify the exact run. Both are empty for logs written before vcat-d 3006:
    # playlist_id comes from the playlist object, execution_id from the log root.
    playlist_id: str = ""
    execution_id: str = ""
    vcat_version: str = ""
    battery: SessionBatteryInfo = field(default_factory=SessionBatteryInfo)
    start_time: StartTime = field(default_factory=StartTime)
    # Raw "test" object from the log header. vcat-ai's is a rich nested structure
    # (name/id/createdAt/testCases[...]); vcat-d has none.
    test: dict = field(default_factory=dict)

    @staticmethod
    def from_dict(d: dict, execution_id: str = "") -> "SessionInfo":
        # execution_id sits at the log root, not inside session_info, so it is
        # passed in; it defaults empty for logs that predate it.
        name, playlist_id = playlist_ref(d.get("playlist", ""))
        return SessionInfo(
            playlist=name or playlist_id,
            playlist_id=playlist_id,
            execution_id=execution_id or "",
            vcat_version=d.get("vcat_version", ""),
            battery=SessionBatteryInfo.from_dict(d.get("battery", {})),
            start_time=StartTime.from_dict(d.get("start_time", {})),
            test=d.get("test", {}) or {},
        )

    def to_dict(self) -> dict:
        return {
            "playlist": self.playlist,
            "playlist_id": self.playlist_id,
            "execution_id": self.execution_id,
            "vcat_version": self.vcat_version,
            "battery": {
                "capacity_ma": self.battery.capacity_ma,
                "initial_level_ma": self.battery.initial_level_ma,
                "initial_level_pct": self.battery.initial_level_pct,
            },
            "start_time": {
                "unix_time_ms": self.start_time.unix_time_ms,
                "local_date": self.start_time.local_date,
                "local_time": self.start_time.local_time,
            },
            "test": self.test,
        }


@dataclass
class VcatdTelemetryData:
    version: int
    owner_session_id: str
    device_id: str
    device_ipaddr: str
    device_info: DeviceInfo
    session_info: SessionInfo
    start_time: float
    start_battery: BatteryEntry
    test_conditions: TestConditions
    test_details: TestDetails
    system_thermal_status: list[SystemThermalStatus]
    battery_data: list[BatteryEntry]
    system_memory: list[MemoryEntry]
    app_memory: list[MemoryEntry]
    frame_drops: list[FramedropEntry]
    cpu_freq: List[CpuFreguencyEntry]
    cpu_usage: List[CpuUsageEntry] = field(default_factory=list)
    gpu_usage: List[CpuUsageEntry] = field(default_factory=list)
    npu_usage: List[CpuUsageEntry] = field(default_factory=list)
    gpu_frame_stats: List[GpuFrameStatsEntry] = field(default_factory=list)
    thermal_status: List[ThermalStatus] = field(default_factory=list)
    decoder_times: List["DecoderTimeEntry"] = field(default_factory=list)
    app: str = "vcat_d"  # which VCAT app this live session monitors

def make_empty_telemetry_data() -> VcatdTelemetryData:
    obj = object.__new__(VcatdTelemetryData)

    # Explicitly cast to avoid Pyright confusion
    obj = cast(VcatdTelemetryData, obj)

    obj.version = -1
    obj.owner_session_id = ""
    obj.device_id = ""
    obj.device_ipaddr = ""
    obj.device_info = DeviceInfo()
    obj.session_info = SessionInfo()
    obj.start_time = 0.0
    obj.start_battery = BatteryEntry()
    obj.test_conditions = TestConditions.empty()
    obj.test_details = TestDetails()
    obj.system_thermal_status = []
    obj.battery_data = []
    obj.system_memory = []
    obj.app_memory = []
    obj.frame_drops = []
    obj.cpu_freq = []
    obj.cpu_usage = []
    obj.gpu_usage = []
    obj.npu_usage = []
    obj.gpu_frame_stats = []
    obj.thermal_status = []
    obj.decoder_times = []
    obj.app = "vcat_d"

    return obj


@dataclass
class DecoderTimeEntry:
    """Per-sample decoder timings in nanoseconds (header 4001+). Decoder-specific:
    a playlist mixing formats logs the mlvc stages only while an mlvc file plays,
    so any of these is None where the log left the column blank."""
    elapsed_time: float = 0.0
    proc_ns: Optional[int] = None        # decoder.proc_time_ns
    entropy_ns: Optional[int] = None     # decoder.mlvc.entropy_time_ns
    inference_ns: Optional[int] = None   # decoder.mlvc.inference_time_ns
    convert_ns: Optional[int] = None     # decoder.mlvc.convert_time_ns


@dataclass
class VcataiTelemetryData:
    version: int
    owner_session_id: str
    device_id: str
    device_ipaddr: str
    device_info: DeviceInfo
    session_info: SessionInfo
    start_time: float
    start_battery: BatteryEntry
    test_conditions: TestConditions
    test_details: TestDetails
    battery_data: list[BatteryEntry]
    system_memory: list[MemoryEntry]
    app_memory: list[MemoryEntry]
    cpu_freq: List[CpuFreguencyEntry]
    cpu_usage: List[CpuUsageEntry] = field(default_factory=list)
    gpu_usage: List[CpuUsageEntry] = field(default_factory=list)
    system_thermal_status: List[SystemThermalStatus] = field(default_factory=list)
    infTimeNs: List[ProcTimeNs] = field(default_factory=list)
    infCpuTimeNs: List[ProcTimeNs] = field(default_factory=list)
    frameProcTime: List[ProcTimeNs] = field(default_factory=list)


def make_empty_ai_telemetry_data() -> VcataiTelemetryData:
    obj = object.__new__(VcataiTelemetryData)
    obj = cast(VcataiTelemetryData, obj)

    obj.version = -1
    obj.owner_session_id = ""
    obj.device_id = ""
    obj.device_ipaddr = ""
    obj.device_info = DeviceInfo()
    obj.session_info = SessionInfo()
    obj.start_time = 0.0
    obj.start_battery = BatteryEntry()
    obj.test_conditions = TestConditions.empty()
    obj.test_details = TestDetails()
    obj.battery_data = []
    obj.system_memory = []
    obj.app_memory = []
    obj.cpu_freq = []
    obj.cpu_usage = []
    obj.gpu_usage = []
    obj.system_thermal_status = []
    obj.infTimeNs = []
    obj.infCpuTimeNs = []
    obj.frameProcTime = []

    return obj


def parse_cores(core_dict: dict) -> List[CoreInfo]:
    """Parse the header's per-core descriptors into CoreInfo.

    The clock is what matters — it drives the large/small split and the frequency
    RMS — and it is present even when the core name is not. Requiring a "Cortex-"
    prefix threw away every core on devices that log "null: 3532 MHz", which is
    what a Galaxy S25 writes, so the name is now optional and only the MHz is
    required.
    """
    cores = []
    for core_label, desc in (core_dict or {}).items():
        text = str(desc)
        mhz = re.search(r"(\d+)\s*MHz", text)
        if not mhz:
            continue
        named = re.match(r"Cortex-([A-Z0-9\-]+)", text)
        try:
            core_id = int(str(core_label).replace("core", ""))
        except ValueError:
            continue
        cores.append(CoreInfo(
            core_id=core_id,
            core_type=f"Cortex-{named.group(1)}" if named else "",
            frequency_mhz=int(mhz.group(1)),
        ))
    return sorted(cores, key=lambda c: c.core_id)


def parse_device_info(data: dict, ip_addr) -> DeviceInfo:
    cpu_info = CPUInfo(
        architecture=data["cpu"]["architecture"],
        cores=parse_cores(data["cpu"]["cores"]),
    )
    return DeviceInfo(
        manufacturer=data["manufacturer"],
        model=data["model"],
        soc_manufacturer=data["soc_manufacturer"],
        soc=data["soc"],
        android_version=data["android_version"],
        ip_addr=ip_addr,
        cpu=cpu_info,
        display_resolution=DisplayResolution(**data["display_resolution"]),
        memory=MemoryInfo(**data["memory"]),
        storage=StorageInfo(**data["storage"]),
    )


K = TypeVar("K")
V = TypeVar("V")
T = TypeVar("T")


class LRUCache(OrderedDict, Generic[K, V]):
    def __init__(self, capacity: int):
        super().__init__()
        self.capacity = capacity

    def get(self, key: K, default: T = None) -> Union[V, T]:
        if key in self:
            self.move_to_end(key)
            return super().get(key)  # type: ignore
        return default

