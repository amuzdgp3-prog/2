"""Independent, Decimal-based monthly counter audit. Input/output must remain private."""
import argparse
from collections import defaultdict
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path


def at(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def number(value):
    return Decimal(str(value))


def rounded(value, scale):
    return value.quantize(Decimal(scale), rounding=ROUND_HALF_UP)


def divisor(service):
    value = number(service.get("counter_divisor_applied") or "1")
    return value if value > 0 else Decimal(1)


def effective_counter(service, reading):
    """Bring a photo to the service boundary only with explicit confirmation of later tests."""
    if not reading or reading.get("games") is None:
        return None
    after = number(reading.get("post_photo_test_games", 0))
    if reading.get("evidence_source") == "owner_accepted_entry":
        if number(reading["games"]) != number(service["game_counter"]) or after:
            raise ValueError("Accepted entry must equal the recorded service boundary without photo adjustment")
    if after:
        if reading.get("post_photo_tests_confirmed") is not True:
            raise ValueError("Post-photo tests require explicit owner confirmation")
        if after < 0 or after != after.to_integral_value() or after > number(service["test_games"]):
            raise ValueError("Post-photo tests must be an integer within recorded test games")
    return number(reading["games"]) + after * divisor(service)


def photo_confirmed(reading):
    return bool(reading and reading.get("games") is not None
                and reading.get("evidence_source") != "owner_accepted_entry")


def make_plan(data):
    meta = data["metadata"]
    chains = defaultdict(list)
    for service in data["services"]:
        if at(service["occurred_at"]) <= at(meta["cutoff"]):
            chains[service["placement_id"]].append(service)
    for chain in chains.values():
        chain.sort(key=lambda s: (at(s["occurred_at"]), int(s["id"])))
    jobs, periods = {}, []

    def add_job(service, role, placement):
        key = str(service["id"])
        if key not in jobs:
            jobs[key] = {"service_id": service["id"], "machine_number": service["machine_number"],
                         "placement_id": placement["id"], "address": placement["address"],
                         "occurred_at": service["occurred_at"], "photo_object_key": service["photo_object_key"],
                         "entered_games": service["game_counter"], "roles": []}
        if role not in jobs[key]["roles"]:
            jobs[key]["roles"].append(role)

    for placement in data["placements"]:
        chain = chains[placement["id"]]
        selected = [s for s in chain if meta["month_start"] <= s["service_date"] <= meta["through_date"]]
        if not selected:
            continue
        first = chain.index(selected[0])
        baseline = chain[first - 1] if first else None
        if baseline:
            add_job(baseline, "start", placement)
        boundaries = []
        for i, service in enumerate(selected):
            next_service = selected[i + 1] if i + 1 < len(selected) else None
            changed = next_service and (divisor(service), number(service["price_per_game_snapshot"])) != (
                divisor(next_service), number(next_service["price_per_game_snapshot"]))
            if next_service is None or changed:
                add_job(service, "latest" if next_service is None else "price_or_divisor_boundary", placement)
                boundaries.append(service["id"])
        periods.append({"placement": placement, "baseline": baseline, "services": selected,
                        "segment_end_ids": boundaries})
    return {"metadata": meta, "periods": periods, "jobs": list(jobs.values())}


def calculate(plan, readings=None):
    readings = readings or {}
    rows = []
    for period in plan["periods"]:
        placement, baseline = period["placement"], period["baseline"]
        previous = number(baseline["game_counter"] if baseline else placement["initial_game_counter"])
        calculated_games, calculated_revenue, cashless = Decimal(0), Decimal(0), Decimal(0)
        segments, segment_services = [], []
        start_service = baseline
        start_counter = previous
        for service in period["services"]:
            games = rounded((number(service["game_counter"]) - previous) / divisor(service)
                            - number(service["test_games"]), "0.0001")
            revenue = rounded(games * number(service["price_per_game_snapshot"]), "0.01")
            calculated_games += games
            calculated_revenue += revenue
            cashless += number(service["cashless_amount"])
            previous = number(service["game_counter"])
            segment_services.append(service)
            if service["id"] not in period["segment_end_ids"]:
                continue
            start_read = readings.get(str(start_service["id"])) if start_service else None
            end_read = readings.get(str(service["id"]))
            # An installation initial value has no service photo; never call it OCR-verified.
            start_ocr = effective_counter(start_service, start_read) if start_service else None
            end_ocr = effective_counter(service, end_read)
            tests = sum((number(s["test_games"]) for s in segment_services), Decimal(0))
            ocr_games = None
            ocr_revenue = None
            if start_ocr is not None and end_ocr is not None:
                # Preserve per-service rounding by adjusting only the two segment edges.
                adjusted = {s["id"]: number(s["game_counter"]) for s in segment_services}
                adjusted[service["id"]] = number(end_ocr)
                prev = number(start_ocr)
                ocr_games = Decimal(0)
                ocr_revenue = Decimal(0)
                for item in segment_services:
                    item_games = rounded((adjusted[item["id"]] - prev) / divisor(item)
                                         - number(item["test_games"]), "0.0001")
                    ocr_games += item_games
                    ocr_revenue += rounded(item_games * number(item["price_per_game_snapshot"]), "0.01")
                    prev = adjusted[item["id"]]
            segments.append({"start_service_id": start_service["id"] if start_service else None,
                             "end_service_id": service["id"], "start_counter": str(start_counter),
                             "end_counter": service["game_counter"], "test_games": str(tests),
                             "divisor": str(divisor(service)), "price": service["price_per_game_snapshot"],
                             "photo_verified": photo_confirmed(start_read) and photo_confirmed(end_read),
                             "ocr_games": str(ocr_games) if ocr_games is not None else None,
                             "ocr_revenue": str(ocr_revenue) if ocr_revenue is not None else None})
            start_service, start_counter, segment_services = service, previous, []
        stored_revenue = sum((number(s["revenue"]) for s in period["services"]), Decimal(0))
        stored_games = sum((number(s["new_games"]) for s in period["services"]), Decimal(0))
        complete = all(s["ocr_revenue"] is not None for s in segments)
        verified = complete and all(s["photo_verified"] for s in segments)
        ocr_total = sum((number(s["ocr_revenue"]) for s in segments), Decimal(0)) if complete else None
        rows.append({"machine_number": placement["machine_number"], "placement_id": placement["id"],
                     "address": placement["address"], "start_at": baseline["occurred_at"] if baseline else placement["started_at"],
                     "latest_at": period["services"][-1]["occurred_at"], "segments": segments,
                     "services": len(period["services"]), "counter_growth": str(previous - number(
                         baseline["game_counter"] if baseline else placement["initial_game_counter"])),
                     "test_games": str(sum((number(s["test_games"]) for s in period["services"]), Decimal(0))),
                     "calculated_games": str(calculated_games), "stored_games": str(stored_games),
                     "calculated_revenue": str(calculated_revenue), "stored_revenue": str(stored_revenue),
                     "cashless": str(cashless), "cash": str(calculated_revenue - cashless),
                     "readings_complete": complete, "ocr_verified": verified,
                     "ocr_revenue": str(ocr_total) if complete else None,
                     "ocr_cash": str(ocr_total - cashless) if complete else None})
    return {"metadata": plan["metadata"], "rows": rows}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = json.loads(args.snapshot.read_text())
    plan = make_plan(data)
    args.output.mkdir(parents=True, exist_ok=True, mode=0o700)
    for name, value in (("plan.json", plan), ("calculated.json", calculate(plan))):
        path = args.output / name
        path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
        path.chmod(0o600)
    print(json.dumps({"metadata": plan["metadata"], "placements": len(plan["periods"]),
                      "photo_jobs": len(plan["jobs"]), "missing_photos": sum(not j["photo_object_key"] for j in plan["jobs"])}, ensure_ascii=False))


if __name__ == "__main__":
    main()
