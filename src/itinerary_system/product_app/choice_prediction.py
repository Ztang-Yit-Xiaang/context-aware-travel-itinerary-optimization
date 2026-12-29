"""Parallel, private forecasts on the same checked menu, before the traveler sees it.

The live planner still owns feasibility and presentation. These models forecast
a choice conditional on that presentation. They never generate or reorder stops.
"""

from __future__ import annotations

import logging
from collections import Counter
from functools import lru_cache
from itertools import product

import numpy as np
from scipy.optimize import minimize
from scipy.special import expit, logit, logsumexp, ndtri, softmax

from .choice_learning import (
    HALF_LIFE,
    PLACE_SCALE,
    TIMED_MODEL,
    WEIGHTS,
    ChoiceModel,
    PickPrediction,
    drive_gaps,
    offered_arms,
)

# Don't mix a weather-blind fit or an exploration policy into a weather-specific
# prediction. Every weight starts equal and can see only earlier resolved picks.
EXPERTS = ("context", "pairwise", "bayesian", "slate")


def fit_choice(contrasts, weights, valid=None, *, prior=None, bounds=None):
    """L2 logistic MAP. Column zero is the winner, with relative utility zero."""
    center = np.zeros(contrasts.shape[-1]) if prior is None else prior

    def objective(theta):
        logits = contrasts @ theta
        if valid is not None:
            logits[~valid] = -np.inf
        offset = theta - center
        value = weights @ logsumexp(logits, axis=1) + 0.5 * (offset @ offset)
        gradient = offset + np.einsum("i,ij,ijk->k", weights, softmax(logits, axis=1), contrasts)
        return value, gradient

    result = minimize(objective, center, method="L-BFGS-B", jac=True, bounds=bounds)
    if not result.success or not np.isfinite(result.x).all():
        raise ArithmeticError("choice_fit_failed")
    return result.x


def _pairwise(model, x, arms):
    # One unit Gaussian prior, with the same recency and evidence weights as
    # the deployed ridge model. A three-way pick retains one total reward.
    z, w = model.contrasts, model.weights
    theta = fit_choice(np.stack((np.zeros_like(z), -z), axis=1), w)
    p = expit(z @ theta)
    precision = np.eye(z.shape[1]) + (z.T * (w * p * (1 - p))) @ z
    # Project the Laplace covariance onto the two or three offered utilities.
    # An unseen place has an independent identity prior absent from the fit.
    covariance = x @ np.linalg.solve(precision, x.T)
    for i, arm in enumerate(arms):
        if arm.key not in model.slot and arm.topic != "keep":
            covariance[i, i] += PLACE_SCALE**2
    return x @ theta, covariance


def _positions(x):
    return np.column_stack((x, np.eye(3)[: len(x)]))


def _slate(model, x, *, arms=None, gaps=None):
    counts = Counter()

    def features(points, menu, minutes):
        ordered = _positions(points)
        if not gaps:
            return ordered
        repeats = np.array([counts[a.key] for a in menu])
        # Missing travel measurements give a zero contrast for both time
        # columns. Never backfill a historical menu with today's route.
        elapsed = np.asarray(minutes) if minutes else np.zeros(len(menu))
        return np.column_stack(
            (ordered, elapsed == 0, -np.minimum(2, elapsed / 30), repeats == repeats.min(), np.log1p(repeats))
        )

    # One softmax over the whole ordered slate. For a partial preview compare
    # each opened card only against unopened ones, never against each other.
    groups, weights, valid = [], [], []
    for index, row in enumerate(model.samples):
        age = len(model.samples) - 1 - index
        points = features(model.features(row.arms, row.flexible), row.arms, row.drive_gaps)
        seen = row.indices()
        other = [j for j in range(len(points)) if j not in seen]
        for i in seen:
            block = np.zeros((3, points.shape[1]))
            block[1 : len(other) + 1] = points[other] - points[i]
            groups.append(block)
            valid.append(np.arange(3) <= len(other))
            weights.append(WEIGHTS[row.via] * np.exp2(-age / HALF_LIFE) / len(seen))
        if gaps and row.pick is not None:
            counts[row.arms[row.pick].key] += 1
    return features(x, arms, gaps) @ fit_choice(np.array(groups), np.array(weights), np.array(valid))


@lru_cache(maxsize=2)
def _normal_grid(size):
    # Symmetric midpoint quadrature in card space (at most 20^3 points).
    # Replays have no RNG noise, even when the card order changes.
    grid = ndtri((np.arange(20) + 0.5) / 20)
    return np.array(list(product(grid, repeat=size)))


