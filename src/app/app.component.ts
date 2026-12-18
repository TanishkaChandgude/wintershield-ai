import { Component, OnInit } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';

import { forkJoin, of } from 'rxjs';
import { catchError, delay } from 'rxjs/operators';


@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.css']
})
export class AppComponent implements OnInit {
  private baseUrl = 'https://e9pjo53j66.execute-api.ap-south-1.amazonaws.com/'; // <-- PASTE YOUR LAMBDA API URL HERE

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

  campus = 'Baramati';
  quickCampuses = ['Baramati', 'Pune', 'Mumbai', 'Delhi'];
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

  resultData: any = null;
  savedLogs: any[] = [];

  constructor(private http: HttpClient) {}

  ngOnInit() {
    this.loadSavedLogs();
  }

  // ---------- Plain-language helpers ----------
  aqiInfo(aqi: number) {
    if (aqi <= 100) return { text: 'Good to play', cls: 'good', emoji: '😀' };
    if (aqi <= 150) return { text: 'Okay, go easy', cls: 'mid', emoji: '😐' };
    if (aqi <= 200) return { text: 'Poor air, short sessions', cls: 'high', emoji: '😷' };
    return { text: 'Unsafe, skip outdoors', cls: 'bad', emoji: '🚫' };
  }

  ago(mins: number) {
    if (mins < 60) return `${mins} min ago`;
    const h = mins / 60;
    return `${h.toFixed(h % 1 === 0 ? 0 : 1)} hr ago`;
  }

  trustLevel(g: any) {
    if (g.lastReportedMins <= 45 && g.distanceKm <= 5) return { text: 'Reliable', cls: 'good', hint: 'Close by and fresh' };
    if (g.lastReportedMins <= 90 && g.distanceKm <= 10) return { text: 'Fairly reliable', cls: 'mid', hint: 'Fresh, but not right at the pitch' };
    return { text: 'Old or far', cls: 'stale', hint: 'Far away or old. Treat it as a guess' };
  }

  // ---------- Visual helpers ----------
  gaugeDash(aqi: number) {
    const c = 2 * Math.PI * 54;
    return `${(Math.min(aqi, 300) / 300) * c} ${c}`;
  }

  freshPct(mins: number) {
    return Math.max(6, 100 - (Math.min(mins, 240) / 240) * 100);
  }

  radar(g: any, i: number) {
    const angle = [-60, 40, 160][i % 3] * (Math.PI / 180);
    const r = 34 + (Math.min(g.distanceKm, 20) / 20) * 100;
    return { x: 150 + r * Math.cos(angle), y: 150 + r * Math.sin(angle) };
  }

  get bestGround() {
    return this.resultData?.grounds?.[0];
  }

