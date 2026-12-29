"""Helper functions for interacting with tag database objects.

Kept out of `spool.py`, which is already the largest module in the tree, but following
its conventions exactly: `AsyncSession` first, exceptions from `spoolman.exceptions`,
and the websocket event emitted after the commit.

This module is the ONE place a UID gets normalized, on the way in and on every lookup.
Doing it in a Pydantic validator would read better but would only cover callers that
arrive over HTTP -- and the unique constraint is worthless if any other path (an
importer, a migration backfill, a future tag codec) can write a differently-shaped UID.

It is also the one place that decides what a tag points at. A tag identifies a spool or a
filament today, and `models.Tag` can address more than that -- including things that are
not rows at all, such as a location -- so `target_type` is set from the thing being linked
and every read here says which kind it found rather than assuming. The database has no
CHECK enforcing "exactly one target": no migration in this tree uses one and MySQL below
8.0.16 silently ignores them, so a single enforced write path is worth more than a
constraint that is real on three databases out of four.

The spool entry points keep this fork's original names (`link`, `unlink`,
`find_spool_by_uid`, `try_link`), which its NFC lookup modules call; upstream renamed them
`link_spool` and so on when it added filament tags (6520ce6d), and both spellings exist here.
"""

import logging
import math

import sqlalchemy
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman import tag_decode
from spoolman.api.v1.models import EventType
from spoolman.database import filament, models, spool, vendor
from spoolman.database.utils import utc_now
from spoolman.exceptions import ItemCreateError, ItemNotFoundError, TagConflictError
from spoolman.tags import TARGET_FILAMENT, TARGET_SPOOL, normalize_format, normalize_uid, require_whole_bytes

logger = logging.getLogger(__name__)

# The row kinds a tag can be linked to. Both carry a `tags` collection and an `id`, which is
# all the shared link and unlink paths below need from them.
Target = models.Spool | models.Filament


async def _get_tag_by_uid(db: AsyncSession, uid: str) -> models.Tag | None:
    """Get the tag with this exact normalized UID, if any. Hits the unique index."""
    stmt = sqlalchemy.select(models.Tag).where(models.Tag.uid == uid)
    return (await db.execute(stmt)).scalar_one_or_none()


def _target_type(target: Target) -> str:
    return TARGET_SPOOL if isinstance(target, models.Spool) else TARGET_FILAMENT


def _holds(tag: models.Tag, target: Target) -> bool:
    """Whether `tag` is linked to exactly this target.

    Compared on the foreign key for the target's own kind, so spool 7 and filament 7 are never
    mistaken for each other: the other kind's column is null on the tag. A target that has not
    been flushed has no id yet and holds nothing.
    """
    held = tag.spool_id if isinstance(target, models.Spool) else tag.filament_id
    return held is not None and held == target.id


async def _changed(db: AsyncSession, target: Target) -> None:
    """Emit the target's ordinary `updated` event; its tags are part of its payload.

    A filament's tags are also part of every one of its spools' payloads, since a spool embeds
    its filament, so those spools are re-announced too, as every other filament change does
    (#130).
    """
    if isinstance(target, models.Spool):
        await spool.spool_changed(target, EventType.UPDATED)
    else:
        await filament.filament_changed(target, EventType.UPDATED)
        await spool.notify_spools_of_filament_change(db, target.id)


def _conflict(uid: str, existing: models.Tag) -> TagConflictError:
    """Describe a UID that is already spoken for.

    The holder's id is included when there is one, which is what lets a client offer "move it
    here". A kind addressed by value (a location) has no id, and the message says what holds
    the tag instead.
    """
    if existing.spool_id is not None:
        return TagConflictError(
            f"Tag {uid} is already linked to spool {existing.spool_id}.",
            spool_id=existing.spool_id,
        )
    if existing.filament_id is not None:
        return TagConflictError(
            f"Tag {uid} is already linked to filament {existing.filament_id}.",
            filament_id=existing.filament_id,
        )
    return TagConflictError(f"Tag {uid} is already linked to {existing.target_type} {existing.target_value}.")


