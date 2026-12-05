"""Thea as an Assist conversation agent (only when the token grants ha.thea)."""

from __future__ import annotations

import uuid
from typing import Literal

from homeassistant.components import conversation
from homeassistant.const import MATCH_ALL
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import intent
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .client import BridgeError
from .const import SCOPE_THEA
from .coordinator import WosmeigeldConfigEntry, WosmeigeldCoordinator
from .entity import WosmeigeldEntity
from .protocol import ProtocolError
from .thea import async_wait_for_run, ensure_ai_ready, fire_answer, safe_error

PARALLEL_UPDATES = 1


async def async_setup_entry(
    hass: HomeAssistant,
    entry: WosmeigeldConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    added = False

    @callback
    def sync_entity() -> None:
        nonlocal added
        if not added and coordinator.data is not None and coordinator.data.status.has(SCOPE_THEA):
            added = True
            async_add_entities([TheaConversationEntity(coordinator, entry)])

    sync_entity()
    entry.async_on_unload(coordinator.async_add_listener(sync_entity))


class TheaConversationEntity(WosmeigeldEntity, conversation.ConversationEntity):
    """Answers via wosmeigeld's Thea; it reads finance data but never acts in Home Assistant."""

    _attr_translation_key = "thea"
    _attr_supports_streaming = False

    def __init__(self, coordinator: WosmeigeldCoordinator, entry: WosmeigeldConfigEntry) -> None:
        super().__init__(coordinator, entry, platform="conversation", key="thea", object_id="thea")

    @property
    def supported_languages(self) -> list[str] | Literal["*"]:
        return MATCH_ALL

    @property
    def available(self) -> bool:
        data = self.coordinator.data
        return super().available and data is not None and data.status.has(SCOPE_THEA)

    async def _async_handle_message(
        self,
        user_input: conversation.ConversationInput,
        chat_log: conversation.ChatLog,
    ) -> conversation.ConversationResult:
        coordinator = self.coordinator
        response = intent.IntentResponse(language=user_input.language)
        try:
            status = await coordinator.client.status(
                expected_household=coordinator.household_id,
                expected_user=coordinator.user_id,
            )
            if not status.has(SCOPE_THEA):
                raise safe_error(BridgeError("insufficient_scope", status=403), "")
            ensure_ai_ready(status, coordinator.client.base_url)
            run = await coordinator.client.thea_ask(
                {
                    "question": user_input.text[:2000],
                    "wait_seconds": 0,
                    "request_id": uuid.uuid4().hex,
                }
            )
            run = await async_wait_for_run(coordinator, run)
        except (BridgeError, ProtocolError) as err:
            answer, ok = str(safe_error(err, coordinator.client.base_url)), False
        except HomeAssistantError as err:
            answer, ok = str(err) or "Thea ist gerade nicht erreichbar.", False
        else:
            if run.final:
                fire_answer(self.hass, coordinator, run, question=user_input.text[:2000])
            if run.status == "done" and run.text:
                answer, ok = run.text, True
            elif run.final:
                answer, ok = "Thea konnte die Frage nicht beantworten.", False
            else:
                answer, ok = (
                    "Thea braucht noch etwas länger. Die Antwort erscheint in wosmeigeld.",
                    True,
                )
        if ok:
            response.async_set_speech(answer)
        else:
            response.async_set_error(intent.IntentResponseErrorCode.UNKNOWN, answer)
        chat_log.async_add_assistant_content_without_tools(
            conversation.AssistantContent(agent_id=self.entity_id, content=answer)
        )
        return conversation.ConversationResult(
            response=response, conversation_id=chat_log.conversation_id
        )
