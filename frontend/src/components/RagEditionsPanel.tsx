import React, { useEffect, useId, useRef, useState } from "react";

export interface RagTargetAlbum {
  id?: string;
  title?: string;
  artist?: string;
  year?: number | string;
  barcode?: string;
  label?: string;
}

interface RagPanelProps {
  endpointUrl: string;
  target: RagTargetAlbum | null;
  onClose: () => void;
}

interface EditionItem {
  id: string;
  title: string;
  country?: string;
  date?: string;
  label?: string;
  barcode?: string;
  format?: string;
  isCurrent: boolean;
}

async function fetchJsonTimeout(url: string, init: RequestInit = {}, ms = 4500): Promise<any> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function cleanQueryPart(value?: string): string {
  if (!value) return "";
  return value
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/[-–—/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function loadEditionsFast(target: RagTargetAlbum, endpointUrl: string): Promise<{
  items: EditionItem[];
  totalGroups: number;
  summary: string;
}> {
  const cleanTitle = cleanQueryPart(target.title);
  const cleanArtist = cleanQueryPart(target.artist);
  const q = encodeURIComponent([cleanArtist, cleanTitle].filter(Boolean).join(" "));

  const [rgData, relData, ragData] = await Promise.all([
    q
      ? fetchJsonTimeout(
          `https://musicbrainz.org/ws/2/release-group?query=${q}&fmt=json&limit=3`,
          { headers: { Accept: "application/json" } },
          4000
        )
      : Promise.resolve(null),
    q
      ? fetchJsonTimeout(
          `https://musicbrainz.org/ws/2/release?query=${q}&fmt=json&limit=10`,
          { headers: { Accept: "application/json" } },
          4500
        )
      : Promise.resolve(null),
    fetchJsonTimeout(
      endpointUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `Edizioni di ${[target.artist, target.title].filter(Boolean).join(" - ")}`,
          indexName: "discorbit-editions-rag",
          top: 3,
        }),
      },
      3000
    ),
  ]);

  const totalGroups = Number(rgData?.count || 0);
  const releases = Array.isArray(relData?.releases) ? relData.releases : [];

  const targetBarcode = (target.barcode || "").replace(/\s+/g, "");
  const targetYear = target.year ? String(target.year) : "";
  const targetLabel = (target.label || "").toLowerCase().trim();

  const items: EditionItem[] = releases.map((rel: any) => {
    const firstLabel = Array.isArray(rel?.["label-info"]) ? rel["label-info"][0] : null;
    const labelName = firstLabel?.label?.name ? String(firstLabel.label.name) : "";
    const dateStr = rel?.date ? String(rel.date) : "";
    const countryStr = rel?.country ? String(rel.country) : "";
    const barcodeStr = rel?.barcode ? String(rel.barcode) : "";
    const media = Array.isArray(rel?.media) ? rel.media : [];
    const formatStr = media[0]?.format ? String(media[0].format) : "";

    const barcodeMatch = Boolean(targetBarcode && barcodeStr && barcodeStr === targetBarcode);
    const labelMatch = Boolean(targetLabel && labelName && labelName.toLowerCase().includes(targetLabel));
    const yearMatch = Boolean(targetYear && dateStr.startsWith(targetYear));

    return {
      id: String(rel.id),
      title: String(rel.title || target.title || "Edizione"),
      country: countryStr || undefined,
      date: dateStr || undefined,
      label: labelName || undefined,
      barcode: barcodeStr || undefined,
      format: formatStr || undefined,
      isCurrent: barcodeMatch || (labelMatch && yearMatch),
    };
  });

  // Ordina mettendo prima l'eventuale edizione corrispondente alla scheda
  items.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));

  const current = items.find((x) => x.isCurrent);
  const others = items.filter((x) => !x.isCurrent);

  let summary: string;
  if (items.length === 0) {
    const ragAnswer = ragData?.answer ? String(ragData.answer).trim() : "";
    summary =
      ragAnswer && !ragAnswer.toLowerCase().includes("non sono disponibili")
        ? ragAnswer
        : "Nessuna edizione trovata al momento per questo titolo (né in archivio né nel catalogo esterno).";
  } else {
    const currentText = current
      ? `Questa scheda corrisponde a: ${current.title}${current.date ? ` (${current.date})` : ""}${current.country ? ` · ${current.country}` : ""}${current.label ? ` · ${current.label}` : ""}.`
      : `Edizione della scheda non confermata tra i risultati${targetYear ? ` (anno ${targetYear})` : ""}.`;

    const countries = Array.from(new Set(items.map((x) => x.country).filter(Boolean)));
    const diffText =
      others.length > 0
        ? `Altre varianti trovate: ${others.length}${totalGroups > 0 ? ` (gruppi: ${totalGroups})` : ""}${countries.length ? ` · aree/paesi: ${countries.slice(0, 4).join(", ")}` : ""}.`
        : "Non risultano varianti aggiuntive elencate.";

    summary = `${currentText} ${diffText}`;
  }

  const compareUrl = endpointUrl.includes("/env-b/rag-query")
    ? endpointUrl.replace("/env-b/rag-query", "/env-b/editions-compare")
    : `${endpointUrl.replace(/\/+$/, "")}/env-b/editions-compare`;

  try {
    const cmp = await fetchJsonTimeout(
      compareUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: {
            artist: target.artist,
            title: target.title,
            year: target.year,
            label: target.label,
            barcode: target.barcode,
          },
          candidates: items.slice(0, 8),
        }),
      },
      3500
    );
    if (cmp && typeof cmp.summary === "string" && cmp.summary.trim()) {
      summary = cmp.summary.trim();
    }
  } catch {
    // Mantiene il riepilogo locale/RAG in caso di timeout o errore di rete
  }

  return { items, totalGroups, summary };
}

