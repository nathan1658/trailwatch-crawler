/* TrailWatch Field Atlas — Interactive Open-Source Map & Analytics */

const DISTRICTS = {
  HKI: { name: "Hong Kong Island", color: "#1f5c43" },
  KLN: { name: "Kowloon & Central NT", color: "#c84b28" },
  SKT: { name: "Sai Kung & TKO", color: "#1b7a8a" },
  LTI: { name: "Lantau Island", color: "#b67c2e" },
  NTE: { name: "New Territories East", color: "#6a4c93" },
  NTW: { name: "New Territories West", color: "#3b6fd4" },
  OLI: { name: "Outlying Islands", color: "#2d8a68" },
  OUT: { name: "Outside HK / Other", color: "#7a766d" },
};

const YEAR_COLORS = {
  "2026": "#c84b28",
  "2025": "#1f5c43",
  "2024": "#1b7a8a",
  "2023": "#b67c2e",
  "2022": "#6a4c93",
};

const BASEMAPS = {
  opentopo: {
    url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap, SRTM | &copy; OpenTopoMap (CC-BY-SA)",
    maxZoom: 17,
    darkFilter: false,
  },
  osm: {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
    darkFilter: false,
  },
  osm_dark: {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
    darkFilter: true,
  },
  cyclosm: {
    url: "https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap &copy; CyclOSM",
    maxZoom: 20,
    darkFilter: false,
  },
  osm_hot: {
    url: "https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap &copy; HOT",
    maxZoom: 19,
    darkFilter: false,
  },
  esri_topo: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri",
    maxZoom: 19,
    darkFilter: false,
  },
  satellite: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri &mdash; Esri, Maxar, Earthstar Geographics",
    maxZoom: 19,
    darkFilter: false,
  },
};

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const state = {
  records: [],
  filtered: [],
  selectedId: null,
  hoveredId: null,
  selectedDetail: null,
  detailCache: new Map(),
  analyticsMetric: "distance",
  calendarYear: "2026",
  theme: "light",
  basemap: "opentopo",
  colorBy: "year",
  trailsOverlay: false,
  densityMode: false,
  showTrailheads: false,
  showSpeedOverlay: false,
  replayPlaying: false,
  replayIndex: 0,
  replayTimer: null,
  filters: {
    search: "",
    year: "",
    month: "",
    district: "",
    minDist: "",
    maxDist: "",
    minAscent: "",
    minDiff: "",
    visibility: "",
    inViewport: false,
    sort: "newest",
  },
};

let map;
let canvasRenderer;
let baseTileLayer;
let trailsTileLayer;
let tracksLayerGroup;
let trailheadsLayerGroup;
let activeLayerGroup;
let polylinesById = new Map();
let replayMarker = null;
let hoverPointMarker = null;
let chartMeta = null;

function decodePolyline(encoded) {
  const pts = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let b;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    pts.push([lat / 1e5, lng / 1e5]);
  }
  return pts;
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

function formatDate(iso) {
  if (!iso) return "";
  return iso.slice(0, 10);
}

function showToast(msg, ms = 3200) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function getRecordColor(r) {
  if (state.densityMode) return "#d94f26";
  switch (state.colorBy) {
    case "year":
      return YEAR_COLORS[r.year] || "#4e7c6b";
    case "district":
      return (DISTRICTS[r.startDistrict] || DISTRICTS.OUT).color;
    case "difficulty": {
      const d = Number(r.difficulty || 0);
      if (d >= 7) return "#a82d24";
      if (d >= 5) return "#c86528";
      if (d >= 3) return "#b6982e";
      return "#2d8a68";
    }
    case "ascent": {
      const a = Number(r.ascent || 0);
      if (a >= 1200) return "#992622";
      if (a >= 800) return "#c84b28";
      if (a >= 400) return "#b67c2e";
      return "#1f5c43";
    }
    default:
      return state.theme === "dark" ? "#57b58c" : "#1f5c43";
  }
}

function renderLegend() {
  const el = document.getElementById("mapLegend");
  if (state.densityMode) {
    el.innerHTML = `<div class="legend-title">Track Overlap Density</div>
      <div class="legend-row"><span class="legend-dot" style="background:#d94f26;opacity:.35"></span>Single pass</div>
      <div class="legend-row"><span class="legend-dot" style="background:#d94f26"></span>Frequently hiked</div>`;
    return;
  }

  let rows = [];
  let title = "Legend";
  if (state.colorBy === "year") {
    title = "Color · Year";
    rows = Object.entries(YEAR_COLORS)
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([y, c]) => [y, c]);
  } else if (state.colorBy === "district") {
    title = "Color · District";
    rows = Object.entries(DISTRICTS).map(([code, d]) => [`${code} · ${d.name}`, d.color]);
  } else if (state.colorBy === "difficulty") {
    title = "Color · Difficulty";
    rows = [
      ["7+ Hard", "#a82d24"],
      ["5–6 Moderate+", "#c86528"],
      ["3–4 Moderate", "#b6982e"],
      ["1–2 Easy", "#2d8a68"],
    ];
  } else if (state.colorBy === "ascent") {
    title = "Color · Ascent";
    rows = [
      ["1200m+", "#992622"],
      ["800–1199m", "#c84b28"],
      ["400–799m", "#b67c2e"],
      ["< 400m", "#1f5c43"],
    ];
  } else {
    title = "Uniform Ink";
    rows = [["All tracks", getRecordColor({})]];
  }

  el.innerHTML =
    `<div class="legend-title">${title}</div>` +
    rows
      .map(
        ([label, color]) =>
          `<div class="legend-row"><span class="legend-dot" style="background:${color}"></span><span>${label}</span></div>`
      )
      .join("");
}

function initMap() {
  map = L.map("map", {
    zoomControl: true,
    preferCanvas: true,
  }).setView([22.33, 114.17], 11);

  canvasRenderer = L.canvas({ padding: 0.5, tolerance: 7 });
  tracksLayerGroup = L.layerGroup().addTo(map);
  trailheadsLayerGroup = L.layerGroup().addTo(map);
  activeLayerGroup = L.layerGroup().addTo(map);
  L.control.scale({ imperial: false, metric: true, position: "bottomleft" }).addTo(map);

  setBasemap(state.basemap);

  map.on("mousemove", (ev) => {
    const lat = ev.latlng.lat.toFixed(4);
    const lng = ev.latlng.lng.toFixed(4);
    document.getElementById("cursorReadout").textContent = `${lat}° N, ${lng}° E`;
  });

  map.on("moveend", () => {
    if (state.filters.inViewport) {
      applyFilters(false);
    }
  });
}

