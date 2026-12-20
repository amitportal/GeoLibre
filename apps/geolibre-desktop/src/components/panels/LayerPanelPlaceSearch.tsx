import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  type GeocodeMatch,
  type ParsedSpatialCode,
  geocodeForward,
  getGeocoderConfig,
  inheritsGeocoderDefaults,
  isShortMapLink,
  normalizeIndianPin,
  parseDirectionalOffset,
  destinationPoint,
  geocoderMinIntervalMs,
  parseSpatialCodeOrCoords,
  resolveGeocoderConfig,
  useAppStore,
  useLayersWhen,
} from "@geolibre/core";
import { focusSearchResult, searchBounds, type MapEngine } from "@geolibre/map";
import { Input } from "@geolibre/ui";
import {
  Eye,
  EyeOff,
  Grid2x2,
  Hexagon,
  Layers,
  Loader2,
  LocateFixed,
  MapPin,
  Search,
  Table2,
  X,
} from "lucide-react";
import { formatLatLon, parseLatLon } from "../../lib/coordinates";
import { type H3CellMatch, parseH3Cell } from "../../lib/h3-search";
import {
  type FeatureSearchGroup,
  type FeatureSearchMatch,
  holdsOwnedSelection,
  MIN_FEATURE_QUERY_LENGTH,
  type OwnedSelection,
  searchLayerFeatures,
} from "../../lib/feature-search";
import { type LayerSearchMatch, searchProjectLayers } from "../../lib/layer-search";

interface LayerPanelPlaceSearchProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

/** Fast-UI minimum debounce before firing a forward-geocode while typing. */
const DEBOUNCE_MS = 500;
/**
 * Debounce for the local attribute and layer-catalog scans. Much shorter than
 * the geocoder's, because the work is local and capped: data and layer results
 * land while the network call is still in flight.
 */
const FEATURE_DEBOUNCE_MS = 120;
/** Cap the result list so the dropdown stays compact at the panel foot. */
const MAX_RESULTS = 6;
/**
 * Don't forward-geocode until the query is at least this many characters. The
 * local scan has its own minimum, `MIN_FEATURE_QUERY_LENGTH`, which
 * `searchLayerFeatures` enforces itself.
 */
const MIN_QUERY_LENGTH = 2;

type SearchStatus = "idle" | "loading" | "error" | "empty";

/**
 * One selectable row of the dropdown. Layer rows, feature rows, and place/code
 * rows share one flat list so keyboard arrow navigation walks the whole menu
 * while each section renders under its own visual group header.
 */
type SearchRow =
  | { kind: "layer"; match: LayerSearchMatch }
  | { kind: "feature"; match: FeatureSearchMatch }
  | { kind: "place"; match: GeocodeMatch }
  | { kind: "coordinate"; match: GeocodeMatch }
  | { kind: "h3"; match: GeocodeMatch; cell: H3CellMatch }
  | { kind: "spatial-code"; match: GeocodeMatch; parsed: ParsedSpatialCode };

/**
 * A compact omnibox pinned to the bottom of the Layers panel. Searches:
 *
 * - **Project layers & catalog.** Fuzzy-matches layer names, group names,
 *   metadata descriptions, and field names (`layer-search.ts`); selecting a
 *   layer turns it visible and zooms to it.
 * - **Loaded vector features.** Fuzzy/phonetic + exact matching over visible
 *   vector attributes (`feature-search.ts`).
 * - **Spatial codes & coordinates.** Offline instant resolution for lat/lon
 *   (DD/DMS/DDM), H3 cells, full & viewport-relative short Open Location Codes
 *   (Plus Codes), India Post DIGIPIN (L1–L10), and `CS-*` entity handles.
 * - **Places / Gazetteer.** Forward-geocodes via the configured provider
 *   (including `"corestack"` `/api/v2/search/`), passing current map center as
 *   `bias_lat` / `bias_lon`.
 */
