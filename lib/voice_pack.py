#!/usr/bin/env python3
"""Voice pack zip helper for dsh-screen-pet.

Subcommands:
  export <spec.json>        build a .zip from {"out": path, "items": [{name, ref, prompt}]}
  extract <zip> <dir>       unpack a pack archive (used for import preview)
  scan <dir>                list candidate packs inside an unpacked archive

Every command prints one JSON line on stdout.
"""
import json
import os
import sys
import zipfile
import importlib.util

AUDIO_EXTS = (".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac")
NAME_FILES = ("name.txt", "\u540d\u79f0.txt")
PROMPT_FILES = ("prompt.txt", "text.txt", "\u53f0\u8bcd.txt")
TTS_LOCAL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tts_local.py")


def builtin_config():
    """Resolve the built-in 孙尚香 clone from tts_local.py defaults + local override."""
    defaults = {}
    try:
        spec = importlib.util.spec_from_file_location("dsh_pet_tts_local_defaults", TTS_LOCAL)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        defaults = dict(getattr(module, "DEFAULTS", {}) or {})
        cfg_path = getattr(module, "CFG_PATH", "")
        if cfg_path and os.path.isfile(cfg_path):
            with open(cfg_path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            if isinstance(data, dict):
                for key in defaults:
                    if key in data and data[key] not in (None, ""):
                        defaults[key] = data[key]
    except Exception as error:  # noqa: BLE001 - reported as JSON
        return {"ok": False, "error": str(error)}
    ref = str(defaults.get("ref") or "")
    return {
        "ok": True,
        "ref": ref,
        "prompt": str(defaults.get("prompt") or ""),
        "available": bool(ref and os.path.isfile(ref)),
    }


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def safe_name(name):
    cleaned = "".join(ch for ch in str(name or "") if ch not in '\\/:*?"<>|').strip()
    return cleaned or "voice"


def cmd_export(spec_path):
    with open(spec_path, "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    out = spec["out"]
    used = set()
    count = 0
    items = list(spec.get("items") or [])
    if spec.get("builtin"):
        items.append({"builtin": True})
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in items:
            if item.get("builtin"):
                info = builtin_config()
                if not info.get("ok") or not info.get("available"):
                    continue
                ref = info.get("ref") or ""
                prompt_text = info.get("prompt") or ""
                name = (item.get("name") or "\u5b59\u5c1a\u9999\uff08\u5185\u7f6e\u514b\u9686\uff09").strip()
            else:
                ref = item.get("ref") or ""
                prompt_text = item.get("prompt") or ""
                name = (item.get("name") or "").strip() or "voice"
            if not ref or not os.path.isfile(ref):
                continue
            base = safe_name(name)
            entry = base
            suffix = 2
            while entry.lower() in used:
                entry = "%s-%d" % (base, suffix)
                suffix += 1
            used.add(entry.lower())
            with open(ref, "rb") as handle:
                zf.writestr(entry + "/ref.wav", handle.read())
            prompt = prompt_text.strip()
            if prompt:
                zf.writestr(entry + "/prompt.txt", prompt.encode("utf-8"))
            zf.writestr(entry + "/name.txt", name.encode("utf-8"))
            count += 1
    emit({"ok": True, "out": out, "count": count})


def cmd_extract(zip_path, out_dir):
    with zipfile.ZipFile(zip_path) as zf:
        zf.extractall(out_dir)
    emit({"ok": True, "out": out_dir})


def read_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def cmd_scan(root):
    packs = []
    for base, _dirs, files in os.walk(root):
        audio = [fn for fn in files if fn.lower().endswith(AUDIO_EXTS)]
        if not audio:
            continue
        rel = os.path.relpath(base, root).replace("\\", "/")
        if rel == ".":
            rel = ""
        ref = None
        for fn in audio:
            if fn.lower().startswith("ref."):
                ref = fn
                break
        if ref is None:
            ref = audio[0]
        name = ""
        prompt = ""
        for fn in files:
            low = fn.lower()
            if low in NAME_FILES and not name:
                name = read_text(os.path.join(base, fn))
            if low in PROMPT_FILES and not prompt:
                prompt = read_text(os.path.join(base, fn))
        if not name:
            name = os.path.basename(base) or "voice"
        total = 0
        for fn in audio:
            try:
                total += os.path.getsize(os.path.join(base, fn))
            except OSError:
                pass
        packs.append({
            "key": rel,
            "name": name[:40],
            "prompt": prompt[:200],
            "ref": os.path.join(base, ref),
            "audio": ref,
            "bytes": total,
        })
    keys = [pack["key"] for pack in packs]

    def nested(key):
        if not key:
            return False
        return any(other and key.startswith(other + "/") for other in keys if other != key)

    packs = [pack for pack in packs if not nested(pack["key"])]
    emit({"ok": True, "packs": packs})


def main(argv):
    if len(argv) < 2:
        emit({"ok": False, "error": "missing command"})
        return 2
    command = argv[1]
    try:
        if command == "export" and len(argv) >= 3:
            cmd_export(argv[2])
            return 0
        if command == "extract" and len(argv) >= 4:
            cmd_extract(argv[2], argv[3])
            return 0
        if command == "scan" and len(argv) >= 3:
            cmd_scan(argv[2])
            return 0
        if command == "builtin":
            emit(builtin_config())
            return 0
    except Exception as error:  # noqa: BLE001 - report as JSON to the host
        emit({"ok": False, "error": str(error)})
        return 1
    emit({"ok": False, "error": "bad arguments"})
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