def _append(target: Target, uid: str, tag_format: str | None) -> models.Tag:
    """Add a new tag to a loaded target. The caller has checked that nothing else holds the UID."""
    # Only a binding that does not exist yet has to be whole bytes. One stored at odd length
    # before the check existed still re-links idempotently and still reports a conflict.
    require_whole_bytes(uid)
    tag = models.Tag(
        uid=uid,
        target_type=_target_type(target),
        format=tag_format,
        added=utc_now().replace(microsecond=0),
    )
    target.tags.append(tag)
    return tag


async def _link(
    db: AsyncSession, target: Target, uid: str, tag_format: str | None, *, commit: bool = True
) -> models.Tag:
    """Link an already-normalized UID to a loaded spool or filament. See `link_spool`."""
    existing = await _get_tag_by_uid(db, uid)
    if existing is not None:
        if not _holds(existing, target):
            raise _conflict(uid, existing)
        if tag_format is not None and existing.format != tag_format:
            existing.format = tag_format
            if not commit:
                await db.flush()
                return existing
            await db.commit()
            await _changed(db, target)
        return existing

    tag = _append(target, uid, tag_format)
    try:
        if not commit:
            await db.flush()
            return tag
        await db.commit()
    except IntegrityError:
        # Two clients linked the same UID at the same time and the unique index caught
        # the loser. The database, not the read above, is what makes "one tag, one thing"
        # true; report the winner the same way a sequential conflict is reported.
        await db.rollback()
        winner = await _get_tag_by_uid(db, uid)
        if winner is None:
            raise
        raise _conflict(uid, winner) from None

    await _changed(db, target)
    return tag


async def _unlink(db: AsyncSession, target: Target, uid: str) -> None:
    """Unlink an already-normalized UID from a loaded spool or filament. See `unlink_spool`."""
    for tag in target.tags:
        if tag.uid == uid:
            # delete-orphan on the relationship turns this into the DELETE.
            target.tags.remove(tag)
            break
    else:
        raise ItemNotFoundError(f"{_target_type(target).capitalize()} {target.id} has no tag with UID {uid}.")

    # Commit before notifying so the change is durable and visible to subsequent
    # requests; post-commit notification must be the last, infallible step.
    await db.commit()
    await _changed(db, target)


async def link_spool(
    *,
    db: AsyncSession,
    spool_id: int,
    uid: str,
    tag_format: str | None = None,
) -> models.Tag:
    """Link a physical tag to a spool.

    Re-linking a UID to the spool that already holds it is idempotent; if the request
    carries a format and the stored row has a different one, the stored one is refined,
    since a later scan generally knows more about the tag than the first one did.

    Args:
        db: Database session.
        spool_id: The spool to link the tag to.
        uid: The tag UID in any shape; normalized here.
        tag_format: Optional tag format name, e.g. "ntag".

    Returns:
        models.Tag: The linked tag.

    Raises:
        ItemNotFoundError: If no spool with that ID exists.
        TagConflictError: If the UID is already linked to anything else, spool or filament.
        ValueError: If the UID or format is not valid, or a new binding's UID is not a whole
            number of bytes. A UID already stored at odd length stays findable, unlinkable and
            idempotently re-linkable to what holds it; it just cannot be bound anew.

    """
    uid = normalize_uid(uid)
    tag_format = normalize_format(tag_format)
    return await _link(db, await spool.get_by_id(db, spool_id), uid, tag_format)


# This fork's name for link_spool, which its NFC lookup modules call.
link = link_spool


async def link_filament(
    *,
    db: AsyncSession,
    filament_id: int,
    uid: str,
    tag_format: str | None = None,
) -> models.Tag:
    """Link a physical tag to a filament. Same rules as `link_spool`, across both kinds.

    Raises:
        ItemNotFoundError: If no filament with that ID exists.
        TagConflictError: If the UID is already linked to anything else, spool or filament.
        ValueError: If the UID or format is not valid.

    """
    uid = normalize_uid(uid)
    tag_format = normalize_format(tag_format)
    return await _link(db, await filament.get_by_id(db, filament_id), uid, tag_format)


