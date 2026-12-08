"""hark's local Cohere Transcribe worker: loads the model once, then transcribes clips.

Run by src/engines/local.js as `python cohere_worker.py <model>`, with mlx-audio installed.
stdin and stdout carry one JSON object per line:

  out {"type":"downloading","percent":n}     first run only: fetching the model
  out {"type":"loading"}
  out {"type":"ready","loadMs":n}
  in  {"id":n,"language":"zh","pcm":"<base64 16 kHz mono s16le>"}
  out {"id":n,"text":"...","ms":n}           or {"id":n,"error":"..."}

Anything else mlx-audio prints goes to stderr, so stdout stays parseable.
"""
import base64
import json
import os
import sys
import threading
import time

OUT = sys.stdout
sys.stdout = sys.stderr  # libraries' prints must not corrupt the protocol
LOCK = threading.Lock()


def send(obj):
    with LOCK:
        OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
        OUT.flush()


def fetch(repo):
    """The model's local folder, downloading it first if this Mac doesn't have it yet."""
    if os.path.isdir(repo):
        return repo
    from huggingface_hub import HfApi, snapshot_download

    try:
        path = snapshot_download(repo, local_files_only=True)
        # A download cut short leaves the small files without the weights: finish it.
        if any(name.endswith(".safetensors") and os.path.exists(os.path.join(path, name)) for name in os.listdir(path)):
            return path
    except Exception:
        pass
    send({"type": "downloading", "percent": 0})
    total = 0
    try:
        info = HfApi().model_info(repo, files_metadata=True)
        total = sum((s.size or 0) for s in info.siblings)
    except Exception:
        pass
    from huggingface_hub.constants import HF_HUB_CACHE

    blobs = os.path.join(HF_HUB_CACHE, "models--" + repo.replace("/", "--"), "blobs")
    done = threading.Event()

    def watch():
        last = -1
        while not done.wait(0.5):
            size = 0
            # Xet keeps blobs in subfolders and links them from blobs/: count each file once.
            for folder, _, names in os.walk(blobs):
                for name in names:
                    try:
                        path = os.path.join(folder, name)
                        if not os.path.islink(path):
                            size += os.path.getsize(path)
                    except OSError:
                        pass
            percent = min(99, int(size * 100 / total)) if total else 0
            if percent != last:
                last = percent
                send({"type": "downloading", "percent": percent})

    threading.Thread(target=watch, daemon=True).start()
    try:
        return snapshot_download(repo)
    finally:
        done.set()


def main():
    repo = sys.argv[1]
    try:
        path = fetch(repo)
        send({"type": "loading"})
        started = time.time()
        import numpy as np
        from mlx_audio.stt import load

        model = load(path)
        model.generate(np.zeros(8000, dtype=np.float32), language="en")  # warm up
        send({"type": "ready", "loadMs": int((time.time() - started) * 1000)})
    except Exception as err:  # noqa: BLE001
        send({"type": "fatal", "error": f"{type(err).__name__}: {err}"})
        return 1

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            pcm = np.frombuffer(base64.b64decode(req["pcm"]), dtype=np.int16).astype(np.float32) / 32768.0
            started = time.time()
            result = model.generate(pcm, language=req.get("language") or "auto")
            send({"id": req.get("id"), "text": (result.text or "").strip(), "ms": int((time.time() - started) * 1000)})
        except Exception as err:  # noqa: BLE001
            send({"id": req.get("id"), "error": f"{type(err).__name__}: {err}"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