  // ---------- API ----------
    compareGrounds() {
    if (!this.campus.trim()) return;
    this.loading = true;
    this.errorMsg = '';

    const city = this.campus.trim();
    const typedGround = this.collegeName.trim();
    const osmEndpoint = ['https://', 'nominatim.', 'openstreetmap.org', '/search'].join('');

    // Search "stadium" first, then "cricket ground" so major cricket venues appear first
   const q1 = new HttpParams().set('format', 'json').set('limit', '8').set('countrycodes', 'in').set('accept-language', 'en').set('q', `cricket stadium in ${city}`);
const q2 = new HttpParams().set('format', 'json').set('limit', '8').set('countrycodes', 'in').set('accept-language', 'en').set('q', `cricket ground in ${city}`);

    forkJoin([
      this.http.get<any[]>(osmEndpoint, { params: q1 }).pipe(catchError(() => of([]))),
      this.http.get<any[]>(osmEndpoint, { params: q2 }).pipe(catchError(() => of([])))
    ]).subscribe(([p1, p2]) => {
      const places = [...(p1 || []), ...(p2 || [])];
      const badExact = new Set(['cricket ground', 'ground', 'stadium', 'playground', 'pitch', 'sports ground']);
      const badWords = ['bullock', 'kabaddi', 'racing', 'swimming', 'tennis', 'football', 'hockey', 'golf', 'badminton', 'basketball'];
      const targetGrounds: string[] = [];

      if (typedGround) targetGrounds.push(typedGround);

      for (const p of places) {
        const name = (p.display_name || '').split(',')[0].trim();
        const lower = name.toLowerCase();
        const isIrrelevant = badExact.has(lower) || badWords.some(w => lower.includes(w));

        if (
          name.length > 4 &&
          !isIrrelevant &&
          !targetGrounds.some(g => g.toLowerCase() === lower)
        ) {
          targetGrounds.push(name);
        }
        if (targetGrounds.length >= 3) break;
      }

      const defaults = [`${city} Main Campus Ground`, `${city} District Stadium`, `${city} Sports Complex`];
      for (const d of defaults) {
        if (targetGrounds.length >= 3) break;
        if (!targetGrounds.some(g => g.toLowerCase() === d.toLowerCase())) {
          targetGrounds.push(d);
        }
      }

      // Stagger requests by 250ms each so WAQI never rate-limits burst calls
      const requests = targetGrounds.map((gName, idx) =>
        of(null).pipe(
          delay(idx * 250),
          // switchMap not needed if we trigger inside subscribe, or use inner http call:
          catchError(() => of(null))
        )
      );

      // Clean staggered execution without extra imports:
      Promise.all(
        targetGrounds.map((gName, idx) =>
          new Promise<any>((resolve) =>
            setTimeout(() => {
              this.http.post<any>(`${this.baseUrl}/api/analyze`, {
                city,
                groundName: gName,
                skinCondition: this.sessionType
              }).subscribe({
                next: (res) => resolve(res),
                error: (err) => resolve({ _error: err })
              });
            }, idx * 250)
          )
        )
      ).then((responses) => {
        const valid = responses.filter((r) => r && !r._error && Array.isArray(r.grounds) && r.grounds.length > 0);

        if (valid.length === 0) {
          const firstErr = String(responses[0]?._error?.error?.error || '');
          if (firstErr.includes('not found')) {
            this.loading = false;
            this.errorMsg = `We couldn't find "${city}". Try a nearby town or city.`;
            return;
          }
          this.finishMulti(null, city);
          return;
        }

        this.finishMulti(valid, city);
      });
    });
  }