async def try_link(
    *,
    db: AsyncSession,
    spool_id: int,
    uid: str,
    tag_format: str | None = None,
) -> models.Tag | None:
    """Best-effort variant of `link`, for opportunistic binding.

    Used by the fork's NFC lookup modules (spoolman.tigertag_lookup, qidi_lookup,
    openprinttag_lookup) when a spool was matched some other way -- a fuzzy filament match,
    say -- and the read that found it also carries a fresh physical tag UID worth remembering
    for next time. That binding is a nice-to-have, not the point of the request: a UID already
    claimed by a different spool or by a filament (a stale scan, a losing race, a tag that
    identifies a filament type) must not turn a successful read into a failed one, so the
    conflict is swallowed and logged rather than raised.

    Returns:
        models.Tag | None: The linked tag, or None if the UID was not valid or was already
            linked to something else.

    """
    try:
        return await link(db=db, spool_id=spool_id, uid=uid, tag_format=tag_format)
    except ValueError:
        logger.debug('Not auto-binding: "%s" is not a valid tag UID.', uid)
        return None
    except TagConflictError:
        logger.debug("Not auto-binding: uid %s is already linked to something else.", uid)
        return None


async def create_and_link_spool(
    *,
    db: AsyncSession,
    filament_id: int,
    uid: str | None,
    tag_format: str,
    used_weight: float | None = None,
    new_filament: models.Filament | None = None,
) -> tuple[models.Spool, bool]:
    """Commit a new spool and its optional tag together, or return the spool that won the UID.

    ``new_filament`` is a staged catalog entry owned by this spool. It commits with the
    spool and gets its added event after that commit.
    """
    try:
        item = await spool.build(db=db, filament_id=filament_id, used_weight=used_weight)
        if uid is not None:
            await db.flush()
            await _link(db, item, uid, normalize_format(tag_format), commit=False)
        await db.commit()
    except TagConflictError:
        await db.rollback()
        if uid is not None and (winner := await find_spool_by_uid(db, uid)) is not None:
            return winner, False
        raise
    except BaseException:
        await db.rollback()
        raise

    if new_filament is not None:
        await filament.filament_changed(new_filament, EventType.ADDED)
    await spool.spool_changed(item, EventType.ADDED)
    return item, True


# The importer's view of the tag table, by UID. It holds the tags stored when the import began and
# the ones the import has staged, which have no id yet.
ImportTags = dict[str, models.Tag]


async def load_for_import(db: AsyncSession) -> ImportTags:
    """Load every tag once, so that an import does not need a query per UID."""
    return {tag.uid: tag for tag in (await db.execute(sqlalchemy.select(models.Tag))).scalars()}


async def match_for_import(db: AsyncSession, model: type[Target], uids: list[str], tags: ImportTags) -> Target | None:
    """Find the one row that these normalized UIDs already identify, or None if all of them are new.

    Raises:
        TagConflictError: If a UID is linked to another kind of thing, or two are linked to
            different rows.

    """
    match = None
    for uid in uids:
        tag = tags.get(uid)
        if tag is None or tag.id is None:
            continue
        held = tag.spool_id if model is models.Spool else tag.filament_id
        if held is None or (match is not None and held != match.id):
            raise _conflict(uid, tag)
        match = match or await db.get(model, held)
    return match


def stage_for_import(target: Target, uids: list[str], tags: ImportTags) -> None:
    """Link normalized UIDs to a target that the import commits later together with all its rows.

    The rules are those of `link_spool`. Tags the target holds that are not listed stay linked.

    Raises:
        TagConflictError: If a UID is linked to anything else, or staged for another target.
        ValueError: If a new binding's UID is not a whole number of bytes.

    """
    for uid in uids:
        tag = tags.get(uid)
        if tag is None:
            tags[uid] = _append(target, uid, None)
        elif tag.id is None:
            if tag not in target.tags:
                raise TagConflictError(f"Tag {uid} is already used by an earlier row.")
        elif not _holds(tag, target):
            raise _conflict(uid, tag)


