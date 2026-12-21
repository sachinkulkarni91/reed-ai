"""Send a meeting's action items to the DNOPs Action Board.

DNOPs groups board activities by demand, with a "Project-level Actions" bucket
for work not tied to a single demand (``demand_id`` NULL). So each action item
is first sorted: Claude reads the item next to the project's open demands and
either names the one demand it clearly belongs to or leaves it project-level.
The caller can override every assignment before anything is created.

Auth is a DNOPs user (DNOPS_EMAIL / DNOPS_PASSWORD). It needs the
project_manager or super_admin role: recruiters cannot create project-level
activities.
"""
from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from typing import Optional

import httpx
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from ..config import settings
from ..db import engine
from ..models import ActionItem, ActionItemStatus, Meeting

log = logging.getLogger(__name__)

EXTERNAL_PREFIX = "dnops:"
PRIORITIES = {"critical", "high", "medium", "low"}


class DnopsError(Exception):
    pass


class DnopsClient:
    def __init__(self) -> None:
        if not (settings.dnops_api_url and settings.dnops_email and settings.dnops_password):
            raise DnopsError(
                "DNOPs is not configured. Set DNOPS_API_URL, DNOPS_EMAIL and DNOPS_PASSWORD."
            )
        self.base = settings.dnops_api_url.rstrip("/") + "/api/v1"
        self._http = httpx.AsyncClient(timeout=60)
        self.me: dict = {}

    async def __aenter__(self) -> "DnopsClient":
        try:
            r = await self._http.post(
                f"{self.base}/auth/login",
                json={"email": settings.dnops_email, "password": settings.dnops_password},
            )
        except httpx.HTTPError as exc:
            await self._http.aclose()
            raise DnopsError(f"Could not reach DNOPs at {settings.dnops_api_url}: {exc}") from exc
        if r.status_code != 200:
            await self._http.aclose()
            raise DnopsError(f"DNOPs sign-in failed ({r.status_code}): {_detail(r)}")
        body = r.json()
        self.me = body["user"]
        self._http.headers["Authorization"] = f"Bearer {body['access_token']}"
        return self

    async def __aexit__(self, *_exc) -> None:
        await self._http.aclose()

    async def _get(self, path: str, **params) -> list[dict]:
        r = await self._http.get(f"{self.base}{path}", params=params)
        if r.status_code != 200:
            raise DnopsError(f"DNOPs {path} failed ({r.status_code}): {_detail(r)}")
        return r.json()

    async def projects(self) -> list[dict]:
        return await self._get("/projects")

    async def demands(self, project_id: str) -> list[dict]:
        return await self._get("/demands", project_id=project_id)

    async def users(self) -> list[dict]:
        # The slim list is open to every internal role; the full one is admin-only.
        try:
            return await self._get("/users/assignable")
        except DnopsError:
            return await self._get("/users")

    async def create_activity(self, payload: dict) -> dict:
        r = await self._http.post(f"{self.base}/activities", json=payload)
        if r.status_code != 201:
            raise DnopsError(f"({r.status_code}) {_detail(r)}")
        return r.json()


def _detail(r: httpx.Response) -> str:
    try:
        return str(r.json().get("detail", r.text))[:300]
    except Exception:
        return r.text[:300]


# -- sorting items into demands ---------------------------------------------- #
class Placement(BaseModel):
    item_id: int
    demand_code: Optional[str] = Field(
        default=None,
        description="Code of the single demand this action is about (e.g. DMD-0181), "
        "or null when it is project-level.",
    )
    reason: str = Field(description="One short sentence explaining the choice.")


class Placements(BaseModel):
    placements: list[Placement] = Field(default_factory=list)


