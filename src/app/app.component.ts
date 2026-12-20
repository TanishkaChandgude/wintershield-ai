import { Component, OnInit } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import * as L from 'leaflet';

export interface GroundTarget {
  name: string;
  lat?: number;
  lon?: number;
}

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.css']
})
export class AppComponent implements OnInit {
  private readonly baseUrl = 'https://e9pjo53j66.execute-api.ap-south-1.amazonaws.com'; // no trailing slash
  private readonly nominatimUrl = 'https://nominatim.openstreetmap.org/search';
  private compareRunId = 0;

  screen: 'home' | 'results' | 'logs' = 'home';
  activeTab: 'grounds' | 'hourly' = 'grounds';
  showAwsModal = false;
  loading = false;
  savingLog = false;
  savedToast = false;

  flakes = Array.from({ length: 18 }, (_, i) => ({
    left: (i * 37) % 100,
    size: 6 + (i % 4) * 3,
    delay: (i * 1.3) % 10,
    dur: 9 + (i % 5) * 3
  }));

  campus = 'Nagpur';
  quickCampuses = ['Nagpur', 'Pune', 'Mumbai', 'Delhi'];
  sessionType = 'Morning Nets (6–9 AM)';
  sessions = [
    { label: 'Morning Nets (6–9 AM)', icon: '🌅', desc: 'Bowling spells & cardio' },
    { label: 'Midday Drills (10 AM–1 PM)', icon: '☀️', desc: 'Fielding & batting practice' },
    { label: 'Afternoon Match (3–6 PM)', icon: '🏏', desc: 'Full 20-over squad match' },
    { label: 'Fitness & Sprints', icon: '⚡', desc: 'Hard breathing, clean air matters' }
  ];

  collegeName = '';
  errorMsg = '';
  dataNote = '';
  comparisonNote = '';

  history: { time: string; aqi: number }[] = [];
  lastSync = '';

  resultData: any = null;
  savedLogs: any[] = [];

  constructor(private http: HttpClient) {}

   ngOnInit() {
    const h = new Date().getHours();
    if (h >= 18) this.sessionType = 'Fitness & Sprints';
    else if (h >= 13) this.sessionType = 'Afternoon Match (3–6 PM)';
    else if (h >= 9) this.sessionType = 'Midday Drills (10 AM–1 PM)';
    else this.sessionType = 'Morning Nets (6–9 AM)';

    this.loadSavedLogs();
    this.initCaptainGps();
  }


  // ---------- Plain-language helpers ----------
 aqiInfo(aqi: number) {
  if (aqi <= 50) return { text: 'Good to play', cls: 'good', emoji: '😀' };
  if (aqi <= 100) return { text: 'Satisfactory, safe to play', cls: 'good', emoji: '🙂' };
  if (aqi <= 200) return { text: 'Moderate, go easy', cls: 'mid', emoji: '😐' };
  if (aqi <= 300) return { text: 'Poor air, short sessions', cls: 'high', emoji: '😷' };
  return { text: 'Very poor / unsafe, skip outdoors', cls: 'bad', emoji: '🚫' };
}

  ago(mins: number | null) {
    if (mins == null) return 'time unknown';
    if (mins < 60) return `${mins} min ago`;
    const h = mins / 60;
    if (h >= 48) return `${Math.round(h / 24)} days ago`;
    return `${h.toFixed(h % 1 === 0 ? 0 : 1)} hr ago`;
  }

     
  get modeBadge(): 'LIVE NOW' | 'FORECAST' | 'TOMORROW FORECAST' {
    const h = new Date().getHours() + new Date().getMinutes() / 60;
    const windows: Record<string, [number, number]> = {
      'Morning Nets (6–9 AM)': [6, 9],
      'Midday Drills (10 AM–1 PM)': [10, 13],
      'Afternoon Match (3–6 PM)': [15, 18]
    };
    const w = windows[this.sessionType];
    if (!w) return 'LIVE NOW';
    if (h > w[1]) return 'TOMORROW FORECAST';
    if (h >= w[0] - 1) return 'LIVE NOW';
    return 'FORECAST';
  }



