"""Fixture maker of tests/broadcast.html: real H.264 and AAC-LC cut into relay chunks of the DEVICE-EXCHANGE 7.6 shapes.

The catalog's relay vectors carry placeholders (ASCII 'PAT+PMT', 'IDR-1'; random clearMedia), so nothing in them can be heard
or seen. This script encodes a test picture and a 440 Hz tone with ffmpeg and writes, beside itself, <name>.bin (the chunk
payloads, one after another) and <name>.json (the chunk index: offset, length, flag, start time):

  adts-mono   AUDIO_ONLY, ADTS AAC-LC 44100 Hz mono, five frames per chunk, every chunk joinable: the phone's sound shape
  ts-win      VIDEO_AUDIO through ffmpeg's own muxer with FMS_Win's arguments (x264 ultrafast, zerolatency, no B-frames,
              1 s GOP, PAT and PMT every 0.1 s)
  ts-and      VIDEO_AUDIO in FMS_A's documented shape (MpegTsMuxer.kt): PTS only, one access unit per unbounded PES, one
              ADTS frame per bounded PES, PAT and PMT once, 2 s GOP

The media is synthetic (ffmpeg's testsrc2 and sine sources); nothing comes from a person's files.

Usage: py -3 tests/vectors/broadcast/make-fixtures.py [--seconds 4]
Exit codes: 0 written, 1 a fixture failed its own shape check, 2 ffmpeg is missing.
"""
import json
import os
import shutil
import subprocess
import sys

TS_PACKET = 188
CLOCK = 90000
ADTS_FRAMES_PER_CHUNK = 5
PID_PMT = 0x1000
PID_VIDEO = 0x100
PID_AUDIO = 0x101
SIZE = "320x180"
HERE = os.path.dirname(os.path.abspath(__file__))