CLASSIFY_PROMPT = (
    "Sort each meeting action item onto a staffing project's Action Board.\n"
    "The board groups actions by DEMAND (one open role being hired for). An action "
    "belongs to a demand only when it is specifically about filling that role: "
    "sourcing, screening, interviewing, a named candidate's CV or slot for that "
    "role, client feedback on that role, and so on. Match on the role name, "
    "designation, skills, or anything in the demand's notes.\n"
    "Everything else is PROJECT-LEVEL (demand_code null): logistics, travel, "
    "office or general coordination, billing, anything spanning several demands, "
    "and anything where the role is unclear. When in doubt, choose project-level - "
    "a wrong demand hides the action from the people who need it.\n"
    "Return one placement per item, using the exact demand code.\n\n"
)


def _demand_line(d: dict) -> str:
    bits = [d["code"], d["role"]]
    if d.get("designation"):
        bits.append(f"designation: {d['designation']}")
    if d.get("skills"):
        bits.append("skills: " + ", ".join(d["skills"][:10]))
    if d.get("city"):
        bits.append(f"city: {d['city']}")
    if d.get("notes"):
        bits.append("notes: " + re.sub(r"\s+", " ", d["notes"])[:160])
    bits.append(f"status: {d['status']}")
    return " | ".join(bits)


async def _classify(items: list[ActionItem], demands: list[dict]) -> dict[int, tuple[Optional[str], str]]:
    """item id -> (demand id or None, reason)."""
    if not demands:
        return {i.id: (None, "This project has no demands.") for i in items}

    from .llm import _parse

    lines = ["DEMANDS:"] + [_demand_line(d) for d in demands] + ["", "ACTION ITEMS:"]
    for i in items:
        lines.append(
            f"[{i.id}] {i.title}"
            + (f" - {i.description}" if i.description else "")
            + (f' (said: "{i.quote}")' if i.quote else "")
        )
    result: Placements = await _parse(
        [{"type": "text", "text": CLASSIFY_PROMPT}], "\n".join(lines), Placements, 4000, "dnops-classify"
    )
    by_code = {d["code"].upper(): d["id"] for d in demands}
    out: dict[int, tuple[Optional[str], str]] = {}
    for p in result.placements:
        demand_id = by_code.get((p.demand_code or "").strip().upper())
        out[p.item_id] = (demand_id, p.reason)
    for i in items:
        out.setdefault(i.id, (None, "Not placed by the classifier; left project-level."))
    return out


# -- choosing the project ---------------------------------------------------- #
class ProjectChoice(BaseModel):
    project_number: Optional[int] = Field(
        default=None,
        description="Number of the one project these action items belong to, "
        "or null when no project clearly fits or several fit equally.",
    )
    reason: str = Field(description="One short sentence naming the evidence used.")


PROJECT_PROMPT = (
    "Pick the staffing project a meeting's action items belong on.\n"
    "Each project is one client engagement with its own open demands (roles being "
    "hired for). Decide from the evidence in the action items themselves: the "
    "client or project named, the roles and skills discussed, the people and "
    "candidates mentioned, and how they line up with a project's demands. The "
    "meeting title and summary are supporting evidence.\n"
    "Choose a project only when the evidence clearly points to it. If the items "
    "span several clients, or nothing ties them to a project, return null - a "
    "person will choose.\n"
    "Keep the reason to one plain sentence and refer to the project by its name, "
    "never by its number.\n\n"
)


