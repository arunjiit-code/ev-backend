const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GOOGLE_KEY = process.env.GOOGLE_API_KEY || '';

// Helper: Convert input ("26.85, 80.94" OR "Lucknow") into Google Waypoint
function toGoogleWaypoint(input) {
  const match = String(input || '').trim().match(/^(-?\d+(\.\d+)?)\s*,\s*(-?\d+(\.\d+)?)$/);
  if (match) {
    return {
      location: {
        latLng: { latitude: parseFloat(match[1]), longitude: parseFloat(match[3]) }
      }
    };
  }
  const text = String(input || '').trim();
  const address = /india/i.test(text) ? text : `${text}, India`;
  return { address };
}

// Helper: Decode Google encoded polyline into GeoJSON coordinates [lng, lat]
function decodePolyline(encoded) {
  const coords = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let b, shift = 0, result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    shift = 0; result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);

    coords.push([lng / 1e5, lat / 1e5]);
  }
  return coords;
}

// Helper: Identify EV Company & pin color from Google Place name/address
function detectCompanyAndColor(text) {
  const s = (text || '').toLowerCase();
  if (s.includes('tata')) return { company: 'Tata Power', color: '#1d4ed8' };
  if (s.includes('statiq')) return { company: 'Statiq', color: '#059669' };
  if (s.includes('zeon')) return { company: 'Zeon', color: '#7c3aed' };
  if (s.includes('jio')) return { company: 'Jio-bp', color: '#0d9488' };
  if (s.includes('chargezone') || s.includes('charge zone')) return { company: 'ChargeZone', color: '#dc2626' };
  if (s.includes('glida') || s.includes('fortum')) return { company: 'GLIDA', color: '#ca8a04' };
  if (s.includes('ather')) return { company: 'Ather Grid', color: '#16a34a' };
  if (s.includes('kazam')) return { company: 'Kazam', color: '#0284c7' };
  if (s.includes('electricpe')) return { company: 'ElectricPe', color: '#4f46e5' };
  return { company: 'Other Network', color: '#ea580c' };
}

function formatConnectorType(rawType) {
  const t = String(rawType || '');
  if (t.includes('CCS_COMBO_2')) return 'CCS2';
  if (t.includes('CCS_COMBO_1')) return 'CCS1';
  if (t.includes('TYPE_2')) return 'Type 2';
  if (t.includes('CHADEMO')) return 'CHAdeMO';
  if (t.includes('WALL_OUTLET')) return '15A Socket';
  return 'EV Charger';
}

// Fetch EV chargers along a Google encoded polyline (up to 40 places)
async function fetchGoogleChargersAlongRoute(encodedPolyline) {
  const places = [];
  let pageToken = null;

  for (let page = 0; page < 2; page++) {
    const body = {
      textQuery: 'EV charging station',
      includedType: 'electric_vehicle_charging_station',
      strictTypeFiltering: true,
      pageSize: 20,
      searchAlongRouteParameters: {
        polyline: { encodedPolyline }
      }
    };
    if (pageToken) body.pageToken = pageToken;

    const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_KEY,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.evChargeOptions,nextPageToken'
      },
      body: JSON.stringify(body)
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error?.message || `Google Places error (${res.status})`);
    }

    for (const p of data.places || []) {
      const name = p.displayName?.text || 'EV Charging Station';
      const address = p.formattedAddress || '';
      const { company, color } = detectCompanyAndColor(`${name} ${address}`);

      const aggs = p.evChargeOptions?.connectorAggregation || [];
      const sorted = [...aggs].sort((a, b) => (b.maxChargeRateKw || 0) - (a.maxChargeRateKw || 0));
      const best = sorted[0] || {};

      const allTypes = [...new Set(aggs.map((a) => formatConnectorType(a.type)))];
      const type = allTypes.length ? allTypes.join(', ') : 'CCS2 / Type 2';
      const capacityKw = Math.round(best.maxChargeRateKw || 0);

      let availability = '';
      if (typeof best.availableCount === 'number' && typeof best.count === 'number') {
        availability = `${best.availableCount}/${best.count} available`;
      } else if (p.evChargeOptions?.connectorCount) {
        availability = `${p.evChargeOptions.connectorCount} gun(s)`;
      }

      if (p.location?.latitude && p.location?.longitude) {
        places.push({
          id: p.id,
          company,
          name,
          address,
          lat: p.location.latitude,
          lng: p.location.longitude,
          type,
          capacityKw,
          availability,
          color
        });
      }
    }

    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return places;
}

// Health check
app.get('/', (req, res) => {
  res.json({ ok: true, message: 'Google EV Backend is running' });
});

// 1. Compute primary + alternate routes & chargers for Route 1
app.post('/plan-trip', async (req, res) => {
  try {
    if (!GOOGLE_KEY) return res.status(500).json({ error: 'GOOGLE_API_KEY is missing on Render' });

    const { start, end } = req.body || {};
    if (!start || !end) return res.status(400).json({ error: 'Start and destination are required' });

    const routeRes = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_KEY,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline'
      },
      body: JSON.stringify({
        origin: toGoogleWaypoint(start),
        destination: toGoogleWaypoint(end),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        computeAlternativeRoutes: true
      })
    });

    const routeData = await routeRes.json();
    if (!routeRes.ok) {
      return res.status(routeRes.status).json({
        error: routeData.error?.message || 'Google Routes API error'
      });
    }

    if (!routeData.routes || !routeData.routes.length) {
      return res.status(404).json({ error: 'No driving route found between these places' });
    }

    const routes = routeData.routes.map((r) => ({
      distanceMeters: r.distanceMeters || 0,
      durationSeconds: parseInt(String(r.duration || '0').replace('s', ''), 10) || 0,
      encodedPolyline: r.polyline.encodedPolyline,
      coordinates: decodePolyline(r.polyline.encodedPolyline)
    }));

    // Fetch Google EV chargers along the primary route immediately
    const chargers = await fetchGoogleChargersAlongRoute(routes[0].encodedPolyline);

    res.json({ routes, chargers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Fetch chargers when user clicks an alternate route
app.post('/chargers-along-route', async (req, res) => {
  try {
    if (!GOOGLE_KEY) return res.status(500).json({ error: 'GOOGLE_API_KEY is missing on Render' });
    const { encodedPolyline } = req.body || {};
    if (!encodedPolyline) return res.status(400).json({ error: 'encodedPolyline is required' });

    const chargers = await fetchGoogleChargersAlongRoute(encodedPolyline);
    res.json({ chargers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => console.log(`Google EV Backend running on port ${PORT}`));