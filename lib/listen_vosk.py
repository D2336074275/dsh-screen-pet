"""Hybrid offline Chinese listener for dsh-screen-pet.

- Vosk small model: always-on wake-word detection (fast, low latency).
- faster-whisper (large-v3-turbo on GPU, small on CPU): transcribes the command
  after a wake word. GPU needs the nvidia cublas/cudnn wheels, which are added
  to the DLL search path below.

Output lines (UTF-8):
    LISTEN_READY
    WAKE\t<wake text>
    HEARD\t<free text>        (Vosk free recognizer, best effort)
    CMD\t<command text>       (faster-whisper, post-wake)
    LISTEN_ERR <message>
"""
import argparse
import collections
import gc
import json
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
import wave

import numpy as np

FRAME_RATE = 16000
BLOCK = 4000  # 250 ms
MAX_CAPTURE_SEC = 8.0
SILENCE_STOP_SEC = 0.8
SPEECH_RMS = 420
ASR_PROMPT = (
    "小鱼，大肥鱼。打开腾讯视频、打开酷狗音乐、打开网易云音乐、打开微信、打开浏览器、"
    "打开 QQ、播放、暂停、下一首、上一首、切歌、放音乐、调皮模式、关闭调皮模式。"
)

# Launchers stay running in the background, so they only count when focused.
LAUNCHER_EXES = {
    "steam.exe",
    "wegame.exe",
    "epicgameslauncher.exe",
    "ealauncher.exe",
    "ubisoftconnect.exe",
    "battle.net.exe",
}
# Names shared by non-game tools; never treat them as "a game is in use".
GENERIC_GAME_EXES = {
    "launcher.exe",
    "gameviewer.exe",
    "androwslauncher.exe",
    "goper.exe",
    "sunshine.exe",
}
# Steam/WeGame/etc. install games below these folders; their entries in apps.json
# are directories, not executables, so match the focused path instead.
GAME_PATH_MARKERS = (
    "\\steamapps\\",
    "\\wegameapps\\",
    "\\fevergames\\",
    "\\epic games\\",
    "\\xboxgames\\",
    "\\games\\",
)


def enable_cuda_libs():
    roots = [
        os.path.join(sys.prefix, "Lib", "site-packages", "nvidia"),
        os.path.join(sys.prefix, "lib", "python3", "site-packages", "nvidia"),
    ]
    for root in roots:
        for sub in ("cublas", "cudnn", "cuda_nvrtc"):
            dll_dir = os.path.join(root, sub, "bin")
            if os.path.isdir(dll_dir):
                try:
                    os.add_dll_directory(dll_dir)
                except Exception:
                    pass
                os.environ["PATH"] = dll_dir + os.pathsep + os.environ.get("PATH", "")


def gpu_free_mib():
    """Free VRAM in MiB, or None when nvidia-smi is unavailable."""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        total, used = [int(part) for part in out.stdout.strip().splitlines()[0].split(",")]
        return total - used
    except Exception:
        return None


def foreground_exe_name():
    """Full lowercased path of the process owning the foreground window."""
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return ""
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        handle = kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            size = wintypes.DWORD(1024)
            buf = ctypes.create_unicode_buffer(1024)
            if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return buf.value.lower()
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return ""
    return ""


def _utf8_stdout():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def log(line):
    sys.stdout.write(str(line) + "\n")
    sys.stdout.flush()


def home_dir():
    return os.path.join(os.path.expanduser("~"), ".dsh", "dsh-screen-pet")


def model_dir():
    env = os.environ.get("DSH_PET_VOSK_MODEL")
    if env:
        return env
    return os.path.join(home_dir(), "vosk-model-small-cn-0.22")


def fw_model_dir():
    env = os.environ.get("DSH_PET_FW_MODEL")
    if env:
        return env
    turbo = os.path.join(home_dir(), "fw-model-turbo")
    if os.path.isdir(turbo):
        return turbo
    return os.path.join(home_dir(), "fw-model-small")


def build_grammar():
    return ["大肥鱼", "大肥鱼儿", "大飞鱼", "大菲鱼", "大黄鱼", "大肥腴", "大肥余", "大飞于", "大费鱼", "肥鱼", "小鱼", "小鱼儿", "小余", "小玉", "小雨", "小宇"]


