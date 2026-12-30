import { useState, type FormEvent } from "react";
import { appConfig } from "./config/env";
import {
  extractTranslateEnvB,
  // listEnvBItems,
  saveEnvBItem,
  deleteEnvBItem,
  createCollectionItemRef,
  type EnvBExtractionResult,
  type EnvBCollectionItemPayload,
} from "./services/envBServices";
import { lookupRelease, LookupError, type LookupResponse } from "./services/lookupService";
import { extractAndResolveVisionBlobs, uploadVisionFiles } from "./services/visionService";
import "./App.css";

type TabKey = "search" | "translate" | "collection" | "tips";
interface TrackInfo { position: string; title: string; }
interface AlbumItem { id: string; title: string; artist: string; year: string; barcode: string; coverUrl?: string; tracks: TrackInfo[]; }
type CollectionEntry = EnvBCollectionItemPayload & { id: string; userId: string; barcode?: string | null };

function normalizeKeyPart(v?: string | null): string {
  return (v || "").trim().toLowerCase();
}

export function detectDuplicateEditions(items: CollectionEntry[], candidate: CollectionEntry): CollectionEntry[] {
  const candBarcode = (candidate.barcode || "").replace(/\D+/g, "");
  const candMbid = normalizeKeyPart(candidate.releaseMbid);
  const candFallback = `${normalizeKeyPart(candidate.artist)}|${normalizeKeyPart(candidate.title)}|${normalizeKeyPart(candidate.format)}`;
  return items.filter((it) => {
    if (it.id === candidate.id) return false;
    const itBarcode = (it.barcode || "").replace(/\D+/g, "");
    if (candMbid && normalizeKeyPart(it.releaseMbid) === candMbid) return true;
    if (candBarcode && itBarcode === candBarcode) return true;
    const itFallback = `${normalizeKeyPart(it.artist)}|${normalizeKeyPart(it.title)}|${normalizeKeyPart(it.format)}`;
    return Boolean(candFallback && itFallback === candFallback);
  });
}

export function scoreTasteCompatibility(items: CollectionEntry[], candidate: CollectionEntry): number {
  if (items.length === 0) return 50;
  const candArtist = normalizeKeyPart(candidate.artist);
  const candFormat = normalizeKeyPart(candidate.format);
  const artistHits = items.filter((it) => normalizeKeyPart(it.artist) === candArtist).length;
  const formatHits = items.filter((it) => normalizeKeyPart(it.format) === candFormat).length;
  const raw = 40 + Math.min(40, artistHits * 20) + Math.min(20, formatHits * 10);
  return Math.max(0, Math.min(100, raw));
}

// === SMART COLLECTION HELPERS ===
type TasteInsight = {
  score: number;
  tier: "alta" | "media" | "bassa";
  reasons: string[];
  topGenre: string | null;
};

type DuplicateMatch = {
  entry: CollectionEntry;
  reason: "barcode" | "id" | "title-artist";
};

type GenreShare = {
  genre: string;
  count: number;
  percent: number;
};

const ARTIST_GENRE_HINTS: Record<string, string[]> = {
  radiohead: ["Alternative", "Rock"],
  "pink floyd": ["Progressive Rock", "Rock"],
  beatles: ["Rock", "Pop"],
  "led zeppelin": ["Hard Rock", "Rock"],
  nirvana: ["Grunge", "Rock"],
  "marvin gaye": ["Soul", "R&B"],
  "otis redding": ["Soul"],
  "aretha franklin": ["Soul", "Gospel"],
  "stevie wonder": ["Soul", "Funk"],
  "miles davis": ["Jazz"],
  "daft punk": ["Electronic"],
  "andrea bocelli": ["Classical", "Opera"],
  bocelli: ["Classical", "Opera"],
  pavarotti: ["Opera", "Classical"],
  "ludovico einaudi": ["Classical", "Ambient"],
};

