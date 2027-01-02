"""Copilot conversation methods of the product service."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from copy import deepcopy
from dataclasses import replace
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from .candidate_discovery import POICandidateDiscoveryError
from .conversations import ConversationError
from .copilot import (
    CopilotAdapter,
    CopilotContractError,
    DeterministicCopilotAdapter,
    explicit_visit_change,
    forged_request,
    keep_original_request,
    matched_known_place,
    validate_copilot_interpretation,
)
from .copilot_answers import (
    answer_plan_question,
    answered,
    build_trip_facts,
    demo_visit_turn,
    dialogue_edit,
    draft_facts,
    following_visit_request,
    local_answer,
    looks_like_plan_question,
    named_map_visit,
    preview_save_answer,
    read_travel_turn,
    recorded_question,
    registered_day_swap,
    replacement_question,
)
from .copilot_fidelity import faithful_to_message, named_edit_batch
from .copilot_memory import bound_records, context_binding, derive_memory, empty_memory, project_capabilities
from .copilot_place_translation import resolve_registered_names
from .copilot_prompt import PROMPT_VERSION, prompt_sha256
from .copilot_relative_duration import planned_visit_minutes, relative_duration_mismatch, resolve_relative_duration
from .copilot_steps import StepOperation, StepOutcomeUnknown, StepRecordUnavailable, StepScope, running_operation
from .draft_compiler import CANONICAL_OPERATIONS
from .models import (
    ConversationV1,
    CopilotContextV2,
    CopilotIntentV1,
    CopilotInterpretationV1,
    CopilotTurnV1,
    ProductSession,
)
from .persistence import run_blocking_to_completion
from .poi_catalog import POICatalogError, ProductPOICatalogV1
from .proposal_evidence import (  # noqa: F401  (re-exported: callers import these from here)
    ALL_ROLE_VALUES,
    EVALUATED_STOP_ROLES,
    _accounting_evidence_without_identity,
    _attach_role_proposal_evidence,
    _attach_time_window_proposal_evidence,
    _canonical_duration_record,
    _canonical_time_window_record,
    _clock_minutes,
    _copilot_name_aliases,
    _copilot_plan_place,
    _expected_role_constraint_warning_codes,
    _expected_role_owner_strength,
    _first_plan_field,
    _plan_clock_minute,
    _plan_opening_window,
    _role_changes_match_states,
    _role_only_selected_stop_change,
    _role_states_match_plan,
    _time_window_changes_match_traces,
    _time_window_traces_match_plan,
    _valid_clock,
    _valid_clock_minute_number,
    _valid_duration_change,
    _valid_duration_cost_policy,
    _valid_duration_minutes,
    _valid_finite_number,
    _valid_nonnegative_finite,
    _valid_role_change,
    _valid_role_cost_policy,
    _valid_time_window_change,
    _valid_time_window_cost_policy,
    _valid_time_window_route_evidence,
    _valid_time_window_schedule_accounting,
    _valid_time_window_trace,
)
from .proposal_integrity import (  # noqa: F401  (re-exported: callers import these from here)
    _attach_role_proposal_integrity,
    _draft_content_hash,
    _replay_direct_certificate_with_persisted_timestamp,
    _replay_role_certificate_with_persisted_timestamp,
    _verify_role_proposal_integrity,
)
from .service_support import (  # noqa: F401  (re-exported: callers import these from here)
    CopilotServiceError,
    _ineligible_message,
    _over_time_limit_message,
    _parent_stops_by_id,
    _relineage_geography_plan,
    _route_endpoint,
    _route_projection,
    _StoredSnapPreview,
    _unsafe_stop_fixes,
    _utc_now,
    _weekly_spend_budget,
)
from .travel_preferences import (
    CatalogPin,
    PreferenceEvent,
    VisitOffer,
    dialogue_evidence,
    nearby_reply,
    personal_statement,
    preference_control,
    preference_reply,
)
from .trip_brief import personal_brief, plan_from_text
from .trip_planning import duration_only_trip_request, planning_limits_summary

if TYPE_CHECKING:
    from .config import ProductRuntimeConfig


class CopilotServiceMixin:
    def copilot_context(
        self,
        session: ProductSession,
        *,
        view: dict[str, Any] | None = None,
        dispatch_records: tuple[dict[str, Any], ...] | None = None,
    ) -> CopilotContextV2:
        view = self.workspace_view_for_session(session, read_only_geography=True) if view is None else view
        pointer = view["accepted_plan_pointer"]
        accepted = self.acceptance.plan_repository.load(session.accepted_plan_id).to_record(include_content_hash=True)
        if (
            pointer["accepted_plan_id"] != accepted["plan_id"]
            or pointer["accepted_plan_content_hash"] != accepted["content_hash"]
        ):
            raise CopilotServiceError("copilot_result_context_stale", 409)
        capabilities = view["draft_capabilities"]
        stop_ids = tuple(accepted["sequence"])
        days = tuple(row["day"] for row in accepted["ordered_days"])
        segment_ids = tuple(
            sorted(
                {
                    str(feature["properties"]["route_leg_id"])
                    for plan in view["geography"]["plans"]
                    if plan.get("plan_id") == accepted["plan_id"]
                    for feature in plan.get("validated_legs", {}).get("features", [])
                    if feature.get("properties", {}).get("route_leg_id")
                }
            )
        )
        candidate_ids = tuple(
            sorted(
                str(row["candidate_id"])
                for row in capabilities.get("candidate_choices") or ()
                if isinstance(row, dict) and row.get("candidate_id")
            )
        )
        proposal = self._decision_safe_proposal(session.proposal)
        visit_minutes = planned_visit_minutes(view, accepted["plan_id"])
        projected = project_capabilities(
            capabilities,
            typed_capabilities=view["typed_edit_capabilities"],
            stop_positions=tuple(
                {
                    "stop_id": stop,
                    "day": day["day"],
                    "sequence_index": index,
                    "visit_minutes": visit_minutes.get(stop),
                }
                for day in accepted["ordered_days"]
                for index, stop in enumerate(day["stop_ids"])
            ),
            registered_repair_current=(self._bundles[session.run_id].parent_plan["plan_id"] == accepted["plan_id"]),
        )
        projected["candidate_replacements"] = tuple(
            row for row in projected["candidate_replacements"] if row["replaces_stop_id"] in stop_ids
        )
        context = CopilotContextV2(
            run_id=session.run_id,
            trip_id=session.trip_id,
            session_id=session.session_id,
            session_revision=session.revision,
            accepted_plan_id=session.accepted_plan_id,
            selected_day=session.selected_day if session.selected_day in days else None,
            selected_stop_id=session.selected_stop_id if session.selected_stop_id in stop_ids else None,
            selected_segment_id=session.selected_segment_id if session.selected_segment_id in segment_ids else None,
            selected_candidate_id=session.selected_candidate_id,
            selected_alternative_id=session.selected_alternative_id,
            draft_operations=tuple(
                {
                    "type": operation.type,
                    "target": operation.target,
                    "parameters": deepcopy(operation.parameters),
                }
                for operation in session.draft
            ),
            evaluated_proposal=proposal,
            allowed_stop_ids=stop_ids,
            allowed_candidate_ids=candidate_ids,
            allowed_days=days,
            allowed_segment_ids=segment_ids,
            allowed_alternative_ids=tuple(sorted(self.valid_alternatives(session.run_id))),
            known_places=self._copilot_known_places(session.run_id, capabilities, accepted),
            accepted_plan_content_hash=accepted["content_hash"],
            capabilities=projected,
            conversation_memory=empty_memory(accepted["plan_id"], accepted["content_hash"]),
        )
        if dispatch_records is None:
            conversation = self._conversation_for(session)
            dispatch_records = self.conversations.dispatch_history(conversation.conversation_id, session.session_id)
        return replace(context, conversation_memory=derive_memory(context, dispatch_records))

    def _copilot_known_places(
        self, run_id: str, capabilities: dict[str, Any], accepted_plan: dict[str, Any]
    ) -> tuple[dict[str, Any], ...]:
        """Build a bounded name-aware place universe without a feasibility claim."""

        self.load(run_id)
        records: dict[str, tuple[int, dict[str, Any]]] = {}
        names: dict[str, str] = {}

        def add(record: dict[str, Any], priority: int) -> None:
            normalized_name = " ".join(str(record["name"]).casefold().split())
            prior_id = names.get(normalized_name)
            if prior_id is not None and records[prior_id][0] > priority:
                return
            if prior_id is not None:
                records.pop(prior_id, None)
            prior = records.get(str(record["place_id"]))
            if prior is not None and prior[0] > priority:
                return
            records[str(record["place_id"])] = (priority, record)
            names[normalized_name] = str(record["place_id"])

        manifest = (
            self.registry.repository_root
            / "configs"
            / "product_poi_catalogs"
            / "california_statewide"
            / "manifest.json"
        )
        try:
            statewide = ProductPOICatalogV1.load(manifest)
        except POICatalogError as exc:
            raise CopilotServiceError("statewide_poi_catalog_invalid", 503) from exc
        for place in statewide.places:
            add(
                {
                    "place_id": place.place_id,
                    "name": place.name,
                    "aliases": place.aliases,
                    "categories": place.place_categories,
                    "region_id": place.region_id,
                    "route_status": "discovery_only_route_validation_required",
                },
                0,
            )

        accepted_ids: set[str] = set()
        for stop in accepted_plan.get("selected_stops") or ():
            record = _copilot_plan_place(stop, route_status="accepted_stop")
            if record is not None:
                accepted_ids.add(str(record["place_id"]))
                add(record, 3)
        for evidence_bundle in self._evidence_bundles.get(run_id, {}).values():
            for stop in evidence_bundle.child_plan.get("selected_stops") or ():
                record = _copilot_plan_place(stop, route_status="registered_route_candidate")
                if record is not None and record["place_id"] not in accepted_ids:
                    add(record, 2)
        for choice in capabilities.get("candidate_choices") or ():
            if not isinstance(choice, dict):
                continue
            candidate_id = choice.get("candidate_id")
            label = choice.get("label")
            if isinstance(candidate_id, str) and candidate_id and isinstance(label, str) and label:
                add(
                    {
                        "place_id": candidate_id,
                        "name": label,
                        "aliases": _copilot_name_aliases(label),
                        "categories": ("registered_candidate",),
                        "region_id": None,
                        "route_status": "registered_route_candidate",
                    },
                    2,
                )
        return tuple(record for _, record in sorted(records.values(), key=lambda item: str(item[1]["place_id"])))

    def read_conversation(self, session: ProductSession) -> ConversationV1:
        return self._conversation_for(session)

    def conversation_payload(self, session, conversation):
        return {
            "conversation": conversation.public_dict(),
            "session": session.public_dict(),
            "preferences": self._preference_summary(session, conversation),
        }

    def _preference_summary(self, session, conversation):
        from .choice_prediction import match_summary

        profile = self.conversations.travel_profile(session.session_id, conversation)
        summary = profile.summary()
        if matches := match_summary(profile.choices):
            summary["choice_matches"] = matches
        return {**summary, "scope": "account" if self.conversations.account_preferences else "session"}

    async def new_chat(self, session, expected_revision, conversation_id):
        async with self._copilot_locks.setdefault(session.session_id, asyncio.Lock()):
            return await run_blocking_to_completion(self._new_chat, session, expected_revision, conversation_id)

    def _new_chat(self, session, expected_revision, conversation_id):
        with self.workspace._lock:
            self.workspace.expect_revision(session, expected_revision)
            current = self._conversation_for(session)
            if current.conversation_id != conversation_id:
                raise CopilotServiceError("conversation_session_mismatch", 409)
            self.conversations.travel_profile(session.session_id, current)
            if not current.turns:
                return self.conversation_payload(session, current)
            fresh = self.conversations.get_or_create(replace(session, conversation_id=None))
            self.workspace.bind_conversation_id(
                session, fresh.conversation_id, replacing=conversation_id, expected_revision=expected_revision
            )
            return self.conversation_payload(session, fresh)

    async def interpret_copilot_message(
        self,
        *,
        session_id: str,
        mutation_token: str | None,
        expected_revision: int,
        client_message_id: str,
        message: str,
        expected_conversation_id: str | None = None,
        retry_of: str | None = None,
        retry_generation: int | None = None,
    ) -> dict[str, Any]:
        """Interpret one message. ``retry_of`` continues an earlier message's operation.

        A retry reuses every model step that operation finished. ``retry_generation`` is the
        confirmation count the traveler saw (see ``copilot_message_status``); a step with no
        known result is sent again only while that count still holds.
        """
        lock = self._copilot_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            # The session, conversation and dispatch files are read and written (with fsync and
            # a thread lock that can wait) in worker threads, never on the event loop. Each step
            # runs to completion even if the request is cancelled, so a hosting boundary never
            # rolls back while a thread is still writing. Only the model calls run on the loop.
            began = await run_blocking_to_completion(
                self._begin_copilot_turn,
                expected_conversation_id=expected_conversation_id,
                session_id=session_id,
                mutation_token=mutation_token,
                expected_revision=expected_revision,
                client_message_id=client_message_id,
                message=message,
                retry_of=retry_of,
            )
            if isinstance(began, dict):
                return began
            (
                session,
                conversation,
                view,
                context,
                history,
                draft_capabilities,
                registered_repair_current,
                reservation,
                created_at,
                profile,
            ) = began
            failure = {
                "session_id": session_id,
                "mutation_token": mutation_token,
                "expected_revision": expected_revision,
                "conversation_id": conversation.conversation_id,
                "client_message_id": client_message_id,
                "message": message,
                "created_at": created_at,
            }
            if self.copilot is None:
                code = self.copilot_unavailable_code or "copilot_provider_unavailable"
                return await run_blocking_to_completion(
                    self._persist_failed_turn_and_raise, **failure, provider="openai", model=None, code=code
                )

            # Every model request of this turn is registered before it is sent, and a step this
            # operation already finished is read from its record instead of being sent again.
            operation = StepOperation(
                self.copilot_steps,
                self._copilot_step_scope(session, conversation.conversation_id),
                root=client_message_id,
                message=client_message_id,
                resend=False,
            )
            steps = running_operation(operation)
            steps.__enter__()
            try:
                operation.root, operation.resend = await run_blocking_to_completion(
                    self.copilot_steps.join, operation.scope, client_message_id, retry_of, retry_generation
                )
                # Resolve complete, named visit instructions before a preference
                # or plan-question classifier can turn them into a discussion.
                refined = self._refine_visit_time(context, history, message)
                direct = explicit_visit_change(context, message) or replacement_question(context, message)
                brief = personal_brief(message)
                from .choice_learning import trip_setting
                from .openai_copilot import direct_map_reply
                from .route_options import route_pick, route_request, suggest_routes
                from .worship import asks_about_worship, worship_reply

                profile.setting = trip_setting(message, () if brief is not None else history)
                if refused := forged_request(message):
                    interpretation, preference_event = refused, None
                elif brief is not None and asks_about_worship(brief) and self.copilot.provider_name == "openai":
                    interpretation, preference_event = await worship_reply(
                        self, session, context, brief, new_trip_profile=profile
                    )
                elif brief is not None:
                    interpretation, preference_event = await plan_from_text(
                        self.copilot, profile, brief, root=self.registry.repository_root
                    )
                elif route_reply := route_pick(session, profile, message):
                    note, preference_event = route_reply
                    interpretation = answered(context, note)
                elif (route_query := route_request(message)) is not None:
                    compiler = await run_blocking_to_completion(self.compiler_for_session, session)
                    note, preference_event = await run_blocking_to_completion(
                        suggest_routes, compiler, session, profile, route_query, bool(re.search(r"[一-鿿]", message))
                    )
                    interpretation = answered(context, note)
                elif refined is not None:
                    interpretation, preference_event = refined
                elif direct is not None and (
                    direct.state != "clarification_required"
                    or self.copilot.provider_name != "openai"
                    or not personal_statement(message)
                    or matched_known_place(context, message, route_status="accepted_stop")
                ):
                    interpretation, preference_event = direct, None
                elif (
                    direct is None
                    and isinstance(context, CopilotContextV2)
                    and (local := direct_map_reply(context, message))
                ):
                    interpretation, preference_event = local, None
                elif self.copilot.provider_name == "openai":
                    public_stops = None
                    if asks_about_worship(message):
                        public_stops = await worship_reply(self, session, context, message)
                    interpretation, preference_event = public_stops or await self._travel_dialogue(
                        session, view, context, history, profile, message, clarification=direct
                    )
                else:
                    # "30 more minutes at X" needs X's current visit length, which only
                    # the accepted plan knows; it resolves locally to an exact total.
                    interpretation = await resolve_relative_duration(context, history, message)
                    preference_event = None
                    if interpretation is None:
                        interpretation, preference_event = await self._demo_visit(
                            session, view, context, history, profile, message
                        )
                    if interpretation is None:
                        interpretation, preference_event = await preference_reply(
                            self.copilot,
                            context,
                            profile,
                            message,
                            lambda day, radius, area: run_blocking_to_completion(
                                self._nearby_picks, session, view, context, profile, day, radius, area
                            ),
                        )
                    if interpretation is None and (
                        looks_like_plan_question(message) or recorded_question(context, message)
                    ):
                        # Questions are answered from the same view the page renders and
                        # never reach the draft pipeline; an edit phrased as a question
                        # falls through (None) to typed interpretation below.
                        facts = await run_blocking_to_completion(
                            self._copilot_trip_facts, session, view, context, profile
                        )
                        interpretation = await answer_plan_question(
                            self.copilot,
                            profile=profile,
                            context=context,
                            history=history,
                            message=message,
                            facts=facts,
                        )
                    if interpretation is None:
                        interpretation = await self.copilot.interpret(
                            context=context,
                            history=history,
                            message=message,
                        )
                        # Any parser, local or model, must not read "20 minutes past the plan" as 20.
                        interpretation = relative_duration_mismatch(context, message, interpretation) or interpretation
                interpretation = validate_copilot_interpretation(
                    context=context,
                    interpretation=interpretation,
                )
                interpretation = self._capability_checked_copilot(
                    interpretation,
                    draft_capabilities,
                    registered_repair_current=registered_repair_current,
                )
            except asyncio.CancelledError:
                await run_blocking_to_completion(
                    self._abandon_copilot_dispatch,
                    reservation,
                    conversation,
                    session,
                    client_message_id=client_message_id,
                    message=message,
                )
                raise
            except StepOutcomeUnknown:
                # A step of this operation was sent before and has no known result. It is not
                # sent again here; the traveler may confirm a retry of that step.
                return await run_blocking_to_completion(
                    self._persist_failed_turn_and_raise,
                    **failure,
                    provider=self.copilot.provider_name,
                    model=getattr(self.copilot, "model", None),
                    code="copilot_outcome_unknown",
                )
            except StepRecordUnavailable:
                # The request that could not be registered was not sent.
                return await run_blocking_to_completion(
                    self._persist_failed_turn_and_raise,
                    **failure,
                    provider=self.copilot.provider_name,
                    model=getattr(self.copilot, "model", None),
                    code="copilot_step_record_unavailable",
                )
            except Exception as exc:  # provider/contract details are normalized below
                code = self._copilot_error_code(exc)
                return await run_blocking_to_completion(
                    self._persist_failed_turn_and_raise,
                    **failure,
                    provider=self.copilot.provider_name,
                    model=getattr(self.copilot, "model", None),
                    code=code,
                )
            finally:
                steps.__exit__(None, None, None)
            return await run_blocking_to_completion(
                self._finish_copilot_turn,
                interpretation,
                preference_event=preference_event,
                session_id=session_id,
                mutation_token=mutation_token,
                expected_revision=expected_revision,
                conversation_id=conversation.conversation_id,
                client_message_id=client_message_id,
                message=message,
                created_at=created_at,
            )

    async def _travel_dialogue(self, session, view, context, history, profile, message, *, clarification=None):
        if clarification is None:
            control = preference_control(context, profile, message)
            if control[0] is not None:
                return control
            keep = keep_original_request(message)
            if keep:
                return keep, None
            # The existing length parser needs no provider classification.
            # Leave follow-ups in dialogue since a prior turn may name a destination.
            if not history and (resize := duration_only_trip_request(context, message)):
                return resize, None

        from .indoor_options import comparison_reply, current_options, numbered_pick

        options = current_options(session, profile)
        if options and numbered_pick(message):
            note, event = comparison_reply(profile, None, message)
            return answered(context, note), event

        # A typed batch cannot represent an extra answer. Split only a
        # complete, answerable fact from a self-contained edit request. The
        # full turn already passed the forged-request guard and stays in chat.
        parts = re.split(r"(?<=[?？])\s*", message.strip(), maxsplit=1)
        question, request = None, message
        if clarification is None and len(parts) == 2 and parts[1] and recorded_question(context, parts[0]):
            if bound := following_visit_request(context, parts[0], parts[1]):
                question, request = parts[0], bound
        # Use the typed reader once for explicit batches and day-bound swaps.
        # Keep questions and feedback in dialogue.
        batch = False
        named_visit = None
        if isinstance(context, CopilotContextV2) and clarification is None:
            named_request = resolve_registered_names(context, request)
            batch = named_edit_batch(context, named_request)
            if not looks_like_plan_question(request):
                day_swap = not batch and not question and registered_day_swap(context, named_request)
                if batch or day_swap:
                    action = re.sub(r"^\s*(?:I want to |I'd like to |请帮我|請幫我)", "", request, flags=re.I)
                    if not personal_statement(action):
                        answer = None
                        if question:
                            facts = await run_blocking_to_completion(
                                self._copilot_trip_facts, session, view, context, profile, True
                            )
                            answer = local_answer(context, facts, question)
                        # Use locally bound aliases for exact swaps. The conversation keeps the user's words.
                        edit = request if answer else message
                        result = await self.copilot.interpret(
                            context=context, history=history, message=named_request if day_swap else edit
                        )
                        if result.state == "proposal_ready" and len(result.intents) == 1:
                            (intent,) = result.intents
                            if intent.type == "replace_nearby":
                                # The typed pair determines both map layers, even if the model highlighted only one.
                                highlights = DeterministicCopilotAdapter._operation_highlights(context, intent)
                                result = replace(result, highlights=highlights)
                        if answer and result.state in {"proposal_ready", "clarification_required"}:
                            result = self._with_recorded_answer(question, answer, result)
                        return result, None
                elif not question:
                    relative = await resolve_relative_duration(context, history, named_request)
                    if relative is not None:
                        return relative, None
                elif not personal_statement(request):
                    named_visit = matched_known_place(context, named_request, route_status="accepted_stop")

        recorded = clarification is None and recorded_question(context, message)
        facts = await run_blocking_to_completion(self._copilot_trip_facts, session, view, context, profile, recorded)
        if clarification is None and (
            reply := preview_save_answer(context, message, facts.get("current_preview"), session.proposal)
        ):
            return reply, PreferenceEvent(comparison_ref=profile.comparison[0]) if options else None
        if recorded and (reply := local_answer(context, facts, message)) is not None:
            if context.draft_operations:
                scope = (
                    "已儲存的行程（不含草稿）" if re.search(r"[一-鿿]", message) else "Saved trip (before your draft)"
                )
                reply = replace(reply, assistant_message=f"{scope} · {reply.assistant_message}")
            return reply, PreferenceEvent(comparison_ref=profile.comparison[0]) if options else None
        if options:
            facts["current_options"] = options
        # A leading saved fact has already been answered. Give both readers
        # the same remaining instruction when it names its own stop. Keep the
        # whole message for pronouns, follow-up questions and personal feedback.
        instruction = message
        lead = local_answer(context, facts, question) if question else None
        if lead and named_visit:
            relative = await resolve_relative_duration(context, history, named_request)
            if relative is not None:
                return self._with_recorded_answer(question, lead, relative), None
            instruction = request
            facts["answered_trip_question"] = lead.assistant_message
        if isinstance(context, CopilotContextV2) and not batch and not question and clarification is None:
            # A traveler can choose an entrance in the editor. Only a label
            # grounded on the local map can avoid the general dialogue reader.
            if named := named_map_visit(context, history, message):
                reply, visit = await run_blocking_to_completion(
                    self._dialogue_visit,
                    session,
                    view,
                    context,
                    profile,
                    facts,
                    named,
                    bool(re.search(r"[一-鿿]", message)),
                    map_only=True,
                )
                if visit and visit.place_id in {
                    "map_label",
                    "park_entry",
                    "map_search",
                    "explore_label",
                    "community_label",
                }:
                    if named.answer:
                        reply = replace(reply, assistant_message=f"{named.answer} {reply.assistant_message}")
                    return reply, PreferenceEvent(visit=visit)
        reading = await read_travel_turn(self.copilot, context, history, instruction, facts, profile)
        if reading and getattr(reading, "routes", None) and not clarification and not question:
            from .route_options import grounded_request, suggest_routes

            if route_query := grounded_request(reading, message, context):
                compiler = await run_blocking_to_completion(self.compiler_for_session, session)
                note, event = await run_blocking_to_completion(
                    suggest_routes, compiler, session, profile, route_query, bool(re.search(r"[一-鿿]", message))
                )
                return answered(context, note), event
        if (
            options
            and reading
            and reading.option_reply
            and reading.action == "discuss"
            and not reading.public_search
            and not reading.indoor
        ):
            note, event = comparison_reply(profile, reading, message)
            return answered(context, note), event
        if reading and reading.indoor and reading.action == "discuss" and not reading.offline_only:
            from .indoor_options import suggest_indoor

            compiler = await run_blocking_to_completion(self.compiler_for_session, session)
            note, event = await suggest_indoor(
                self.copilot,
                compiler,
                session,
                profile,
                reading.indoor.grounded(message, history, has_options=bool(options)),
                facts.get("visitor_forecast"),
                dialogue_evidence(reading, message),
                bool(re.search(r"[一-鿿]", message)),
                reading.public_search,
            )
            return answered(context, note), event
        if clarification is not None:
            # "Whenever we travel we skip ..." can describe a taste. Only a
            # grounded, read-only discussion can resolve an ambiguous edit.
            if (
                reading
                and reading.action == "discuss"
                and not (
                    reading.target_stop_id or reading.destination_day or reading.place_name or reading.public_search
                )
            ):
                event = dialogue_evidence(reading, message)
                if event:
                    return answered(context, reading.answer, day_ids=reading.day_ids, stop_ids=reading.stop_ids), event
            return clarification, None
        if not reading:
            # An unreadable model response cannot authorize even a partial proposal.
            return local_answer(context, facts, message) or answered(
                context,
                "這次沒能讀取完整回答，請再試一次。"
                if re.search(r"[\u3400-\u9fff]", message)
                else "I couldn't read the full answer. Please try again.",
            ), None
        action = reading.action
        if action == "replace_visit" and not batch and not reading.separate_question:
            # A search suggestion can repeat a short name that is already
            # routable for this exact stop. Re-read the traveler's complete
            # request, never a provider-supplied place or a previous search.
            swap = demo_visit_turn(context, (), resolve_registered_names(context, message))
            if swap and swap.action == "replace_registered" and swap.target_stop_id == reading.target_stop_id:
                action = swap.action
                reading = reading.model_copy(
                    update=dict(action=action, place_name=swap.place_name, minutes=None, public_search=None)
                )
        if batch and action in ("set_minutes", "adjust_minutes", "move", "remove", "replace_registered"):
            action = "edit_request"
        zh = bool(re.search(r"[\u3400-\u9fff]", message))
        if action == "outside_plan":
            return answered(
                context,
                "目前還沒有實作加州以外的整趟行程規劃。"
                if zh
                else "Planning a full trip outside California isn't implemented yet.",
            ), None
        if action == "off_topic":
            return answered(context, reading.answer), None

        from .travel_preferences import reaction_event
        from .travel_research import discover, last_result

        event = reaction_event(profile, context.accepted_plan_id, reading, message, dialogue_evidence(reading, message))
        answer = reading.answer
        if not answer.strip() and action == "discuss" and event and event.reaction:
            if event.reaction.value > 0:
                answer = (
                    "聽起來這個地方很合你的心意。行程尚未更改。"
                    if zh
                    else "Sounds like a good fit. Your trip is unchanged."
                )
            else:
                answer = (
                    "那我們可以看看其他選擇。行程尚未更改。"
                    if zh
                    else "Let's look for a different fit. Your trip is unchanged."
                )
        reply = answered(context, answer, day_ids=reading.day_ids, stop_ids=reading.stop_ids)
        prior = last_result(history, context.accepted_plan_id) if reading.use_last_result else None
        search = None if reading.offline_only else reading.public_search
        finding = None
        # Rank with this reply immediately. Only the completed turn is persisted,
        # from a fresh profile. A failed lookup cannot double-count feedback.
        if event and search and action in ("discuss", "add_visit", "replace_visit"):
            profile.learn_topics(event)
            profile.apply_reward(profile.previous_pick(context.accepted_plan_id), event)
        if prior and action in ("add_visit", "replace_visit"):
            finding = (prior, "")
        elif search and action in ("discuss", "add_visit", "replace_visit"):
            finding = await discover(self.copilot, search, profile, zh, context.accepted_plan_id)
        if finding:
            event = event.model_copy(update={"research": finding[0]}) if event else PreferenceEvent(research=finding[0])
        if search and not finding and action == "discuss":
            return answered(
                context,
                "沒有查到可引用的資料。請提供更具體的景點或城市，行程未變。"
                if zh
                else "I couldn't verify a source for that. A venue or city would help. Your trip is unchanged.",
            ), event
        if action == "discuss":
            if finding:
                return answered(context, finding[1], day_ids=reading.day_ids, stop_ids=reading.stop_ids), event
            # A practical follow-up (e.g. parking) need not repeat the card
            # number. Retain this conversation's still-valid menu without
            # granting a reward or reviving an old plan after an edit.
            if options and not event and not reading.public_search and not reading.indoor:
                event = PreferenceEvent(comparison_ref=profile.comparison[0])
            if instruction != message:
                reply = self._with_recorded_answer(question, lead, reply)
            return reply, event

        if action == "nearby":
            last = profile.last_pick if reading.another else None
            if last and last.plan_id != context.accepted_plan_id:
                last = None
            focus = reading.target_stop_id or (last.focus if last else None)
            focus_day = next((d["day"] for d in facts["days"] if any(s["stop_id"] == focus for s in d["stops"])), None)
            if focus_day:
                context = replace(context, selected_stop_id=focus, selected_segment_id=None)
            day = reading.destination_day if reading.destination_day is not None else focus_day or context.selected_day
            radius = reading.radius_km if reading.radius_km is not None else (last.radius_km if last else 5)
            area = last.search_area if last else "visitor_area"
            # A reaction to this pick is separate from asking to revisit a past favorite.
            quote = (reading.previous_favorite_quote or "").strip().strip('"“”「」')
            recall = quote and quote in message and not (reading.pick_response and quote in reading.pick_response.quote)
            web_reply = []

            async def public_search(event):
                found = await discover(self.copilot, search, profile, zh, context.accepted_plan_id)
                if not found:
                    return None
                event = event.model_copy(update={"research": found[0]}) if event else PreferenceEvent(research=found[0])
                note = " 尚未核實是否在搜尋半徑內。" if zh else " Distance from your stop is unverified."
                web_reply.append(True)
                return answered(context, found[1] + note, day_ids=[day]), event

            result, event = await nearby_reply(
                context,
                profile,
                message,
                lambda day, radius, area: run_blocking_to_completion(
                    self._nearby_picks, session, view, context, profile, day, radius, area
                ),
                day,
                radius,
                area,
                reading.another,
                reading.requested_topic,
                event,
                adapter=self.copilot,
                criteria=reading.nearby_criteria,
                basis="prior_positive" if recall else reading.nearby_basis,
                search=public_search if search else None,
            )
            # The inventory decides the pick. A first-pass guess could name
            # another destination and disagree with both the pin and feedback.
            if web_reply or not reading.separate_question:
                return result, event
        elif action in ("add_visit", "replace_visit"):
            result, visit = await run_blocking_to_completion(
                self._dialogue_visit,
                session,
                view,
                context,
                profile,
                facts,
                reading,
                zh,
                finding[0] if finding else None,
            )
            if (
                not search
                and not finding
                and visit
                and visit.place_id == "manual"
                and visit.manual_name
                and not reading.offline_only
            ):
                found = await discover(
                    self.copilot, visit.manual_name + ", California", profile, zh, context.accepted_plan_id
                )
                if found:
                    finding = found
                    event = (
                        event.model_copy(update={"research": found[0]}) if event else PreferenceEvent(research=found[0])
                    )
                    result, visit = await run_blocking_to_completion(
                        self._dialogue_visit, session, view, context, profile, facts, reading, zh, found[0]
                    )
            if visit:
                event = event.model_copy(update={"visit": visit}) if event else PreferenceEvent(visit=visit)
            if finding:
                return answered(
                    context,
                    (finding[1] + "\n\n" + result.assistant_message).strip(),
                    day_ids=[visit.day] if visit else [],
                ), event
        elif action in ("set_minutes", "adjust_minutes", "move", "remove", "replace_registered"):
            result = dialogue_edit(context, reading, facts, message)
        else:
            # Multi-step requests still go through the whole-request compiler. Never
            # turn one clause of an unsupported compound request into a draft.
            result = await resolve_relative_duration(context, history, instruction)
            if result is None:
                result = await self.copilot.interpret(context=context, history=history, message=instruction)
                result = relative_duration_mismatch(context, instruction, result) or result

        if result is None:
            return reply, event
        if lead and result.state in {"proposal_ready", "clarification_required"}:
            if (
                named_visit
                and any(i.type == "set_stop_duration" for i in result.intents)
                and not faithful_to_message(context, named_request, [i.as_dict() for i in result.intents])
            ):
                name = named_visit["name"]
                clarify = f"想在 {name} 停留多久？" if zh else f"How long should the visit to {name} be?"
                result = CopilotInterpretationV1(
                    state="clarification_required",
                    assistant_message=clarify,
                    intents=(CopilotIntentV1(type="request_clarification", clarification_question=clarify),),
                )
            return self._with_recorded_answer(question, lead, result), event
        # The map card is the source of timing and eligibility. Keep the model's
        # answer to any separate travel question, regardless of its language.
        if (
            event
            and event.visit
            and not reading.separate_question
            and not looks_like_plan_question(message)
            and not re.search(r"[?？]", message)
        ):
            return result, event
        if (
            reading.answer.strip()
            and result.state != "permission_required"
            and (reading.separate_question or result.state == "answered")
        ):
            copy = reply.assistant_message + "\n\n" + result.assistant_message
            if len(copy) <= 4000:
                result = replace(result, assistant_message=copy)
        return result, event

    @staticmethod
    def _with_recorded_answer(question, answer, result):
        scope = "已儲存的行程" if re.search(r"[\u3400-\u9fff]", question) else "Saved trip"
        text = f"{scope} · {answer.assistant_message}\n\n{result.assistant_message}"
        return replace(result, assistant_message=text) if len(text) <= 4000 else result

    def _refine_visit_time(self, context, history, message):
        """A length reply before map review belongs to the suggested stop, not the one it replaces."""
        if not history:
            return None
        offer = (history[-1].preference_event or {}).get("visit")
        if (
            not offer
            or not offer.get("replace_id")
            or offer["plan_id"] != context.accepted_plan_id
            or offer["replace_id"] not in context.allowed_stop_ids
        ):
            return None
        duration = re.fullmatch(
            r"\s*(?:(?:make (?:that|it)|change (?:that|it) to|stay(?: for)?|for|停留|改成|改[为為]|待)\s*)?"
            r"(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|分鐘|分钟|小時|小时)\s*[.!。！]?\s*",
            message,
            re.I,
        )
        if not duration:
            return None
        from .service_places import COAST_VISITS

        visit = VisitOffer.model_validate(offer)
        target = next((p for p in context.known_places if p["place_id"] == visit.replace_id), None)
        if not target:
            return None
        minutes = round(float(duration[1]) * (60 if duration[2].lower().startswith(("h", "小")) else 1))
        point = COAST_VISITS.get(visit.place_id) or {
            "name": visit.pin.name if visit.pin else visit.manual_name,
            "note": "Check the entrance on the map.",
        }
        return self._visit_card(
            context,
            visit.day,
            visit.place_id,
            point,
            minutes,
            {"stop_id": visit.replace_id, "name": target["name"]},
            bool(re.search(r"[\u3400-\u9fff]", message)),
            visit.pin,
        )

    async def _demo_visit(self, session, view, context, history, profile, message):
        request = demo_visit_turn(context, history, message)
        if not request:
            return self._visit_offer(context, view, message)
        facts = await run_blocking_to_completion(self._copilot_trip_facts, session, view, context, profile)
        if request.action in ("remove", "replace_registered"):
            return dialogue_edit(context, request, facts, message), None
        answer, offer = await run_blocking_to_completion(
            self._dialogue_visit,
            session,
            view,
            context,
            profile,
            facts,
            request,
            bool(re.search(r"[\u3400-\u9fff]", message)),
        )
        return answer, PreferenceEvent(visit=offer) if offer else None

    def _dialogue_visit(self, session, view, context, profile, facts, reading, zh, discovery=None, *, map_only=False):
        """Resolve model-supplied names only to points from a trusted map source."""
        from .service_places import COAST_VISITS, map_visit_key, map_visit_minutes

        target = None
        day = reading.destination_day
        if reading.action == "replace_visit":
            found = [
                (d["day"], s)
                for d in facts["days"]
                for s in d["stops"]
                if s["stop_id"] == reading.target_stop_id and s["stop_id"] in context.allowed_stop_ids
            ]
            if len(found) != 1 or day is not None and day != found[0][0]:
                return answered(
                    context, "請指定要替換的景點和天數。" if zh else "Which visit and day should I replace?"
                ), None
            day, target = found[0]

        if discovery:
            if discovery.state and discovery.state != "CA":
                return answered(
                    context,
                    "目前還沒有實作加州以外的行程編輯。"
                    if zh
                    else "Editing trips outside California isn't implemented yet.",
                ), None
            if day is None:
                day = context.selected_day
            if day not in context.allowed_days:
                return answered(context, "請指定行程中的一天。" if zh else "Which day of the trip?"), None
            minutes = reading.minutes if reading.minutes is not None else discovery.minutes or 60
            point = {"name": discovery.name, "note": "Approximate street location. Check the entrance and timing."}
            answer, event = self._visit_card(
                context,
                day,
                discovery.place_id if discovery.pin else "manual",
                point,
                minutes,
                target,
                zh,
                discovery.pin,
            )
            return answer, event.visit if event else None
        query = (reading.place_name or "").strip()
        if not query or len(query) > 120:
            return answered(context, "想在哪個地點停留？" if zh else "Which place should I look up on the map?"), None
        key = map_visit_key(query)
        pin = None
        last = profile.last_pick
        if key:
            point = COAST_VISITS[key]
        else:
            match = None
            if last and last.plan_id == context.accepted_plan_id and query.casefold() == last.name.casefold():
                lookup = replace(context, selected_stop_id=last.focus, selected_segment_id=None)
                picks = self._nearby_picks(session, view, lookup, profile, last.day, last.radius_km, last.search_area)
                match = next(
                    (
                        p
                        for p in (picks or {}).get("poi_predictions", [])
                        if p["place_id"] == last.place_id and p["name"] == last.name
                    ),
                    None,
                )
                if day is None:
                    day = last.day
            if not match and not map_only:
                places = self.statewide_poi_search(session, query=query, limit=12)["places"]
                exact = [p for p in places if query.casefold() in {v.casefold() for v in [p["name"], *p["aliases"]]}]
                if len(exact) == 1:
                    match = exact[0]
            if not match and not map_only:
                # A named destination may be far from the selected stop. Consult
                # the same trusted inventory as Explore before asking for a pin.
                from .interest_regions import load_exploration_catalog

                try:
                    inventory, _ = load_exploration_catalog(self.registry.repository_root)
                except (OSError, ValueError):
                    inventory = []
                matches = [p for p in inventory if p["name"].casefold() == query.casefold()]
                if len(matches) == 1:
                    match = matches[0]
            labels = []
            if not match:
                # Use an exact public label for review. Never treat a fuzzy
                # or ambiguous hit as the user's choice of a particular pin.
                from .map_search import MapIndexError, map_query, normalize, search_map

                try:
                    labels = search_map(self.registry.repository_root, query)
                except MapIndexError:
                    pass  # The existing web and manual paths still work.
                requested_name = map_query(query)
                exact = [p for p in labels if normalize(p["name"]) == requested_name or p["source"] == "Explore"]
                # A partial name (e.g. "a museum") still needs intent resolution.
                # The map also supports translated labels and named forests.
                if map_only and not exact and not re.search(r"[一-鿿]| forests?$", query, re.I):
                    labels = []
                if len(exact) == 1:
                    label = exact[0]
                    match = {
                        "place_id": {
                            "OpenStreetMap": "map_label",
                            "U.S. Census Bureau": "community_label",
                            "California State Parks": "park_entry",
                            "Explore": "explore_label",
                        }[label["source"]],
                        "name": label["name"],
                        "display_coordinate": {k: label[k] for k in ("latitude", "longitude")},
                    }
            if not match and not map_only and (day or context.selected_day) in context.allowed_days:
                picks = self._nearby_picks(session, view, context, profile, day or context.selected_day, 25)
                matches = [
                    p for p in (picks or {}).get("poi_predictions", []) if p["name"].casefold() == query.casefold()
                ]
                if len(matches) == 1:
                    match = matches[0]
            if match:
                key = match["place_id"]
                pin = CatalogPin(name=match["name"], **match["display_coordinate"])
                point = {"name": pin.name, "minutes": 60, "note": "Check the entrance on the map."}
            else:
                key = "map_search" if labels else "manual"
                point = {"name": query, "minutes": 60, "note": "Select the entrance on the map."}

        if day is None:
            day = context.selected_day
        if day not in context.allowed_days:
            return answered(context, "請指定行程內的一天。" if zh else "Which day in this trip should I use?"), None
        minutes = map_visit_minutes(key, point, target) if reading.minutes is None else reading.minutes
        answer, event = self._visit_card(context, day, key, point, minutes, target, zh, pin)
        return answer, event.visit if event else None

    @staticmethod
    def _visit_offer(context, view, message):
        """Only resolve a single local visit. Complex constraints stay with the trip planner."""
        from .california_places import COAST_VISITS, VISIT_ALIASES
        from .copilot_answers import _question_day

        matches = [
            key for key, names in VISIT_ALIASES.items() if any(name.casefold() in message.casefold() for name in names)
        ]
        if (
            len(matches) != 1
            or not re.search(
                r"\b(?:add|insert|include|visit|replace|swap|stop at|go to|see)\b|加入|加到|加上|增加|添加|插入|換成|换成|替換|替换|想去|想看|去看|加一|加\s*[a-z]",
                message,
                re.I,
            )
            or re.search(
                r"\b(?:replan|redesign|start|avoid|exclude|must|instead of driving|new trip|japan|from|don't|do not|without)\b"
                r"|重排|重新|出發|出发|起點|起点|回避|避開|避开|不要去|別加|别加|不想|日本|必去|不加",
                message,
                re.I,
            )
        ):
            return None, None
        key = matches[0]
        if key == "santa_barbara" and re.search(
            r"santa barbara (?:museum|zoo|mission|county|harbor|pier)", message, re.I
        ):
            return None, None
        day = _question_day(context, message)
        if day is None and re.search(r"\b(?:itinerary|trip|days?)\b|行程|旅程|天", message, re.I):
            return None, None
        zh = bool(re.search(r"[\u3400-\u9fff]", message))
        plan = next(p for p in view["geography"]["plans"] if p["plan_id"] == context.accepted_plan_id)
        stops = [f["properties"] for f in plan["stops"]["features"]]
        replaces = re.search(r"\b(?:swap|replace|instead of)\b|替[換换]|[換换]成", message, re.I)
        target = None
        if replaces:
            found = [s for s in stops if s["name"].casefold() in message.casefold()]
            if not found and day is not None:
                found = [s for s in stops if s["day"] == day]
            if len(found) != 1 or day is not None and day != found[0]["day"]:
                return answered(
                    context, "請指定要替換的景點和天數。" if zh else "Which visit and day should I replace?"
                ), None
            target = found[0]
            day = target["day"]
        day = day if day is not None else context.selected_day
        if day not in context.allowed_days:
            return answered(context, "請指定行程內的一天。" if zh else "Choose a day in this itinerary."), None
        point = COAST_VISITS[key]
        duration = re.search(r"(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|分鐘|分钟|小時|小时)", message, re.I)
        minutes = point["minutes"]
        if duration:
            minutes = round(float(duration[1]) * (60 if duration[2].lower().startswith(("h", "小")) else 1))
        return CopilotServiceMixin._visit_card(context, day, key, point, minutes, target, zh)

    @staticmethod
    def _visit_card(context, day, key, point, minutes, target, zh, pin=None):
        if not 15 <= minutes <= 480:
            return answered(
                context, "請選擇 15 到 480 分鐘的停留時間。" if zh else "Choose a visit of 15 to 480 minutes."
            ), None
        if key == "channel_islands" and minutes != 480:
            return answered(
                context,
                "請確認停留時間，群島船程需預留 480 分鐘。"
                if zh
                else "Check the visit length. The island trip needs a 480-minute allowance.",
            ), None
        event = PreferenceEvent(
            visit=VisitOffer(
                plan_id=context.accepted_plan_id,
                place_id=key,
                day=day,
                minutes=minutes,
                replace_id=target["stop_id"] if target else None,
                pin=pin,
                manual_name=point["name"] if key in {"manual", "map_search"} else None,
            )
        )
        if key == "map_search":
            action = (
                (f"替換 {target['name']}" if zh else f"replace {target['name']}")
                if target
                else ("加一站" if zh else "add a visit")
            )
            text = (
                f"「{point['name']}」有幾個可能的位置。請在地圖選一個，試排第 {day} 天{action}，停留 {minutes} 分鐘。"
                if zh
                else f"I found possible matches for {point['name']}. Pick a location on the map to {action} on Day {day} for {minutes} minutes."
            )
        elif key == "manual":
            replacing = (f"替換 {target['name']}。" if zh else f"Replacing {target['name']}. ") if target else ""
            text = replacing + (
                f"目前找不到 {point['name']} 的唯一入口。請在第 {day} 天的地圖上點選位置，會帶入名稱和 {minutes} 分鐘的停留時間。"
                if zh
                else f"I couldn't verify a unique entrance for {point['name']}. Choose its location on the Day {day} map. "
                f"I'll carry over the name and {minutes} min visit for review."
            )
        elif zh:
            action = f"替換 {target['name']}" if target else "保留原有景點"
            note = {
                "uc_berkeley": "先開到 2175 Piedmont Ave，再步行進入校園。請確認車位和活動日限制。",
                "elephant_seal": "這裡看的是象海豹，並非海象，無法保證看到。",
                "hearst_castle": "開車到遊客中心，導覽票和接駁時間需另行確認。",
                "channel_islands": "開車到 Ventura 港，預留往返渡輪和島上時間，船班及船票尚未確認。",
                "santa_barbara": "先選市中心，亦可在地圖上另選位置。",
            }.get(key, "請在地圖上確認入口。")
            text = f"第 {day} 天安排 {point['name']}，預留 {minutes} 分鐘，{action}。{note}先在地圖檢查路線，確認後才會更改行程。"
        else:
            action = f"replace {target['name']}" if target else "keep existing visits"
            text = f"Day {day} · {point['name']} · {minutes} min · {action}. {point['note']} Review the route before saving."
        if key == "park_entry":
            text += " 入口資料來自 California State Parks。" if zh else " Entry mapped by California State Parks."
        elif key == "community_label":
            text += (
                " 這是美國人口普查局提供的社區參考點。"
                if zh
                else " Approximate community location from the U.S. Census Bureau."
            )
        elif key == "map_label":
            text += " © OpenStreetMap contributors"
        return answered(context, text, day_ids=[day]), event

    def _nearby_picks(self, session, view, context, profile, day, radius=5, area="visitor_area"):
        plan = next(p for p in view["geography"]["plans"] if p["plan_id"] == context.accepted_plan_id)
        legs = [f["properties"] for f in plan["validated_legs"]["features"] if f["properties"]["day"] == day]
        if not legs:
            return None
        stops = {f["properties"]["stop_id"] for f in plan["stops"]["features"] if f["properties"]["day"] == day}
        focus = context.selected_stop_id if context.selected_stop_id in stops else None
        leg = next((r for r in legs if r["route_leg_id"] == context.selected_segment_id), None)
        if not leg:
            leg = next((r for r in legs if focus in (r["origin_id"], r["destination_id"])), legs[0])
        try:
            return self.interest_regions(
                session,
                expected_revision=context.session_revision,
                day=day,
                route_leg_id=leg["route_leg_id"],
                replacement_target_id=None,
                role=None,
                maximum_detour_minutes=60,
                nature_preference=0,
                focus_stop_id=focus,
                radius_km=radius,
                search_area=area,
                profile=profile,
            )
        except POICandidateDiscoveryError:
            return None

    def _begin_copilot_turn(
        self,
        *,
        session_id: str,
        mutation_token: str | None,
        expected_revision: int,
        client_message_id: str,
        message: str,
        expected_conversation_id: str | None = None,
        retry_of: str | None = None,
    ) -> dict[str, Any] | tuple[Any, ...]:
        """Blocking setup: a finished response to return as-is, or the reserved turn's inputs."""
        session = self.workspace.authenticate(session_id, mutation_token)
        conversation = self._conversation_for(session)
        if expected_conversation_id is not None and expected_conversation_id != conversation.conversation_id:
            raise CopilotServiceError("conversation_session_mismatch", 409)
        existing = self._existing_turn(conversation.turns, client_message_id, message)
        if existing is not None:
            return self._copilot_response(existing, conversation.revision, session)
        previous = self.conversations.dispatch_record(
            conversation.conversation_id,
            session_id,
            client_message_id,
            message,
        )
        if previous is not None:
            return self._recover_copilot_dispatch(previous, conversation, session)
        self.workspace.expect_revision(session, expected_revision)
        if retry_of is not None:
            if (
                retry_of == client_message_id
                # The same words in the same conversation: a retry cannot attach to another message.
                or self.conversations.dispatch_record(conversation.conversation_id, session_id, retry_of, message)
                is None
            ):
                raise CopilotServiceError("copilot_retry_target_unknown", 409)
            if self._copilot_operation_result(session, conversation, retry_of)[1] is not None:
                # Another retry already finished this request; its reply is in the conversation.
                raise CopilotServiceError("copilot_operation_completed", 409)
        view = self.workspace_view_for_session(session, read_only_geography=True)
        records = self.conversations.dispatch_history(conversation.conversation_id, session_id)
        context = self.copilot_context(session, view=view, dispatch_records=records)
        history = tuple(self.conversations._validate_turn(row["turn"]) for row in bound_records(context, records))
        profile = self.conversations.travel_profile(session_id, conversation)
        if profile.reset_at:
            history = tuple(t for t in history if t.completed_at > profile.reset_at)
        draft_capabilities = {
            **view["draft_capabilities"],
            "operations": {
                **view["draft_capabilities"]["operations"],
                **view["typed_edit_capabilities"]["operations"],
            },
        }
        registered_repair_current = self._bundles[session.run_id].parent_plan["plan_id"] == context.accepted_plan_id
        created_at = _utc_now()
        provider = self.copilot.provider_name if self.copilot is not None else "openai"
        model = getattr(self.copilot, "model", None)
        context_sha256 = hashlib.sha256(
            json.dumps(
                {"context": context.as_dict(), "history": [turn.public_dict() for turn in history]},
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=False,
            ).encode("utf-8")
        ).hexdigest()
        reservation, created = self.conversations.reserve_dispatch(
            conversation.conversation_id,
            session_id,
            client_message_id=client_message_id,
            message=message,
            context_sha256=context_sha256,
            context_revision=expected_revision,
            provider=provider,
            model=model,
            prompt_sha256=prompt_sha256(),
            prompt_version=PROMPT_VERSION,
            context_binding=context_binding(context),
        )
        if not created:
            return self._recover_copilot_dispatch(reservation, conversation, session)
        return (
            session,
            conversation,
            view,
            context,
            history,
            draft_capabilities,
            registered_repair_current,
            reservation,
            created_at,
            profile,
        )

    def _copilot_trip_facts(
        self, session: ProductSession, view: dict[str, Any], context: Any, profile, recorded_only=False
    ) -> Any:
        proposal = session.proposal or {}
        compiler = self.compiler_for_session(session)
        # Nights come from the accepted plan, not the baseline timeline.
        nights = compiler.accepted_lodging_by_day() if compiler is not None else None
        facts = build_trip_facts(
            view,
            context,
            repository_root=self.registry.repository_root,
            # A rest day holds no fixed stop: the same rule the planner applies.
            fixed_stop_ids=compiler.rest_day_fixed_stop_ids() if compiler is not None else (),
            lodging_by_day=nights,
        )
        if nights and (recorded_only or self.copilot.provider_name != "openai"):
            # Use the itinerary's display names for local replies only. Do not
            # relabel route anchors or send the presentation catalog to the model.
            labels = view.get("trip_place_labels") or {}
            for day in facts["days"]:
                if day["lodging"]:
                    day["lodging"] = labels.get(nights.get(day["day"])) or day["lodging"]
        if recorded_only:
            return facts
        facts.update(draft_facts(context, proposal, facts["trip"]))
        # A failed whole-trip check can coexist with a separate local review.
        # Use the map's read-only verification. Never change can_accept or
        # expose the review proof, decision IDs or any prior trip to the model.
        active = facts.get("current_preview")
        dialogue = self.copilot.provider_name == "openai"
        if (
            dialogue
            and active
            and proposal.get("edit_review")
            and self.preview_for_selection(session, compiler=compiler)
        ):
            active["edits_only_review"] = True
        pointer = view["accepted_plan_pointer"]
        if dialogue and pointer["revision"] > 1:
            decisions = self.acceptance.history(session.trip_id)
            last = decisions[-1] if decisions else {}
            if (
                last.get("decision_id") == pointer["decision_id"]
                and last.get("selected_plan_id") == context.accepted_plan_id
                and last.get("previous_plan_id") not in (None, context.accepted_plan_id)
                and last.get("decision_type") in {"keep_original", "rollback_to_eligible_plan"}
            ):
                facts["trip"]["restored_earlier_version"] = True
        bundle = (proposal.get("runtime_execution") or {}).get("planning_bundle")
        preview = bool(
            bundle
            and proposal.get("state") == "eligible"
            and bundle["plan"]["plan_id"] == proposal.get("child_plan_id")
        )
        if not preview:
            bundle = getattr(compiler, "_planning_baseline_bundle", None)
        current = bundle and (preview or bundle["plan"]["plan_id"] == session.accepted_plan_id)
        if current and bundle["parameters"].get("end_city"):
            facts["personal_visits"] = [
                dict(id=s["poi_id"], name=s["attraction_name"], day=s["day"]) for s in bundle["plan"]["selected_stops"]
            ]
        if current and bundle["parameters"].get("departure_date"):
            from .trip_forecast import trip_forecast

            # Read for every chat turn: a forecast that just failed is reported as unavailable
            # instead of being requested again for each message.
            forecast = trip_forecast(bundle, profile, wait_after_failure=True)
            facts["visitor_forecast"] = {
                "scope": "preview" if preview else "saved",
                **(
                    {
                        "indoor_day_minutes": {
                            "day": forecast["base"]["visit_days"][
                                forecast["base"].get("timed_id") or forecast["base"]["indoor_id"]
                            ],
                            **forecast["timing"],
                        }
                    }
                    if "timing" in forecast
                    else {}
                ),
                **{key: forecast[key] for key in ("departure_date", "visits", "checked_at", "status")},
                "alternatives": [
                    {k: v for k, v in option.items() if k != "parameters"} for option in forecast["options"]
                ],
            }
        return facts

    def _copilot_step_scope(self, session: ProductSession, conversation_id: str) -> StepScope:
        group = session.trip_id if self.isolate_session_trips else ""
        return StepScope.of(self._copilot_step_namespace, group, session.session_id, conversation_id)

    def _forget_copilot_steps(self, session: ProductSession, conversation_id: str | None) -> None:
        """Remove the stored model results of one conversation, or of all the session may delete."""
        try:
            self.copilot_steps.forget(
                self._copilot_step_scope(session, conversation_id or ""), whole_group=conversation_id is None
            )
        except StepRecordUnavailable:
            raise CopilotServiceError("copilot_step_record_unavailable", 503) from None

    def _copilot_operation_result(
        self, session: ProductSession, conversation: ConversationV1, client_message_id: str
    ) -> tuple[dict[str, Any] | None, CopilotTurnV1 | None]:
        """The step record of a message's operation, and the turn that finished it, if any."""
        try:
            recorded = self.copilot_steps.status(
                self._copilot_step_scope(session, conversation.conversation_id), client_message_id
            )
        except StepRecordUnavailable:
            raise CopilotServiceError("copilot_step_record_unavailable", 503) from None
        members = set((recorded or {}).get("messages", ())) | {client_message_id}
        finished = next(
            (turn for turn in conversation.turns if turn.client_message_id in members and turn.state != "failed"),
            None,
        )
        return recorded, finished

    def copilot_message_status(self, session: ProductSession, client_message_id: str) -> dict[str, Any]:
        """What is known about one message. Reads only: no model request, no write.

        ``steps`` lists the model requests its operation registered, oldest first. A step is
        ``completed`` (``reusable`` when a retry can read its result instead of sending it),
        ``failed`` (the provider refused it), ``executing`` (a request of this process is
        waiting for it) or ``unknown`` (sent, no result recorded). ``generation`` goes back
        with a confirmed retry. ``completed_by`` names the message whose reply finished the
        request, which may be a retry of this one. A message this conversation never received
        (the page stopped waiting before the request arrived) is ``not_received``: an ordinary
        answer, so the page can send it as its first attempt.
        """
        conversation = self._conversation_for(session)
        turn = next((row for row in conversation.turns if row.client_message_id == client_message_id), None)
        record = next(
            (
                row
                for row in self.conversations.dispatch_history(conversation.conversation_id, session.session_id)
                if row["client_message_id"] == client_message_id
            ),
            None,
        )
        recorded, finished = self._copilot_operation_result(session, conversation, client_message_id)
        steps = (recorded or {}).get("steps", [])
        # A request of this process holds the session's chat lock from start to end. A pending
        # message with no such request belongs to a process that is gone.
        lock = self._copilot_locks.get(session.session_id)
        working = lock is not None and lock.locked()
        if turn is None and record is None and recorded is None:
            state = "not_received"
        elif finished is not None:
            state = "completed"
        elif any(step["state"] == "executing" for step in steps) or (
            turn is None and record is not None and record["outcome"] == "pending" and not steps and working
        ):
            state = "executing"
        elif any(step["state"] == "unknown" for step in steps) or (
            # No step record (it expired, or the request predates it): the message's own outcome.
            record is not None and record["outcome"] in {"pending", "unknown"}
        ):
            state = "unknown"
        else:
            state = "failed"
        return {
            "client_message_id": client_message_id,
            "conversation_id": conversation.conversation_id,
            "state": state,
            "error_code": turn.error_code if turn is not None else None,
            "completed_by": finished.client_message_id if finished is not None else None,
            # False when only the step record knows the message: the conversation's own record
            # was rolled back. The page then sends the same message again, which reuses every
            # finished step and never sends an unknown one.
            "received": turn is not None or record is not None,
            "generation": (recorded or {}).get("generation", 0),
            "steps": steps,
            # A new attempt is the traveler's decision, and only for a request that did not finish.
            "can_retry": state in {"unknown", "failed"},
        }

    def _abandon_copilot_dispatch(
        self,
        reservation: dict[str, Any],
        conversation: ConversationV1,
        session: ProductSession,
        *,
        client_message_id: str,
        message: str,
    ) -> None:
        try:
            self.conversations.finish_dispatch(
                conversation.conversation_id,
                session.session_id,
                client_message_id,
                message,
                turn=None,
                outcome="unknown",
            )
            reservation["outcome"] = "unknown"
            self._recover_copilot_dispatch(reservation, conversation, session)
        except (ConversationError, CopilotServiceError):
            # The pre-dispatch pending record already prevents another attempt.
            pass

    def _finish_copilot_turn(
        self,
        interpretation: CopilotInterpretationV1,
        *,
        session_id: str,
        mutation_token: str | None,
        expected_revision: int,
        conversation_id: str,
        client_message_id: str,
        message: str,
        created_at: str,
        preference_event: PreferenceEvent | None = None,
    ) -> dict[str, Any]:
        state = "refused" if interpretation.state == "refused" else "completed"
        if interpretation.state == "failed":
            state = "failed"
        turn = self._turn(
            client_message_id=client_message_id,
            context_revision=expected_revision,
            provider=self.copilot.provider_name,
            model=getattr(self.copilot, "model", None),
            state=state,
            user_message=message,
            assistant_message=interpretation.assistant_message,
            interpretation=interpretation,
            error_code=None,
            created_at=created_at,
        )
        if (
            preference_event
            and state == "completed"
            and interpretation.state in {"answered", "proposal_ready", "clarification_required", "unsupported"}
        ):
            turn = replace(turn, preference_event=preference_event.model_dump())
        self.conversations.finish_dispatch(
            conversation_id,
            session_id,
            client_message_id,
            message,
            turn=turn,
            outcome="failed" if state == "failed" else "completed",
        )
        saved = self.conversations.append_turn(
            conversation_id,
            session_id,
            turn,
        )
        persisted = self._existing_turn(saved.turns, client_message_id, message)
        assert persisted is not None
        current = self.workspace.authenticate(session_id, mutation_token)
        self.workspace.expect_revision(current, expected_revision)
        return self._copilot_response(persisted, saved.revision, current)

    @staticmethod
    def _capability_checked_copilot(
        interpretation: CopilotInterpretationV1,
        capabilities: dict[str, Any],
        *,
        registered_repair_current: bool = True,
    ) -> CopilotInterpretationV1:
        """Do not publish any draftable subset of a non-executable proposal.

        A known candidate is a valid identifier, not proof that insertion has
        the exact road evidence required by the authoritative draft compiler.
        """
        blocked: list[str] = []
        for intent in interpretation.intents:
            if intent.type == "review_registered_repair" and not registered_repair_current:
                blocked.append(
                    "review repair: the registered repair belongs to the original plan, not the accepted child"
                )
                continue
            if intent.type not in CANONICAL_OPERATIONS:
                continue
            capability = capabilities.get("operations", {}).get(intent.type, {})
            ready = capability.get("enabled") is True and capability.get("preview_executable") is True
            if intent.type == "add_candidate" and "candidate_day_readiness" in capability:
                matches = [
                    row
                    for row in capability["candidate_day_readiness"]
                    if row.get("candidate_id") == intent.candidate_id and row.get("day") == intent.destination_day
                ]
                ready = ready and len(matches) == 1 and matches[0].get("preview_executable") is True
            if ready:
                continue
            if capability.get("blocking_code") == "accepted_plan_requires_new_repair_baseline":
                reason = "the accepted child needs a new repair baseline before another edit can run"
            elif intent.type == "add_candidate":
                reason = "the exact candidate/day road-route evidence is missing or invalid"
            else:
                reason = "this edit is not enabled in the current optimizer workflow"
            blocked.append(f"{intent.type.replace('_', ' ')}: {reason}")
        if not blocked:
            if len(interpretation.intents) == 1 and interpretation.intents[0].type == "replan_trip":
                parameters = interpretation.intents[0].parameters
                if "total_days" in parameters:
                    summary = planning_limits_summary(
                        parameters,
                        capabilities["operations"]["replan_trip"].get("accepted_profile", {}),
                        chinese=any("\u3400" <= char <= "\u9fff" for char in interpretation.assistant_message),
                    )
                    return replace(interpretation, assistant_message=f"{summary} {interpretation.assistant_message}")
            return interpretation
        return CopilotInterpretationV1(
            state="unsupported",
            assistant_message=(
                "I cannot offer an executable draft for this request (" + "; ".join(blocked) + "). "
                "No part was staged and no itinerary was changed."
            ),
            intents=(CopilotIntentV1(type="unsupported_request"),),
        )

    def _recover_copilot_dispatch(
        self,
        record: dict[str, Any],
        conversation: ConversationV1,
        session: ProductSession,
    ) -> dict[str, Any]:
        if record["turn"] is None:
            if record["outcome"] == "pending":
                # Another process may still own this request. Do not overwrite
                # its future result with a fabricated terminal failure.
                raise CopilotServiceError("copilot_outcome_unknown", 409)
            # Recoverable uncertainty is a real transcript state, never fresh
            # permission to dispatch. Preserve the original prompt identity.
            turn = CopilotTurnV1(
                turn_id=f"copilot_turn_{uuid4().hex}",
                client_message_id=record["client_message_id"],
                context_revision=record["context_revision"],
                provider=record["provider"],
                model=record["model"],
                prompt_version=record["prompt_version"],
                prompt_sha256=record["prompt_sha256"],
                state="failed",
                user_message=record["user_message"],
                assistant_message=self._safe_failure_message("copilot_outcome_unknown"),
                interpretation=None,
                error_code="copilot_outcome_unknown",
                created_at=record["created_at"],
                completed_at=_utc_now(),
            )
            self.conversations.finish_dispatch(
                conversation.conversation_id,
                session.session_id,
                record["client_message_id"],
                record["user_message"],
                turn=turn,
                outcome="unknown",
            )
        else:
            turn = self.conversations._validate_turn(record["turn"])
        saved = self.conversations.append_turn(conversation.conversation_id, session.session_id, turn)
        return self._copilot_response(turn, saved.revision, session)

    def delete_conversation(
        self,
        session: ProductSession,
        expected_revision: int,
    ) -> bool:
        with self.workspace._lock:
            self.workspace.expect_revision(session, expected_revision)
            conversation = self._conversation_for(session)
            # A deleted conversation's model results go with it and are never restored. They go
            # first: if they cannot be removed, the conversation stays and the delete can be repeated.
            self._forget_copilot_steps(session, conversation.conversation_id)
            self.workspace.clear_conversation_id(session, expected_revision, conversation.conversation_id)
            try:
                return self.conversations.delete(conversation.conversation_id, session.session_id)
            except ConversationError:
                # Exclude readers until rollback has restored the original owner.
                self.workspace.bind_conversation_id(session, conversation.conversation_id)
                raise

    def delete_all_conversations(self, session: ProductSession, expected_revision: int) -> int:
        self.workspace.expect_revision(session, expected_revision)
        # A trial visitor may clear only their own conversations, never other visitors'.
        self._forget_copilot_steps(session, None)
        return self.conversations.delete_all(session.trip_id if self.isolate_session_trips else None)

    def _configured_copilot(
        self,
        runtime_config: ProductRuntimeConfig | None,
    ) -> CopilotAdapter | None:
        if runtime_config is None or runtime_config.copilot_adapter == "deterministic":
            return DeterministicCopilotAdapter()
        if not runtime_config.openai_api_key:
            self.copilot_unavailable_code = "openai_not_configured"
            return None
        try:
            from .openai_copilot import OpenAICopilotAdapter

            return OpenAICopilotAdapter(
                model=runtime_config.openai_model,
                api_key=runtime_config.openai_api_key,
                timeout_seconds=runtime_config.openai_timeout_seconds,
                history_messages=runtime_config.openai_history_messages,
                history_characters=runtime_config.openai_history_characters,
                spend_budget=_weekly_spend_budget(runtime_config),
            )
        except Exception:  # noqa: BLE001 - construction details remain server-only
            self.copilot_unavailable_code = "openai_transport_unavailable"
            return None

    def _conversation_for(self, session: ProductSession) -> ConversationV1:
        # Authentication refreshes the same in-memory session from disk. Keep
        # creation and binding together so it cannot restore an unbound owner
        # between these writes and allocate a competing conversation.
        with self.workspace._lock:
            conversation = self.conversations.get_or_create(session)
            self.workspace.bind_conversation_id(session, conversation.conversation_id)
            return conversation

    @staticmethod
    def _existing_turn(
        turns: tuple[CopilotTurnV1, ...],
        client_message_id: str,
        message: str,
    ) -> CopilotTurnV1 | None:
        for turn in turns:
            if turn.client_message_id != client_message_id:
                continue
            if turn.user_message != message:
                raise ConversationError("message_id_conflict")
            return turn
        return None

    def _persist_failed_turn_and_raise(
        self,
        *,
        session_id: str,
        mutation_token: str | None,
        expected_revision: int,
        conversation_id: str,
        client_message_id: str,
        message: str,
        created_at: str,
        provider: str,
        model: str | None,
        code: str,
    ) -> Any:
        turn = self._turn(
            client_message_id=client_message_id,
            context_revision=expected_revision,
            provider=provider,
            model=model,
            state="failed",
            user_message=message,
            assistant_message=self._safe_failure_message(code),
            interpretation=None,
            error_code=code,
            created_at=created_at,
        )
        self.conversations.finish_dispatch(
            conversation_id,
            session_id,
            client_message_id,
            message,
            turn=turn,
            outcome="unknown"
            if code
            in {
                "openai_timeout",
                "openai_provider_unavailable",
                "copilot_provider_unavailable",
                "copilot_outcome_unknown",
            }
            else "failed",
        )
        self.conversations.append_turn(conversation_id, session_id, turn)
        current = self.workspace.authenticate(session_id, mutation_token)
        self.workspace.expect_revision(current, expected_revision)
        raise CopilotServiceError(code, self._copilot_error_status(code))

    @staticmethod
    def _turn(
        *,
        client_message_id: str,
        context_revision: int,
        provider: str,
        model: str | None,
        state: str,
        user_message: str,
        assistant_message: str,
        interpretation: CopilotInterpretationV1 | None,
        error_code: str | None,
        created_at: str,
    ) -> CopilotTurnV1:
        return CopilotTurnV1(
            turn_id=f"copilot_turn_{uuid4().hex}",
            client_message_id=client_message_id,
            context_revision=context_revision,
            provider=provider,
            model=model,
            prompt_version=PROMPT_VERSION,
            prompt_sha256=prompt_sha256(),
            state=state,
            user_message=user_message,
            assistant_message=assistant_message,
            interpretation=interpretation,
            error_code=error_code,
            created_at=created_at,
            completed_at=_utc_now(),
        )

    def _copilot_response(
        self,
        turn: CopilotTurnV1,
        conversation_revision: int,
        session: ProductSession,
    ) -> dict[str, Any]:
        if turn.error_code == "copilot_outcome_unknown":
            raise CopilotServiceError("copilot_outcome_unknown", 409)
        if turn.context_revision != session.revision:
            raise CopilotServiceError("copilot_result_context_stale", 409)
        response: dict[str, Any] = {
            "turn": turn.public_dict(),
            "conversation_revision": conversation_revision,
            "session": session.public_dict(),
        }
        interpretation = turn.interpretation
        if interpretation and any(intent.type == "review_registered_repair" for intent in interpretation.intents):
            response["advisory"] = self._registered_repair_advisory(session.run_id, session.accepted_plan_id)
        return response

    def _registered_repair_advisory(self, run_id: str, accepted_plan_id: str) -> dict[str, Any] | None:
        bundle, view = self.load(run_id)
        if bundle.parent_plan.get("plan_id") != accepted_plan_id or not (
            bundle.child_plan and bundle.certificate and bundle.diff
        ):
            return None
        return {
            "schema_version": "copilot-registered-repair-advisory-v1",
            "state": "available",
            "parent_plan_id": bundle.parent_plan.get("plan_id"),
            "child_plan_id": bundle.child_plan.get("plan_id"),
            "certificate_id": bundle.certificate.get("certificate_id"),
            "diff_id": bundle.diff.get("diff_id"),
            "repair": deepcopy(view.get("repair")),
            "automatic_activation": False,
        }

    @staticmethod
    def _decision_safe_proposal(proposal: dict[str, Any] | None) -> dict[str, Any] | None:
        if not proposal:
            return None
        allowed = {
            "schema_version",
            "state",
            "reason",
            "eligibility",
            "provenance",
            "message",
            "parent_plan_id",
            "child_plan_id",
            "certificate_id",
            "diff_id",
            "evaluation_status",
            "session_revision",
            "child_plan_content_hash",
        }
        return {key: deepcopy(value) for key, value in proposal.items() if key in allowed}

    @staticmethod
    def _copilot_error_code(error: Exception) -> str:
        if isinstance(error, CopilotContractError):
            return error.code
        code = getattr(error, "code", None)
        if isinstance(code, str) and code in {
            "openai_not_configured",
            "openai_transport_unavailable",
            "openai_authentication_failed",
            "openai_timeout",
            "openai_rate_limited",
            "openai_quota_exhausted",
            "copilot_weekly_budget_reached",
            "openai_provider_unavailable",
            "openai_invalid_structured_output",
            "copilot_interpretation_invalid",
        }:
            return code
        return "copilot_provider_unavailable"

    @staticmethod
    def _copilot_error_status(code: str) -> int:
        return {
            "openai_timeout": 504,
            "openai_rate_limited": 429,
            "openai_quota_exhausted": 429,
            "copilot_weekly_budget_reached": 429,
            "openai_invalid_structured_output": 502,
            "copilot_interpretation_invalid": 422,
            "copilot_outcome_unknown": 409,
        }.get(code, 503)

    @staticmethod
    def _safe_failure_message(code: str) -> str:
        return {
            "copilot_outcome_unknown": "This message may already have reached the provider. No automatic retry is permitted; check the saved conversation before explicitly requesting a new attempt.",
            "copilot_step_record_unavailable": "Copilot could not record this request, so it was not sent. Nothing was changed.",
            "openai_not_configured": "OpenAI Copilot is not configured on this device.",
            "openai_transport_unavailable": "OpenAI Copilot is unavailable in this runtime.",
            "openai_authentication_failed": "OpenAI authentication failed. Check the local provider configuration.",
            "openai_timeout": "OpenAI Copilot did not respond before the local timeout.",
            "openai_rate_limited": "OpenAI Copilot is temporarily rate limited. Try again later.",
            "openai_quota_exhausted": "OpenAI API quota or credits are unavailable for this project.",
            "copilot_weekly_budget_reached": "This week's Copilot budget is used up. Try again later; nothing was changed.",
            "openai_invalid_structured_output": "OpenAI returned a response that could not be safely interpreted.",
            "copilot_interpretation_invalid": "The Copilot result referenced unsupported itinerary data.",
        }.get(code, "Copilot is temporarily unavailable. No itinerary state was changed.")
