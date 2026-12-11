import * as cheerio from 'cheerio';
import { fetchRawHtmlSecure } from './webFetchService.js';

function cleanText(val = '') {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

export function sanitizeHttpUrl(rawUrl) {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function parseNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val > 0 ? val : null;
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function detectCurrencyFromText(raw = '', fallback = null) {
  const text = String(raw || '');
  if (text.includes('₹') || /\bINR\b/i.test(text)) return 'INR';
  if (text.includes('$') || /\bUSD\b/i.test(text)) return 'USD';
  if (text.includes('€') || /\bEUR\b/i.test(text)) return 'EUR';
  if (text.includes('£') || /\bGBP\b/i.test(text)) return 'GBP';
  return fallback;
}

function flattenJsonLd(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) flattenJsonLd(item, out);
    return out;
  }
  if (typeof node === 'object') {
    out.push(node);
    if (Array.isArray(node['@graph'])) {
      flattenJsonLd(node['@graph'], out);
    }
  }
  return out;
}

export function extractProductFromHtml(html, pageUrl) {
  const $ = cheerio.load(html);
  const parsedUrl = new URL(pageUrl);
  const retailer = parsedUrl.hostname.replace(/^www\./, '');

  const ogTitle =
    cleanText($('meta[property="og:title"]').attr('content')) ||
    cleanText($('h1').first().text()) ||
    cleanText($('title').first().text());
  const ogImage = cleanText($('meta[property="og:image"]').attr('content'));
  const ogBrand = cleanText($('meta[property="product:brand"]').attr('content'));
  const rawMetaPrice =
    $('meta[property="product:price:amount"]').attr('content') ||
    $('meta[property="og:price:amount"]').attr('content') ||
    $('[itemprop="price"]').attr('content') ||
    $('[itemprop="price"]').first().text() ||
    '';
  const metaPrice = parseNumber(rawMetaPrice);
  const metaCurrency =
    cleanText($('meta[property="product:price:currency"]').attr('content')) ||
    cleanText($('meta[property="og:price:currency"]').attr('content')) ||
    cleanText($('[itemprop="priceCurrency"]').attr('content')) ||
    detectCurrencyFromText(rawMetaPrice, null);

  let productTitle = ogTitle;
  let brand = ogBrand || null;
  let model = null;
  let image = sanitizeHttpUrl(ogImage);
  let price = metaPrice;
  let originalPrice = null;
  let currency = metaCurrency || null;
  let availability = null;
  let manufacturerUrl = null;
  let launchDate = null;
  let countryOfOrigin = null;

  let hasProductSchema =
    cleanText($('meta[property="og:type"]').attr('content')).toLowerCase() === 'product' ||
    metaPrice !== null;

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const raw = $(el).html();
      if (!raw) return;
      const nodes = flattenJsonLd(JSON.parse(raw));
      for (const n of nodes) {
        const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
        if (!types.some((t) => String(t || '').toLowerCase().includes('product'))) continue;
        hasProductSchema = true;

        if (n.name) productTitle = cleanText(n.name);
        if (n.brand) {
          brand = typeof n.brand === 'string' ? cleanText(n.brand) : cleanText(n.brand.name);
        }
        if (n.model || n.mpn || n.sku) {
          model = cleanText(n.model || n.mpn || n.sku);
        }
        if (n.image) {
          const firstImg = Array.isArray(n.image) ? n.image[0] : n.image;
          const candidateImg = typeof firstImg === 'string' ? firstImg : firstImg?.url;
          image = sanitizeHttpUrl(candidateImg) || image;
        }
        if (n.manufacturer) {
          if (typeof n.manufacturer === 'object' && n.manufacturer.url) {
            manufacturerUrl = sanitizeHttpUrl(n.manufacturer.url) || manufacturerUrl;
          }
          if (!brand && typeof n.manufacturer === 'object' && n.manufacturer.name) {
            brand = cleanText(n.manufacturer.name);
          }
        }
        if (n.releaseDate) {
          launchDate = cleanText(n.releaseDate);
        }
        if (n.countryOfOrigin) {
          countryOfOrigin =
            typeof n.countryOfOrigin === 'string'
              ? cleanText(n.countryOfOrigin)
              : cleanText(n.countryOfOrigin.name);
        }

        const offers = Array.isArray(n.offers) ? n.offers : n.offers ? [n.offers] : [];
        for (const off of offers) {
          const p = parseNumber(off.price ?? off.lowPrice);
          const hp = parseNumber(off.highPrice);
          if (p !== null && (price === null || p < price)) {
            price = p;
            currency = cleanText(off.priceCurrency || currency || 'USD');
          }
          if (hp !== null && price !== null && hp > price && (originalPrice === null || hp > originalPrice)) {
            originalPrice = hp;
          }
          if (off.availability) {
            availability = cleanText(String(off.availability).split('/').pop());
          }
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  });

  // Retailer-specific DOM fallback (e.g. Flipkart, Croma, Reliance Digital) without fabricating data
  if (retailer.includes('flipkart.com')) {
    const fkTitle = cleanText($('h1 span.VU-ZEz, h1.yhB1nd, h1').first().text());
    if (fkTitle) productTitle = fkTitle;
    const fkPriceText = cleanText($('div.Nx9bqj.CxhGGd, div.Nx9bqj, div._30jeq3').first().text());
    const fkMrpText = cleanText($('div.yRaY8j.A6+E6v, div.yRaY8j, div._3I9_wc').first().text());
    const fkPrice = parseNumber(fkPriceText);
    const fkMrp = parseNumber(fkMrpText);
    if (fkPrice !== null && price === null) {
      price = fkPrice;
      currency = detectCurrencyFromText(fkPriceText, 'INR');
    }
    if (fkMrp !== null && price !== null && fkMrp > price) {
      originalPrice = fkMrp;
    }
    const fkImg = sanitizeHttpUrl($('img.DByuf4, img._396cs4').first().attr('src'));
    if (fkImg && !image) image = fkImg;
  }

  // Amazon / Croma / Reliance DOM fallback if JSON-LD omitted price
  if (price === null) {
    const domPriceText = cleanText(
      $(
        '#corePriceDisplay_desktop_feature_div .a-price-whole, .a-price .a-offscreen, .pdp-price, .offer-price'
      )
        .first()
        .text()
    );
    const domPrice = parseNumber(domPriceText);
    if (domPrice !== null) {
      price = domPrice;
      currency = detectCurrencyFromText(domPriceText, currency || (retailer.endsWith('.in') ? 'INR' : 'USD'));
    }
  }

  const verifiedOriginal = originalPrice !== null && price !== null && originalPrice > price ? originalPrice : null;
  const discountPercent =
    verifiedOriginal !== null ? Math.round(((verifiedOriginal - price) / verifiedOriginal) * 100) : null;

  return {
    retailer,
    url: pageUrl,
    title: productTitle || retailer,
    brand,
    model,
    image,
    hasProductSchema,
    currentPrice: price,
    currency: price !== null ? currency || 'USD' : null,
    originalPrice: verifiedOriginal,
    discountPercent,
    availability,
    manufacturerUrl,
    launchDate,
    countryOfOrigin,
  };
}