function setBasemap(key) {
  state.basemap = key;
  const spec = BASEMAPS[key] || BASEMAPS.opentopo;
  if (baseTileLayer) map.removeLayer(baseTileLayer);
  baseTileLayer = L.tileLayer(spec.url, {
    attribution: spec.attribution,
    maxZoom: spec.maxZoom,
  }).addTo(map);
  baseTileLayer.bringToBack();
  const tilePane = map.getPane("tilePane");
  if (tilePane) {
    tilePane.classList.toggle("osm-dark-tiles", Boolean(spec.darkFilter));
  }
  document.getElementById("basemapSelect").value = key;
}

function setTrailsOverlay(enabled) {
  state.trailsOverlay = enabled;
  document.getElementById("trailsOverlayBtn").classList.toggle("active", enabled);
  if (enabled) {
    if (!trailsTileLayer) {
      trailsTileLayer = L.tileLayer(
        "https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png",
        { attribution: "&copy; Waymarked Trails", maxZoom: 18, opacity: 0.85 }
      );
    }
    trailsTileLayer.addTo(map);
  } else if (trailsTileLayer) {
    map.removeLayer(trailsTileLayer);
  }
}

function fitBoundsFromRecords(records) {
  const pts = [];
  for (const r of records) {
    if (r.bbox && r.bbox.length === 4) {
      pts.push([r.bbox[0], r.bbox[1]], [r.bbox[2], r.bbox[3]]);
    }
  }
  if (pts.length > 0) {
    map.fitBounds(pts, { padding: [36, 36], maxZoom: 15 });
  }
}

function fitHongKongView() {
  const hk = state.records.filter((r) => r.isHongKong);
  fitBoundsFromRecords(hk.length ? hk : state.records);
}

function bboxIntersectsMap(bbox, bounds) {
  if (!bbox) return false;
  return (
    bbox[2] >= bounds.getSouth() &&
    bbox[0] <= bounds.getNorth() &&
    bbox[3] >= bounds.getWest() &&
    bbox[1] <= bounds.getEast()
  );
}

function applyFilters(redrawMap = true) {
  const f = state.filters;
  const q = f.search.trim().toLowerCase();
  const mapBounds = f.inViewport && map ? map.getBounds() : null;

  const result = state.records.filter((r) => {
    if (f.year && r.year !== f.year) return false;
    if (f.month && r.month !== f.month) return false;
    if (f.district && r.startDistrict !== f.district) return false;
    if (f.visibility && r.visibility !== f.visibility) return false;
    if (f.minDist !== "" && Number(r.distance) < Number(f.minDist)) return false;
    if (f.maxDist !== "" && Number(r.distance) > Number(f.maxDist)) return false;
    if (f.minAscent !== "" && Number(r.ascent) < Number(f.minAscent)) return false;
    if (f.minDiff !== "" && Number(r.difficulty || 0) < Number(f.minDiff)) return false;
    if (mapBounds && !bboxIntersectsMap(r.bbox, mapBounds)) return false;
    if (q) {
      const distName = (DISTRICTS[r.startDistrict] || {}).name || "";
      const hay = `${r.id} ${r.title} ${r.description} ${r.startAt} ${r.startDistrict} ${distName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorters = {
    newest: (a, b) => (b.startAt || "").localeCompare(a.startAt || ""),
    oldest: (a, b) => (a.startAt || "").localeCompare(b.startAt || ""),
    distance: (a, b) => (b.distance || 0) - (a.distance || 0),
    ascent: (a, b) => (b.ascent || 0) - (a.ascent || 0),
    duration: (a, b) => (b.duration || 0) - (a.duration || 0),
    elevation: (a, b) => (b.highestElevation || 0) - (a.highestElevation || 0),
    difficulty: (a, b) => (b.difficulty || 0) - (a.difficulty || 0),
  };
  result.sort(sorters[f.sort] || sorters.newest);
  state.filtered = result;

  updateStatsStrip();
  renderTrackList();
  renderAnalytics();
  if (redrawMap) {
    renderMapTracks();
  }
}

function updateStatsStrip() {
  const list = state.filtered;
  const dist = list.reduce((s, r) => s + Number(r.distance || 0), 0);
  const asc = list.reduce((s, r) => s + Number(r.ascent || 0), 0);
  const hrs = list.reduce((s, r) => s + Number(r.duration || 0), 0) / 3600;

  document.getElementById("statHikes").textContent = list.length.toLocaleString();
  document.getElementById("statDistance").textContent = dist.toFixed(1);
  document.getElementById("statAscent").textContent = Math.round(asc).toLocaleString();
  document.getElementById("statHours").textContent = hrs.toFixed(1);
  document.getElementById("tabTrackCount").textContent = String(list.length);
}

function renderMapTracks() {
  tracksLayerGroup.clearLayers();
  trailheadsLayerGroup.clearLayers();
  polylinesById.clear();

  const weight = state.densityMode ? 4 : 2.3;
  const opacity = state.densityMode ? 0.22 : 0.72;

  for (const r of state.filtered) {
    if (!r.coords || r.coords.length === 0) continue;
    const isSel = r.id === state.selectedId;
    const line = L.polyline(r.coords, {
      renderer: canvasRenderer,
      color: getRecordColor(r),
      weight: isSel ? 4.5 : weight,
      opacity: isSel ? 0.95 : opacity,
    });

    line.on("mouseover", () => {
      if (r.id !== state.selectedId) {
        line.setStyle({ weight: 4.5, opacity: 1 });
      }
      state.hoveredId = r.id;
    });
    line.on("mouseout", () => {
      if (r.id !== state.selectedId) {
        line.setStyle({ weight, opacity });
      }
      if (state.hoveredId === r.id) state.hoveredId = null;
    });
    line.on("click", () => selectRecord(r.id, true));

    line.bindTooltip(
      `<strong>${escapeHtml(r.title)}</strong><br>${formatDate(r.startAt)} · ${Number(r.distance).toFixed(1)} km · +${Math.round(r.ascent)} m`,
      { sticky: true, opacity: 0.94 }
    );

    line.addTo(tracksLayerGroup);
    polylinesById.set(r.id, line);

    if (state.showTrailheads && r.startPoint) {
      L.circleMarker(r.startPoint, {
        renderer: canvasRenderer,
        radius: 4.5,
        color: "#fcfbf7",
        weight: 1.2,
        fillColor: getRecordColor(r),
        fillOpacity: 0.95,
      })
        .bindTooltip(`${escapeHtml(r.title)} (${formatDate(r.startAt)})`)
        .on("click", () => selectRecord(r.id, true))
        .addTo(trailheadsLayerGroup);
    }
  }

  renderLegend();
}

function highlightTrackOnMap(id, active) {
  const line = polylinesById.get(id);
  if (!line || id === state.selectedId) return;
  line.setStyle({
    weight: active ? 4.5 : state.densityMode ? 4 : 2.3,
    opacity: active ? 1 : state.densityMode ? 0.22 : 0.72,
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderTrackList() {
  const host = document.getElementById("trackList");
  if (state.filtered.length === 0) {
    host.innerHTML = `<div class="empty-state">No hikes match the current filters.</div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const r of state.filtered) {
    const row = document.createElement("div");
    row.className = "track-row" + (r.id === state.selectedId ? " selected" : "");
    row.dataset.id = String(r.id);
    row.setAttribute("role", "listitem");

    const distInfo = DISTRICTS[r.startDistrict] ? r.startDistrict : "OUT";
    row.innerHTML = `
      <span class="track-swatch" style="background:${getRecordColor(r)}"></span>
      <div class="track-main">
        <div class="track-title">${escapeHtml(r.title)}</div>
        <div class="track-sub">
          <span>${formatDate(r.startAt)}</span>
          <span>· ${distInfo}</span>
          <span>· ${formatDuration(r.duration)}</span>
        </div>
      </div>
      <div class="track-metrics">
        <strong>${Number(r.distance).toFixed(1)} km</strong>
        <span>+${Math.round(r.ascent)} m</span>
      </div>
    `;

    row.addEventListener("mouseenter", () => highlightTrackOnMap(r.id, true));
    row.addEventListener("mouseleave", () => highlightTrackOnMap(r.id, false));
    row.addEventListener("click", () => selectRecord(r.id, true));
    frag.appendChild(row);
  }
  host.innerHTML = "";
  host.appendChild(frag);
}

function buildFilterChips() {
  const years = [...new Set(state.records.map((r) => r.year).filter(Boolean))].sort((a, b) =>
    b.localeCompare(a)
  );
  const yearHost = document.getElementById("yearChips");
  yearHost.innerHTML = ["", ...years]
    .map(
      (y) =>
        `<button class="chip ${state.filters.year === y ? "active" : ""}" data-year="${y}">${
          y || "All"
        }</button>`
    )
    .join("");
  yearHost.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filters.year = btn.dataset.year;
      syncChipStates();
      applyFilters();
    });
  });

  const distHost = document.getElementById("districtChips");
  const distCodes = ["", ...Object.keys(DISTRICTS)];
  distHost.innerHTML = distCodes
    .map(
      (code) =>
        `<button class="chip ${state.filters.district === code ? "active" : ""}" data-district="${code}" title="${
          code ? DISTRICTS[code].name : "All districts"
        }">${code || "All"}</button>`
    )
    .join("");
  distHost.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filters.district = btn.dataset.district;
      syncChipStates();
      applyFilters();
    });
  });

  const calSel = document.getElementById("calYearSelect");
  calSel.innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join("");
  if (years.length) {
    state.calendarYear = years[0];
    calSel.value = years[0];
  }
}

