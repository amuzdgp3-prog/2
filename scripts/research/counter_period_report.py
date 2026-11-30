"""Join frozen arithmetic, photo evidence, manual reviews and independent provider reconciliation."""
import argparse
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path
import re

from counter_period_audit import calculate


def machine_order(value):
    return tuple((0, int(part)) if part.isdigit() else (1, part.lower())
                 for part in re.split(r'(\d+)', value))


def build_report(directory):
    load = lambda name: json.loads((directory / name).read_text())
    plan, snapshot = load("plan.json"), load("snapshot.json")
    provider, live = load("ivend-final.json"), load("live-check-final.json")
    raw = {}
    for line in (directory / "ocr.jsonl").read_text().splitlines():
        item = json.loads(line)
        raw[str(item["service_id"])] = item
    reviews = load("visual-reviews.json")
    readings = {}
    for job in plan["jobs"]:
        key = str(job["service_id"])
        item = raw.get(key, {"games": None, "status": "PENDING"})
        reviewed = reviews.get(key)
        if reviewed:
            readings[key] = {**item, **reviewed}
        elif item["status"] == "MATCH":
            readings[key] = item
        else:
            readings[key] = {**item, "model_games": item["games"], "games": None}
    computed = calculate(plan, readings)
    source = {r["placement_id"]: r for r in provider["rows"]}
    rows = []
    for period, row in zip(plan["periods"], computed["rows"]):
        baseline, latest = period["baseline"], period["services"][-1]
        keys = [str(x) for x in [baseline["id"] if baseline else None, *period["segment_end_ids"]] if x is not None]
        unknown = [k for k in keys if readings[k]["games"] is None]
        differences = [k for k in keys if readings[k]["games"] is not None and
                       Decimal(str(readings[k]["games"])) != Decimal(raw[k]["entered_games"])]
        source_cashless = source[row["placement_id"]]["source_closed_cashless"]
        assert Decimal(source_cashless) == Decimal(row["cashless"]), "Provider differs from frozen closed interval"
        assert Decimal(row["calculated_revenue"]) == Decimal(row["stored_revenue"]), "Stored arithmetic mismatch"
        photo_games = sum((Decimal(s["ocr_games"]) for s in row["segments"]), Decimal(0)) if row["ocr_verified"] else None
        start = readings.get(str(baseline["id"])) if baseline else None
        end = readings[str(latest["id"])]
        growth = Decimal(str(end["games"])) - Decimal(str(start["games"])) if (
            start and start["games"] is not None and end["games"] is not None) else None
        delta = Decimal(row["ocr_revenue"]) - Decimal(row["stored_revenue"]) if row["ocr_verified"] else None
        rows.append({**row, "status": "UNCONFIRMED" if unknown else ("DIFFERENCE" if differences else "OK"),
                     "notes": [readings[k]["user_note"] for k in keys if readings[k].get("user_note")],
                     "unknown_service_ids": unknown, "different_service_ids": differences,
                     "start_recorded": baseline["game_counter"] if baseline else period["placement"]["initial_game_counter"],
                     "start_photo": start["games"] if start else None, "end_recorded": latest["game_counter"],
                     "end_photo": end["games"], "photo_growth": str(growth) if growth is not None else None,
                     "photo_games": str(photo_games) if photo_games is not None else None,
                     "provider_cashless": source_cashless,
                     "open_cashless": source[row["placement_id"]]["source_open_cashless"],
                     "delta": str(delta) if delta is not None else None})
    site_total = sum((Decimal(r["revenue"]) for r in snapshot["site_rows"]), Decimal(0))
    assert site_total == sum((Decimal(r["stored_revenue"]) for r in rows), Decimal(0))
    confirmed = all(r["ocr_verified"] for r in rows)
    total_photo = sum((Decimal(r["ocr_revenue"]) for r in rows), Decimal(0)) if confirmed else None
    counts = Counter(r["status"] for r in rows)
    different_photos = [j["service_id"] for j in plan["jobs"] if readings[str(j["service_id"])]["games"] is not None
                        and Decimal(str(readings[str(j["service_id"])]["games"])) != Decimal(j["entered_games"])]
    return {"metadata": plan["metadata"], "photo_jobs": len(plan["jobs"]), "photos_processed": len(raw),
            "different_photo_ids": different_photos,
            "statuses": dict(counts), "site_total": str(site_total),
            "site_cash": str(sum((Decimal(r["cash"]) for r in snapshot["site_rows"]), Decimal(0))),
            "site_cashless": str(sum((Decimal(r["cashless"]) for r in snapshot["site_rows"]), Decimal(0))),
            "photo_total": str(total_photo) if total_photo is not None else None,
            "all_photos_confirmed": confirmed, "rows": sorted(rows, key=lambda r: machine_order(r["machine_number"])),
            "open_machines": live["machines_without_closed_november"],
            "live_dashboard": live["live"], "provider_payments_checked": provider["source_payments"],
            "unconfirmed_photos": [{**j, **readings[str(j["service_id"])]} for j in plan["jobs"]
                                   if readings[str(j["service_id"])] is None or readings[str(j["service_id"])]["games"] is None]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--visual", type=Path)
    args = parser.parse_args()
    report = build_report(args.directory)
    result = args.directory / "final-report.json"
    result.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    result.chmod(0o600)
    if args.visual:
        template = Path(__file__).with_name("counter-period-view.html").read_text()
        encoded = json.dumps(report, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e")
        args.visual.write_text(template.replace("__COUNTER_AUDIT_DATA__", encoded))
        args.visual.chmod(0o600)
    print(json.dumps({k: report[k] for k in ["photo_jobs", "photos_processed", "statuses", "all_photos_confirmed"]}))


if __name__ == "__main__":
    main()