def _integrate(mean, covariance):
    values, basis = np.linalg.eigh(covariance)
    root = (basis * np.sqrt(np.maximum(values, 0))) @ basis.T
    utility = mean + _normal_grid(len(mean)) @ root
    # The posterior predictive and Thompson's action distribution answer
    # different questions. Split exact ties, including all-prior cold starts.
    top = np.isclose(utility, utility.max(axis=1, keepdims=True), atol=1e-10, rtol=0)
    return softmax(utility, axis=1).mean(axis=0), (top / top.sum(axis=1, keepdims=True)).mean(axis=0)


def _ridge(models, arms, flexible):
    # Track 3H's taste signal on the same neutral 0.5 prior as indoor_options.
    # Convert the adjusted rank scores to one categorical distribution.
    mean = np.zeros(len(arms))
    bonus = np.zeros(len(arms))
    for model in models:
        delta, exploration = model.estimates(model.features(arms, flexible))
        mean += delta
        bonus += exploration
    return softmax(logit(np.clip(expit(mean) + bonus, 1e-6, 1 - 1e-6)))


def _blend(picks, probabilities):
    log_weight = np.zeros(len(EXPERTS))
    for age, row in enumerate(reversed(picks)):
        if row.prediction:
            prior = row.prediction.probabilities
            log_weight += (
                WEIGHTS[row.via]
                * np.exp2(-age / HALF_LIFE)
                * np.log([max(prior[key][row.pick], 1e-6) for key in EXPERTS])
            )
    return softmax(log_weight) @ np.array([probabilities[key] for key in EXPERTS])


def predict_next(history, arms, flexible, weather, *, gaps=None):
    """Input is previous observations plus an unlabeled, ordered set of arms."""
    if len(arms) not in (2, 3) or len({a.key for a in arms}) != len(arms):
        raise ValueError("invalid_prediction_menu")
    if gaps and (len(gaps) != len(arms) or min(gaps) != 0):
        raise ValueError("invalid_relative_driving_minutes")
    # A drive-only pick teaches no venue preference. Previews may inform a
    # later forecast but are never labels or expert-weight updates.
    samples = [row for row in history if row.indices() and not row.by_drive]
    picks = [row for row in samples if row.pick is not None]
    matching = [row for row in picks if row.weather == weather]
    pooled = ChoiceModel(samples, pooled=True)
    models = [ChoiceModel(samples)]
    if weather:
        models.append(ChoiceModel(samples, weather))
    models = [m for m in models if m.samples]
    logits = np.zeros(len(arms))
    covariance = np.zeros((len(arms), len(arms)))
    slate = np.zeros(len(arms))
    timed = np.zeros(len(arms))
    for model in models:
        x = model.features(arms, flexible)
        mean, uncertainty = _pairwise(model, x, arms)
        logits += mean
        covariance += uncertainty
        slate += _slate(model, x)
        if gaps:
            timed += _slate(model, x, arms=arms, gaps=gaps)
    bayesian, thompson = _integrate(logits, covariance)
    probabilities = {
        "pooled": _ridge([pooled] if pooled.samples else [], arms, flexible),
        "context": _ridge(models, arms, flexible),
        "pairwise": softmax(logits),
        "bayesian": bayesian,
        "thompson": thompson,
        "slate": softmax(slate),
    }
    probabilities["blend"] = _blend(matching, probabilities)
    if gaps:
        probabilities[TIMED_MODEL] = softmax(timed)
    return PickPrediction(
        prior_picks=len(picks),
        matching_picks=len(matching),
        transfer=np.round(_ridge(ChoiceModel.for_trip(samples, weather), arms, flexible), 7).tolist(),
        probabilities={key: np.round(values, 7).tolist() for key, values in probabilities.items()},
    )


def match_summary(history):
    """Only for the traveler's private preferences drawer. No live guesses."""
    hits = trials = 0
    for row in history:
        if row.pick is None or row.undone or row.by_drive or not row.prediction or not row.prediction.prior_picks:
            continue
        p = row.prediction.transfer or row.prediction.probabilities["context"]
        if p.count(max(p)) == 1:
            hits += p[row.pick] == max(p)
            trials += 1
    return {"matches": hits, "trials": trials} if trials >= 4 else None


def predict_offer(profile, offer):
    """Never delay a checked trip for a failed numerical estimate."""
    if profile.signals or profile.ratings or profile.interests or profile.chat_scores:
        return None
    arms = offered_arms(offer)
    if not arms or len({a.key for a in arms}) != len(arms):
        return None
    try:
        return predict_next(profile.relevant_choices, arms, offer.flexible, offer.weather, gaps=drive_gaps(offer))
    except (ArithmeticError, np.linalg.LinAlgError, ValueError) as exc:
        logging.getLogger(__name__).warning("Skipped next-pick prediction (%s)", type(exc).__name__)
        return None