function syncChipStates() {
  document.querySelectorAll("#yearChips .chip").forEach((b) => {
    b.classList.toggle("active", b.dataset.year === state.filters.year);
  });
  document.querySelectorAll("#districtChips .chip").forEach((b) => {
    b.classList.toggle("active", b.dataset.district === state.filters.district);
  });
}

function stopReplay() {
  state.replayPlaying = false;
  if (state.replayTimer) {
    cancelAnimationFrame(state.replayTimer);
    state.replayTimer = null;
  }
  document.getElementById("replayBtn").textContent = "Play";
}

function closeInspector() {
  stopReplay();
  state.selectedId = null;
  state.selectedDetail = null;
  activeLayerGroup.clearLayers();
  replayMarker = null;
  hoverPointMarker = null;
  document.getElementById("inspectorDrawer").hidden = true;
  renderMapTracks();
  renderTrackList();
  setTimeout(() => map.invalidateSize(), 50);
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeTracks(detail) {
  const raw = (detail && detail.tracks) || [];
  const out = [];
  for (const pt of raw) {
    if (Array.isArray(pt) && pt.length >= 2) {
      if (pt[0] == null || pt[1] == null) continue;
      out.push({
        latitude: Number(pt[0]),
        longitude: Number(pt[1]),
        elevation: pt[2] != null ? Number(pt[2]) : null,
        timestamp: pt[3] != null ? Number(pt[3]) : null,
        distance: pt[4] != null ? Number(pt[4]) : 0,
        speed: pt[5] != null ? Number(pt[5]) : 0,
      });
    } else if (pt && typeof pt === "object" && pt.latitude != null && pt.longitude != null) {
      out.push({
        latitude: Number(pt.latitude),
        longitude: Number(pt.longitude),
        elevation: pt.elevation != null ? Number(pt.elevation) : null,
        timestamp: pt.timestamp != null ? Number(pt.timestamp) : null,
        distance: pt.distance != null ? Number(pt.distance) : 0,
        speed: pt.speed != null ? Number(pt.speed) : 0,
      });
    }
  }
  return out;
}

function buildGpxFromDetail(detail, summary) {
  const tracks = normalizeTracks(detail);
  if (!tracks.length) return null;
  const title = escapeXml((detail && detail.title) || (summary && summary.title) || `Record ${summary.id}`);
  const startTime = (detail && (detail.startAt || detail.createdAt)) || (summary && summary.startAt) || "";
  const type = escapeXml((detail && detail.type) || (summary && summary.type) || "hiking");
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="trailwatch-crawler" xmlns="http://www.topografix.com/GPX/1/1">',
    "  <metadata>",
    `    <name>${title}</name>`,
  ];
  if (startTime) lines.push(`    <time>${escapeXml(startTime)}</time>`);
  lines.push("  </metadata>", "  <trk>", `    <name>${title}</name>`, `    <type>${type}</type>`, "    <trkseg>");
  for (const pt of tracks) {
    const parts = [`      <trkpt lat="${pt.latitude}" lon="${pt.longitude}">`];
    if (pt.elevation != null && Number.isFinite(pt.elevation)) {
      parts.push(`<ele>${pt.elevation}</ele>`);
    }
    if (pt.timestamp != null && Number.isFinite(pt.timestamp)) {
      parts.push(`<time>${new Date(pt.timestamp).toISOString()}</time>`);
    }
    parts.push("</trkpt>");
    lines.push(parts.join(""));
  }
  lines.push("    </trkseg>", "  </trk>", "</gpx>", "");
  return lines.join("\n");
}

