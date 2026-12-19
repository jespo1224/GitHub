// ─────────────────────────────────────────────────────────────────────────────
//  GrubMatch — Netlify Serverless Function
//
//  Uses Google Places API (New) v1 as primary.
//  Falls back to legacy nearbysearch (with full pagination) if unavailable.
//
//  Required env var:  GOOGLE_API_KEY
//    Enable in Google Cloud Console:
//      • Places API (New)   [preferred — 20 results max per call]
//      • Places API         [legacy fallback — up to 60 results via pagination]
//      • Geocoding API
//
//  Request types:
//    ?ping                                      → health check
//    ?geocode=Southington CT                    → { lat, lng }
//    ?lat=41.6&lng=-72.8&radius=10&price=2     → { restaurants: [...] }
// ─────────────────────────────────────────────────────────────────────────────

const https = require("https");

const HEADERS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type":                 "application/json",
};

// Fast food type strings used for inclusion/exclusion logic
const FAST_FOOD_TYPES = [
  "fast_food_restaurant", "meal_takeaway", "meal_delivery",
];

// Venue types that indicate malls, food courts, or non-standalone restaurants.
// These are excluded from ALL searches — even fast food — because a mall food
// court is never an acceptable GrubMatch result.
const EXCLUDED_VENUE_TYPES = [
  "shopping_mall", "food_court", "department_store",
  "grocery_or_supermarket", "supermarket", "convenience_store",
];

// Catches malls and food courts that Google mislabels as restaurants (e.g.
// "Meriden Mall Food Court" tagged as type=restaurant with no shopping_mall tag).
// Tested against common real-world cases. \b word-boundary prevents false
// positives like "Mallorca" or "Marketstreet Kitchen".
const MALL_NAME_PATTERN = /\b(mall|food\s+court|food\s+hall|food\s+plaza|plaza\s+food|concourse|atrium|kiosk|food\s+deck|market\s+hall|food\s+village|food\s+emporium)\b/i;

// Returns true if a result should be excluded as a mall / food court venue.
// Checks both the Place type array AND the name string as a safety net.
function isMallVenue(name, types) {
  if (MALL_NAME_PATTERN.test(name || "")) return true;
  const typeSet = new Set(types || []);
  return EXCLUDED_VENUE_TYPES.some(t => typeSet.has(t));
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: HEADERS, body: "" };
  }

  const KEY = process.env.GOOGLE_API_KEY;
  const p   = event.queryStringParameters || {};

  if ("ping" in p) return handlePing(KEY);

  if (!KEY) {
    return respond(500, {
      error: "GOOGLE_API_KEY is not set in Netlify environment variables. " +
             "Go to Netlify → Site configuration → Environment variables and add it.",
    });
  }

  if (p.geocode) return handleGeocode(p.geocode, KEY);
  if (p.details) return handleDetails(p.details, KEY);
  if (p.lat && p.lng) return handleSearch(p, KEY);

  return respond(400, { error: "Missing required parameters." });
};

// ── PING ──────────────────────────────────────────────────────────────────────
async function handlePing(KEY) {
  const result = {
    function:    "deployed",
    hasKey:      !!KEY,
    keyPreview:  KEY ? KEY.slice(0, 8) + "…" : "NOT SET",
    geocodeTest: null,
  };
  if (!KEY) return respond(200, { ...result, error: "No API key set." });

  try {
    const data = await googleFetch(
      `https://maps.googleapis.com/maps/api/geocode/json?address=Times+Square+NY&key=${KEY}`
    );
    result.geocodeTest = data.status === "OK"
      ? `OK — ${data.results[0]?.formatted_address}`
      : `${data.status}${data.error_message ? ": " + data.error_message : ""}`;
  } catch (e) { result.geocodeTest = "EXCEPTION: " + e.message; }

  return respond(200, result);
}

