"""Render short 'sung' melodies for the DSH pet.

No sampled vocals: each note is synthesized as a harmonic stack with vibrato
and a formant-ish tilt, so it reads as humming ("la la") rather than speech.
Output is a 16-bit mono WAV at 44.1 kHz.
"""
import argparse
import json
import math
import os
import struct
import sys
import time
import wave

SR = 44100

# name -> (midi notes, beats, lyric line used in the bubble)
SONGS = {
    "twinkle": {
        "lyrics": "一闪一闪亮晶晶，满天都是小星星",
        "tempo": 104,
        "syllables": list("一闪一闪亮晶晶满天都是小星星一闪一闪亮晶晶"),
        "notes": [
            (60, 1), (60, 1), (67, 1), (67, 1), (69, 1), (69, 1), (67, 2),
            (65, 1), (65, 1), (64, 1), (64, 1), (62, 1), (62, 1), (60, 2),
            (67, 1), (67, 1), (65, 1), (65, 1), (64, 1), (64, 1), (62, 2),
        ],
    },
    "tigers": {
        "lyrics": "两只老虎，两只老虎，跑得快，跑得快",
        "tempo": 112,
        "syllables": list("两只老虎两只老虎跑得快跑得快真奇怪真奇怪"),
        "notes": [
            (60, 1), (62, 1), (64, 1), (60, 1),
            (60, 1), (62, 1), (64, 1), (60, 1),
            (64, 1), (65, 1), (67, 2),
            (64, 1), (65, 1), (67, 2),
            (67, 0.5), (69, 0.5), (67, 0.5), (65, 0.5), (64, 1), (60, 1),
        ],
    },
    "birthday": {
        "lyrics": "祝你生日快乐，祝你生日快乐",
        "tempo": 100,
        "syllables": list("祝你生日快乐祝你生日快乐"),
        "notes": [
            (67, 0.75), (67, 0.25), (69, 1), (67, 1), (72, 1), (71, 2),
            (67, 0.75), (67, 0.25), (69, 1), (67, 1), (74, 1), (72, 2),
        ],
    },
    "bee": {
        "lyrics": "嗡嗡嗡，嗡嗡嗡，大家一起勤做工",
        "tempo": 120,
        "syllables": list("嗡嗡嗡嗡嗡嗡嗡大家一起勤做工"),
        "notes": [
            (67, 1), (64, 1), (67, 1), (64, 1), (69, 1), (69, 1), (67, 2),
            (65, 1), (62, 1), (65, 1), (62, 1), (67, 1), (67, 1), (64, 2),
        ],
    },
}


def midi_to_hz(midi):
    return 440.0 * (2.0 ** ((midi - 69) / 12.0))


VOICE_DEFAULT = "zh-CN-XiaoyiNeural"
VOICE_BASE_HZ = 220.0


def _trim_silence(a, threshold=0.012):
    import numpy as np

    idx = np.where(np.abs(a) > threshold)[0]
    if idx.size == 0:
        return a
    start = max(0, int(idx[0]) - int(0.02 * SR))
    end = min(len(a), int(idx[-1]) + int(0.04 * SR))
    return a[start:end]


