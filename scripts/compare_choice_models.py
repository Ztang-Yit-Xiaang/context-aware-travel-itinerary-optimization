"""Score anonymous checked-menu choices, one account per input line on stdin.

Use live, frozen predictions by default. --replay is an explicitly retrospective
sensitivity analysis for old snapshots. --holdout N fits on each account's prefix
only. Neither mode should be pooled with a prospective evaluation.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter
from statistics import mean

from itinerary_system.product_app.choice_learning import HISTORY_LIMIT, PREDICTORS, TIMED_MODEL, TripChoice
from itinerary_system.product_app.choice_prediction import predict_next


def _usable(row):
    return not row.undone and not row.by_drive and len({a.key for a in row.arms}) == len(row.arms)


def comparisons(rows, *, replay=False, holdout=0):
    """Yield probability forecasts made without the target. One vote per menu."""
    if len(rows) > HISTORY_LIMIT or len({r.source for r in rows}) != len(rows):
        raise ValueError("invalid_account_history")
    if not holdout and not replay:
        for row in rows:
            if _usable(row) and row.pick is not None and row.prediction:
                yield row, row.prediction
        return

    # Rebuild even the mixture's historical scores. Stored predictions can be
    # based on information outside the retained prefix (e.g. a later undo).
    history = []
    remaining = sum(_usable(r) and r.pick is not None for r in rows)
    if remaining <= holdout:
        return
    for row in rows:
        if not _usable(row) or not row.indices():
            continue
        forecast = predict_next(history, row.arms, row.flexible, row.weather, gaps=row.drive_gaps)
        if remaining > holdout:
            history.append(row.model_copy(update={"prediction": forecast}))
        if row.pick is not None:
            if replay or remaining <= holdout:
                yield row, forecast
            remaining -= 1


def score(p, selected):
    """Expected hit and discounted gain under uniform tie-breaking."""
    ahead = sum(v > p[selected] for v in p)
    ties = p.count(p[selected])
    hit = 0.0 if ahead else 1 / ties
    return {
        "hit": hit,
        "ndcg3": mean(1 / math.log2(i + 2) for i in range(ahead, ahead + ties)),
        "brier": sum((v - (i == selected)) ** 2 for i, v in enumerate(p)),
        "log_loss": -math.log(max(p[selected], 1e-12)),
        "confidence": max(p),
        "tie": float(p.count(max(p)) > 1),
    }


def summarize(events):
    """No IDs or individual outcomes in report. One identical denominator."""
    if not events:
        return {"picks": 0}
    result = {"picks": len(events), "models": {}}
    for name in ("chance", *PREDICTORS, TIMED_MODEL, "transfer"):
        if name == TIMED_MODEL and not all(name in f.probabilities for _, f in events):
            continue
        if name == "transfer":
            if not all(f.transfer for _, f in events):
                continue
            probs = [f.transfer for _, f in events]
        else:
            probs = [[1 / f.size] * f.size if name == "chance" else f.probabilities[name] for _, f in events]
        scores = [score(p, r.pick) for p, (r, _) in zip(probs, events, strict=True)]
        summary = {key: mean(s[key] for s in scores) for key in scores[0]}
        # Fixed-width confidence calibration bins. With little data, read the
        # counts and Brier scores before drawing conclusions about calibration.
        bins = []
        for i in range(5):
            group = [s for s in scores if min(4, int(5 * s["confidence"])) == i]
            if group:
                bins.append(
                    dict(
                        n=len(group), confidence=mean(s["confidence"] for s in group), hit=mean(s["hit"] for s in group)
                    )
                )
        summary["calibration"] = bins
        if name == "thompson":
            # Policy draw agreement is not modal accuracy or a confidence score.
            summary = {k: summary[k] for k in ("hit", "ndcg3", "tie")}
            summary["sample_agreement"] = mean(p[r.pick] for p, (r, _) in zip(probs, events, strict=True))
        result["models"][name] = summary
    # Presentation order is a meaningful benchmark: it already includes the
    # production ranker, availability and travel cost, not a zero-taste control.
    result["models"]["displayed"] = {
        "hit": mean(float(r.pick == 0) for r, _ in events),
        "ndcg3": mean(1 / math.log2(r.pick + 2) for r, _ in events),
    }
    return result


def benchmark(accounts, *, replay=False, holdout=0):
    if holdout < 0 or holdout >= HISTORY_LIMIT or (replay and holdout):
        raise ValueError("invalid_evaluation_mode")
    events, counts = [], Counter()
    for rows in accounts:
        batch = list(comparisons(rows, replay=replay, holdout=holdout))
        counts["accounts"] += 1
        counts["accounts_scored"] += bool(batch)
        counts["accounts_with_followups"] += any(f.prior_picks for _, f in batch)
        counts["recorded_saves"] += sum(r.via == "save" for r in rows)
        counts["undone_saves"] += sum(r.undone for r in rows)
        counts["active_picks"] += sum(_usable(r) and r.pick is not None for r in rows)
        counts["without_prediction"] += sum(_usable(r) and r.pick is not None and not r.prediction for r in rows)
        events.extend(batch)
    return {
        "mode": f"frozen_last_{holdout}" if holdout else "retrospective" if replay else "at_offer",
        "counts": dict(counts),
        "all": summarize(events),
        "next": summarize([(r, f) for r, f in events if f.prior_picks]),
        "familiar_weather": summarize([(r, f) for r, f in events if r.weather and f.matching_picks]),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--replay", action="store_true")
    mode.add_argument("--holdout", type=int, default=0)
    args = parser.parse_args()
    try:
        groups = ([TripChoice.model_validate(x) for x in json.loads(line)] for line in sys.stdin)
        stats = benchmark(groups, replay=args.replay, holdout=args.holdout)
    except (ValueError, TypeError):
        parser.error("Expected one bounded array of distinct trip choices per account.")
    print(json.dumps(stats, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