  trustLevel(g: any) {
    if (g.lastReportedMins == null) {
      return { text: 'Age unknown', cls: 'stale', hint: 'This source does not say when it was updated. Treat it as a guess' };
    }
    if (g.lastReportedMins <= 45 && g.distanceKm <= 5) {
      return { text: 'Reliable', cls: 'good', hint: 'Close by and fresh' };
    }
    if (g.lastReportedMins <= 90 && g.distanceKm <= 10) {
      return { text: 'Fairly reliable', cls: 'mid', hint: 'Fresh, but not right at the pitch' };
    }
    if (g.distanceKm <= 5) {
      return { text: `${this.ago(g.lastReportedMins)} data`, cls: 'mid', hint: 'Close sensor, slightly older reading' };
    }
    return { text: 'Far sensor', cls: 'stale', hint: 'Far away from the pitch. Treat it as a guide' };
  }


  // ---------- Visual helpers ----------
  gaugeDash(aqi: number) {
    const c = 2 * Math.PI * 54;
    return `${(Math.min(aqi, 300) / 300) * c} ${c}`;
  }

  freshPct(mins: number | null) {
    if (mins == null) return 6;
    return Math.max(6, 100 - (Math.min(mins, 240) / 240) * 100);
  }

  radar(g: any, i: number) {
    const angle = [-60, 40, 160, 100, -140, 220][i % 6] * (Math.PI / 180);
    const r = 34 + (Math.min(g.distanceKm, 20) / 20) * 100;
    return { x: 150 + r * Math.cos(angle), y: 150 + r * Math.sin(angle) };
  }

  get bestGround() {
    return this.resultData?.grounds?.[0];
  }

  // ---------- Does the chosen session fit a clear window? ----------
  private slotHour(time: string) {
    const m = String(time).match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (!m) return NaN;
    let h = Number(m[1]) % 12;
    if (/pm/i.test(m[3])) h += 12;
    return h + Number(m[2]) / 60;
  }

  private sessionAdvice(slots: any[], bestWindow: string) {
    const ranges: Record<string, [number, number] | null> = {
      'Morning Nets (6–9 AM)':[6,9],
      'Midday Drills (10 AM–1 PM)':[10 , 13],
      'Afternoon Match (3–6 PM)':[15,18],
      'Fitness & Sprints': null
    };
    const range = ranges[this.sessionType];
    const hasWindow = slots.some((s) => s.safe);
    if (!slots.length) return '';

    if (!range) {
      return hasWindow
        ? `For hard training, the cleanest time today is ${bestWindow}.`
        : 'No clear window today for hard training. Keep it indoors or light.';
    }

    const nowHour = new Date().getHours() + new Date().getMinutes() / 60;

    // Case 1: Session already ended today (e.g., checking Morning Nets at 6:52 PM)
    if (nowHour > range[1]) {
      return `Today's ${this.sessionType} has ended. Showing live sensor rankings right now to help you pick a ground ahead of tomorrow.`;
    }

    // Case 2: Session is later today (e.g., checking Afternoon Match at 6:00 AM)
    const isFutureToday = nowHour < range[0] - 1;
    const prefix = isFutureToday ? 'Forecast for later today: ' : '';

    const inside = slots.filter((s) => {
      const h = this.slotHour(s.time);
      return h >= range[0] - 1 && h <= range[1] + 1;
    });
    if (!inside.length) return '';

    if (inside.every((s) => s.safe)) {
      return `${prefix}Your ${this.sessionType} fits a clear window${isFutureToday ? ' (re-check closer to match time for live readings)' : ''}.`;
    }

    const avg = Math.round(inside.reduce((a, s) => a + s.aqi, 0) / inside.length);
    return (
      `${prefix}Your ${this.sessionType} falls in a smoggy period (predicted AQI ~${avg}). ` +
      (hasWindow ? `A better time today: ${bestWindow}.` : 'There is no clear window today, so consider an indoor session.')
    );
  }

