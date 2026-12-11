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
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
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

  const ogTitle = cleanText($('meta[property="og:title"]').attr('content')) || cleanText($('title').first().text());
  const ogImage = cleanText($('meta[property="og:image"]').attr('content'));
  const ogBrand = cleanText($('meta[property="product:brand"]').attr('content'));
  const metaPrice =
    parseNumber($('meta[property="product:price:amount"]').attr('content')) ||
    parseNumber($('meta[property="og:price:amount"]').attr('content')) ||
    parseNumber($('[itemprop="price"]').attr('content') || $('[itemprop="price"]').first().text());
  const metaCurrency =
    cleanText($('meta[property="product:price:currency"]').attr('content')) ||
    cleanText($('meta[property="og:price:currency"]').attr('content')) ||
    cleanText($('[itemprop="priceCurrency"]').attr('content')) ||
    '';

  let productTitle = ogTitle;
  let brand = ogBrand || null;
  let model = null;
  let image = sanitizeHttpUrl(ogImage);
  let price = metaPrice;
  let currency = metaCurrency || null;
  let availability = null;
  let manufacturerUrl = null;
  let launchDate = null;
  let countryOfOrigin = null;

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const raw = $(el).html();
      if (!raw) return;
      const nodes = flattenJsonLd(JSON.parse(raw));
      for (const n of nodes) {
        const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
        if (!types.some((t) => String(t || '').toLowerCase().includes('product'))) continue;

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
          if (p !== null && (price === null || p < price)) {
            price = p;
            currency = cleanText(off.priceCurrency || currency || 'USD');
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

  return {
    retailer,
    url: pageUrl,
    title: productTitle || retailer,
    brand,
    model,
    image,
    currentPrice: price,
    currency: price !== null ? currency || 'USD' : null,
    originalPrice: null, // Only reported when explicitly verified
    discountPercent: null,
    availability,
    manufacturerUrl,
    launchDate,
    countryOfOrigin,
  };
}

async function searchDuckDuckGoUrls(query, signal) {
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const fetched = await fetchRawHtmlSecure(searchUrl, signal);
  const $ = cheerio.load(fetched.html);
  const urls = [];
  const seenHosts = new Set();

  $('a.result__a[href]').each((_, el) => {
    if (urls.length >= 6) return;
    let href = cleanText($(el).attr('href'));
    if (!href) return;
    try {
      if (href.includes('uddg=')) {
        const u = new URL(href, 'https://html.duckduckgo.com');
        const decoded = u.searchParams.get('uddg');
        if (decoded) href = decoded;
      }
      const parsed = new URL(href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const host = parsed.hostname.replace(/^www\./, '');
      if (!seenHosts.has(host)) {
        seenHosts.add(host);
        urls.push(parsed.href);
      }
    } catch {
      // ignore invalid link
    }
  });

  return urls;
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
    try {
      targetUrls = await searchDuckDuckGoUrls(`${input} buy price`, signal);
    } catch (err) {
      blockedOrFailed.push({
        source: 'Web Search (DuckDuckGo HTML)',
        reason: err.message,
      });
    }
  }

  const offers = [];
  await Promise.all(
    targetUrls.slice(0, 5).map(async (u) => {
      try {
        const page = await fetchRawHtmlSecure(u, signal);
        const extracted = extractProductFromHtml(page.html, page.finalUrl);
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

  // Pick lowest verified price (group by currency or numeric fallback if single currency)
  const pricedOffers = offers.filter((o) => o.currentPrice !== null);
  let lowestOfferUrl = null;
  if (pricedOffers.length > 0) {
    const sorted = [...pricedOffers].sort((a, b) => a.currentPrice - b.currentPrice);
    lowestOfferUrl = sorted[0].url;
  }

  const primary = offers.find((o) => o.image || o.brand || o.title) || offers[0] || null;
  const officialSite =
    offers.find((o) => o.manufacturerUrl)?.manufacturerUrl ||
    (primary?.brand
      ? offers.find((o) => o.retailer.includes(primary.brand.toLowerCase().replace(/\s+/g, '')))?.url || null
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
          launchDate: offers.find((o) => o.launchDate)?.launchDate || null,
          countryOfManufacture: offers.find((o) => o.countryOfOrigin)?.countryOfOrigin || null,
        }
      : null,
    lowestVerifiedPriceUrl: lowestOfferUrl,
    offers: offers.map((o) => ({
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