export function LayerPanelPlaceSearch({
  mapControllerRef,
}: LayerPanelPlaceSearchProps): ReactElement {
  const { t } = useTranslation();
  // Per-instance id so multiple mounts never collide on the aria-controls link.
  const resultsId = `${useId()}-results`;
  const geocodingPrefs = useAppStore((s) => s.preferences.geocoding);
  const layerGroups = useAppStore((s) => s.layerGroups);
  const [query, setQuery] = useState("");
  // The layers are only scanned for a query long enough to search features/layers,
  // so subscribe to them only then; an empty box ignores layer edits entirely.
  const layers = useLayersWhen(query.trim().length >= MIN_FEATURE_QUERY_LENGTH);
  const [layerMatches, setLayerMatches] = useState<LayerSearchMatch[]>([]);
  const [placeRows, setPlaceRows] = useState<SearchRow[]>([]);
  const [featureGroups, setFeatureGroups] = useState<FeatureSearchGroup[]>([]);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [searchScope, setSearchScope] = useState<"auto" | "view" | "nearby">("auto");
  const abortRef = useRef<AbortController | null>(null);
  const searchDisposeRef = useRef<(() => void) | null>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openRef = useRef(false);
  const settledQuery = useRef<string | null>(null);
  const ownedSelection = useRef<OwnedSelection | null>(null);

  const mapLocalOnly = useAppStore((s) => s.preferences.map.localOnly);
  const [runtimeVersion, setRuntimeVersion] = useState(0);
  useEffect(() => {
    const refresh = () => setRuntimeVersion((version) => version + 1);
    window.addEventListener("geolibre:runtime-env-change", refresh);
    return () => window.removeEventListener("geolibre:runtime-env-change", refresh);
  }, []);
  const config = useMemo(() => {
    const defaults = getGeocoderConfig();
    const prefs = geocodingPrefs;
    const inherit = inheritsGeocoderDefaults(prefs);
    const providerId = inherit ? defaults.providerId : prefs.providerId;
    const runtime = providerId === defaults.providerId ? defaults : undefined;
    const resolved = resolveGeocoderConfig({
      ...prefs,
      providerId,
      baseUrl: prefs.baseUrl || runtime?.baseUrl,
      forwardEndpoint:
        prefs.forwardEndpoint || (prefs.baseUrl ? undefined : runtime?.forwardEndpoint),
      reverseEndpoint: prefs.reverseEndpoint || runtime?.reverseEndpoint,
      email: prefs.email || runtime?.email,
    });
    return {
      ...resolved,
      localOnly: mapLocalOnly || prefs.localOnly || defaults.localOnly,
      apiKey: resolved.apiKey || runtime?.apiKey,
    };
  }, [geocodingPrefs, mapLocalOnly, runtimeVersion]);
  const debounceMs = useMemo(() => {
    const endpoint = config.forwardEndpoint;
    return Math.max(DEBOUNCE_MS, geocoderMinIntervalMs(endpoint));
  }, [config]);

  const clearSearchResult = useCallback(() => {
    searchDisposeRef.current?.();
    searchDisposeRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      clearSearchResult();
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    };
  }, [clearSearchResult]);

  const currentMapViewport = useCallback((): {
    center?: [number, number];
    zoom?: number;
    bbox?: [number, number, number, number];
  } => {
    const normalize = (view: {
      center?: unknown;
      zoom?: unknown;
      bbox?: unknown;
    } | null | undefined) => {
      if (!view) return {};
      const center =
        Array.isArray(view.center) &&
        view.center.length >= 2 &&
        Number.isFinite(view.center[0]) &&
        Number.isFinite(view.center[1])
          ? ([Number(view.center[0]), Number(view.center[1])] as [number, number])
          : undefined;
      const zoom =
        typeof view.zoom === "number" && Number.isFinite(view.zoom) ? view.zoom : undefined;
      const bbox =
        Array.isArray(view.bbox) &&
        view.bbox.length === 4 &&
        view.bbox.every((v) => typeof v === "number" && Number.isFinite(v)) &&
        view.bbox[0] <= view.bbox[2] &&
        view.bbox[1] <= view.bbox[3]
          ? ([view.bbox[0], view.bbox[1], view.bbox[2], view.bbox[3]] as [
              number,
              number,
              number,
              number,
            ])
          : undefined;
      return { center, zoom, bbox };
    };
    try {
      const live = normalize(mapControllerRef.current?.readView());
      const store = normalize(useAppStore.getState().mapView);
      return {
        center: live.center ?? store.center,
        zoom: live.zoom ?? store.zoom,
        bbox: live.bbox ?? store.bbox,
      };
    } catch {
      return normalize(useAppStore.getState().mapView);
    }
  }, [mapControllerRef]);

  const currentMapCenter = useCallback(
    (): [number, number] | undefined => currentMapViewport().center,
    [currentMapViewport],
  );

  const runSearch = useCallback(
    async (text: string, scopeOverride?: "auto" | "view" | "nearby") => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("loading");
      setOpen(true);
      try {
        const offset = parseDirectionalOffset(text);
        const target = offset?.target ?? text;
        const vp = currentMapViewport();
        const activeScope = scopeOverride ?? searchScope;
        const matches = await geocodeForward(normalizeIndianPin(target) ?? target, {
          signal: controller.signal,
          config,
          limit: MAX_RESULTS,
          biasLat: vp.center?.[1],
          biasLon: vp.center?.[0],
          zoom: vp.zoom,
          viewBbox: vp.bbox,
          searchScope: activeScope,
          softScope: true,
        });
        if (controller.signal.aborted) return;
        setPlaceRows(
          matches.map((match) => ({
            kind: "place",
            match: offset
              ? {
                  ...destinationPoint(match, offset),
                  displayName:
                    text.slice(0, text.length - offset.target.length) + match.displayName,
                  score: match.score,
                }
              : match,
          })),
        );
        setStatus(matches.length ? "idle" : "empty");
      } catch {
        if (controller.signal.aborted) return;
        setPlaceRows([]);
        setStatus("error");
      }
    },
    [currentMapViewport, config, searchScope],
  );

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    if (settledQuery.current !== null) return;
    if (!openRef.current && document.activeElement !== inputRef.current) return;
    const trimmed = query.trim();
    if (trimmed.length < MIN_FEATURE_QUERY_LENGTH) {
      setLayerMatches([]);
      setFeatureGroups([]);
      setActiveIndex(-1);
      return;
    }
    const handle = setTimeout(() => {
      if (settledQuery.current !== null) return;
      const matchedLayers = searchProjectLayers(layers, layerGroups, trimmed, {
        limit: MAX_RESULTS,
      });
      const vp = currentMapViewport();
      const groups = searchLayerFeatures(layers, trimmed, {
        groups: layerGroups,
        viewBbox: vp.bbox,
        restrictToView: searchScope === "view",
      });
      setLayerMatches(matchedLayers);
      setFeatureGroups(groups);
      setActiveIndex(-1);
      if (
        (matchedLayers.length > 0 || groups.length > 0) &&
        document.activeElement === inputRef.current
      ) {
        setOpen(true);
      }
    }, FEATURE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [query, layers, layerGroups, currentMapViewport, searchScope]);

  useEffect(() => {
    if (settledQuery.current !== null) return;
    const trimmed = query.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) {
      abortRef.current?.abort();
      setPlaceRows([]);
      setActiveIndex(-1);
      setStatus("idle");
      setOpen(false);
      return;
    }
    setActiveIndex(-1);
    // H3 short-circuit
    const cell = parseH3Cell(trimmed);
    if (cell) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "h3",
          cell,
          match: { lat: cell.lat, lon: cell.lon, displayName: cell.cell, score: null },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }
    // Coordinate short-circuit (DD, DMS, DDM)
    const coord = parseLatLon(trimmed);
    if (coord) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "coordinate",
          match: { lat: coord.lat, lon: coord.lon, displayName: formatLatLon(coord), score: null },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }
    // Spatial code short-circuit (full OLC, viewport-relative short OLC, DIGIPIN, CS-* handles)
    const center = currentMapCenter();
    const spatialCode = parseSpatialCodeOrCoords(trimmed, {
      referenceLon: center?.[0],
      referenceLat: center?.[1],
    });
    if (spatialCode) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "spatial-code",
          parsed: spatialCode,
          match: {
            lat: spatialCode.lat,
            lon: spatialCode.lon,
            displayName: spatialCode.label,
            score: null,
            bbox: spatialCode.bbox,
          },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }

    abortRef.current?.abort();
    setPlaceRows([]);
    if (isShortMapLink(trimmed) || config.providerId === "none") {
      setStatus(isShortMapLink(trimmed) ? "error" : "idle");
      setOpen(true);
      return;
    }
    setStatus("loading");
    const handle = setTimeout(() => {
      if (settledQuery.current !== null) return;
      void runSearch(trimmed);
    }, debounceMs);
    return () => clearTimeout(handle);
  }, [currentMapCenter, query, debounceMs, runSearch, config]);

  const showPlaceRows = status === "idle" && placeRows.length > 0;
  const hasLocalMatches = layerMatches.length > 0 || featureGroups.length > 0;
  const showPlaceHeading = hasLocalMatches && (showPlaceRows || status !== "idle");

  const rows = useMemo<SearchRow[]>(
    () => [
      ...layerMatches.map((match): SearchRow => ({ kind: "layer", match })),
      ...featureGroups.flatMap((group) =>
        group.matches.map((match): SearchRow => ({ kind: "feature", match })),
      ),
      ...(showPlaceRows ? placeRows : []),
    ],
    [layerMatches, featureGroups, placeRows, showPlaceRows],
  );

  const settle = useCallback((label: string) => {
    abortRef.current?.abort();
    settledQuery.current = label;
    setQuery(label);
    setLayerMatches([]);
    setPlaceRows([]);
    setFeatureGroups([]);
    setActiveIndex(-1);
    setStatus("idle");
    setOpen(false);
  }, []);

  const handleSelect = useCallback(
    (row: SearchRow) => {
      const engine = mapControllerRef.current;
      clearSearchResult();

      if (row.kind === "layer") {
        const store = useAppStore.getState();
        const liveLayer = store.layers.find((item) => item.id === row.match.layer.id);
        if (liveLayer) {
          if (!liveLayer.visible) {
            store.setLayerVisibility(liveLayer.id, true);
          }
          store.selectLayer(liveLayer.id);
          engine?.fitLayer(liveLayer);
        }
        settle(row.match.layer.name);
        return;
      }

      if (row.kind !== "feature") {
        const store = useAppStore.getState();
        if (holdsOwnedSelection(ownedSelection.current, store)) store.selectFeature(null);
        ownedSelection.current = null;
      }

      if (row.kind === "feature") {
        const store = useAppStore.getState();
        const layer = store.layers.find((item) => item.id === row.match.layerId);
        if (layer) {
          store.selectLayer(row.match.layerId);
          store.selectFeature(row.match.featureId);
          ownedSelection.current = {
            layerId: row.match.layerId,
            featureId: row.match.featureId,
          };
          mapControllerRef.current?.highlightFeature(layer, row.match.featureId, { fit: true });
        }
        settle(row.match.value);
        return;
      }

      if (engine) {
        if (row.kind === "h3") {
          searchDisposeRef.current = engine.showSearchResult({
            type: "Polygon",
            coordinates: [row.cell.boundary],
          });
          const longitudes = row.cell.boundary.map((p) => p[0]);
          const latitudes = row.cell.boundary.map((p) => p[1]);
          engine.fitBounds([
            Math.min(...longitudes),
            Math.min(...latitudes),
            Math.max(...longitudes),
            Math.max(...latitudes),
          ]);
        } else {
          const { lon, lat, bbox, polygon } = row.match;
          searchDisposeRef.current = focusSearchResult(
            engine,
            [lon, lat],
            searchBounds(bbox),
            row.kind === "spatial-code" ? row.parsed.polygon : polygon,
            undefined,
            row.kind === "spatial-code" ? 14 : 12,
          );
        }
      }
      settle(row.match.displayName);
    },
    [clearSearchResult, mapControllerRef, settle],
  );

  const handleToggleLayerVisibility = useCallback(
    (match: LayerSearchMatch) => {
      const store = useAppStore.getState();
      const liveLayer = store.layers.find((item) => item.id === match.layer.id);
      if (!liveLayer) return;
      const nextVisible = !liveLayer.visible;
      store.setLayerVisibility(liveLayer.id, nextVisible);
      if (nextVisible) {
        store.selectLayer(liveLayer.id);
        mapControllerRef.current?.fitLayer(liveLayer);
      }
    },
    [mapControllerRef],
  );

  const handleClear = useCallback(() => {
    abortRef.current?.abort();
    clearSearchResult();
    const store = useAppStore.getState();
    if (holdsOwnedSelection(ownedSelection.current, store)) store.selectFeature(null);
    ownedSelection.current = null;
    settledQuery.current = null;
    setQuery("");
    setLayerMatches([]);
    setPlaceRows([]);
    setFeatureGroups([]);
    setActiveIndex(-1);
    setStatus("idle");
    setOpen(false);
  }, [clearSearchResult]);

  const hasRows = rows.length > 0;

  const renderRow = (row: SearchRow, index: number): ReactElement => {
    if (row.kind === "layer") {
      const { layer, groupName } = row.match;
      return (
        <div
          key={`layer-${layer.id}-${index}`}
          role="option"
          aria-selected={index === activeIndex}
          id={`${resultsId}-option-${index}`}
          className={`flex w-full items-center gap-1 px-2 py-1 text-xs hover:bg-muted ${
            index === activeIndex ? "bg-muted" : ""
          }`}
          onMouseEnter={() => setActiveIndex(index)}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-start gap-2 rounded px-1 py-0.5 text-start"
            onMouseDown={(event) => {
              event.preventDefault();
              handleSelect(row);
            }}
          >
            <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 block">{layer.name}</span>
              {groupName ? (
                <span className="block truncate text-[10px] text-muted-foreground">
                  {groupName}
                </span>
              ) : null}
            </span>
          </button>
          <button
            type="button"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
            aria-label={layer.visible ? t("layers.hideLayer") : t("layers.showLayer")}
            title={layer.visible ? t("layers.hideLayer") : t("layers.showLayer")}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              handleToggleLayerVisibility(row.match);
            }}
          >
            {layer.visible ? (
              <Eye className="h-3.5 w-3.5 text-primary" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      );
    }

    return (
      <button
        key={`${row.kind}-${index}`}
        type="button"
        role="option"
        aria-selected={index === activeIndex}
        id={`${resultsId}-option-${index}`}
        className={`flex w-full items-start gap-2 px-3 py-1.5 text-start text-xs hover:bg-muted ${
          index === activeIndex ? "bg-muted" : ""
        }`}
        onMouseDown={(event) => {
          event.preventDefault();
          handleSelect(row);
        }}
        onMouseEnter={() => setActiveIndex(index)}
      >
        {row.kind === "feature" ? (
          <Table2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : row.kind === "h3" ? (
          <Hexagon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : row.kind === "spatial-code" ? (
          <Grid2x2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : row.kind === "coordinate" ? (
          <LocateFixed className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        {row.kind === "feature" ? (
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-1">
              <span className="line-clamp-2 block">{row.match.value}</span>
              {row.match.inView ? (
                <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">
                  In view
                </span>
              ) : null}
            </span>
            <span className="block truncate text-[10px] text-muted-foreground">
              {row.match.field}
            </span>
          </span>
        ) : row.kind === "place" &&
          (row.match.entityType ||
            row.match.inView ||
            row.match.locationCodes?.digipin ||
            row.match.locationCodes?.olc) ? (
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-1">
              <span className="line-clamp-2 block">{row.match.displayName}</span>
              {row.match.inView ? (
                <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">
                  In view
                </span>
              ) : null}
            </span>
            <span className="block truncate text-[10px] text-muted-foreground">
              {[
                row.match.entityType,
                row.match.locationCodes?.digipin,
                row.match.locationCodes?.olc,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        ) : (
          <span className="line-clamp-2">
            {row.kind === "h3"
              ? t("layers.searchPlacesGoToH3Cell", {
                  cell: row.cell.cell,
                  resolution: row.cell.resolution,
                })
              : row.kind === "spatial-code"
              ? t("layers.searchPlacesGoToSpatialCode", {
                  label: row.parsed.label,
                })
              : row.kind === "coordinate"
              ? t("layers.searchPlacesGoToCoordinate", {
                  coordinate: row.match.displayName,
                })
              : row.match.displayName}
          </span>
        )}
      </button>
    );
  };

  const featureOffset = layerMatches.length;
  const groupOffsets = featureGroups.reduce<number[]>((offsets, _group, index) => {
    offsets.push(
      index === 0 ? featureOffset : offsets[index - 1] + featureGroups[index - 1].matches.length,
    );
    return offsets;
  }, []);
  const placeOffset = rows.length - placeRows.length;

  return (
    <div className="relative p-2">
      {open ? (
        <div className="absolute bottom-full left-2 right-2 z-20 mb-1 overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md">
          {config.providerId === "corestack" || featureGroups.length > 0 ? (
            <div className="flex items-center justify-between gap-1 border-b bg-muted/40 px-2.5 py-1">
              <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                Scope
              </span>
              <div className="flex items-center gap-1">
                {(
                  [
                    { id: "auto", label: "Auto" },
                    { id: "view", label: "In View" },
                    { id: "nearby", label: "Nearby" },
                  ] as const
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={searchScope === pill.id}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      setSearchScope(pill.id);
                    }}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                      searchScope === pill.id
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          <div
            id={resultsId}
            role="listbox"
            aria-label={t("layers.searchPlaces")}
            className="max-h-60 overflow-auto"
          >
            {layerMatches.length > 0 ? (
              <div role="group" aria-label={t("layers.searchLayersGroup")}>
                <div className="border-b bg-muted/50 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("layers.searchLayersGroup")}
                </div>
                <div className="py-1">
                  {layerMatches.map((match, offset) => renderRow({ kind: "layer", match }, offset))}
                </div>
              </div>
            ) : null}
            {featureGroups.map((group, groupIndex) => (
              <div key={group.layerId} role="group" aria-label={group.layerName}>
                <div className="flex items-baseline gap-1 border-b border-t bg-muted/50 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  <span className="truncate">{group.layerName}</span>
                  {group.truncated ? (
                    <span className="shrink-0 normal-case tracking-normal opacity-80">
                      {t("layers.searchFeaturesPartial")}
                    </span>
                  ) : null}
                </div>
                <div className="py-1">
                  {group.matches.map((match, offset) =>
                    renderRow({ kind: "feature", match }, groupOffsets[groupIndex] + offset),
                  )}
                </div>
              </div>
            ))}
            {showPlaceHeading ? (
              <div className="border-b border-t bg-muted/50 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("layers.searchPlacesGroup")}
              </div>
            ) : null}
            {status === "loading" ? (
              <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("layers.searchPlacesSearching")}
              </div>
            ) : status === "error" ? (
              <div className="px-3 py-2 text-xs text-destructive">
                {isShortMapLink(query)
                  ? "Short Google Maps link. Paste the full map URL or coordinates."
                  : t("layers.searchPlacesError")}
              </div>
            ) : status === "empty" ? (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                {t("layers.searchPlacesNoResults")}
              </div>
            ) : showPlaceRows ? (
              <div className="py-1">
                {placeRows.map((row, offset) => renderRow(row, placeOffset + offset))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="relative">
        <Search className="pointer-events-none absolute start-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={hasRows ? resultsId : undefined}
          aria-activedescendant={
            hasRows && activeIndex >= 0 ? `${resultsId}-option-${activeIndex}` : undefined
          }
          value={query}
          placeholder={t("layers.searchPlacesPlaceholder")}
          aria-label={t("layers.searchPlaces")}
          className="h-8 ps-7 pe-7 text-xs"
          onChange={(event) => {
            settledQuery.current = null;
            setQuery(event.target.value);
          }}
          onFocus={() => {
            if (hasRows || status !== "idle") setOpen(true);
          }}
          onBlur={() => {
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            blurTimerRef.current = setTimeout(() => setOpen(false), 150);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && hasRows) {
              event.preventDefault();
              setOpen(true);
              setActiveIndex((i) => Math.min(i + 1, rows.length - 1));
            } else if (event.key === "ArrowUp" && hasRows) {
              event.preventDefault();
              setActiveIndex((i) => Math.max(i - 1, 0));
            } else if (event.key === "Enter" && hasRows) {
              event.preventDefault();
              const row = rows[activeIndex >= 0 ? activeIndex : 0];
              if (row) handleSelect(row);
            } else if (event.key === "Escape") {
              handleClear();
            }
          }}
        />
        {query ? (
          <button
            type="button"
            className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t("layers.searchPlacesClear")}
            title={t("layers.searchPlacesClear")}
            onClick={handleClear}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