async def unlink_spool(*, db: AsyncSession, spool_id: int, uid: str) -> None:
    """Unlink a tag from a spool.

    Args:
        db: Database session.
        spool_id: The spool the tag is linked to.
        uid: The tag UID in any shape; normalized here.

    Raises:
        ItemNotFoundError: If the spool does not exist, or does not hold that tag.
        ValueError: If the UID is not valid.

    """
    uid = normalize_uid(uid)
    await _unlink(db, await spool.get_by_id(db, spool_id), uid)


# This fork's name for unlink_spool.
unlink = unlink_spool


async def unlink_filament(*, db: AsyncSession, filament_id: int, uid: str) -> None:
    """Unlink a tag from a filament. Same rules as `unlink_spool`.

    Raises:
        ItemNotFoundError: If the filament does not exist, or does not hold that tag.
        ValueError: If the UID is not valid.

    """
    uid = normalize_uid(uid)
    await _unlink(db, await filament.get_by_id(db, filament_id), uid)


async def find_by_uid(db: AsyncSession, uid: str) -> Target | None:
    """Find the spool or filament a tag UID is linked to, or None if the tag is unknown.

    Raises:
        ValueError: If the UID is not valid.

    """
    tag = await _get_tag_by_uid(db, normalize_uid(uid))
    if tag is None:
        return None
    if tag.spool_id is not None:
        return await spool.get_by_id(db, tag.spool_id)
    if tag.filament_id is not None:
        return await filament.get_by_id(db, tag.filament_id)
    # A kind addressed by value (a location) resolves to no row, and nothing reads those yet.
    return None


async def find_spool_by_uid(db: AsyncSession, uid: str) -> models.Spool | None:
    """Find the spool a tag UID is linked to, or None if the tag is unknown.

    Args:
        db: Database session.
        uid: The tag UID in any shape; normalized here.

    Returns:
        models.Spool | None: The spool holding that tag.

    Raises:
        ValueError: If the UID is not valid.

    """
    tag = await _get_tag_by_uid(db, normalize_uid(uid))
    # A known tag that points at something other than a spool is not a spool match, and
    # answering with one would be a lie. `spool_id` carries that on its own: it is null
    # for every other kind of target.
    if tag is None or tag.spool_id is None:
        return None
    return await spool.get_by_id(db, tag.spool_id)


def _check_finite(*values: float | None) -> None:
    """Refuse NaN and infinity: they are not storable, and not JSON either."""
    if any(v is not None and not math.isfinite(v) for v in values):
        raise ItemCreateError("Decoded tag contains a non-finite number.")


# Filament diameters in mm. Real filaments are 1.75 and 2.85; a value outside this range is a bad
# tag, and a huge or tiny one breaks the length math when the spool is read back.
_MIN_DIAMETER_MM = 0.5
_MAX_DIAMETER_MM = 5.0

# Density in g/cm3. Upper end covers every material in APPROXIMATE_DENSITY_BY_MATERIAL, plus
# real sinterable metal-fill filaments (bronze/steel MIM feedstock at ~92-95% metal loading,
# ~7.7-8.9 g/cm3), with margin. Lower end leaves room below PP (~0.90, the lowest common
# spooled material) for niche pre-foamed filament stock -- itself foamed before spooling, not
# the LW/foaming filaments whose agent expands at the nozzle: those still spool at normal
# density, since this field describes the strand on the spool, not the printed part. Same
# reasoning as diameter: a value outside this range breaks length_from_weight's weight/density
# division when the spool is read back.
_MIN_DENSITY_G_CM3 = 0.3
_MAX_DENSITY_G_CM3 = 10.0

# Weight in grams. 50kg is well over twice the heaviest real spool; same length-math concern.
_MIN_WEIGHT_G = 1.0
_MAX_WEIGHT_G = 50000.0