const NON_PRODUCT_HOST_PATTERNS = [
  /^account\./i,
  /^login\./i,
  /^auth\./i,
  /^support\./i,
  /^help\./i,
  /^news\./i,
  /\.gov(\.[a-z]{2})?$/i,
  /\.nic\.in$/i,
  /\.edu(\.[a-z]{2})?$/i,
  /wikipedia\.org$/i,
  /ottawacitizen\.com$/i,
  /greenbuildingindex\.org$/i,
];

const NON_PRODUCT_TITLE_REGEX =
  /\b(sign in|log in|create account|my account|privacy policy|terms of service|help center|support portal|latest technology news|breaking news)\b/i;

export function tokenizeProductQuery(query = '') {
  const spaced = cleanText(query)
    .toLowerCase()
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-z])/gi, '$1 $2');
  const rawTokens = spaced.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 || /^\d+$/.test(t));
  const stopWords = new Set(['buy', 'price', 'online', 'india', 'best', 'the', 'for', 'and', 'with']);
  return [...new Set(rawTokens.filter((t) => !stopWords.has(t)))];
}

export function isRelevantProductOffer(offer, query) {
  if (!offer || !offer.url) return false;
  let host = '';
  try {
    host = new URL(offer.url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return false;
  }

  const queryLower = cleanText(query).toLowerCase();
  if (NON_PRODUCT_HOST_PATTERNS.some((re) => re.test(host))) {
    return false;
  }
  if (host.includes('playstation.com') && !queryLower.includes('playstation')) {
    return false;
  }
  if (NON_PRODUCT_TITLE_REGEX.test(offer.title || '')) {
    return false;
  }

  const hasProductSignal =
    offer.currentPrice !== null || Boolean(offer.hasProductSchema) || Boolean(offer.model);
  if (!hasProductSignal) {
    return false;
  }

  const tokens = tokenizeProductQuery(query);
  if (tokens.length === 0) return true;

  const haystack = `${offer.title || ''} ${offer.brand || ''} ${offer.model || ''} ${offer.url || ''}`
    .toLowerCase()
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-z])/gi, '$1 $2');

  const modelTokens = tokens.filter((t) => /\d/.test(t));
  for (const mt of modelTokens) {
    if (!haystack.includes(mt)) return false;
  }

  const matchedCount = tokens.filter((t) => haystack.includes(t)).length;
  return matchedCount >= Math.max(1, Math.ceil(tokens.length * 0.6));
}