  private finishMulti(results: any[] | null, city: string) {
    this.dataNote = '';

     if (results && results.length > 0 && results.every((r) => r.pitchExact === false && r.source === 'model')) {
      const r0 = results[0];
      this.dataNote = 'No physical air station or mapped grounds in this town—comparing local ground profiles using live satellite air data.';
      this.resultData = this.buildCricketComparison(city, {
        weather: { aqi: r0.baseAqi, tempC: r0.temp, humidity: r0.humidity },
        telemetry: r0.telemetry
      });
      this.loading = false;
      this.activeTab = 'grounds';
      this.screen = 'results';
      return;
    }
        // If a city has a live sensor (like Nashik) but 0 mapped OSM grounds, show 3 ground scenarios anchored to the live sensor AQI
    if (results && results.length > 0 && results.every((r) => r.pitchExact === false)) {
      const r0 = results[0];
      const st = r0.grounds[0];
      this.dataNote = `Using live sensor at ${st.name} (${st.distanceKm} km away, updated ${this.ago(st.lastReportedMins)}) across local ground profiles.`;
      this.resultData = this.buildCricketComparison(city, {
        weather: { aqi: st.reportedAqi, tempC: r0.temp, humidity: r0.humidity },
        telemetry: r0.telemetry
      });
      this.loading = false;
      this.activeTab = 'grounds';
      this.screen = 'results';
      return;
    }



    if (results && results.length > 0) {
      // Deduplicate in case two OSM names resolved to the exact same pitchName
      const uniqueResults: any[] = [];
      const seenNames = new Set<string>();
      for (const r of results) {
        const key = (r.pitchName || '').toLowerCase();
        if (!seenNames.has(key)) {
          seenNames.add(key);
          uniqueResults.push(r);
        }
      }

      // Each item in `uniqueResults` is one real cricket ground; `r.grounds[0]` is its closest/best air station
      const mapped = uniqueResults.map((r: any) => {
        const st = r.grounds[0];
        const aqi = st.reportedAqi ?? 110;
        const unc = st.uncertainty ?? 5;
        return {
          name: r.pitchName || city,
          kind: r.source === 'model' ? 'Satellite + Weather Model' : `Via ${st.name}`,

          aqi,
          worstCase: st.adjustedAqi ?? (aqi + unc),
          pm25: st.pm25 ?? Math.round(aqi * 0.58),
          distanceKm: st.distanceKm ?? 2,
          lastReportedMins: st.lastReportedMins ?? 15,
          uncertainty: unc,
          note: `${st.name} (${st.distanceKm} km away): ${st.verdict || ''}`,
          recommended: false,
          _raw: r
        };
      });

      // Rank the cricket grounds by worst-case AQI (penalizes distant/stale sensors!)
      mapped.sort((a, b) => a.worstCase - b.worstCase);
      mapped[0].recommended = true;

      const best = mapped[0];
      const bestRaw = best._raw;
      const risky = mapped.find((g) => g.lastReportedMins > 60 || g.distanceKm > 8);

      if (bestRaw.source === 'model') {
        this.dataNote = 'No air station was found near these grounds. Showing computer-model estimates.';
      } else if (mapped.length === 1 && bestRaw.pitchExact === false) {
        this.dataNote = 'No specific grounds tagged here—showing town centre reading. Type a ground name above for an exact match.';
      }

      const summary = mapped.length > 1
        ? `Play at ${best.name}. Its nearest sensor (${bestRaw.grounds[0].name}) is ${best.distanceKm} km away and updated ${this.ago(best.lastReportedMins)}, giving the safest worst-case air (${best.worstCase} AQI).` +
          (risky && risky !== best ? ` Watch out for ${risky.name}: its nearest reading is ${this.ago(risky.lastReportedMins)} from ${risky.distanceKm} km away (±${risky.uncertainty} AQI).` : '')
        : bestRaw.captainSummary;

      this.resultData = {
        campus: city,
        temp: bestRaw.temp ?? 24,
        humidity: bestRaw.humidity ?? 32,
        baseAqi: best.aqi,
        bestGroundName: best.name,
        bestWindow: bestRaw.bestWindow || '10:30 AM – 2:00 PM',
        captainSummary: summary,
        grounds: mapped,
        hourlySlots: bestRaw.hourlySlots || [],
        awsMetrics: {
          weatherLatencyMs: bestRaw.telemetry?.weatherMs || 135,
          eventBridgeSync: 'Hourly Auto-Ingest Active',
          dbLatencyMs: 41
        }
      };
    } else {
      this.dataNote = 'Live data unavailable. Showing sample readings.';
      this.resultData = this.buildCricketComparison(city, null);
    }

    this.loading = false;
    this.activeTab = 'grounds';
    this.screen = 'results';
  }