async function selectRecord(id, flyTo = true) {
  stopReplay();
  state.selectedId = id;
  const summary = state.records.find((r) => r.id === id);
  if (!summary) return;

  renderTrackList();
  renderMapTracks();

  const drawer = document.getElementById("inspectorDrawer");
  drawer.hidden = false;
  setTimeout(() => map.invalidateSize(), 50);

  document.getElementById("inspTitle").textContent = summary.title;
  const distName = (DISTRICTS[summary.startDistrict] || {}).name || summary.startDistrict;
  document.getElementById("inspMetaLine").textContent =
    `${formatDate(summary.startAt)} · ${distName} · ID ${summary.id} · ${summary.visibility || "public"}`;
  document.getElementById("inspMetrics").innerHTML = `
    <div class="insp-stat"><span>Distance</span><strong>${Number(summary.distance).toFixed(2)} km</strong></div>
    <div class="insp-stat"><span>Duration</span><strong>${formatDuration(summary.duration)}</strong></div>
    <div class="insp-stat"><span>Ascent</span><strong>+${Math.round(summary.ascent)} m</strong></div>
    <div class="insp-stat"><span>Descent</span><strong>-${Math.round(summary.descent)} m</strong></div>
    <div class="insp-stat"><span>Peak</span><strong>${summary.highestElevation ?? "—"} m</strong></div>
    <div class="insp-stat"><span>Avg Speed</span><strong>${Number(summary.averageSpeed || 0).toFixed(1)} km/h</strong></div>
    <div class="insp-stat"><span>Difficulty</span><strong>${summary.difficulty ?? "—"}/10</strong></div>
  `;

  document.getElementById("inspGpxBtn").disabled = true;
  document.getElementById("inspJsonLink").href = `./data/records/${summary.id}.json`;
  document.getElementById("elevationChartHost").innerHTML = "";
  document.getElementById("elevationReadout").textContent = "Loading full GPS telemetry…";

  if (flyTo && summary.bbox) {
    map.fitBounds(
      [
        [summary.bbox[0], summary.bbox[1]],
        [summary.bbox[2], summary.bbox[3]],
      ],
      { paddingTopLeft: [30, 60], paddingBottomRight: [30, 220], maxZoom: 15 }
    );
  }

  let detail = state.detailCache.get(id);
  if (!detail) {
    try {
      const resp = await fetch(`./data/records/${id}.json`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      detail = await resp.json();
      state.detailCache.set(id, detail);
    } catch (err) {
      document.getElementById("elevationReadout").textContent = `Failed to load detail: ${err.message}`;
      return;
    }
  }

  if (state.selectedId !== id) return;
  state.selectedDetail = detail;
  document.getElementById("inspGpxBtn").disabled = normalizeTracks(detail).length === 0;
  renderSelectedDetailOnMap(detail);
  renderElevationProfile(detail);
}

function renderSelectedDetailOnMap(detail) {
  activeLayerGroup.clearLayers();
  const tracks = normalizeTracks(detail);
  if (!tracks.length) return;

  const latlngs = tracks.map((p) => [p.latitude, p.longitude]);
  const activeLine = L.polyline(latlngs, {
    color: "#c84b28",
    weight: 4.5,
    opacity: 0.96,
  }).addTo(activeLayerGroup);

  activeLine.on("click", (ev) => {
    const target = ev.latlng;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < tracks.length; i++) {
      const d = (tracks[i].latitude - target.lat) ** 2 + (tracks[i].longitude - target.lng) ** 2;
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    focusTrackPoint(bestIdx);
  });

  L.circleMarker(latlngs[0], {
    radius: 7,
    color: "#fcfbf7",
    weight: 2,
    fillColor: "#1f5c43",
    fillOpacity: 1,
  })
    .bindTooltip("Start")
    .addTo(activeLayerGroup);

  L.circleMarker(latlngs[latlngs.length - 1], {
    radius: 7,
    color: "#fcfbf7",
    weight: 2,
    fillColor: "#c84b28",
    fillOpacity: 1,
  })
    .bindTooltip("Finish")
    .addTo(activeLayerGroup);

  let summitIdx = 0;
  let summitEle = -Infinity;
  tracks.forEach((p, i) => {
    if (p.elevation != null && p.elevation > summitEle) {
      summitEle = p.elevation;
      summitIdx = i;
    }
  });
  if (summitEle > -Infinity) {
    L.circleMarker(latlngs[summitIdx], {
      radius: 6.5,
      color: "#fcfbf7",
      weight: 2,
      fillColor: "#b67c2e",
      fillOpacity: 1,
    })
      .bindTooltip(`Summit · ${Math.round(summitEle)} m`)
      .addTo(activeLayerGroup);
  }

  hoverPointMarker = L.circleMarker(latlngs[0], {
    radius: 6.5,
    color: "#1b241e",
    weight: 2,
    fillColor: "#fcfbf7",
    fillOpacity: 1,
  }).addTo(activeLayerGroup);

  replayMarker = hoverPointMarker;
  state.replayIndex = 0;
}

function renderElevationProfile(detail) {
  const host = document.getElementById("elevationChartHost");
  const tracks = normalizeTracks(detail);
  if (tracks.length < 2) {
    host.innerHTML = "";
    document.getElementById("elevationReadout").textContent = "No elevation track points available.";
    return;
  }

  const W = 900;
  const H = 132;
  const pad = { top: 10, right: 18, bottom: 22, left: 42 };
  const pw = W - pad.left - pad.right;
  const ph = H - pad.top - pad.bottom;

  let cumDist = 0;
  const dists = tracks.map((p, i) => {
    if (i === 0) return 0;
    cumDist += Math.max(0, Number(p.distance || 0));
    return cumDist;
  });
  const maxD = Math.max(dists[dists.length - 1], 0.01);
  const eles = tracks.map((p) => Number(p.elevation ?? 0));
  const minE = Math.min(...eles);
  const maxE = Math.max(...eles, minE + 10);
  const speeds = tracks.map((p) => Number(p.speed || 0));
  const maxS = Math.max(...speeds, 1);

  const xOf = (d) => pad.left + (d / maxD) * pw;
  const yOfE = (e) => pad.top + ph - ((e - minE) / (maxE - minE)) * ph;
  const yOfS = (s) => pad.top + ph - (s / maxS) * ph;

  const step = Math.max(1, Math.floor(tracks.length / 450));
  const sampledIdx = [];
  for (let i = 0; i < tracks.length; i += step) sampledIdx.push(i);
  if (sampledIdx[sampledIdx.length - 1] !== tracks.length - 1) {
    sampledIdx.push(tracks.length - 1);
  }

  const linePts = sampledIdx.map((i) => `${xOf(dists[i]).toFixed(1)},${yOfE(eles[i]).toFixed(1)}`);
  const areaPath =
    `M ${xOf(dists[sampledIdx[0]]).toFixed(1)},${(pad.top + ph).toFixed(1)} ` +
    linePts.map((pt) => `L ${pt}`).join(" ") +
    ` L ${xOf(dists[sampledIdx[sampledIdx.length - 1]]).toFixed(1)},${(pad.top + ph).toFixed(1)} Z`;

  const speedPts = sampledIdx.map((i) => `${xOf(dists[i]).toFixed(1)},${yOfS(speeds[i]).toFixed(1)}`);

  const yTicks = [minE, Math.round((minE + maxE) / 2), maxE];
  const xTicks = [0, maxD * 0.25, maxD * 0.5, maxD * 0.75, maxD];

  host.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" id="elevSvg">
      <defs>
        <linearGradient id="eleFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--accent-forest)" stop-opacity="0.32" />
          <stop offset="100%" stop-color="var(--accent-forest)" stop-opacity="0.04" />
        </linearGradient>
      </defs>
      ${yTicks
        .map(
          (v) => `
          <line x1="${pad.left}" x2="${W - pad.right}" y1="${yOfE(v)}" y2="${yOfE(v)}" stroke="var(--rule)" stroke-dasharray="3 3" />
          <text x="${pad.left - 6}" y="${yOfE(v) + 3}" text-anchor="end" font-size="10" fill="var(--ink-muted)" font-family="var(--font-mono)">${Math.round(v)}m</text>
        `
        )
        .join("")}
      ${xTicks
        .map(
          (v) => `
          <text x="${xOf(v)}" y="${H - 4}" text-anchor="middle" font-size="10" fill="var(--ink-muted)" font-family="var(--font-mono)">${v.toFixed(1)}km</text>
        `
        )
        .join("")}
      <path d="${areaPath}" fill="url(#eleFill)" />
      <polyline points="${linePts.join(" ")}" fill="none" stroke="var(--accent-forest)" stroke-width="2" />
      ${
        state.showSpeedOverlay
          ? `<polyline points="${speedPts.join(" ")}" fill="none" stroke="var(--accent-ochre)" stroke-width="1.4" opacity="0.85" />`
          : ""
      }
      <line id="elevCrosshair" x1="${pad.left}" x2="${pad.left}" y1="${pad.top}" y2="${pad.top + ph}" stroke="var(--accent-vermilion)" stroke-width="1.5" opacity="0" />
      <circle id="elevDot" cx="${pad.left}" cy="${pad.top}" r="4" fill="var(--accent-vermilion)" opacity="0" />
    </svg>
  `;

  chartMeta = { tracks, dists, eles, speeds, maxD, minE, maxE, pad, pw, ph, xOf, yOfE };
  focusTrackPoint(0);

  const svg = document.getElementById("elevSvg");
  svg.addEventListener("mousemove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left - (pad.left / W) * rect.width) / ((pw / W) * rect.width)));
    const targetDist = frac * maxD;
    let lo = 0;
    let hi = dists.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dists[mid] < targetDist) lo = mid + 1;
      else hi = mid;
    }
    focusTrackPoint(lo);
  });
}

function focusTrackPoint(idx) {
  if (!chartMeta || !chartMeta.tracks[idx]) return;
  const { tracks, dists, eles, speeds, xOf, yOfE } = chartMeta;
  const pt = tracks[idx];
  state.replayIndex = idx;

  if (hoverPointMarker) {
    hoverPointMarker.setLatLng([pt.latitude, pt.longitude]);
  }

  const cross = document.getElementById("elevCrosshair");
  const dot = document.getElementById("elevDot");
  if (cross && dot) {
    const cx = xOf(dists[idx]);
    const cy = yOfE(eles[idx]);
    cross.setAttribute("x1", cx);
    cross.setAttribute("x2", cx);
    cross.setAttribute("opacity", "1");
    dot.setAttribute("cx", cx);
    dot.setAttribute("cy", cy);
    dot.setAttribute("opacity", "1");
  }

  const t0 = tracks[0].timestamp || 0;
  const elapsedSec = pt.timestamp && t0 ? (pt.timestamp - t0) / 1000 : 0;
  let grade = 0;
  if (idx > 0) {
    const ddMeters = (dists[idx] - dists[idx - 1]) * 1000;
    if (ddMeters > 1) grade = ((eles[idx] - eles[idx - 1]) / ddMeters) * 100;
  }
  document.getElementById("elevationReadout").textContent =
    `Dist ${dists[idx].toFixed(2)} km · Ele ${Math.round(eles[idx])} m · ` +
    `Elapsed ${formatDuration(elapsedSec)} · Speed ${speeds[idx].toFixed(1)} km/h · ` +
    `Grade ${grade >= 0 ? "+" : ""}${grade.toFixed(1)}%`;
}

function toggleReplay() {
  if (!chartMeta || !chartMeta.tracks.length) return;
  if (state.replayPlaying) {
    stopReplay();
    return;
  }
  state.replayPlaying = true;
  document.getElementById("replayBtn").textContent = "Pause";
  if (state.replayIndex >= chartMeta.tracks.length - 1) {
    state.replayIndex = 0;
  }

  let lastTs = performance.now();
  const stepFrame = (now) => {
    if (!state.replayPlaying || !chartMeta) return;
    const dt = (now - lastTs) / 1000;
    lastTs = now;
    const speedMult = Number(document.getElementById("replaySpeed").value || 5);
    const pointsPerSec = Math.max(2, speedMult * 2.5);
    const nextIdx = Math.min(
      chartMeta.tracks.length - 1,
      Math.round(state.replayIndex + Math.max(1, dt * pointsPerSec))
    );
    focusTrackPoint(nextIdx);
    if (nextIdx >= chartMeta.tracks.length - 1) {
      stopReplay();
      return;
    }
    state.replayTimer = requestAnimationFrame(stepFrame);
  };
  state.replayTimer = requestAnimationFrame(stepFrame);
}

function metricValue(r, metric) {
  if (metric === "ascent") return Number(r.ascent || 0);
  if (metric === "count") return 1;
  if (metric === "hours") return Number(r.duration || 0) / 3600;
  return Number(r.distance || 0);
}

function formatMetricVal(val, metric) {
  if (metric === "count") return `${Math.round(val)}`;
  if (metric === "ascent") return `${Math.round(val).toLocaleString()} m`;
  if (metric === "hours") return `${val.toFixed(1)} h`;
  return `${val.toFixed(1)} km`;
}

function renderAnalytics() {
  const list = state.filtered;
  const metric = state.analyticsMetric;

  renderYearlyChart(list, metric);
  renderMonthlyChart(list, metric);
  renderCalendarHeatmap(state.records);
  renderDistrictChart(list, metric);
  renderPersonalRecords(list);
}

function renderYearlyChart(list, metric) {
  const byYear = new Map();
  for (const r of state.records) {
    if (r.year && !byYear.has(r.year)) byYear.set(r.year, 0);
  }
  for (const r of list) {
    if (r.year) byYear.set(r.year, (byYear.get(r.year) || 0) + metricValue(r, metric));
  }
  const entries = [...byYear.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const maxVal = Math.max(...entries.map((e) => e[1]), 1);
  const W = 330;
  const H = 128;
  const padL = 8;
  const padB = 20;
  const padT = 18;
  const bw = (W - padL * 2) / Math.max(entries.length, 1);

  const svg = entries
    .map(([yr, val], i) => {
      const h = ((H - padB - padT) * val) / maxVal;
      const x = padL + i * bw + 6;
      const y = H - padB - h;
      const active = !state.filters.year || state.filters.year === yr;
      const fill = YEAR_COLORS[yr] || "var(--accent-forest)";
      return `
        <g class="bar-click" data-year="${yr}" style="cursor:pointer;opacity:${active ? 1 : 0.35}">
          <rect x="${x}" y="${y}" width="${Math.max(12, bw - 12)}" height="${Math.max(2, h)}" rx="3" fill="${fill}" />
          <text x="${x + Math.max(12, bw - 12) / 2}" y="${y - 4}" text-anchor="middle" font-size="9.5" font-family="var(--font-mono)" fill="var(--ink)">${formatMetricVal(val, metric)}</text>
          <text x="${x + Math.max(12, bw - 12) / 2}" y="${H - 4}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--ink-muted)">${yr}</text>
        </g>
      `;
    })
    .join("");

  const host = document.getElementById("chartYearly");
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${svg}</svg>`;
  host.querySelectorAll(".bar-click").forEach((g) => {
    g.addEventListener("click", () => {
      const yr = g.dataset.year;
      state.filters.year = state.filters.year === yr ? "" : yr;
      syncChipStates();
      applyFilters();
    });
  });
}

function renderMonthlyChart(list, metric) {
  const vals = new Array(12).fill(0);
  for (const r of list) {
    const m = Number(r.month);
    if (m >= 1 && m <= 12) vals[m - 1] += metricValue(r, metric);
  }
  const maxVal = Math.max(...vals, 1);
  const W = 330;
  const H = 98;
  const padB = 18;
  const padT = 10;
  const bw = W / 12;

  const bars = vals
    .map((v, i) => {
      const h = ((H - padB - padT) * v) / maxVal;
      const x = i * bw + 3;
      const y = H - padB - h;
      const mCode = String(i + 1).padStart(2, "0");
      return `
        <g data-month="${mCode}" class="month-bar" style="cursor:pointer">
          <title>${MONTH_NAMES[i]}: ${formatMetricVal(v, metric)}</title>
          <rect x="${x}" y="${y}" width="${bw - 6}" height="${Math.max(2, h)}" rx="2" fill="var(--accent-forest)" opacity="${
        !state.filters.month || state.filters.month === mCode ? 0.88 : 0.3
      }" />
          <text x="${x + (bw - 6) / 2}" y="${H - 4}" text-anchor="middle" font-size="9" fill="var(--ink-muted)">${MONTH_NAMES[i][0]}</text>
        </g>
      `;
    })
    .join("");

  const host = document.getElementById("chartMonthly");
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${bars}</svg>`;
  host.querySelectorAll(".month-bar").forEach((g) => {
    g.addEventListener("click", () => {
      const m = g.dataset.month;
      state.filters.month = state.filters.month === m ? "" : m;
      document.getElementById("monthSelect").value = state.filters.month;
      applyFilters();
    });
  });
}

function renderCalendarHeatmap(records) {
  const year = state.calendarYear || "2026";
  const byDay = new Map();
  for (const r of records) {
    if (r.year === year && r.startAt) {
      const day = r.startAt.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(r);
    }
  }

  const jan1 = new Date(Date.UTC(Number(year), 0, 1));
  const dec31 = new Date(Date.UTC(Number(year), 11, 31));
  const startDow = jan1.getUTCDay();
  const cell = 5.4;
  const gap = 1.1;
  const step = cell + gap;
  const cells = [];

  for (let d = new Date(jan1); d <= dec31; d.setUTCDate(d.getUTCDate() + 1)) {
    const dayIndex = Math.round((d - jan1) / 86400000);
    const col = Math.floor((dayIndex + startDow) / 7);
    const row = (dayIndex + startDow) % 7;
    const key = d.toISOString().slice(0, 10);
    const hikes = byDay.get(key) || [];
    const dist = hikes.reduce((s, r) => s + Number(r.distance || 0), 0);
    let fill = "var(--bg-muted)";
    if (hikes.length) {
      fill = dist >= 14 ? "#c84b28" : dist >= 8 ? "#1f5c43" : "#57b58c";
    }
    const rid = hikes.length ? hikes[0].id : "";
    const tip = hikes.length
      ? `${key}: ${hikes.map((h) => `${h.title} (${Number(h.distance).toFixed(1)} km)`).join(", ")}`
      : key;
    cells.push(
      `<rect x="${(col * step).toFixed(1)}" y="${(row * step).toFixed(1)}" width="${cell}" height="${cell}" rx="1.2" fill="${fill}" data-rid="${rid}" style="cursor:${
        rid ? "pointer" : "default"
      }"><title>${escapeHtml(tip)}</title></rect>`
    );
  }

  const host = document.getElementById("chartCalendar");
  host.innerHTML = `<svg viewBox="0 0 ${53 * step} ${7 * step}">${cells.join("")}</svg>`;
  host.querySelectorAll("rect[data-rid]").forEach((el) => {
    if (el.dataset.rid) {
      el.addEventListener("click", () => selectRecord(Number(el.dataset.rid), true));
    }
  });
}