def _edge_song_clip(syllables, voice):
    """One natural Edge utterance for the whole lyric, plus per-syllable timing."""
    import asyncio

    import edge_tts
    import miniaudio
    import numpy as np

    text = "，".join(syllables)

    async def run():
        communicate = edge_tts.Communicate(text, voice, boundary="WordBoundary")
        buf = bytearray()
        bounds = []
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                buf.extend(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                offset = float(chunk.get("offset") or 0) / 1e7
                duration = float(chunk.get("duration") or 0) / 1e7
                bounds.append((offset, offset + duration))
        return bytes(buf), bounds

    data, bounds = asyncio.run(run())
    decoded = miniaudio.decode(
        data,
        output_format=miniaudio.SampleFormat.SIGNED16,
        nchannels=1,
        sample_rate=SR,
    )
    samples = np.frombuffer(bytes(decoded.samples), dtype=np.int16).astype(np.float64) / 32768.0
    return samples, bounds


def render_voice_song(song_id, voice=VOICE_DEFAULT):
    """Sing the lyrics as ONE natural TTS utterance, retuned to the melody.

    The whole lyric is synthesized in a single Edge request (natural
    coarticulation, not chopped per syllable). pyworld separates the voice
    into f0 / spectral envelope / aperiodicity; each syllable span is
    time-warped onto its note slot and only f0 is replaced by the note pitch,
    keeping the voice's original formants.
    """
    import numpy as np
    import pyworld

    song = SONGS[song_id]
    syllables = song["syllables"]
    notes = song["notes"]
    beat = 60.0 / song["tempo"]
    total = sum(beats for _, beats in notes) * beat + 0.45

    samples, bounds = _edge_song_clip(syllables, voice)
    if not len(samples):
        return b""
    duration = len(samples) / float(SR)
    if len(bounds) != len(syllables):
        step = duration / max(1, len(syllables))
        bounds = [(i * step, (i + 1) * step) for i in range(len(syllables))]

    frame_period = 5.0
    fps = 1000.0 / frame_period
    y = samples.astype(np.float64)
    f0, timestamps = pyworld.harvest(y, SR, f0_floor=65.0, f0_ceil=800.0, frame_period=frame_period)
    sp = pyworld.cheaptrick(y, f0, timestamps, SR)
    ap = pyworld.d4c(y, f0, timestamps, SR)

    n_frames = int(round(total * fps)) + 1
    f0_out = np.zeros(n_frames, dtype=np.float64)
    # pyworld 在 sp=0 的帧会产生 NaN（log(0)），静音帧给一个极小非零谱。
    sp_out = np.full((n_frames, sp.shape[1]), 1e-16, dtype=np.float64)
    ap_out = np.ones((n_frames, ap.shape[1]), dtype=np.float64)

    position = 0.0
    for (midi, beats), (src_a, src_b) in zip(notes, bounds):
        note_dur = beats * beat
        a = int(round(position * fps))
        b = min(n_frames, int(round((position + note_dur) * fps)))
        src_a = max(0.0, min(duration, src_a))
        src_b = max(src_a + 0.02, min(duration, src_b))
        hz = midi_to_hz(midi)
        for f in range(a, b):
            t = f / fps
            ratio = (t - position) / max(note_dur, 1e-6)
            st = src_a + ratio * (src_b - src_a)
            sf = max(0, min(len(f0) - 1, int(round(st * fps))))
            sp_out[f] = sp[sf]
            ap_out[f] = ap[sf]
            if f0[sf] > 0:
                vib = 1.0 + 0.004 * math.sin(2.0 * math.pi * 5.2 * t)
                f0_out[f] = hz * vib
        position += note_dur

    out = pyworld.synthesize(f0_out, sp_out, ap_out, SR, frame_period).astype(np.float32)
    fade = min(len(out) // 4, int(0.04 * SR))
    if fade > 0:
        out[:fade] *= np.linspace(0.0, 1.0, fade)
        out[-fade:] *= np.linspace(1.0, 0.0, fade)
    peak = max(1e-6, float(np.abs(out).max()))
    out = out * (0.85 / peak)
    out = np.nan_to_num(out, nan=0.0, posinf=0.0, neginf=0.0)
    return (np.clip(out, -1.0, 1.0) * 32767).astype(np.int16).tobytes()


def _local_voice_ref(voice):
    """Return (ref, prompt) for a local:* clone voice, or (None, None) for built-in ssx."""
    vid = voice[6:] if voice.startswith("local:") else voice
    if vid in ("", "ssx"):
        return None, None
    path = os.path.join(os.path.expanduser("~"), ".dsh", "dsh-screen-pet", "voices.json")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, list):
            for item in data:
                if str(item.get("id")) == vid:
                    return item.get("ref") or None, item.get("prompt") or ""
    except Exception:
        pass
    return None, None


def _local_syllable_clips(syllables, voice, base):
    """Synthesize one clip per unique syllable with the local GPT-SoVITS worker."""
    import queue
    import subprocess
    import threading

    worker = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tts_local.py")
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.Popen(
        [sys.executable, "-u", worker],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    q = queue.Queue()

    def pump_out():
        for raw in iter(proc.stdout.readline, b""):
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith("{"):
                try:
                    q.put(json.loads(line))
                except Exception:
                    pass

    def pump_err():
        for _ in iter(proc.stderr.readline, b""):
            pass

    threading.Thread(target=pump_out, daemon=True).start()
    threading.Thread(target=pump_err, daemon=True).start()

    def wait_for(pred, timeout):
        deadline = time.time() + timeout
        while True:
            left = deadline - time.time()
            if left <= 0:
                return None
            try:
                item = q.get(timeout=left)
            except queue.Empty:
                return None
            if pred(item):
                return item

    try:
        ready = wait_for(lambda item: item.get("ready") is True, 150)
        if not ready:
            raise RuntimeError("local tts worker did not become ready")
        ref, prompt = _local_voice_ref(voice)
        request = {
            "id": "sing",
            "text": "，".join(syllables),
            "split": "cut5",
            "segments": True,
            "parallel": True,
            "batch": len(syllables),
            "out": base + ".concat.wav",
            "speed": 1.0,
            "temp": 0.7,
        }
        if ref:
            request["ref"] = ref
            request["prompt"] = prompt or ""
        proc.stdin.write((json.dumps(request, ensure_ascii=False) + "\n").encode("utf-8"))
        proc.stdin.flush()
        reply = wait_for(lambda item: item.get("id") == "sing", 260)
        if not reply:
            raise RuntimeError("local tts worker timed out")
        if not reply.get("ok"):
            raise RuntimeError(str(reply.get("err") or "local tts failed"))
        files = reply.get("segmentFiles") or []
        if len(files) < len(syllables):
            raise RuntimeError("local tts returned %d clips for %d syllables" % (len(files), len(syllables)))
        return files
    finally:
        try:
            proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def _median_f0(a, sr=SR):
    import librosa
    import numpy as np

    try:
        f0, voiced, _ = librosa.pyin(
            a, fmin=70, fmax=700, sr=sr, frame_length=2048, hop_length=256
        )
        valid = f0[voiced & np.isfinite(f0)] if voiced is not None else []
        if len(valid):
            return float(np.median(valid))
    except Exception:
        pass
    try:
        alt = librosa.yin(a, fmin=70, fmax=700, sr=sr, frame_length=2048, hop_length=256)
        alt = alt[np.isfinite(alt)]
        if len(alt):
            return float(np.median(alt))
    except Exception:
        pass
    return 250.0


def render_local_song(song_id, voice):
    """Sing the melody with a local GPT-SoVITS clone voice (e.g. 孙尚香 local:ssx)."""
    import librosa
    import numpy as np
    import soundfile as sf
    import time

    song = SONGS[song_id]
    syllables = song["syllables"]
    unique = list(dict.fromkeys(syllables))
    tmp_dir = os.path.join(os.path.expanduser("~"), ".dsh", "dsh-screen-pet", "sing", "_parts")
    os.makedirs(tmp_dir, exist_ok=True)
    vtag = "".join(ch for ch in voice if ch.isalnum())[:16] or "local"
    base = os.path.join(tmp_dir, "%s-%s-%d" % (song_id, vtag, int(time.time() * 1000)))
    files = _local_syllable_clips(unique, voice, base)
    clips = []
    try:
        for path in files[: len(unique)]:
            y, sr = sf.read(path, dtype="float32")
            if y.ndim > 1:
                y = y.mean(axis=1)
            if sr != SR:
                y = librosa.resample(y, orig_sr=sr, target_sr=SR)
            y = _trim_silence(y, threshold=0.008)
            if y.size == 0:
                y = np.zeros(int(0.12 * SR), dtype=np.float32)
            clips.append({"y": y, "hz": _median_f0(y)})
    finally:
        for path in files:
            try:
                os.remove(path)
            except Exception:
                pass
        for suffix in (".concat.wav",):
            try:
                os.remove(base + suffix)
            except Exception:
                pass

    beat = 60.0 / song["tempo"]
    total = sum(beats for _, beats in song["notes"]) * beat + 0.8
    out = np.zeros(int(total * SR), dtype=np.float32)
    position = 0.0
    shifted_cache = {}
    for (midi, beats), syllable in zip(song["notes"], syllables):
        note_dur = beats * beat
        slot = int(note_dur * SR)
        idx = unique.index(syllable)
        src = clips[idx]
        target_hz = midi_to_hz(midi)
        n_steps = 12.0 * math.log2(target_hz / max(50.0, src["hz"]))
        n_steps = max(-24.0, min(24.0, n_steps))
        key = (idx, round(n_steps, 2))
        seg = shifted_cache.get(key)
        if seg is None:
            if abs(n_steps) > 0.05:
                seg = librosa.effects.pitch_shift(src["y"], sr=SR, n_steps=n_steps)
            else:
                seg = src["y"].copy()
            shifted_cache[key] = seg
        else:
            seg = seg.copy()
        if len(seg) > slot:
            seg = seg[:slot]
        fade_in = min(len(seg), int(0.008 * SR))
        if fade_in > 0:
            seg[:fade_in] *= np.linspace(0.0, 1.0, fade_in, dtype=np.float32)
        fade = min(len(seg), int(0.03 * SR))
        if fade > 0:
            seg[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
        start = int(position * SR)
        end = min(len(out), start + len(seg))
        if end > start:
            out[start:end] += seg[: end - start]
        position += note_dur
    peak = max(1e-6, float(np.abs(out).max()))
    out = out * (0.85 / peak)
    return (np.clip(out, -1.0, 1.0) * 32767).astype(np.int16).tobytes()


def adsr(n, sr, attack=0.03, release=0.12):
    out = [1.0] * n
    a = max(1, int(attack * sr))
    r = max(1, int(release * sr))
    for i in range(min(a, n)):
        out[i] = i / a
    for i in range(min(r, n)):
        out[n - 1 - i] = min(out[n - 1 - i], i / r)
    return out


def render_song(song_id):
    song = SONGS[song_id]
    beat = 60.0 / song["tempo"]
    samples = []
    prev_hz = midi_to_hz(song["notes"][0][0])
    for midi, beats in song["notes"]:
        dur = beats * beat
        n = int(dur * SR)
        hz = midi_to_hz(midi)
        env = adsr(n, SR)
        phase = 0.0
        two_pi = 2.0 * math.pi
        for i in range(n):
            t = i / SR
            # glide from the previous note (portamento) plus slow vibrato
            bend = 1.0 + 0.018 * math.exp(-t * 18.0) * (prev_hz / hz - 1.0)
            vib = 1.0 + 0.006 * math.sin(two_pi * 5.2 * t)
            f = hz * bend * vib
            # Integrate instantaneous frequency. The old phase = 2*pi*f*t made
            # the vibrato deviation grow with t (long notes wobbled by ~20%);
            # integrating keeps it a steady +-0.6%.
            phase += two_pi * f / SR
            # harmonic stack: vowel-ish, brighter on the first formant
            value = (
                math.sin(phase) * 0.62
                + math.sin(2 * phase) * 0.22
                + math.sin(3 * phase) * 0.10
                + math.sin(4 * phase) * 0.05
                + math.sin(5 * phase) * 0.025
            )
            samples.append(value * env[i] * 0.55)
        prev_hz = hz

    # little tail so the last note does not click
    samples.extend([0.0] * int(0.15 * SR))
    peak = max(1e-6, max(abs(s) for s in samples))
    gain = 0.85 / peak
    frames = b"".join(
        struct.pack("<h", int(max(-1.0, min(1.0, s * gain)) * 32767)) for s in samples
    )
    return frames


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--song", default="twinkle")
    parser.add_argument("--out", default="")
    parser.add_argument("--mode", default="hum", choices=["hum", "voice"])
    parser.add_argument("--voice", default=VOICE_DEFAULT)
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args()
    if args.list:
        for key, song in SONGS.items():
            print(json.dumps({"id": key, "lyrics": song["lyrics"]}, ensure_ascii=False))
        return 0
    if args.song not in SONGS:
        print("unknown song: " + args.song, file=sys.stderr)
        return 1
    suffix = "-voice" if args.mode == "voice" else ""
    out = args.out or os.path.join(
        os.path.expanduser("~"), ".dsh", "dsh-screen-pet", "sing", args.song + suffix + ".wav"
    )
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if args.mode == "voice":
        if args.voice.startswith("local:"):
            frames = render_local_song(args.song, args.voice)
        else:
            frames = render_voice_song(args.song, args.voice)
    else:
        frames = render_song(args.song)
    with wave.open(out, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(frames)
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
