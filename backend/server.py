from fastapi import FastAPI, APIRouter, HTTPException
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import os
import logging
import hashlib
import json as json_lib
import time as time_module
from pathlib import Path
from pydantic import BaseModel, Field
from typing import List, Optional
import uuid
from datetime import datetime, timezone
import httpx


ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')

mongo_url = os.environ['MONGO_URL']
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ['DB_NAME']]

app = FastAPI()
api_router = APIRouter(prefix="/api")


# ---------- Models ----------
class Contact(BaseModel):
    prenom: str = ""
    nom: str = ""
    telephone: str


class Campaign(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    name: str
    template: str
    contacts: List[Contact] = []
    sent_indices: List[int] = []
    created_at: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())


class CampaignCreate(BaseModel):
    name: str
    template: str
    contacts: List[Contact] = []


class CampaignUpdate(BaseModel):
    name: Optional[str] = None
    template: Optional[str] = None
    contacts: Optional[List[Contact]] = None
    sent_indices: Optional[List[int]] = None


class Template(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    name: str
    content: str
    created_at: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())


class TemplateCreate(BaseModel):
    name: str
    content: str


# ---------- Routes ----------
@api_router.get("/")
async def root():
    return {"message": "Milord Sender API", "status": "ready"}


# Campaigns
@api_router.post("/campaigns", response_model=Campaign)
async def create_campaign(payload: CampaignCreate):
    campaign = Campaign(**payload.dict())
    await db.campaigns.insert_one(campaign.dict())
    return campaign


@api_router.get("/campaigns", response_model=List[Campaign])
async def list_campaigns():
    docs = await db.campaigns.find({}, {"_id": 0}).sort("created_at", -1).to_list(500)
    return [Campaign(**d) for d in docs]


@api_router.get("/campaigns/{campaign_id}", response_model=Campaign)
async def get_campaign(campaign_id: str):
    doc = await db.campaigns.find_one({"id": campaign_id}, {"_id": 0})
    if not doc:
        raise HTTPException(404, "Campaign not found")
    return Campaign(**doc)


@api_router.patch("/campaigns/{campaign_id}", response_model=Campaign)
async def update_campaign(campaign_id: str, payload: CampaignUpdate):
    update = {k: v for k, v in payload.dict().items() if v is not None}
    if not update:
        raise HTTPException(400, "Nothing to update")
    res = await db.campaigns.find_one_and_update(
        {"id": campaign_id},
        {"$set": update},
        return_document=True,
        projection={"_id": 0},
    )
    if not res:
        raise HTTPException(404, "Campaign not found")
    return Campaign(**res)


@api_router.delete("/campaigns/{campaign_id}")
async def delete_campaign(campaign_id: str):
    res = await db.campaigns.delete_one({"id": campaign_id})
    if res.deleted_count == 0:
        raise HTTPException(404, "Campaign not found")
    return {"ok": True}


# Templates
@api_router.post("/templates", response_model=Template)
async def create_template(payload: TemplateCreate):
    tpl = Template(**payload.dict())
    await db.templates.insert_one(tpl.dict())
    return tpl


@api_router.get("/templates", response_model=List[Template])
async def list_templates():
    docs = await db.templates.find({}, {"_id": 0}).sort("created_at", -1).to_list(200)
    return [Template(**d) for d in docs]


@api_router.delete("/templates/{template_id}")
async def delete_template(template_id: str):
    res = await db.templates.delete_one({"id": template_id})
    if res.deleted_count == 0:
        raise HTTPException(404, "Template not found")
    return {"ok": True}


# ---------- SMS via Infobip / OVH ----------
INFOBIP_BASE_URL = os.environ.get("INFOBIP_BASE_URL", "").strip()
INFOBIP_API_KEY = os.environ.get("INFOBIP_API_KEY", "").strip()

OVH_API_BASE = "https://eu.api.ovh.com/1.0"
OVH_APP_KEY = os.environ.get("OVH_APP_KEY", "").strip()
OVH_APP_SECRET = os.environ.get("OVH_APP_SECRET", "").strip()
OVH_CONSUMER_KEY = os.environ.get("OVH_CONSUMER_KEY", "").strip()
OVH_SERVICE_NAME = os.environ.get("OVH_SERVICE_NAME", "").strip()


