"""Settings that can be changed by the user.

All settings are JSON encoded and stored in the database.
"""

import json
from dataclasses import dataclass
from enum import Enum


class SettingType(Enum):
    """The type of a setting."""

    BOOLEAN = "boolean"
    NUMBER = "number"
    STRING = "string"
    ARRAY = "array"
    OBJECT = "object"


@dataclass
class SettingDefinition:
    """A setting that can be changed by the user."""

    key: str
    type: SettingType
    default: str

    def validate_type(self, value: str) -> None:  # noqa: C901
        """Validate that the value has the correct type."""
        obj = json.loads(value)
        if self.type == SettingType.BOOLEAN:
            if not isinstance(obj, bool):
                raise ValueError(f"Setting {self.key} must be a boolean.")
        elif self.type == SettingType.NUMBER:
            if not isinstance(obj, (int, float)):
                raise ValueError(f"Setting {self.key} must be a number.")
        elif self.type == SettingType.STRING:
            if not isinstance(obj, str):
                raise ValueError(f"Setting {self.key} must be a string.")
        elif self.type == SettingType.ARRAY:
            if not isinstance(obj, list):
                raise ValueError(f"Setting {self.key} must be an array.")
            if self.key == "purchase_regions" and not all(isinstance(region, str) and region.strip() for region in obj):
                raise ValueError("Purchase regions must be nonempty region names.")
        elif self.type == SettingType.OBJECT:  # noqa: SIM102
            if not isinstance(obj, dict):
                raise ValueError(f"Setting {self.key} must be an object.")


SETTINGS: dict[str, SettingDefinition] = {}


def register_setting(key: str, typ: SettingType, default: str) -> None:
    """Register a setting."""
    SETTINGS[key] = SettingDefinition(key, typ, default)


def parse_setting(key: str) -> SettingDefinition:
    """Parse a setting key."""
    if key not in SETTINGS:
        raise ValueError(f"Setting {key} does not exist.")
    return SETTINGS[key]


register_setting("currency", SettingType.STRING, json.dumps("EUR"))
register_setting("round_prices", SettingType.BOOLEAN, json.dumps(obj=False))
register_setting("print_presets", SettingType.ARRAY, json.dumps([]))
register_setting("print_presets_filament", SettingType.ARRAY, json.dumps([]))
# Konva label-designer layouts for the client_v2 (Svelte) /labels page (upstream #label-designer).
# Stored as a JSON array of designs, mirroring how print_presets stores the v1 designer's presets.
register_setting("label_designs", SettingType.ARRAY, json.dumps([]))
# Default style for the 3D-printable filament swatch download; empty means the
# client-side default style. The known style keys live in the client
# (client/src/utils/swatch/styles.ts), so the backend only stores the string.
register_setting("swatch_style", SettingType.STRING, json.dumps(""))

register_setting("extra_fields_vendor", SettingType.ARRAY, json.dumps([]))
register_setting("extra_fields_filament", SettingType.ARRAY, json.dumps([]))
register_setting("extra_fields_spool", SettingType.ARRAY, json.dumps([]))
register_setting("extra_fields_location", SettingType.ARRAY, json.dumps([]))
register_setting("extra_fields_printer", SettingType.ARRAY, json.dumps([]))
register_setting("base_url", SettingType.STRING, json.dumps(""))

# Custom sidebar links (#92): [{label, url}] shown as extra nav entries.
register_setting("custom_links", SettingType.ARRAY, json.dumps([]))
# Custom per-spool action links (#140): [{name, url_template}] shown as buttons on the spool
# show page and list action menu, with {id} (and other spool fields) substituted.
register_setting("spool_action_links", SettingType.ARRAY, json.dumps([]))

register_setting("locations", SettingType.ARRAY, json.dumps([]))
register_setting("locations_spoolorders", SettingType.OBJECT, json.dumps({}))

# The client_v2 (Svelte) dashboard groups spools by a field the user picks (location, lot_nr,
# material, or a spool extra field), so its layout is stored per field rather than per location
# like the two settings above. dashboard_groups maps a field key to its ordered group keys (""
# being the unset group); dashboard_spoolorders maps a field key to a group key to its ordered
# spool ids.
register_setting("dashboard_groups", SettingType.OBJECT, json.dumps({}))
register_setting("dashboard_spoolorders", SettingType.OBJECT, json.dumps({}))

# When enabled, large weights/lengths are shown auto-scaled (e.g. 1.5 kg / 64.37 m) instead of raw
# grams/millimeters in the list and detail views (#85). Default off preserves the current display and
# is purely a client-side presentation choice — stored values and the API stay in grams/millimeters.
register_setting("unit_scaling", SettingType.BOOLEAN, json.dumps(obj=False))

# Global fallback low-stock threshold in absolute grams (#298 low-stock redesign). The merged
# per-filament Low Stock view flags a filament with no explicit low_stock_threshold once its aggregate
# remaining weight drops to/below this. Ships at 200 g so Low Stock is truthful out of the box (US5);
# set to 0 to disable the fallback (only explicit thresholds flag).
register_setting("low_stock_fallback_g", SettingType.NUMBER, json.dumps(200))
register_setting("purchase_links_enabled", SettingType.BOOLEAN, json.dumps(obj=True))
register_setting("purchase_regions", SettingType.ARRAY, json.dumps([]))

# AI provider foundation (#359): non-secret provider config plus per-feature toggles.
# Env vars (SPOOLMAN_AI_*) override these — see spoolman/ai.py for the resolution rules.
# The API key is deliberately NOT registered here: the generic /setting API returns every
# registered key's value and broadcasts changes over websockets, either of which would leak
# a secret. It lives under an unregistered key managed only by spoolman/ai.py.
# All feature toggles default off — AI must be invisible unless explicitly enabled.
register_setting("ai_base_url", SettingType.STRING, json.dumps(""))
register_setting("ai_model", SettingType.STRING, json.dumps(""))
register_setting("ai_vision_model", SettingType.STRING, json.dumps(""))
# Speech-to-text endpoint (#363), separate from the chat endpoint. The key is write-only
# and lives outside the registry (see spoolman/ai.py), like the chat key.
register_setting("ai_stt_base_url", SettingType.STRING, json.dumps(""))
register_setting("ai_stt_model", SettingType.STRING, json.dumps(""))
# Decision-model endpoint (typed questions, e.g. TypeSafe's Jev; see spoolman/decision.py). Its
# key is write-only and lives outside the registry, like the two keys above.
register_setting("ai_decision_base_url", SettingType.STRING, json.dumps(""))
register_setting("ai_decision_model", SettingType.STRING, json.dumps(""))
# Auto-send a voice transcript instead of dropping it into the box to review first.
register_setting("ai_voice_autosend", SettingType.BOOLEAN, json.dumps(obj=False))
register_setting("ai_feature_chat", SettingType.BOOLEAN, json.dumps(obj=False))
register_setting("ai_feature_scan_to_spool", SettingType.BOOLEAN, json.dumps(obj=False))
register_setting("ai_feature_nl_search", SettingType.BOOLEAN, json.dumps(obj=False))
register_setting("ai_feature_mcp", SettingType.BOOLEAN, json.dumps(obj=False))
register_setting("ai_feature_voice", SettingType.BOOLEAN, json.dumps(obj=False))
# Ask the decision model whether a new manufacturer duplicates an existing one (see
# spoolman/duplicates.py). The exact-name check needs no toggle and is always on.
register_setting("ai_feature_duplicate_check", SettingType.BOOLEAN, json.dumps(obj=False))
