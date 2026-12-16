from fastapi import FastAPI, APIRouter, HTTPException
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import os
import logging
from pathlib import Path
from pydantic import BaseModel, Field
from typing import List, Optional
import uuid
from datetime import datetime, timezone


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
