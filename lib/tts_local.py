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
    from TTS_infer_pack import TextPreprocessor as text_preprocessor_module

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
                "batch_size": max(1, int(req.get("batch") or 1)),
                "seed": int(req.get("seed") or -1),
                "top_k": int(req.get("topk") or cfg["topk"]),
                "temperature": float(req.get("temp") or cfg["temp"]),
            }
            parts = []
            segments = []
            captured = {}
            want_segments = bool(req.get("segments"))
            original_merge = text_preprocessor_module.merge_short_text_in_array
            original_post = tts.audio_postprocess
            if want_segments:
                # Keep one chunk per punctuation-separated piece so callers can
                # align synthesized syllables with melody notes. Normal speech
                # requests never enable this.
                text_preprocessor_module.merge_short_text_in_array = lambda texts, threshold=5: texts

                def capturing_post(
                    audio,
                    sr_,
                    batch_index_list=None,
                    speed_factor=1.0,
                    split_bucket=True,
                    fragment_interval=0.3,
                    super_sampling=False,
                ):
                    try:
                        if split_bucket and batch_index_list:
                            total = sum(len(x) for x in batch_index_list)
                            ordered = [None] * total
                            for bi, idxs in enumerate(batch_index_list):
                                for bj, idx in enumerate(idxs):
                                    ordered[idx] = audio[bi][bj]
                            frags = ordered
                        else:
                            frags = [t for batch in audio for t in batch]
                        captured["sr"] = int(sr_)
                        captured["frags"] = [f.detach().float().cpu().numpy() for f in frags]
                    except Exception as exc:  # keep normal output even if capture fails
                        sys.stderr.write("segment capture failed: %r\n" % (exc,))
                    return original_post(
                        audio,
                        sr_,
                        batch_index_list,
                        speed_factor,
                        split_bucket,
                        fragment_interval,
                        super_sampling,
                    )

                tts.audio_postprocess = capturing_post
            sr = 32000
            try:
                for chunk_sr, audio in tts.run(run):
                    sr = chunk_sr
                    chunk = np.asarray(audio, dtype=np.int16)
                    parts.append(chunk)
                    segments.append(round(len(chunk) / float(chunk_sr), 3))
            finally:
                if want_segments:
                    text_preprocessor_module.merge_short_text_in_array = original_merge
                    tts.audio_postprocess = original_post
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
            segment_files = []
            segment_durs = []
            if want_segments and captured.get("frags"):
                frags = captured["frags"]
                seg_sr = captured.get("sr") or sr
                gpeak = max((float(np.max(np.abs(frag))) for frag in frags if frag.size), default=0.0)
                gain = (0.62 / gpeak) if gpeak > 0.62 else 1.0
                stem = os.path.splitext(out)[0]
                for i, frag in enumerate(frags):
                    clip = np.clip(frag * gain, -1.0, 1.0).astype(np.float32)
                    fade = min(int(0.008 * seg_sr), clip.size // 2)
                    if fade > 0:
                        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
                        clip[:fade] *= ramp
                        clip[-fade:] *= ramp[::-1]
                    path = "%s_seg%02d.wav" % (stem, i)
                    sf.write(path, np.round(clip * 32767.0).astype(np.int16), seg_sr)
                    segment_files.append(path)
                    segment_durs.append(round(len(frag) / float(seg_sr), 3))
            emit(
                {
                    "id": rid,
                    "ok": True,
                    "out": out,
                    "dur": round(len(data) / float(sr), 3),
                    "ms": int((time.time() - started) * 1000),
                    "segments": segment_durs if want_segments else None,
                    "segmentFiles": segment_files if want_segments else None,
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
