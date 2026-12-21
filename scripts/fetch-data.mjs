/* ───────────────────────────────────────────────────────────────────────────
   Build-time data layer for econ.kpan.dev — the ENTIRE data layer.

   With a FRED key (CI secret FRED_API_KEY), this fetches national + 50-state
   unemployment, computes the Sahm value for each region, cross-checks the
   national figure against FRED's own SAHMREALTIME / SAHMCURRENT, and writes
   src/data/recession.json. The browser never calls FRED and never sees the key.

   Without a key, it writes a reproducible SEED from the prototype's embedded
   snapshot (national computed from the snapshot; states illustrative) so the
   site still builds locally and in PRs. The footer labels each region honestly
   as `computed` vs `illustrative`.

   Run: FRED_API_KEY=… node scripts/fetch-data.mjs
─────────────────────────────────────────────────────────────────────────── */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { computeSahm, monthLabel } from "./lib/sahm.mjs";
import { REGIONS } from "../src/lib/regions.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(__dirname, "../src/data/recession.json");
const API_KEY = process.env.FRED_API_KEY;
const FRED = "https://api.stlouisfed.org/fred/series/observations";
const REQUIRE_LIVE = process.env.REQUIRE_LIVE_DATA === "1";
const FORCE_SEED = process.argv.includes("--seed");

