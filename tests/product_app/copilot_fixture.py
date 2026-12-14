"""Validated, offline dialogue responses for Copilot service tests."""

from typing import Literal

from itinerary_system.product_app.copilot_answers import TravelTurn


def travel_turn(action: Literal["discuss", "edit_request"], answer: str = "") -> TravelTurn:
    return TravelTurn(
        answer=answer,
        action=action,
        tastes=[],
        stop_ids=[],
        day_ids=[],
        target_stop_id=None,
        destination_day=None,
        place_name=None,
        minutes=None,
        radius_km=None,
        requested_topic=None,
        another=False,
    )