// ── PLACE DETAILS (delivery/reservable flags for legacy API results) ──────────
// Called once per match when the nearbysearch result didn't include these fields.
async function handleDetails(placeId, KEY) {
  try {
    console.log(`[details] placeId=${placeId}`);

    // Try new Places API first (includes websiteUri)
    try {
      const data = await googleFetch(
        `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}` +
        `?fields=delivery,dineIn,reservable,takeout,websiteUri,nationalPhoneNumber` +
        `&key=${KEY}`
      );
      if (!data.error) {
        console.log(`[details-new] delivery=${data.delivery} reservable=${data.reservable} website=${data.websiteUri}`);
        return respond(200, {
          delivery:   data.delivery   ?? null,
          reservable: data.reservable ?? null,
          dineIn:     data.dineIn     ?? null,
          takeout:    data.takeout    ?? null,
          website:    data.websiteUri || null,
          phone:      data.nationalPhoneNumber || null,
        });
      }
    } catch (e) {
      console.log(`[details-new] failed: ${e.message} — trying legacy`);
    }

    // Fall back to legacy Place Details
    const url = `https://maps.googleapis.com/maps/api/place/details/json` +
      `?place_id=${encodeURIComponent(placeId)}` +
      `&fields=delivery,dine_in,reservable,takeout,website,formatted_phone_number` +
      `&key=${KEY}`;
    const data = await googleFetch(url);

    if (data.status !== "OK") {
      console.log(`[details-legacy] status=${data.status}`);
      return respond(200, { delivery: null, reservable: null, dineIn: null, takeout: null, website: null, phone: null });
    }

    const r = data.result || {};
    console.log(`[details-legacy] delivery=${r.delivery} reservable=${r.reservable} website=${r.website}`);
    return respond(200, {
      delivery:   r.delivery   ?? null,
      reservable: r.reservable ?? null,
      dineIn:     r.dine_in    ?? null,
      takeout:    r.takeout    ?? null,
      website:    r.website    || null,
      phone:      r.formatted_phone_number || null,
    });
  } catch (e) {
    console.error("[details] exception:", e.message);
    return respond(200, { delivery: null, reservable: null, dineIn: null, takeout: null, website: null, phone: null });
  }
}

// ── GEOCODE ───────────────────────────────────────────────────────────────────
async function handleGeocode(query, KEY) {
  try {
    console.log(`[geocode] query="${query}"`);
    const data = await googleFetch(
      `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(query)}&key=${KEY}`
    );
    console.log(`[geocode] status=${data.status}`);
    if (data.status === "ZERO_RESULTS" || !data.results?.length) {
      return respond(200, { error: `No location found for "${query}"` });
    }
    if (data.status !== "OK") {
      return respond(200, {
        error: `Geocoding failed: ${data.status}${data.error_message ? " — " + data.error_message : ""}`,
      });
    }
    const loc = data.results[0].geometry.location;
    return respond(200, { lat: loc.lat, lng: loc.lng });
  } catch (e) {
    return respond(500, { error: "Geocoding failed: " + e.message });
  }
}

// ── RESTAURANT SEARCH ─────────────────────────────────────────────────────────
async function handleSearch(p, KEY) {
  const lat          = parseFloat(p.lat);
  const lng          = parseFloat(p.lng);
  const radiusMiles  = parseFloat(p.radius) || 1;
  const radiusMeters = Math.min(Math.round(radiusMiles * 1609.34), 50000);
  const term         = (p.term || "").toLowerCase();
  const priceFilter  = p.price ? parseInt(p.price, 10) : 0;

  console.log(`[search] lat=${lat} lng=${lng} radius=${radiusMiles}mi term="${term}" price=${priceFilter}`);

  // 1 — Legacy nearbysearch first: supports pagination (up to 60 results)
  //     New API caps at 20 per call with no pagination — always try legacy first.
  try {
    const result = await searchLegacyApi(lat, lng, radiusMeters, term, priceFilter, KEY);
    if (result !== null) {
      console.log(`[search] legacy API OK — ${result.length} restaurants`);
      return respond(200, { restaurants: result, api: "legacy" });
    }
    console.log("[search] legacy API unavailable — trying new API");
  } catch (e) {
    console.log(`[search] legacy API threw: ${e.message} — trying new API`);
  }

  // 2 — New Places API (v1) fallback: 20 results max, but has more fields
  try {
    const result = await searchNewApi(lat, lng, radiusMeters, term, priceFilter, KEY);
    if (result !== null) {
      console.log(`[search] new API OK — ${result.length} restaurants`);
      return respond(200, { restaurants: result, api: "new" });
    }
  } catch (e) {
    console.log(`[search] new API threw: ${e.message}`);
  }

  return respond(500, {
    error: "Could not reach Google Places API. Verify 'Places API (New)' or 'Places API' is enabled " +
           "in Google Cloud Console, and that the API key has no HTTP referrer restrictions.",
  });
}