const SERIES_WINDOW = 24; // months of Sahm history kept for the deep-dive chart

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── FRED fetch helpers ──────────────────────────────────────────────────────
async function fredObservations(seriesId) {
  if (API_KEY) {
    const url = `${FRED}?series_id=${seriesId}&api_key=${API_KEY}&file_type=json&observation_start=2018-01-01`;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          const json = await res.json();
          const obs = (json.observations || [])
            .filter((o) => o.value !== ".")
            .map((o) => ({ date: o.date, rate: +o.value }));
          if (obs.length > 0) return obs;
          break;
        }
        if (res.status === 429 || res.status >= 500) {
          await sleep(1200 * (attempt + 1));
          continue;
        }
        console.warn(`  ⚠ FRED API ${seriesId} → ${res.status} ${res.statusText}`);
        break;
      } catch (err) {
        if (attempt < 3) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
      }
    }
  }

  // Fallback to FRED's public CSV endpoint (with 1 backoff retry for Akamai burst limits)
  const csvUrl = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(seriesId)}`;
  let res = await fetch(csvUrl, {
    headers: { "User-Agent": "econ.kpan.dev/1.0" },
  });
  if (!res.ok && (res.status === 403 || res.status === 429 || res.status >= 500)) {
    await sleep(450);
    res = await fetch(csvUrl, {
      headers: { "User-Agent": "econ.kpan.dev/1.0" },
    });
  }
  if (!res.ok) throw new Error(`FRED CSV ${seriesId} → ${res.status} ${res.statusText}`);
  const text = await res.text();
  const lines = text.trim().split("\n");
  const obs = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const [date, valStr] = line.split(",");
    if (date >= "2018-01-01" && valStr && valStr !== "." && Number.isFinite(+valStr)) {
      obs.push({ date, rate: +valStr });
    }
  }
  if (obs.length === 0) throw new Error(`FRED CSV ${seriesId} yielded 0 observations`);
  return obs;
}

// Build a region record from a monthly unemployment-rate series.
function regionFromRates(region, obs, computed) {
  const rates = obs.map((o) => o.rate);
  const sahm = computeSahm(rates);
  // last two non-null Sahm readings
  const pts = obs
    .map((o, i) => ({ t: monthLabel(o.date), sahm: sahm[i], date: o.date }))
    .filter((p) => p.sahm != null);
  const last = pts[pts.length - 1];
  const prev = pts[pts.length - 2] || last;
  return {
    code: region.code,
    slug: region.slug,
    name: region.name,
    value: last.sahm,
    prev: prev.sahm,
    computed,
    asOf: last.date,
    series: pts.slice(-SERIES_WINDOW).map(({ t, sahm }) => ({ t, sahm })),
  };
}

// ── live mode ───────────────────────────────────────────────────────────────
async function buildLive() {
  const regions = {};
  let asOf = null;
  // Fail fast on national first so offline/blocked environments don't try 50 states
  const natRegion = REGIONS.find((r) => r.code === "national");
  if (natRegion) {
    const obs = await fredObservations(natRegion.fred);
    const rec = regionFromRates(natRegion, obs, true);
    regions[natRegion.code] = rec;
    asOf = rec.asOf;
  }

  const stateRegions = REGIONS.filter((r) => r.code !== "national");
  const batchSize = API_KEY ? 2 : 1;
  for (let i = 0; i < stateRegions.length; i += batchSize) {
    await Promise.all(
      stateRegions.slice(i, i + batchSize).map(async (region) => {
        try {
          const obs = await fredObservations(region.fred);
          regions[region.code] = regionFromRates(region, obs, true);
        } catch (err) {
          console.error(`  ✗ ${region.code} (${region.fred}): ${err.message}`);
        }
      })
    );
    if (API_KEY) await sleep(200);
  }

  const missingRegions = REGIONS.map((r) => r.code).filter((code) => !regions[code]);
  if (missingRegions.length > 0) {
    throw new Error(`Missing ${missingRegions.length} region(s): ${missingRegions.join(", ")}`);
  }

  // Cross-check the computed national figure against FRED's published Sahm.
  const crossCheck = {};
  for (const id of ["SAHMREALTIME", "SAHMCURRENT"]) {
    try {
      const obs = await fredObservations(id);
      const latest = obs[obs.length - 1];
      crossCheck[id] = latest ? latest.rate : null;
    } catch (err) {
      console.error(`  ✗ cross-check ${id}: ${err.message}`);
    }
  }
  const nat = regions.national;
  if (nat) {
    for (const [id, val] of Object.entries(crossCheck)) {
      if (val == null) continue;
      const diff = Math.abs(val - nat.value);
      const flag = diff > 0.1 ? "⚠ DIVERGES" : "ok";
      console.log(`  cross-check ${id}=${val} vs computed=${nat.value} → ${flag} (Δ${diff.toFixed(2)})`);
    }
  }

  return { regions, asOf, live: true, crossCheck };
}

// ── seed mode (no key) ──────────────────────────────────────────────────────
// National snapshot from the prototype (FRED UNRATE, illustrative Jan'23–Mar'26).
const SEED_MONTHS = (() => {
  const out = [];
  for (const y of [2023, 2024, 2025]) for (let m = 1; m <= 12; m++) out.push(`${y}-${String(m).padStart(2, "0")}-01`);
  for (let m = 1; m <= 3; m++) out.push(`2026-${String(m).padStart(2, "0")}-01`);
  return out;
})();
const SEED_UNRATE = [
  3.5, 3.6, 3.5, 3.4, 3.7, 3.6, 3.5, 3.8, 3.8, 3.8, 3.7, 3.7, // 2023
  3.7, 3.9, 3.8, 3.9, 4.0, 4.1, 4.3, 4.2, 4.1, 4.1, 4.2, 4.1, // 2024
  4.0, 4.0, 4.1, 4.1, 4.2, 4.3, 4.4, 4.4, 4.4, 4.5, 4.4, 4.3, // 2025
  4.2, 4.3, 4.3, // 2026
];

// Illustrative state readings (prod = state-level Sahm). A few notable ones are
// pinned to the prototype; the rest are deterministic so the feed looks live.
const SEED_PINNED = {
  CA: [0.45, 0.4], WA: [0.52, 0.44], NV: [0.58, 0.51], TX: [0.17, 0.21],
  NY: [0.24, 0.28], FL: [0.11, 0.14], IL: [0.34, 0.3], MI: [0.41, 0.38],
};
function seedValue(code) {
  if (SEED_PINNED[code]) return SEED_PINNED[code];
  // deterministic pseudo-value in [0.05, 0.60] from the state code
  let h = 0;
  for (const ch of code) h = (h * 31 + ch.charCodeAt(0)) % 997;
  const value = +(0.05 + (h % 56) / 100).toFixed(2);
  const prev = +Math.max(0, value - ((h % 7) - 3) / 100).toFixed(2);
  return [value, prev];
}
// A gentle 24-pt series converging to (prev, value) so the chart has a shape.
function seedSeries(value, prev, dates) {
  const n = dates.length;
  const start = Math.max(0, Math.min(value, prev) - 0.08);
  return dates.map((d, i) => {
    let s;
    if (i === n - 1) s = value;
    else if (i === n - 2) s = prev;
    else s = start + ((prev - start) * i) / (n - 2);
    return { t: monthLabel(d), sahm: +s.toFixed(2) };
  });
}

function buildSeed() {
  const natObs = SEED_MONTHS.map((date, i) => ({ date, rate: SEED_UNRATE[i] }));
  const regions = {};
  const seedDates = SEED_MONTHS.slice(-SERIES_WINDOW);
  for (const region of REGIONS) {
    if (region.code === "national") {
      regions.national = regionFromRates(region, natObs, true); // computed from snapshot
    } else {
      const [value, prev] = seedValue(region.code);
      regions[region.code] = {
        code: region.code,
        slug: region.slug,
        name: region.name,
        value,
        prev,
        computed: false, // illustrative
        asOf: SEED_MONTHS[SEED_MONTHS.length - 1],
        series: seedSeries(value, prev, seedDates),
      };
    }
  }
  return { regions, asOf: SEED_MONTHS[SEED_MONTHS.length - 1], live: false, crossCheck: {} };
}

async function loadExistingLive() {
  if (FORCE_SEED) return null;
  try {
    const existing = JSON.parse(await readFile(OUT, "utf8"));
    if (
      existing?.meta?.live === true &&
      existing?.regions &&
      REGIONS.every((r) => existing.regions[r.code] && existing.regions[r.code].value != null)
    ) {
      return existing;
    }
  } catch {
    // ignore missing/corrupt file
  }
  return null;
}

// ── main ────────────────────────────────────────────────────────────────────
function asOfLabel(iso) {
  const [y, m] = iso.split("-").map(Number);
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[m - 1]} ${y}`;
}

async function main() {
  let result;
  try {
    if (FORCE_SEED) throw new Error("--seed requested");
    console.log("▶ recession data — attempting live fetch from FRED");
    result = await buildLive();
    if (!result.regions.national) throw new Error("National unemployment series missing");
    console.log("  live fetch succeeded!");
  } catch (err) {
    if (REQUIRE_LIVE) {
      throw new Error(`recession live fetch required but failed: ${err.message}`);
    }
    const existing = await loadExistingLive();
    if (existing) {
      console.warn(`  live fetch unavailable (${err.message}), keeping committed live recession snapshot (${existing.meta.asOfLabel})`);
      return;
    }
    console.warn(`  live fetch failed (${err.message}), falling back to seed`);
    result = buildSeed();
  }
  const { regions, asOf, live, crossCheck } = result;

  const out = {
    meta: {
      trigger: 0.5,
      asOf,
      asOfLabel: asOfLabel(asOf),
      generatedAt: new Date().toISOString(),
      source: "BLS / FRED",
      live,
      crossCheck,
    },
    regions,
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out, null, 2) + "\n");
  console.log(`✓ wrote ${Object.keys(regions).length} regions → ${OUT} (as of ${out.meta.asOfLabel})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