  // ---------- small promise helpers ----------
  private wait(ms: number) {
    return new Promise<void>((r) => setTimeout(r, ms));
  }

  private getJson(url: string, params?: HttpParams): Promise<{ data: any; status: number; ok: boolean }> {
    return new Promise((resolve) => {
      this.http.get<any>(url, { params, observe: 'response' }).subscribe({
        next: (res) => resolve({ data: res.body, status: res.status, ok: true }),
        error: (e) => {
          console.error('[ClearAir] API request failed:', {
            url,
            status: e.status ?? 0,
            message: e.message,
            backendError: e.error?.error || e.error
          });
          resolve({ data: null, status: e.status ?? 0, ok: false });
        }
      });
    });
  }

  private postAnalyze(body: any): Promise<any> {
    return new Promise((resolve) => {
      this.http.post<any>(`${this.baseUrl}/api/analyze`, body).subscribe({
        next: (r) => resolve(r),
        error: (e) => resolve({ _error: e })
      });
    });
  }

  private km(a1: number, o1: number, a2: number, o2: number) {
    const r = (d: number) => (d * Math.PI) / 180;
    const x =
      Math.sin(r(a2 - a1) / 2) ** 2 +
      Math.cos(r(a1)) * Math.cos(r(a2)) * Math.sin(r(o2 - o1) / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  // ---------- 1. Find real grounds (OpenStreetMap via the Lambda, with Nominatim fallback) ----------
  private async discoverGrounds(city: string): Promise<GroundTarget[]> {
    try {
      const { data: response, ok, status } = await this.getJson(
        `${this.baseUrl}/api/grounds`,
        new HttpParams().set('city', city)
      );

      if (!ok || !response || !Array.isArray(response.grounds)) {
        console.warn('[ClearAir] Ground finder gave no usable answer, trying Nominatim:', { status, response });
        return this.discoverViaNominatim(city);
      }
      if (response.cityCoordinates) {
  this.discoveredCityCoords = response.cityCoordinates;
}

      const rawCount = response.grounds.length;
      const grounds: GroundTarget[] = response.grounds
        .filter((g: any) => g?.name && Number.isFinite(Number(g.lat)) && Number.isFinite(Number(g.lon)))
        .map((g: any) => ({ name: String(g.name).trim(), lat: Number(g.lat), lon: Number(g.lon) }));

      console.log(
        '[ClearAir] Grounds discovered:',
        grounds.length,
        `(raw=${rawCount}, source=${response.source || 'lambda'})`
      );

      const hasOnlyGenericLabel =
        grounds.length === 1 && /^cricket ground$/i.test(grounds[0].name.trim());

      if (!grounds.length || (response.source === 'nominatim-fallback' && hasOnlyGenericLabel)) {
        const nom = await this.discoverViaNominatim(city);
        return nom.length ? nom : grounds;
      }
      return grounds;
    } catch (error) {
      console.error('[ClearAir] Ground discovery failed:', error);
      return this.discoverViaNominatim(city);
    }
  }
discoveredCityCoords: { lat: number; lon: number } | null = null;
  captainCoords = { lat: 18.1517, lon: 74.5777 };
captainLocationLabel = 'Campus Center';
selectedMapGround: any = null;
distanceToStadiumKm = 0;
private leafletMap: any;

initCaptainGps() {
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        this.captainCoords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        this.captainLocationLabel = 'Your GPS Location';
        if (this.selectedMapGround) this.selectGroundForMap(this.selectedMapGround);
      },
      () => {}
    );
  }
}