// ── NEW PLACES API (v1) ── max 20 results per call ────────────────────────────
async function searchNewApi(lat, lng, radiusMeters, term, priceFilter, KEY) {
  const CUISINE_TYPES = {
    italian:   ["italian_restaurant", "pizza_restaurant"],
    japanese:  ["japanese_restaurant", "sushi_restaurant"],
    mexican:   ["mexican_restaurant"],
    burgers:   ["hamburger_restaurant"],
    chinese:   ["chinese_restaurant"],
    healthy:   ["salad_shop", "vegan_restaurant", "vegetarian_restaurant"],
    bbq:       ["barbecue_restaurant"],
    indpak:    ["indian_restaurant"],
    fastfood:  ["fast_food_restaurant"],
  };

  const isFastFood     = term === "fastfood";
  const includedTypes  = (term && CUISINE_TYPES[term]) ? CUISINE_TYPES[term] : ["restaurant"];
  // Always exclude malls/food courts. Also exclude fast food unless explicitly requested.
  const excludedTypes  = isFastFood
    ? [...EXCLUDED_VENUE_TYPES]
    : [...FAST_FOOD_TYPES, ...EXCLUDED_VENUE_TYPES];

  console.log(`[new-api] includedTypes=${JSON.stringify(includedTypes)} excludedTypes=${JSON.stringify(excludedTypes)}`);

  const reqBody = {
    locationRestriction: {
      circle: { center: { latitude: lat, longitude: lng }, radius: radiusMeters },
    },
    includedTypes,
    maxResultCount: 20,
    // Sort by rating — we'll re-sort client-side too, but ask Google to rank by popularity first
    rankPreference: "POPULARITY",
  };
  if (excludedTypes.length) reqBody.excludedTypes = excludedTypes;

  const data = await googlePost(
    "https://places.googleapis.com/v1/places:searchNearby",
    {
      "X-Goog-Api-Key": KEY,
      "X-Goog-FieldMask": [
        "places.id", "places.displayName", "places.location",
        "places.rating", "places.userRatingCount", "places.priceLevel",
        "places.types", "places.primaryType", "places.photos",
        "places.formattedAddress", "places.shortFormattedAddress",
        "places.delivery", "places.dineIn", "places.reservable", "places.takeout",
        "places.websiteUri", "places.nationalPhoneNumber",
        // Card tags (Open now / Patio / Vegetarian OK). Same billing tier as the
        // delivery/dineIn/reservable/takeout fields already requested above.
        "places.currentOpeningHours", "places.outdoorSeating", "places.servesVegetarianFood",
      ].join(","),
    },
    reqBody
  );

  if (data.error) {
    const code = data.error.code || 0;
    const msg  = data.error.message || JSON.stringify(data.error);
    console.log(`[new-api] error ${code}: ${msg}`);
    if (code === 403 || data.error.status === "PERMISSION_DENIED") return null;
    throw new Error(msg);
  }

  let places = data.places || [];

  // Apply price filter if set
  if (priceFilter > 0) {
    const PRICE_ENUM = [
      null,
      "PRICE_LEVEL_INEXPENSIVE",
      "PRICE_LEVEL_MODERATE",
      "PRICE_LEVEL_EXPENSIVE",
      "PRICE_LEVEL_VERY_EXPENSIVE",
    ];
    const target = PRICE_ENUM[priceFilter];
    if (target) places = places.filter(p => p.priceLevel === target);
  }

  // Filter: require rating >= 3.0 (anything lower isn't worth showing)
  // Unrated places (brand-new businesses) are kept — they sort randomly
  const qualityFiltered = places.filter(p => p.rating == null || p.rating >= 3.0);
  if (qualityFiltered.length >= 5) places = qualityFiltered;

  // Filter: remove malls and food courts by name — catches results that slipped
  // through excludedTypes due to Google mislabelling (e.g. a food court tagged
  // only as "restaurant" with no shopping_mall type on the result).
  places = places.filter(p => !isMallVenue(p.displayName?.text || "", p.types || []));
  console.log(`[new-api] after mall/food court filter: ${places.length}`);

  // Shuffle randomly — no rating sort. Every session sees a different order
  // so users discover different restaurants each time they open the app.
  // (Player A fetches once and publishes to Firestore, so both players get
  //  the same shuffle despite this being Math.random().)
  for (let i = places.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [places[i], places[j]] = [places[j], places[i]];
  }

  return places.map(pl => formatNewPlace(pl, lat, lng, KEY));
}

