"""Join latest HTTPS readings with hash-matched prior checks and new photo reviews."""
import argparse
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path

from counter_period_audit import effective_counter, photo_confirmed
from counter_period_report import machine_order


def assemble(latest, cached, new_results, reviews):
    known = {str(item["service_id"]): item for item in cached}
    known.update({str(item["service_id"]): item for item in new_results})
    rows, archived = [], []
    for original in latest["rows"]:
        row = dict(original)
        if not row["has_current_placement"]:
            archived.append(row)
            continue
        key = str(row["service_id"])
        evidence = {**known.get(key, {}), **reviews.get(key, {})}
        trusted = key in reviews or evidence.get("status") == "MATCH" or "latest_metadata" in evidence
        if not trusted:
            evidence = {**evidence, "games": None}
        service = {"game_counter": row["game_counter"], "test_games": row["test_games"],
                   "counter_divisor_applied": row["counter_divisor_applied"]}
        value = effective_counter(service, evidence)
        observed = evidence.get("games") if photo_confirmed(evidence) else None
        if value is None:
            status = "UNCONFIRMED"
        elif evidence.get("evidence_source") == "owner_accepted_entry":
            status = "ACCEPTED_ENTRY"
        elif value != Decimal(row["game_counter"]):
            status = "DIFFERENCE"
        elif observed is not None and Decimal(str(observed)) != value:
            status = "EXPLAINED"
        else:
            status = "OK"
        rows.append({**row, "status": status, "photo_games": observed,
                     "used_games": str(value) if value is not None else None,
                     "reused_previous_check": "latest_metadata" in evidence,
                     "photo_sha256": evidence.get("photo_sha256"),
                     "note": evidence.get("user_note", ""),
                     "before_current_month": bool(row["occurred_at"] and row["occurred_at"][:7] < latest["metadata"]["date"][:7])})
    return {"metadata": latest["metadata"], "rows": sorted(rows, key=lambda r: machine_order(r["machine_number"])),
            "archived_without_current_placement": archived, "statuses": dict(Counter(r["status"] for r in rows)),
            "changed_endpoints": sum(r["changed_since_previous_cutoff"] is True for r in rows),
            "all_values_resolved": all(r["used_games"] is not None for r in rows)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--visual", type=Path)
    args = parser.parse_args()
    load = lambda name: json.loads((args.directory / name).read_text())
    new = [json.loads(line) for line in (args.directory / "ocr.jsonl").read_text().splitlines()]
    result = assemble(load("latest-readings.json"), load("cached-results.json"), new, load("visual-reviews.json"))
    path = args.directory / "latest-confirmed.json"
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    path.chmod(0o600)
    if args.visual:
        template = Path(__file__).with_name("latest-counter-view.html").read_text()
        payload = json.dumps(result, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e")
        args.visual.write_text(template.replace("__LATEST_COUNTER_DATA__", payload))
        args.visual.chmod(0o600)
    print(json.dumps({"current_placements": len(result["rows"]), "changed": result["changed_endpoints"],
                      "statuses": result["statuses"], "all_values_resolved": result["all_values_resolved"]}))


if __name__ == "__main__":
    main()
