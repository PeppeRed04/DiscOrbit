import { appConfig } from "../config/env";
import type { LookupParams } from "./lookupService";

export type VisionDocType = "front_cover" | "back_cover" | "barcode" | "label" | "unknown" | string;

export interface VisionBarcode {
  value: string | null;
  source?: string;
  verified?: boolean;
}

export interface VisionTrack {
  side?: string | null;
  position?: string | null;
  title?: string | null;
  duration?: string | null;
}

export interface VisionExtractionResult {
  doc_type?: VisionDocType;
  artists?: string[];
  title?: string | null;
  subtitle?: string | null;
  edition_or_format?: string | null;
  label?: string | null;
  catalog_number?: string | null;
  year?: number | string | null;
  country?: string | null;
  barcode?: VisionBarcode | null;
  tracks?: VisionTrack[];
  confidence?: number;
  needs_review?: boolean;
}

export interface VisionExtractResponse {
  container?: string;
  blobName?: string;
  result?: VisionExtractionResult;
  error?: string;
}

export interface VisionExtractRequest {
  container: string;
  blobName: string;
  includeTracks?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface MergedVisionMetadata {
  barcode: string | null;
  artists: string[];
  artist: string | null;
  title: string | null;
  label: string | null;
  catalogNumber: string | null;
  year: string | null;
  confidence: number;
  needsReview: boolean;
  sources: VisionDocType[];
}

export async function extractVisionFromBlob(
  req: VisionExtractRequest
): Promise<VisionExtractionResult> {
  const baseUrl = appConfig.apiBaseUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/vision/extract`;

  const timeoutMs = req.timeoutMs ?? 45000;
  const controller = new AbortController();
  let timedOut = false;

  const timeoutId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  req.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(appConfig.functionsKey ? { "x-functions-key": appConfig.functionsKey } : {}),
      },
      body: JSON.stringify({
        container: req.container,
        blobName: req.blobName,
        include_tracks: req.includeTracks ?? false,
      }),
      signal: controller.signal,
    });

    let payload: VisionExtractResponse | undefined;
    try {
      payload = (await response.json()) as VisionExtractResponse;
    } catch {
      payload = undefined;
    }

    if (!response.ok) {
      throw new Error(
        payload?.error || `Errore estrazione Vision (HTTP ${response.status}).`
      );
    }

    if (!payload?.result) {
      throw new Error("Risposta Vision priva del campo result.");
    }

    return payload.result;
  } catch (err) {
    if (timedOut) {
      throw new Error(`Estrazione Vision scaduta dopo ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    window.clearTimeout(timeoutId);
    req.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export function mergeVisionExtractions(
  extractions: VisionExtractionResult[]
): MergedVisionMetadata {
  const sources: VisionDocType[] = [];
  let barcode: string | null = null;
  let artists: string[] = [];
  let title: string | null = null;
  let label: string | null = null;
  let catalogNumber: string | null = null;
  let year: string | null = null;
  let maxConfidence = 0;
  let needsReview = false;

  for (const item of extractions) {
    if (item.doc_type) {
      sources.push(item.doc_type);
    }

    const rawBarcode = item.barcode?.value?.trim();
    if (rawBarcode && !barcode) {
      barcode = rawBarcode.replace(/[\s-]+/g, "");
    }

    if (Array.isArray(item.artists) && item.artists.length > 0 && artists.length === 0) {
      artists = item.artists.map((a) => a.trim()).filter(Boolean);
    }

    const rawTitle = item.title?.trim();
    if (rawTitle && !title) {
      title = rawTitle;
    }

    const rawLabel = item.label?.trim();
    if (rawLabel && !label) {
      label = rawLabel;
    }

    const rawCat = item.catalog_number?.trim();
    if (rawCat && !catalogNumber) {
      catalogNumber = rawCat;
    }

    if (item.year !== null && item.year !== undefined && String(item.year).trim() && !year) {
      year = String(item.year).trim();
    }

    if (typeof item.confidence === "number" && item.confidence > maxConfidence) {
      maxConfidence = item.confidence;
    }

    if (item.needs_review) {
      needsReview = true;
    }
  }

  return {
    barcode,
    artists,
    artist: artists.length > 0 ? artists.join(", ") : null,
    title,
    label,
    catalogNumber,
    year,
    confidence: maxConfidence,
    needsReview,
    sources,
  };
}

export function resolveLookupParamsFromVision(
  merged: MergedVisionMetadata
): LookupParams | null {
  if (merged.barcode) {
    return {
      barcode: merged.barcode,
      ...(merged.artist ? { artist: merged.artist } : {}),
      ...(merged.title ? { title: merged.title } : {}),
    };
  }

  if (merged.artist || merged.title) {
    return {
      ...(merged.artist ? { artist: merged.artist } : {}),
      ...(merged.title ? { title: merged.title } : {}),
    };
  }

  return null;
}

export interface VisionLookupFlowResult {
  merged: MergedVisionMetadata;
  resolvedParams: LookupParams | null;
  usedFallbackTitleArtist: boolean;
}

export async function extractAndResolveVisionBlobs(
  blobNames: string[],
  options: { container?: string; includeTracks?: boolean; signal?: AbortSignal } = {}
): Promise<VisionLookupFlowResult> {
  const container = options.container ?? "covers";
  const cleaned = blobNames.map((b) => b.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    throw new Error("Nessun blobName fornito per l'estrazione Vision.");
  }

  const extractions: VisionExtractionResult[] = [];
  for (const blobName of cleaned) {
    const res = await extractVisionFromBlob({
      container,
      blobName,
      includeTracks: options.includeTracks ?? false,
      signal: options.signal,
    });
    extractions.push(res);
  }

  const merged = mergeVisionExtractions(extractions);
  const resolvedParams = resolveLookupParamsFromVision(merged);

  return {
    merged,
    resolvedParams,
    usedFallbackTitleArtist: false,
  };
}

export interface VisionUploadOptions {
  container?: string;
  uploadEndpoint?: string;
  sasQuery?: string;
  signal?: AbortSignal;
}

function normalizeBlobNameFromResponse(data: unknown, fallbackName: string): string {
  if (typeof data === "string" && data.trim()) return data.trim();
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const candidate = obj.blobName ?? obj.blob_name ?? obj.name ?? obj.path;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return fallbackName;
}

export async function uploadVisionFiles(
  files: File[],
  options: VisionUploadOptions = {}
): Promise<string[]> {
  const validFiles = files.filter((f) => f && f.size > 0);
  if (validFiles.length === 0) {
    throw new Error("Seleziona almeno un'immagine valida.");
  }

  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  const defaultUploadUrl = `${appConfig.apiBaseUrl.replace(/\/+$/, "")}/covers/upload`;
  const uploadEndpoint = (options.uploadEndpoint ?? env.VITE_VISION_UPLOAD_URL ?? defaultUploadUrl).trim();
  const sasQuery = (options.sasQuery ?? env.VITE_BLOB_SAS_TOKEN ?? "").trim().replace(/^\?/, "");

  if (!uploadEndpoint) {
    throw new Error(
      "Upload diretto non configurato (manca VITE_VISION_UPLOAD_URL). Usa il campo blobName o esponi un endpoint/SAS di upload."
    );
  }

  const blobNames: string[] = [];
  for (const file of validFiles) {
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const defaultBlobName = `uploads/${Date.now()}-${safeName}`;

    const formData = new FormData();
    formData.append("file", file);
    formData.append("blobName", defaultBlobName);
    formData.append("container", options.container ?? "covers");

    const targetUrl = sasQuery
      ? `${uploadEndpoint}${uploadEndpoint.includes("?") ? "&" : "?"}${sasQuery}`
      : uploadEndpoint;

    const headers: Record<string, string> = {};
    if (appConfig.functionsKey) {
      headers["x-functions-key"] = appConfig.functionsKey;
    }
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: formData,
      signal: options.signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Upload immagine fallito (${resp.status}): ${text || resp.statusText}`);
    }

    const contentType = resp.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const json = (await resp.json()) as unknown;
      blobNames.push(normalizeBlobNameFromResponse(json, defaultBlobName));
    } else {
      const text = await resp.text().catch(() => "");
      blobNames.push(normalizeBlobNameFromResponse(text, defaultBlobName));
    }
  }

  return blobNames;
}