export const RagEditionsPanel: React.FC<RagPanelProps> = ({
  endpointUrl,
  target,
  onClose,
}) => {
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState("");
  const [items, setItems] = useState<EditionItem[]>([]);

  const runComparison = async (currentTarget: RagTargetAlbum) => {
    setLoading(true);
    setSummary("");
    setItems([]);
    try {
      const res = await loadEditionsFast(currentTarget, endpointUrl);
      setSummary(res.summary);
      setItems(res.items);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!target) return;
    void runComparison(target);
    closeBtnRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.id, target?.title, target?.artist, target?.barcode]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, onClose]);

  if (!target) return null;

  const selectedMeta = [
    target.label ? `Etichetta: ${target.label}` : "",
    target.year ? `Anno: ${target.year}` : "",
    target.barcode ? `Barcode: ${target.barcode}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        background: "rgba(5, 10, 22, 0.68)",
        backdropFilter: "blur(3px)",
        display: "flex",
        justifyContent: "flex-end",
      }}
    >
      <section
        aria-label="Confronto edizioni"
        style={{
          width: "min(540px, 100vw)",
          height: "100%",
          overflowY: "auto",
          background: "var(--surface, #0f172a)",
          color: "var(--text, #e2e8f0)",
          borderLeft: "1px solid var(--border, rgba(148, 163, 184, 0.25))",
          padding: "1.5rem",
          display: "flex",
          flexDirection: "column",
          gap: "1rem",
          fontFamily: "inherit",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "0.75rem",
            borderBottom: "1px solid var(--border, rgba(148, 163, 184, 0.2))",
            paddingBottom: "0.85rem",
          }}
        >
          <div>
            <p
              style={{
                margin: 0,
                fontSize: "0.78rem",
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                opacity: 0.75,
              }}
            >
              Confronto edizioni
            </p>
            <h2 id={titleId} style={{ margin: "0.2rem 0 0", fontSize: "1.2rem" }}>
              {[target.artist, target.title].filter(Boolean).join(" — ") || "Disco"}
            </h2>
          </div>

          <div style={{ display: "flex", gap: "0.4rem" }}>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void runComparison(target)}
              disabled={loading}
            >
              {loading ? "..." : "Aggiorna"}
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="btn-secondary"
              onClick={onClose}
              aria-label="Chiudi confronto edizioni"
            >
              Chiudi
            </button>
          </div>
        </div>

        <div
          style={{
            padding: "0.8rem 1rem",
            borderRadius: "12px",
            border: "1px solid var(--border, rgba(148, 163, 184, 0.25))",
            background: "var(--surface-2, rgba(30, 41, 59, 0.55))",
            fontSize: "0.9rem",
          }}
        >
          <strong>Scheda attuale:</strong> {selectedMeta || "Anno/etichetta/barcode non indicati"}
        </div>

        {loading && (
          <div role="status" aria-live="polite" style={{ fontSize: "0.9rem", opacity: 0.85 }}>
            Confronto edizioni in corso...
          </div>
        )}

        {!loading && summary && (
          <div
            style={{
              padding: "0.9rem 1rem",
              borderRadius: "12px",
              background: "var(--surface-2, rgba(30, 41, 59, 0.7))",
              lineHeight: 1.5,
              fontSize: "0.92rem",
            }}
          >
            {summary}
          </div>
        )}

        {!loading && items.length > 0 && (
          <ul
            style={{
              listStyle: "none",
              padding: 0,
              margin: 0,
              display: "flex",
              flexDirection: "column",
              gap: "0.5rem",
            }}
          >
            {items.map((ed) => {
              const details = [
                ed.format,
                ed.country,
                ed.date,
                ed.label,
                ed.barcode ? `EAN ${ed.barcode}` : "",
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <li
                  key={ed.id}
                  style={{
                    padding: "0.7rem 0.9rem",
                    borderRadius: "10px",
                    border: ed.isCurrent
                      ? "1px solid rgba(56, 189, 248, 0.75)"
                      : "1px solid var(--border, rgba(148, 163, 184, 0.22))",
                    background: ed.isCurrent
                      ? "rgba(14, 165, 233, 0.12)"
                      : "var(--surface-2, rgba(15, 23, 42, 0.45))",
                    fontSize: "0.89rem",
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    {ed.title}
                    {ed.isCurrent ? " · Questa edizione" : ""}
                  </div>
                  <div style={{ fontSize: "0.82rem", opacity: 0.8, marginTop: "0.2rem" }}>
                    {details || "Dettagli non disponibili"}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
};
