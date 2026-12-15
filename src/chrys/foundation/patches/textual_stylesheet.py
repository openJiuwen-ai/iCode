# Copyright (c) 2021 Will McGugan
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
# Contains code adapted from Textual (MIT License; see NOTICE).

"""Keep source order without hashing the entire stylesheet for every node.

Textual already selects candidate rules by selector name. It then hashes every
rule in the sheet to recover reverse source order, even on a style cache hit.
Index positions once per parsed list instead. The index belongs to the sheet
because different sheets may share rules in different orders. Selector matching,
specificity and pseudo-class checks still run on the current node as usual.
"""

from __future__ import annotations

import logging

from chrys.foundation.patches.patcher import FilePatch
from chrys.foundation.patches.staged_members import install_patched_members

logger = logging.getLogger(__name__)

_PATCH = FilePatch(
    package="textual",
    module_file="css/stylesheet.py",
    old_fragment="        rules = list(filter(limit_rules.__contains__, reversed(self.rules)))",
    new_fragment="""\
        source = self.rules
        indexed = getattr(self, "_chrys_rule_order", None)
        if indexed is None or indexed[0] is not source:
            order = {rule: i for i, rule in enumerate(source)}
            # The selector map can predate the first apply. Only index a
            # one-to-one match of the current rules and the mapped objects.
            mapped = {rule for group in rules_map.values() for rule in group}
            valid = len(order) == len(source) and order.keys() == mapped
            indexed = self._chrys_rule_order = (source, source.copy(), order if valid else None)
        _, snapshot, order = indexed
        # List comparison avoids hashing unrelated rules. RuleSet compares
        # by value but hashes by identity, so also check each candidate.
        positions = None
        if order is not None and self._rules_map is rules_map and source == snapshot:
            positions = [
                i for rule in limit_rules
                if (i := order.get(rule)) is not None and source[i] is rule
            ]
        if positions is not None and len(positions) == len(limit_rules):
            positions.sort(reverse=True)
            rules = [source[i] for i in positions]
        else:
            # Preserve duplicates, in-place edits and lazy reparses.
            rules = [rule for rule in reversed(source) if rule in limit_rules]""",
    description="Order candidate CSS rules by their positions in the parsed stylesheet",
)


def apply_runtime_patch() -> None:
    """Install only on the Textual version whose parse and reparse replace the rules list."""
    try:
        import textual
        from textual.css import stylesheet
    except ImportError:
        return
    if textual.__version__ != "8.2.7":
        logger.warning("Skipping stylesheet runtime patch for Textual %s", textual.__version__)
        return
    install_patched_members(
        stylesheet,
        (_PATCH,),
        {"Stylesheet": ["apply"]},
        marker="_chrys_indexed_rule_order",
        label="stylesheet",
    )