// ── LEGACY PLACES API ── up to 60 results via pagination ──────────────────────
async function searchLegacyApi(lat, lng, radiusMeters, term, priceFilter, KEY) {
  const CUISINE_MAP = {
    italian:  "italian pizza",  japanese: "japanese sushi",
    mexican:  "mexican tacos",  burgers:  "burger hamburger",
    chinese:  "chinese food",   healthy:  "healthy salad",
    bbq:      "bbq barbecue",   indpak:   "indian food",
    fastfood: "fast food",
  };
  const keyword = CUISINE_MAP[term] || term || "";
  const isFastFood = term === "fastfood";

  // Build base URL — minprice/maxprice: 0=free,1=$,2=$$,3=$$$,4=$$$$
  let url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
    `?location=${lat},${lng}&radius=${radiusMeters}&type=restaurant`;
  if (keyword) url += `&keyword=${encodeURIComponent(keyword)}`;
  if (priceFilter > 0) url += `&minprice=${priceFilter}&maxprice=${priceFilter}`;
  url += `&key=${KEY}`;

  console.log(`[legacy-api] GET nearbysearch keyword="${keyword}"`);

  // Fetch all pages (Google returns up to 3 pages of 20 = 60 results max)
  let allResults = [];
  let nextPageToken = null;
  let pageNum = 0;

  do {
    let pageUrl = url;
    if (nextPageToken) {
      // Google requires ~2s delay before a next_page_token is valid
      await new Promise(r => setTimeout(r, 2000));
      pageUrl = `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
        `?pagetoken=${nextPageToken}&key=${KEY}`;
    }

    const data = await googleFetch(pageUrl);
    console.log(`[legacy-api] page ${pageNum} status=${data.status} count=${data.results?.length ?? 0}`);

    if (data.status === "ZERO_RESULTS") break;
    if (data.status === "REQUEST_DENIED") {
      console.log(`[legacy-api] REQUEST_DENIED: ${data.error_message}`);
      if (pageNum === 0) return null; // not available
      break;
    }
    if (data.status !== "OK") {
      if (pageNum === 0) throw new Error(`Places API: ${data.status} — ${data.error_message || ""}`);
      break; // partial results are fine
    }

    allResults = allResults.concat(data.results || []);
    nextPageToken = data.next_page_token || null;
    pageNum++;
  } while (nextPageToken && pageNum < 3);

  console.log(`[legacy-api] total results across ${pageNum} page(s): ${allResults.length}`);

  // Exclude fast food from non-fast-food searches (post-filter since legacy has no excludedTypes)
  if (!isFastFood) {
    allResults = allResults.filter(place => {
      const types = place.types || [];
      return !types.some(t => FAST_FOOD_TYPES.includes(t));
    });
    console.log(`[legacy-api] after fast food exclusion: ${allResults.length}`);
  }

  // Exclude malls and food courts — applies to ALL searches including fast food.
  // The name filter catches mislabelled results (e.g. "Meriden Mall Food Court"
  // returned with type=restaurant and no shopping_mall type tag).
  allResults = allResults.filter(place => !isMallVenue(place.name, place.types || []));
  console.log(`[legacy-api] after mall/food court exclusion: ${allResults.length}`);

  // Apply price filter
  if (priceFilter > 0) {
    allResults = allResults.filter(p => p.price_level === priceFilter);
  }

  // Filter: require rating >= 3.0 — anything lower isn't worth showing
  const qualityFiltered = allResults.filter(p => p.rating == null || p.rating >= 3.0);
  if (qualityFiltered.length >= 5) allResults = qualityFiltered;
  console.log(`[legacy-api] after quality filter: ${allResults.length}`);

  // Shuffle randomly — no rating sort. Every session sees different restaurants.
  for (let i = allResults.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allResults[i], allResults[j]] = [allResults[j], allResults[i]];
  }

  return allResults.map(pl => formatLegacyPlace(pl, lat, lng, KEY));
}

// ── FORMAT NEW API RESULT ─────────────────────────────────────────────────────
function formatNewPlace(place, searchLat, searchLng, KEY) {
  const photoName = place.photos?.[0]?.name || "";
  const image = photoName
    ? `https://places.googleapis.com/v1/${photoName}/media?maxWidthPx=800&key=${KEY}`
    : "";

  const PRICE = {
    PRICE_LEVEL_FREE: "Free", PRICE_LEVEL_INEXPENSIVE: "$",
    PRICE_LEVEL_MODERATE: "$$", PRICE_LEVEL_EXPENSIVE: "$$$",
    PRICE_LEVEL_VERY_EXPENSIVE: "$$$$",
  };

  const lat2 = place.location?.latitude;
  const lng2 = place.location?.longitude;
  const distMiles = (lat2 != null && lng2 != null) ? haversine(searchLat, searchLng, lat2, lng2) : 0;
  const types   = [place.primaryType, ...(place.types || [])].filter(Boolean);
  const cuisine = deriveCuisine(types, place.displayName?.text || "");

  return {
    name:        place.displayName?.text || "Unknown",
    cuisine,
    emoji:       cuisineEmoji(cuisine),
    rating:      place.rating != null ? Number(place.rating).toFixed(1) : "N/A",
    reviewCount: place.userRatingCount || 0,
    distance:    distMiles < 0.1 ? "Nearby" : `${distMiles.toFixed(1)} mi`,
    price:       PRICE[place.priceLevel] || "$$",
    image,
    address:     place.shortFormattedAddress || place.formattedAddress || "",
    placeId:     place.id || "",
    lat:         lat2 ?? null,
    lng:         lng2 ?? null,
    website:     place.websiteUri || null,
    phone:       place.nationalPhoneNumber || null,
    delivery:    place.delivery   ?? null,
    reservable:  place.reservable ?? null,
    dineIn:      place.dineIn     ?? null,
    takeout:     place.takeout    ?? null,
    openNow:     place.currentOpeningHours?.openNow ?? null,
    outdoorSeating: place.outdoorSeating        ?? null,
    vegetarian:  place.servesVegetarianFood     ?? null,
  };
}

// ── FORMAT LEGACY API RESULT ──────────────────────────────────────────────────
function formatLegacyPlace(place, searchLat, searchLng, KEY) {
  const photoRef = place.photos?.[0]?.photo_reference || "";
  const image = photoRef
    ? `https://maps.googleapis.com/maps/api/place/photo?maxwidth=800&photo_reference=${photoRef}&key=${KEY}`
    : "";

  const PRICE     = ["Free", "$", "$$", "$$$", "$$$$"];
  const distMiles = haversine(
    searchLat, searchLng,
    place.geometry.location.lat, place.geometry.location.lng
  );
  const cuisine = deriveCuisine(place.types || [], place.name);

  return {
    name:        place.name,
    cuisine,
    emoji:       cuisineEmoji(cuisine),
    rating:      place.rating != null ? Number(place.rating).toFixed(1) : "N/A",
    reviewCount: place.user_ratings_total || 0,
    distance:    distMiles < 0.1 ? "Nearby" : `${distMiles.toFixed(1)} mi`,
    price:       place.price_level != null ? (PRICE[place.price_level] || "$$") : "$$",
    image,
    address:     place.vicinity || "",
    placeId:     place.place_id || "",
    lat:         place.geometry.location.lat,
    lng:         place.geometry.location.lng,
    website:     null,
    phone:       null,
    delivery:    null,
    reservable:  null,
    dineIn:      null,
    takeout:     null,
    openNow:     place.opening_hours?.open_now ?? null,
    outdoorSeating: null,
    vegetarian:  null,
  };
}

// ── CUISINE HELPERS ───────────────────────────────────────────────────────────
const TYPE_MAP = {
  japanese_restaurant:"Japanese",   sushi_restaurant:"Japanese",
  chinese_restaurant:"Chinese",     mexican_restaurant:"Mexican",
  indian_restaurant:"Indian",       italian_restaurant:"Italian",
  pizza_restaurant:"Pizza",         french_restaurant:"French",
  thai_restaurant:"Thai",           korean_restaurant:"Korean",
  mediterranean_restaurant:"Mediterranean", american_restaurant:"American",
  barbecue_restaurant:"BBQ",        hamburger_restaurant:"Burgers",
  seafood_restaurant:"Seafood",     steak_house:"Steakhouse",
  sandwich_shop:"Sandwiches",       vietnamese_restaurant:"Vietnamese",
  greek_restaurant:"Greek",         middle_eastern_restaurant:"Middle Eastern",
  bakery:"Bakery & Café",           cafe:"Café",
  fast_food_restaurant:"Fast Food", brunch_restaurant:"Brunch",
  salad_shop:"Healthy",             vegan_restaurant:"Healthy",
  vegetarian_restaurant:"Healthy",
};

function deriveCuisine(types, name) {
  for (const t of types) { if (TYPE_MAP[t]) return TYPE_MAP[t]; }
  const n = (name || "").toLowerCase();
  if (/sushi|ramen|udon|izakaya/.test(n))  return "Japanese";
  if (/taco|burrito|cantina/.test(n))      return "Mexican";
  if (/pizza|pizzeria/.test(n))            return "Pizza";
  if (/burger|shake|smash/.test(n))        return "Burgers";
  if (/bbq|smokehouse|barbecue/.test(n))   return "BBQ";
  if (/curry|masala|tandoor/.test(n))      return "Indian";
  if (/pho|banh mi/.test(n))               return "Vietnamese";
  if (/mcdonald|burger king|wendy|subway|kfc|popeyes|chick.fil/.test(n)) return "Fast Food";
  return "Restaurant";
}

function cuisineEmoji(c) {
  const M = {
    Japanese:"🍣", Chinese:"🍜", Mexican:"🌮", Indian:"🫕", Italian:"🍝",
    French:"🥐", Thai:"🍛", Korean:"🍱", Mediterranean:"🫙", American:"🍔",
    Pizza:"🍕", "Bakery & Café":"🥐", Café:"☕", Seafood:"🦞",
    Steakhouse:"🥩", BBQ:"🍗", Burgers:"🍔", Sandwiches:"🥪",
    Vietnamese:"🍜", Greek:"🫒", "Middle Eastern":"🧆",
    Healthy:"🥗", "Fast Food":"🍟", Brunch:"🥞",
  };
  return M[c] || "🍽";
}

// ── HTTP HELPERS ──────────────────────────────────────────────────────────────
function googleFetch(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let body = "";
      res.on("data", c => body += c);
      res.on("end", () => {
        try { resolve(JSON.parse(body)); }
        catch { reject(new Error("Invalid JSON: " + body.slice(0, 200))); }
      });
    }).on("error", reject);
  });
}

function googlePost(url, extraHeaders, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path:     u.pathname + (u.search || ""),
        method:   "POST",
        headers:  {
          "Content-Type":   "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...extraHeaders,
        },
      },
      res => {
        let data = "";
        res.on("data", c => data += c);
        res.on("end", () => {
          try { resolve(JSON.parse(data)); }
          catch { reject(new Error("Invalid JSON: " + data.slice(0, 200))); }
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function haversine(lat1, lng1, lat2, lng2) {
  const R = 3958.8, dLat = (lat2-lat1)*Math.PI/180, dLng = (lng2-lng1)*Math.PI/180;
  const a = Math.sin(dLat/2)**2 +
    Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

function respond(status, body) {
  return { statusCode: status, headers: HEADERS, body: JSON.stringify(body) };
}
