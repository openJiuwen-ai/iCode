"""Bridge the main build model and middleware to the conversation-owned extension runtime."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from chrys.extensions import TurnContext
    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.kernel import ContextProvider
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.tools.packs import ExtensionParts


async def prepare(
    model: ModelProfile,
    extensions: ExtensionParts,
    report_usage: Callable[[Mapping[str, Any]], None] | None,
    origin: Callable[[], InvocationOrigin],
    *,
    extension_id: str = "brief",
    model_factory: Callable[..., Any] | None = None,
    delivery_factory: Callable[..., Any] | None = None,
    capture_factory: Callable[..., ContextProvider] | None = None,
) -> ContextProvider:
    """Bind build-local dependencies without opening a session during assembly."""
    from chrys.kernel import ContextProvider

    from ..context import capture_user_input
    from ..hooks.capture import BriefTurnProvider
    from ..hooks.delivery import BriefDeliveryMiddleware
    from ..model import SelectedModel
    from .tool_session import ToolBrief

    if extension_id not in extensions.details:
        raise ValueError("Brief was selected but its extension failed to assemble")
    context = next(c for c in extensions.contexts if c.extension_id == extension_id)
    bound = next(r for r in extensions.runtimes if r.extension_id == extension_id)
    capture = capture_factory or BriefTurnProvider

    async def attach(runtime: ToolBrief) -> None:
        await runtime.attach(
            model,
            report_usage,
            extension_id=extension_id,
            model_factory=model_factory or SelectedModel,
            delivery_factory=delivery_factory or BriefDeliveryMiddleware,
        )

    async def capture_input(ctx: TurnContext) -> str | None:
        await attach(ctx.runtime)
        capture_user_input(ctx.runtime.information, ctx.prompt, origin(), ctx)
        return await context.declaration.func(ctx)

    extensions.contexts[extensions.contexts.index(context)] = replace(
        context, declaration=replace(context.declaration, func=capture_input)
    )

    class CaptureProvider(ContextProvider):
        async def before_run(self, **kwargs) -> None:
            # A retained reminder on retry can skip the turn-context callback.
            runtime: ToolBrief = bound.instance()
            await attach(runtime)
            if runtime.capture is None:
                runtime.capture = capture(runtime.information, origin, delivery=runtime.delivery)
            await runtime.capture.before_run(**kwargs)

        async def after_run(self, **kwargs) -> None:
            runtime: ToolBrief = bound.instance()
            if runtime.capture is not None:
                await runtime.capture.after_run(**kwargs)

    return CaptureProvider("brief-llm-response-capture")
