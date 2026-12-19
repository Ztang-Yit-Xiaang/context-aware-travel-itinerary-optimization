"""The weekly cap on paid model spend shared by the owner and public-trial visitors."""

from __future__ import annotations

import asyncio
from decimal import Decimal
from types import SimpleNamespace

import pytest

from itinerary_system.product_app.openai_copilot import OpenAICopilotAdapter, OpenAICopilotError
from itinerary_system.product_app.provider_spend import SpendLimitReached, WeeklySpendBudget, usage_cost


def _usage(input_tokens: int, output_tokens: int, cached: int = 0) -> SimpleNamespace:
    return SimpleNamespace(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        input_tokens_details=SimpleNamespace(cached_tokens=cached),
    )


def test_cost_uses_uncached_cached_and_output_rates() -> None:
    # The recorded live E2E-1 run: 7490 input, 217 output tokens cost USD 0.006594.
    assert usage_cost(_usage(7490, 217)) == Decimal("0.006594")
    assert usage_cost(_usage(1_000_000, 0, cached=1_000_000)) == Decimal("0.075000")
    assert usage_cost({"input_tokens": 0, "output_tokens": 0}) == Decimal("0")


def test_cap_blocks_new_calls_and_old_spend_leaves_the_window(tmp_path) -> None:
    now = [1_000_000.0]
    budget = WeeklySpendBudget(tmp_path / "spend.json", limit_usd=Decimal("1"), clock=lambda: now[0])
    budget.ensure_available()
    budget.record(_usage(0, 200_000))  # USD 0.90
    budget.ensure_available()
    budget.record(_usage(0, 50_000))  # USD 0.225, now over the cap
    with pytest.raises(SpendLimitReached):
        budget.ensure_available()
    # A new instance reads the same ledger: the cap survives a restart.
    again = WeeklySpendBudget(tmp_path / "spend.json", limit_usd=Decimal("1"), clock=lambda: now[0])
    assert again.spent_usd() == Decimal("1.125000")
    now[0] += 7 * 24 * 3600 + 1
    again.ensure_available()
    assert again.spent_usd() == Decimal("0")


class _FakeResponses:
    def __init__(self) -> None:
        self.calls = 0

    async def parse(self, **kwargs):
        self.calls += 1
        return SimpleNamespace(output=[], output_parsed=None, usage=_usage(0, 300_000))  # USD 1.35


def test_the_adapter_stops_paid_calls_once_the_week_is_spent(tmp_path) -> None:
    responses = _FakeResponses()
    budget = WeeklySpendBudget(tmp_path / "spend.json", limit_usd=Decimal("1"))
    adapter = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=responses), spend_budget=budget
    )
    client = adapter._require_client()
    asyncio.run(client.responses.parse(model="fake-model"))
    assert responses.calls == 1 and budget.spent_usd() == Decimal("1.350000")
    with pytest.raises(OpenAICopilotError) as raised:
        asyncio.run(client.responses.parse(model="fake-model"))
    assert raised.value.code == "copilot_weekly_budget_reached" and raised.value.http_status == 429
    assert responses.calls == 1, "no call is sent once the cap is reached"


def test_cancellation_while_waiting_to_charge_keeps_the_reservation_until_commit(tmp_path):
    from itinerary_system.product_app.provider_spend import BudgetedClient

    async def exercise():
        gate = asyncio.Lock()
        budget = WeeklySpendBudget(tmp_path / "charges.json", limit_usd=Decimal("0.10"), settlement_lock=gate)
        received = asyncio.Event()

        async def parse():
            received.set()
            return SimpleNamespace(usage=_usage(0, 1000), output=[])

        client = BudgetedClient(SimpleNamespace(responses=SimpleNamespace(parse=parse)), budget, RuntimeError)
        async with gate:
            task = asyncio.create_task(client.parse())
            await received.wait()
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            with pytest.raises(SpendLimitReached):
                budget.reserve()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert budget.spent_usd() == Decimal("0.0045")
        budget.release(budget.reserve())

    asyncio.run(exercise())


