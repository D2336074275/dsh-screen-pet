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


def _synth_syllable(text, pitch_hz, voice):
    """One lyric syllable, pitched by an offset in Hz (edge-tts prosody)."""
    import asyncio

    import edge_tts
    import miniaudio
    import numpy as np

    async def run():
        communicate = edge_tts.Communicate(text, voice, pitch=f"{pitch_hz:+.0f}Hz")
        buf = bytearray()
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                buf.extend(chunk["data"])
        return bytes(buf)

    data = asyncio.run(run())
    decoded = miniaudio.decode(
        data,
        output_format=miniaudio.SampleFormat.SIGNED16,
        nchannels=1,
        sample_rate=SR,
    )
    samples = np.frombuffer(bytes(decoded.samples), dtype=np.int16).astype(np.float32) / 32768.0
    return _trim_silence(samples)


def render_voice_song(song_id, voice=VOICE_DEFAULT):
    """Sing the lyrics: one TTS syllable per note, pitched to the melody.

    Syllables are cut to their note slot instead of being time-stretched, so the
    rhythm stays right and the voice keeps its natural formants.
    """
    import numpy as np

    song = SONGS[song_id]
    beat = 60.0 / song["tempo"]
    total = sum(beats for _, beats in song["notes"]) * beat + 0.8
    out = np.zeros(int(total * SR), dtype=np.float32)
    position = 0.0
    for (midi, beats), syllable in zip(song["notes"], song["syllables"]):
        note_dur = beats * beat
        slot = int(note_dur * SR)
        seg = _synth_syllable(syllable, midi_to_hz(midi) - VOICE_BASE_HZ, voice)
        if len(seg) > slot:
            seg = seg[:slot]
        fade = min(len(seg), int(0.03 * SR))
        if fade > 0:
            seg = seg.copy()
            seg[-fade:] *= np.linspace(1.0, 0.0, fade)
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
