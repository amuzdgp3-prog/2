"""Read latest production counters through HTTPS, saving only the requested audit fields."""
import argparse
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlencode
from zoneinfo import ZoneInfo


def settings(path, wanted):
    result = {}
    for line in path.read_text().splitlines():
        key, separator, value = line.partition("=")
        if separator and key.strip() in wanted:
            value = value.strip()
            if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            result[key.strip()] = value
    return result


def request(path, interface, token=None, payload=None):
    config = ["url = " + json.dumps("https://2.apixspb.ru" + path)]
    if token:
        config.append("header = " + json.dumps("Authorization: Bearer " + token))
    if payload is not None:
        config += ['header = "Content-Type: application/json"',
                   "data = " + json.dumps(json.dumps(payload, ensure_ascii=False), ensure_ascii=False)]
    with tempfile.NamedTemporaryFile(prefix="site2-latest-headers-") as header:
        result = subprocess.run(["curl", "--silent", "--show-error", "--noproxy", "*",
                                 "--interface", interface, "--resolve", "2.apixspb.ru:443:185.147.82.69",
                                 "--connect-timeout", "8", "--max-time", "45", "--dump-header", header.name,
                                 "--write-out", "\n%{http_code}", "--config", "-"],
                                input="\n".join(config) + "\n", text=True, capture_output=True, check=False)
        if result.returncode:
            raise RuntimeError(f"Production HTTPS request failed: curl {result.returncode}")
        body, _, status = result.stdout.rpartition("\n")
        if status != "200":
            raise RuntimeError(f"Production API returned HTTP {status}")
        dates = [line.split(":", 1)[1].strip() for line in Path(header.name).read_text().splitlines()
                 if line.lower().startswith("date:")]
        observed = parsedate_to_datetime(dates[-1]).isoformat() if dates else datetime.now(timezone.utc).isoformat()
        return json.loads(body), observed


def select_latest(machines, services, old_plan):
    old = {p["placement"]["machine_number"]: p["services"][-1] for p in old_plan["periods"]}
    jobs = {}
    for job in old_plan["jobs"]:
        if "latest" in job["roles"]:
            jobs[job["machine_number"]] = job
    by_machine = {}
    for service in services:
        by_machine.setdefault(service["machine_number"], []).append(service)
    rows = []
    for machine in machines:
        number = machine["machine_number"]
        if machine["status"] != "ACTIVE" and number not in old:
            continue
        previous = old.get(number)
        latest_at = machine["last_service_at"]
        counter = str(machine["previous_game_counter"]) if machine["previous_game_counter"] is not None else None
        same = bool(previous and latest_at and datetime.fromisoformat(latest_at.replace("Z", "+00:00")) ==
                    datetime.fromisoformat(previous["occurred_at"].replace("Z", "+00:00")))
        same = same and counter == str(previous["game_counter"])
        candidates = [s for s in by_machine.get(number, []) if s["occurred_at"] == latest_at
                      and str(s["game_counter"]) == counter]
        latest = max(candidates, key=lambda s: int(s["id"])) if candidates else None
        photo = latest["photo_object_key"] if latest else jobs.get(number, {}).get("photo_object_key") if same else None
        identifier = latest["id"] if latest else previous["id"] if same else None
        address = latest["address"] if latest else jobs.get(number, {}).get("address") if same else machine["address"]
        placement = latest["placement_id"] if latest else previous["placement_id"] if same else machine["placement_id"]
        rows.append({"machine_number": number, "address": address,
                     "has_current_placement": machine["placement_id"] is not None,
                     "current_address": machine["address"], "current_placement_id": machine["placement_id"],
                     "placement_id": placement,
                     "service_id": identifier, "occurred_at": latest_at, "game_counter": counter,
                     "photo_object_key": photo, "changed_since_previous_cutoff": not same if previous else None,
                     "previous_service_id": previous["id"] if previous else None,
                     "previous_counter": previous["game_counter"] if previous else None,
                     "test_games": str(latest["test_games"]) if latest else str(previous["test_games"]) if same else None,
                     "price_per_game_snapshot": str(latest["price_per_game_snapshot"]) if latest else str(previous["price_per_game_snapshot"]) if same else None,
                     "counter_divisor_applied": str(latest["counter_divisor_applied"]) if latest else str(previous["counter_divisor_applied"]) if same else None})
    return rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("old_plan", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    project = Path(__file__).resolve().parents[2]
    local = settings(project / ".env", {"ADMIN_LOGIN", "ADMIN_PASSWORD"})
    access = settings(Path("/etc/site2-local/sync.env"), {"SITE2_PROD_INTERFACE"})
    interface = access["SITE2_PROD_INTERFACE"]
    auth, _ = request("/api/auth/login", interface, payload={"login": local["ADMIN_LOGIN"],
                      "password": local["ADMIN_PASSWORD"], "deviceSession": False})
    token = auth["token"]
    machines, observed = request("/api/machines", interface, token)
    day = datetime.fromisoformat(observed).astimezone(ZoneInfo("Europe/Moscow")).date().isoformat()
    services, offset = [], 0
    while True:
        page, _ = request("/api/services?" + urlencode({"from": day, "to": day, "limit": 500, "offset": offset}), interface, token)
        services.extend(page["rows"])
        offset += len(page["rows"])
        if offset >= page["total"]:
            break
        if not page["rows"]:
            raise RuntimeError("Incomplete service pagination")
    plan = json.loads(args.old_plan.read_text())
    rows = select_latest(machines, services, plan)
    # Fill only endpoints not present in today's page or the previous audit; never export whole histories.
    for row in rows:
        if row["service_id"] is not None or row["occurred_at"] is None:
            continue
        page, _ = request("/api/services?" + urlencode({"machineNumber": row["machine_number"], "limit": 1}), interface, token)
        if not page["rows"]:
            continue
        service = page["rows"][0]
        if service["occurred_at"] != row["occurred_at"] or str(service["game_counter"]) != row["game_counter"]:
            raise RuntimeError("Latest endpoint changed while resolving its photo; capture again")
        row.update(service_id=service["id"], address=service["address"],
                   placement_id=service["placement_id"], photo_object_key=service["photo_object_key"],
                   test_games=str(service["test_games"]), price_per_game_snapshot=str(service["price_per_game_snapshot"]),
                   counter_divisor_applied=str(service["counter_divisor_applied"]))
    result = {"metadata": {"observed_at": observed, "previous_cutoff": plan["metadata"]["cutoff"],
                           "source": "production_https_api", "date": day}, "rows": rows}
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    args.output.chmod(0o600)
    print(json.dumps({"observed_at": observed, "machines": len(rows),
                      "current_placements": sum(r["has_current_placement"] for r in rows),
                      "changed": sum(r["changed_since_previous_cutoff"] is True for r in rows),
                      "new_photo_jobs": sum(r["changed_since_previous_cutoff"] is True and r["photo_object_key"] is not None for r in rows)}))


if __name__ == "__main__":
    main()
