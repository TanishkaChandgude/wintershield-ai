import { Component, OnInit } from '@angular/core';
import { HttpClient } from '@angular/common/http';

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.css']
})
export class AppComponent implements OnInit {
  private baseUrl = 'https://e9pjo53j66.execute-api.ap-south-1.amazonaws.com/';

  screen: 'home' | 'results' | 'logs' = 'home';
  activeTab: 'routine' | 'climate' = 'routine';
  routineTime: 'morning' | 'night' = 'morning';
  showAwsModal = false;
  loading = false;
  savingLog = false;
  savedToast = false;

  city = 'Pune';
  quickCities = ['Pune', 'Baramati', 'Delhi', 'Mumbai'];
  skinFeel = 'Dry & Flaky';
  skinFeels = [
    { label: 'Dry & Flaky', icon: '❄️' },
    { label: 'Oily + Smog', icon: '🌫️' },
    { label: 'Chapped Lips & Hands', icon: '💧' },
    { label: 'Sensitive / Redness', icon: '🛡️' }
  ];

  selectedImageBase64: string | null = null;
  selectedFileName = '';

  rawBackendResponse: any = null;
  resultData: any = null;
  savedLogs: any[] = [];

  constructor(private http: HttpClient) {}

  ngOnInit() {
    this.loadSavedLogs();
  }

  onFileSelected(event: any) {
    const file = event.target.files?.[0];
    if (!file) return;
    this.selectedFileName = file.name;

    const reader = new FileReader();
    reader.onload = (e: any) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const maxWidth = 800;
        const scale = Math.min(1, maxWidth / img.width);
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;

        const ctx = canvas.getContext('2d');
        ctx?.drawImage(img, 0, 0, canvas.width, canvas.height);
        this.selectedImageBase64 = canvas.toDataURL('image/jpeg', 0.75);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  }

  clearImage() {
    this.selectedImageBase64 = null;
    this.selectedFileName = '';
  }

  analyzeWeatherAndCare(saveToDb = false) {
    if (!this.city.trim()) return;

    // If user clicked "Save Today's Check-In", send the analyzed result to POST /api/checkins
    if (saveToDb && this.rawBackendResponse) {
      this.savingLog = true;
      const savePayload = {
        city: this.rawBackendResponse.city,
        skinCondition: this.skinFeel,
        stressScore: this.rawBackendResponse.stressScore,
        stressLabel: this.rawBackendResponse.stressLabel,
        weather: this.rawBackendResponse.weather,
        routineType: this.routineTime === 'morning' ? 'Morning Routine' : 'Night Routine',
        imageBase64: this.selectedImageBase64
      };

      this.http.post<any>(`${this.baseUrl}/api/checkins`, savePayload).subscribe({
        next: (res) => {
          this.savingLog = false;
          if (this.resultData?.awsMetrics && res.dbMs) {
            this.resultData.awsMetrics.dbLatencyMs = res.dbMs;
          }
          this.triggerSavedToast();
          this.loadSavedLogs();
        },
        error: (err) => {
          this.savingLog = false;
          alert('Save error: ' + (err.error?.details || err.message));
        }
      });
      return;
    }

    // Otherwise call POST /api/analyze
    this.loading = true;
    const analyzePayload = {
      city: this.city.trim(),
      skinCondition: this.skinFeel,
      imageBase64: this.selectedImageBase64,
      imageMimeType: 'image/jpeg'
    };

    this.http.post<any>(`${this.baseUrl}/api/analyze`, analyzePayload).subscribe({
      next: (res) => {
        this.rawBackendResponse = res;
        this.resultData = {
          city: res.city,
          telemetry: {
            temp: res.weather?.tempC ?? 16,
            humidity: res.weather?.humidity ?? 30,
            aqi: res.weather?.aqi ?? 110,
            waterType: res.weather?.waterHardness || 'Hard Water Zone',
            stressScore: res.stressScore ?? 8
          },
          plan: {
            stressHeadline: res.stressSummary,
            bestOutdoorWindow: res.climateAndWater?.outdoorWindow,
            showerGuide: res.climateAndWater?.hardWaterGuide,
            morningRoutine: (res.routine?.morning || []).map((s: any) => `${s.title} — ${s.detail}`),
            nightRoutine: (res.routine?.night || []).map((s: any) => `${s.title} — ${s.detail}`),
            avoidIngredients: res.routine?.pauseToday || [],
            forecastAlert: res.alert72Hr?.message,
            visionInsight: res.visionInsight || ''
          },
          awsMetrics: {
            weatherLatencyMs: res.telemetry?.weatherMs || 120,
            bedrockLatencyMs: res.telemetry?.bedrockMs || 810,
            dbLatencyMs: res.telemetry?.dbMs || 40,
            modelUsed: 'Amazon Nova Lite'
          }
        };
        this.loading = false;
        this.screen = 'results';
      },
      error: (err) => {
        this.loading = false;
        alert('Analyze error: ' + (err.error?.error || err.message));
      }
    });
  }

  loadSavedLogs() {
    this.http.get<any>(`${this.baseUrl}/api/checkins`).subscribe({
      next: (res) => {
        this.savedLogs = (res.records || []).map((r: any) => ({
          city: r.city,
          date: r.createdAt ? new Date(r.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'Recent',
          stressScore: r.stressScore ?? 7,
          temp: r.weather?.tempC ?? 16,
          humidity: r.weather?.humidity ?? 30,
          summary: `${r.skinCondition} · ${r.routineType}`
        }));
      },
      error: () => {
        // Keep empty list silently if table has no records yet
        this.savedLogs = [];
      }
    });
  }

  triggerSavedToast() {
    this.savedToast = true;
    setTimeout(() => (this.savedToast = false), 3000);
  }
}