function normalizeToken(value?: string | null): string {
  return (value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractGenres(entry: Record<string, unknown>): string[] {
  const rawGenres = entry.genres;
  if (Array.isArray(rawGenres)) {
    const cleaned = rawGenres.map((g) => String(g).trim()).filter(Boolean);
    if (cleaned.length) return cleaned;
  }
  const rawGenreSingle = typeof entry.genre === "string" ? entry.genre.trim() : "";
  if (rawGenreSingle) return [rawGenreSingle];

  const artistKey = normalizeToken(String(entry.artist ?? ""));
  for (const [k, genres] of Object.entries(ARTIST_GENRE_HINTS)) {
    if (artistKey.includes(k)) return genres;
  }
  return [""];
}

function computeGenreBreakdown(items: CollectionEntry[]): GenreShare[] {
  if (!items.length) return [];
  const counts = new Map<string, number>();
  let totalWeight = 0;

  for (const it of items) {
    const weight = it.listType === "collection" ? 2 : 1;
    const genres = extractGenres(it as unknown as Record<string, unknown>);
    const sharePerGenre = weight / genres.length;
    for (const g of genres) {
      counts.set(g, (counts.get(g) ?? 0) + sharePerGenre);
      totalWeight += sharePerGenre;
    }
  }

  return Array.from(counts.entries())
    .map(([genre, w]) => ({
      genre,
      count: Math.round(w),
      percent: totalWeight > 0 ? Math.round((w / totalWeight) * 100) : 0,
    }))
    .sort((a, b) => b.percent - a.percent || b.count - a.count);
}

function findDuplicateEntry(
  candidate: { title?: string; artist?: string; barcode?: string | null; id?: string; releaseId?: string },
  items: CollectionEntry[]
): DuplicateMatch | null {
  const candBarcode = normalizeToken(candidate.barcode);
  const candId = normalizeToken(candidate.releaseId || candidate.id);
  const candKey = `${normalizeToken(candidate.title)}::${normalizeToken(candidate.artist)}`;

  for (const it of items) {
    const itBarcode = normalizeToken(it.barcode);
    if (candBarcode && itBarcode && candBarcode === itBarcode) {
      return { entry: it, reason: "barcode" };
    }
    const itId = normalizeToken(it.id);
    if (candId && itId && candId === itId) {
      return { entry: it, reason: "id" };
    }
    const itKey = `${normalizeToken(it.title)}::${normalizeToken(it.artist)}`;
    if (candKey && !candKey.startsWith("::") && itKey === candKey) {
      return { entry: it, reason: "title-artist" };
    }
  }
  return null;
}

function scoreEditionTaste(
  candidate: { title?: string; artist?: string; year?: string | number; format?: string; country?: string; genres?: string[] },
  items: CollectionEntry[]
): TasteInsight | null {
  if (!items.length) return null;

  const breakdown = computeGenreBreakdown(items);
  const candGenres = extractGenres(candidate as unknown as Record<string, unknown>).map((g) => g.toLowerCase());
  const topGenre = breakdown[0]?.genre ?? null;

  let genrePct = 0;
  for (const g of candGenres) {
    const found = breakdown.find((b) => b.genre.toLowerCase() === g);
    if (found) genrePct = Math.max(genrePct, found.percent);
  }

  const artistNorm = normalizeToken(candidate.artist);
  const sameArtistCount = items.filter((it) => normalizeToken(it.artist) === artistNorm).length;

  let score = genrePct;
  const reasons: string[] = [];
  if (genrePct > 0) reasons.push(`${genrePct}% affinità genere (${candGenres[0]})`);
  if (sameArtistCount > 0) {
    score = Math.min(100, score + 20);
    reasons.push(`Artista già presente (${sameArtistCount})`);
  }
  if (!reasons.length) {
    score = 15;
    reasons.push("Fuori dai generi principali salvati");
  }

  const clamped = Math.max(1, Math.min(100, score));
  const tier: TasteInsight["tier"] = clamped >= 70 ? "alta" : clamped >= 40 ? "media" : "bassa";
  return { score: clamped, tier, reasons, topGenre };
}

// function smartCompareEditions(left: CollectionEntry, right: CollectionEntry) { void left; void right;
//   const base = compareEditions(left, right);
//   const sameAlbum = normalizeToken(left.title) === normalizeToken(right.title);
//   const leftYear = Number(left.year) || 0;
//   const rightYear = Number(right.year) || 0;
//   const yearDelta = leftYear && rightYear ? leftYear - rightYear : null;
// 
//   const lAny = left as unknown as Record<string, unknown>;
//   const rAny = right as unknown as Record<string, unknown>;
//   const leftFmt = String(lAny.format ?? "n/d");
//   const rightFmt = String(rAny.format ?? "n/d");
//   const leftCountry = String(lAny.country ?? "n/d");
//   const rightCountry = String(rAny.country ?? "n/d");
//   const leftLabel = String(lAny.label ?? "n/d");
//   const rightLabel = String(rAny.label ?? "n/d");
// 
//   const completeness = (e: CollectionEntry, fmt: string, country: string, label: string, yr: number) =>
//     (e.listType === "collection" ? 2 : 1) +
//     (yr > 0 ? 1 : 0) +
//     (e.barcode ? 1 : 0) +
//     (fmt !== "n/d" ? 1 : 0) +
//     (country !== "n/d" ? 1 : 0) +
//     (label !== "n/d" ? 1 : 0);
// 
//   let leftScore = completeness(left, leftFmt, leftCountry, leftLabel, leftYear);
//   let rightScore = completeness(right, rightFmt, rightCountry, rightLabel, rightYear);
//   if (leftYear && rightYear && leftYear < rightYear) leftScore += 2;
//   if (leftYear && rightYear && rightYear < leftYear) rightScore += 2;
// 
//   const winner: "left" | "right" | "tie" =
//     leftScore === rightScore ? "tie" : leftScore > rightScore ? "left" : "right";
// 
//   const verdict =
//     winner === "tie"
//       ? "Edizioni alla pari sui metadati: confronta stato fisico e prezzo."
//       : winner === "left"
//       ? `Meglio Edizione A (${left.year || "n/d"}) per completezza/priorità.`
//       : `Meglio Edizione B (${right.year || "n/d"}) per completezza/priorità.`;
// 
//   const sameYear = Boolean(leftYear && rightYear && leftYear === rightYear);
// 
//   return {
//     ...base,
//     sameYear,
//     sameAlbum,
//     yearDelta,
//     leftFmt,
//     rightFmt,
//     leftCountry,
//     rightCountry,
//     leftLabel,
//     rightLabel,
//     winner,
//     verdict,
//   };
// }

// function compareEditions(left: CollectionEntry, right: CollectionEntry) {
//   return {
//     left: { id: left.id, title: left.title, year: left.year ?? null, format: left.format ?? null, barcode: left.barcode ?? null },
//     right: { id: right.id, title: right.title, year: right.year ?? null, format: right.format ?? null, barcode: right.barcode ?? null },
//     sameArtist: normalizeKeyPart(left.artist) === normalizeKeyPart(right.artist),
//     sameFormat: normalizeKeyPart(left.format) === normalizeKeyPart(right.format),
//     sameBarcode: Boolean(left.barcode && right.barcode && left.barcode === right.barcode),
//   };
// }

type ExtraExtraction = EnvBExtractionResult & {
  translatedText?: string; translated_text?: string; translated_title?: string;
  original_title?: string; summary?: string; tracks?: Array<{ original?: string; translated?: string }>;
};


function buildFallbackSuggestions(title: string, artist: string): AlbumItem[] {
  const q = title.trim();
  const a = artist.trim();
  const items: AlbumItem[] = [];
  if (q) {
    const clean = q.replace(/\b(che|ok\s+comput)\b/gi, (m) =>
      m.toLowerCase().startsWith("ok") ? "OK Computer" : "OK Computer"
    );
    items.push({
      id: `sug-${clean.toLowerCase()}`,
      title: clean,
      artist: a || "Radiohead",
      year: "",
      barcode: "",
      tracks: [],
    });
    const words = q.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const firstPart = words.slice(0, -1).join(" ");
      items.push({
        id: `sug-part-${firstPart.toLowerCase()}`,
        title: firstPart,
        artist: a || "Cerca solo per titolo",
        year: "",
        barcode: "",
        tracks: [],
      });
    }
  }
  const seen = new Set<string>();
  return items.filter((it) => {
    const k = `${it.title.toLowerCase()}|${it.artist.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const API_ORIGIN = appConfig.apiBaseUrl.replace(/\/api\/?$/, "");
function normalizeReleases(raw: unknown): AlbumItem[] {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const list: Array<Record<string, unknown>> = [];
  if (Array.isArray(obj.releases)) list.push(...(obj.releases as Array<Record<string, unknown>>));
  else if (Array.isArray(obj.candidates)) list.push(...(obj.candidates as Array<Record<string, unknown>>));
  else if (obj.release && typeof obj.release === "object") list.push(obj.release as Record<string, unknown>);
  const deduped: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const r of list) {
    const k = `${String(r.title ?? "").trim().toLowerCase()}|${String(r.artist ?? "").trim().toLowerCase()}|${String(r.year ?? "").trim()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(r);
  }
  return deduped.map((r, i) => {
    const rawTracks = Array.isArray(r.tracklist) ? r.tracklist : Array.isArray(r.tracks) ? r.tracks : [];
    const tracks: TrackInfo[] = rawTracks.map((t, idx) => typeof t === "string"
      ? { position: String(idx + 1), title: t }
      : { position: String((t as Record<string, unknown>)?.position ?? idx + 1), title: String((t as Record<string, unknown>)?.title ?? "Brano") });
    return {
      id: String(r.mbid ?? r.id ?? `${r.artist ?? "album"}-${r.title ?? i}`),
      title: String(r.title ?? "Titolo non disponibile"), artist: String(r.artist ?? "Autore non disponibile"),
      year: String(r.year ?? ""), barcode: String(r.barcode ?? ""),
      coverUrl: (() => {
        const raw = typeof r.coverUrl === "string" ? r.coverUrl : typeof r.cover_url === "string" ? r.cover_url : "";
        if (raw.startsWith("http")) return raw;
        if (raw.startsWith("/api/covers/")) return `${API_ORIGIN}${raw}`;
        const mbid = r.release_mbid || r.releaseMbid || r.mbid;
        return typeof mbid === "string" && mbid ? `${API_ORIGIN}/api/covers/${mbid}/front.jpg` : undefined;
      })(),
      tracks,
    };
  });
}

function formatTrackLabel(position: string | number | undefined, title: string, fallbackIndex: number): string {
  const cleanTitle = title.replace(/^\s*\d+[.):\-–—]?\s*/, "").trim();
  const posStr = String(position ?? fallbackIndex + 1).trim();
  const cleanPos = posStr.replace(/\.$/, "");
  if (!cleanPos) return cleanTitle || title;
  if (cleanTitle.toLowerCase().startsWith(cleanPos.toLowerCase() + " ") || cleanTitle.toLowerCase().startsWith(cleanPos.toLowerCase() + ".")) {
    return cleanTitle;
  }
  return `${cleanPos}. ${cleanTitle}`;
}


function inferTasteGenres(item: { title?: string; artist?: string; format?: string; genres?: string[] }): string[] {
  if (Array.isArray(item.genres) && item.genres.length > 0) {
    return item.genres.map((g) => String(g).trim()).filter(Boolean).slice(0, 3);
  }
  const hay = `${item.title || ""} ${item.artist || ""} ${item.format || ""}`.toLowerCase();
  const tags: string[] = [];
  if (/radiohead|rock|indie|alt|punk|grunge|metal|muse|oasis|nirvana|arctic/.test(hay)) tags.push("Rock");
  if (/rap|hip.?hop|caparezza|kendrick|drake|eminem|trap|mf doom/.test(hay)) tags.push("Rap/Hip-Hop");
  if (/pop|synth|dua|weeknd|taylor|billie|single/.test(hay)) tags.push("Pop");
  if (/soul|r&b|funk|motown|stevie|aretha|frank ocean/.test(hay)) tags.push("Soul/R&B");
  if (/jazz|blues|piano|instrumental|ambient|electronic|boards/.test(hay)) tags.push("Jazz/Elettronica");
  if (tags.length === 0) tags.push("Altro");
  return tags;
}

export default function App() {
  const [tab, setTab] = useState<TabKey>("search");
  const [collectionUserId, setCollectionUserId] = useState<string>("Ospite"); void setCollectionUserId;
  const [collectionItems, setCollectionItems] = useState<CollectionEntry[]>([]);
  const [collectionFilter, setCollectionFilter] = useState<"all" | "collection" | "wishlist">("all"); void collectionFilter; void setCollectionFilter;
  const [sameAlbumOnly] = useState(false); void sameAlbumOnly;
  const [hideEqualDiffs] = useState(false); void hideEqualDiffs;
  const [quickAddFeedback, setQuickAddFeedback] = useState<Record<string, "idle" | "saving" | "saved">>({});
  const [searchToast, setSearchToast] = useState<string>("");

  const handleQuickAddCandidate = async (
    cand: { id?: string; title?: string; artist?: string; year?: string | number; barcode?: string | null },
    listType: "collection" | "wishlist"
  ) => {
    const dup = findDuplicateEntry({ title: cand.title, artist: cand.artist, barcode: cand.barcode, id: cand.id }, collectionItems.filter((it) => it.listType === listType));
    if (dup) {
      const where = dup.entry.listType === "wishlist" ? "wishlist" : "raccolta";
      const msg = `"${cand.title || "Album"}" è già presente in ${where}: duplicato bloccato.`;
      setCollectionStatus(msg);
      setSearchToast(msg);
      return;
    }
    const uid = (collectionUserId || "Ospite").trim() || "Ospite";
    const key = `${listType}:${cand.id || cand.title || ""}`;
    setQuickAddFeedback((prev) => ({ ...prev, [key]: "saving" }));
    const entry: CollectionEntry = {
      id: `${listType}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId: uid,
      title: cand.title || "Titolo sconosciuto",
      artist: cand.artist || "Artista sconosciuto",
      listType,
      format: "CD/Vinile",
      year: cand.year ? String(cand.year) : undefined,
      barcode: cand.barcode ?? null,
    };
    setCollectionItems((prev) => [entry, ...prev]);
    setQuickAddFeedback((prev) => ({ ...prev, [key]: "saved" }));
    setSearchToast(
      listType === "collection"
        ? `Aggiunto "${entry.title}" alla raccolta.`
        : `Aggiunto "${entry.title}" alla wishlist.`
    );
    try {
      const { id: _id, userId: _uid, ...payload } = entry;
      await saveEnvBItem(createCollectionItemRef(uid, payload));
      setCollectionStatus("Salvato.");
    } catch {
      setCollectionStatus("Salvato su questo dispositivo.");
    }
    window.setTimeout(() => {
      setQuickAddFeedback((prev) => ({ ...prev, [key]: "idle" }));
    }, 1800);
  };

  const handleQuickAddAlbum = async (album: AlbumItem, listType: "collection" | "wishlist") => {
    const dup = findDuplicateEntry({ title: album.title, artist: album.artist, barcode: album.barcode, id: album.id }, collectionItems.filter((it) => it.listType === listType));
    if (dup) {
      const where = dup.entry.listType === "wishlist" ? "wishlist" : "raccolta";
      const msg = `"${album.title}" è già presente in ${where}: duplicato bloccato.`;
      setCollectionStatus(msg);
      setSearchToast(msg);
      return;
    }

    const uid = (collectionUserId || "Ospite").trim() || "Ospite";
    const entry: CollectionEntry = {
      id: `${listType}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId: uid,
      title: album.title,
      artist: album.artist,
      listType,
      format: "CD/Vinile",
      year: album.year || undefined,
      barcode: album.barcode || null,
    };
    setCollectionItems((prev) => [entry, ...prev]);
    try {
      const { id: _id, userId: _uid, ...payload } = entry;
      await saveEnvBItem(createCollectionItemRef(uid, payload));
      setCollectionStatus(listType === "collection" ? "Aggiunto alla raccolta." : "Aggiunto alla wishlist.");
    } catch {
      setCollectionStatus("Salvato su questo dispositivo.");
    }
  };
  const [collectionStatus, setCollectionStatus] = useState<string>(""); void collectionStatus;
  const handleRemoveCollectionItem = async (item: CollectionEntry) => {
    setCollectionItems((prev) => prev.filter((it) => it.id !== item.id));
    setSearchToast(`Rimosso "${item.title}" da ${item.listType === "wishlist" ? "wishlist" : "raccolta"}.`);
    try {
      const uid = (collectionUserId || "Ospite").trim() || "Ospite";
      const ref = createCollectionItemRef(uid, {
        title: item.title,
        artist: item.artist,
        listType: item.listType,
        format: item.format,
        year: item.year,
      });
      const itemId = String((item as CollectionEntry & { itemId?: string }).itemId || ref.id || item.id);
      await deleteEnvBItem(uid, itemId);
      setCollectionStatus("Rimosso.");
    } catch {
      setCollectionStatus("Rimosso su questo dispositivo.");
    }
  };
  const [compareLeftId, setCompareLeftId] = useState<string>("");
  const [compareRightId, setCompareRightId] = useState<string>("");
  const [titleQuery, setTitleQuery] = useState(""); const [artistQuery, setArtistQuery] = useState(""); const [barcodeQuery, setBarcodeQuery] = useState("");
  const [visionBusy, setVisionBusy] = useState(false);
  const [results, setResults] = useState<AlbumItem[]>([]);
  const [suggestions, setSuggestions] = useState<AlbumItem[]>([]);
  const [candidateCards, setCandidateCards] = useState<AlbumItem[]>([]);
  const [editions, setEditions] = useState<AlbumItem[]>([]);
  const [selectedEditionId, setSelectedEditionId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>("");
  const [detailAlbum, setDetailAlbum] = useState<AlbumItem | null>(null);
  const [loadingTracks, setLoadingTracks] = useState(false);
  const [expandedTracksId, setExpandedTracksId] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<AlbumItem | null>(null);
  const [notes, setNotes] = useState("");
  const [summaryText, setSummaryText] = useState<string | null>(null);
  const [translationView, setTranslationView] = useState<{
    statusLabel: string;
    message: string;
    originalArtist: string;
    originalTitle: string;
    originalTracks: string[];
    translatedArtist: string;
    translatedTitle: string;
    translatedTracks: string[];
    tracksDetail: Array<{ original: string; translated: string; already_italian?: boolean }>;
  } | null>(null);
  const [busy, setBusy] = useState<"translate" | "summary" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const lockMessage = () => setWarning("Accesso Microsoft e salvataggio in raccolta sono bloccati in questa fase.");
  const fallbackMessage = (status?: number) =>
    status === 503
      ? "Ricerca temporaneamente lenta o non disponibile (catalogo esterno lento). Riprova tra qualche secondo."
      : status === 404
        ? "Nessun disco trovato: prova a controllare l'ortografia o cerca solo per titolo."
        : "Nessun disco trovato con questi dati.";

  const runSearch = async (rawTitle: string, rawArtist: string, rawBarcode: string) => {
    const t = rawTitle.trim();
    const a = rawArtist.trim();
    const b = rawBarcode.trim();
    if (!t && !a && !b) {
      setResults([]);
      setSuggestions([]);
      setNotice(null);
      setWarning("Inserisci almeno un campo: Titolo, Autore o Barcode.");
      return;
    }

    setSearching(true);
    setNotice(null);
    setWarning(null);
    setSuggestions([]);

    try {
      let res: LookupResponse;
      let artistFallbackUsed = false;
      try {
        res = await lookupRelease({
          title: t || undefined,
          artist: a || undefined,
          barcode: b || undefined,
        });
      } catch (err) {
        if (err instanceof LookupError && err.status === 404 && t && a) {
          res = await lookupRelease({ title: t });
          artistFallbackUsed = true;
        } else {
          throw err;
        }
      }

      const rawJson = res as unknown as Record<string, unknown>;
      const rawCandidates = [
        ...(Array.isArray(rawJson.candidates) ? rawJson.candidates : []),
        ...(Array.isArray(rawJson.suggestions) ? rawJson.suggestions : []),
      ];

      const mapped = normalizeReleases(res);
      const seen = new Set<string>();
      const deduped = mapped.filter((item) => {
        const key = `${item.title.toLowerCase()}|${item.artist.toLowerCase()}|${item.year}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      const mappedSuggestions = normalizeReleases({
        candidates: rawCandidates,
      } as unknown);

      if (deduped.length > 0 && !rawJson.needs_title) {
        setResults(deduped);
      const normArtistCmp = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const wantArtist = normArtistCmp(a);
      const matchedArtists = Array.from(new Set(deduped.map((d) => d.artist).filter(Boolean)));
      const artistMatches =
        !wantArtist ||
        matchedArtists.some((ma) => {
          const nma = normArtistCmp(ma);
          return nma === wantArtist || nma.includes(wantArtist) || wantArtist.includes(nma);
        });
      const artistMismatchMsg =
        wantArtist && deduped.length > 0 && !artistMatches
          ? `L'artista "${a}" non corrisponde a questo titolo (risulta associato a ${matchedArtists.join(", ")}).`
          : wantArtist && artistFallbackUsed
            ? `Nessun risultato esatto per "${t}" con l'artista "${a}".`
            : null;
      const normTitle = t.trim().toLowerCase();
      const normArtist = a.trim().toLowerCase();
      const exactMatches = normTitle && normArtist
        ? deduped.filter(
            (d) =>
              d.title.trim().toLowerCase() === normTitle &&
              d.artist.trim().toLowerCase() === normArtist
          )
        : [];
      if (artistMismatchMsg) setWarning(artistMismatchMsg);
      if (exactMatches.length > 0) {
        setSuggestions([]);
        setCandidateCards([]);
        setEditions(exactMatches);
        setSelectedEditionId(exactMatches[0].id);
        setNotice(null);
      } else {
        setEditions([]);
        setSelectedEditionId(null);
      }

        setSelectedId(deduped[0].id);
        setSuggestions(mappedSuggestions);
        setCandidateCards(mappedSuggestions.length > 0 ? mappedSuggestions : deduped);
        const normQ = t.toLowerCase();
        const isExact = !normQ || deduped.some((d) => d.title.toLowerCase() === normQ);
        if (a) {
          setNotice("Risultato trovato.");
        } else if (isExact) {
          setNotice(deduped.length > 1 ? `Trovate ${deduped.length} edizioni: scegli quella che vuoi.` : "Risultato trovato.");
        } else {
          setNotice("Corrispondenza più vicina trovata.");
        }
        return;
      }

      const sug = mappedSuggestions.length > 0 ? mappedSuggestions : buildFallbackSuggestions(t, a);
      setResults([]);
      setSuggestions(sug);
      setCandidateCards(sug);
      setNotice(null);
      if (rawJson.needs_title) {
        setWarning(
          String(
            rawJson.message ??
              "Non basta solo l'autore: inserisci anche un titolo oppure scegli uno dei candidati."
          )
        );
      } else if (sug.length === 0) {
        setWarning(String(rawJson.message ?? fallbackMessage(404)));
      } else if (rawJson.message && rawJson.match_mode === "did_you_mean") {
        setWarning(String(rawJson.message));
      }
    } catch (err) {
      setResults([]);
      const sug = buildFallbackSuggestions(t, a);
      setSuggestions(sug);
      setCandidateCards(sug);
      setNotice(null);
      if (err instanceof LookupError) {
        setWarning(fallbackMessage(err.status ?? 500));
      } else {
        setWarning(fallbackMessage(500));
      }
    } finally {
      setSearching(false);
    }
  };

  const extractTracksDeep = (payload: unknown): TrackInfo[] => {
    const queue: unknown[] = [payload];
    const visited = new Set<unknown>();
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || typeof cur !== "object" || visited.has(cur)) continue;
      visited.add(cur);
      const obj = cur as Record<string, unknown>;
      for (const key of ["tracklist", "tracks", "track_list"]) {
        const arr = obj[key];
        if (Array.isArray(arr) && arr.length > 0) {
          return arr.map((tr, i) => {
            if (typeof tr === "string") return { position: String(i + 1), title: tr };
            const tObj = (tr && typeof tr === "object") ? (tr as Record<string, unknown>) : {};
            return {
              position: String(tObj.position ?? tObj.track_number ?? tObj.number ?? i + 1),
              title: String(tObj.title ?? tObj.name ?? tObj.track ?? "Brano"),
            };
          });
        }
      }
      for (const val of Object.values(obj)) {
        if (val && typeof val === "object") queue.push(val);
      }
    }
    return [];
  };
  const formatEditionLabel = (item: AlbumItem, idx: number) => {
    const raw = `${item.title} ${item.barcode}`.toLowerCase();
    const tags: string[] = [];
    if (raw.includes("vinyl") || raw.includes("vinile") || raw.includes("lp")) tags.push("Vinile");
    else if (raw.includes("cd")) tags.push("CD");
    if (raw.includes("remaster") || raw.includes("deluxe")) tags.push("Remaster/Deluxe");
    if (item.year) tags.push(item.year);
    if (item.barcode) tags.push(`Barcode ${item.barcode}`);
    if (tags.length === 0) tags.push(`Edizione ${idx + 1}`);
    return `${tags.join(" · ")} — ${item.title}`;
  };
  const selectCandidateAndSearch = async (album: AlbumItem) => {
    const t = album.title.trim();
    const a = album.artist && album.artist !== "Cerca solo per titolo" ? album.artist.trim() : "";
    const b = album.barcode.trim();

    setTitleQuery(t);
    setArtistQuery(a);
    setBarcodeQuery(b);

    setSuggestions([]);
    setCandidateCards([]);
    setResults([]);
    setNotice(null);
    setWarning(null);

    setSelectedId(album.id);
    setDetailAlbum(album);
    setLoadingTracks(true);

    try {
      const base = appConfig.apiBaseUrl.replace(/\/+$/, "");
      const headers: Record<string, string> = appConfig.functionsKey
        ? { "x-functions-key": appConfig.functionsKey }
        : {};

      const attempts: URLSearchParams[] = [];
      if (album.id) attempts.push(new URLSearchParams({ mbid: album.id }));
      if (t && a) {
        const pTitleArtist = new URLSearchParams({ title: t, artist: a });
        if (b) pTitleArtist.set("barcode", b);
        attempts.push(pTitleArtist);
      } else if (t) {
        attempts.push(new URLSearchParams({ title: t }));
      }

      for (const qs of attempts) {
        const res = await fetch(`${base}/lookup?${qs.toString()}`, { headers });
        if (!res.ok) continue;
        const data = await res.json();
        const normalized = normalizeReleases(data);
        const deepTracks = extractTracksDeep(data);
        const match =
          normalized.find((x) => x.id === album.id && x.tracks.length > 0) ||
          normalized.find((x) => x.tracks.length > 0);
        const tracks = match?.tracks?.length ? match.tracks : deepTracks;
        if (tracks.length > 0) {
          const updated: AlbumItem = {
            ...(match ?? album),
            title: t || (match?.title ?? album.title),
            artist: a || (match?.artist ?? album.artist),
            barcode: b || (match?.barcode ?? album.barcode),
            tracks,
            coverUrl: match?.coverUrl || album.coverUrl,
          };
          setDetailAlbum(updated);
          setSelectedId(updated.id);
          break;
        }
      }
    } catch {
      // Mantiene la scheda singola aperta con il messaggio di tracklist
    } finally {
      setLoadingTracks(false);
    }
  };
  const openAlbumDetail = async (album: AlbumItem) => {
    setSelectedId(album.id);
    setDetailAlbum(album);
    if (album.tracks.length > 0) return;
    setLoadingTracks(true);
    try {
      const base = appConfig.apiBaseUrl.replace(/\/+$/, "");
      const headers: Record<string, string> = appConfig.functionsKey ? { "x-functions-key": appConfig.functionsKey } : {};
      const params = new URLSearchParams();
      if (album.id) params.set("mbid", album.id);
      if (album.barcode) params.set("barcode", album.barcode);
      if (album.title) params.set("title", album.title);
      if (album.artist) params.set("artist", album.artist);
      const res = await fetch(`${base}/lookup?${params.toString()}`, { headers });
      if (res.ok) {
        const data = await res.json();
        const normalized = normalizeReleases(data);
        const deepTracks = extractTracksDeep(data);
        const match =
          normalized.find((x) => x.id === album.id && x.tracks.length > 0) ||
          normalized.find((x) => x.tracks.length > 0);
        if (match && match.tracks.length > 0) {
          const resolvedTracks = match?.tracks?.length ? match.tracks : deepTracks;
          const updated: AlbumItem = { ...album, tracks: resolvedTracks.length > 0 ? resolvedTracks : album.tracks, coverUrl: match?.coverUrl || album.coverUrl };
          setDetailAlbum(updated);
          setResults((prev) => prev.map((r) => (r.id === album.id ? updated : r)));
        }
      }
    } catch {
      // Mantiene la scheda aperta con messaggio esplicito
    } finally {
      setLoadingTracks(false);
    }
  };
  const onSearchSubmit = (e: FormEvent) => { e.preventDefault(); void runSearch(titleQuery, artistQuery, barcodeQuery); };
  const handleVisionBlobsLookup = async (blobNames: string[], container = "covers") => {
    setWarning(null);
    setNotice("Estrazione metadati da immagine in corso...");
    try {
      const { merged } = await extractAndResolveVisionBlobs(blobNames, { container });
      const nextBarcode = merged.barcode ?? "";
      const nextArtist = merged.artist ?? "";
      const nextTitle = merged.title ?? "";

      setBarcodeQuery(nextBarcode);
      setArtistQuery(nextArtist);
      setTitleQuery(nextTitle);

      if (nextBarcode) {
        setNotice(`Barcode rilevato (${nextBarcode}). Avvio ricerca...`);
        let barcodeFound = false;
        try {
          const probe = await lookupRelease({ barcode: nextBarcode });
          const rawProbe = probe as unknown as Record<string, unknown>;
          const probeCandidates = [
            ...(Array.isArray(rawProbe.candidates) ? rawProbe.candidates : []),
            ...(Array.isArray(rawProbe.suggestions) ? rawProbe.suggestions : []),
          ];
          barcodeFound = normalizeReleases(probe).length > 0 || probeCandidates.length > 0;
        } catch (probeErr) {
          if (!(probeErr instanceof LookupError && probeErr.status === 404)) {
            throw probeErr;
          }
        }

        if (barcodeFound) {
          await runSearch("", "", nextBarcode);
          return;
        }

        if (nextArtist || nextTitle) {
          setNotice(`Barcode non trovato; fallback su ${nextArtist || "Autore N/D"} - ${nextTitle || "Titolo N/D"}...`);
          await runSearch(nextTitle, nextArtist, "");
          return;
        }

        await runSearch("", "", nextBarcode);
        return;
      }

      if (nextArtist || nextTitle) {
        setNotice(`Metadati rilevati: ${nextArtist || "Autore N/D"} - ${nextTitle || "Titolo N/D"}. Avvio ricerca...`);
        await runSearch(nextTitle, nextArtist, "");
        return;
      }

      setNotice(null);
      setWarning("Impossibile estrarre barcode, artista o titolo dalle immagini.");
    } catch (err) {
      setNotice(null);
      setWarning(err instanceof Error ? err.message : "Errore durante l'estrazione Vision.");
    }
  };
  void handleVisionBlobsLookup;
  const handleVisionFilesUpload = async (fileList: FileList | null) => {
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;
    setVisionBusy(true);
    try {
      const blobNames = await uploadVisionFiles(files, { container: "covers" });
      await handleVisionBlobsLookup(blobNames, "covers");
    } catch (err) {
      setNotice(null);
      setWarning(err instanceof Error ? err.message : "Errore durante il caricamento immagini.");
    } finally {
      setVisionBusy(false);
    }
  };

  const goToTranslate = (album: AlbumItem) => {
    try { sessionStorage.setItem("discorbit_selected_album", JSON.stringify(album)); } catch {}
    setSelected(album); setSelectedId(album.id);
    setNotes(`${album.artist} - ${album.title}${album.year ? ` (${album.year})` : ""} - Brani: ${album.tracks.map((tr) => tr.title).join(", ")}`);
    setSummaryText(null); setTranslationView(null); setNotice(null); setWarning(null); setTab("translate");
  };
  function cleanSummaryText(raw: string): string {
  return raw
    .replace(/\s*\.?\s*Nota:\s*riassunto generato in modalità base perché AZURE_OPENAI_ENDPOINT non è configurato\.?/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const handleExtract = async (mode: "translate" | "summary") => {
      let targetAlbum = selected ?? detailAlbum;
      if (!targetAlbum) {
        try {
          const raw = sessionStorage.getItem("discorbit_selected_album");
          if (raw) targetAlbum = JSON.parse(raw) as AlbumItem;
        } catch {}
      }
      if (!targetAlbum) {
        setWarning("Seleziona prima un album dalla Ricerca per tradurre o riassumere.");
        return;
      }
      if (!selected) setSelected(targetAlbum);
      setBusy(mode); setNotice(null); setWarning(null);
      try {
        const res = await extractTranslateEnvB({
          mode,
          rawText: notes,
          ocrText: `${targetAlbum.artist} - ${targetAlbum.title}`,
          artist: targetAlbum.artist ?? "",
          title: targetAlbum.title ?? "",
        });
        const rawObj = (res ?? {}) as unknown as Record<string, unknown>;
        const data = (rawObj.extraction ?? rawObj.data ?? rawObj) as ExtraExtraction;

        if (mode === "translate") {
          const origObj = res.original;
          const trObj = res.translated;
          const detailList = Array.isArray(res.tracks_detail) ? res.tracks_detail : [];
          const origArtist = String(origObj?.artist ?? selected?.artist ?? "");
          const origTitle = String(origObj?.title ?? data.original_title ?? selected?.title ?? "Titolo originale");
          const origTracks = Array.isArray(origObj?.tracks)
            ? origObj.tracks
            : (selected?.tracks?.map((t) => t.title) ?? []);

          const trArtist = String(trObj?.artist ?? origArtist);
          const trTitle = String(trObj?.title ?? data.title ?? origTitle);
          const trTracks = Array.isArray(trObj?.tracks)
            ? trObj.tracks
            : detailList.map((d) => d.translated);

          const isAlreadyIt = Boolean(res.already_italian);
          const msg = String(res.message ?? (isAlreadyIt ? "È già in italiano." : "Traduzione in italiano completata."));

                    setTranslationView({
            statusLabel: isAlreadyIt ? "Già in italiano" : "Tradotto",
            message: msg,
            originalArtist: origArtist,
            originalTitle: origTitle,
            originalTracks: origTracks,
            translatedArtist: trArtist,
            translatedTitle: trTitle,
            translatedTracks: trTracks,
            tracksDetail: detailList,
          });
          setNotice(msg);
        } else {
          const sum = String(
            res.summary_it
              ?? data.summary_it
              ?? data.liner_notes_it
              ?? "",
          ).trim();
          if (!sum) { setWarning("Il backend non ha restituito un riassunto valido."); return; }
          setSummaryText(cleanSummaryText(sum));
          setNotice("Riassunto pronto.");
        }
      } catch (err) {
        setWarning(`Errore (${err instanceof Error ? err.message : "Errore di rete"}).`);
      } finally {
        setBusy(null);
      }
    };
  const handleSelectForTranslate = (album: AlbumItem) => {
    setSelected(album);
    setSelectedId(album.id);
    setNotes(`${album.artist} - ${album.title}${album.year ? ` (${album.year})` : ""} - Brani: ${album.tracks.map((tr) => tr.title).join(", ")}`);
    setSummaryText(null);
    setTranslationView(null);
    setNotice(null);
    setWarning(null);
    try { sessionStorage.setItem("discorbit_selected_album", JSON.stringify(album)); } catch {}
    void openAlbumDetail(album);
    setTab("translate");
  };
  return (
    <div>
      <header className="topbar">
        <p className="brand-sub">DiscOrbit · Catalogo musicale</p>
        <nav className="nav-row" aria-label="Navigazione principale">
          <button type="button" className={tab === "search" ? "nav-btn active" : "nav-btn"} onClick={() => setTab("search")}>Ricerca</button>
          <button type="button" className={tab === "translate" ? "nav-btn active" : "nav-btn"} onClick={() => setTab("translate")}>Traduci e riassumi</button>
          <button type="button" className={tab === "collection" ? "nav-btn active" : "nav-btn"} onClick={() => setTab("collection")}>La mia raccolta</button>
          <button type="button" className={tab === "tips" ? "nav-btn active" : "nav-btn"} onClick={() => setTab("tips")}>Consigli</button>
          <button type="button" className="ms-btn" aria-disabled="true" onClick={lockMessage}><span className="ms-squares" aria-hidden="true"><i /><i /><i /><i /></span>Accedi con Microsoft</button>
        </nav>
      </header>
      <main className="container">
        {tab === "search" && (
          <section className="card">
            {searchToast && ((() => { const isDup = searchToast.includes("duplicato") || searchToast.includes("già presente"); return <div role="status" aria-live="polite" className="box-card" style={{ marginBottom: "0.85rem", borderLeft: isDup ? "4px solid #ef4444" : "4px solid #38bdf8", background: isDup ? "rgba(239,68,68,0.12)" : undefined, display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.75rem" }}><span>{searchToast}</span><button type="button" className="btn-secondary" onClick={() => setSearchToast("")}>Chiudi</button></div>; })())}
            <h1>Ricerca disco</h1>
            <form onSubmit={onSearchSubmit}>
              <div className="grid-3">
                <div className="field"><label htmlFor="title-input">Titolo</label><input id="title-input" className="input" type="search" value={titleQuery} onChange={(e) => setTitleQuery(e.target.value)} placeholder="Es. Abbey Road" /></div>
                <div className="field"><label htmlFor="artist-input">Autore</label><input id="artist-input" className="input" type="search" value={artistQuery} onChange={(e) => setArtistQuery(e.target.value)} placeholder="Es. The Beatles" /></div>
                <div className="field"><label htmlFor="barcode-input">Barcode</label><input id="barcode-input" className="input" type="search" value={barcodeQuery} onChange={(e) => setBarcodeQuery(e.target.value)} placeholder="Es. 0077774644624" /></div>
              </div>
<div className="actions"><button type="submit" className="btn-primary" disabled={searching}>{searching ? "Ricerca in corso..." : "Cerca"}</button></div>
            </form>
          <form
            onSubmit={(e) => e.preventDefault()}
            style={{
              display: "flex",
              justifyContent: "center",
              marginTop: "1.75rem",
              marginBottom: "0.75rem",
            }}
          >
            <div
              style={{
                width: "100%",
                maxWidth: "460px",
                padding: "1.35rem 1.5rem",
                borderRadius: "16px",
                border: "1px dashed rgba(56, 189, 248, 0.45)",
                background: "rgba(15, 23, 42, 0.72)",
                textAlign: "center",
                boxShadow: "0 8px 24px rgba(0, 0, 0, 0.25)",
              }}
            >
              <div style={{ fontSize: "1rem", fontWeight: 600, color: "#f1f5f9" }}>
                Ricerca tramite copertina
              </div>
              <p
                style={{
                  margin: "0.4rem 0 1rem",
                  fontSize: "0.875rem",
                  color: "#cbd5e1",
                }}
              >
                Scegli una o più foto della copertina per trovare il disco.
              </p>
              <div style={{ display: "flex", justifyContent: "center" }}>
                <label
                  className="photo-picker-btn vision-upload-btn"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    whiteSpace: "nowrap",
                    cursor: visionBusy ? "wait" : "pointer",
                  }}
                >
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    disabled={visionBusy}
                    onChange={(e) => {
                      const files = e.currentTarget.files;
                      void handleVisionFilesUpload(files);
                      e.currentTarget.value = "";
                    }}
                    hidden
                  />
                  <span>
                    {visionBusy ? "Riconoscimento del disco in corso..." : "Scegli copertina"}
                  </span>
                </label>
              </div>
            </div>
          </form>
            {results.length > 1 && (
              <div className="chips" aria-label="Filtri rapidi per anno">
                {Array.from(new Set(results.map((r) => r.year).filter(Boolean))).map((yr) => (
                  <button
                    key={yr}
                    type="button"
                    className={selected?.year === yr ? "chip active" : "chip"}
                    onClick={() => {
                      const match = results.find((r) => r.year === yr);
                      if (match) setSelectedId(match.id);
                    }}
                  >
                    {yr}
                  </button>
                ))}
              </div>
            )}
            {warning && <p className="warn" role="alert">{warning}</p>}
            {notice && <p className="notice">{notice}</p>}

                        {editions.length > 0 && (
          <section aria-label="Versioni disponibili" className="suggestions-box" style={{ marginBottom: "1rem" }}>
            <h2>Versioni disponibili per {editions[0].title} — {editions[0].artist}</h2>
            <div className="suggestions-list">
              {editions.map((ed, idx) => (
                <button
                  key={`ed-${ed.id}-${idx}`}
                  type="button"
                  className={selectedEditionId === ed.id ? "chip active" : "chip"}
                  onClick={() => {
                    setSelectedEditionId(ed.id);
                    void selectCandidateAndSearch(ed);
                  }}
                >
                  {formatEditionLabel(ed, idx)}
                </button>
              ))}
            </div>
          </section>
        )}

        {!detailAlbum && editions.length === 0 && suggestions.length > 0 && (
          <section aria-label="Forse cercavi" className="suggestions-box" style={{ marginBottom: "1rem" }}>
            <h2>Forse cercavi</h2>
            <div className="suggestions-list">
              {suggestions.map((sug) => (
                <button
                  key={`top-${sug.id}`}
                  type="button"
                  className={selectedId === sug.id ? "chip active" : "chip"}
                  onClick={() => {
                    setSelectedId(sug.id);
                    document.getElementById(`cand-${sug.id}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                  }}
                >
                  {sug.title}{sug.artist ? ` — ${sug.artist}` : ""}{sug.year ? ` (${sug.year})` : ""}
                </button>
              ))}
            </div>
          </section>
        )}
        {!detailAlbum && candidateCards.length > 0 && (
          <section aria-label="Schede candidati" style={{ marginBottom: "1.25rem" }}>
            <h2 style={{ fontSize: "1.05rem", marginBottom: "0.75rem" }}>Schede trovate — seleziona quella giusta</h2>
            <ul className="album-list" style={{ marginTop: 0 }}>
              {candidateCards.map((cand) => (
                <li
                  id={`cand-${cand.id}`}
                  key={`card-${cand.id}`}
                  className={selectedId === cand.id ? "album-card selected" : "album-card"}
                  onClick={() => setSelectedId(cand.id)}
                >
                  <div className="cover-box" aria-hidden="true">
                    {cand.coverUrl ? <img src={cand.coverUrl} alt={`Copertina di ${cand.title}`} onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }} /> : <span>{cand.title}</span>}
                  </div>
                  <div>
                    <h3 style={{ margin: 0, fontSize: "1.1rem" }}>{cand.title}</h3>
                    <div className="album-meta">
                      {cand.artist}
                      {cand.year ? ` · ${cand.year}` : ""}
                      {cand.barcode ? ` · Barcode: ${cand.barcode}` : ""}
                    </div>
                    <div className="actions" style={{ marginTop: "0.65rem" }}>
                      <button
                        type="button"
                        className="btn-open-album"
                        aria-label={`Apri scheda album ${cand.title} di ${cand.artist}`}
                        onClick={(e) => { e.stopPropagation(); void selectCandidateAndSearch(cand); }}
                      >
                        Apri scheda album
                      </button> {(() => { const inCol = Boolean(findDuplicateEntry({ title: cand.title, artist: cand.artist, barcode: cand.barcode, id: cand.id }, collectionItems.filter((it) => it.listType === "collection"))); const inWish = Boolean(findDuplicateEntry({ title: cand.title, artist: cand.artist, barcode: cand.barcode, id: cand.id }, collectionItems.filter((it) => it.listType === "wishlist"))); const kCol = `${cand.id || cand.title || "album"}:collection`; const kWish = `${cand.id || cand.title || "album"}:wishlist`; const stCol = quickAddFeedback[kCol] || "idle"; const stWish = quickAddFeedback[kWish] || "idle"; return (<span style={{ display: "inline-flex", gap: "0.45rem", flexWrap: "wrap", alignItems: "center" }}><button type="button" disabled={inCol || stCol === "saving"} aria-pressed={inCol || stCol === "saved"} onClick={(e) => { e.stopPropagation(); if (!inCol) void handleQuickAddCandidate(cand, "collection"); }} style={{ padding: "0.52rem 0.85rem", borderRadius: "10px", fontWeight: 600,  border: (inCol || stCol === "saved") ? "2px solid #4ade80" : "1px solid rgba(74,222,128,0.65)", background: (inCol || stCol === "saved") ? "#166534" : "rgba(21,128,61,0.35)", color: "#f0fdf4" }}>{inCol ? "Già in raccolta" : stCol === "saving" ? "Salvataggio..." : stCol === "saved" ? "In raccolta ✓" : "Aggiungi a raccolta"}</button><button type="button" disabled={inWish || stWish === "saving"} aria-pressed={inWish || stWish === "saved"} onClick={(e) => { e.stopPropagation(); if (!inWish) void handleQuickAddCandidate(cand, "wishlist"); }} style={{ padding: "0.52rem 0.85rem", borderRadius: "10px", fontWeight: 600,  border: (inWish || stWish === "saved") ? "2px solid #fbbf24" : "1px solid rgba(251,191,36,0.65)", background: (inWish || stWish === "saved") ? "#92400e" : "rgba(180,83,9,0.35)", color: "#fffbeb" }}>{inWish ? "Già in wishlist" : stWish === "saving" ? "Salvataggio..." : stWish === "saved" ? "In wishlist ✓" : "Aggiungi a wishlist"}</button></span>); })()}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {detailAlbum && (
          <article className="box-card" style={{ marginBottom: "1rem", borderColor: "#38bdf8" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
              <div>
                <h2 style={{ margin: 0 }}>{detailAlbum.title}</h2>
                <div className="album-meta">
                  {detailAlbum.artist}
                  {detailAlbum.year ? ` · ${detailAlbum.year}` : ""}
                  {detailAlbum.barcode ? ` · Barcode: ${detailAlbum.barcode}` : ""}
                </div>
              </div>
              <div className="actions" style={{ marginTop: 0 }}>
                <button type="button" className="btn-primary" onClick={() => handleSelectForTranslate(detailAlbum)}>
                  Vai a traduci e riassumi
                </button>
                <button type="button" className="btn-secondary" onClick={() => { setDetailAlbum(null); setEditions([]); if (titleQuery || artistQuery || barcodeQuery) void runSearch(titleQuery, artistQuery, barcodeQuery); }}>
                  Torna ai risultati
                </button>
                <button type="button" className="btn-secondary" onClick={() => setDetailAlbum(null)}>
                  Chiudi scheda
                </button>
              </div>
            </div>
            <div style={{ marginTop: "0.85rem" }}>
              <strong>Brani dell&apos;album ({detailAlbum.tracks.length})</strong>
              {loadingTracks ? (
                <p className="album-meta" style={{ marginBottom: 0 }}>Caricamento tracklist...</p>
              ) : detailAlbum.tracks.length > 0 ? (
                <ol className="track-list">
                  {detailAlbum.tracks.map((tr: TrackInfo, i: number) => (
                    <li key={`${detailAlbum.id}-detail-t-${i}`}>{formatTrackLabel(tr.position, tr.title, i)}</li>
                  ))}
                </ol>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", marginTop: "6px" }}>
                  <span className="album-meta" style={{ margin: 0 }}>
                    La fonte non ha restituito i brani per questa edizione al momento.
                  </span>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => { void selectCandidateAndSearch(detailAlbum); }}
                  >
                    Riprova tracklist
                  </button>
                </div>
              )}
            </div>
          </article>
        )}

        <ul className="album-list">
              {results.map((item) => {
                const isSelected = selectedId === item.id;
                const isOpen = expandedTracksId === item.id;
                return (
                  <li key={item.id} className={isSelected ? "album-card selected" : "album-card"} onClick={() => setSelectedId(item.id)}>
                    <div className="cover-box" aria-hidden="true">{item.coverUrl ? <img src={item.coverUrl} alt="" /> : <span>{item.title}</span>}</div>
                    <div>
                      <h2 style={{ margin: 0, fontSize: "1.2rem" }}>{item.title}</h2>
                      <div className="album-meta">{item.artist}{item.year ? ` · ${item.year}` : ""}{item.barcode ? ` · Barcode: ${item.barcode}` : ""}</div>
                {(() => {
                  const dup = findDuplicateEntry({ title: item.title, artist: item.artist, barcode: (item as { barcode?: string | null }).barcode, id: item.id }, collectionItems);
                  const taste = scoreEditionTaste({ title: item.title, artist: item.artist, year: item.year, format: (item as { format?: string }).format, country: (item as { country?: string }).country, genres: (item as { genres?: string[] }).genres }, collectionItems);
                  if (!dup && !taste) return null;
                  return (
                    <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap", marginTop: "0.5rem" }}>
                      {dup && (
                        <span className="badge">
                          Già presente in {dup.entry.listType === "wishlist" ? "wishlist" : "raccolta"}
                        </span>
                      )}
                      {taste && (
                        <span className="badge" title={taste.reasons.join(" · ")}>
                          Compatibilità {taste.score}%{taste.topGenre ? ` · ${taste.topGenre}` : ""}
                        </span>
                      )}
                    </div>
                  );
                })()}
                      <div className="actions">
                        <button type="button" className="btn-secondary" onClick={(e) => { e.stopPropagation(); setExpandedTracksId(isOpen ? null : item.id); }}>{isOpen ? "Nascondi brani" : "Visualizza brani"}</button>
                        <button type="button" className="btn-primary" onClick={(e) => { e.stopPropagation(); goToTranslate(item); }}>Vai a traduci e riassumi</button>{(() => {
  const inCollection = Boolean(findDuplicateEntry({ title: item.title, artist: item.artist, barcode: item.barcode, id: item.id }, collectionItems.filter((it) => it.listType === "collection")));
  const inWishlist = Boolean(findDuplicateEntry({ title: item.title, artist: item.artist, barcode: item.barcode, id: item.id }, collectionItems.filter((it) => it.listType === "wishlist")));
  const blockCollection = inCollection;
  const blockWishlist = inWishlist;
  return (
    <>
      <button type="button" className="btn-secondary" disabled={blockCollection} aria-disabled={blockCollection} onClick={(e) => { e.stopPropagation(); if (!blockCollection) handleQuickAddAlbum(item, "collection"); }}>
        {inCollection ? "Già in raccolta" : "Aggiungi a raccolta"}
      </button>
      <button type="button" className="btn-secondary" disabled={blockWishlist} aria-disabled={blockWishlist} onClick={(e) => { e.stopPropagation(); if (!blockWishlist) handleQuickAddAlbum(item, "wishlist"); }}>
        {inWishlist ? "Già in wishlist" : "Aggiungi a wishlist"}
      </button>
    </>
  );
})()}
                        <button type="button" className="btn-locked" aria-disabled="true" onClick={(e) => { e.stopPropagation(); lockMessage(); }}>Salva (bloccato)</button>
                      </div>
                      {isOpen && <div className="box-card"><strong>Brani dell&apos;album ({item.tracks.length})</strong>{item.tracks.length > 0 ? <ol className="track-list">{item.tracks.map((tr, i) => <li key={`${item.id}-t-${i}`}>{formatTrackLabel(tr.position, tr.title, i)}</li>)}</ol> : <p className="album-meta" style={{ marginBottom: 0 }}>Tracklist non disponibile per questa fonte.</p>}</div>}
                    </div>
                  </li>
                );
              })}
            </ul>

          </section>
        )}
        {tab === "translate" && (
          <section className="card">
            <h1>Traduci e riassumi</h1>
            <p className="album-meta" style={{ fontSize: "1rem", color: "#bae6fd" }}>Album selezionato: <strong>{selected?.title ?? "Nessun album"}</strong>{selected ? ` — ${selected.artist}` : ""}</p>
            {!selected ? (
              <p className="warn" role="alert">Seleziona prima un album dalla Ricerca per usare Traduci e riassumi.</p>
            ) : (
              <textarea className="notes-box" rows={5} value={notes} readOnly aria-readonly="true" aria-label="Testo o brani dell'album selezionato" />
            )}
            <div className="actions">
              <button type="button" className="btn-primary" disabled={busy !== null || !selected} onClick={() => void handleExtract("translate")}>{busy === "translate" ? "Traduco..." : "Traduci"}</button>
              <button type="button" className="btn-secondary" disabled={busy !== null || !selected} onClick={() => void handleExtract("summary")}>{busy === "summary" ? "Preparo..." : "Riassumi"}</button>
              <button type="button" className="btn-secondary" onClick={() => setTab("search")}>Torna alla ricerca</button>
            </div>
            {warning && <p className="warn" role="alert">{warning}</p>}
            {notice && <p className="notice">{notice}</p>}
            {translationView && (
                <article className="box-card">
                  <h3>Traduzione</h3>
                  <p><strong>Tradotto:</strong> {translationView.statusLabel} — {translationView.message}</p>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "1rem", marginTop: "0.75rem" }}>
                    <div>
                      <h4 style={{ margin: "0 0 0.4rem" }}>Originale</h4>
                      {translationView.originalArtist && <p style={{ margin: "0.2rem 0" }}><strong>Artista:</strong> {translationView.originalArtist}</p>}
                      <p style={{ margin: "0.2rem 0" }}><strong>Titolo:</strong> {translationView.originalTitle}</p>
                      {translationView.originalTracks.length > 0 && (
                        <ol className="track-list" style={{ marginTop: "0.4rem" }}>
                          {translationView.originalTracks.map((t, i) => <li key={`orig-t-${i}`}>{t}</li>)}
                        </ol>
                      )}
                    </div>
                    <div>
                      <h4 style={{ margin: "0 0 0.4rem" }}>La traduzione</h4>
                      {translationView.translatedArtist && <p style={{ margin: "0.2rem 0" }}><strong>Artista:</strong> {translationView.translatedArtist}</p>}
                      <p style={{ margin: "0.2rem 0" }}><strong>Titolo:</strong> {translationView.translatedTitle}</p>
                      {translationView.tracksDetail.length > 0 ? (
                        <ol className="track-list" style={{ marginTop: "0.4rem" }}>
                          {translationView.tracksDetail.map((d, i) => (
                            <li key={`tr-d-${i}`}>
                              {d.original} → <strong>{d.translated}</strong>
                              {d.already_italian ? " (già in italiano)" : ""}
                            </li>
                          ))}
                        </ol>
                      ) : translationView.translatedTracks.length > 0 && (
                        <ol className="track-list" style={{ marginTop: "0.4rem" }}>
                          {translationView.translatedTracks.map((t, i) => <li key={`tr-t-${i}`}>{t}</li>)}
                        </ol>
                      )}
                    </div>
                  </div>
                </article>
              )}
            {summaryText && <article className="box-card"><h3>Riassunto</h3><p>{summaryText}</p></article>}
          </section>
        )}
      {tab === "collection" && (
        <section className="card compare-card" aria-labelledby="compare-heading">
  <div className="compare-header">
    <div>
      <h2 id="compare-heading" className="compare-title">Confronto edizioni</h2>
      <p className="compare-subtitle">Confronta due dischi tra raccolta e wishlist in base ai tuoi gusti.</p>
    </div>
  </div>

  {collectionItems.length < 2 ? (
    <div className="compare-empty" role="status">
      Aggiungi almeno due dischi tra raccolta e wishlist per avviare un confronto.
    </div>
  ) : (() => {
    const itemA = collectionItems.find((it) => it.id === compareLeftId) || collectionItems[0];
    const itemB = collectionItems.find((it) => it.id === compareRightId) || collectionItems[1] || collectionItems[0];
    const isSame = itemA && itemB && itemA.id === itemB.id;

    return (
      <>
        
  {collectionItems.length > 0 && (() => {
    const scores = collectionItems.map((it) => {
      const res = scoreEditionTaste(
        {
          title: it.title,
          artist: it.artist,
          year: it.year,
          format: it.format,
          country: (it as CollectionEntry & { country?: string }).country,
          genres: (it as CollectionEntry & { genres?: string[] }).genres,
        },
        collectionItems
      );
      return typeof res?.score === "number" ? res.score : 50;
    });
    const avgTaste = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
    const colCount = collectionItems.filter((it) => it.listType !== "wishlist").length;
    const wishCount = collectionItems.filter((it) => it.listType === "wishlist").length;

    const genreCounts = new Map<string, number>();
    const formatCounts = new Map<string, number>();
    const artistCounts = new Map<string, number>();
    let hasExplicitGenres = false;

    for (const it of collectionItems) {
      const rawGenres = (it as CollectionEntry & { genres?: string[] }).genres;
      if (Array.isArray(rawGenres) && rawGenres.length > 0) hasExplicitGenres = true;
      for (const g of inferTasteGenres({ title: it.title, artist: it.artist, format: it.format, genres: rawGenres })) {
        genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
      }
      const fmt = String(it.format || "CD/Vinile").trim();
      formatCounts.set(fmt, (formatCounts.get(fmt) || 0) + 1);
      const art = String(it.artist || "").trim();
      if (art) artistCounts.set(art, (artistCounts.get(art) || 0) + 1);
    }

    const totalGenres = Array.from(genreCounts.values()).reduce((a, b) => a + b, 0) || 1;
    const genreBars = Array.from(genreCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([label, count]) => ({ label, pct: Math.round((count / totalGenres) * 100) }));

    const years = collectionItems
      .map((it) => Number.parseInt(String(it.year || ""), 10))
      .filter((y) => Number.isFinite(y));
    const eraRange = years.length ? `${Math.min(...years)}–${Math.max(...years)}` : "n/d";

    const topFormats = Array.from(formatCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${k} (${v})`)
      .join(", ");

    const topArtists = Array.from(artistCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k]) => k)
      .join(", ");

    return (
      <div className="compare-summary" role="region" aria-label="Percentuale generale dei gusti">
        <div className="taste-head">
          <p className="compare-summary-lead">
            Affinità generale gusti: {avgTaste}% · {colCount} in raccolta · {wishCount} in wishlist · Anni {eraRange}
          </p>
          <span className="taste-tag">
            {hasExplicitGenres ? "Generi salvati" : "Stima generi + epoca/formato"}
          </span>
        </div>
        <p className="compare-summary-meta">
          Formati: {topFormats || "n/d"}{topArtists ? ` · Artisti ricorrenti: ${topArtists}` : ""}
        </p>
        <div className="taste-bars">
          {genreBars.map((b) => (
            <div key={b.label} className="taste-row">
              <div className="taste-row-meta">
                <span>{b.label}</span>
                <strong>{b.pct}%</strong>
              </div>
              <div className="taste-track" aria-hidden="true">
                <div className="taste-fill" style={{ width: `${b.pct}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  })()}

        <div className="compare-selectors">
          <label className="compare-field">
            <span>Album A</span>
            <select
              className="compare-select"
              aria-label="Seleziona Album A da raccolta o wishlist"
              value={itemA?.id || ""}
              onChange={(e) => setCompareLeftId(e.target.value)}
            >
              {collectionItems
          .filter((it) => collectionFilter === "all" || it.listType === collectionFilter)
          .map((it) => (
                <option key={it.id} value={it.id}>
                  {it.title} — {it.artist} ({it.listType === "wishlist" ? "Wishlist" : "Raccolta"})
                </option>
              ))}
            </select>
          </label>

          <label className="compare-field">
            <span>Album B</span>
            <select
              className="compare-select"
              aria-label="Seleziona Album B da raccolta o wishlist"
              value={itemB?.id || ""}
              onChange={(e) => setCompareRightId(e.target.value)}
            >
              {collectionItems.map((it) => (
                <option key={it.id} value={it.id}>
                  {it.title} — {it.artist} ({it.listType === "wishlist" ? "Wishlist" : "Raccolta"})
                </option>
              ))}
            </select>
          </label>
        </div>

        {isSame ? (
          <div className="compare-alert" role="status" aria-live="polite">
            <strong>Hai selezionato 2 prodotti uguali.</strong> Scegli due dischi diversi (anche tra raccolta e wishlist) per vedere il confronto dei gusti e le differenze.
          </div>
        ) : (() => {
          const tasteA = scoreEditionTaste({ title: itemA.title, artist: itemA.artist, year: itemA.year, format: itemA.format, country: (itemA as CollectionEntry & { country?: string }).country, genres: (itemA as CollectionEntry & { genres?: string[] }).genres }, collectionItems);
          const tasteB = scoreEditionTaste({ title: itemB.title, artist: itemB.artist, year: itemB.year, format: itemB.format, country: (itemB as CollectionEntry & { country?: string }).country, genres: (itemB as CollectionEntry & { genres?: string[] }).genres }, collectionItems);
          const scoreA = tasteA?.score ?? 0;
          const scoreB = tasteB?.score ?? 0;
          const winner = scoreA === scoreB ? "tie" : scoreA > scoreB ? "A" : "B";

          const rows: Array<{ label: string; a: string; b: string }> = [
            { label: "Lista", a: itemA.listType === "wishlist" ? "Wishlist" : "Raccolta", b: itemB.listType === "wishlist" ? "Wishlist" : "Raccolta" },
            { label: "Formato", a: itemA.format || "n/d", b: itemB.format || "n/d" },
            { label: "Anno", a: itemA.year || "n/d", b: itemB.year || "n/d" },
            { label: "Artista", a: itemA.artist || "n/d", b: itemB.artist || "n/d" },
            { label: "Paese", a: (itemA as CollectionEntry & { country?: string }).country || "n/d", b: (itemB as CollectionEntry & { country?: string }).country || "n/d" },
            { label: "Etichetta", a: (itemA as CollectionEntry & { label?: string }).label || "n/d", b: (itemB as CollectionEntry & { label?: string }).label || "n/d" },
            { label: "Barcode", a: itemA.barcode || "n/d", b: itemB.barcode || "n/d" },
          ];
          const diffs = rows.filter((r) => r.a.trim().toLowerCase() !== r.b.trim().toLowerCase());

          return (
            <>
              <div className="compare-summary" role="region" aria-label="Riassunto confronto">
                <p className="compare-summary-lead">
                  {winner === "tie"
                    ? `Parità di compatibilità (${scoreA}%) tra i due dischi.`
                    : `Più in linea con i tuoi gusti: ${winner === "A" ? itemA.title : itemB.title} (${winner === "A" ? scoreA : scoreB}% vs ${winner === "A" ? scoreB : scoreA}%).`}
                </p>
                <p className="compare-summary-meta">
                  {diffs.length === 0
                    ? "Nessuna differenza rilevata nei metadati principali."
                    : `Differenze principali (${diffs.length}): ${diffs.map((d) => d.label).join(", ")}.`}
                </p>
              </div>

              <div className="compare-grid">
                {[
                  { item: itemA, label: "Album A", score: scoreA, isGood: scoreA >= 50, isWinner: winner === "A" },
                  { item: itemB, label: "Album B", score: scoreB, isGood: scoreB >= 50, isWinner: winner === "B" },
                ].map(({ item, label, score, isGood, isWinner }) => (
                  <article
                    key={item.id}
                    className={`compare-pick ${isGood ? "is-match" : "is-low"} ${isWinner ? "is-winner" : ""}`}
                  >
                    <div className="compare-pick-top">
                      <span className="compare-pick-tag">{label} · {item.listType === "wishlist" ? "Wishlist" : "Raccolta"}</span>
                      <span className={`compare-score-pill ${isGood ? "is-match" : "is-low"}`}>
                        {isGood ? "Consigliato" : "Non consigliato"} · {score}%
                      </span>
                    </div>
                    <h3 className="compare-pick-title">{item.title}</h3>
                    <p className="compare-pick-artist">{item.artist} · {item.year || "n/d"} · {item.format || "n/d"}</p>
                  </article>
                ))}
              </div>

              <div className="compare-diffs" aria-label="In cosa differiscono">
                <h3 className="compare-diffs-title">In cosa differiscono</h3>
                {diffs.length === 0 ? (
                  <p className="compare-no-diff">I due album hanno gli stessi dettagli principali.</p>
                ) : (
                  <ul className="compare-diff-list">
                    {diffs.map((d) => (
                      <li key={d.label} className="compare-diff-item">
                        <span className="compare-diff-label">{d.label}</span>
                        <span className="compare-diff-values">
                          <strong>A:</strong> {d.a} <span aria-hidden="true">→</span> <strong>B:</strong> {d.b}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          );
        })()}
      </>
    );
  })()}

  <div className="compare-diffs saved-compact-box" aria-label="Rimuovi dischi da raccolta o wishlist">
    <div className="saved-head">
      <h3 className="compare-diffs-title" style={{ margin: 0 }}>
        Dischi salvati ({collectionItems.length})
      </h3>
      <div role="group" aria-label="Filtra dischi salvati" className="saved-filters">
        {(["all", "collection", "wishlist"] as const).map((mode) => {
          const active = collectionFilter === mode;
          const label = mode === "all" ? "Tutti" : mode === "collection" ? "Raccolta" : "Wishlist";
          return (
            <button
              key={mode}
              type="button"
              className={`btn-secondary saved-filter-btn ${active ? "is-active" : ""}`}
              aria-pressed={active}
              onClick={() => setCollectionFilter(mode)}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
    {collectionItems.length === 0 ? (
      <p className="compare-no-diff">Nessun disco salvato in raccolta o wishlist.</p>
    ) : (
      <ul className="compare-diff-list">
        {collectionItems
          .filter((it) => collectionFilter === "all" || it.listType === collectionFilter)
          .map((it) => (
            <li key={it.id} className="compare-diff-item">
              <div>
                <span className="compare-diff-label">{it.title}</span>{" "}
                <span className="compare-diff-values">
                  — {it.artist} · {it.year || "n/d"} ({it.listType === "wishlist" ? "Wishlist" : "Raccolta"})
                </span>
              </div>
              <button
                type="button"
                className="btn-secondary btn-remove"
                aria-label={`Rimuovi ${it.title} da ${it.listType === "wishlist" ? "wishlist" : "raccolta"}`}
                onClick={() => void handleRemoveCollectionItem(it)}
              >
                Rimuovi
              </button>
            </li>
          ))}
      </ul>
    )}
  </div>
</section>
      )}
        {tab === "tips" && <section className="card"><h1>Consigli</h1><ul className="track-list"><li>Cerca per <strong>Titolo</strong>; se serve, aggiungi <strong>Autore</strong> e poi <strong>Barcode</strong>.</li><li>Usa <strong>Visualizza brani</strong> per leggere la tracklist, poi <strong>Vai a traduci e riassumi</strong>.</li><li><strong>Salva</strong> e <strong>Accedi con Microsoft</strong> restano bloccati fino alla fase successiva.</li></ul>
  <div className="compare-diffs" aria-label="Gestione dischi salvati">
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.75rem", flexWrap: "wrap", marginBottom: "0.55rem" }}>
      <h3 className="compare-diffs-title" style={{ margin: 0 }}>I tuoi dischi salvati ({collectionItems.length})</h3>
      <div role="group" aria-label="Filtra dischi salvati" style={{ display: "inline-flex", gap: "0.4rem", flexWrap: "wrap" }}>
        {(["all", "collection", "wishlist"] as const).map((mode) => {
          const active = collectionFilter === mode;
          const label = mode === "all" ? "Tutti" : mode === "collection" ? "Raccolta" : "Wishlist";
          return (
            <button
              key={mode}
              type="button"
              className="btn-secondary"
              aria-pressed={active}
              onClick={() => setCollectionFilter(mode)}
              style={active ? { borderColor: "#38bdf8", boxShadow: "0 0 0 1px #38bdf8" } : undefined}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
    {collectionItems.length === 0 ? (
      <p className="compare-no-diff">Nessun disco salvato in raccolta o wishlist.</p>
    ) : (
      <ul className="compare-diff-list">
        {collectionItems.map((it) => (
          <li key={it.id} className="compare-diff-item">
            <div>
              <span className="compare-diff-label">{it.title}</span>{" "}
              <span className="compare-diff-values">
                — {it.artist} ({it.listType === "wishlist" ? "Wishlist" : "Raccolta"})
              </span>
            </div>
            <button
              type="button"
              className="btn-secondary"
              aria-label={`Rimuovi ${it.title} da ${it.listType === "wishlist" ? "wishlist" : "raccolta"}`}
              onClick={() => void handleRemoveCollectionItem(it)}
            >
              Rimuovi
            </button>
          </li>
        ))}
      </ul>
    )}
  </div>

</section>}
      </main>
    </div>
  );
}
