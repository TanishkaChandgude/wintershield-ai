# 🏏 ClearAir Window (`wintershield-ai`)

**Help a campus cricket captain pick the safest ground and cleanest time window for practice during a spell of winter smog.**

ClearAir Window discovers real local cricket grounds across India, compares nearby air-quality monitoring stations, tracks when each sensor last reported, and calculates a real-time **±Doubt uncertainty score** using the **official Indian CPCB NAQI scale** so captains aren't misled by stale or distant air readings.

---

## 🎯 Problem Statement & Solution

During Indian winters, air quality shifts rapidly between foggy mornings and clearer midday windows. Raw AQI numbers mislead captains when **one ground has a monitoring tower right next door (updated hours ago) while another relies on a distant station reporting minutes ago**.

ClearAir Window solves this using a full-stack **Angular + AWS Serverless** architecture:
* **Real Cricket Ground Discovery:** Locates actual stadiums, pitches, and campus grounds via **NextGIS Overpass API** (OpenStreetMap).
* **Indian CPCB NAQI + Freshness Weighting:** Converts sensor readings to the **Indian NAQI scale (`0–500`)** and penalizes distant or older sensors (`±Doubt` and `worstCase` AQI).
* **Automated Hourly Telemetry:** **Amazon EventBridge** triggers **AWS Lambda** every hour to save station readings into **DynamoDB**, measuring real historical AQI volatility per station.

---

## 📂 Repository Folder Structure

```text
wintershield-ai/
├── backend/                      # AWS Lambda Serverless Backend (Node.js + Express)
│   ├── index.js                  # REST API routes, Overpass/WAQI/Open-Meteo logic & EventBridge ingest
│   ├── package.json              # Backend dependencies (express, serverless-http, @aws-sdk/client-dynamodb)
│   ├── .env.example              # Safe environment variable template
│   └── .gitignore                # Excludes local .env credentials and node_modules
├── src/                          # Angular 16 Frontend Application
│   ├── app/
│   │   ├── app.component.ts      # Ground discovery, Indian NAQI logic, Leaflet map & API calls
│   │   ├── app.component.html    # Dashboard, scoreboard, ground cards & route map UI
│   │   └── app.component.css     # Responsive dark-mode glassmorphism styling
│   ├── index.html                # Main HTML entry point
│   ├── main.ts                   # Angular bootstrap file
│   └── styles.css                # Global styles
├── angular.json                  # Angular CLI build configuration & Leaflet CSS setup
├── package.json                  # Frontend dependencies (Angular 16, Leaflet, RxJS)
├── package-lock.json             # Locked frontend dependency tree
├── tsconfig.json                 # TypeScript compiler configuration
├── tsconfig.app.json             # Application TypeScript configuration
└── README.md                     # Project documentation
```

---

## 🖥️ Frontend (`src/` — Angular 16 + AWS Amplify)

Hosted on **AWS Amplify** with continuous deployment from `main`:
* **Match-Day Setup:** Lets captains search any Indian city, town, or campus, enter a specific ground name, and select their training session (*Morning Nets*, *Midday Drills*, *Afternoon Match*, or *Fitness & Sprints*).
* **Indian CPCB NAQI Comparison:** Ranks grounds from cleanest to most polluted (`Good 0–50`, `Satisfactory 51–100`, `Moderate 101–200`, `Poor 201–300`, `Unsafe 300+`), displaying sensor distance, freshness bars, `±Doubt` uncertainty buffers, and a station-by-station blending breakdown.
* **Interactive Route & Distance Map:** Uses **Leaflet + OpenStreetMap** with live browser GPS (`navigator.geolocation` + campus center fallback) to display distance (`km`) to the selected stadium and a one-tap **Google Maps Directions** link.
* **Hourly Window & Saved Plans:** Recommends the cleanest practice slot (`Best Window`), renders a 24-hour station trend chart, and saves practice plans (`My plans`) to DynamoDB.

---

## ⚙️ Backend (`backend/` — AWS Lambda, API Gateway, EventBridge & DynamoDB)

Serverless **Express** API (`serverless-http`) deployed on **AWS Lambda (`ap-south-1`)**:
* **`GET /api/grounds?city=<name>`:** Geocodes the city via Open-Meteo and queries **NextGIS Overpass API** (with Nominatim fallback) to return nearby cricket grounds with `lat`, `lon`, and distance from city center.
* **`POST /api/analyze`:** Fetches nearby **WAQI** air monitoring stations, converts readings to **Indian CPCB NAQI**, loads 24-hour station volatility from DynamoDB, and computes distance + freshness weighted estimates (`blendStations`) alongside Open-Meteo hourly slots.
* **`POST /api/checkins` & `GET /api/checkins`:** Saves and retrieves captain practice plans in **Amazon DynamoDB** (`WinterShieldCheckIns`).
* **`GET /api/history?city=<name>`:** Fetches the last 24 hours of hourly station snapshots for the dashboard trend sparkline.
* **Hourly EventBridge Ingest (`ingest()`):** Triggered automatically every hour (`rate(1 hour)`) by **Amazon EventBridge** to store live WAQI readings across key Indian cities into DynamoDB with a 7-day TTL.

---

## 🚀 How to Run Locally

### 1. Frontend (Root Folder)
```bash
npm install
ng serve
```
Navigate to `http://localhost:4200/`.

### 2. Backend (`backend/` Folder)
```bash
cd backend
npm install
```
Set the following environment variables in **AWS Lambda → Configuration → Environment variables** (refer to `backend/.env.example`):
* `AWS_REGION` — `ap-south-1`
* `DYNAMODB_TABLE` — `WinterShieldCheckIns`
* `WAQI_TOKEN` — World Air Quality Index API token
* `OVERPASS_URL` — NextGIS Overpass API interpreter URL
* `INGEST_CITIES` — Comma-separated cities for hourly EventBridge sync (e.g., `Nagpur,Pune,Mumbai,Delhi,Baramati`)
