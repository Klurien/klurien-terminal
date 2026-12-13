from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import SavedWorkspace, User
from app.schemas import (
    WorkspaceCreate,
    WorkspaceEnvelope,
    WorkspacesEnvelope,
    WorkspaceUpdate,
)
from app.services.auth import api_error, get_current_user, get_write_user
from app.services.provenance import iso_utc

router = APIRouter(prefix="/workspaces", tags=["workspaces"])

MAX_WORKSPACES = 20
MAX_LAYOUT_BYTES = 64_000


def _validate_layout(layout: dict) -> None:
    encoded = json.dumps(layout, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > MAX_LAYOUT_BYTES:
        raise api_error(422, "layout_too_large", f"Layout must be under {MAX_LAYOUT_BYTES} bytes.")


def _out(workspace: SavedWorkspace) -> dict:
    return {
        "id": str(workspace.id),
        "name": workspace.name,
        "layout": workspace.layout,
        "is_default": workspace.is_default,
        "updated_at": iso_utc(workspace.updated_at) or "",
    }


def _owned(db: Session, user: User, workspace_id: str) -> SavedWorkspace:
    try:
        identifier = uuid.UUID(workspace_id)
    except ValueError as exc:
        raise api_error(404, "workspace_not_found", "Workspace not found.") from exc
    workspace = db.execute(
        select(SavedWorkspace).where(SavedWorkspace.id == identifier, SavedWorkspace.user_id == user.id)
    ).scalar_one_or_none()
    if workspace is None:
        raise api_error(404, "workspace_not_found", "Workspace not found.")
    return workspace


def _envelope(workspaces: list[SavedWorkspace]) -> dict:
    return {
        "data": {"workspaces": [_out(workspace) for workspace in workspaces]},
        "meta": {"count": len(workspaces), "served_at": iso_utc(datetime.now(UTC))},
    }


def _all(db: Session, user: User) -> list[SavedWorkspace]:
    return list(
        db.execute(
            select(SavedWorkspace)
            .where(SavedWorkspace.user_id == user.id)
            .order_by(SavedWorkspace.updated_at.desc())
        ).scalars()
    )


@router.get("", response_model=WorkspacesEnvelope, summary="List saved workspaces")
def list_workspaces(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    return _envelope(_all(db, user))


@router.post("", response_model=WorkspaceEnvelope, status_code=201, summary="Save a workspace")
def create_workspace(
    payload: WorkspaceCreate,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    if len(_all(db, user)) >= MAX_WORKSPACES:
        raise api_error(409, "workspace_limit", f"At most {MAX_WORKSPACES} workspaces are allowed.")
    _validate_layout(payload.layout)
    workspace = SavedWorkspace(
        user_id=user.id,
        name=payload.name.strip(),
        layout=payload.layout,
        is_default=payload.is_default,
    )
    db.add(workspace)
    db.commit()
    db.refresh(workspace)
    return {"data": _out(workspace), "meta": {"served_at": iso_utc(datetime.now(UTC))}}


@router.get("/{workspace_id}", response_model=WorkspaceEnvelope, summary="Read a workspace")
def get_workspace(
    workspace_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    workspace = _owned(db, user, workspace_id)
    return {"data": _out(workspace), "meta": {"served_at": iso_utc(datetime.now(UTC))}}


@router.put("/{workspace_id}", response_model=WorkspaceEnvelope, summary="Update a workspace")
def update_workspace(
    workspace_id: str,
    payload: WorkspaceUpdate,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    workspace = _owned(db, user, workspace_id)
    if payload.layout is not None:
        _validate_layout(payload.layout)
        workspace.layout = payload.layout
    if payload.name is not None:
        workspace.name = payload.name.strip()
    if payload.is_default is not None:
        workspace.is_default = payload.is_default
    workspace.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(workspace)
    return {"data": _out(workspace), "meta": {"served_at": iso_utc(datetime.now(UTC))}}


@router.delete("/{workspace_id}", response_model=WorkspacesEnvelope, summary="Delete a workspace")
def delete_workspace(
    workspace_id: str,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    workspace = _owned(db, user, workspace_id)
    db.delete(workspace)
    db.commit()
    return _envelope(_all(db, user))
