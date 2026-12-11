"""Local GPT-SoVITS voice worker for the desktop pet.

Long-lived process: loads the model once, then answers JSON lines on stdin:

  {"id": 1, "text": "你好", "out": "C:/.../x.wav", "speed": 1.0, "temp": 0.8}

and replies on stdout with {"id":1,"ok":true,"dur":..,"ms":..} or
{"id":1,"ok":false,"err":".."}. Model banners go to stdout as {"ready":true,..}.
Anything else (tqdm, warnings) stays on stderr so the JSON channel stays clean.
"""

import hashlib
import json
import os
import sys
import time
import traceback

HOME = os.path.expanduser("~")
CFG_PATH = os.environ.get("LOCAL_TTS_CONFIG") or os.path.join(
    HOME, ".dsh", "dsh-screen-pet", "local_tts.json"
)

DEFAULTS = {
    "root": r"C:/Users/D2336/Documents/deepseek-harness/default-workspace/_gptsovits/GPT-SoVITS-main",
    "config": "GPT_SoVITS/configs/tts_infer_v4.yaml",
    "ref": r"C:/Users/D2336/Documents/deepseek-harness/default-workspace/_voices_test2/ref7.wav",
    "prompt": "大小姐驾到，统统闪开，送你个轰轰烈烈的退场。",
    "temp": 0.7,
    "topk": 12,
    "speed": 1.0,
    "split": "cut0",
    "parallel": False,
    "useCuda": True,
    "isHalf": True,
}


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_cfg():
    cfg = dict(DEFAULTS)
    try:
        with open(CFG_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            for key in DEFAULTS:
                if key in data and data[key] not in (None, ""):
                    cfg[key] = data[key]
    except FileNotFoundError:
        pass
    except Exception as exc:  # keep running with defaults
        sys.stderr.write("config read failed: %r\n" % (exc,))
    return cfg


def main():
    cfg = load_cfg()
    root = str(cfg["root"])
    os.chdir(root)
    sys.path.insert(0, os.path.join(root, "GPT_SoVITS"))
    sys.path.insert(0, root)

    # split_lang would otherwise try to download a 125 MB fasttext model and
    # fail in this environment; the pet only speaks Chinese.
    import split_lang.detect_lang.detector as det
    import split_lang.split.splitter as spl

    det.fast_lang_detect = lambda text, *a, **k: "zh"
    det.detect_lang_combined = lambda text, *a, **k: "zh"
    spl.detect_lang_combined = lambda text, *a, **k: "zh"

    import numpy as np
    import soundfile as sf
    import torch

    from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config

    t0 = time.time()
    tcfg = TTS_Config(str(cfg["config"]))
    want_cuda = bool(cfg.get("useCuda", True)) and torch.cuda.is_available()
    tcfg.device = "cuda" if want_cuda else "cpu"
    tcfg.is_half = bool(cfg.get("isHalf", True)) and want_cuda
    tts = TTS(tcfg)
    emit(
        {
            "ready": True,
            "device": tcfg.device,
            "cuda": torch.cuda.is_available(),
            "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "",
            "loadMs": int((time.time() - t0) * 1000),
            "ref": cfg["ref"],
        }
    )

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        rid = req.get("id")
        if req.get("ping"):
            emit({"id": rid, "ok": True, "pong": True})
            continue
        text = str(req.get("text") or "").strip()
        out = str(req.get("out") or "").strip()
        if not text or not out:
            emit({"id": rid, "ok": False, "err": "empty text or out"})
            continue
        started = time.time()
        try:
            run = {
                "text": text,
                "text_lang": "zh",
                "ref_audio_path": str(req.get("ref") or cfg["ref"]),
                "prompt_text": str(req.get("prompt") or cfg["prompt"]),
                "prompt_lang": "zh",
                "text_split_method": str(req.get("split") or cfg.get("split") or "cut5"),
                "speed_factor": float(req.get("speed") or cfg["speed"]),
                "parallel_infer": bool(req.get("parallel", cfg.get("parallel", False))),
                "seed": int(req.get("seed") or -1),
                "top_k": int(req.get("topk") or cfg["topk"]),
                "temperature": float(req.get("temp") or cfg["temp"]),
            }
            parts = []
            sr = 32000
            for chunk_sr, audio in tts.run(run):
                sr = chunk_sr
                parts.append(np.asarray(audio, dtype=np.int16))
            if not parts:
                raise RuntimeError("no audio generated")
            data = np.concatenate(parts)
            # --- headroom + edge fades: tame crackle on loud TTS peaks ---
            x = data.astype(np.float32) / 32768.0
            target = 0.62
            peak = float(np.max(np.abs(x))) if x.size else 0.0
            if peak > target:
                x = x * (target / peak)
            x = np.clip(x, -1.0, 1.0)
            fade = min(int(0.008 * sr), x.size // 2)
            if fade > 0:
                ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
                x[:fade] *= ramp
                x[-fade:] *= ramp[::-1]
            data = np.round(x * 32767.0).astype(np.int16)
            os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
            sf.write(out, data, sr)
            emit(
                {
                    "id": rid,
                    "ok": True,
                    "out": out,
                    "dur": round(len(data) / float(sr), 3),
                    "ms": int((time.time() - started) * 1000),
                }
            )
        except Exception as exc:
            sys.stderr.write(traceback.format_exc())
            emit({"id": rid, "ok": False, "err": "%s: %s" % (type(exc).__name__, exc)})


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(traceback.format_exc())
        emit({"ready": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        sys.exit(1)
