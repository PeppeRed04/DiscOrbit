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
