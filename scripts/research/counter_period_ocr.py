"""Resumable photo-only OCR audit; never sends technician readings to the model or writes the API."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from counter_photo_chatgpt import read_pair


def recognize(job, photos):
    key = job["photo_object_key"]
    if not key or not key.startswith("services/") or ".." in key:
        return {**job, "status": "MISSING_PHOTO", "games": None}
    photo = photos / key
    if not photo.is_file():
        return {**job, "status": "MISSING_PHOTO", "games": None}
    digest = hashlib.sha256(photo.read_bytes()).hexdigest()
    try:
        pair = read_pair(photo)
        games = max(pair) if pair else None
        status = "UNREADABLE" if games is None else (
            "MATCH" if games == int(job["entered_games"]) else "MISMATCH")
        return {**job, "photo_sha256": digest, "status": status, "games": games,
                "windows": list(pair) if pair else None,
                "checked_at": datetime.now(timezone.utc).isoformat()}
    except (RuntimeError, OSError, ValueError) as error:
        return {**job, "photo_sha256": digest, "status": "ERROR", "games": None, "error": str(error)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("plan", type=Path)
    parser.add_argument("photos", type=Path)
    parser.add_argument("results", type=Path)
    parser.add_argument("--role", choices=["start", "latest", "price_or_divisor_boundary", "all"], default="all")
    parser.add_argument("--workers", type=int, choices=range(1, 5), default=4)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    os.umask(0o077)
    state_dir = Path.home() / ".local/state/site2"
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (state_dir / "counter-photo-ocr.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        jobs = json.loads(args.plan.read_text())["jobs"]
        existing = {}
        if args.results.exists():
            for line in args.results.read_text().splitlines():
                result = json.loads(line)
                existing[str(result["service_id"])] = result
        pending = []
        for job in jobs:
            if args.role != "all" and args.role not in job["roles"]:
                continue
            old = existing.get(str(job["service_id"]))
            photo = args.photos / (job["photo_object_key"] or "missing")
            if old and old["status"] not in ("ERROR", "MISSING_PHOTO") and photo.is_file():
                if old.get("photo_sha256") == hashlib.sha256(photo.read_bytes()).hexdigest():
                    continue
            pending.append(job)
        if args.limit is not None:
            pending = pending[:args.limit]
        print(json.dumps({"phase": "started", "role": args.role, "pending": len(pending)}), flush=True)
        counts = Counter()
        with args.results.open("a", encoding="utf-8") as output, ThreadPoolExecutor(max_workers=args.workers) as executor:
            futures = [executor.submit(recognize, job, args.photos) for job in pending]
            for done, future in enumerate(as_completed(futures), 1):
                result = future.result()
                output.write(json.dumps(result, ensure_ascii=False) + "\n")
                output.flush()
                counts[result["status"]] += 1
                print(json.dumps({"done": done, "total": len(pending), "counts": dict(counts),
                                  "service_id": result["service_id"], "status": result["status"]}), flush=True)


if __name__ == "__main__":
    main()
