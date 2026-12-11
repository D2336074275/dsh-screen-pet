"""Prepare a user-uploaded clip as a GPT-SoVITS reference voice.

Usage: python voice_prep.py <source-audio> <out-wav>

Checks duration (<= 2 min), picks the most energetic 8 s window, normalises
gain, resamples to 32 kHz mono 16-bit and transcribes the clip with the
bundled Vosk model so the reference prompt text matches the audio.

Prints exactly one JSON line:
  {"ok": true, "duration": 43.2, "clip": 8.0, "text": "..."}
  {"ok": false, "err": "too long", "duration": 180.4}
"""

import json
import os
import sys
import wave

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

MAX_SECONDS = 120.0
CLIP_SECONDS = 8.0
OUT_RATE = 32000
VOSK_MODEL = os.path.join(
    os.path.expanduser("~"), ".dsh", "dsh-screen-pet", "vosk-model-small-cn-0.22"
)


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False))


def main():
    if len(sys.argv) < 3:
        emit({"ok": False, "err": "missing arguments"})
        return
    src, dst = sys.argv[1], sys.argv[2]

    try:
        data, rate = sf.read(src, always_2d=True)
    except Exception as exc:  # noqa: BLE001
        emit({"ok": False, "err": "decode: %s" % exc})
        return
    if data.size == 0:
        emit({"ok": False, "err": "empty audio"})
        return

    mono = data.mean(axis=1).astype(np.float32)
    duration = len(mono) / float(rate)
    if duration > MAX_SECONDS:
        emit({"ok": False, "err": "too long", "duration": round(duration, 2)})
        return

    win = min(len(mono), int(CLIP_SECONDS * rate))
    if len(mono) > win:
        energy = np.convolve(
            mono.astype(np.float64) ** 2, np.ones(win, dtype=np.float64), mode="valid"
        )
        step = max(1, len(energy) // 2000)
        start = int(np.argmax(energy[::step])) * step
        clip = mono[start:start + win]
    else:
        clip = mono

    peak = float(np.max(np.abs(clip))) or 1.0
    clip = (clip / peak * 0.9).astype(np.float32)
    out = resample_poly(clip, OUT_RATE, rate) if rate != OUT_RATE else clip
    os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
    sf.write(dst, np.round(out * 32767.0).astype(np.int16), OUT_RATE)

    text = ""
    try:
        import vosk  # ty: ignore[import-not-found]

        pcm = resample_poly(clip, 16000, OUT_RATE) if OUT_RATE != 16000 else clip
        tmp = dst + ".asr.wav"
        sf.write(tmp, np.round(pcm * 32767.0).astype(np.int16), 16000)
        with wave.open(tmp, "rb") as wf:
            rec = vosk.KaldiRecognizer(vosk.Model(VOSK_MODEL), 16000)
            while True:
                chunk = wf.readframes(4000)
                if not chunk:
                    break
                rec.AcceptWaveform(chunk)
            text = str(json.loads(rec.FinalResult()).get("text", "")).strip()
        try:
            os.remove(tmp)
        except OSError:
            pass
    except Exception:  # noqa: BLE001
        text = ""

    emit(
        {
            "ok": True,
            "duration": round(duration, 2),
            "clip": round(len(clip) / float(rate), 2),
            "text": text,
        }
    )


if __name__ == "__main__":
    main()
