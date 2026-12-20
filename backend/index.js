const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");

const https = require("https");
const express = require("express");
const cors = require("cors");
const serverless = require("serverless-http");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, PutCommand, QueryCommand } = require("@aws-sdk/lib-dynamodb");

const app = express();
app.use(cors());
app.use(express.json());

const REGION = process.env.AWS_REGION || "ap-south-1";
const TABLE_NAME = process.env.DYNAMODB_TABLE || "WinterShieldCheckIns";
const WAQI_TOKEN = (process.env.WAQI_TOKEN || "").trim();
const OVERPASS_URL = (process.env.OVERPASS_URL || "https://overpass-api.de").trim();

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

// ---------- helpers ----------
function httpsRequest(url, options = {}, postData = null, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const headers = {
      "User-Agent": "ClearAirWindow-Lambda/1.0",
      ...(options.headers || {}),
    };
    if (postData && !headers["Content-Length"]) {
      headers["Content-Length"] = Buffer.byteLength(postData);
    }
    const req = https.request(
      url,
      { method: options.method || "GET", headers, timeout: timeoutMs },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode >= 400) {
            return reject(new Error(`HTTP ${res.statusCode} from ${url.split("?")[0]}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            const snippet = body.slice(0, 150).replace(/\s+/g, " ");
            reject(new Error(`Invalid JSON (${snippet}) from ${url.split("?")[0]}`));
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timed out"));
    });
    req.on("error", reject);
    if (postData) req.write(postData);
    req.end();
  });
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1),
    dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Number((6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));
}

async function geocodeCity(cityInput) {
  const city = (cityInput || "Baramati").trim();
  const baseUrl = ["https://geocoding-api.", "open-meteo.com", "/v1/search"].join("");
  const fullUrl = `${baseUrl}?name=${encodeURIComponent(city)}&count=1&countryCode=IN`;
  const geo = await httpsRequest(fullUrl, {}, null, 4500);
  const results = Array.isArray(geo.results) ? geo.results : [];
  return results.length > 0 ? results[0] : null;
}

async function searchNominatim(queryText, limit = 1) {
  const baseUrl = ["https://nominatim.", "openstreetmap.org", "/search"].join("");
  const fullUrl = `${baseUrl}?format=json&limit=${limit}&countrycodes=in&q=${encodeURIComponent(queryText)}`;
  return httpsRequest(fullUrl, {}, null, 5000);
}

// ---------- 1. Where is the pitch? ----------
async function locatePitch(cityInput, groundName, hint = {}) {
  const town = await geocodeCity(cityInput);
  if (!town) throw new Error(`Location "${(cityInput || "Baramati").trim()}" not found.`);

  let pitch = {
    name: `${town.name} (town centre)`,
    lat: Number(town.latitude),
    lon: Number(town.longitude),
    exact: false,
  };

  const hLat = Number(hint.lat),
    hLon = Number(hint.lon);
  if (
    groundName &&
    groundName.trim() &&
    Number.isFinite(hLat) &&
    Number.isFinite(hLon) &&
    haversineKm(town.latitude, town.longitude, hLat, hLon) <= 40
  ) {
    return {
      townName: town.name,
      pitch: { name: groundName.trim(), lat: hLat, lon: hLon, exact: true },
    };
  }

  if (groundName && groundName.trim()) {
    try {
      const r = await searchNominatim(`${groundName.trim()}, ${town.name}, India`, 1);
      if (Array.isArray(r) && r.length > 0) {
        const lat = Number(r[0].lat),
          lon = Number(r[0].lon);
        if (haversineKm(town.latitude, town.longitude, lat, lon) <= 40) {
          pitch = { name: groundName.trim(), lat, lon, exact: true };
        }
      }
    } catch (e) {
      console.warn("Nominatim failed:", e.message);
    }
  }
  return { townName: town.name, pitch };
}
// ---------- Official Indian CPCB NAQI Converter ----------
function pm25ToIndianNaqi(pm25) {
  const c = Number(pm25);
  if (!Number.isFinite(c) || c < 0) return null;
  const bps = [
    { cLow: 0, cHigh: 30, iLow: 0, iHigh: 50 },
    { cLow: 30, cHigh: 60, iLow: 51, iHigh: 100 },
    { cLow: 60, cHigh: 90, iLow: 101, iHigh: 200 },
    { cLow: 90, cHigh: 120, iLow: 201, iHigh: 300 },
    { cLow: 120, cHigh: 250, iLow: 301, iHigh: 400 },
    { cLow: 250, cHigh: 500, iLow: 401, iHigh: 500 },
  ];
  for (const b of bps) {
    if (c <= b.cHigh) {
      return Math.round(((b.iHigh - b.iLow) / (b.cHigh - b.cLow)) * (c - b.cLow) + b.iLow);
    }
  }
  return 500;
}

function usAqiToIndianNaqi(usAqi) {
  const a = Number(usAqi);
  if (!Number.isFinite(a)) return 150;
  let ug = a <= 50 ? (a / 50) * 12
         : a <= 100 ? 12 + ((a - 50) / 50) * 23.4
         : a <= 150 ? 35.4 + ((a - 100) / 50) * 20
         : a <= 200 ? 55.4 + ((a - 150) / 50) * 95
         : 150.4 + ((a - 200) / 100) * 100;
  return pm25ToIndianNaqi(ug) ?? Math.round(a);
}
// 1. Add PM10 Indian NAQI table + take the max sub-index (official CPCB rule)
function pm10ToIndianNaqi(pm10) {
  const c = Number(pm10);
  if (!Number.isFinite(c) || c < 0) return null;
  const bps = [
    { cLow: 0, cHigh: 50, iLow: 0, iHigh: 50 },
    { cLow: 50, cHigh: 100, iLow: 51, iHigh: 100 },
    { cLow: 100, cHigh: 250, iLow: 101, iHigh: 200 },
    { cLow: 250, cHigh: 350, iLow: 201, iHigh: 300 },
    { cLow: 350, cHigh: 430, iLow: 301, iHigh: 400 },
    { cLow: 430, cHigh: 600, iLow: 401, iHigh: 500 },
  ];
  for (const b of bps) {
    if (c <= b.cHigh) {
      return Math.round(((b.iHigh - b.iLow) / (b.cHigh - b.cLow)) * (c - b.cLow) + b.iLow);
    }
  }
  return 500;
}

// Convert WAQI individual US sub-indices (iaqi.pm25.v / iaqi.pm10.v) to Indian NAQI
function waqiFeedToIndianNaqi(feedData) {
  const usPm25 = Number(feedData?.iaqi?.pm25?.v);
  const usPm10 = Number(feedData?.iaqi?.pm10?.v);
  const rawOverall = Number(feedData?.aqi);

  const subIndices = [];

  if (Number.isFinite(usPm25)) {
    const ug25 =
      usPm25 <= 50 ? (usPm25 / 50) * 9
      : usPm25 <= 100 ? 9 + ((usPm25 - 50) / 50) * 26.4
      : usPm25 <= 150 ? 35.4 + ((usPm25 - 100) / 50) * 20
      : usPm25 <= 200 ? 55.4 + ((usPm25 - 150) / 50) * 70
      : 125.4 + ((usPm25 - 200) / 100) * 100;
    const naqi25 = pm25ToIndianNaqi(ug25);
    if (naqi25 !== null) subIndices.push(naqi25);
  }

  if (Number.isFinite(usPm10)) {
    const ug10 =
      usPm10 <= 50 ? (usPm10 / 50) * 54
      : usPm10 <= 100 ? 54 + ((usPm10 - 50) / 50) * 100
      : usPm10 <= 150 ? 154 + ((usPm10 - 100) / 50) * 100
      : usPm10 <= 200 ? 254 + ((usPm10 - 150) / 50) * 100
      : 354 + ((usPm10 - 200) / 100) * 70;
    const naqi10 = pm10ToIndianNaqi(ug10);
    if (naqi10 !== null) subIndices.push(naqi10);
  }

  if (subIndices.length > 0) return Math.max(...subIndices);
  return usAqiToIndianNaqi(rawOverall);
}
// ---------- 2. Real air stations near the pitch (WAQI) ----------
async function nearbyStations(lat, lon) {
  if (!WAQI_TOKEN) throw new Error("WAQI_TOKEN not set");
  const d = 0.35;
  const waqiBase = ["https://api.", "waqi.info"].join("");
  const url = `${waqiBase}/map/bounds/?latlng=${lat - d},${lon - d},${lat + d},${lon + d}&networks=all&token=${WAQI_TOKEN}`;
  const res = await httpsRequest(url, {}, null, 6000);
  if (res.status !== "ok" || !Array.isArray(res.data)) throw new Error("WAQI map error");

  const nearest = res.data
    .filter((s) => Number.isFinite(Number(s.aqi)) && s.lat && s.lon)
    .map((s) => ({
      uid: s.uid,
      name: (s.station?.name || "Air station").trim(),
      lat: Number(s.lat),
      lon: Number(s.lon),
      distanceKm: haversineKm(lat, lon, Number(s.lat), Number(s.lon)),
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, 5);

  const settled = await Promise.allSettled(
    nearest.map(async (st) => {
      const f = await httpsRequest(`${waqiBase}/feed/@${st.uid}/?token=${WAQI_TOKEN}`, {}, null, 6000);
      if (f.status !== "ok") throw new Error("feed error");
      const t = f.data?.time?.iso
        ? Date.parse(f.data.time.iso)
        : f.data?.time?.v
        ? f.data.time.v * 1000
        : NaN;
      const mins = Number.isNaN(t) ? null : Math.max(0, Math.round((Date.now() - t) / 60000));
            const rawUsAqi = Math.round(Number(f.data?.aqi));
      if (!Number.isFinite(rawUsAqi) || mins === null) throw new Error("incomplete feed");
      const aqi = waqiFeedToIndianNaqi(f.data);
      return { ...st, aqi, rawUsAqi, pm25: f.data?.iaqi?.pm25?.v ?? null, lastReportedMins: mins };

    })
  );
  const ok = settled.filter((s) => s.status === "fulfilled").map((s) => s.value);
  console.log(`Stations: ${res.data.length} in area, ${nearest.length} nearest tried, ${ok.length} usable`);
  settled.forEach((s) => {
    if (s.status === "rejected") console.warn("Station dropped:", s.reason?.message);
  });
  return ok;
}

function blendStations(list) {
  const items = list.map((g) => {
    const hours = g.lastReportedMins / 60;
    const agePenalty = Math.pow(1 + hours, 2.5);
    const distPenalty = Math.pow(1 + g.distanceKm / 2, 2);
    return { g, weight: 1 / (distPenalty * agePenalty) };
  });
  const total = items.reduce((a, x) => a + x.weight, 0);
  items.forEach((x) => {
    x.share = x.weight / total;
    x.g.weightPct = Math.round(x.share * 100);
  });

  const mean = items.reduce((a, x) => a + x.share * x.g.reportedAqi, 0);
  const spread = Math.sqrt(
    items.reduce((a, x) => a + x.share * Math.pow(x.g.reportedAqi - mean, 2), 0)
  );
  const avgUnc = items.reduce((a, x) => a + x.share * x.g.uncertainty, 0);
  const doubt = Math.round(Math.sqrt(spread * spread + avgUnc * avgUnc));
  const aqi = Math.round(mean);
  const sorted = [...items].sort((a, b) => b.share - a.share);
  const main = sorted[0].g;
  return {
    aqi,
    doubt,
    spread: Math.round(spread),
    worstCase: aqi + doubt,
    stationsUsed: list.length,
    mainName: main.name,
    scale: "Indian NAQI",
  };
}


function describe(st) {
  const hrs = st.lastReportedMins / 60;
  const age = st.lastReportedMins < 60 ? `${st.lastReportedMins} min ago` : `${hrs.toFixed(1)} hr ago`;
  if (st.distanceKm <= 5 && st.lastReportedMins <= 45)
    return `This station is only ${st.distanceKm} km from your ground and reported ${age}, so you can trust it.`;
  if (st.lastReportedMins > 90)
    return `Last reported ${age} from ${st.distanceKm} km away. Real smog now could be quite different.`;
  return `Reported ${age} from ${st.distanceKm} km away. A fair guide, but not right at the pitch.`;
}

// ---------- 3. Weather + hourly shape (Open-Meteo, IST) ----------
async function modelData(lat, lon) {
  const aqBase = ["https://air-quality-api.", "open-meteo.com", "/v1/air-quality"].join("");
  const wBase = ["https://api.", "open-meteo.com", "/v1/forecast"].join("");
  const aqUrl = `${aqBase}?latitude=${lat}&longitude=${lon}&current=us_aqi,pm2_5&hourly=us_aqi&forecast_days=1&timezone=Asia%2FKolkata`;
  const wUrl = `${wBase}?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m&timezone=Asia%2FKolkata`;
  const [a, w] = await Promise.allSettled([
    httpsRequest(aqUrl, {}, null, 5000),
    httpsRequest(wUrl, {}, null, 5000),
  ]);
  return {
    air: a.status === "fulfilled" ? a.value : null,
    weather: w.status === "fulfilled" ? w.value : null,
  };
}

function buildHourlySlots(modelHourly, modelNow, anchorAqi) {
  const cfg = [
    { i: 6, time: "6:30 AM", kind: "early" },
    { i: 8, time: "8:30 AM", kind: "early" },
    { i: 10, time: "10:30 AM", kind: "day" },
    { i: 13, time: "1:00 PM", kind: "day" },
    { i: 16, time: "4:30 PM", kind: "eve" },
  ];
  const convertedModelNow = Number.isFinite(modelNow) ? usAqiToIndianNaqi(modelNow) : null;
  const offset =
    Number.isFinite(convertedModelNow) && Number.isFinite(anchorAqi)
      ? Math.max(-100, Math.min(100, anchorAqi - convertedModelNow))
      : 0;

  return cfg.map(({ i, time, kind }) => {
    const raw = Array.isArray(modelHourly) ? usAqiToIndianNaqi(modelHourly[i]) : undefined;
    const aqi = Math.max(20, Math.round((Number.isFinite(raw) ? raw : anchorAqi ?? 150) + offset));
    const safe = aqi <= 200; // Indian NAQI: <= 100 Satisfactory, 101-200 Moderate (playable)
    let status, note;
    if (aqi <= 100) {
      status = "Satisfactory air";
      note = "Good to satisfactory air. Fine for full nets and fielding.";
    } else if (safe) {
      status = "Moderate window";
      note = "Playable window—keep high-intensity sprints moderate.";
    } else if (kind === "early") {
      status = "Foggy, go easy";
      note = "Cold morning air traps smog. Light warm-up only.";
    } else if (kind === "eve") {
      status = "Air getting heavy";
      note = "Smog builds again at sunset. Keep it short.";
    } else {
      status = "Poor air";
      note = "Poor Indian NAQI (>200). Keep sessions short.";
    }
    return { time, aqi, status, safe, note };
  });
}



async function loadVolatility(city) {
  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND SK >= :since",
        ExpressionAttributeValues: { ":pk": `CITY#${String(city).toLowerCase()}`, ":since": `R#${since}` },
        Limit: 500,
      })
    );
    const byUid = {};
    for (const it of r.Items || []) {
      const k = String(it.stationUid);
      if (!byUid[k]) byUid[k] = [];
      byUid[k].push({ t: Date.parse(it.ingestedAt), a: Number(it.aqi) });
    }
    const out = {};
    for (const [uid, arr] of Object.entries(byUid)) {
      arr.sort((x, y) => x.t - y.t);
      const rates = [];
      for (let i = 1; i < arr.length; i++) {
        const h = (arr[i].t - arr[i - 1].t) / 3600000;
        if (h >= 0.5 && h <= 6) rates.push(Math.abs(arr[i].a - arr[i - 1].a) / h);
      }
      if (rates.length >= 3)
        out[uid] = { perHour: rates.reduce((a, b) => a + b, 0) / rates.length, n: rates.length };
    }
    return out;
  } catch (e) {
    console.warn("Volatility lookup failed:", e.message);
    return {};
  }
}

