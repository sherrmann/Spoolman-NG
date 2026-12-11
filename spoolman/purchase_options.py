"""Resolve a filament's plain purchase links from the optional SpoolmanDB catalog."""

from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Annotated

from pydantic import BaseModel, Field, HttpUrl, TypeAdapter, model_validator


class PurchaseOption(BaseModel):
    """A shop link suitable for display without affiliate tracking."""

    store: str = Field(min_length=1)
    url: HttpUrl
    ships_to: list[str]


class _CatalogOption(PurchaseOption):
    affiliate: bool = False
    url_plain: HttpUrl | None = None

    @model_validator(mode="after")
    def require_plain_url(self) -> "_CatalogOption":
        if self.affiliate and self.url_plain is None:
            raise ValueError("An affiliate option requires a plain URL.")
        return self


class _Entry(BaseModel):
    ean: Annotated[str, Field(pattern=r"^[0-9]{8,14}$")] | None = None
    id: str | None = Field(None, min_length=1)
    options: list[_CatalogOption]

    @model_validator(mode="after")
    def require_identifier(self) -> "_Entry":
        if self.ean is None and self.id is None:
            raise ValueError("A purchase-options entry requires an EAN or a catalog ID.")
        return self


_entries = TypeAdapter(list[_Entry])


@dataclass
class PurchaseCatalog:
    """Indexes rebuilt together on external catalog sync."""

    by_ean: dict[str, list[PurchaseOption]] = field(default_factory=dict)
    by_id: dict[str, list[PurchaseOption]] = field(default_factory=dict)

    @classmethod
    def parse(cls, data: bytes, catalog_eans: Iterable[tuple[str, list[str]]]) -> "PurchaseCatalog":
        """Index explicit identifiers and resolve catalog variants with known spool EANs."""
        catalog = cls()
        for entry in _entries.validate_json(data):
            options = [
                PurchaseOption(store=opt.store, url=opt.url_plain or opt.url, ships_to=opt.ships_to)
                for opt in entry.options
            ]
            if entry.ean is not None:
                catalog.by_ean.setdefault(entry.ean, []).extend(options)
            if entry.id is not None:
                catalog.by_id.setdefault(entry.id, []).extend(options)

        for external_id, eans in catalog_eans:
            matched = [option for ean in eans for option in catalog.by_ean.get(ean, [])]
            if matched:
                catalog.by_id[external_id] = matched
        return catalog

    def lookup(self, article_number: str | None, external_id: str | None, regions: list[str]) -> list[PurchaseOption]:
        """Resolve the exact SKU first, then its catalog variant. Preserve catalog order."""
        options = self.by_ean.get(article_number or "", self.by_id.get(external_id or "", []))
        selected = {region.strip().casefold() for region in regions}
        result: list[PurchaseOption] = []
        for option in options:
            if selected and not any(region.strip().casefold() in selected for region in option.ships_to):
                continue
            if option not in result:
                result.append(option)
        return result