# Vosk with a tiny grammar always maps nearby speech to *some* phrase, so the
# bare wake detection fires on game/music audio. Every candidate is confirmed
# with whisper before the pet reacts; the pet's own "小鱼收到" is rejected too.
WAKE_WORDS = re.compile(r"(大肥鱼|大飞鱼|大菲鱼|大黄鱼|大肥腴|大肥余|大飞于|大费鱼|肥鱼|小鱼|小余|小玉|小雨|小宇)")
SELF_ACK = re.compile(r"^(小鱼收到|收到|没听清|没听清再说一遍)")


def clean(text):
    return "".join(str(text or "").split())


def load_app_vocab():
    """App names from the scan cache; used to repair homophone mistakes."""
    path = os.path.join(home_dir(), "apps.json")
    names = set()
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            data = json.load(handle)
        for app in data.get("apps", []):
            name = str(app.get("name", "")).strip()
            if 2 <= len(name) <= 12:
                names.add(name)
    except Exception:
        return []
    return sorted(names, key=len, reverse=True)


def _pinyin_of_char(char):
    try:
        from pypinyin import lazy_pinyin

        return lazy_pinyin(char)[0].lower()
    except Exception:
        return char.lower()


def fix_app_names(text, vocab, cache={}):
    """Replace homophone renderings of app names ("腾讯是贫" -> "腾讯视频")."""
    if not text or not vocab:
        return text
    try:
        chars = list(text)
        py = []
        for ch in chars:
            key = cache.get(ch)
            if key is None:
                key = _pinyin_of_char(ch)
                cache[ch] = key
            py.append(key)
        for name in vocab:
            nchars = list(name)
            if len(nchars) < 2:
                continue
            npy = []
            for ch in nchars:
                key = cache.get(ch)
                if key is None:
                    key = _pinyin_of_char(ch)
                    cache[ch] = key
                npy.append(key)
            size = len(npy)
            for start in range(0, len(chars) - size + 1):
                if py[start:start + size] == npy and "".join(chars[start:start + size]) != name:
                    chars[start:start + size] = nchars
                    py[start:start + size] = npy
                    break
        return "".join(chars)
    except Exception:
        return text



def rms(data):
    try:
        import numpy as np

        arr = np.frombuffer(data, dtype="int16").astype("float32")
        if arr.size == 0:
            return 0.0
        return float((arr * arr).mean() ** 0.5)
    except Exception:
        return 0.0


def write_wav(path, frames):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(FRAME_RATE)
        wf.writeframes(b"".join(frames))