// ---------- routes ----------
app.get("/", (req, res) =>
  res.json({ status: "ClearAir Window Backend Running", region: REGION })
);

app.get("/api/grounds", async (req, res) => {
  const city = String(req.query.city || "Baramati").trim();

  try {
    const town = await geocodeCity(city);
    if (!town) return res.status(404).json({ error: `Location "${city}" not found.`, grounds: [] });

    const centerLat = Number(town.latitude);
    const centerLon = Number(town.longitude);
    const cityCoordinates = { lat: centerLat, lon: centerLon };

    try {
      const overpassQuery = `[out:json][timeout:10];(node["sport"="cricket"](around:15000,${centerLat},${centerLon});way["sport"="cricket"](around:15000,${centerLat},${centerLon});way["leisure"="pitch"]["sport"="cricket"](around:15000,${centerLat},${centerLon});way["leisure"="stadium"](around:15000,${centerLat},${centerLon}););out center 15;`;
      const postBody = "data=" + encodeURIComponent(overpassQuery);

      const ovRes = await httpsRequest(
        OVERPASS_URL,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "*/*",
            "User-Agent": "PostmanRuntime/7.36.0",
          },
        },
        postBody,
        9000
      );

      const seen = new Set();
      const grounds = [];
      for (const el of ovRes.elements || []) {
        const tags = el.tags || {};
        const name = (tags.name || tags["name:en"] || "").trim();
        const lat = Number(el.lat ?? el.center?.lat);
        const lon = Number(el.lon ?? el.center?.lon);
        if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        grounds.push({
          osmId: el.id,
          name,
          lat: Number(lat.toFixed(6)),
          lon: Number(lon.toFixed(6)),
          type: tags.leisure || tags.sport || "overpass",
          distanceFromCityKm: haversineKm(centerLat, centerLon, lat, lon),
        });
      }

      if (grounds.length > 0) {
        grounds.sort((a, b) => a.distanceFromCityKm - b.distanceFromCityKm);
        return res.json({
          city: town.name,
          cityCoordinates,
          count: grounds.length,
          grounds: grounds.slice(0, 10),
          source: "overpass",
        });
      }
    } catch (ovErr) {
      console.warn("Overpass fallback reason:", ovErr.message);
    }

    const nomRes = await searchNominatim(`cricket ground, ${town.name}, India`, 5);

    const fallbackGrounds = (Array.isArray(nomRes) ? nomRes : [])
      .map((item) => {
        const lat = Number(item.lat);
        const lon = Number(item.lon);
        const rawTitle = item.name || (item.display_name ? item.display_name.split(",")[0] : "");
        return {
          osmId: item.osm_id,
          name: (rawTitle || "Cricket ground").trim(),
          lat,
          lon,
          type: "nominatim",
distanceFromCityKm: haversineKm(centerLat, centerLon, lat, lon),
};
})
.filter((g) => g.distanceFromCityKm <= 35)
.sort((a, b) => a.distanceFromCityKm - b.distanceFromCityKm);
return res.json({
city: town.name,
cityCoordinates,
count: fallbackGrounds.length,
grounds: fallbackGrounds,
source: "nominatim-fallback",
});
} catch (err) {
return res.status(500).json({ error: err.message, grounds: [] });
}
});
app.post("/api/analyze", async (req, res) => {
  const startMs = Date.now();
  const { city = "Baramati", groundName = "", lat, lon, skinCondition = "Team practice" } = req.body || {};

  try {
    const { townName, pitch } = await locatePitch(city, groundName, { lat, lon });

    let stations = [];
    try {
      stations = await nearbyStations(pitch.lat, pitch.lon);
    } catch (e) {
      console.warn("Station lookup failed:", e.message);
    }

    const model = await modelData(pitch.lat, pitch.lon);
    const temp = Math.round(model.weather?.current?.temperature_2m ?? 24);
    const humidity = Math.round(model.weather?.current?.relative_humidity_2m ?? 34);
    const modelNow = model.air?.current?.us_aqi;

    let grounds, source;
    if (stations.length) {
      source = "stations";
      const vol = await loadVolatility(city);
      grounds = stations.map((st) => {
        const v = vol[String(st.uid)];
        const perHour = v ? v.perHour : 6;
        const uncertainty = Math.round(st.distanceKm * 1.5 + (st.lastReportedMins / 60) * perHour);
        const uncertaintyBasis = v
          ? `Measured: this station usually moves about ${Math.round(perHour)} AQI per hour (from ${v.n} saved changes)`
          : "Estimated: assumed 6 AQI change per hour (not enough saved history yet)";
        return {
          uncertaintyBasis,
          name: st.name,
          kind: "Air station",
          lat: st.lat,
          lon: st.lon,
          reportedAqi: st.aqi,
          adjustedAqi: st.aqi + uncertainty,
          pm25: st.pm25,
          distanceKm: st.distanceKm,
          lastReportedMins: st.lastReportedMins,
          uncertainty,
          verdict: describe(st),
        };
      });
    } else {
      source = "model";
      const modelPm25 = model.air?.current?.pm2_5;
      const aqi =
        pm25ToIndianNaqi(modelPm25) ??
        (Number.isFinite(modelNow) ? usAqiToIndianNaqi(modelNow) : 130);
      grounds = [
        {
          name: `Area estimate near ${pitch.name}`,
          kind: "Computer model",
          lat: pitch.lat,
          lon: pitch.lon,
          reportedAqi: aqi,
          adjustedAqi: aqi + 25,
          pm25: model.air?.current?.pm2_5 != null ? Math.round(model.air.current.pm2_5) : null,
          distanceKm: 11,
          lastReportedMins: 30,
          uncertainty: 25,
          verdict:
            "No air station was found near this ground, so this is a computer-model estimate for the wider area.",
          recommended: false,
        },
      ];
    }

    let estimate;
    if (source === "stations") {
      estimate = blendStations(grounds);
      grounds.sort((a, b) => b.weightPct - a.weightPct);
    } else {
      const firstGround = grounds[0];
      estimate = {
        aqi: firstGround.reportedAqi,
        doubt: 25,
        spread: 0,
        worstCase: firstGround.reportedAqi + 25,
        stationsUsed: 0,
        mainName: firstGround.name,
      };
      firstGround.weightPct = 100;
    }
    const best = grounds[0];

        const hourlySlots = buildHourlySlots(model.air?.hourly?.us_aqi, modelNow, estimate.aqi);
    const safe = hourlySlots.filter((s) => s.safe);
    const cleanestSlot = [...hourlySlots].sort((a, b) => a.aqi - b.aqi)[0];
    const bestWindow = safe.length
      ? (safe.length === 1 ? `${safe[0].time} (AQI ${safe[0].aqi})` : `${safe[0].time} – ${safe[safe.length - 1].time}`)
      : `Least smoggy at ${cleanestSlot.time} (AQI ${cleanestSlot.aqi})`;


    const captainSummary =
      source === "stations"
        ? grounds.length > 1
          ? `For ${pitch.name} we blended ${grounds.length} nearby stations. Close, fresh readings count most: ${best.name} (${best.distanceKm} km away) carries ${best.weightPct}% of the estimate. Estimated AQI is ${estimate.aqi}, up to ${estimate.worstCase} in the worst case.`
          : `Only one station is near ${pitch.name}: ${best.name}, ${best.distanceKm} km away. Treat the AQI of ${estimate.aqi} as a guide.`
        : `No air station is near ${pitch.name}. This is a model estimate, so check the sky and smell before a hard session.`;

    return res.json({
      campus: townName,
      pitchName: pitch.name,
      pitchExact: pitch.exact,
      pitchCoordinates: { lat: pitch.lat, lon: pitch.lon },
      source,
      temp,
      humidity,
      baseAqi: estimate.aqi,
      estimate,
      bestGroundName: pitch.name,
      bestWindow,
      captainSummary,
      grounds,
      hourlySlots,
      session: skinCondition,
      telemetry: { weatherMs: Date.now() - startMs },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message, telemetry: { weatherMs: Date.now() - startMs } });
  }
});

