#!/usr/bin/env python3
"""One-off route research on a frozen revenue export, never application/DB writes.

Private configuration supplies staff sectors, protected staff, and address fixes.
Only public addresses/coordinates are submitted to explicitly chosen map services;
staff, visit history, financial data, and results stay local and outside Git.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import time
import urllib.parse
import urllib.request

import numpy as np
import pandas as pd

UA = "Site2RouteResearch/1.0 (one-off owner-requested route study; https://github.com/amuzdgp3-prog/2)"


def read(path):
    return json.loads(Path(path).read_text())


def write(path, value):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False))


def prepare(dataset, config, output):
    data, cfg = read(dataset), read(config)
    staff = {r["id"]: r for r in data["staff"]}
    machines = {r["machine_number"]: r for r in data["machines"]}
    locations = {r["id"]: r for r in data["locations"]}
    services = pd.DataFrame(data["services"])
    services["at"] = pd.to_datetime(services.occurred_at, utc=True, format="ISO8601")
    services["performer"] = services.technician_id.fillna(services.created_by).astype(int)
    services = services.sort_values(["at", "id"])
    end = pd.Timestamp(data["snapshot_reference"]).tz_convert("Europe/Moscow").normalize()
    since = pd.Timestamp(cfg["history_start"], tz="Europe/Moscow")
    recent = services[services["at"].ge(since) & services["at"].lt(end) & services.kind.eq("REGULAR")]
    protected = set(cfg["protected_staff_ids"])
    assigned_protected = {r["machine_number"] for r in data["machine_technicians"] if r["staff_id"] in protected}
    inventory, points = [], []
    for p in data["placements"]:
        machine = machines[p["machine_number"]]
        location = locations[p["location_id"]]
        history = services[services.placement_id.eq(p["id"])]
        visits = recent[recent.placement_id.eq(p["id"])]
        counts = Counter(int(i) for i in visits.performer)
        address = p["address"] or location["address"] or location["name"]
        active = p["ended_at"] is None and machine["status"] == "ACTIVE"
        protected_point = p["machine_number"] in assigned_protected or (bool(counts) and counts.most_common(1)[0][0] in protected)
        votes = {sector: sum(counts.get(i, 0) for i in ids) for sector, ids in cfg["sector_staff_ids"].items()}
        sector = max(votes, key=votes.get) if max(votes.values(), default=0) else None
        correction = cfg.get("address_overrides", {}).get(p["machine_number"], {})
        target_address = correction.get("address", address)
        query = correction.get("query", target_address)
        query = re.sub(r"\s+(Хват|ПР|пр|ч\.з\.)\s*$", "", query).strip(" ,")
        if not any(term.lower() in query.lower() for term in cfg["settlement_terms"]):
            query = "Санкт-Петербург, " + query
        row = {"machine_number": p["machine_number"], "placement_id": p["id"], "location_id": p["location_id"],
               "machine_status": machine["status"], "active": active, "protected": protected_point,
               "address_original": address, "address": target_address, "query": query,
               "address_precision": correction.get("precision", "address"), "sector": sector,
               "sector_votes": votes, "performers_recent": {staff[i]["full_name"].strip(): n for i, n in counts.items()},
               "latest_performer": staff[int(history.performer.iloc[-1])]["full_name"].strip() if len(history) else None,
               "visit_ids": [int(i) for i in visits.id], "started_at": p["started_at"], "ended_at": p["ended_at"],
               "address_source": correction.get("source", "database"),
               "min_service_days": machine.get("min_service_days"), "max_service_days": machine.get("max_service_days")}
        inventory.append(row)
        if active:
            points.append(row)
    write(output / "inventory.json", {"snapshot_reference": data["snapshot_reference"],
          "dataset_sha256": hashlib.sha256(Path(dataset).read_bytes()).hexdigest(), "placements": inventory,
          "locations": data["locations"], "config": cfg})
    write(output / "points.json", points)
    print(json.dumps({"all_placements": len(inventory), "active_machines": len(points),
                      "protected": sum(p["protected"] for p in points),
                      "sectors": dict(Counter(p["sector"] for p in points if not p["protected"]))}))


def request_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=45) as response:
        return json.load(response)


def geocode(points_path, cache_path, endpoint):
    points = read(points_path)
    cache = read(cache_path) if Path(cache_path).exists() else {}
    for query in dict.fromkeys(p["query"] for p in points):
        if query in cache:
            continue
        params = {"q": query, "format": "jsonv2", "addressdetails": 1, "limit": 3,
                  "countrycodes": "ru", "viewbox": "28.4,61.0,31.7,58.8", "bounded": 1}
        result = request_json(endpoint + "?" + urllib.parse.urlencode(params))
        cache[query] = {"queried_at": datetime.now().astimezone().isoformat(), "candidates": result, "endpoint": endpoint}
        write(cache_path, cache)
        first = result[0] if result else {}
        print(json.dumps({"query": query, "results": len(result), "first": first.get("display_name")}, ensure_ascii=False), flush=True)
        time.sleep(1.15)  # Deliberately serial, cached, strictly below 1 request/sec.


def coordinates(points_path, cache_path, config_path, output):
    points, cache, cfg = read(points_path), read(cache_path), read(config_path)
    for point in points:
        override = cfg.get("coordinate_overrides", {}).get(point["machine_number"])
        if override:
            point.update(override)
            continue
        candidates = cache.get(point["query"], {}).get("candidates", [])
        if candidates:
            result = candidates[0]
            point.update(lat=float(result["lat"]), lon=float(result["lon"]), geocode_label=result["display_name"],
                         geocode_type=result.get("addresstype"), geocode_osm_type=result.get("osm_type"),
                         geocode_osm_id=result.get("osm_id"), geocode_address=result.get("address", {}))
        else:
            point.update(lat=None, lon=None, geocode_label=None)
    write(output, points)
    print(json.dumps({"resolved": sum(p["lat"] is not None for p in points), "missing": [p["machine_number"] for p in points if p["lat"] is None]}))


def matrix(points_path, output, endpoint):
    points = read(points_path)
    selected = [p for p in points if not p["protected"]]
    if any(p["lat"] is None for p in selected):
        raise ValueError("Resolve or explicitly approximate every active non-protected address first")
    for sector in sorted(set(p["sector"] for p in selected)):
        group = [p for p in selected if p["sector"] == sector]
        encoded = ";".join(f"{p['lon']:.7f},{p['lat']:.7f}" for p in group)
        path = output / f"matrix-{sector}.json"
        request = endpoint.rstrip("/") + "/table/v1/driving/" + encoded + "?annotations=duration,distance"
        key = hashlib.sha256(request.encode()).hexdigest()
        if path.exists() and read(path).get("request_sha256") == key:
            continue
        result = request_json(request)
        if result.get("code") != "Ok" or any(v is None for row in result["durations"] for v in row):
            raise ValueError(f"Incomplete road matrix: {result.get('code')}")
        write(path, {"sector": sector, "points": group, "request_sha256": key,
                     "queried_at": datetime.now().astimezone().isoformat(), "endpoint": endpoint, "response": result})
        print(json.dumps({"sector": sector, "machines": len(group), "max_snapping_metres": max(w["distance"] for w in result["sources"])}), flush=True)
        time.sleep(1.15)


def solve_group(points, seconds, *, service_minutes=15, traffic_factor=1.3, break_minutes=30, shift_minutes=480, seconds_limit=20):
    """Open capacitated VRP: a zero-cost virtual depot gives free first/last stops.

    Every machine consumes service time, including first/last and colocated units.
    Directed road durations are used; one sector cannot leak into another.
    OR-Tools heuristic solutions are feasible, not certified global optima.
    """
    from ortools.constraint_solver import pywrapcp, routing_enums_pb2
    original_points = points
    original_drive = np.asarray(seconds, dtype=float)
    grouped = defaultdict(list)
    for i, point in enumerate(points):
        grouped[point.get("stop_key", point.get("query", str(i)))].append(i)
    groups = list(grouped.values())
    representatives = [g[0] for g in groups]
    points = [original_points[i] for i in representatives]
    drive = original_drive[np.ix_(representatives, representatives)]
    n = len(points)
    max_vehicles = min(n, 12)
    manager = pywrapcp.RoutingIndexManager(n + 1, max_vehicles, n)
    routing = pywrapcp.RoutingModel(manager)

    def road_cost(a, b):
        i, j = manager.IndexToNode(a), manager.IndexToNode(b)
        return int(round(drive[i, j])) if i < n and j < n else 0

    def clock(a, b):
        i, j = manager.IndexToNode(a), manager.IndexToNode(b)
        service = service_minutes * 60 * len(groups[i]) if i < n else 0
        travel = drive[i, j] * traffic_factor if i < n and j < n else 0
        return int(np.ceil(service + travel))

    routing.SetArcCostEvaluatorOfAllVehicles(routing.RegisterTransitCallback(road_cost))
    routing.SetFixedCostOfAllVehicles(1_000_000)  # minimize used shifts before driving
    routing.AddDimension(routing.RegisterTransitCallback(clock), 0, int((shift_minutes - break_minutes) * 60), True, "Time")
    # A secondary balancing cost prevents one saturated route plus tiny routes.
    routing.GetDimensionOrDie("Time").SetGlobalSpanCostCoefficient(2)
    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.FromSeconds(seconds_limit)
    solution = routing.SolveWithParameters(params)
    if solution is None:
        raise ValueError("No feasible route set found")
    routes = []
    for vehicle in range(max_vehicles):
        index = routing.Start(vehicle)
        order = []
        while not routing.IsEnd(index):
            node = manager.IndexToNode(index)
            if node < n:
                order.append(node)
            index = solution.Value(routing.NextVar(index))
        if not order:
            continue
        # Expand a physical stop back to its machines without splitting it.
        order = [original for node in order for original in groups[node]]
        travel = sum(original_drive[a, b] for a, b in zip(order, order[1:])) / 60
        routes.append({"indices": order, "machines": len(order), "drive_minutes": float(travel),
                       "service_minutes": service_minutes * len(order), "break_minutes": break_minutes,
                       "total_minutes": float(travel * traffic_factor + service_minutes * len(order) + break_minutes),
                       "total_at_20_minutes": float(travel * traffic_factor + 20 * len(order) + break_minutes)})
    return sorted(routes, key=lambda r: min(original_points[i]["lon"] for i in r["indices"]))


def solve(input_dir, output, service_minutes, traffic_factor, seconds_limit):
    result = {"service_minutes_per_machine": service_minutes, "traffic_factor": traffic_factor,
              "break_minutes": 30, "shift_minutes": 480, "start_finish": "first through last machine, no depot commute",
              "solver": "OR-Tools open VRP, heuristic, no global-optimality certificate", "routes": []}
    for path in sorted(input_dir.glob("matrix-*.json")):
        data = read(path)
        points, response = data["points"], data["response"]
        routes = solve_group(points, response["durations"], service_minutes=service_minutes,
                             traffic_factor=traffic_factor, seconds_limit=seconds_limit)
        for i, route in enumerate(routes, 1):
            route.update(id=("N" if data["sector"] == "north" else "S") + str(i), sector=data["sector"],
                         stops=[points[j] for j in route["indices"]],
                         distance_km=sum(response["distances"][a][b] for a, b in zip(route["indices"], route["indices"][1:])) / 1000,
                         legs=[{"seconds": response["durations"][a][b], "metres": response["distances"][a][b]}
                               for a, b in zip(route["indices"], route["indices"][1:])])
            result["routes"].append(route)
        print(json.dumps({"sector": data["sector"], "routes": len(routes), "minutes": [round(r["total_minutes"]) for r in routes]}), flush=True)
    write(output, result)


def geometry(routes_path, output, endpoint):
    data = read(routes_path)
    for route in data["routes"]:
        coords = ";".join(f"{p['lon']:.7f},{p['lat']:.7f}" for p in route["stops"])
        url = endpoint.rstrip("/") + "/route/v1/driving/" + coords + "?overview=simplified&geometries=geojson&steps=false&continue_straight=false"
        key = hashlib.sha256(url.encode()).hexdigest()
        cache_path = output / f"geometry-{route['id']}.json"
        if cache_path.exists() and read(cache_path).get("request_sha256") == key:
            continue
        response = request_json(url)
        if response.get("code") != "Ok":
            raise ValueError(f"Route geometry failed: {response.get('code')}")
        write(cache_path, {"request_sha256": key, "queried_at": datetime.now().astimezone().isoformat(),
                          "endpoint": endpoint, "response": response})
        print(json.dumps({"route": route["id"], "minutes": response["routes"][0]["duration"] / 60,
                          "matrix_minutes": route["drive_minutes"]}), flush=True)
        time.sleep(1.15)


def analyse(dataset, config, routes_path, output):
    data, cfg, plan = read(dataset), read(config), read(routes_path)
    s = pd.DataFrame(data["services"])
    s["at"] = pd.to_datetime(s.occurred_at, utc=True, format="ISO8601")
    s["performer"] = s.technician_id.fillna(s.created_by).astype(int)
    s = s.sort_values(["placement_id", "at", "id"])
    s["previous_at"] = s.groupby("placement_id").at.shift()
    s["previous_kind"] = s.groupby("placement_id").kind.shift()
    s["days"] = (s["at"] - s.previous_at).dt.total_seconds() / 86400
    s["date"] = s["at"].dt.tz_convert("Europe/Moscow").dt.strftime("%Y-%m-%d")
    end = pd.Timestamp(data["snapshot_reference"]).tz_convert("Europe/Moscow").normalize()
    start = pd.Timestamp(cfg["history_start"], tz="Europe/Moscow")
    recent = s[s["at"].ge(start) & s["at"].lt(end) & s.kind.eq("REGULAR")]
    staff = {r["id"]: r for r in data["staff"]}
    result = {"snapshot_reference": data["snapshot_reference"], "history_start": start.isoformat(),
              "history_end_exclusive": end.isoformat(), "technicians": [], "route_demand": []}
    for sector, ids in cfg["sector_staff_ids"].items():
        for sid in ids:
            if sid in cfg["protected_staff_ids"]:
                continue
            f = recent[recent.performer.eq(sid)]
            long_history = s[s["at"].ge(pd.Timestamp(f"{start.year}-09-01", tz="Europe/Moscow")) & s["at"].lt(end) & s.kind.eq("REGULAR") & s.performer.eq(sid)]
            days = f.groupby("date").agg(visits=("id", "size"), first=("at", "min"), last=("at", "max"))
            result["technicians"].append({"staff_id": sid, "name": staff[sid]["full_name"].strip(), "sector": sector,
                                           "visits_since_september": len(long_history), "recent_visits": len(f),
                                           "recent_machines": f.machine_number.nunique(), "recorded_days": len(days),
                                           "median_visits_per_recorded_day": float(days.visits.median()) if len(days) else None,
                                           "median_record_span_hours": float((days["last"] - days["first"]).dt.total_seconds().median() / 3600) if len(days) else None,
                                           "record_days_span_over_8h": int(((days["last"] - days["first"]).dt.total_seconds() > 28800).sum()),
                                           "visits_per_week": len(f) / ((end - start).days / 7)})
    intervals = s[s.previous_at.ge(start) & s["at"].le(end) & s.kind.eq("REGULAR") & s.previous_kind.eq("REGULAR") & s.days.between(1, 28)]
    for route in plan["routes"]:
        placements = {p["placement_id"] for p in route["stops"]}
        f = intervals[intervals.placement_id.isin(placements)].copy()
        visits = recent[recent.placement_id.isin(placements)]
        per_place = f.groupby("placement_id").days.median()
        weighted_days = f.days.sum()
        result["route_demand"].append({"route_id": route["id"], "intervals": len(f), "median_gap_days": float(f.days.median()),
                                       "median_of_machine_median_gaps": float(per_place.median()),
                                       "observed_visits_per_week": len(visits) / ((end - start).days / 7),
                                       "revenue_per_observed_day": float(f.revenue.astype(float).sum() / weighted_days) if weighted_days else None,
                                       "recent_performers": {staff[int(k)]["full_name"].strip(): int(v) for k, v in visits.performer.value_counts().items()}})
    result["time_limitations"] = "Event timestamps are not GPS/clock-in/out; record spans are not work hours or measured service durations."
    write(output, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("dataset", type=Path); p.add_argument("config", type=Path); p.add_argument("output", type=Path)
    p = sub.add_parser("geocode")
    p.add_argument("points", type=Path); p.add_argument("cache", type=Path); p.add_argument("--endpoint", required=True)
    p = sub.add_parser("coordinates")
    p.add_argument("points", type=Path); p.add_argument("cache", type=Path); p.add_argument("config", type=Path); p.add_argument("output", type=Path)
    p = sub.add_parser("matrix")
    p.add_argument("points", type=Path); p.add_argument("output", type=Path); p.add_argument("--endpoint", required=True)
    p = sub.add_parser("solve")
    p.add_argument("input", type=Path); p.add_argument("output", type=Path)
    p.add_argument("--service-minutes", type=float, default=15); p.add_argument("--traffic-factor", type=float, default=1.3)
    p.add_argument("--seconds", type=int, default=20)
    p = sub.add_parser("geometry")
    p.add_argument("routes", type=Path); p.add_argument("output", type=Path); p.add_argument("--endpoint", required=True)
    p = sub.add_parser("analyse")
    p.add_argument("dataset", type=Path); p.add_argument("config", type=Path); p.add_argument("routes", type=Path); p.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "prepare": prepare(args.dataset, args.config, args.output)
    if args.command == "geocode": geocode(args.points, args.cache, args.endpoint)
    if args.command == "coordinates": coordinates(args.points, args.cache, args.config, args.output)
    if args.command == "matrix": matrix(args.points, args.output, args.endpoint)
    if args.command == "solve": solve(args.input, args.output, args.service_minutes, args.traffic_factor, args.seconds)
    if args.command == "geometry": geometry(args.routes, args.output, args.endpoint)
    if args.command == "analyse": analyse(args.dataset, args.config, args.routes, args.output)


if __name__ == "__main__":
    main()