async def suggest_project(meeting_id: int, item_ids: list[int] | None = None) -> dict:
    """The DNOPs project this meeting's action items most plausibly belong to."""
    import asyncio

    with Session(engine) as session:
        meeting = session.get(Meeting, meeting_id)
        if meeting is None:
            raise ValueError(f"Meeting {meeting_id} not found")
        items = _pushable(session, meeting_id, item_ids)
        title = meeting.title
        summary = meeting.intelligence.summary if meeting.intelligence else ""
    if not items:
        return {"project_id": None, "reason": "No action items to go on."}

    async with DnopsClient() as client:
        projects = await client.projects()
        demand_lists = await asyncio.gather(
            *(client.demands(p["id"]) for p in projects), return_exceptions=True
        )
    if not projects:
        return {"project_id": None, "reason": "No DNOPs projects are visible to this account."}

    lines = ["PROJECTS:"]
    for n, (p, demands) in enumerate(zip(projects, demand_lists), start=1):
        lines.append(f"{n}. {p['name']}" + (f" (client: {p['client_name']})" if p.get("client_name") else ""))
        if isinstance(demands, list):
            for d in demands:
                if d.get("status") in ("closed_filled", "closed_cancelled"):
                    continue
                skills = ", ".join((d.get("skills") or [])[:6])
                lines.append(f"   - {d['code']} {d['role']}" + (f" [{skills}]" if skills else ""))
    lines += ["", f"MEETING TITLE: {title}"]
    if summary:
        lines += ["MEETING SUMMARY:", summary[:2500]]
    lines += ["", "ACTION ITEMS:"]
    for i in items:
        lines.append(
            f"- {i.title}"
            + (f" - {i.description}" if i.description else "")
            + (f" (owner: {i.owner})" if i.owner else "")
            + (f' (said: "{i.quote}")' if i.quote else "")
        )

    from .llm import _parse

    choice: ProjectChoice = await _parse(
        [{"type": "text", "text": PROJECT_PROMPT}], "\n".join(lines), ProjectChoice, 600, "dnops-project"
    )
    n = choice.project_number
    picked = projects[n - 1] if n and 1 <= n <= len(projects) else None
    # Keep the explanation to its first sentence; the model sometimes rambles on.
    reason = re.split(r"(?<=[.!?])\s|\}", re.sub(r"\s+", " ", choice.reason).strip(), maxsplit=1)[0][:240]
    return {"project_id": picked["id"] if picked else None, "reason": reason}


# -- owners ------------------------------------------------------------------ #
def _norm(name: str) -> str:
    name = re.sub(r"\([^)]*\)", " ", name or "")
    return re.sub(r"[^a-z ]", "", name.lower()).strip()


def match_owner(users: list[dict], owner: str | None, owner_email: str | None) -> Optional[dict]:
    """The DNOPs user an action item's owner refers to, if unambiguous."""
    active = [u for u in users if u.get("is_active", True)]
    if owner_email:
        for u in active:
            if (u.get("email") or "").lower() == owner_email.lower():
                return u
    want = _norm(owner or "")
    if not want:
        return None
    exact = [u for u in active if _norm(u["name"]) == want]
    if len(exact) == 1:
        return exact[0]
    parts = set(want.split())
    loose = [u for u in active if parts and (parts <= set(_norm(u["name"]).split()) or set(_norm(u["name"]).split()) <= parts)]
    return loose[0] if len(loose) == 1 else None


# -- plan + push ------------------------------------------------------------- #
def _pushable(session: Session, meeting_id: int, item_ids: list[int] | None) -> list[ActionItem]:
    query = select(ActionItem).where(ActionItem.meeting_id == meeting_id)
    if item_ids:
        query = query.where(ActionItem.id.in_(item_ids))  # type: ignore[attr-defined]
    return [
        i for i in session.exec(query).all()
        if not i.external_id and i.status != ActionItemStatus.dismissed
    ]


async def plan(meeting_id: int, project_id: str, item_ids: list[int] | None = None) -> dict:
    """Proposed placement for every pushable item; creates nothing."""
    with Session(engine) as session:
        if session.get(Meeting, meeting_id) is None:
            raise ValueError(f"Meeting {meeting_id} not found")
        items = _pushable(session, meeting_id, item_ids)

    async with DnopsClient() as client:
        demands = await client.demands(project_id)
        users = await client.users()
        me = client.me

    open_demands = [d for d in demands if d.get("status") not in ("closed_filled", "closed_cancelled")]
    placed = await _classify(items, open_demands) if items else {}
    rows = []
    for i in items:
        demand_id, reason = placed[i.id]
        owner = match_owner(users, i.owner, i.owner_email)
        rows.append({
            "item_id": i.id,
            "title": i.title,
            "demand_id": demand_id,
            "reason": reason,
            "owner": i.owner,
            "owner_matched": owner["name"] if owner else None,
            "owner_fallback": None if owner else me["name"],
            "owner_user_id": (owner or me)["id"],
            "priority": i.priority if i.priority in PRIORITIES else "medium",
            "due_date": _iso_date(i.due_date),
        })
    people = sorted(
        ({"id": u["id"], "name": u["name"]} for u in users if u.get("is_active", True)),
        key=lambda u: u["name"].lower(),
    )
    if not any(u["id"] == me["id"] for u in people):
        people.append({"id": me["id"], "name": me["name"]})
    return {
        "demands": [{"id": d["id"], "code": d["code"], "role": d["role"]} for d in open_demands],
        "users": people,
        "items": rows,
    }