app.post("/api/checkins", async (req, res) => {
  const dbStart = Date.now();
  try {
    const {
      userId = "captain_default",
      city = "Baramati",
      skinCondition = "Team practice",
      stressScore = 0,
      stressLabel = "High Confidence",
      weather = {},
      routineType = "10:30 AM – 2:00 PM",
    } = req.body || {};
    const createdAt = new Date().toISOString();
    const item = {
      PK: `USER#${userId}`,
      SK: `CHECKIN#${createdAt}`,
      city,
      skinCondition,
      stressScore,
      stressLabel,
      weather,
      routineType,
      createdAt,
    };
    await docClient.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
    return res.json({ saved: true, item, dbMs: Date.now() - dbStart });
  } catch (err) {
    return res.status(500).json({ saved: false, error: err.message, dbMs: Date.now() - dbStart });
  }
});

app.get("/api/checkins", async (req, res) => {
  try {
    const userId = req.query.userId || "captain_default";
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: { ":pk": `USER#${userId}`, ":skPrefix": "CHECKIN#" },
        ScanIndexForward: false,
      })
    );
    return res.json({ records: result.Items || [] });
  } catch (err) {
    return res.status(500).json({ records: [], error: err.message });
  }
});

// ---------- EventBridge: hourly ingest of real station readings ----------
async function ingest() {
  const cities = (process.env.INGEST_CITIES || "Nagpur,Pune,Mumbai,Delhi,Baramati")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const now = new Date().toISOString();
  const expiresAt = Math.floor(Date.now() / 1000) + 7 * 86400;
  let saved = 0;

  await Promise.allSettled(
    cities.map(async (city) => {
      const { pitch } = await locatePitch(city, "");
      const stations = await nearbyStations(pitch.lat, pitch.lon);
      for (const st of stations) {
        await docClient.send(
          new PutCommand({
            TableName: TABLE_NAME,
            Item: {
              PK: `CITY#${city.toLowerCase()}`,
              SK: `R#${now}#${st.uid}`,
              city,
              stationName: st.name,
              stationUid: st.uid,
              aqi: st.aqi,
              pm25: st.pm25,
              distanceKm: st.distanceKm,
              lastReportedMins: st.lastReportedMins,
              ingestedAt: now,
              expiresAt,
            },
          })
        );
        saved++;
      }
    })
  );
  console.log(`Ingest done: ${saved} readings for ${cities.join(", ")}`);
  return { ingested: saved, cities };
}

app.get("/api/history", async (req, res) => {
  try {
    const city = String(req.query.city || "Nagpur").toLowerCase();
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND SK >= :since",
        ExpressionAttributeValues: { ":pk": `CITY#${city}`, ":since": `R#${since}` },
        Limit: 300,
      })
    );
    const records = (result.Items || []).map((r) => ({
      stationName: r.stationName,
      aqi: r.aqi,
      time: r.ingestedAt,
      distanceKm: r.distanceKm,
    }));
    const lastIngestAt = records.length ? records[records.length - 1].time : null;
    return res.json({ records, lastIngestAt });
  } catch (err) {
    return res.status(500).json({ records: [], lastIngestAt: null, error: err.message });
  }
});

const httpHandler = serverless(app);
module.exports.handler = async (event, context) => {
  if (event && (event.source === "aws.events" || event["detail-type"] === "Scheduled Event")) {
    return ingest();
  }
  return httpHandler(event, context);
};