def _check_in_range(label: str, value: float | None, low: float, high: float) -> None:
    """Refuse a value outside a sane physical range. None (field not on the tag) passes."""
    if value is not None and not low <= value <= high:
        raise ItemCreateError(f"Decoded {label} {value} is outside the supported range.")


# Tolerances for matching an existing filament's diameter/weight against a decoded tag.
# Both columns are plain floats, single precision on MySQL/MariaDB, so an exact `==` never
# hits there even for the same nominal value (e.g. 2.85 round-trips imprecisely).
_DIAMETER_MATCH_TOLERANCE_MM = 0.01
_WEIGHT_MATCH_TOLERANCE_G = 1.0


def _matches(candidate_value: float | None, target_value: float | None, tolerance: float) -> bool:
    """Whether two optional floats are the same value, within tolerance. None matches only None."""
    if candidate_value is None or target_value is None:
        return candidate_value is None and target_value is None
    return math.isclose(candidate_value, target_value, abs_tol=tolerance)


async def _find_filament_for_product(
    db: AsyncSession,
    decoded: tag_decode.DecodedTag,
    vendor_item: models.Vendor | None,
    diameter: float,
    color_hex: str | None,
) -> models.Filament | None:
    """Find the filament this product already has, so a new roll reuses it.

    A filament is one product: vendor, name, material, color, diameter and nominal weight
    together. The tag's instance UUID identifies the roll and is deliberately not used here.
    Without a name or a material there is no product to match, so nothing is reused. Diameter
    and weight are compared with a tolerance rather than SQL equality -- see the constants above.
    """
    if decoded.name is None or decoded.material is None:
        return None
    stmt = sqlalchemy.select(models.Filament).where(
        models.Filament.name == decoded.name,
        models.Filament.material == decoded.material,
        models.Filament.vendor_id == (vendor_item.id if vendor_item is not None else None),
        # Older NFC-created rows can have lowercase hex; regular API writes use uppercase.
        sqlalchemy.func.upper(models.Filament.color_hex) == color_hex,
    )
    candidates = (await db.execute(stmt)).unique().scalars().all()
    for candidate in candidates:
        if _matches(candidate.diameter, diameter, _DIAMETER_MATCH_TOLERANCE_MM) and _matches(
            candidate.weight,
            decoded.weight,
            _WEIGHT_MATCH_TOLERANCE_G,
        ):
            return candidate
    return None