def run_ffmpeg(args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"] + args, check=True)


def write_fixture(name, media_type, header, chunks):
    """chunks: list of (flag, payload, t seconds). header: payload or None."""
    entries = []
    blob = bytearray()
    if header:
        entries.append({"off": 0, "len": len(header), "flag": 2, "t": 0.0})
        blob += header
    for flag, payload, t in chunks:
        entries.append({"off": len(blob), "len": len(payload), "flag": flag, "t": round(t, 6)})
        blob += payload
    with open(os.path.join(HERE, name + ".bin"), "wb") as f:
        f.write(bytes(blob))
    info = {"name": name, "mediaType": media_type, "duration": round(chunks[-1][2], 6), "chunks": entries}
    with open(os.path.join(HERE, name + ".json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(info, f, separators=(",", ":"))
        f.write("\n")
    joinable = sum(1 for c in chunks if c[0] & 1)
    print(f"{name}: {len(blob)} bytes, {len(chunks)} chunks, {joinable} joinable, {info['duration']:.1f} s, {media_type}")


def adts_frames(data):
    at = 0
    while at + 7 <= len(data):
        if data[at] != 0xFF or (data[at + 1] & 0xF0) != 0xF0:
            raise ValueError(f"lost ADTS sync at {at}")
        length = ((data[at + 3] & 3) << 11) | (data[at + 4] << 3) | (data[at + 5] >> 5)
        yield data[at:at + length]
        at += length


def make_adts(name, seconds, rate, channels, bitrate):
    raw = os.path.join(HERE, name + ".aac")
    run_ffmpeg(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate={rate}", "-t", str(seconds), "-ac", str(channels), "-ar", str(rate),
                "-c:a", "aac", "-b:a", bitrate, "-f", "adts", raw])
    with open(raw, "rb") as f:
        frames = list(adts_frames(f.read()))
    os.remove(raw)
    chunks = []
    for i in range(0, len(frames), ADTS_FRAMES_PER_CHUNK):
        chunks.append((1, b"".join(frames[i:i + ADTS_FRAMES_PER_CHUNK]), i * 1024 / rate))
    write_fixture(name, "audio/aac", None, chunks)


def read_pts(b, at):
    return (((b[at] >> 1) & 7) << 30) | (b[at + 1] << 22) | ((b[at + 2] >> 1) << 15) | (b[at + 3] << 7) | (b[at + 4] >> 1)


def packet_payload(p):
    control = (p[3] >> 4) & 3
    at = 4
    if control in (2, 3):
        at += 1 + p[4]
    if control in (0, 2) or at >= TS_PACKET:
        return b""
    return p[at:]


def slice_ts(name, ts_path):
    """Cuts ffmpeg's TS at video access units. The first PAT and PMT packets become the header chunk."""
    with open(ts_path, "rb") as f:
        data = f.read()
    os.remove(ts_path)
    if len(data) % TS_PACKET or data[0] != 0x47:
        raise ValueError("not a TS stream on packet boundaries")
    packets = [data[i:i + TS_PACKET] for i in range(0, len(data), TS_PACKET)]
    pmt_pid = None
    video_pid = None
    pat = None
    pmt = None
    for p in packets:
        pid = ((p[1] & 0x1F) << 8) | p[2]
        if pid == 0 and pat is None:
            pat = p
            body = packet_payload(p)
            start = 1 + body[0]
            pmt_pid = ((body[start + 10] & 0x1F) << 8) | body[start + 11]
        elif pid == pmt_pid and pmt is None:
            pmt = p
            body = packet_payload(p)
            start = 1 + body[0]
            info = ((body[start + 10] & 0x0F) << 8) | body[start + 11]
            i = start + 12 + info
            if body[i] == 0x1B:
                video_pid = ((body[i + 1] & 0x1F) << 8) | body[i + 2]
            break
    if video_pid is None:
        raise ValueError("no H.264 stream in the PMT")
    cuts = []
    first_pts = None
    for index, p in enumerate(packets):
        pid = ((p[1] & 0x1F) << 8) | p[2]
        if pid != video_pid or not p[1] & 0x40:
            continue
        body = packet_payload(p)
        flags = body[7] >> 6
        pts = read_pts(body, 9)
        dts = read_pts(body, 14) if flags == 3 else pts
        if first_pts is None:
            first_pts = dts
        cuts.append((index, (dts - first_pts) / CLOCK))
    chunks = []
    for i, (index, t) in enumerate(cuts):
        stop = cuts[i + 1][0] if i + 1 < len(cuts) else len(packets)
        unit = b"".join(packet_payload(p) for p in packets[index:stop] if (((p[1] & 0x1F) << 8) | p[2]) == video_pid)
        chunks.append((1 if is_idr(unit) else 0, b"".join(packets[index:stop]), t))
    if not chunks or not chunks[0][0] & 1:
        raise ValueError("the first cut is not joinable")
    write_fixture(name, "video/mp2t", pat + pmt, chunks)


def make_ffmpeg_ts(name, seconds, video_args, audio_args, rate=25, tone_rate=44100):
    ts_path = os.path.join(HERE, name + ".ts")
    args = ["-f", "lavfi", "-i", f"testsrc2=size={SIZE}:rate={rate}"]
    if audio_args:
        args += ["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate={tone_rate}"]
    args += ["-t", str(seconds)] + video_args + (audio_args or ["-an"])
    args += ["-f", "mpegts", "-muxdelay", "0.1", "-pat_period", "0.1", "-flush_packets", "1", ts_path]
    run_ffmpeg(args)
    slice_ts(name, ts_path)


def crc32_mpeg(data):
    crc = 0xFFFFFFFF
    for byte in data:
        crc ^= byte << 24
        for _ in range(8):
            crc = ((crc << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if crc & 0x80000000 else (crc << 1) & 0xFFFFFFFF
    return crc


class Muxer:
    """FMS_A's documented TS shape, written from ISO/IEC 13818-1."""

    def __init__(self):
        self.continuity = {}

    def next_cc(self, pid):
        cc = self.continuity.get(pid, 0)
        self.continuity[pid] = (cc + 1) & 0x0F
        return cc

    def psi(self, pid, table_id, body):
        length = len(body) + 4
        section = bytes([table_id, 0xB0 | (length >> 8), length & 0xFF]) + body
        section += crc32_mpeg(section).to_bytes(4, "big")
        head = bytes([0x47, 0x40 | (pid >> 8), pid & 0xFF, 0x10 | self.next_cc(pid), 0x00])
        return (head + section).ljust(TS_PACKET, b"\xff")

    def header(self):
        pat = self.psi(0, 0x00, bytes([0, 1, 0xC1, 0, 0, 0, 1, 0xE0 | (PID_PMT >> 8), PID_PMT & 0xFF]))
        pmt_body = bytes([0, 1, 0xC1, 0, 0, 0xE0 | (PID_VIDEO >> 8), PID_VIDEO & 0xFF, 0xF0, 0])
        pmt_body += bytes([0x1B, 0xE0 | (PID_VIDEO >> 8), PID_VIDEO & 0xFF, 0xF0, 0])
        pmt_body += bytes([0x0F, 0xE0 | (PID_AUDIO >> 8), PID_AUDIO & 0xFF, 0xF0, 0])
        return pat + self.psi(PID_PMT, 0x02, pmt_body)

    @staticmethod
    def pes_header(stream_id, pts, length):
        value = pts & 0x1FFFFFFFF
        stamp = bytes([0x21 | ((value >> 29) & 0x0E), (value >> 22) & 0xFF, ((value >> 14) & 0xFE) | 1, (value >> 7) & 0xFF, ((value << 1) & 0xFE) | 1])
        return b"\x00\x00\x01" + bytes([stream_id]) + length.to_bytes(2, "big") + bytes([0x80, 0x80, 5]) + stamp

    def packets(self, pid, pes, pcr=None, random_access=False):
        out = bytearray()
        at = 0
        first = True
        while at < len(pes):
            fields = b""
            if first and (pcr is not None or random_access):
                flags = (0x40 if random_access else 0) | (0x10 if pcr is not None else 0)
                fields = bytes([flags])
                if pcr is not None:
                    base = pcr & 0x1FFFFFFFF
                    fields += bytes([(base >> 25) & 0xFF, (base >> 17) & 0xFF, (base >> 9) & 0xFF, (base >> 1) & 0xFF, ((base & 1) << 7) | 0x7E, 0])
            room = 184 - (len(fields) + 1 if fields else 0)
            take = min(len(pes) - at, room)
            stuffing = room - take
            adaptation = b""
            if fields:
                adaptation = bytes([len(fields) + stuffing]) + fields + b"\xff" * stuffing
            elif stuffing == 1:
                adaptation = b"\x00"
            elif stuffing > 1:
                adaptation = bytes([stuffing - 1, 0x00]) + b"\xff" * (stuffing - 2)
            control = 0x30 if adaptation else 0x10
            out += bytes([0x47, (0x40 if first else 0) | (pid >> 8), pid & 0xFF, control | self.next_cc(pid)]) + adaptation + pes[at:at + take]
            at += take
            first = False
        return bytes(out)


def access_units(data):
    """Splits an Annex B stream that has an AUD before every picture."""
    positions = []
    i = 0
    while True:
        i = data.find(b"\x00\x00\x01\x09", i)
        if i < 0:
            break
        positions.append(i - 1 if i > 0 and data[i - 1] == 0 else i)
        i += 4
    positions.append(len(data))
    return [data[positions[k]:positions[k + 1]] for k in range(len(positions) - 1)]


def is_idr(unit):
    i = 0
    while True:
        i = unit.find(b"\x00\x00\x01", i)
        if i < 0 or i + 3 >= len(unit):
            return False
        if unit[i + 3] & 0x1F == 5:
            return True
        i += 3


def make_and_shape(name, seconds):
    fps = 30
    rate = 48000
    video_path = os.path.join(HERE, name + ".h264")
    audio_path = os.path.join(HERE, name + ".aac")
    run_ffmpeg(["-f", "lavfi", "-i", f"testsrc2=size={SIZE}:rate={fps}", "-t", str(seconds), "-c:v", "libx264", "-profile:v", "baseline", "-preset", "veryfast",
                "-tune", "zerolatency", "-bf", "0", "-g", str(2 * fps), "-keyint_min", str(2 * fps), "-sc_threshold", "0", "-b:v", "300k",
                "-x264-params", "aud=1", "-f", "h264", video_path])
    run_ffmpeg(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate={rate}", "-t", str(seconds), "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-f", "adts", audio_path])
    with open(video_path, "rb") as f:
        units = access_units(f.read())
    with open(audio_path, "rb") as f:
        frames = list(adts_frames(f.read()))
    os.remove(video_path)
    os.remove(audio_path)
    mux = Muxer()
    header = mux.header()
    offset = 63000
    chunks = []
    audio_index = 0
    for i, unit in enumerate(units):
        t = i / fps
        key = is_idr(unit)
        pts = offset + round(t * CLOCK)
        payload = bytearray(mux.packets(PID_VIDEO, Muxer.pes_header(0xE0, pts, 0) + unit, pcr=pts - 9000, random_access=key))
        while audio_index < len(frames) and audio_index * 1024 / rate < t + 1 / fps:
            frame = frames[audio_index]
            audio_pts = offset + round(audio_index * 1024 / rate * CLOCK)
            payload += mux.packets(PID_AUDIO, Muxer.pes_header(0xC0, audio_pts, 8 + len(frame)) + frame)
            audio_index += 1
        chunks.append((1 if key else 0, bytes(payload), t))
    write_fixture(name, "video/mp2t", header, chunks)


def check_shape(name):
    """7.6: PAT and PMT in the header chunk of TS; a joinable chunk within every 2 s; a length word at most 1 MiB."""
    with open(os.path.join(HERE, name + ".json"), encoding="utf-8") as f:
        info = json.load(f)
    chunks = info["chunks"]
    if max(c["len"] + 1 for c in chunks) > 1048576:
        return f"{name}: a chunk above the 1 MiB bound"
    joinable = [c["t"] for c in chunks if c["flag"] & 1]
    if not joinable:
        return f"{name}: no joinable chunk"
    gaps = [b - a for a, b in zip(joinable, joinable[1:])]
    if gaps and max(gaps) > 2.01:
        return f"{name}: keyframes {max(gaps):.2f} s apart"
    if info["mediaType"] == "video/mp2t" and chunks[0]["flag"] != 2:
        return f"{name}: no header chunk"
    return None


def main():
    if not shutil.which("ffmpeg"):
        print("make-fixtures.py needs ffmpeg on PATH", file=sys.stderr)
        return 2
    seconds = int(sys.argv[sys.argv.index("--seconds") + 1]) if "--seconds" in sys.argv else 4
    x264_win = ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-bf", "0", "-g", "25", "-b:v", "300k"]
    aac_win = ["-c:a", "aac", "-b:a", "64k", "-ac", "2", "-ar", "44100"]
    make_adts("adts-mono", seconds, 44100, 1, "64k")
    make_ffmpeg_ts("ts-win", seconds, x264_win, aac_win)
    make_and_shape("ts-and", seconds)
    failures = [f for f in (check_shape(n) for n in ["adts-mono", "ts-win", "ts-and"]) if f]
    for failure in failures:
        print("SHAPE FAIL: " + failure)
    print("FIXTURES: " + ("FAIL" if failures else "PASS"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