def _iso_date(value: str | None) -> Optional[str]:
    return value if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value or "") else None


def _description(item: ActionItem, meeting: Meeting, owner_unmatched: bool) -> str:
    parts = []
    if item.description:
        parts.append(item.description)
    if item.quote:
        parts.append(f'Said in the meeting: "{item.quote}"')
    if owner_unmatched and item.owner:
        parts.append(f"Owner named in the meeting: {item.owner} (no matching DNOPs user)")
    parts.append(f"From meeting: {meeting.title} ({meeting.created_at:%d %b %Y}) - added by Notely")
    return "\n\n".join(parts)


async def push(meeting_id: int, project_id: str, assignments: dict[int, dict]) -> dict:
    """Create one DNOPs activity per assigned item. ``assignments`` maps
    action-item id -> the reviewed choices: ``demand_id`` (None = project-level)
    and optional ``owner_user_id`` / ``priority`` / ``due_date`` overrides."""
    board_url = (settings.dnops_web_url.rstrip("/") + "/pm/scrum") if settings.dnops_web_url else None
    results = []
    async with DnopsClient() as client:
        users = await client.users()
        with Session(engine) as session:
            meeting = session.get(Meeting, meeting_id)
            if meeting is None:
                raise ValueError(f"Meeting {meeting_id} not found")
            for item in _pushable(session, meeting_id, list(assignments)):
                chosen = assignments.get(item.id) or {}
                known = {u["id"] for u in users} | {client.me["id"]}
                picked_owner = chosen.get("owner_user_id") if chosen.get("owner_user_id") in known else None
                owner = match_owner(users, item.owner, item.owner_email)
                priority = chosen.get("priority") or item.priority
                due = chosen["due_date"] if "due_date" in chosen else item.due_date
                payload = {
                    "project_id": project_id,
                    "demand_id": chosen.get("demand_id"),
                    "title": item.title[:255] if len(item.title) >= 2 else f"{item.title} -",
                    "description": _description(item, meeting, picked_owner is None and owner is None),
                    "priority": priority if priority in PRIORITIES else "medium",
                    "owner_user_id": picked_owner or (owner or client.me)["id"],
                    "due_date": _iso_date(due),
                }
                try:
                    activity = await client.create_activity(payload)
                    item.external_id = EXTERNAL_PREFIX + activity["id"]
                    item.external_url = board_url
                    item.status = ActionItemStatus.pushed
                    item.pushed_at = datetime.now(timezone.utc)
                    item.push_error = None
                    results.append({
                        "id": item.id, "status": "pushed",
                        "level": "demand" if payload["demand_id"] else "project",
                    })
                except Exception as exc:
                    log.warning("DNOPs push failed for action item %s: %s", item.id, exc)
                    item.status = ActionItemStatus.failed
                    item.push_error = f"DNOPs: {exc}"
                    results.append({"id": item.id, "status": "failed", "error": str(exc)})
                session.add(item)
            session.commit()

    pushed = [r for r in results if r["status"] == "pushed"]
    return {
        "pushed": len(pushed),
        "total": len(results),
        "demand_level": sum(1 for r in pushed if r["level"] == "demand"),
        "project_level": sum(1 for r in pushed if r["level"] == "project"),
        "results": results,
    }
