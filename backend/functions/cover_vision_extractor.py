import base64
import json
import os
import re
from typing import Any, Dict, Optional

import requests
from azure.identity import DefaultAzureCredential

VISION_JSON_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "doc_type": {
            "type": "string",
            "enum": ["front_cover", "back_cover", "barcode", "booklet", "unknown"],
        },
        "artists": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Artisti o autori separati, mai uniti al titolo.",
        },
        "title": {"type": ["string", "null"]},
        "subtitle": {"type": ["string", "null"]},
        "edition_or_format": {"type": ["string", "null"]},
        "label": {"type": ["string", "null"]},
        "catalog_number": {"type": ["string", "null"]},
        "year": {"type": ["integer", "null"]},
        "country": {"type": ["string", "null"]},
        "barcode": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "value": {"type": ["string", "null"]},
                "source": {"type": "string", "enum": ["decoder", "vision", "none"]},
                "verified": {"type": "boolean"},
            },
            "required": ["value", "source", "verified"],
        },
        "tracks": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "side": {"type": ["string", "null"]},
                    "position": {"type": ["string", "null"]},
                    "title": {"type": "string"},
                    "duration": {"type": ["string", "null"]},
                },
                "required": ["side", "position", "title", "duration"],
            },
        },
        "confidence": {"type": "number"},
        "needs_review": {"type": "boolean"},
    },
    "required": [
        "doc_type",
        "artists",
        "title",
        "subtitle",
        "edition_or_format",
        "label",
        "catalog_number",
        "year",
        "country",
        "barcode",
        "tracks",
        "confidence",
        "needs_review",
    ],
}

SYSTEM_PROMPT = (
    "Sei un estrattore strutturato per copertine di dischi/vinili/CD/libri. "
    "Separa SEMPRE artists (lista) e title (mai incollati insieme). "
    "Se ci sono collaborazioni (es. feat., with, &), metti ogni artista come elemento separato. "
    "Non inventare barcode o tracce: se non sono leggibili metti null/[] e needs_review=true. "
    "Se l'immagine è una tracklist sul retro, popola tracks; altrimenti []. "
    "Rispondi SOLO con JSON valido conforme allo schema."
)


def _get_aad_token() -> str:
    cred = DefaultAzureCredential()
    token = cred.get_token("https://cognitiveservices.azure.com/.default")
    return token.token


def _normalize_barcode(raw: Optional[str]) -> Optional[str]:
    if not raw:
        return None
    digits = re.sub(r"[^0-9X]", "", raw.upper())
    return digits or None


def extract_cover_metadata_from_bytes(
    image_bytes: bytes,
    mime_type: str = "image/jpeg",
    include_tracks: bool = True,
    endpoint: Optional[str] = None,
    deployment: Optional[str] = None,
    api_version: Optional[str] = None,
) -> Dict[str, Any]:
    ep = (endpoint or os.getenv("AZURE_OPENAI_ENDPOINT", "")).rstrip("/")
    dep = deployment or os.getenv("AZURE_OPENAI_DEPLOYMENT", "")
    ver = api_version or os.getenv("AZURE_OPENAI_API_VERSION", "2024-10-21")
    if not ep or not dep:
        raise RuntimeError("AZURE_OPENAI_ENDPOINT o AZURE_OPENAI_DEPLOYMENT mancanti.")

    b64 = base64.b64encode(image_bytes).decode("ascii")
    data_url = f"data:{mime_type};base64,{b64}"

    user_text = (
        "Estrai i metadati da questa immagine. "
        + ("Includi anche la tracklist se presente." if include_tracks else "Lascia tracks vuoto [].")
    )

    url = f"{ep}/openai/deployments/{dep}/chat/completions?api-version={ver}"
    headers = {
        "Authorization": f"Bearer {_get_aad_token()}",
        "Content-Type": "application/json",
    }
    payload = {
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": data_url, "detail": "high"}},
                ],
            },
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "cover_metadata",
                "strict": True,
                "schema": VISION_JSON_SCHEMA,
            },
        },
        "temperature": 0.1,
    }

    resp = requests.post(url, headers=headers, json=payload, timeout=90)
    if resp.status_code >= 400:
        raise RuntimeError(f"Azure OpenAI Vision HTTP {resp.status_code}: {resp.text[:800]}")

    body = resp.json()
    content = body["choices"][0]["message"]["content"]
    parsed = json.loads(content)

    bc = parsed.get("barcode") or {}
    norm_bc = _normalize_barcode(bc.get("value"))
    parsed["barcode"] = {
        "value": norm_bc,
        "source": "vision" if norm_bc else "none",
        "verified": False,
    }
    if not include_tracks:
        parsed["tracks"] = []
    return parsed