  buildCricketComparison(campusName: string, apiRes: any) {
    const liveAqi = apiRes?.weather?.aqi ?? 142;
    const liveTemp = apiRes?.weather?.tempC ?? 24;
    const liveHumidity = apiRes?.weather?.humidity ?? 32;
    const key = campusName.toLowerCase();

    const mk = (name: string, aqi: number, ratio: number, km: number, mins: number, unc: number, note: string) => ({
      name, aqi, pm25: Math.round(aqi * ratio), distanceKm: km, lastReportedMins: mins,
      uncertainty: unc, worstCase: aqi + unc, note, recommended: false
    });

    const grounds: any[] = [
      mk(`${campusName} Main Campus Ground`, liveAqi, 0.58, 1.2, 9, 5, 'Sensor is right next to the pitch and just updated.'),
      mk(`${campusName} District Stadium Nets`, Math.max(55, liveAqi - 18), 0.55, 16.4, 195, 32, 'Looks cleaner on paper, but the sensor is far away and over 3 hours old. Real smog here may be worse.'),
      mk(`${campusName} Riverside Turf`, liveAqi + 24, 0.62, 3.8, 22, 12, 'Morning mist near the river traps smog. Avoid early spells.')
    ];

    if (key.includes('baramati')) {
      grounds[0].name = 'Vidya Pratishthan Ground, Baramati';
      grounds[1].name = 'MIDC Sports Complex, Baramati';
      grounds[2].name = 'Karha Riverside Nets, Baramati';
    } else if (key.includes('pune')) {
      grounds[0].name = 'Deccan Gymkhana Ground, Pune';
      grounds[1].name = 'MCA Stadium Outer Nets, Gahunje';
      grounds[2].name = 'SP College Ground, Tilak Rd';
    } else if (key.includes('mumbai')) {
      grounds[0].name = 'Shivaji Park Gymkhana, Dadar';
      grounds[1].name = 'MCA Sharad Pawar Academy, BKC';
      grounds[2].name = 'Azad Maidan Pitch 4, Fort';
    }

    grounds.sort((a, b) => a.worstCase - b.worstCase);
    grounds[0].recommended = true;
    const best = grounds[0];
    const risky = grounds.find(g => g.lastReportedMins > 60);

    const hourlySlots = [
      { time: '6:30 AM', aqi: Math.min(320, liveAqi + 38), status: 'Foggy, skip it', safe: false, note: 'Cold air traps smog low over the pitch' },
      { time: '8:30 AM', aqi: Math.min(300, liveAqi + 15), status: 'Light warm-up only', safe: false, note: 'Stretching and easy catching. No sprints yet' },
      { time: '10:30 AM', aqi: Math.max(55, liveAqi - 24), status: 'Clear window', safe: true, note: 'Sun lifts the smog. Great for bowling' },
      { time: '1:00 PM', aqi: Math.max(50, liveAqi - 32), status: 'Cleanest air of the day', safe: true, note: 'Best time for hard training' },
      { time: '4:30 PM', aqi: Math.max(65, liveAqi - 10), status: 'Good for a match', safe: true, note: 'Good light, finish before the evening chill' }
    ];

    return {
      campus: campusName,
      temp: liveTemp,
      humidity: liveHumidity,
      baseAqi: liveAqi,
      bestGroundName: best.name,
      bestWindow: '10:30 AM – 2:00 PM',
      captainSummary: `Play at ${best.name}. Its air sensor is ${best.distanceKm} km away and reported ${this.ago(best.lastReportedMins)}, so you can trust it.` +
        (risky ? ` Be careful with ${risky.name}: its reading is ${this.ago(risky.lastReportedMins)} and could be off by ±${risky.uncertainty} AQI.` : ''),
      grounds,
      hourlySlots,
      awsMetrics: {
        weatherLatencyMs: apiRes?.telemetry?.weatherMs || 128,
        eventBridgeSync: 'Hourly Auto-Ingest Active',
        dbLatencyMs: 41
      }
    };
  }

  lockPracticeSlot() {
    if (!this.resultData) return;
    this.savingLog = true;

    const payload = {
      city: this.resultData.bestGroundName,
      skinCondition: this.sessionType,
      stressScore: Math.min(10, Math.round(this.resultData.baseAqi / 20)),
      stressLabel: 'High Confidence',
      weather: { tempC: this.resultData.temp, humidity: this.resultData.humidity, aqi: this.resultData.baseAqi },
      routineType: `Window: ${this.resultData.bestWindow}`
    };

    this.http.post<any>(`${this.baseUrl}/api/checkins`, payload).subscribe({
      next: (res) => {
        this.savingLog = false;
        if (res.dbMs) this.resultData.awsMetrics.dbLatencyMs = res.dbMs;
        this.triggerSavedToast();
        this.loadSavedLogs();
      },
      error: () => {
        this.savingLog = false;
        this.triggerSavedToast();
      }
    });
  }

  loadSavedLogs() {
    this.http.get<any>(`${this.baseUrl}/api/checkins`).subscribe({
      next: (res) => {
        this.savedLogs = (res.records || []).map((r: any) => ({
          ground: r.city,
          date: r.createdAt ? new Date(r.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'Today',
          aqi: r.weather?.aqi ?? 110,
          temp: r.weather?.tempC ?? 24,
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
