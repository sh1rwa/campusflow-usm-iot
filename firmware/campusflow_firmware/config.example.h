// ============================================================================
// CampusFlow — Wi-Fi & Supabase Cloud Configuration Template (Safe for GitHub!)
// Copy this file to "config.h" (git-ignored) and fill in your 2.4GHz Wi-Fi/Hotspot.
// ============================================================================
#pragma once

#define WIFI_SSID     "YOUR_2.4GHZ_HOTSPOT_NAME"
#define WIFI_PASSWORD "YOUR_HOTSPOT_PASSWORD"

// Direct Supabase Cloud HTTPS REST Endpoint (Sub-400ms latency from any Hotspot!)
#define SUPABASE_URL  "https://your-project-id.supabase.co"
#define SUPABASE_KEY  "your-supabase-anon-public-key"

// Optional deployed FastAPI URL (leave empty "" to use direct Supabase Cloud REST + FastAPI read-compute)
#define FASTAPI_URL   ""
#define IOT_API_KEY   "campusflow-usm-secret-2027"
#define STOP_ID       "USM_DK_STOP_1"