def _normalize_phone_intl(raw: str) -> str:
    """Convert French national '06...' to international '+33...'. Keep '+' if already there."""
    p = (raw or "").strip()
    for ch in [" ", "-", ".", "(", ")"]:
        p = p.replace(ch, "")
    if p.startswith("+"):
        return p
    if p.startswith("00"):
        return "+" + p[2:]
    if p.startswith("0") and len(p) >= 10:
        return "+33" + p[1:]
    if p.startswith("33"):
        return "+" + p
    return "+" + p


def _ovh_signature(method: str, url: str, body: str, timestamp: str) -> str:
    s = f"{OVH_APP_SECRET}+{OVH_CONSUMER_KEY}+{method}+{url}+{body}+{timestamp}"
    return "$1$" + hashlib.sha1(s.encode("utf-8")).hexdigest()


async def _ovh_get_time(client: httpx.AsyncClient) -> str:
    try:
        r = await client.get(f"{OVH_API_BASE}/auth/time", timeout=5.0)
        if r.status_code == 200:
            return r.text.strip()
    except Exception:
        pass
    return str(int(time_module.time()))


class SmsSendRequest(BaseModel):
    to: str
    text: str
    sender: str = "MILORD"
    provider: str = "infobip"  # 'infobip' | 'ovh'


class SmsSendResponse(BaseModel):
    success: bool
    message_id: Optional[str] = None
    bulk_id: Optional[str] = None
    status: Optional[str] = None
    error: Optional[str] = None
    provider: Optional[str] = None