def test_concurrent_calls_cannot_all_pass_the_same_check(tmp_path) -> None:
    import asyncio

    started = []

    class SlowResponses:
        async def parse(self, **kwargs):
            started.append(kwargs)
            await asyncio.sleep(0.05)
            return SimpleNamespace(output=[], output_parsed=None, usage=_usage(0, 10_000))  # USD 0.045

    budget = WeeklySpendBudget(tmp_path / "spend.json", limit_usd=Decimal("0.25"))
    adapter = OpenAICopilotAdapter(
        model="fake-model", api_key="unused", client=SimpleNamespace(responses=SlowResponses()), spend_budget=budget
    )
    client = adapter._require_client()

    async def burst():
        return await asyncio.gather(*(client.responses.parse(model="m") for _ in range(10)), return_exceptions=True)

    results = asyncio.run(burst())
    refused = [r for r in results if isinstance(r, OpenAICopilotError)]
    # Each in-flight call holds USD 0.10. Two fit under a USD 0.25 cap; a third would hold
    # USD 0.30, and it used to start because the check ran before its own amount was added.
    assert len(started) == 2 and len(refused) == 8
    assert budget.spent_usd() <= Decimal("0.25")


def test_a_paid_reply_that_arrived_in_time_is_not_lost_while_its_charge_waits(tmp_path):
    # The deadline covers the provider wait only. A reply that arrived in time is returned
    # even when the ledger queue is slower than the deadline, instead of a timeout after payment.
    from itinerary_system.product_app.provider_spend import BudgetedClient, parse_within

    async def exercise():
        gate = asyncio.Lock()
        budget = WeeklySpendBudget(tmp_path / "charges.json", limit_usd=Decimal("1"), settlement_lock=gate)

        async def parse(**kwargs):
            return SimpleNamespace(usage=_usage(0, 1000), output=[], output_parsed="reply")

        client = SimpleNamespace(
            responses=BudgetedClient(SimpleNamespace(responses=SimpleNamespace(parse=parse)), budget, RuntimeError)
        )
        async with gate:
            call = asyncio.create_task(parse_within(client, 0.05, model="m"))
            await asyncio.sleep(0.2)
            assert not call.done()
        response = await call
        assert response.output_parsed == "reply"
        assert budget.spent_usd() == Decimal("0.0045")

    asyncio.run(exercise())


@pytest.mark.parametrize("ending", ["timeout", "cancel"])
def test_a_sent_call_that_times_out_or_is_cancelled_is_charged_its_reservation(tmp_path, ending):
    from itinerary_system.product_app.provider_spend import RESERVATION_USD, BudgetedClient, parse_within

    async def exercise():
        budget = WeeklySpendBudget(tmp_path / "charges.json", limit_usd=Decimal("1"))
        sent = asyncio.Event()

        async def parse(**kwargs):
            sent.set()
            await asyncio.sleep(10)

        client = SimpleNamespace(
            responses=BudgetedClient(SimpleNamespace(responses=SimpleNamespace(parse=parse)), budget, RuntimeError)
        )
        if ending == "timeout":
            with pytest.raises(TimeoutError):
                await parse_within(client, 0.05, model="m")
        else:
            call = asyncio.create_task(parse_within(client, 30, model="m"))
            await sent.wait()
            call.cancel()
            with pytest.raises(asyncio.CancelledError):
                await call
        assert budget.spent_usd() == RESERVATION_USD
        # The reservation itself is released: only the recorded charge remains.
        budget.release(budget.reserve())

    asyncio.run(exercise())


