"use strict";
// "Find online" for a client's business: Google Places Text Search (New).
// Returns the business's official name, address and phone. Key only in GOOGLE_PLACES_API_KEY.
// Only runs when the owner taps the button (never while typing), and results are cached for a day,
// so a repeat search for the same business doesn't call Google again.

const DAY_MS = 24 * 60 * 60 * 1000;
const FIELDS = "places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.location,places.businessStatus";

class PlacesError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function toItem(p) {
  const loc = p.location || {};
  return {
    placeId: p.id || "",
    name: (p.displayName && p.displayName.text) || "",
    address: String(p.formattedAddress || "").replace(/,\s*(USA|United States)$/, ""),
    phone: p.nationalPhoneNumber || "",
    closed: p.businessStatus === "CLOSED_PERMANENTLY",
    lat: Number.isFinite(loc.latitude) ? loc.latitude : null,
    lon: Number.isFinite(loc.longitude) ? loc.longitude : null
  };
}

function createPlaces({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = 6000, now = () => Date.now() } = {}) {
  const configured = !!apiKey;
  const cache = new Map();
  return {
    configured,
    async search(q, near) {
      if (!configured) throw new PlacesError("not_configured", "Business lookup isn't set up yet. Add GOOGLE_PLACES_API_KEY in Render.");
      q = String(q || "").replace(/\s+/g, " ").trim().slice(0, 150);
      if (q.length < 3) return [];
      const hasNear = near && Number.isFinite(near.lat) && Number.isFinite(near.lon);
      const key = q.toLowerCase() + (hasNear ? "@" + near.lat.toFixed(1) + "," + near.lon.toFixed(1) : "");
      const hit = cache.get(key);
      if (hit && now() - hit.at < DAY_MS) return hit.items;
      const body = { textQuery: q, regionCode: "US", languageCode: "en", pageSize: 5 };
      if (hasNear) body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lon }, radius: 50000 } };
      let res;
      try {
        res = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": FIELDS },
          body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (e) {
        throw new PlacesError("unavailable", "Couldn't reach Google. Try again in a moment.");
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new PlacesError("refused", "Google refused the lookup. Check the API key and that the Places API (New) is turned on with billing.");
      }
      if (!res.ok) throw new PlacesError("unavailable", "Google lookup isn't working right now. Try again in a moment.");
      const data = await res.json().catch(() => ({}));
      const items = (data.places || []).map(toItem).filter(i => i.name);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      cache.set(key, { at: now(), items });
      return items;
    }
  };
}

module.exports = { createPlaces, PlacesError, toItem };