async def _send_via_infobip(to: str, text: str, sender: str) -> SmsSendResponse:
    if not INFOBIP_BASE_URL or not INFOBIP_API_KEY:
        return SmsSendResponse(success=False, error="Infobip non configuré.", provider="infobip")
    url = f"https://{INFOBIP_BASE_URL}/sms/2/text/advanced"
    headers = {
        "Authorization": f"App {INFOBIP_API_KEY}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    body = {"messages": [{"destinations": [{"to": to}], "from": sender[:11], "text": text}]}
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(url, json=body, headers=headers)
        try:
            data = resp.json()
        except Exception:
            data = {"raw": resp.text}

        if resp.status_code == 200:
            messages = data.get("messages") or []
            first = messages[0] if messages else {}
            status_obj = first.get("status") or {}
            status_name = status_obj.get("name") or status_obj.get("groupName") or "ACCEPTED"
            ok_groups = {"ACCEPTED", "PENDING", "DELIVERED"}
            success = (status_obj.get("groupName") in ok_groups) or (status_name in ok_groups)
            return SmsSendResponse(
                success=bool(success),
                message_id=first.get("messageId"),
                bulk_id=data.get("bulkId"),
                status=status_name,
                error=None if success else status_obj.get("description"),
                provider="infobip",
            )
        if resp.status_code == 401:
            return SmsSendResponse(success=False, error="Auth Infobip refusée.", provider="infobip")
        if resp.status_code == 400:
            req_err = (data.get("requestError") or {}).get("serviceException") or {}
            return SmsSendResponse(success=False, error=req_err.get("text") or "Requête invalide", provider="infobip")
        return SmsSendResponse(success=False, error=f"Infobip HTTP {resp.status_code}", provider="infobip")
    except httpx.TimeoutException:
        return SmsSendResponse(success=False, error="Délai dépassé (Infobip).", provider="infobip")
    except Exception as e:
        return SmsSendResponse(success=False, error=f"Erreur réseau : {e.__class__.__name__}", provider="infobip")


async def _send_via_ovh(to: str, text: str, sender: str) -> SmsSendResponse:
    if not (OVH_APP_KEY and OVH_APP_SECRET and OVH_CONSUMER_KEY and OVH_SERVICE_NAME):
        return SmsSendResponse(success=False, error="OVH non configuré.", provider="ovh")

    receiver = _normalize_phone_intl(to)
    sender_clean = (sender or "").strip()[:11]

    url = f"{OVH_API_BASE}/sms/{OVH_SERVICE_NAME}/jobs"
    payload = {
        "charset": "UTF-8",
        "class": "phoneDisplay",
        "coding": "7bit",
        "message": text,
        "noStopClause": False,
        "priority": "high",
        "receivers": [receiver],
        "senderForResponse": False,
        "validityPeriod": 2880,
    }
    if sender_clean:
        # explicit alphanumeric sender (must be created in OVH manager)
        payload["sender"] = sender_clean
    else:
        # let OVH pick a default short-code (no manager setup needed)
        payload["senderForResponse"] = True

    body_str = json_lib.dumps(payload)

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            ts = await _ovh_get_time(client)
            headers = {
                "X-Ovh-Application": OVH_APP_KEY,
                "X-Ovh-Consumer": OVH_CONSUMER_KEY,
                "X-Ovh-Timestamp": ts,
                "X-Ovh-Signature": _ovh_signature("POST", url, body_str, ts),
                "Content-Type": "application/json",
                "Accept": "application/json",
            }
            resp = await client.post(url, content=body_str, headers=headers)
        try:
            data = resp.json()
        except Exception:
            data = {"raw": resp.text}

        if resp.status_code in (200, 201):
            invalid = data.get("invalidReceivers") or []
            valid = data.get("validReceivers") or []
            ids = data.get("ids") or []
            if invalid and not valid:
                return SmsSendResponse(success=False, error=f"Numéro invalide : {', '.join(invalid)}", provider="ovh")
            return SmsSendResponse(
                success=True,
                message_id=str(ids[0]) if ids else None,
                bulk_id=str(data.get("ids")) if ids else None,
                status="ACCEPTED",
                error=None,
                provider="ovh",
            )

        msg = (data.get("message") or "").strip()
        if resp.status_code == 401:
            return SmsSendResponse(success=False, error="Auth OVH refusée (clé invalide).", provider="ovh")
        if resp.status_code == 403:
            if "sender" in msg.lower() and "exist" in msg.lower():
                return SmsSendResponse(
                    success=False,
                    error=f"Le sender « {sender_clean} » n'existe pas dans ton compte OVH. Crée-le sur https://www.ovh.com/manager/sms/ → Senders → Ajouter, ou laisse vide pour utiliser un numéro court automatique.",
                    provider="ovh",
                )
            return SmsSendResponse(success=False, error=f"Accès refusé OVH : {msg or 'consumer key invalide ?'}", provider="ovh")
        if resp.status_code == 400:
            return SmsSendResponse(success=False, error=msg or "Requête OVH invalide", provider="ovh")
        if resp.status_code == 402:
            return SmsSendResponse(success=False, error="Crédit OVH insuffisant.", provider="ovh")
        return SmsSendResponse(success=False, error=f"OVH HTTP {resp.status_code} {msg}", provider="ovh")
    except httpx.TimeoutException:
        return SmsSendResponse(success=False, error="Délai dépassé (OVH).", provider="ovh")
    except Exception as e:
        return SmsSendResponse(success=False, error=f"Erreur réseau OVH : {e.__class__.__name__}", provider="ovh")


@api_router.post("/sms/send", response_model=SmsSendResponse)
async def sms_send(payload: SmsSendRequest):
    to = (payload.to or "").strip().replace(" ", "")
    if not to:
        return SmsSendResponse(success=False, error="Numéro vide")
    text = payload.text or ""
    sender = (payload.sender if payload.sender is not None else "").strip()
    provider = (payload.provider or "infobip").lower()

    if provider == "ovh":
        return await _send_via_ovh(to, text, sender)
    # Infobip requires a non-empty sender
    return await _send_via_infobip(to, text, sender or "MILORD")


@api_router.get("/sms/status")
async def sms_status():
    """Quick check that SMS providers are configured (no actual call)."""
    return {
        "infobip": {
            "configured": bool(INFOBIP_BASE_URL and INFOBIP_API_KEY),
        },
        "ovh": {
            "configured": bool(OVH_APP_KEY and OVH_APP_SECRET and OVH_CONSUMER_KEY and OVH_SERVICE_NAME),
            "service": OVH_SERVICE_NAME,
        },
    }


app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(name)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)


@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()
