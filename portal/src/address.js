"use strict";
// Address suggestions while typing a client's address.
// Uses Photon (free OpenStreetMap search, no key). US addresses only.
// Any failure just returns no suggestions; typing by hand always works.

const STATES = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT", Delaware: "DE",
  "District of Columbia": "DC", Florida: "FL", Georgia: "GA", Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA",
  Kansas: "KS", Kentucky: "KY", Louisiana: "LA", Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN",
  Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH", "New Jersey": "NJ",
  "New Mexico": "NM", "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR",
  Pennsylvania: "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT",
  Vermont: "VT", Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY", "Puerto Rico": "PR"
};

// One Photon result -> "100 Main Street, Boston, MA 02129" (or null if not a usable US address).
function formatFeature(f, typedNumber = "") {
  const p = (f && f.properties) || {};
  if (p.countrycode !== "US") return null;
  const num = p.housenumber || (p.type === "street" ? typedNumber : "");
  const street = p.street || (p.type === "street" ? p.name : "");
  if (!street) return null;
  const city = p.city || p.town || p.village || p.locality || p.district || p.county || "";
  const st = STATES[p.state] || p.state || "";
  const line1 = (num ? num + " " : "") + street;
  const tail = [st, p.postcode].filter(Boolean).join(" ");
  const label = [line1, city, tail].filter(Boolean).join(", ");
  const c = (f.geometry && f.geometry.coordinates) || [];
  return { label, lat: Number(c[1]) || null, lon: Number(c[0]) || null };
}

function createAddressLookup({ fetchImpl = globalThis.fetch, baseUrl = "https://photon.komoot.io/api/", timeoutMs = 4000, log = console } = {}) {
  const cache = new Map();
  return {
    async suggest(q, near) {
      q = String(q || "").replace(/\s+/g, " ").trim().slice(0, 120);
      if (q.length < 4) return [];
      const bias = near && Number.isFinite(near.lat) && Number.isFinite(near.lon) ? "&lat=" + near.lat.toFixed(2) + "&lon=" + near.lon.toFixed(2) : "";
      const key = q.toLowerCase() + bias;
      if (cache.has(key)) return cache.get(key);
      let items = [];
      try {
        const url = baseUrl + "?q=" + encodeURIComponent(q) + "&limit=10&lang=en" + bias + "&layer=house&layer=street";
        const res = await fetchImpl(url, { headers: { "User-Agent": "SignagePortal/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return [];
        const data = await res.json();
        const typedNumber = (q.match(/^(\d+[a-z]?)\s/i) || [])[1] || "";
        const seen = new Set();
        for (const f of data.features || []) {
          const a = formatFeature(f, typedNumber);
          if (!a || seen.has(a.label)) continue;
          seen.add(a.label); items.push(a);
          if (items.length === 5) break;
        }
      } catch (e) {
        log.warn && log.warn("address lookup failed:", e.message);
        return [];
      }
      if (cache.size > 500) cache.delete(cache.keys().next().value);
      cache.set(key, items);
      return items;
    }
  };
}

module.exports = { createAddressLookup, formatFeature };
