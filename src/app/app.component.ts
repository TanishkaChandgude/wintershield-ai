import { Component, OnInit } from '@angular/core';
import { HttpClient } from '@angular/common/http';

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.css']
})
export class AppComponent implements OnInit {
  // Paste your teammate's AWS Lambda Function URL here once ready:
  private apiUrl = '';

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
    reader.onload = () => {
      this.selectedImageBase64 = reader.result as string;
    };
    reader.readAsDataURL(file);
  }

  clearImage() {
    this.selectedImageBase64 = null;
    this.selectedFileName = '';
  }

  analyzeWeatherAndCare(saveToDb = false) {
    if (!this.city.trim()) return;
    if (saveToDb) this.savingLog = true;
    else this.loading = true;

    const payload = {
      city: this.city.trim(),
      skinFeel: this.skinFeel,
      imageBase64: this.selectedImageBase64,
      saveToDb
    };

    if (!this.apiUrl) {
      setTimeout(() => {
        this.resultData = this.getDemoResponse(payload.city, payload.skinFeel, !!payload.imageBase64);
        this.loading = false;
        this.savingLog = false;
        this.screen = 'results';
        if (saveToDb) {
          this.savedLogs.unshift({
            city: payload.city,
            date: 'Today',
            stressScore: this.resultData.telemetry.stressScore,
            temp: this.resultData.telemetry.temp,
            humidity: this.resultData.telemetry.humidity,
            summary: this.resultData.plan.stressHeadline
          });
          this.triggerSavedToast();
        }
      }, 600);
      return;
    }

    this.http.post<any>(this.apiUrl, payload).subscribe({
      next: (res) => {
        this.resultData = res;
        this.loading = false;
        this.savingLog = false;
        this.screen = 'results';
        if (saveToDb) {
          this.triggerSavedToast();
          this.loadSavedLogs();
        }
      },
      error: (err) => {
        this.loading = false;
        this.savingLog = false;
        alert('Backend error: ' + (err.error?.error || err.message));
      }
    });
  }

  loadSavedLogs() {
    if (!this.apiUrl) {
      this.savedLogs = [
        { city: 'Pune', date: 'Dec 17', stressScore: 8, temp: 15, humidity: 24, summary: 'Low humidity + hard water barrier risk.' },
        { city: 'Baramati', date: 'Dec 16', stressScore: 6, temp: 16, humidity: 31, summary: 'Chilly dry morning; lukewarm shower advised.' }
      ];
      return;
    }
    this.http.get<any>(this.apiUrl).subscribe({
      next: (res) => (this.savedLogs = res.logs || [])
    });
  }

  triggerSavedToast() {
    this.savedToast = true;
    setTimeout(() => (this.savedToast = false), 3000);
  }

  getDemoResponse(city: string, skinFeel: string, hasImage: boolean) {
    const isDelhi = city.toLowerCase().includes('delhi');
    return {
      city,
      telemetry: {
        temp: isDelhi ? 11 : 15,
        humidity: isDelhi ? 28 : 24,
        windSpeed: 11,
        aqi: isDelhi ? 285 : 165,
        waterType: 'Hard Water Zone',
        stressScore: isDelhi ? 9 : 8
      },
      plan: {
        stressHeadline: `Humidity dropped to ${isDelhi ? '28%' : '24%'} in ${city}—high barrier dryness & smog risk.`,
        bestOutdoorWindow: '11:00 AM – 3:00 PM (Morning smog clears & temperature peaks)',
        showerGuide: `${city} Hard Water + Cold Alert: Keep shower lukewarm (<38°C) and apply moisturizer within 60 sec.`,
        morningRoutine: [
          'Gentle Non-Foaming Cleanser — Rinse with lukewarm water for 30 sec',
          'Hydrating Layer on Damp Skin — Apply hyaluronic or glycerin serum',
          'Ceramide Cream + SPF 30 — Tip: Add 2 drops raw glycerin + rosewater'
        ],
        nightRoutine: [
          'Micellar / Mild Cream Wash — Lift trapped PM2.5 smog particles gently',
          'Thick Barrier Repair Cream — Focus on cheeks, nose & around mouth',
          'Petrolatum Seal — Apply on chapped lips, knuckles & heels before sleep'
        ],
        avoidIngredients: ['Foaming Sulfates (SLS)', 'Alcohol Toners', '10% Glycolic Acid'],
        forecastAlert: `Tomorrow in ${city}: Min 13°C & 19% humidity — Dry cold wave incoming; layer thicker cream tonight.`,
        visionInsight: hasImage
          ? 'Uploaded Label/Skin Check: Avoid strong exfoliating acids today—low humidity + smog increases barrier irritation risk.'
          : ''
      },
      awsMetrics: {
        weatherLatencyMs: 118,
        bedrockLatencyMs: 840,
        dbLatencyMs: 42,
        modelUsed: 'Amazon Nova Lite (apac.amazon.nova-lite-v1:0)'
      }
    };
  }
}
