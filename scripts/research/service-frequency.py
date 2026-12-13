#!/usr/bin/env python3
"""Read-only service-frequency associations on a frozen revenue-extract.sql JSON.

No database/network access. Outputs contain private business data: keep outside Git.
Closed intervals measure total revenue; full days inside terminal-bound service
cycles independently measure cashless sales. Neither design identifies causality.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import linalg, stats

TZ = "Europe/Moscow"


def load_helpers():
    spec = importlib.util.spec_from_file_location("maintenance_revenue", Path(__file__).with_name("maintenance-revenue.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def model(frame, outcome, features, *, absorb, effects=(), weight=None):
    """Absorb one FE, fit remaining controls, CR1 covariance clustered by machine.

    Dummies and continuous features are demeaned together (weighted when requested).
    The CR1 parameter count includes absorbed groups. No artificial daily rows are
    used for total-revenue models. Cashless daily residuals share machine clusters.
    """
    needed = [outcome, *features, absorb, *effects, "machine_number", *([weight] if weight else [])]
    f = frame.dropna(subset=list(dict.fromkeys(needed))).copy()
    if weight:
        f = f[f[weight].gt(0)]
    # Nuisance effects take priority: a treatment exactly explained by them is
    # UNIDENTIFIED. Pivoting all columns together could retain such a treatment
    # and silently discard a calendar dummy, manufacturing an apparent effect.
    nuisance = pd.concat([pd.get_dummies(f[e].astype(str), prefix=e, drop_first=True, dtype=float)
                          for e in effects], axis=1) if effects else pd.DataFrame(index=f.index)
    x = pd.concat([nuisance, f[features].astype(float)], axis=1)
    both = pd.concat([f[outcome].rename("_outcome"), x], axis=1)
    weights = f[weight].astype(float) if weight else pd.Series(1., index=f.index)
    groups = f[absorb].astype(str)
    means = both.mul(weights, axis=0).groupby(groups).transform("sum").div(weights.groupby(groups).transform("sum"), axis=0)
    centered = (both - means).mul(np.sqrt(weights), axis=0)
    matrix = centered.drop(columns="_outcome").to_numpy(float)
    y = centered._outcome.to_numpy(float)
    tol = np.finfo(float).eps * max(matrix.shape) * max(np.linalg.norm(matrix, axis=0).max(initial=0), 1.) * 10
    selected = []
    basis = np.empty((len(f), 0))
    if len(nuisance.columns):
        q, r, pivots = linalg.qr(matrix[:, :len(nuisance.columns)], mode="economic", pivoting=True)
        rank = int((abs(np.diag(r)) > tol).sum())
        selected = list(pivots[:rank])
        basis = q[:, :rank]
    for i in range(len(nuisance.columns), matrix.shape[1]):
        v = matrix[:, i].copy()
        for _ in range(2):
            v -= basis @ (basis.T @ v)
        norm = np.linalg.norm(v)
        if norm > tol:
            selected.append(i)
            basis = np.column_stack([basis, v / norm])
    rank = len(selected)
    names = list(x.columns[selected])
    matrix = matrix[:, selected]
    beta = np.linalg.lstsq(matrix, y, rcond=None)[0]
    residual = y - matrix @ beta
    bread = np.linalg.pinv(matrix.T @ matrix)
    clusters = f.machine_number.astype(str).to_numpy()
    unique = np.unique(clusters)
    scores = np.array([(matrix[clusters == g] * residual[clusters == g, None]).sum(axis=0) for g in unique])
    n = len(f)
    k = rank + groups.nunique()
    g = len(unique)
    covariance = bread @ (scores.T @ scores) @ bread
    if g > 1 and n > k:
        covariance *= g / (g - 1) * (n - 1) / (n - k)
    se = np.sqrt(np.maximum(np.diag(covariance), 0))
    critical = stats.t.ppf(.975, max(g - 1, 1))
    coefficients = {}
    for name in features:
        if name not in names:
            coefficients[name] = {"identified": False}
            continue
        i = names.index(name)
        lo, hi = beta[i] - critical * se[i], beta[i] + critical * se[i]
        coefficients[name] = {"identified": True, "beta": beta[i], "ci_low": lo, "ci_high": hi,
                              "p": 2 * stats.t.sf(abs(beta[i] / se[i]), max(g - 1, 1)) if se[i] else None}
        if outcome.startswith("log_"):
            coefficients[name].update(percent=np.expm1(beta[i]) * 100,
                                      percent_ci=[np.expm1(lo) * 100, np.expm1(hi) * 100])
    return {"n": n, "machines": g, "absorbed_groups": groups.nunique(), "parameters": k,
            "outcome": outcome, "absorb": absorb, "effects": list(effects), "weight": weight,
            "coefficients": coefficients}


def prepare(data):
    helpers = load_helpers()
    s = pd.DataFrame(data["services"])
    s["at"] = pd.to_datetime(s.occurred_at, utc=True, format="ISO8601")
    s = s.sort_values(["placement_id", "at", "id"]).reset_index(drop=True)
    places = pd.DataFrame(data["placements"]).set_index("id")
    machines = pd.DataFrame(data["machines"]).set_index("machine_number")
    for col in ["revenue", "new_games", "price_per_game_snapshot", "toy_cost", "cashless_amount"]:
        s[col] = pd.to_numeric(s[col])
    for col in ["at", "kind", "id", "toy_cost", "technician_id", "created_by", "is_financial_anomaly"]:
        s["previous_" + col] = s.groupby("placement_id")[col].shift()
    s["first"] = s.previous_at.isna()
    s["period_start"] = s.previous_at.fillna(pd.to_datetime(s.placement_id.map(places.started_at), utc=True, format="ISO8601"))
    s["days"] = (s["at"] - s.period_start).dt.total_seconds() / 86400
    s["revenue_day"] = s.revenue / s.days.replace(0, np.nan)
    s["games_day"] = s.new_games / s.days.replace(0, np.nan)
    s["log_rate"] = np.log1p(s.revenue_day.clip(lower=0))
    s["log_games"] = np.log1p(s.games_day.clip(lower=0))
    s["log_price"] = np.log(s.price_per_game_snapshot)
    s["log_days"] = np.log(s.days.where(s.days.gt(0)))
    s["month"] = s["at"].dt.tz_convert(TZ).dt.strftime("%Y-%m")
    s["week"] = s["at"].dt.tz_convert(TZ).dt.strftime("%G-W%V")
    s["place_month"] = s.placement_id.astype(str) + "_" + s.month
    s["machine_type"] = s.machine_number.map(machines.machine_type)
    s["weekend_share"] = [helpers.weekend_share(a, b) if b > a else np.nan for a, b in zip(s.period_start, s["at"])]
    s["log_start_toy_cost"] = np.log1p(s.previous_toy_cost)
    s["start_performer"] = s.previous_technician_id.fillna(s.previous_created_by).astype(str)
    s["previous_log_rate"] = s.groupby("placement_id").log_rate.shift()
    s["previous_days"] = s.groupby("placement_id").days.shift()
    s["bucket"] = pd.cut(s.days, [1, 3, 5, 7, 10, 28], include_lowest=True, labels=["1–3", "3–5", "5–7", "7–10", "10–28"])
    for label, name in [("1–3", "days_1_3"), ("5–7", "days_5_7"), ("7–10", "days_7_10"), ("10–28", "days_10_28")]:
        s[name] = s.bucket.eq(label).astype(float)
    return s


def interval_analysis(s, start, end):
    selected = s[s.period_start.ge(start) & s["at"].le(end) & s.kind.eq("REGULAR") &
                 s.previous_kind.eq("REGULAR") & ~s["first"] & s.days.between(1, 28)].copy()
    buckets = []
    for bucket, f in selected.groupby("bucket", observed=True):
        buckets.append({"bucket": str(bucket), "intervals": len(f), "machines": f.machine_number.nunique(),
                        "days": f.days.sum(), "revenue": f.revenue.sum(), "revenue_day": f.revenue.sum() / f.days.sum(),
                        "median_revenue_day": f.revenue_day.median(), "median_days": f.days.median()})
    monthly = []
    for month, f in selected.groupby("month"):
        monthly.append({"month": month, "intervals": len(f), "machines": f.machine_number.nunique(),
                        "mean_days": f.days.mean(), "median_days": f.days.median(), "observed_days": f.days.sum(),
                        "revenue_day": f.revenue.sum() / f.days.sum()})
    controls = ["log_price", "weekend_share"]
    categories = ["days_1_3", "days_5_7", "days_7_10", "days_10_28"]
    models = {}
    for label, f, absorb, effects, weight in [
        ("placement_month", selected, "placement_id", ["month"], None),
        ("placement_week", selected, "placement_id", ["week"], None),
        ("placement_month_weighted_days", selected, "placement_id", ["month"], "days"),
        ("within_placement_month", selected, "place_month", [], None),
        ("without_anomalies", selected[~selected.is_financial_anomaly & ~selected.previous_is_financial_anomaly.eq(True)], "placement_id", ["month"], None),
        ("since_october", selected[selected.period_start.ge(pd.Timestamp(f"{start.year}-10-01", tz=TZ))], "placement_id", ["month"], None),
        ("minikh", selected[selected.machine_type.eq("МиникХ")], "placement_id", ["month"], None),
        ("up_to_14_days", selected[selected.days.le(14)], "placement_id", ["month"], None),
        ("positive_revenue", selected[selected.revenue.gt(0)], "placement_id", ["month"], None),
    ]:
        models[label] = model(f, "log_rate", ["days", *controls], absorb=absorb, effects=effects, weight=weight)
    models["categories_month"] = model(selected, "log_rate", [*categories, *controls], absorb="placement_id", effects=["month"])
    models["categories_week"] = model(selected, "log_rate", [*categories, *controls], absorb="placement_id", effects=["week"])
    models["start_preparation_control"] = model(selected, "log_rate", ["days", *controls, "log_start_toy_cost"], absorb="placement_id", effects=["month", "start_performer"])
    models["games_day"] = model(selected, "log_games", ["days", *controls], absorb="placement_id", effects=["month"])
    models["log_duration"] = model(selected, "log_rate", ["log_days", *controls], absorb="placement_id", effects=["month"])
    lagged = selected[selected.previous_days.between(1, 28)]
    models["previous_demand_control"] = model(lagged, "log_rate", ["days", *controls, "previous_log_rate", "previous_days"], absorb="placement_id", effects=["month"])
    for month, f in selected.groupby("month"):
        models["month_" + month] = model(f, "log_rate", ["days", *controls], absorb="placement_id")
    # Same placement in the same calendar month: both sides of the five-day split.
    contrasts = []
    for (place, month), f in selected.groupby(["placement_id", "month"]):
        short, long = f[f.days.le(5)], f[f.days.gt(5)]
        if len(short) < 2 or len(long) < 2:
            continue
        a = short.revenue.sum() / short.days.sum()
        b = long.revenue.sum() / long.days.sum()
        if a <= 0 or b <= 0:
            continue
        contrasts.append({"placement_id": place, "month": month, "machine_number": f.machine_number.iloc[0],
                          "short_n": len(short), "long_n": len(long), "short_rate": a, "long_rate": b,
                          "long_vs_short_percent": (b / a - 1) * 100})
    return selected, {"intervals": len(selected), "machines": selected.machine_number.nunique(),
                      "zero_revenue_intervals": int(selected.revenue.eq(0).sum()), "buckets": buckets,
                      "monthly_closed_intervals": monthly, "models": models, "within_place_month_contrasts": contrasts}


def daily_cashless(data, selected, start, end):
    # A missing transaction day is zero only within an explicitly valid binding;
    # this remains observed PROVIDER revenue, not proof the terminal was online.
    rows = pd.DataFrame(data["cashless_daily"])
    rows = rows[rows.match_status.eq("MATCHED")]
    amounts = rows.groupby(["machine_number", "day"]).amount.sum().to_dict()
    bindings = pd.DataFrame(data["terminal_bindings"])
    bindings["lo"] = pd.to_datetime(bindings.started_at, utc=True, format="ISO8601")
    bindings["hi"] = pd.to_datetime(bindings.ended_at, utc=True, format="ISO8601").fillna(end)
    days = []
    for _, cycle in selected.iterrows():
        lo = cycle.period_start.tz_convert(TZ).normalize() + pd.Timedelta(days=1)
        hi = cycle["at"].tz_convert(TZ).normalize()
        b = bindings[bindings.machine_number.eq(cycle.machine_number)]
        for day in pd.date_range(max(lo, start), min(hi, end) - pd.Timedelta(days=1), freq="D"):
            next_day = day + pd.Timedelta(days=1)
            if not ((b.lo.le(day)) & b.hi.ge(next_day)).any():
                continue
            age = (day.date() - cycle.period_start.tz_convert(TZ).date()).days
            amount = float(amounts.get((cycle.machine_number, day.strftime("%Y-%m-%d")), 0))
            days.append({"cycle_id": cycle.id, "machine_number": cycle.machine_number,
                         "placement_id": cycle.placement_id, "day": day.strftime("%Y-%m-%d"), "age": age,
                         "month": day.strftime("%Y-%m"), "week": day.strftime("%G-W%V"),
                         "dow": day.dayofweek, "amount": amount, "log_amount": np.log1p(amount),
                         "cycle_days": cycle.days, "anomaly": cycle.is_financial_anomaly})
    daily = pd.DataFrame(days)
    models = {}
    models["cycle_calendar_identification_check"] = model(daily, "log_amount", ["age"], absorb="cycle_id", effects=["dow", "week"])
    models["within_placement_linear"] = model(daily, "log_amount", ["age"], absorb="placement_id", effects=["dow", "week"])
    models["within_placement_linear_rubles"] = model(daily, "amount", ["age"], absorb="placement_id", effects=["dow", "week"])
    models["within_placement_calendar_day"] = model(daily, "log_amount", ["age"], absorb="placement_id", effects=["day"])
    models["within_cycle_month_linear"] = model(daily, "log_amount", ["age"], absorb="cycle_id", effects=["dow", "month"])
    comparisons = []
    for label, early, late in [("days_1_2_vs_4_5", [1, 2], [4, 5]),
                               ("days_1_3_vs_4_6", [1, 2, 3], [4, 5, 6]),
                               ("days_1_3_vs_7_9", [1, 2, 3], [7, 8, 9]),
                               ("same_weekdays_1_3_vs_8_10", [1, 2, 3], [8, 9, 10])]:
        f = daily[daily.age.isin(early + late)].copy()
        counts = f.groupby("cycle_id").age.nunique()
        f = f[f.cycle_id.isin(counts[counts.eq(len(early) + len(late))].index)].copy()
        if not len(f):
            continue
        f["late"] = f.age.isin(late).astype(float)
        a, b = f[f.late.eq(0)], f[f.late.eq(1)]
        means = f.groupby(["machine_number", "cycle_id", "late"]).amount.mean().unstack("late")
        means.columns = ["early", "late"]
        means["difference"] = means.late - means.early
        # Bootstrap whole machines, preserving every selected cycle of a machine.
        grouped = means.reset_index().groupby("machine_number").agg(total=("difference", "sum"), count=("difference", "size"), baseline=("early", "sum"))
        rng = np.random.default_rng(20261213)
        indices = rng.integers(0, len(grouped), size=(4000, len(grouped)))
        delta = grouped.total.to_numpy()[indices].sum(axis=1)
        base = grouped.baseline.to_numpy()[indices].sum(axis=1)
        percentage = np.divide(delta, base, out=np.full_like(delta, np.nan), where=base > 0) * 100
        comparisons.append({"comparison": label, "cycles": f.cycle_id.nunique(), "machines": f.machine_number.nunique(),
                            "early_daily": a.amount.mean(), "late_daily": b.amount.mean(),
                            "change_percent": (b.amount.mean() / a.amount.mean() - 1) * 100,
                            "machine_bootstrap_percent_ci": np.nanquantile(percentage, [.025, .975]).tolist(),
                            "adjusted_log": model(f, "log_amount", ["late"], absorb="cycle_id", effects=["dow", "week"]),
                            "adjusted_rubles": model(f, "amount", ["late"], absorb="cycle_id", effects=["dow", "week"]),
                            "month_adjusted_log": model(f, "log_amount", ["late"], absorb="cycle_id", effects=["dow", "month"]),
                            "month_adjusted_rubles": model(f, "amount", ["late"], absorb="cycle_id", effects=["dow", "month"]),
                            "days_of_week": f.groupby(["late", "dow"]).amount.agg(["size", "mean"]).reset_index().to_dict("records")})
    return daily, {"days": len(daily), "machines": daily.machine_number.nunique(), "cycles": daily.cycle_id.nunique(),
                   "zero_days": int(daily.amount.eq(0).sum()), "models": models, "balanced_comparisons": comparisons}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--start", default="2026-09-01")
    parser.add_argument("--end", help="Exclusive end, default last complete Moscow midnight of snapshot")
    args = parser.parse_args()
    raw = args.dataset.read_bytes()
    data = json.loads(raw)
    start = pd.Timestamp(args.start, tz=TZ)
    snapshot = pd.Timestamp(data["snapshot_reference"]).tz_convert(TZ)
    end = pd.Timestamp(args.end, tz=TZ) if args.end else snapshot.normalize()
    if not start < end <= snapshot:
        raise ValueError("Require start < end <= source snapshot")
    s = prepare(data)
    selected, interval_result = interval_analysis(s, start, end)
    daily, cashless_result = daily_cashless(data, selected, start, end)
    args.output.mkdir(parents=True, exist_ok=True)
    selected.to_csv(args.output / "frequency_intervals.csv", index=False)
    daily.to_csv(args.output / "cashless_cycle_days.csv", index=False)
    result = {"snapshot_reference": data["snapshot_reference"], "dataset_sha256": hashlib.sha256(raw).hexdigest(),
              "start_inclusive": start.isoformat(), "end_exclusive": end.isoformat(),
              "intervals": interval_result, "cashless": cashless_result,
              "limitations": ["Observational associations, not causal estimates; schedules respond to demand and faults.",
                              "First placement intervals and unfinished tails excluded, not counted as zero.",
                              "Closed regular-to-regular intervals of 1–28 days fully inside the analysis window.",
                              "Cashless age comparisons omit both service calendar days and require full binding days.",
                              "Binding coverage does not prove complete ingestion or terminal uptime; cashless is part of total revenue.",
                              "Raw monthly rows select by interval closing month, not calendar-month revenue.",
                              "Log1p percent coefficients describe revenue plus one; no profit or route-cost estimate."]}
    (args.output / "frequency_summary.json").write_text(json.dumps(load_helpers().clean_json(result), ensure_ascii=False, indent=2, allow_nan=False))
    print(json.dumps({"intervals": len(selected), "machines": selected.machine_number.nunique(), "cashless_days": len(daily)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