class WhisperCommand:
    """faster-whisper wrapper that gives VRAM back while a game is running.

    - int8 on GPU by default: ~1.2 GB VRAM instead of ~2 GB for fp16.
    - a watcher thread releases the model when a game takes the foreground or
      free VRAM drops below the threshold, and reloads it once it is safe.
    """

    def __init__(self, model_path):
        self.model = None
        self.error = ""
        self.device = "cpu"
        self.model_path = model_path
        self.vocab = load_app_vocab()
        self.py_cache = {}
        self.compute_type = ""
        self.lock = threading.Lock()
        self.game_exes = self._game_exes()
        self.release_reason = ""
        try:
            from faster_whisper import WhisperModel  # noqa: F401

            enable_cuda_libs()
            self._load()
            if self.model is None:
                return
            threading.Thread(target=self._watch, name="asr-vram-watch", daemon=True).start()
        except Exception as error:  # noqa: BLE001
            self.error = str(error)

    # --- loading -----------------------------------------------------------
    def _load(self):
        from faster_whisper import WhisperModel

        last = ""
        for device, compute_type in (("cuda", "int8_float16"), ("cuda", "float16"), ("cpu", "int8")):
            try:
                kwargs = {"device": device, "compute_type": compute_type}
                if device == "cpu":
                    kwargs["cpu_threads"] = 8
                model = WhisperModel(self.model_path, **kwargs)
                # First GPU call compiles kernels (~5-7 s); warm up so the user's
                # first real command does not pay for it.
                try:
                    warm = np.zeros(FRAME_RATE, dtype=np.float32)
                    list(model.transcribe(warm, language="zh", beam_size=1, vad_filter=False)[0])
                except Exception:  # noqa: BLE001
                    pass
                with self.lock:
                    self.model = model
                    self.device = device
                    self.compute_type = compute_type
                log(f"LISTEN_ASR {device}/{compute_type}")
                return
            except Exception as error:  # noqa: BLE001
                last = f"{device}/{compute_type}: {error}"
        self.error = last or "no usable device"
        log("LISTEN_ERR whisper load: " + self.error)

    def _unload(self, reason):
        with self.lock:
            if self.model is None:
                return
            self.model = None
        gc.collect()
        self.release_reason = reason
        log("ASR_RELEASED " + reason)

    def _reload(self):
        if not self.release_reason:
            return
        self._load()
        if self.model is not None:
            self.release_reason = ""
            log("ASR_RESTORED " + str(gpu_free_mib()))

    # --- VRAM / game watching ---------------------------------------------
    def _game_exes(self):
        names = set()
        path = os.path.join(home_dir(), "apps.json")
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as handle:
                data = json.load(handle)
            for app in data.get("apps", []):
                if app.get("category") != "game":
                    continue
                exe = os.path.basename(str(app.get("path", "")).strip().strip('"')).lower()
                if not exe.endswith(".exe"):
                    continue
                if exe in LAUNCHER_EXES or exe in GENERIC_GAME_EXES:
                    continue
                names.add(exe)
        except Exception:
            pass
        return names

    def _foreground_is_game(self):
        try:
            path = foreground_exe_name()
            if not path:
                return False
            if os.path.basename(path) in self.game_exes:
                return True
            return any(marker in path for marker in GAME_PATH_MARKERS)
        except Exception:
            return False

    def _watch(self):
        release_below = int(os.environ.get("DSH_PET_ASR_VRAM_FREE_MIB", "600"))
        restore_above = release_below + 900
        released_at = 0.0
        while True:
            time.sleep(12)
            try:
                free = gpu_free_mib()
                if self.model is not None:
                    if self._foreground_is_game():
                        self._unload("game in foreground (free " + str(free) + " MiB)")
                        released_at = time.time()
                    elif free is not None and free < release_below:
                        self._unload("low vram (free " + str(free) + " MiB)")
                        released_at = time.time()
                elif self.release_reason:
                    # Hysteresis: only come back once the pressure is really gone
                    # (a game may keep VRAM pegged for a while), and never while
                    # a game window is focused.
                    if time.time() - released_at < 60:
                        continue
                    if self._foreground_is_game():
                        continue
                    if free is None or free >= restore_above:
                        self._reload()
            except Exception as error:  # noqa: BLE001
                log("LISTEN_ERR watcher: " + str(error))

    # --- inference ---------------------------------------------------------
    def transcribe(self, frames):
        if not frames:
            return ""
        if self.model is None:
            if self.release_reason:
                return ""
            self._load()
        if self.model is None:
            return ""
        try:
            audio = np.frombuffer(b"".join(frames), dtype=np.int16).astype(np.float32) / 32768.0
            with self.lock:
                segments, _ = self.model.transcribe(
                    audio,
                    language="zh",
                    beam_size=5,
                    best_of=5,
                    vad_filter=True,
                    vad_parameters={"min_silence_duration_ms": 300, "speech_pad_ms": 200},
                    condition_on_previous_text=False,
                    without_timestamps=True,
                    initial_prompt=ASR_PROMPT,
                )
                text = "".join(seg.text for seg in segments)
            return fix_app_names(clean(text), self.vocab, self.py_cache)
        except Exception as error:  # noqa: BLE001
            log("LISTEN_ERR whisper: " + str(error))
            return ""