def test_a_lone_call_still_starts_while_any_budget_is_left(tmp_path):
    # The concurrency rule does not take the last part of the weekly budget away from a
    # single call: sequential use is admitted exactly as before.
    budget = WeeklySpendBudget(tmp_path / "spend.json", limit_usd=Decimal("0.25"))
    budget.charge(Decimal("0.24"))
    held = budget.reserve()
    with pytest.raises(SpendLimitReached):
        budget.reserve()
    budget.release(held)
    budget.charge(Decimal("0.01"))
    with pytest.raises(SpendLimitReached):
        budget.reserve()


def test_the_sdk_timeout_is_charged_like_a_local_timeout(tmp_path):
    # openai.APITimeoutError is not the built-in TimeoutError. The reservation was released
    # and nothing was recorded for a request that may have reached the provider.
    from itinerary_system.product_app.provider_spend import RESERVATION_USD, BudgetedClient

    class APIConnectionError(Exception):
        pass

    class APITimeoutError(APIConnectionError):
        pass

    try:
        from openai import APITimeoutError as SdkTimeout
    except ImportError:  # The SDK is optional; the name is what the check reads.
        SdkTimeout = APITimeoutError
    assert "APITimeoutError" in {cls.__name__ for cls in SdkTimeout.__mro__}

    async def exercise(error):
        budget = WeeklySpendBudget(tmp_path / f"{type(error).__name__}.json", limit_usd=Decimal("1"))

        async def parse(**kwargs):
            raise error

        client = BudgetedClient(SimpleNamespace(responses=SimpleNamespace(parse=parse)), budget, RuntimeError)
        with pytest.raises(type(error)):
            await client.parse(model="m")
        budget.release(budget.reserve())  # The reservation itself was released.
        return budget.spent_usd()

    assert asyncio.run(exercise(APITimeoutError("timed out"))) == RESERVATION_USD
    # A connection that was refused never reached the provider and is not charged.
    assert asyncio.run(exercise(APIConnectionError("refused"))) == Decimal(0)


def test_a_failed_ledger_write_never_replaces_the_reply_or_the_cancellation(tmp_path):
    from itinerary_system.product_app.provider_spend import RESERVATION_USD, BudgetedClient

    async def exercise():
        budget = WeeklySpendBudget(tmp_path / "charges.json", limit_usd=Decimal("0.10"))
        broken = [True]
        write = budget.charge

        def charge(cost):
            if broken[0]:
                raise OSError("ledger unavailable")
            return write(cost)

        budget.charge = charge
        calls = []
        sent = asyncio.Event()

        async def parse(**kwargs):
            calls.append(kwargs)
            if kwargs.get("hang"):
                sent.set()
                await asyncio.sleep(30)
            return SimpleNamespace(usage=_usage(0, 1000), output=[], output_parsed="reply")

        client = BudgetedClient(SimpleNamespace(responses=SimpleNamespace(parse=parse)), budget, RuntimeError)
        # The paid reply is returned; raising the ledger error made the caller ask again.
        response = await client.parse(model="m")
        assert response.output_parsed == "reply" and len(calls) == 1
        assert budget.spent_usd() == Decimal("0.0045")
        # A cancelled call is still a cancellation, and its held amount still counts.
        call = asyncio.create_task(client.parse(model="m", hang=True))
        await sent.wait()
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
        assert budget.spent_usd() == Decimal("0.0045") + RESERVATION_USD
        # The pending amounts hold the cap in this process although nothing was written.
        assert not (tmp_path / "charges.json").exists()
        with pytest.raises(RuntimeError):
            await client.parse(model="m")
        assert len(calls) == 2
        # The next charge that can be written records the pending amounts with it, once.
        broken[0] = False
        write(Decimal("0.001"))
        assert budget.spent_usd() == Decimal("0.0045") + RESERVATION_USD + Decimal("0.001")
        again = WeeklySpendBudget(tmp_path / "charges.json", limit_usd=Decimal("1"))
        assert again.spent_usd() == Decimal("0.0045") + RESERVATION_USD + Decimal("0.001")

    asyncio.run(exercise())