function renderDistrictChart(list, metric) {
  const byDist = new Map();
  for (const r of list) {
    const code = DISTRICTS[r.startDistrict] ? r.startDistrict : "OUT";
    byDist.set(code, (byDist.get(code) || 0) + metricValue(r, metric));
  }
  const entries = [...byDist.entries()].sort((a, b) => b[1] - a[1]);
  const maxVal = Math.max(...entries.map((e) => e[1]), 1);
  const rowH = 21;
  const W = 330;
  const H = Math.max(24, entries.length * rowH);

  const svg = entries
    .map(([code, val], i) => {
      const y = i * rowH + 3;
      const barW = ((W - 140) * val) / maxVal;
      const color = (DISTRICTS[code] || DISTRICTS.OUT).color;
      return `
        <g class="dist-bar" data-code="${code}" style="cursor:pointer">
          <text x="0" y="${y + 11}" font-size="10.5" font-weight="600" fill="var(--ink)">${code}</text>
          <rect x="34" y="${y + 2}" width="${Math.max(3, barW)}" height="11" rx="2.5" fill="${color}" opacity="0.88" />
          <text x="${34 + Math.max(3, barW) + 6}" y="${y + 11}" font-size="10" font-family="var(--font-mono)" fill="var(--ink-muted)">${formatMetricVal(val, metric)}</text>
        </g>
      `;
    })
    .join("");

  const host = document.getElementById("chartDistrict");
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${svg}</svg>`;
  host.querySelectorAll(".dist-bar").forEach((g) => {
    g.addEventListener("click", () => {
      const code = g.dataset.code;
      state.filters.district = state.filters.district === code ? "" : code;
      syncChipStates();
      applyFilters();
    });
  });
}

function renderPersonalRecords(list) {
  const host = document.getElementById("recordsList");
  if (!list.length) {
    host.innerHTML = `<div class="hint">No records in current filter.</div>`;
    return;
  }

  const pickMax = (fn) =>
    list.reduce((best, r) => (fn(r) > fn(best) ? r : best), list[0]);

  const items = [
    ["Longest Distance", pickMax((r) => Number(r.distance || 0)), (r) => `${Number(r.distance).toFixed(2)} km`],
    ["Biggest Ascent", pickMax((r) => Number(r.ascent || 0)), (r) => `+${Math.round(r.ascent)} m`],
    ["Highest Peak", pickMax((r) => Number(r.highestElevation || 0)), (r) => `${r.highestElevation || 0} m`],
    ["Longest Duration", pickMax((r) => Number(r.duration || 0)), (r) => formatDuration(r.duration)],
    ["Fastest Avg Pace", pickMax((r) => Number(r.averageSpeed || 0)), (r) => `${Number(r.averageSpeed || 0).toFixed(1)} km/h`],
  ];

  host.innerHTML = items
    .map(
      ([label, r, fmt]) => `
      <div class="pr-item" data-rid="${r.id}">
        <div>
          <span class="pr-label">${label}</span>
          <span class="pr-title">${escapeHtml(r.title)} (${formatDate(r.startAt)})</span>
        </div>
        <span class="pr-value">${fmt(r)}</span>
      </div>`
    )
    .join("");

  host.querySelectorAll(".pr-item").forEach((el) => {
    el.addEventListener("click", () => selectRecord(Number(el.dataset.rid), true));
  });
}

function exportFilteredCsv() {
  const cols = [
    "id",
    "startAt",
    "endAt",
    "title",
    "startDistrict",
    "distance",
    "duration",
    "ascent",
    "descent",
    "highestElevation",
    "averageSpeed",
    "difficulty",
    "visibility",
  ];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [cols.join(",")];
  for (const r of state.filtered) {
    lines.push(cols.map((c) => esc(r[c])).join(","));
  }
  downloadBlob(new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }), "trailwatch-filtered.csv");
}

function exportFilteredGeoJson() {
  const features = state.filtered
    .filter((r) => r.coords && r.coords.length > 1)
    .map((r) => ({
      type: "Feature",
      properties: {
        id: r.id,
        title: r.title,
        startAt: r.startAt,
        distance_km: r.distance,
        ascent_m: r.ascent,
        duration_s: r.duration,
        district: r.startDistrict,
      },
      geometry: {
        type: "LineString",
        coordinates: r.coords.map(([lat, lon]) => [lon, lat]),
      },
    }));
  const fc = { type: "FeatureCollection", features };
  downloadBlob(
    new Blob([JSON.stringify(fc)], { type: "application/geo+json" }),
    "trailwatch-filtered.geojson"
  );
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function toggleTheme() {
  state.theme = state.theme === "light" ? "dark" : "light";
  document.body.dataset.theme = state.theme;
  document.getElementById("themeBtn").textContent = state.theme === "light" ? "Dark" : "Light";
  if (state.theme === "dark" && state.basemap === "opentopo") {
    setBasemap("osm_dark");
  } else if (state.theme === "light" && state.basemap === "osm_dark") {
    setBasemap("opentopo");
  }
  renderMapTracks();
}

async function loadCatalogAndRender(preserveSelection = false) {
  const resp = await fetch("./data/catalog.json");
  if (!resp.ok) throw new Error(`Failed to load catalog (HTTP ${resp.status})`);
  const raw = await resp.json();

  state.records = raw.map((r) => ({
    ...r,
    coords: r.trackPolyline ? decodePolyline(r.trackPolyline) : [],
  }));

  buildFilterChips();
  applyFilters();
  if (!preserveSelection) {
    fitHongKongView();
  }
}

function wireEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", String(b === btn));
      });
      document.getElementById("panelTracks").classList.toggle("active", tab === "tracks");
      document.getElementById("panelTracks").hidden = tab !== "tracks";
      document.getElementById("panelAnalytics").classList.toggle("active", tab === "analytics");
      document.getElementById("panelAnalytics").hidden = tab !== "analytics";
    });
  });

  let searchTimer = null;
  document.getElementById("searchInput").addEventListener("input", (ev) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filters.search = ev.target.value;
      applyFilters();
    }, 120);
  });

  document.getElementById("monthSelect").addEventListener("change", (ev) => {
    state.filters.month = ev.target.value;
    applyFilters();
  });

  document.getElementById("sortSelect").addEventListener("change", (ev) => {
    state.filters.sort = ev.target.value;
    applyFilters();
  });

  document.getElementById("advancedToggle").addEventListener("click", (ev) => {
    const panel = document.getElementById("advancedPanel");
    panel.hidden = !panel.hidden;
    ev.currentTarget.setAttribute("aria-expanded", String(!panel.hidden));
  });

  [
    ["minDistInput", "minDist"],
    ["maxDistInput", "maxDist"],
    ["minAscentInput", "minAscent"],
    ["minDiffSelect", "minDiff"],
    ["visibilitySelect", "visibility"],
  ].forEach(([elId, key]) => {
    document.getElementById(elId).addEventListener("input", (ev) => {
      state.filters[key] = ev.target.value;
      applyFilters();
    });
  });

  document.getElementById("inViewportCheck").addEventListener("change", (ev) => {
    state.filters.inViewport = ev.target.checked;
    applyFilters();
  });

  document.getElementById("resetFiltersBtn").addEventListener("click", () => {
    state.filters = {
      search: "",
      year: "",
      month: "",
      district: "",
      minDist: "",
      maxDist: "",
      minAscent: "",
      minDiff: "",
      visibility: "",
      inViewport: false,
      sort: "newest",
    };
    document.getElementById("searchInput").value = "";
    document.getElementById("monthSelect").value = "";
    document.getElementById("sortSelect").value = "newest";
    document.getElementById("minDistInput").value = "";
    document.getElementById("maxDistInput").value = "";
    document.getElementById("minAscentInput").value = "";
    document.getElementById("minDiffSelect").value = "";
    document.getElementById("visibilitySelect").value = "";
    document.getElementById("inViewportCheck").checked = false;
    syncChipStates();
    applyFilters();
  });

  document.getElementById("exportCsvBtn").addEventListener("click", exportFilteredCsv);
  document.getElementById("exportGeoJsonBtn").addEventListener("click", exportFilteredGeoJson);

  document.getElementById("basemapSelect").addEventListener("change", (ev) => {
    setBasemap(ev.target.value);
  });
  document.getElementById("colorBySelect").addEventListener("change", (ev) => {
    state.colorBy = ev.target.value;
    renderMapTracks();
    renderTrackList();
  });

  document.getElementById("trailsOverlayBtn").addEventListener("click", () => {
    setTrailsOverlay(!state.trailsOverlay);
  });

  document.getElementById("densityBtn").addEventListener("click", (ev) => {
    state.densityMode = !state.densityMode;
    ev.currentTarget.classList.toggle("active", state.densityMode);
    renderMapTracks();
  });

  document.getElementById("trailheadsBtn").addEventListener("click", (ev) => {
    state.showTrailheads = !state.showTrailheads;
    ev.currentTarget.classList.toggle("active", state.showTrailheads);
    renderMapTracks();
  });

  document.getElementById("hkViewBtn").addEventListener("click", fitHongKongView);
  document.getElementById("worldViewBtn").addEventListener("click", () => {
    fitBoundsFromRecords(state.records);
  });
  document.getElementById("fitFilteredBtn").addEventListener("click", () => {
    fitBoundsFromRecords(state.filtered);
  });

  document.getElementById("toggleRailBtn").addEventListener("click", () => {
    document.getElementById("appShell").classList.toggle("rail-collapsed");
    setTimeout(() => map.invalidateSize(), 120);
  });

  document.getElementById("themeBtn").addEventListener("click", toggleTheme);

  document.getElementById("syncBtn").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = "Syncing…";
    try {
      const resp = await fetch("./api/sync", { method: "POST" });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      await loadCatalogAndRender(true);
      showToast(`Synced: ${data.total} records ready.`);
    } catch (err) {
      showToast(`Sync failed: ${err.message}`, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = "Sync";
    }
  });

  document.getElementById("analyticsMetricGroup").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".seg-btn");
    if (!btn) return;
    state.analyticsMetric = btn.dataset.metric;
    document.querySelectorAll("#analyticsMetricGroup .seg-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    renderAnalytics();
  });

  document.getElementById("calYearSelect").addEventListener("change", (ev) => {
    state.calendarYear = ev.target.value;
    renderCalendarHeatmap(state.records);
  });

  document.getElementById("inspCloseBtn").addEventListener("click", closeInspector);
  document.getElementById("inspFitBtn").addEventListener("click", () => {
    const r = state.records.find((x) => x.id === state.selectedId);
    if (r) fitBoundsFromRecords([r]);
  });
  document.getElementById("inspGpxBtn").addEventListener("click", () => {
    const summary = state.records.find((x) => x.id === state.selectedId);
    if (!summary || !state.selectedDetail) return;
    const gpxXml = buildGpxFromDetail(state.selectedDetail, summary);
    if (!gpxXml) {
      showToast("No GPS points available for GPX export.");
      return;
    }
    downloadBlob(
      new Blob([gpxXml], { type: "application/gpx+xml;charset=utf-8" }),
      summary.gpxFile || `record-${summary.id}.gpx`
    );
  });
  document.getElementById("replayBtn").addEventListener("click", toggleReplay);
  document.getElementById("speedOverlayBtn").addEventListener("click", (ev) => {
    state.showSpeedOverlay = !state.showSpeedOverlay;
    ev.currentTarget.classList.toggle("active", state.showSpeedOverlay);
    if (state.selectedDetail) renderElevationProfile(state.selectedDetail);
  });

  document.addEventListener("keydown", (ev) => {
    const tag = (ev.target && ev.target.tagName) || "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (ev.key === "Escape" && state.selectedId !== null) {
      closeInspector();
      return;
    }
    if (inInput) return;
    if (ev.key === "/") {
      ev.preventDefault();
      document.getElementById("searchInput").focus();
    } else if (ev.key === "h" || ev.key === "H") {
      document.getElementById("densityBtn").click();
    } else if (ev.key === "d" || ev.key === "D") {
      toggleTheme();
    } else if (ev.key === " " && state.selectedId !== null && tag !== "BUTTON") {
      ev.preventDefault();
      toggleReplay();
    }
  });
}

(async function bootstrap() {
  initMap();
  wireEvents();
  if (["127.0.0.1", "localhost", "::1"].includes(location.hostname)) {
    fetch("./api/capabilities")
      .then((r) => (r.ok ? r.json() : null))
      .then((caps) => {
        if (caps && caps.sync) {
          document.getElementById("syncBtn").hidden = false;
        }
      })
      .catch(() => {});
  }
  try {
    await loadCatalogAndRender(false);
  } catch (err) {
    showToast(err.message, 6000);
  }
})();