def run_mic(vosk_path, fw_path):
    import sounddevice as sd
    import vosk

    model = vosk.Model(vosk_path)
    rec = vosk.KaldiRecognizer(model, FRAME_RATE)
    wake = vosk.KaldiRecognizer(model, FRAME_RATE, json.dumps(build_grammar(), ensure_ascii=False))
    whisper = WhisperCommand(fw_path) if os.path.isdir(fw_path) else None
    if whisper and whisper.error:
        log("LISTEN_ERR whisper load: " + whisper.error)
        whisper = None
    log("LISTEN_ASR " + (whisper.device if whisper else "none"))

    audio = queue.Queue()
    recent = collections.deque(maxlen=60)  # ~15 s of raw frames

    def callback(indata, frames, time_info, status):
        audio.put(bytes(indata))

    capturing = False
    capture = []
    capture_started = 0.0
    speech_seen = False
    silence_since = 0.0

    def finish_capture():
        nonlocal capturing, capture, speech_seen, silence_since
        frames = capture
        capturing = False
        capture = []
        speech_seen = False
        silence_since = 0.0
        if whisper and frames:
            text = whisper.transcribe(frames)
            if text:
                log("CMD\t" + text)
        return frames

    with sd.RawInputStream(samplerate=FRAME_RATE, channels=1, dtype="int16", blocksize=BLOCK, callback=callback):
        log("LISTEN_READY")
        while True:
            data = audio.get()
            recent.append(data)
            if not vosk_path:
                continue
            if capturing:
                capture.append(data)
                level = rms(data)
                now = time.time()
                if level >= SPEECH_RMS:
                    speech_seen = True
                    silence_since = 0.0
                elif speech_seen:
                    if silence_since <= 0:
                        silence_since = now
                    elif now - silence_since >= SILENCE_STOP_SEC:
                        finish_capture()
                        continue
                if now - capture_started >= MAX_CAPTURE_SEC:
                    finish_capture()
                    continue
            if wake.AcceptWaveform(data):
                wake_text = clean(json.loads(wake.Result()).get("text"))
                if wake_text and wake_text != "[unk]":
                    accepted = True
                    if whisper and not capturing:
                        window = b"".join(list(recent)[-max(1, int(2.4 * FRAME_RATE / BLOCK)):])
                        spoken = whisper.transcribe([window]) if window else ""
                        accepted = bool(WAKE_WORDS.search(spoken or "")) and not SELF_ACK.search((spoken or "").strip())
                        log("WAKE_CHECK\t%s\t%s\t%s" % (wake_text, spoken or "-", "ok" if accepted else "drop"))
                    if not accepted:
                        continue
                    log("WAKE\t" + wake_text)
                    if whisper and not capturing:
                        capturing = True
                        capture = list(recent)[-int(3.0 * FRAME_RATE / BLOCK):]
                        capture_started = time.time()
                        speech_seen = True  # wake word itself counts as speech
                        silence_since = 0.0
            if rec.AcceptWaveform(data):
                text = clean(json.loads(rec.Result()).get("text"))
                if text and text != "[unk]":
                    log("HEARD\t" + text)


def run_wav(path, vosk_path, fw_path):
    import vosk

    model = vosk.Model(vosk_path)
    wf = wave.open(path, "rb")
    rate = wf.getframerate()
    rec = vosk.KaldiRecognizer(model, rate)
    wake = vosk.KaldiRecognizer(model, rate, json.dumps(build_grammar(), ensure_ascii=False))
    frames = []
    while True:
        data = wf.readframes(BLOCK)
        if not data:
            break
        frames.append(data)
        if wake.AcceptWaveform(data):
            text = clean(json.loads(wake.Result()).get("text"))
            if text and text != "[unk]":
                log("WAKE\t" + text)
        if rec.AcceptWaveform(data):
            text = clean(json.loads(rec.Result()).get("text"))
            if text:
                log("HEARD\t" + text)
    wf.close()
    if frames:
        raw = b"".join(frames)
        if rate != 16000:
            audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            n = max(1, int(len(audio) * 16000 / rate))
            audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio)
            raw = (np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes()
        frames = [raw[i:i + BLOCK * 2] for i in range(0, len(raw), BLOCK * 2)]
    whisper = WhisperCommand(fw_path) if os.path.isdir(fw_path) else None
    if whisper and frames:
        text = whisper.transcribe(frames)
        if text:
            log("CMD\t" + text)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--wav", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--fw-model", default="")
    args = parser.parse_args()
    vpath = args.model or model_dir()
    fpath = args.fw_model or fw_model_dir()
    if not os.path.isdir(vpath):
        log("LISTEN_ERR model directory missing: " + vpath)
        return 1
    try:
        if args.wav:
            run_wav(args.wav, vpath, fpath)
        else:
            run_mic(vpath, fpath)
    except KeyboardInterrupt:
        return 0
    except Exception as error:  # noqa: BLE001
        log("LISTEN_ERR " + str(error))
        return 1
    return 0


if __name__ == "__main__":
    _utf8_stdout()
    sys.exit(main())
