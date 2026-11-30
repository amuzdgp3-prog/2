"""Join frozen arithmetic, photo evidence, manual reviews and independent provider reconciliation."""
import argparse
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path
import re

from counter_period_audit import calculate, effective_counter, photo_confirmed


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
    services = {}
    for period in plan["periods"]:
        for service in ([period["baseline"]] if period["baseline"] else []) + period["services"]:
            services[str(service["id"])] = service
    effective = {key: effective_counter(services[key], reading) for key, reading in readings.items()}
    source = {r["placement_id"]: r for r in provider["rows"]}
    rows = []
    for period, row in zip(plan["periods"], computed["rows"]):
        baseline, latest = period["baseline"], period["services"][-1]
        keys = [str(x) for x in [baseline["id"] if baseline else None, *period["segment_end_ids"]] if x is not None]
        unknown = [k for k in keys if effective[k] is None]
        differences = [k for k in keys if effective[k] is not None and effective[k] != Decimal(raw[k]["entered_games"])]
        accepted = [k for k in keys if readings[k].get("evidence_source") == "owner_accepted_entry"]
        explained = [k for k in keys if photo_confirmed(readings[k]) and k not in differences
                     and Decimal(str(readings[k]["games"])) != Decimal(raw[k]["entered_games"])]
        source_cashless = source[row["placement_id"]]["source_closed_cashless"]
        assert Decimal(source_cashless) == Decimal(row["cashless"]), "Provider differs from frozen closed interval"
        assert Decimal(row["calculated_revenue"]) == Decimal(row["stored_revenue"]), "Stored arithmetic mismatch"
        photo_games = sum((Decimal(s["ocr_games"]) for s in row["segments"]), Decimal(0)) if row["readings_complete"] else None
        start = readings.get(str(baseline["id"])) if baseline else None
        end = readings[str(latest["id"])]
        start_photo = start["games"] if photo_confirmed(start) else None
        end_photo = end["games"] if photo_confirmed(end) else None
        growth = Decimal(str(end_photo)) - Decimal(str(start_photo)) if (
            start_photo is not None and end_photo is not None) else None
        start_used = effective[str(baseline["id"])] if baseline else None
        end_used = effective[str(latest["id"])]
        used_growth = end_used - start_used if start_used is not None and end_used is not None else None
        delta = Decimal(row["ocr_revenue"]) - Decimal(row["stored_revenue"]) if row["readings_complete"] else None
        status = ("UNCONFIRMED" if unknown or not row["readings_complete"] else "DIFFERENCE" if differences
                  else "ACCEPTED_ENTRY" if accepted else "EXPLAINED" if explained else "OK")
        rows.append({**row, "status": status,
                     "notes": [readings[k]["user_note"] for k in keys if readings[k].get("user_note")],
                     "unknown_service_ids": unknown, "different_service_ids": differences,
                     "accepted_service_ids": accepted, "explained_service_ids": explained,
                     "start_recorded": baseline["game_counter"] if baseline else period["placement"]["initial_game_counter"],
                     "start_photo": start_photo, "end_recorded": latest["game_counter"],
                     "end_photo": end_photo, "photo_growth": str(growth) if growth is not None else None,
                     "start_used": str(start_used) if start_used is not None else None,
                     "end_used": str(end_used) if end_used is not None else None,
                     "used_growth": str(used_growth) if used_growth is not None else None,
                     "photo_games": str(photo_games) if photo_games is not None else None,
                     "provider_cashless": source_cashless,
                     "open_cashless": source[row["placement_id"]]["source_open_cashless"],
                     "delta": str(delta) if delta is not None else None})
    site_total = sum((Decimal(r["revenue"]) for r in snapshot["site_rows"]), Decimal(0))
    assert site_total == sum((Decimal(r["stored_revenue"]) for r in rows), Decimal(0))
    confirmed = all(r["ocr_verified"] for r in rows)
    resolved = all(r["readings_complete"] for r in rows)
    total_photo = sum((Decimal(r["ocr_revenue"]) for r in rows), Decimal(0)) if confirmed else None
    audit_total = sum((Decimal(r["ocr_revenue"]) for r in rows), Decimal(0)) if resolved else None
    counts = Counter(r["status"] for r in rows)
    different_photos = [j["service_id"] for j in plan["jobs"] if photo_confirmed(readings[str(j["service_id"])])
                        and effective[str(j["service_id"])] != Decimal(j["entered_games"])]
    return {"metadata": plan["metadata"], "photo_jobs": len(plan["jobs"]), "photos_processed": len(raw),
            "different_photo_ids": different_photos,
            "explained_photo_ids": [int(k) for r in rows for k in r["explained_service_ids"]],
            "accepted_entry_ids": [int(k) for r in rows for k in r["accepted_service_ids"]],
            "statuses": dict(counts), "site_total": str(site_total),
            "site_cash": str(sum((Decimal(r["cash"]) for r in snapshot["site_rows"]), Decimal(0))),
            "site_cashless": str(sum((Decimal(r["cashless"]) for r in snapshot["site_rows"]), Decimal(0))),
            "photo_total": str(total_photo) if total_photo is not None else None,
            "audit_total": str(audit_total) if audit_total is not None else None,
            "all_values_resolved": resolved, "all_photos_confirmed": confirmed,
            "rows": sorted(rows, key=lambda r: machine_order(r["machine_number"])),
            "open_machines": live["machines_without_closed_november"],
            "live_dashboard": live["live"], "provider_payments_checked": provider["source_payments"],
            "unconfirmed_photos": [{**j, **readings[str(j["service_id"])]} for j in plan["jobs"]
                                   if not photo_confirmed(readings[str(j["service_id"])])],
            "unresolved_readings": [j["service_id"] for j in plan["jobs"] if effective[str(j["service_id"])] is None]}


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
    print(json.dumps({k: report[k] for k in ["photo_jobs", "photos_processed", "statuses", "all_values_resolved", "all_photos_confirmed"]}))


if __name__ == "__main__":
    main()