export function deduplicateOffers(rawOffers = []) {
  const seen = new Set();
  const deduped = [];
  for (const o of rawOffers) {
    if (!o) continue;
    let normPath = '';
    try {
      const u = new URL(o.url);
      normPath = `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      normPath = String(o.url || '').toLowerCase();
    }
    const normTitle = cleanText(o.title || '').toLowerCase();
    const normModel = cleanText(o.model || '').toLowerCase();
    const priceKey = o.currentPrice !== null && o.currentPrice !== undefined ? String(o.currentPrice) : 'unverified';
    const key = `${o.retailer || ''}::${normPath}::${normModel || normTitle}::${priceKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(o);
  }
  return deduped;
}

const IGNORED_SEARCH_HOSTS = new Set([
  'duckduckgo.com',
  'html.duckduckgo.com',
  'lite.duckduckgo.com',
  'bing.com',
  'www.bing.com',
  'search.yahoo.com',
  'google.com',
  'www.google.com',
  'youtube.com',
  'www.youtube.com',
  'facebook.com',
  'www.facebook.com',
  'instagram.com',
  'x.com',
  'twitter.com',
  'reddit.com',
  'www.reddit.com',
]);

const PREFERRED_RETAILERS = [
  'flipkart.com',
  'amazon.in',
  'amazon.com',
  'croma.com',
  'reliancedigital.in',
  'apple.com',
  'samsung.com',
  'sony.com',
  'bestbuy.com',
  'walmart.com',
];

function decodeSearchRedirectUrl(href) {
  if (!href) return href;
  try {
    if (href.includes('uddg=')) {
      const u = new URL(href, 'https://html.duckduckgo.com');
      return u.searchParams.get('uddg') || href;
    }
    if (href.includes('bing.com/ck/a')) {
      const u = new URL(href);
      const encoded = u.searchParams.get('u');
      if (encoded && encoded.startsWith('a1')) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    if (href.includes('RU=')) {
      const m = href.match(/\/RU=([^/]+)\//);
      if (m?.[1]) return decodeURIComponent(m[1]);
    }
  } catch {
    // ignore decode failure
  }
  return href;
}

function extractSearchResultUrls(html, sourceHost) {
  const $ = cheerio.load(html);
  const urls = [];
  const selectors = [
    'a.result__a[href]', // DDG HTML
    'a.result-link[href]', // DDG Lite
    'li.b_algo h2 a[href]', // Bing
    'div.dd.algo h3 a[href]', // Yahoo
    'a[href]',
  ];

  for (const sel of selectors) {
    $(sel).each((_, el) => {
      if (urls.length >= 12) return;
      let href = cleanText($(el).attr('href'));
      if (!href || href.startsWith('#') || href.startsWith('/')) return;
      try {
        href = decodeSearchRedirectUrl(href);
        const parsed = new URL(href);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
        const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
        if (IGNORED_SEARCH_HOSTS.has(host) || host === sourceHost) return;
        urls.push(parsed.href);
      } catch {
        // ignore invalid URL
      }
    });
    if (urls.length >= 6) break;
  }
  return urls;
}

function extractFlipkartSearchUrls(html) {
  const $ = cheerio.load(html);
  const urls = [];
  const seen = new Set();
  $('a[href*="/p/"]').each((_, el) => {
    if (urls.length >= 3) return;
    const href = cleanText($(el).attr('href'));
    if (!href) return;
    try {
      const abs = new URL(href, 'https://www.flipkart.com');
      abs.hash = '';
      // Keep clean canonical product URL without tracking params
      const pid = abs.searchParams.get('pid');
      const cleanUrl = pid
        ? `https://www.flipkart.com${abs.pathname}?pid=${encodeURIComponent(pid)}`
        : `https://www.flipkart.com${abs.pathname}`;
      if (!seen.has(cleanUrl)) {
        seen.add(cleanUrl);
        urls.push(cleanUrl);
      }
    } catch {
      // ignore
    }
  });
  return urls;
}

async function searchAcrossPublicEngines(query, signal) {
  const engines = [
    {
      name: 'Flipkart Search',
      host: 'flipkart.com',
      url: `https://www.flipkart.com/search?q=${encodeURIComponent(query)}`,
      isFlipkart: true,
    },
    {
      name: 'Bing Search',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`${query} buy price`)}`,
    },
    {
      name: 'DuckDuckGo Lite',
      host: 'lite.duckduckgo.com',
      url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(`${query} buy price`)}`,
    },
    {
      name: 'DuckDuckGo HTML',
      host: 'html.duckduckgo.com',
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${query} buy price`)}`,
    },
  ];

  const settled = await Promise.allSettled(
    engines.map(async (eng) => {
      const res = await fetchRawHtmlSecure(eng.url, signal, { maxBytes: 2 * 1024 * 1024 });
      return {
        engine: eng.name,
        urls: eng.isFlipkart
          ? extractFlipkartSearchUrls(res.html)
          : extractSearchResultUrls(res.html, eng.host),
      };
    })
  );

  const collected = [];
  const seenKeys = new Set();
  const engineErrors = [];

  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    if (r.status === 'fulfilled') {
      for (const u of r.value.urls) {
        try {
          const parsed = new URL(u);
          const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
          // Allow up to 2 distinct product URLs from Flipkart, 1 per other host
          const dedupeKey = host === 'flipkart.com' ? u : host;
          if (!seenKeys.has(dedupeKey)) {
            seenKeys.add(dedupeKey);
            collected.push(u);
          }
        } catch {
          // ignore
        }
      }
    } else {
      engineErrors.push({
        source: engines[i].name,
        reason: r.reason?.message || 'Search request failed',
      });
    }
  }

  collected.sort((a, b) => {
    const ha = new URL(a).hostname.toLowerCase();
    const hb = new URL(b).hostname.toLowerCase();
    const pa = PREFERRED_RETAILERS.some((d) => ha.includes(d)) ? 0 : 1;
    const pb = PREFERRED_RETAILERS.some((d) => hb.includes(d)) ? 0 : 1;
    return pa - pb;
  });

  return {
    urls: collected.slice(0, 7),
    engineErrors: collected.length > 0 ? [] : engineErrors,
  };
}

/**
 * Compare verified product prices and metadata from real accessible webpages.
 * Never fabricates prices, discounts, launch dates, manufacturing details, or trends.
 */
export async function compareProductPrices(queryOrUrl, signal) {
  const input = cleanText(queryOrUrl);
  const isUrl = /^https?:\/\//i.test(input);
  const checkedAt = new Date().toISOString();

  let targetUrls = [];
  const blockedOrFailed = [];

  if (isUrl) {
    targetUrls = [input];
  } else {
    const searchRes = await searchAcrossPublicEngines(input, signal);
    targetUrls = searchRes.urls;
    blockedOrFailed.push(...searchRes.engineErrors);
  }

  const offers = [];
  await Promise.all(
    targetUrls.map(async (u) => {
      try {
        const page = await fetchRawHtmlSecure(u, signal);
        const extracted = extractProductFromHtml(page.html, page.finalUrl);
        if (!isUrl && !isRelevantProductOffer(extracted, input)) {
          blockedOrFailed.push({
            source: extracted.retailer,
            url: extracted.url,
            reason: 'Excluded: not a verified matching product page for this query.',
          });
          return;
        }
        offers.push(extracted);
      } catch (err) {
        let host = u;
        try {
          host = new URL(u).hostname.replace(/^www\./, '');
        } catch {
          // ignore
        }
        blockedOrFailed.push({
          source: host,
          url: u,
          reason: err.message,
        });
      }
    })
  );

  const uniqueOffers = deduplicateOffers(offers);
  const pricedOffers = uniqueOffers.filter((o) => o.currentPrice !== null);
  let lowestOfferUrl = null;
  if (pricedOffers.length > 0) {
    const sorted = [...pricedOffers].sort((a, b) => a.currentPrice - b.currentPrice);
    lowestOfferUrl = sorted[0].url;
  }

  const primary = uniqueOffers.find((o) => o.image || o.brand || o.title) || uniqueOffers[0] || null;
  const officialSite =
    uniqueOffers.find((o) => o.manufacturerUrl)?.manufacturerUrl ||
    (primary?.brand
      ? uniqueOffers.find((o) => o.retailer.includes(primary.brand.toLowerCase().replace(/\s+/g, '')))?.url || null
      : null);

  return {
    query: input,
    mode: isUrl ? 'url' : 'search',
    lastCheckedAt: checkedAt,
    product: primary
      ? {
          title: primary.title,
          brand: primary.brand || null,
          model: primary.model || null,
          image: primary.image || null,
          officialWebsite: officialSite,
          launchDate: uniqueOffers.find((o) => o.launchDate)?.launchDate || null,
          countryOfManufacture: uniqueOffers.find((o) => o.countryOfOrigin)?.countryOfOrigin || null,
        }
      : null,
    lowestVerifiedPriceUrl: lowestOfferUrl,
    offers: uniqueOffers.map((o) => ({
      ...o,
      isLowestVerified: o.url === lowestOfferUrl,
    })),
    priceHistory: {
      available: false,
      note: 'Historical price trends are not available without a dedicated price-tracking history database.',
    },
    unavailableOrBlocked: blockedOrFailed,
  };
}