async def create_spool_from_decoded_tag(
    *,
    db: AsyncSession,
    uid: str,
    tag_format: str | None,
    decoded: tag_decode.DecodedTag,
) -> models.Spool:
    """Create a spool from a decoded tag and link the tag to it, reusing the filament if it exists.

    Only ever called for a UID that `find_spool_by_uid` just reported as unknown, from an
    opt-in path (see spoolman/api/v1/tag.py) -- this function does not check that itself, so
    a caller that skips the check can create a duplicate spool for an already-linked tag.

    The nominal weight belongs to the filament, the measured weight of this roll to the spool's
    initial weight, and the weight the tag says is already used is shown but never applied.

    Args:
        db: Database session.
        uid: The tag UID in any shape; normalized here (also normalized again by `link`).
        tag_format: The tag format that was decoded, e.g. "openprinttag".
        decoded: The decoded tag contents.

    Returns:
        models.Spool: The newly created spool, linked to the tag.

    Raises:
        ItemCreateError: If the decoded values are not storable. Nothing is written in that case.
        TagConflictError: If another request linked this UID first. Vendor, filament, spool and
            tag are one transaction here, so the rollback alone undoes everything this call
            flushed; callers should fall back to `find_spool_by_uid`.

    """
    uid = normalize_uid(uid)

    # Fall back to a default only when the tag does not carry the field. An explicit zero is not
    # a missing value: validation refuses it.
    density = decoded.density if decoded.density is not None else tag_decode.density_or_fallback(decoded.material)
    diameter = decoded.diameter if decoded.diameter is not None else 1.75
    _check_finite(density, diameter, decoded.weight, decoded.initial_weight, decoded.spool_weight)
    _check_in_range("diameter", diameter, _MIN_DIAMETER_MM, _MAX_DIAMETER_MM)
    _check_in_range("density", density, _MIN_DENSITY_G_CM3, _MAX_DENSITY_G_CM3)
    _check_in_range("weight", decoded.weight, _MIN_WEIGHT_G, _MAX_WEIGHT_G)
    _check_in_range("initial_weight", decoded.initial_weight, _MIN_WEIGHT_G, _MAX_WEIGHT_G)
    _check_in_range("spool_weight", decoded.spool_weight, _MIN_WEIGHT_G, _MAX_WEIGHT_G)

    # Everything is validated before the first write.
    try:
        # Local imports: the API modules import this one, so importing them at module level
        # would be circular.
        from spoolman.api.v1.filament import FilamentParameters  # noqa: PLC0415
        from spoolman.api.v1.spool import SpoolParameters  # noqa: PLC0415
        from spoolman.api.v1.vendor import VendorParameters  # noqa: PLC0415

        if decoded.vendor_name:
            VendorParameters(name=decoded.vendor_name)
        filament_parameters = FilamentParameters(
            density=density,
            diameter=diameter,
            material=decoded.material,
            name=decoded.name,
            weight=decoded.weight,
            spool_weight=decoded.spool_weight,
            color_hex=decoded.color_hex,
            article_number=decoded.article_number,
            settings_extruder_temp=decoded.extruder_temp,
            settings_bed_temp=decoded.bed_temp,
        )
        SpoolParameters(filament_id=1, initial_weight=decoded.initial_weight, spool_weight=decoded.spool_weight)
    except ValidationError as e:
        raise ItemCreateError(f"Decoded tag values are not storable: {e}") from e

    # Vendor, filament, spool and the tag link are flushed, not committed, so a value a later
    # step refuses (or a concurrent request winning a UID race) rolls back everything this call
    # flushed in one step -- no manual per-row cleanup, no window where another request can
    # reuse a row that then gets deleted out from under it. Events are sent only after the one
    # commit below, and only for rows this call actually created.
    vendor_created = filament_created = False
    try:
        vendor_item = None
        if decoded.vendor_name:
            vendor_id = await vendor.find_id_by_exact_name(db, decoded.vendor_name)
            vendor_item = await vendor.get_by_id(db, vendor_id) if vendor_id is not None else None
            if vendor_item is None:
                vendor_item = await vendor.create(db=db, name=decoded.vendor_name, commit=False)
                vendor_created = True

        filament_item = await _find_filament_for_product(
            db, decoded, vendor_item, diameter, filament_parameters.color_hex
        )
        if filament_item is None:
            filament_item = await filament.create(
                db=db,
                density=density,
                diameter=diameter,
                material=decoded.material,
                name=decoded.name,
                vendor_id=vendor_item.id if vendor_item is not None else None,
                weight=decoded.weight,
                spool_weight=decoded.spool_weight,
                article_number=decoded.article_number,
                color_hex=filament_parameters.color_hex,
                settings_extruder_temp=decoded.extruder_temp,
                settings_bed_temp=decoded.bed_temp,
                commit=False,
            )
            filament_created = True

        spool_item = await spool.build(
            db=db,
            filament_id=filament_item.id,
            initial_weight=decoded.initial_weight,
            spool_weight=decoded.spool_weight,
        )

        await db.flush()
        await _link(db, spool_item, uid, normalize_format(tag_format), commit=False)
        await db.commit()
    except BaseException:
        await db.rollback()
        raise

    if vendor_created:
        await vendor.vendor_changed(vendor_item, EventType.ADDED)
    if filament_created:
        await filament.filament_changed(filament_item, EventType.ADDED)
    await spool.spool_changed(spool_item, EventType.ADDED)
    return spool_item