selectGroundForMap(ground: any) {
  if (!ground) return;
  this.selectedMapGround = ground;

  if (this.captainLocationLabel !== 'Your GPS Location' && this.resultData?.cityCoordinates) {
    this.captainCoords = {
      lat: this.resultData.cityCoordinates.lat,
      lon: this.resultData.cityCoordinates.lon,
    };
    this.captainLocationLabel = `${this.resultData.campus} Center`;
  }

  const destLat = Number(ground.lat ?? this.resultData?.pitchCoordinates?.lat);
  const destLon = Number(ground.lon ?? this.resultData?.pitchCoordinates?.lon);
  if (!Number.isFinite(destLat) || !Number.isFinite(destLon)) return;

  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(destLat - this.captainCoords.lat);
  const dLon = toRad(destLon - this.captainCoords.lon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(this.captainCoords.lat)) *
      Math.cos(toRad(destLat)) *
      Math.sin(dLon / 2) ** 2;
  this.distanceToStadiumKm = Number((6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));

  setTimeout(() => {
    const el = document.getElementById('captain-leaflet-map');
    if (!el) return;
    if (this.leafletMap) this.leafletMap.remove();

    const origin: [number, number] = [this.captainCoords.lat, this.captainCoords.lon];
    const dest: [number, number] = [destLat, destLon];

    this.leafletMap = L.map(el).setView(dest, 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap',
    }).addTo(this.leafletMap);

    L.circleMarker(origin, { radius: 8, color: '#38bdf8', fillColor: '#0284c7', fillOpacity: 1 })
      .addTo(this.leafletMap)
      .bindPopup(`<b>${this.captainLocationLabel}</b>`);

    L.circleMarker(dest, { radius: 10, color: '#22c55e', fillColor: '#16a34a', fillOpacity: 1 })
      .addTo(this.leafletMap)
      .bindPopup(`<b>🏏 ${ground.name}</b><br/>Distance: ${this.distanceToStadiumKm} km`)
      .openPopup();

    L.polyline([origin, dest], { color: '#38bdf8', weight: 4, dashArray: '6, 6' }).addTo(this.leafletMap);
    this.leafletMap.fitBounds(L.latLngBounds([origin, dest]), { padding: [30, 30] });
  }, 100);
}

  // Backup finder if the Lambda's ground search is unavailable or only returns a generic label
  private async discoverViaNominatim(city: string): Promise<GroundTarget[]> {
    const queries = [`cricket stadium in ${city}`, `cricket ground in ${city}`];
    const badExact = new Set(['cricket ground', 'ground', 'stadium', 'playground', 'pitch', 'sports ground']);
    const badWords = [
      'bullock', 'kabaddi', 'racing', 'swimming', 'tennis',
      'football', 'hockey', 'golf', 'badminton', 'basketball'
    ];
    const found: GroundTarget[] = [];

    for (let i = 0; i < queries.length && found.length < 3; i++) {
      if (i > 0) await this.wait(1100);
      const params = new HttpParams()
        .set('format', 'json')
        .set('limit', '10')
        .set('countrycodes', 'in')
        .set('accept-language', 'en')
        .set('q', queries[i]);

      const { data, ok } = await this.getJson(this.nominatimUrl, params);
      const places: any[] = ok && Array.isArray(data) ? data : [];

      for (const p of places) {
        const name = (p.name || (p.display_name || '').split(',')[0] || '').trim();
        const lower = name.toLowerCase();
        const sportsPlace =
          (p.class === 'leisure' && ['stadium', 'pitch', 'sports_centre', 'track'].includes(p.type)) ||
          (p.class === 'amenity' && ['college', 'university'].includes(p.type)) ||
          /cricket|stadium|maidan|gymkhana|ground|sports/i.test(name);
        const bad = badExact.has(lower) || badWords.some((w) => lower.includes(w));

        if (
          name.length > 4 &&
          sportsPlace &&
          !bad &&
          !found.some((f) => f.name.toLowerCase() === lower)
        ) {
          found.push({ name, lat: Number(p.lat), lon: Number(p.lon) });
        }
        if (found.length >= 3) break;
      }
    }
    return found;
  }

  // ---------- 2. Ask the Lambda for the stations and readings of each ground ----------
  async compareGrounds() {
    if (!this.campus.trim() || this.loading) return;
    const runId = ++this.compareRunId;
    this.loading = true;
    this.errorMsg = '';
    this.dataNote = '';
    this.comparisonNote = '';

    const city = this.campus.trim();
    const typed = this.collegeName.trim();

    try {
      const targets: GroundTarget[] = [];
      if (typed) targets.push({ name: typed });

      for (const n of await this.discoverGrounds(city)) {
        if (targets.length >= 4) break;
        const duplicate = targets.some(
          (t) =>
            t.name.toLowerCase() === n.name.toLowerCase() ||
            (t.lat !== undefined &&
              t.lon !== undefined &&
              n.lat !== undefined &&
              n.lon !== undefined &&
              this.km(t.lat, t.lon, n.lat, n.lon) < 0.25)
        );
        if (!duplicate) targets.push(n);
      }
      
      if (runId !== this.compareRunId) return;

      console.log('[ClearAir] grounds to check:', targets.map((x) => x.name));
      if (targets.length === 0) targets.push({ name: '' });

     // ---> REPLACE FROM HERE... <---
      const responses = await Promise.all(
        targets.map(async (g, i) => {
          if (i > 0) await this.wait(Math.min(i * 400, 1200));
          const res = await this.postAnalyze({
            city,
            groundName: g.name,
            lat: g.lat,
            lon: g.lon,
            skinCondition: this.sessionType
          });
          return { ...res, _targetLat: g.lat, _targetLon: g.lon };
        })
      );
      // ---> ...TO HERE <---

      if (runId !== this.compareRunId) return;
      this.finishLive(responses, city);
    } catch {
      if (runId !== this.compareRunId) return;
      this.loading = false;
      this.errorMsg = 'Something went wrong while loading live data. Please try again.';
    }
  }

  private finishLive(responses: any[], city: string) {
    const valid = responses.filter((r) => r && !r._error && Array.isArray(r.grounds) && r.grounds.length > 0);

    if (valid.length === 0) {
      const notFound = responses.some((r) => String(r?._error?.error?.error || '').includes('not found'));
      this.loading = false;
      this.errorMsg = notFound
        ? `We couldn't find "${city}". Try a nearby town or city.`
        : `Live air data isn't available right now, so there is nothing real to show. Please try again in a minute.`;
      return;
    }

    const exact = valid.filter((r) => r.pitchExact);
    const used = exact.length ? exact : [valid[0]];

    const seen = new Set<string>();
    const unique = used.filter((r) => {
      const k = (r.pitchName || '').toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    const mapped = unique.map((r: any) => {
      const st = r.grounds[0];
      const est = r.estimate || {
        aqi: st.reportedAqi,
        doubt: st.uncertainty,
        worstCase: st.adjustedAqi,
        stationsUsed: 1
      };
      const n = est.stationsUsed || 1;
      const isModel = r.source === 'model';

      return {
        name: r.pitchName || city,
        // ---> PASTE THESE 2 LINES RIGHT HERE <---
        lat: r._targetLat ?? r.pitchCoordinates?.lat ?? r.grounds?.[0]?.lat,
        lon: r._targetLon ?? r.pitchCoordinates?.lon ?? r.grounds?.[0]?.lon,
        // ---------------------------------------
        kind: isModel ? 'Computer model' : `Blend of ${n} station${n > 1 ? 's' : ''}`,
        stationName: st.name,
        aqi: est.aqi,
        worstCase: est.worstCase,
        distanceKm: st.distanceKm,
        lastReportedMins: st.lastReportedMins,
        uncertainty: est.doubt,
        note: isModel
          ? st.verdict || ''
          : `Mostly based on ${st.name} (${st.distanceKm} km away, updated ${this.ago(st.lastReportedMins)}).`,
        recommended: false,
        stations: (r.grounds || []).map((s: any) => ({
          name: s.name,
          aqi: s.reportedAqi,
          km: s.distanceKm,
          mins: s.lastReportedMins,
          unc: s.uncertainty,
          weight: s.weightPct ?? 0,
          basis: s.uncertaintyBasis || '',
          chosen: s === st
        })),
        _raw: r
      };
    });
    mapped.sort((a, b) => a.aqi - b.aqi);
    mapped[0].recommended = true;
    const best = mapped[0];
    const bestRaw = best._raw;

    const notes: string[] = [];
    const failed = responses.length - valid.length;
    if (failed > 0) {
      console.warn('[ClearAir] failed ground lookups:', responses.filter((r) => !r || r._error));
      notes.push(`${failed} ground${failed > 1 ? 's' : ''} could not be loaded right now. Try again in a minute.`);
    }
    if (!exact.length) {
      notes.push(
        `No cricket grounds were found on the map for ${city}, so this is the town-centre reading. Type your college or ground name above for a closer match.`
      );
    }
    if (exact.length && mapped.length < 3) {
      notes.push(
        `Only ${mapped.length} cricket ground${mapped.length > 1 ? 's are' : ' is'} mapped for ${city}. Type your own ground above to add another.`
      );
    }
    if (mapped.some((g) => g._raw.source === 'model')) {
      notes.push('No air station was found near some grounds. Those cards show a computer-model estimate, not a measured reading.');
    }
    this.dataNote = notes.join(' ');

    const stationNames = new Set(mapped.map((g) => g.stationName));
    this.comparisonNote =
      mapped.length > 1 && stationNames.size === 1
        ? `All ${mapped.length} grounds rely mostly on the same source (${best.stationName}), so their air estimates are close. They differ only in how far each ground is from it.`
        : '';

    const slots: any[] = bestRaw.hourlySlots || [];
    const safeSlots = slots.filter((s) => s.safe);
    const level: 'go' | 'caution' | 'avoid' =
  best.aqi > 300 || (best.aqi > 200 && !safeSlots.length)
    ? 'avoid'
    : best.aqi <= 100
      ? 'go'
      : 'caution';

    const second = mapped[1];
    const closeCall = second && second.worstCase - best.worstCase < 10;
    const headline =
      level === 'go'
        ? `Play at ${best.name}.`
        : level === 'caution'
          ? `Air is only so-so today. ${best.name} is the best option, so keep sessions short and light.`
          : `Air is poor to unsafe at every ground today. ${best.name} is the least smoggy, but we would move training indoors or wait for cleaner air.`;

    const detail =
      bestRaw.source === 'model'
        ? bestRaw.captainSummary
        : `We blended ${bestRaw.estimate?.stationsUsed ?? 1} nearby station(s), trusting close and fresh readings most: estimated AQI ${best.aqi}, up to ${best.worstCase} in the worst case. ${best.stationName} counts most, at ${best.distanceKm} km away and updated ${this.ago(best.lastReportedMins)}.` +
          (mapped.length > 1
            ? closeCall
              ? ' The grounds are close in air quality, so choose by convenience.'
              : " The other grounds score worse once their stations' distance and age are counted."
            : '');
    const summary = `${headline} ${detail}`;

    const verdict = {
      level,
      badge: level === 'go' ? '🏆 OUR PICK' : level === 'caution' ? '⚠️ BEST OF A POOR LOT' : '🚫 LEAST SMOGGY',
      sessionAdvice: this.sessionAdvice(slots, bestRaw.bestWindow)
    };

        const nowH = new Date().getHours() + new Date().getMinutes() / 60;
    const upcomingSlots = slots.filter((s) => this.slotHour(s.time) >= nowH - 0.5);
    const pool = upcomingSlots.length ? upcomingSlots : slots;
    const cleanest = [...pool].sort((a, b) => a.aqi - b.aqi)[0];
    const displayWindow = cleanest
      ? `${upcomingSlots.length ? '' : 'Tomorrow ~'}${cleanest.time} (AQI ${cleanest.aqi})`
      : bestRaw.bestWindow;


    this.resultData = {
      campus: city,
      cityCoordinates: this.discoveredCityCoords, // <-- Add this 1 line here too
      temp: bestRaw.temp ?? 0,
      humidity: bestRaw.humidity ?? 0,
      baseAqi: best.aqi,
      bestGroundName: best.name,
            bestWindow: displayWindow,
      captainSummary: summary,
      verdict,
      grounds: mapped,
      hourlySlots: bestRaw.hourlySlots || [],
      awsMetrics: {
        weatherLatencyMs: bestRaw.telemetry?.weatherMs || 0,
        eventBridgeSync: '',
        dbLatencyMs: bestRaw.telemetry?.dbMs ?? null
      }
    };

    this.loading = false;
    this.activeTab = 'grounds';
    this.screen = 'results';
    this.selectGroundForMap(this.resultData.grounds[0]);
    this.loadHistory();
  }


  
  // ---------- Saved hourly readings (EventBridge ingest) ----------
  loadHistory() {
    const city = this.campus.trim();
    if (!city) return;
    this.http.get<any>(`${this.baseUrl}/api/history`, { params: { city } }).subscribe({
      next: (res) => {
        const recs: any[] = res.records || [];
        const station = this.bestGround?.stationName || recs[0]?.stationName;
        this.history = recs
          .filter((r) => !station || r.stationName === station)
          .map((r) => ({ time: r.time, aqi: r.aqi }))
          .sort((a, b) => a.time.localeCompare(b.time));
        if (res.lastIngestAt) {
          this.lastSync = this.ago(Math.round((Date.now() - Date.parse(res.lastIngestAt)) / 60000));
        }
      },
      error: () => {
        this.history = [];
      }
    });
  }

  sparkPoints() {
    const v = this.history.map((h) => h.aqi);
    if (v.length < 2) return '';
    const max = Math.max(...v);
    const min = Math.min(...v);
    const span = Math.max(1, max - min);
    return v.map((a, i) => `${(i / (v.length - 1)) * 200},${46 - ((a - min) / span) * 40}`).join(' ');
  }

  // ---------- Save / load plans ----------
  lockPracticeSlot() {
    if (!this.resultData || this.savingLog) return;
    this.savingLog = true;

    const payload = {
      city: this.resultData.bestGroundName,
      skinCondition: this.sessionType,
      stressScore: Math.min(10, Math.round(this.resultData.baseAqi / 20)),
      stressLabel: 'High Confidence',
      weather: {
        tempC: this.resultData.temp,
        humidity: this.resultData.humidity,
        aqi: this.resultData.baseAqi
      },
      routineType: `Window: ${this.resultData.bestWindow}`
    };

    this.http.post<any>(`${this.baseUrl}/api/checkins`, payload).subscribe({
      next: (res) => {
        this.savingLog = false;
        if (res.dbMs != null) this.resultData.awsMetrics.dbLatencyMs = res.dbMs;
        this.triggerSavedToast();
        this.loadSavedLogs();
      },
      error: () => {
        this.savingLog = false;
        this.errorMsg = 'Could not save the plan. Please try again.';
      }
    });
  }

  loadSavedLogs() {
    this.http.get<any>(`${this.baseUrl}/api/checkins`).subscribe({
      next: (res) => {
        this.savedLogs = (res.records || []).map((r: any) => ({
          ground: r.city,
          date: r.createdAt
            ? new Date(r.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
            : 'Today',
          aqi: r.weather?.aqi ?? 0,
          temp: r.weather?.tempC ?? 0,
          session: r.skinCondition,
          window: r.routineType
        }));
      },
      error: () => (this.savedLogs = [])
    });
  }

  triggerSavedToast() {
    this.savedToast = true;
    setTimeout(() => (this.savedToast = false), 3000);
  }
}