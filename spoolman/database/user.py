"""Database helpers for optional user accounts (issue #52)."""

import secrets

from sqlalchemy import delete as sql_delete
from sqlalchemy import func, select
from sqlalchemy import update as sql_update
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman.database import models
from spoolman.database.utils import utc_now
from spoolman.exceptions import ItemNotFoundError
from spoolman.users import ROLE_ADMIN


async def create(db: AsyncSession, *, username: str, password_hash: str, role: str) -> models.User:
    """Add a new user account."""
    user = models.User(
        username=username,
        passkey_handle=secrets.token_hex(32),
        password_hash=password_hash,
        role=role,
        registered=utc_now().replace(microsecond=0),
    )
    db.add(user)
    await db.commit()
    return user


async def get_by_id(db: AsyncSession, user_id: int) -> models.User:
    """Get a user by ID, or raise ItemNotFoundError."""
    user = await db.get(models.User, user_id)
    if user is None:
        raise ItemNotFoundError(f"No user with ID {user_id} found.")
    return user


async def get_by_username(db: AsyncSession, username: str) -> models.User | None:
    """Get a user by username, or None."""
    return (await db.execute(select(models.User).where(models.User.username == username))).scalar_one_or_none()


async def list_all(db: AsyncSession) -> list[models.User]:
    """Return all users, ordered by id."""
    return list((await db.execute(select(models.User).order_by(models.User.id))).scalars().all())


async def count(db: AsyncSession) -> int:
    """Return the total number of users."""
    return int((await db.execute(select(func.count(models.User.id)))).scalar_one())


async def count_admins(db: AsyncSession) -> int:
    """Return the number of admin users (used to prevent removing the last admin)."""
    stmt = select(func.count(models.User.id)).where(models.User.role == ROLE_ADMIN)
    return int((await db.execute(stmt)).scalar_one())


async def update(
    db: AsyncSession,
    user_id: int,
    *,
    password_hash: str | None = None,
    role: str | None = None,
) -> models.User:
    """Update a user's password and/or role."""
    user = await get_by_id(db, user_id)
    if password_hash is not None:
        user.password_hash = password_hash
    if role is not None:
        user.role = role
    await db.commit()
    return user


async def delete(db: AsyncSession, user_id: int) -> None:
    """Delete a user."""
    user = await get_by_id(db, user_id)
    # SQLite installations can have foreign-key enforcement disabled. Delete by
    # immutable account identity in the same transaction before removing the user.
    await db.execute(sql_delete(models.Passkey).where(models.Passkey.user_handle == user.passkey_handle))
    await db.delete(user)
    await db.commit()


async def touch_last_login(db: AsyncSession, user: models.User) -> bool:
    """Record login against the exact account authenticated, including during a concurrent reset."""
    target = sql_update(models.User).where(
        models.User.id == user.id,
        models.User.username == user.username,
        models.User.password_hash == user.password_hash,
    )
    if user.passkey_handle is None:
        # First login after upgrade. The original salted password hash identifies
        # the legacy account even if its username and SQLite row ID are reused.
        # Concurrent first logins keep whichever handle was initialized first.
        target = target.values(passkey_handle=func.coalesce(models.User.passkey_handle, secrets.token_hex(32)))
    else:
        target = target.where(models.User.passkey_handle == user.passkey_handle)
    result = await db.execute(target.values(last_login=utc_now().replace(microsecond=0)))
    if result.rowcount != 1:
        return False
    # Read the winning handle and role while the write lock is held. MySQL's
    # ordinary repeatable-read SELECT could still see a pre-initialization handle.
    await db.refresh(user, with_for_update=True)
    await db.commit()
    return True
