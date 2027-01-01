import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import db from '../database/db.js';
import { fetchRawHtmlSecure } from './webFetchService.js';
import { renderPageHtmlWithBrowser } from './browserRenderService.js';
import {
  RETAILER_ADAPTERS,
  canonicalizeRetailerUrl,
  extractProductSpecs,
  inferBrandFromText,
  resolveRetailerDisplayName,
} from './retailerAdapters.js';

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

const EMI_OR_SAVINGS_RE =
  /(\/\s*mo\b|per\s*month|\bemi\b|\binstallment|\bsave\s*[\$₹€£]|\byou\s*save\b|\bcashback\b|\boff\b\s*$|\bdiscount\b)/i;

function isEmiOrSavingsText(raw = '') {
  return EMI_OR_SAVINGS_RE.test(String(raw || ''));
}

function parseNumber(val, { allowCommas = true } = {}) {
  if (typeof val === 'number' && Number.isFinite(val)) return val > 0 ? val : null;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || isEmiOrSavingsText(trimmed)) return null;

  // Match first realistic price token (avoids concatenating two numbers in one string)
  const match = trimmed.match(/(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/);
  if (!match) return null;
  const cleaned = allowCommas ? match[1].replace(/,/g, '') : match[1];
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function detectCurrencyFromText(raw = '', fallback = null) {
  const text = String(raw || '');
  if (text.includes('₹') || /\bINR\b/i.test(text) || /\bRs\.?\b/i.test(text)) return 'INR';
  if (text.includes('$') || /\bUSD\b/i.test(text)) return 'USD';
  if (text.includes('€') || /\bEUR\b/i.test(text)) return 'EUR';
  if (text.includes('£') || /\bGBP\b/i.test(text)) return 'GBP';
  if (text.includes('¥') || /\bJPY\b/i.test(text)) return 'JPY';
  return fallback;
}

function inferDefaultCurrencyForHost(hostname = '') {
  const h = hostname.toLowerCase();
  if (h.endsWith('.in') || h.includes('flipkart.com') || h.includes('croma.com') || h.includes('reliancedigital.in')) {
    return 'INR';
  }
  if (h.endsWith('.co.uk')) return 'GBP';
  if (h.endsWith('.de') || h.endsWith('.fr') || h.endsWith('.es') || h.endsWith('.it')) return 'EUR';
  return 'USD';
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
    if (Array.isArray(node.hasVariant)) {
      flattenJsonLd(node.hasVariant, out);
    }
  }
  return out;
}

function normalizeAvailability(raw) {
  if (!raw) return null;
  const val = cleanText(String(raw).split('/').pop());
  if (!val) return null;
  if (/instock|in_stock|available/i.test(val)) return 'InStock';
  if (/outofstock|out_of_stock|soldout|unavailable/i.test(val)) return 'OutOfStock';
  if (/preorder/i.test(val)) return 'PreOrder';
  return val;
}

function extractVariantFromText(text = '') {
  const cleaned = cleanText(text);
  const parts = [];
  const storageMatch = cleaned.match(/\b(\d+\s*(?:GB|TB))\b/i);
  if (storageMatch) parts.push(storageMatch[1].replace(/\s+/g, '').toUpperCase());
  const ramMatch = cleaned.match(/\b(\d+\s*GB\s*RAM)\b/i);
  if (ramMatch) parts.push(ramMatch[1].replace(/\s+/g, ' ').toUpperCase());
  const colorMatch = cleaned.match(
    /\b(Black|White|Silver|Blue|Red|Green|Gold|Titanium|Midnight|Starlight|Pink|Purple|Gray|Grey)\b/i
  );
  if (colorMatch) parts.push(colorMatch[1]);
  return parts.length > 0 ? [...new Set(parts)].join(' / ') : null;
}

function extractEmbeddedProductState($) {
  let result = null;

  // 1. Shopify embedded analytics / product JSON
  $('script').each((_, el) => {
    if (result) return;
    const text = $(el).html() || '';
    const type = ($(el).attr('type') || '').toLowerCase();

    if (type === 'application/json' && ($(el).attr('data-product-json') !== undefined || $(el).attr('id')?.includes('ProductJson'))) {
      try {
        const p = JSON.parse(text);
        if (p && (p.title || p.variants)) {
          const v = Array.isArray(p.variants) ? p.variants[0] : null;
          const rawPrice = v?.price ?? p.price;
          const priceNum = typeof rawPrice === 'number' && rawPrice > 1000 && !String(rawPrice).includes('.')
            ? rawPrice / 100
            : parseNumber(String(rawPrice ?? ''));
          const rawCompare = v?.compare_at_price ?? p.compare_at_price;
          const compareNum = typeof rawCompare === 'number' && rawCompare > 1000 && !String(rawCompare).includes('.')
            ? rawCompare / 100
            : parseNumber(String(rawCompare ?? ''));
          result = {
            method: 'shopify',
            title: cleanText(p.title),
            brand: cleanText(p.vendor) || null,
            price: priceNum,
            originalPrice: compareNum && priceNum && compareNum > priceNum ? compareNum : null,
            currency: cleanText(p.currency) || null,
            availability: v?.available === false ? 'OutOfStock' : v?.available === true ? 'InStock' : null,
            variant: v?.title && v.title !== 'Default Title' ? cleanText(v.title) : null,
            image: sanitizeHttpUrl(p.featured_image || (Array.isArray(p.images) ? p.images[0] : null)),
          };
          return;
        }
      } catch {
        // ignore invalid Shopify JSON
      }
    }

    if (text.includes('ShopifyAnalytics.meta') || text.includes('var meta = {"product"')) {
      const m = text.match(/var\s+meta\s*=\s*(\{[\s\S]*?"product"\s*:[\s\S]*?\});/);
      if (m?.[1]) {
        try {
          const parsed = JSON.parse(m[1]);
          const p = parsed?.product;
          const v = Array.isArray(p?.variants) ? p.variants[0] : null;
          if (p && v?.price) {
            const priceNum = Number(v.price) > 0 ? Number(v.price) / 100 : null;
            result = {
              method: 'shopify',
              title: cleanText(v.name || p.type || ''),
              brand: cleanText(p.vendor) || null,
              price: priceNum,
              originalPrice: null,
              currency: cleanText(parsed?.currency) || null,
              availability: null,
              variant: null,
              image: null,
            };
          }
        } catch {
          // ignore
        }
      }
    }
  });

  if (result) return result;

  // 2. WooCommerce variations / price JSON
  const wooForm = $('form.variations_form[data-product_variations]').first();
  if (wooForm.length) {
    try {
      const vars = JSON.parse(wooForm.attr('data-product_variations') || '[]');
      if (Array.isArray(vars) && vars.length > 0) {
        const first = vars.find((v) => v.is_in_stock) || vars[0];
        const p = parseNumber(first.display_price);
        const reg = parseNumber(first.display_regular_price);
        if (p !== null) {
          return {
            method: 'woocommerce',
            title: cleanText($('h1.product_title, h1').first().text()),
            brand: null,
            price: p,
            originalPrice: reg && reg > p ? reg : null,
            currency: detectCurrencyFromText(first.price_html || '', null),
            availability: first.is_in_stock === false ? 'OutOfStock' : 'InStock',
            variant: first.attributes ? Object.values(first.attributes).filter(Boolean).join(' / ') : null,
            image: sanitizeHttpUrl(first.image?.url || first.image?.src),
          };
        }
      }
    } catch {
      // ignore
    }
  }

  // 3. Next.js __NEXT_DATA__ or Nuxt __NUXT_DATA__ bounded product scan
  const nextRaw = $('#__NEXT_DATA__').html() || $('#__NUXT_DATA__').html();
  if (nextRaw && nextRaw.length < 750000) {
    try {
      const root = JSON.parse(nextRaw);
      const queue = [root];
      let visited = 0;
      while (queue.length > 0 && visited < 400) {
        visited += 1;
        const cur = queue.shift();
        if (!cur || typeof cur !== 'object') continue;
        if (Array.isArray(cur)) {
          for (const item of cur.slice(0, 30)) queue.push(item);
          continue;
        }
        const candPrice = parseNumber(
          cur.sellingPrice ?? cur.salePrice ?? cur.finalPrice ?? cur.offerPrice ?? cur.price
        );
        const candTitle = typeof cur.title === 'string' ? cur.title : typeof cur.name === 'string' ? cur.name : '';
        if (candPrice !== null && candTitle && candTitle.length >= 6 && (cur.currency || cur.mrp || cur.brand || cur.sku)) {
          const candMrp = parseNumber(cur.mrp ?? cur.originalPrice ?? cur.listPrice ?? cur.regularPrice);
          return {
            method: 'next-data',
            title: cleanText(candTitle),
            brand: typeof cur.brand === 'string' ? cleanText(cur.brand) : cleanText(cur.brand?.name || '') || null,
            price: candPrice,
            originalPrice: candMrp && candMrp > candPrice ? candMrp : null,
            currency: cleanText(cur.currency || cur.priceCurrency || '') || null,
            availability: cur.inStock === false ? 'OutOfStock' : cur.inStock === true ? 'InStock' : null,
            variant: cur.variant ? cleanText(String(cur.variant)) : null,
            image: sanitizeHttpUrl(cur.image || cur.imageUrl || cur.thumbnail),
          };
        }
        for (const k of Object.keys(cur).slice(0, 25)) {
          if (cur[k] && typeof cur[k] === 'object') queue.push(cur[k]);
        }
      }
    } catch {
      // ignore invalid Next/Nuxt JSON
    }
  }

  return null;
}

export function isChallengeOrCaptchaHtml(html = '', statusCode = 200) {
  if (statusCode === 202 || statusCode === 401 || statusCode === 403 || statusCode === 429) {
    return true;
  }
  const lower = String(html || '').toLowerCase();
  if (
    /<title[^>]*>\s*(verification\s*completed|just a moment|attention required|robot check|access denied)[^<]*<\/title>/i.test(
      lower
    )
  ) {
    return true;
  }
  if (lower.length < 40000 && /cf-challenge|challenge-platform|px-captcha|g-recaptcha|h-captcha|verify you are human|are you a human|robot check|sorry, we just need to make sure you're not a robot|enter the characters you see below/i.test(lower)) {
    return true;
  }
  return false;
}

function isGenericUiTitle(text = '') {
  const lower = cleanText(text).toLowerCase();
  if (!lower || lower.length < 3) return true;
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(lower)) return true;
  if (/^(iqoo|samsung|sony|apple|oneplus|realme|xiaomi|vivo|category|categories)$/i.test(lower)) {
    return true;
  }
  if (/latest\s+.*\s+models|models\s*&\s*prices|all\s+categories|mobile\s+phones\s*[–-]/i.test(lower)) {
    return true;
  }
  return /^(add to your order|add to cart|buy now|sign in|log in|shopping cart|customer reviews|product details|verificationcompleted|buy products online at best price|online shopping|mobile phones|smartphones|electronics)/.test(
    lower
  );
}

function isLikelyProductListingUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname.replace(/\/+$/, '');
    if (!path || path === '/' || path === '/in' || path === '/en') return false;
    if (/^\/(store|category|categories|brands?|deals|offers|search|mobile-phones-store|electronics)$/i.test(path)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function extractProductFromHtml(html, pageUrl, options = {}) {
  const $ = cheerio.load(html);
  const parsedUrl = new URL(pageUrl);
  const retailer = parsedUrl.hostname.replace(/^www\./, '');
  const defaultCurrency = inferDefaultCurrencyForHost(retailer);
  const checkedAt = options.checkedAt || new Date().toISOString();

  const titleCandidates = [
    cleanText($('#productTitle').first().text()),
    cleanText($('h1#title').first().text()),
    cleanText($('[data-testid="product-title"]').first().text()),
    cleanText($('meta[property="og:title"]').attr('content')),
    cleanText($('[itemprop="name"]').first().text()),
    ...$('h1')
      .map((_, el) => cleanText($(el).text()))
      .get(),
    cleanText($('title').first().text()).replace(/\s*[:|\-]\s*(Amazon\.in|Flipkart\.com|Croma|Reliance Digital|Myntra|Tata CLiQ).*$/i, ''),
  ];
  const ogTitle = titleCandidates.find((t) => !isGenericUiTitle(t)) || '';
  const ogImage =
    cleanText($('meta[property="og:image"]').attr('content')) ||
    cleanText($('#landingImage').attr('data-old-hires')) ||
    cleanText($('#landingImage').attr('src'));
  const ogBrand =
    cleanText($('meta[property="product:brand"]').attr('content')) ||
    cleanText($('[itemprop="brand"]').first().text());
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
  let model = cleanText($('[itemprop="model"], [itemprop="sku"], [itemprop="mpn"]').first().text()) || null;
  let sku = cleanText($('[itemprop="sku"]').first().text()) || null;
  let gtin = cleanText($('[itemprop="gtin13"], [itemprop="gtin12"], [itemprop="gtin"]').first().text()) || null;
  let image = sanitizeHttpUrl(ogImage);
  let price = metaPrice;
  let originalPrice = null;
  let currency = metaCurrency || null;
  let availability = normalizeAvailability(
    $('meta[property="product:availability"]').attr('content') ||
      $('[itemprop="availability"]').attr('href') ||
      $('[itemprop="availability"]').attr('content')
  );
  let seller = cleanText($('[itemprop="seller"]').first().text()) || null;
  let variant = null;
  let deliveryCharge = null;
  let manufacturerUrl = null;
  let launchDate = null;
  let countryOfOrigin = null;
  let extractionMethod = metaPrice !== null ? 'microdata-og' : null;

  let hasProductSchema =
    cleanText($('meta[property="og:type"]').attr('content')).toLowerCase() === 'product' ||
    metaPrice !== null;

  // Priority 1: JSON-LD Product / Offer / AggregateOffer / @graph
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const raw = $(el).html();
      if (!raw) return;
      const nodes = flattenJsonLd(JSON.parse(raw));
      for (const n of nodes) {
        const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
        if (!types.some((t) => String(t || '').toLowerCase().includes('product'))) continue;
        hasProductSchema = true;

        if (n.name && !isGenericUiTitle(n.name)) productTitle = cleanText(n.name);
        if (n.brand) {
          brand = typeof n.brand === 'string' ? cleanText(n.brand) : cleanText(n.brand.name);
        }
        if (n.model || n.mpn || n.sku) {
          model = cleanText(n.model || n.mpn || n.sku);
        }
        if (n.sku) {
          sku = cleanText(n.sku);
        }
        if (n.gtin13 || n.gtin12 || n.gtin14 || n.gtin8 || n.gtin) {
          gtin = cleanText(n.gtin13 || n.gtin12 || n.gtin14 || n.gtin8 || n.gtin);
        }
        if (n.color || n.size) {
          variant = [n.color, n.size].filter(Boolean).map(cleanText).join(' / ') || variant;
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
        if (n.releaseDate) launchDate = cleanText(n.releaseDate);
        if (n.countryOfOrigin) {
          countryOfOrigin =
            typeof n.countryOfOrigin === 'string'
              ? cleanText(n.countryOfOrigin)
              : cleanText(n.countryOfOrigin.name);
        }

        const rawOffers = Array.isArray(n.offers) ? n.offers : n.offers ? [n.offers] : [];
        const flatOffers = [];
        for (const off of rawOffers) {
          if (!off) continue;
          if (Array.isArray(off.offers)) flatOffers.push(...off.offers);
          else flatOffers.push(off);
        }

        for (const off of flatOffers) {
          const p = parseNumber(off.price ?? off.lowPrice);
          const hp = parseNumber(off.highPrice);
          if (p !== null && (price === null || p < price)) {
            price = p;
            currency = cleanText(off.priceCurrency || currency || defaultCurrency);
            extractionMethod = 'json-ld';
          }
          if (hp !== null && price !== null && hp > price && (originalPrice === null || hp > originalPrice)) {
            originalPrice = hp;
          }
          if (off.availability) {
            availability = normalizeAvailability(off.availability) || availability;
          }
          if (off.seller) {
            seller = typeof off.seller === 'string' ? cleanText(off.seller) : cleanText(off.seller.name) || seller;
          }
          if (off.shippingDetails?.shippingRate?.value !== undefined) {
            const shipVal = parseNumber(off.shippingDetails.shippingRate.value);
            const shipCur = cleanText(off.shippingDetails.shippingRate.currency || currency || defaultCurrency);
            deliveryCharge = shipVal === null ? 'Free' : `${shipCur} ${shipVal}`;
          }
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  });

  // Priority 2: Embedded State (Shopify, WooCommerce, Next.js, Nuxt)
  if (retailer.includes('amazon.')) {
    const amzTitle = cleanText($('#productTitle').first().text());
    if (amzTitle && !isGenericUiTitle(amzTitle)) productTitle = amzTitle;
    const amzImg = sanitizeHttpUrl(
      $('#landingImage').attr('data-old-hires') || $('#landingImage').attr('src')
    );
    if (amzImg && !image) image = amzImg;
    const amzBrand = cleanText($('#bylineInfo').first().text())
      .replace(/^(Visit the |Brand:\s*)/i, '')
      .replace(/\s+Store$/i, '');
    if (amzBrand && !brand) brand = amzBrand;
    const amzAvail = normalizeAvailability($('#availability span').first().text());
    if (amzAvail && !availability) availability = amzAvail;
  }

  if (price === null) {
    const embedded = extractEmbeddedProductState($);
    if (embedded) {
      if (embedded.title && !productTitle) productTitle = embedded.title;
      else if (embedded.title && embedded.title.length > 4 && productTitle === retailer) productTitle = embedded.title;
      if (embedded.brand && !brand) brand = embedded.brand;
      if (embedded.price !== null) {
        price = embedded.price;
        currency = embedded.currency || currency || defaultCurrency;
        extractionMethod = embedded.method;
      }
      if (embedded.originalPrice !== null && originalPrice === null) {
        originalPrice = embedded.originalPrice;
      }
      if (embedded.availability && !availability) availability = embedded.availability;
      if (embedded.variant && !variant) variant = embedded.variant;
      if (embedded.image && !image) image = embedded.image;
      hasProductSchema = true;
    }
  }

  // Priority 3: Flipkart & Universal HTML DOM extraction
  if (retailer.includes('flipkart.com')) {
    const fkTitle = cleanText($('h1 span.VU-ZEz, h1.yhB1nd, h1').first().text());
    if (fkTitle && !isGenericUiTitle(fkTitle)) productTitle = fkTitle;
    const fkPriceText = cleanText($('div.Nx9bqj.CxhGGd, div.Nx9bqj, div._30jeq3').first().text());
    const fkMrpText = cleanText($('div.yRaY8j.A6+E6v, div.yRaY8j, div._3I9_wc').first().text());
    const fkPrice = parseNumber(fkPriceText);
    const fkMrp = parseNumber(fkMrpText);
    if (fkPrice !== null && price === null) {
      price = fkPrice;
      currency = detectCurrencyFromText(fkPriceText, 'INR');
      extractionMethod = 'html-dom';
    }
    if (fkMrp !== null && price !== null && fkMrp > price) {
      originalPrice = fkMrp;
    }
    const fkImg = sanitizeHttpUrl($('img.DByuf4, img._396cs4').first().attr('src'));
    if (fkImg && !image) image = fkImg;
    const fkSeller = cleanText($('#sellerName span').first().text());
    if (fkSeller && !seller) seller = fkSeller;
  }

  if (retailer.includes('amazon.')) {
    const amzTitle = cleanText($('#productTitle').first().text());
    if (amzTitle && !isGenericUiTitle(amzTitle)) productTitle = amzTitle;
    const amzImg = sanitizeHttpUrl(
      $('#landingImage').attr('data-old-hires') || $('#landingImage').attr('src')
    );
    if (amzImg && !image) image = amzImg;
    const amzBrand = cleanText($('#bylineInfo').first().text())
      .replace(/^(Visit the |Brand:\s*)/i, '')
      .replace(/\s+Store$/i, '');
    if (amzBrand && !brand) brand = amzBrand;
    const amzAvail = normalizeAvailability($('#availability span').first().text());
    if (amzAvail && !availability) availability = amzAvail;
  }

  if (price === null) {
    const universalSelectors = [
      '#corePriceDisplay_desktop_feature_div .a-price-whole',
      '.a-price .a-offscreen',
      '.woocommerce-Price-amount bdi',
      '.woocommerce-Price-amount',
      '.price-item--sale',
      '.price-item--regular',
      '[data-product-price]',
      '[data-price]',
      '.pdp-price',
      '.offer-price',
      '.product-price',
      '.current-price',
      '.sale-price',
      '.price__current',
      '.price_color',
      '.price',
    ];
    for (const sel of universalSelectors) {
      const el = $(sel).first();
      if (!el.length) continue;
      const rawCandidate = cleanText(el.attr('data-price') || el.attr('data-product-price') || el.text());
      if (!rawCandidate || isEmiOrSavingsText(rawCandidate)) continue;
      const domPrice = parseNumber(rawCandidate);
      if (domPrice !== null) {
        price = domPrice;
        currency = detectCurrencyFromText(rawCandidate, currency || defaultCurrency);
        extractionMethod = options.renderedByJs ? 'js-rendered' : 'html-dom';
        break;
      }
    }
  }

  // Delivery charge DOM extraction if not found yet
  if (!deliveryCharge) {
    const bodyText = cleanText($('body').text()).slice(0, 6000);
    if (/\bfree\s+delivery\b|\bfree\s+shipping\b/i.test(bodyText)) {
      deliveryCharge = 'Free';
    } else {
      const delivMatch = bodyText.match(/(?:delivery|shipping)\s*(?:charge|fee)?\s*[:\-]?\s*([₹\$€£]\s*\d+(?:,\d+)*(?:\.\d{1,2})?)/i);
      if (delivMatch?.[1]) deliveryCharge = cleanText(delivMatch[1]);
    }
  }

  if (!variant) {
    variant = extractVariantFromText(productTitle);
  }

  const verifiedOriginal = originalPrice !== null && price !== null && originalPrice > price ? originalPrice : null;
  const discountPercent =
    verifiedOriginal !== null ? Math.round(((verifiedOriginal - price) / verifiedOriginal) * 100) : null;

  if (!brand) {
    brand = inferBrandFromText(productTitle || '');
  }

  const specs = extractProductSpecs(productTitle || retailer, pageUrl);
  const retailerName = resolveRetailerDisplayName(retailer);

  if (!model && retailer.includes('amazon.')) {
    const asinMatch = parsedUrl.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    if (asinMatch?.[1]) {
      sku = sku || asinMatch[1].toUpperCase();
    }
  }

  const canonicalUrl = canonicalizeRetailerUrl(pageUrl) || pageUrl;

  return {
    retailer,
    retailerName,
    seller: seller || retailerName || retailer,
    url: canonicalUrl,
    title: productTitle || retailer,
    brand,
    model,
    sku,
    gtin,
    variant,
    specs,
    category: specs.category || 'General',
    image,
    hasProductSchema,
    currentPrice: price,
    currency: price !== null ? currency || defaultCurrency : null,
    originalPrice: verifiedOriginal,
    discountPercent,
    deliveryCharge,
    availability,
    manufacturerUrl,
    launchDate,
    countryOfOrigin,
    extractionMethod: options.renderedByJs && price !== null ? 'js-rendered' : extractionMethod,
    lastCheckedAt: checkedAt,
    status: price !== null ? 'price_found' : 'price_unavailable',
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

const ACCESSORY_WORDS = [
  'case',
  'cover',
  'tempered glass',
  'screen guard',
  'screen protector',
  'charger',
  'adapter',
  'cable',
  'earpads',
  'cushion',
  'strap',
  'pouch',
  'sleeve',
  'skin',
];

export function tokenizeProductQuery(query = '') {
  const spaced = cleanText(query)
    .toLowerCase()
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-z])/gi, '$1 $2');
  const rawTokens = spaced.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 || /^\d+$/.test(t));
  const stopWords = new Set(['buy', 'price', 'online', 'india', 'best', 'the', 'for', 'and', 'with']);
  return [...new Set(rawTokens.filter((t) => !stopWords.has(t)))];
}

function normalizeCapacityToken(text = '') {
  return cleanText(text)
    .toLowerCase()
    .replace(/\b(\d{1,3}(?:\.\d)?)\s*(?:litres|liters|litre|liter|ltrs?|l)\b/gi, '$1l')
    .replace(/\b(\d(?:\.\d)?)\s*(?:inches|inch)\b/gi, '$1 inch')
    .replace(/\b(\d(?:\.\d)?)\s*(?:watts|watt)\b/gi, '$1w');
}

function extractVariantAttributes(text = '') {
  const lower = normalizeCapacityToken(text);
  const ramMatch = lower.match(/\b(\d+)\s*gb\s*ram\b/i);
  const ram = ramMatch ? `${ramMatch[1]}gb` : null;

  const storageMatches = [...lower.matchAll(/\b(\d+)\s*(gb|tb)\b/gi)].map((m) => ({
    raw: `${m[1]}${m[2].toLowerCase()}`,
    num: Number(m[1]),
    unit: m[2].toLowerCase(),
    index: m.index ?? 0,
  }));
  const storageCandidate = storageMatches.find((m) => {
    const after = lower.slice(m.index, m.index + 16);
    if (/^\d+\s*gb\s*ram\b/i.test(after)) return false;
    return m.unit === 'tb' || m.num >= 32;
  });
  const storage = storageCandidate ? storageCandidate.raw : null;

  const capMatch = lower.match(/\b(\d{1,3}(?:\.\d)?)l\b/i);
  const capacity = capMatch ? `${capMatch[1]}l` : null;

  const applianceCapMatch = lower.match(/\b(\d(?:\.\d)?)\s*(ton|kg|inch|w)\b/i);
  const applianceCapacity = applianceCapMatch ? `${applianceCapMatch[1]}${applianceCapMatch[2]}` : null;

  const sizeMatch =
    lower.match(/\b(uk|us|eu)\s*(\d{1,2}(?:\.\d)?)\b/i) ||
    lower.match(/\bsize\s*[:\-]?\s*(xs|s|m|l|xl|xxl|xxxl)\b/i);
  const size = sizeMatch
    ? (sizeMatch[2] ? `${sizeMatch[1]}${sizeMatch[2]}` : sizeMatch[1]).toLowerCase()
    : null;

  const colourMatch = lower.match(
    /\b(prismatic green|titan black|midnight black|obsidian black|titanium black|natural titanium|navy blue|olive green|forest green|starlight|silver|blue|green|black|white|gold|purple|pink|red|gray|grey|cyan|orange|yellow|brown|beige|maroon|teal|khaki|charcoal)\b/i
  );
  const colour = colourMatch ? colourMatch[1].toLowerCase().replace(/\bgrey\b/g, 'gray') : null;

  return { ram, storage, capacity, applianceCapacity, size, colour };
}

export function isRelevantProductOffer(offer, query) {
  if (!offer || !offer.url) return false;
  let host = '';
  try {
    host = new URL(offer.url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return false;
  }

  const queryLower = normalizeCapacityToken(query);
  if (NON_PRODUCT_HOST_PATTERNS.some((re) => re.test(host))) {
    return false;
  }
  if (host.includes('playstation.com') && !queryLower.includes('playstation')) {
    return false;
  }
  if (NON_PRODUCT_TITLE_REGEX.test(offer.title || '')) {
    return false;
  }

  const titleLower = normalizeCapacityToken(offer.title || '');
  const isMainBagProduct = /\b(backpack|rucksack|trekking\s*bag|hiking\s*bag|travel\s*bag|daypack|duffel|luggage|suitcase|trolley)\b/i.test(
    titleLower
  );
  const queryAsksAccessory = ACCESSORY_WORDS.some((w) => queryLower.includes(w));
  if (!queryAsksAccessory) {
    const hasStandaloneAccessory = ACCESSORY_WORDS.some((w) => {
      if (isMainBagProduct && (w === 'cover' || w === 'sleeve' || w === 'pouch' || w === 'strap')) {
        return false;
      }
      return new RegExp(`\\b${w}\\b`, 'i').test(titleLower);
    });
    if (hasStandaloneAccessory) return false;
  }

  const hasProductSignal =
    offer.currentPrice !== null || Boolean(offer.hasProductSchema) || Boolean(offer.model);
  if (!hasProductSignal) {
    return false;
  }

  const tokens = tokenizeProductQuery(normalizeCapacityToken(query));
  if (tokens.length === 0) return true;

  const haystack = normalizeCapacityToken(
    `${offer.title || ''} ${offer.brand || ''} ${offer.model || ''} ${offer.sku || ''} ${offer.gtin || ''} ${offer.variant || ''} ${offer.url || ''}`
  )
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/(\d)([a-z])/gi, '$1 $2');

  const modelTokens = tokens.filter((t) => /\d/.test(t));
  for (const mt of modelTokens) {
    if (!haystack.includes(mt)) return false;
  }

  // Strict exact variant matching across smartphones, laptops, bags, shoes, clothing & appliances
  const queryVariant = extractVariantAttributes(queryLower);
  const offerVariant = extractVariantAttributes(
    `${offer.title || ''} ${offer.variant || ''} ${offer.url || ''}`
  );
  if (queryVariant.ram && offerVariant.ram !== queryVariant.ram) {
    return false;
  }
  if (queryVariant.storage && offerVariant.storage !== queryVariant.storage) {
    return false;
  }
  if (queryVariant.colour && offerVariant.colour !== queryVariant.colour) {
    return false;
  }
  if (queryVariant.capacity && offerVariant.capacity && offerVariant.capacity !== queryVariant.capacity) {
    return false;
  }
  if (
    queryVariant.applianceCapacity &&
    offerVariant.applianceCapacity &&
    offerVariant.applianceCapacity !== queryVariant.applianceCapacity
  ) {
    return false;
  }
  if (queryVariant.size && offerVariant.size && offerVariant.size !== queryVariant.size) {
    return false;
  }

  const matchedCount = tokens.filter((t) => haystack.includes(t)).length;
  return matchedCount >= Math.max(1, Math.ceil(tokens.length * 0.6));
}

export function deduplicateOffers(rawOffers = []) {
  const byKey = new Map();
  const deduped = [];
  for (const o of rawOffers) {
    if (!o) continue;
    const normUrl = canonicalizeRetailerUrl(o.url).split('?')[0];
    const normTitle = cleanText(o.title || '').toLowerCase();
    const normModel = cleanText(o.model || o.gtin || '').toLowerCase();
    const retailerKey = String(o.retailer || '').toLowerCase();

    // Collapse duplicate listings for the same retailer & canonical product URL (keep lowest verified price).
    const urlKey = `${retailerKey}::${normUrl}::${normModel || normTitle}`;
    const existingIdx = byKey.get(urlKey);
    if (existingIdx !== undefined) {
      const prev = deduped[existingIdx];
      const prevHasPrice = prev.currentPrice !== null && prev.currentPrice !== undefined;
      const nextHasPrice = o.currentPrice !== null && o.currentPrice !== undefined;
      if (!prevHasPrice && nextHasPrice) {
        deduped[existingIdx] = o;
      } else if (prevHasPrice && nextHasPrice && o.currentPrice < prev.currentPrice) {
        deduped[existingIdx] = o;
      }
      continue;
    }

    // For Amazon ASIN URLs, also dedupe across differing SEO title slugs pointing to the same ASIN.
    if (retailerKey.includes('amazon.') && /\/dp\/[A-Z0-9]{10}$/i.test(normUrl)) {
      const asinKey = `${retailerKey}::asin::${normUrl}`;
      const asinIdx = byKey.get(asinKey);
      if (asinIdx !== undefined) {
        const prev = deduped[asinIdx];
        if (
          o.currentPrice !== null &&
          (prev.currentPrice === null || o.currentPrice < prev.currentPrice)
        ) {
          deduped[asinIdx] = o;
        }
        continue;
      }
      byKey.set(asinKey, deduped.length);
    }

    byKey.set(urlKey, deduped.length);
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
    // ignore
  }
  return href;
}

function extractSearchResultUrls(html, sourceHost) {
  const $ = cheerio.load(html);
  const urls = [];
  const selectors = [
    'a.result__a[href]',
    'a.result-link[href]',
    'li.b_algo h2 a[href]',
    'div.dd.algo h3 a[href]',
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
        // ignore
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

const SEARCH_ENGINE_TIMEOUT_MS = 4500;
const RETAILER_SEARCH_TIMEOUT_MS = 5000;
const SOURCE_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const COOLDOWN_FAILURE_THRESHOLD = 2;

const sourceCooldownMap = new Map();

export function clearSearchSourceCooldowns() {
  sourceCooldownMap.clear();
}

function getActiveSourceCooldown(host) {
  const entry = sourceCooldownMap.get(host);
  if (!entry) return null;
  if (entry.cooldownUntil && Date.now() < entry.cooldownUntil) {
    return entry;
  }
  if (entry.cooldownUntil && Date.now() >= entry.cooldownUntil) {
    sourceCooldownMap.delete(host);
  }
  return null;
}

function recordSourceSuccess(host) {
  if (sourceCooldownMap.has(host)) {
    sourceCooldownMap.delete(host);
  }
}

function recordSourceFailure(host, status, reason) {
  if (status !== 'access_blocked' && status !== 'timed_out') return;
  const prev = sourceCooldownMap.get(host) || { failures: 0, cooldownUntil: 0 };
  const failures = prev.failures + 1;
  const cooldownUntil = failures >= COOLDOWN_FAILURE_THRESHOLD ? Date.now() + SOURCE_COOLDOWN_MS : 0;
  sourceCooldownMap.set(host, {
    failures,
    cooldownUntil,
    lastStatus: status,
    lastReason: reason,
  });
}

function combineSignals(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parentSignal, timeoutSignal]);
  }
  const combined = new AbortController();
  const cleanup = () => {
    parentSignal.removeEventListener('abort', onParent);
    timeoutSignal.removeEventListener('abort', onTimeout);
  };
  const onParent = () => {
    cleanup();
    combined.abort(parentSignal.reason);
  };
  const onTimeout = () => {
    cleanup();
    combined.abort(timeoutSignal.reason);
  };
  if (parentSignal.aborted) {
    combined.abort(parentSignal.reason);
    return combined.signal;
  }
  if (timeoutSignal.aborted) {
    combined.abort(timeoutSignal.reason);
    return combined.signal;
  }
  parentSignal.addEventListener('abort', onParent, { once: true });
  timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  return combined.signal;
}

export async function searchAcrossPublicEngines(
  query,
  signal,
  fetchHtmlFn = fetchRawHtmlSecure,
  options = {}
) {
  const {
    searchTimeoutMs = SEARCH_ENGINE_TIMEOUT_MS,
    retailerTimeoutMs = RETAILER_SEARCH_TIMEOUT_MS,
    enableCooldown = fetchHtmlFn === fetchRawHtmlSecure,
  } = options;

  const adapterEngines = RETAILER_ADAPTERS.map((adapter) => ({
    name: `${adapter.name} Search`,
    host: adapter.domains[0],
    url: adapter.searchUrl(query),
    adapter,
    timeoutMs: retailerTimeoutMs,
  }));

  const engines = [
    ...adapterEngines,
    {
      name: 'Bing Search',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`${query} buy price`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'Bing (Amazon India)',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`site:amazon.in/dp ${query}`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'Bing (Croma)',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`site:croma.com ${query} price`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'Bing (Reliance Digital)',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`site:reliancedigital.in ${query} price`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'Bing (Myntra)',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`site:myntra.com ${query} buy`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'Bing (Tata CLiQ)',
      host: 'bing.com',
      url: `https://www.bing.com/search?q=${encodeURIComponent(`site:tatacliq.com ${query}`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'DuckDuckGo Lite',
      host: 'lite.duckduckgo.com',
      url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(`${query} buy price`)}`,
      timeoutMs: searchTimeoutMs,
    },
    {
      name: 'DuckDuckGo HTML',
      host: 'html.duckduckgo.com',
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${query} buy price`)}`,
      timeoutMs: searchTimeoutMs,
    },
  ];

  const engineErrors = [];
  const activeEngines = [];
  for (const eng of engines) {
    if (enableCooldown) {
      const cooled = getActiveSourceCooldown(eng.host);
      if (cooled) {
        engineErrors.push({
          source: eng.name,
          status: cooled.lastStatus,
          reason: `Temporarily skipped (5m cooldown): ${cooled.lastReason}`,
        });
        continue;
      }
    }
    activeEngines.push(eng);
  }

  const settled = await Promise.allSettled(
    activeEngines.map(async (eng) => {
      const engSignal = combineSignals(signal, eng.timeoutMs);
      try {
        const res = await fetchHtmlFn(eng.url, engSignal, { maxBytes: 2 * 1024 * 1024 });
        if (enableCooldown) recordSourceSuccess(eng.host);
        return {
          engine: eng.name,
          urls: eng.adapter
            ? eng.adapter.extractSearchUrls(res.html)
            : extractSearchResultUrls(res.html, eng.host),
        };
      } catch (err) {
        const rawMsg = String(err?.message || 'Search request failed');
        const msg =
          err?.name === 'TimeoutError' || /aborted/i.test(rawMsg)
            ? `Search request timed out after ${eng.timeoutMs}ms.`
            : rawMsg;
        if (enableCooldown) {
          recordSourceFailure(eng.host, classifyErrorStatus(msg), msg);
        }
        throw new Error(msg);
      }
    })
  );

  const collected = [];
  const extraUrls = [];
  const seenUrls = new Set();
  const seenHostCounts = new Map();

  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    if (r.status === 'fulfilled') {
      for (const u of r.value.urls) {
        try {
          const parsed = new URL(u);
          if (!isLikelyProductListingUrl(parsed.href)) continue;
          if (seenUrls.has(parsed.href)) continue;
          seenUrls.add(parsed.href);
          const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
          const count = seenHostCounts.get(host) || 0;
          const maxPerHost = PREFERRED_RETAILERS.some((d) => host.includes(d)) ? 2 : 1;
          if (count < maxPerHost) {
            seenHostCounts.set(host, count + 1);
            collected.push(parsed.href);
          } else {
            extraUrls.push(parsed.href);
          }
        } catch {
          // ignore
        }
      }
    } else {
      engineErrors.push({
        source: activeEngines[i].name,
        status: classifyErrorStatus(r.reason?.message || ''),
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
    urls: collected.slice(0, 14),
    extraUrls: extraUrls.slice(0, 4),
    engineErrors,
  };
}

export function classifyErrorStatus(message = '') {
  const m = String(message || '').toLowerCase();
  if (m.includes('invalid url') || m.includes('blocked protocol') || m.includes('blocked internal') || m.includes('private or internal') || m.includes('private or reserved')) {
    return 'invalid_url';
  }
  if (m.includes('timed out') || m.includes('timeout')) {
    return 'timed_out';
  }
  if (m.includes('401') || m.includes('403') || m.includes('429') || m.includes('202') || m.includes('captcha') || m.includes('access denied') || m.includes('blocks automated')) {
    return 'access_blocked';
  }
  return 'price_unavailable';
}

export function parseComparisonInput(rawInput = '') {
  const trimmed = cleanText(rawInput);
  if (!trimmed) return { mode: 'search', urls: [], query: '' };

  const tokens = rawInput
    .split(/[\n,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const hasDangerousScheme = tokens.some((t) =>
    /^(?:javascript|data|vbscript):/i.test(t)
  );
  const hasInvalidScheme = tokens.some(
    (t) =>
      /^(?:javascript|data|vbscript|file|ftp|mailto|tel|about|blob):/i.test(t) ||
      (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !/^https?:\/\//i.test(t))
  );
  const urlTokens = tokens.filter((t) => /^[a-z]+:\/\//i.test(t) || /^www\./i.test(t));
  const validHttpTokens = urlTokens.filter((t) => /^https?:\/\//i.test(t) || /^www\./i.test(t));

  // Always reject executable/data schemes immediately (even alongside a valid https:// URL)
  // and reject non-HTTP/HTTPS schemes when no valid http(s) URLs are present.
  if (hasDangerousScheme || (hasInvalidScheme && validHttpTokens.length === 0)) {
    return {
      mode: 'invalid',
      urls: [],
      invalidScheme: true,
      query: trimmed,
    };
  }
  if (urlTokens.length > 1) {
    return {
      mode: 'multi_url',
      urls: urlTokens.map((u) => (/^www\./i.test(u) ? `https://${u}` : u)).slice(0, 8),
      query: trimmed,
    };
  }
  if (urlTokens.length === 1 && tokens.length === 1) {
    const single = /^www\./i.test(urlTokens[0]) ? `https://${urlTokens[0]}` : urlTokens[0];
    return { mode: 'url', urls: [single], query: single };
  }
  return { mode: 'search', urls: [], query: trimmed };
}

export function buildProductHistoryKey({ brand, model, gtin, title, variant, query }) {
  const baseText = gtin
    ? `gtin ${gtin}`
    : model
      ? `${brand || ''} ${model}`
      : title || query || '';
  const attrs = extractVariantAttributes(`${title || ''} ${variant || ''} ${query || ''}`);
  const variantSuffix = [
    attrs.ram ? `${attrs.ram} ram` : '',
    attrs.storage || '',
    attrs.capacity || '',
    attrs.applianceCapacity || '',
    attrs.size || '',
    attrs.colour || '',
  ]
    .filter(Boolean)
    .join(' ');
  const raw = cleanText(`${baseText} ${variantSuffix}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return raw.slice(0, 140) || 'unknown-product';
}

const OBSERVATION_DEDUPE_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function collapseClusteredObservations(rows = [], windowMs = OBSERVATION_DEDUPE_WINDOW_MS) {
  const result = [];
  const lastByRetailer = new Map();
  for (const r of rows) {
    const ret = r.retailer || '';
    const prev = lastByRetailer.get(ret);
    const ts = new Date(r.checked_at).getTime();
    const prevTs = prev ? new Date(prev.checked_at).getTime() : NaN;
    const samePrice = prev && Number(prev.price) === Number(r.price);
    const withinWindow =
      Number.isFinite(ts) && Number.isFinite(prevTs) && Math.abs(ts - prevTs) < windowMs;
    if (samePrice && withinWindow) {
      continue;
    }
    result.push(r);
    lastByRetailer.set(ret, r);
  }
  return result;
}

export async function recordAndBuildPriceHistory({
  productKey,
  productTitle,
  offers = [],
  checkedAt,
  dbClient = db,
  dedupeWindowMs = OBSERVATION_DEDUPE_WINDOW_MS,
  dedupeUnchanged = false,
}) {
  if (!productKey || !dbClient) {
    return { available: false, historyAvailable: false, historyStage: 'unavailable', note: 'Price history unavailable.' };
  }

  try {
    const priced = offers.filter((o) => o && o.currentPrice !== null && o.currentPrice > 0);
    const checkedMs = new Date(checkedAt).getTime();
    for (const off of priced) {
      let skipInsert = false;
      if (typeof dbClient.queryOne === 'function') {
        const offCurrency = String(off.currency || 'USD').trim().toUpperCase();
        const latest = await dbClient.queryOne(
          `SELECT price, currency, availability, checked_at FROM product_price_history
           WHERE product_key = ? AND retailer = ? AND UPPER(COALESCE(currency, '')) = ?
           ORDER BY checked_at DESC LIMIT 1`,
          [productKey, off.retailer, offCurrency]
        );
        if (latest && Number(latest.price) === Number(off.currentPrice)) {
          const sameAvailability =
            String(latest.availability || '') === String(off.availability || '');
          const latestMs = new Date(latest.checked_at).getTime();
          const withinWindow =
            Number.isFinite(checkedMs) &&
            Number.isFinite(latestMs) &&
            Math.abs(checkedMs - latestMs) < dedupeWindowMs;
          if ((dedupeUnchanged && sameAvailability) || withinWindow) {
            skipInsert = true;
          }
        }
      }
      if (skipInsert) continue;

      await dbClient.execute(
        `INSERT INTO product_price_history
         (id, product_key, product_title, retailer, url, price, original_price, currency, availability, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          productKey,
          cleanText(productTitle || off.title || productKey).slice(0, 240),
          off.retailer,
          off.url,
          off.currentPrice,
          off.originalPrice ?? null,
          off.currency || 'USD',
          off.availability || null,
          checkedAt,
        ]
      );
    }

    const rawRowsDesc = await dbClient.query(
      `SELECT retailer, url, price, original_price, currency, availability, checked_at
       FROM product_price_history
       WHERE product_key = ?
       ORDER BY checked_at DESC
       LIMIT 1000`,
      [productKey]
    );
    const rawRows = [...(rawRowsDesc || [])].sort((a, b) =>
      String(a?.checked_at || '').localeCompare(String(b?.checked_at || ''))
    );

    if (!rawRows || rawRows.length === 0) {
      return {
        available: false,
        historyStage: 'unavailable',
        note: 'No verified price observations recorded yet for this product.',
        points: [],
        byRetailer: [],
      };
    }

    const rows = collapseClusteredObservations(rawRows, dedupeWindowMs);
    const prices = rows.map((r) => Number(r.price)).filter((n) => Number.isFinite(n) && n > 0);
    const latestRow = rows[rows.length - 1];
    const firstRow = rows[0];
    const distinctDays = new Set(
      rows.map((r) => String(r.checked_at || '').slice(0, 10)).filter(Boolean)
    ).size;
    const firstTs = new Date(firstRow.checked_at).getTime();
    const lastTs = new Date(latestRow.checked_at).getTime();
    const spanHours =
      Number.isFinite(firstTs) && Number.isFinite(lastTs)
        ? Math.round((Math.max(0, lastTs - firstTs) / 3600000) * 10) / 10
        : 0;

    let historyStage = 'tracking_started';
    if (rows.length >= 2 && distinctDays >= 2) {
      historyStage = 'trend_available';
    } else if (rows.length >= 2) {
      historyStage = 'limited_history';
    }

    const areComparableHistoryRows = (a, b) => {
      if (!a || !b) return false;
      const retA = String(a.retailer || '').trim().toLowerCase();
      const retB = String(b.retailer || '').trim().toLowerCase();
      if (!retA || !retB || retA !== retB) return false;
      const curA = String(a.currency || '').trim().toUpperCase();
      const curB = String(b.currency || '').trim().toUpperCase();
      if (!curA || !curB || curA !== curB) return false;
      return true;
    };

    const hasUniformCurrency = (list) => {
      if (!Array.isArray(list) || list.length === 0) return false;
      const base = String(list[0]?.currency || '').trim().toUpperCase();
      if (!base) return false;
      return list.every((r) => String(r?.currency || '').trim().toUpperCase() === base);
    };
    const seriesComparable = rows.every((r) => areComparableHistoryRows(r, rows[0]));
    const currencyUniform = hasUniformCurrency(rows);
    const hasHistory = historyStage === 'trend_available';
    const isFirstObservation = historyStage === 'tracking_started';
    const prevRow = rows.length >= 2 ? rows[rows.length - 2] : null;
    const firstPrice = Number(firstRow.price);
    const currentPrice = Number(latestRow.price);
    const previousPrice = prevRow ? Number(prevRow.price) : null;
    const lowestPrice = currencyUniform && prices.length > 0 ? Math.min(...prices) : null;
    const highestPrice = currencyUniform && prices.length > 0 ? Math.max(...prices) : null;
    const averagePrice =
      currencyUniform && prices.length > 0
        ? Math.round((prices.reduce((a, b) => a + b, 0) / prices.length) * 100) / 100
        : null;
    const prevAndLatestComparable = areComparableHistoryRows(prevRow, latestRow);
    const firstAndLatestComparable = areComparableHistoryRows(firstRow, latestRow);
    const priceChangeAmount =
      rows.length >= 2 && prevAndLatestComparable && previousPrice !== null
        ? Math.round((currentPrice - previousPrice) * 100) / 100
        : null;
    const priceChangePercent =
      hasHistory && prevAndLatestComparable && previousPrice && previousPrice > 0
        ? Math.round(((currentPrice - previousPrice) / previousPrice) * 10000) / 100
        : null;
    const overallChangeAmount =
      rows.length >= 2 && firstAndLatestComparable
        ? Math.round((currentPrice - firstPrice) * 100) / 100
        : null;
    const overallChangePercent =
      rows.length >= 2 && firstAndLatestComparable && firstPrice > 0
        ? Math.round(((currentPrice - firstPrice) / firstPrice) * 10000) / 100
        : null;
    const priceTrend =
      rows.length < 2
        ? 'initial'
        : !firstAndLatestComparable
          ? 'unavailable'
          : currentPrice < firstPrice
            ? 'down'
            : currentPrice > firstPrice
              ? 'up'
              : 'stable';

    const nowMs = Date.now();
    const buildWindowStats = (days) => {
      if (!hasHistory) return null;
      const cutoffMs = nowMs - days * 86400000;
      const winRows = rows.filter((r) => {
        const ts = new Date(r.checked_at).getTime();
        return Number.isFinite(ts) && ts >= cutoffMs;
      });
      if (winRows.length < 2) return null;
      const winDistinctDays = new Set(
        winRows.map((r) => String(r.checked_at || '').slice(0, 10)).filter(Boolean)
      ).size;
      if (winDistinctDays < 2) return null;
      const winPrices = winRows.map((r) => Number(r.price)).filter((n) => Number.isFinite(n) && n > 0);
      if (winPrices.length < 2) return null;
      const firstP = winPrices[0];
      const curP = winPrices[winPrices.length - 1];
      const winComparable = areComparableHistoryRows(winRows[0], winRows[winRows.length - 1]);
      const winSeriesComparable = winRows.every((r) => areComparableHistoryRows(r, winRows[0]));
      const winCurrencyUniform = hasUniformCurrency(winRows);
      return {
        days,
        coverageDays: winDistinctDays,
        fromDate: winRows[0].checked_at,
        toDate: winRows[winRows.length - 1].checked_at,
        observations: winRows.length,
        lowestPrice: winCurrencyUniform ? Math.min(...winPrices) : null,
        highestPrice: winCurrencyUniform ? Math.max(...winPrices) : null,
        averagePrice: winCurrencyUniform
          ? Math.round((winPrices.reduce((a, b) => a + b, 0) / winPrices.length) * 100) / 100
          : null,
        firstPrice: firstP,
        currentPrice: curP,
        changeAmount: winComparable ? Math.round((curP - firstP) * 100) / 100 : null,
        dropPercent:
          winComparable && firstP > 0 ? Math.round(((curP - firstP) / firstP) * 10000) / 100 : null,
        comparable: winComparable,
        seriesComparable: winSeriesComparable,
        currencyUniform: winCurrencyUniform,
        points: winRows.slice(-24).map((r) => ({
          retailer: r.retailer,
          price: Number(r.price),
          currency: r.currency,
          checkedAt: r.checked_at,
        })),
      };
    };

    const priceChanges = [];
    for (let i = 1; i < rows.length; i += 1) {
      if (!areComparableHistoryRows(rows[i - 1], rows[i])) continue;
      const prev = Number(rows[i - 1].price);
      const curr = Number(rows[i].price);
      if (Number.isFinite(prev) && Number.isFinite(curr) && prev > 0 && curr !== prev) {
        priceChanges.push({
          date: rows[i].checked_at,
          retailer: rows[i].retailer,
          previousPrice: prev,
          newPrice: curr,
          changePercent: Math.round(((curr - prev) / prev) * 10000) / 100,
          currency: rows[i].currency || latestRow.currency || 'USD',
        });
      }
    }

    const byRetailerMap = new Map();
    for (const r of rows) {
      if (!byRetailerMap.has(r.retailer)) byRetailerMap.set(r.retailer, []);
      byRetailerMap.get(r.retailer).push(r);
    }

    const byRetailer = [];
    for (const [ret, rRows] of byRetailerMap.entries()) {
      const rPrices = rRows.map((x) => Number(x.price)).filter((n) => Number.isFinite(n) && n > 0);
      const rLatest = rRows[rRows.length - 1];
      const rPrev = rRows.length >= 2 ? rRows[rRows.length - 2] : null;
      const rCur = Number(rLatest.price);
      const rPrevNum = rPrev ? Number(rPrev.price) : null;
      const rComparable = areComparableHistoryRows(rPrev, rLatest);
      const rAllComparable = rRows.every((x) => areComparableHistoryRows(x, rLatest));
      const rPriceChangeAmount =
        rPrev && rComparable && rPrevNum !== null
          ? Math.round((rCur - rPrevNum) * 100) / 100
          : null;
      const rPriceChangePercent =
        rPrev && rComparable && rPrevNum && rPrevNum > 0
          ? Math.round(((rCur - rPrevNum) / rPrevNum) * 10000) / 100
          : null;
      const rPriceTrend =
        rRows.length < 2
          ? 'initial'
          : !rComparable
            ? 'unavailable'
            : rCur < rPrevNum
              ? 'down'
              : rCur > rPrevNum
                ? 'up'
                : 'stable';
      byRetailer.push({
        retailer: ret,
        currency: rLatest.currency || null,
        currentPrice: rCur,
        previousPrice: rComparable ? rPrevNum : null,
        lowestPrice: rAllComparable && rPrices.length > 0 ? Math.min(...rPrices) : null,
        highestPrice: rAllComparable && rPrices.length > 0 ? Math.max(...rPrices) : null,
        priceChangeAmount: rPriceChangeAmount,
        priceChangePercent: rPriceChangePercent,
        priceTrend: rPriceTrend,
        comparable: rAllComparable,
        lastCheckedAt: rLatest.checked_at,
        observations: rRows.length,
        history: rRows.slice(-15).map((x) => ({
          price: Number(x.price),
          currency: x.currency || null,
          checkedAt: x.checked_at,
        })),
      });
    }

    const stageNote =
      historyStage === 'tracking_started'
        ? 'Tracking started from the first verified observation. Historical trends will build as observations are recorded across multiple days.'
        : historyStage === 'limited_history'
          ? `Limited history available (${rows.length} observations within ${spanHours}h on ${String(firstRow.checked_at).slice(0, 10)}). 7D/30D/90D trends require observations across multiple dates.`
          : null;

    return {
      available: true,
      historyAvailable: hasHistory,
      historyStage,
      hasHistory,
      isFirstObservation,
      note: stageNote,
      dateRange: {
        from: firstRow.checked_at,
        to: latestRow.checked_at,
        spanHours,
        distinctDays,
      },
      productKey,
      currency: latestRow.currency || 'USD',
      firstPrice,
      currentPrice,
      previousPrice,
      lowestPrice,
      highestPrice,
      averagePrice,
      priceChangeAmount,
      priceChangePercent,
      overallChangeAmount,
      overallChangePercent,
      priceTrend,
      seriesComparable,
      currencyUniform,
      lastCheckedAt: latestRow.checked_at,
      totalObservations: rows.length,
      windows: {
        '7d': buildWindowStats(7),
        '30d': buildWindowStats(30),
        '90d': buildWindowStats(90),
        all:
          rows.length >= 2
            ? {
                days: spanHours > 0 ? Math.max(1, Math.ceil(spanHours / 24)) : 1,
                coverageDays: distinctDays,
                fromDate: firstRow.checked_at,
                toDate: latestRow.checked_at,
                observations: rows.length,
                lowestPrice,
                highestPrice,
                averagePrice,
                firstPrice,
                currentPrice,
                changeAmount: overallChangeAmount,
                dropPercent: overallChangePercent,
                comparable: firstAndLatestComparable,
                seriesComparable,
                currencyUniform,
                points: rows.slice(-48).map((r) => ({
                  retailer: r.retailer,
                  price: Number(r.price),
                  currency: r.currency,
                  checkedAt: r.checked_at,
                })),
              }
            : null,
      },
      priceChanges: priceChanges.slice(-10).reverse(),
      byRetailer,
      points: rows.slice(-24).map((r) => ({
        retailer: r.retailer,
        price: Number(r.price),
        currency: r.currency,
        checkedAt: r.checked_at,
      })),
    };
  } catch {
    return {
      available: false,
      note: 'Historical price trends are temporarily unavailable.',
      points: [],
      byRetailer: [],
    };
  }
}

async function fetchAndExtractProductUrl(rawUrl, signal, options = {}) {
  const {
    fetchHtmlFn = fetchRawHtmlSecure,
    renderJsFn = renderPageHtmlWithBrowser,
    disableJsFallback = false,
    checkedAt = new Date().toISOString(),
  } = options;

  const clean = sanitizeHttpUrl(rawUrl);
  if (!clean) {
    throw Object.assign(new Error(`Invalid URL: ${rawUrl}`), { statusType: 'invalid_url' });
  }

  const page = await fetchHtmlFn(clean, signal);
  if (isChallengeOrCaptchaHtml(page.html, page.statusCode)) {
    throw Object.assign(
      new Error(`Access blocked (HTTP ${page.statusCode}): "${new URL(page.finalUrl).hostname}" returned a CAPTCHA or bot-challenge page.`),
      { statusType: 'access_blocked' }
    );
  }

  let extracted = extractProductFromHtml(page.html, page.finalUrl, { checkedAt });

  // Priority 4: Bounded JS-rendered fallback only when HTTP 200 returned no price
  if (extracted.currentPrice === null && !disableJsFallback && renderJsFn) {
    const rendered = await renderJsFn(page.finalUrl, signal);
    if (rendered?.html && !isChallengeOrCaptchaHtml(rendered.html, 200)) {
      const jsExtracted = extractProductFromHtml(rendered.html, page.finalUrl, {
        checkedAt,
        renderedByJs: true,
      });
      if (jsExtracted.currentPrice !== null || (!extracted.brand && jsExtracted.brand)) {
        extracted = jsExtracted;
      }
    }
  }

  return extracted;
}

/**
 * Compare verified product prices across accessible websites, supporting:
 * 1. Product name/model search
 * 2. Direct product URL (also discovers matching offers on other shopping sites)
 * 3. Multiple product URLs
 * Never fabricates prices, offers, or historical price points.
 */
const NOISE_STATUS_HOSTS = [
  /wikipedia\.org$/i,
  /zhihu\.com$/i,
  /github\.com$/i,
  /support\.google\.com$/i,
  /^account\./i,
  /^accounts\./i,
  /^seller\./i,
  /^stories\./i,
];

const RETAILER_HOST_HINTS = [
  'amazon.',
  'flipkart.com',
  'croma.com',
  'reliancedigital.in',
  'tatacliq.com',
  'vijaysales.com',
  'myntra.com',
  'jiomart.com',
  'ajio.com',
  'books.toscrape.com',
];

const RETAILER_STATUS_PRIORITY = {
  price_found: 6,
  price_unavailable: 5,
  product_mismatch: 4,
  access_blocked: 3,
  timed_out: 2,
  error: 1,
  invalid_url: 0,
};

function deduplicateRetailerStatuses(statuses = []) {
  const bestByKey = new Map();
  for (const s of statuses) {
    if (!s || !s.retailer) continue;
    const key = `${s.category || 'retailer'}::${String(s.retailer).trim().toLowerCase()}`;
    const prev = bestByKey.get(key);
    if (!prev) {
      bestByKey.set(key, s);
      continue;
    }
    const prevRank = RETAILER_STATUS_PRIORITY[prev.status] ?? 0;
    const nextRank = RETAILER_STATUS_PRIORITY[s.status] ?? 0;
    if (nextRank > prevRank || (nextRank === prevRank && !prev.url && s.url)) {
      bestByKey.set(key, s);
    }
  }
  return [...bestByKey.values()];
}

const MANUFACTURER_OR_REF_HINTS = [
  'iqoo.com',
  'sony.',
  'samsung.com',
  'apple.com',
  'oneplus.',
  'mi.com',
  'vivo.com',
  'oppo.com',
  '91mobiles.com',
  'gsmarena.com',
  'xerve.in',
];

function classifyStatusSource(rawName = '', rawUrl = '', extractedTitle = '') {
  const nameLower = cleanText(rawName).toLowerCase();
  let host = nameLower;
  try {
    if (rawUrl) host = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    // keep rawName
  }

  if (NOISE_STATUS_HOSTS.some((re) => re.test(host))) {
    return null;
  }

  if (
    extractedTitle &&
    isGenericUiTitle(extractedTitle) &&
    RETAILER_HOST_HINTS.some((d) => host.includes(d))
  ) {
    return null;
  }

  if (nameLower === 'croma search') return { category: 'retailer', displayName: 'Croma' };
  if (nameLower === 'reliance digital search') return { category: 'retailer', displayName: 'Reliance Digital' };
  if (nameLower === 'flipkart search') return { category: 'retailer', displayName: 'Flipkart' };
  if (nameLower === 'amazon india search') return { category: 'retailer', displayName: 'Amazon India' };
  if (nameLower === 'myntra search') return { category: 'retailer', displayName: 'Myntra' };
  if (nameLower === 'tata cliq search') return { category: 'retailer', displayName: 'Tata CLiQ' };

  if (RETAILER_HOST_HINTS.some((d) => host.includes(d))) {
    return { category: 'retailer', displayName: resolveRetailerDisplayName(host) };
  }
  if (MANUFACTURER_OR_REF_HINTS.some((d) => host.includes(d))) {
    return { category: 'manufacturer', displayName: cleanText(rawName) || host };
  }
  if (/bing|duckduckgo|google|search$/i.test(nameLower)) {
    return { category: 'search', displayName: cleanText(rawName) };
  }
  return { category: 'manufacturer', displayName: cleanText(rawName) || host };
}

export async function compareProductPrices(queryOrUrl, signal, options = {}) {
  const {
    fetchHtmlFn = fetchRawHtmlSecure,
    renderJsFn = renderPageHtmlWithBrowser,
    dbClient = db,
    disableJsFallback = false,
    skipCrossRetailerSearch = false,
  } = options;

  const parsedInput = parseComparisonInput(queryOrUrl);
  if (parsedInput.mode === 'invalid') {
    const err = new Error('Only http:// and https:// product URLs are supported.');
    err.status = 400;
    throw err;
  }
  const checkedAt = new Date().toISOString();
  const offers = [];
  const discoveredCandidates = [];
  const blockedOrFailed = [];
  const retailerStatuses = [];

  const processUrl = async (targetUrl, { relevanceQuery = null, isSeedUrl = false } = {}) => {
    let host = targetUrl;
    try {
      host = new URL(targetUrl).hostname.replace(/^www\./, '');
    } catch {
      // keep raw
    }

    try {
      const extracted = await fetchAndExtractProductUrl(targetUrl, signal, {
        fetchHtmlFn,
        renderJsFn,
        disableJsFallback,
        checkedAt,
      });

      if (relevanceQuery && !isRelevantProductOffer(extracted, relevanceQuery)) {
        if (
          extracted.currentPrice !== null &&
          extracted.currentPrice > 0 &&
          extracted.title &&
          !isGenericUiTitle(extracted.title) &&
          isLikelyProductListingUrl(extracted.url)
        ) {
          discoveredCandidates.push(extracted);
        }
        const priceNote =
          extracted.currentPrice !== null
            ? ` (${extracted.currency || ''} ${extracted.currentPrice})`
            : '';
        const msg = extracted.title && !isGenericUiTitle(extracted.title)
          ? `Excluded "${extracted.title.slice(0, 75)}"${priceNote}: product or variant mismatch for this query.`
          : 'Excluded: product, category, or variant mismatch for this query.';
        blockedOrFailed.push({ source: extracted.retailer, url: extracted.url, status: 'product_mismatch', reason: msg });
        const classified = classifyStatusSource(extracted.retailer, extracted.url, extracted.title);
        if (classified) {
          retailerStatuses.push({
            retailer: classified.displayName,
            category: classified.category,
            url: extracted.url,
            status: 'product_mismatch',
            message: msg,
          });
        }
        return null;
      }

      offers.push(extracted);
      const classified = classifyStatusSource(extracted.retailer, extracted.url, extracted.title);
      retailerStatuses.push({
        retailer: classified?.displayName || extracted.retailerName || extracted.retailer,
        category: classified?.category || 'retailer',
        url: extracted.url,
        status: extracted.currentPrice !== null ? 'price_found' : 'price_unavailable',
        message: extracted.currentPrice !== null
          ? `Price found (${extracted.currency || ''} ${extracted.currentPrice}) via ${extracted.extractionMethod || 'html'}`
          : 'Product found, price unavailable',
      });
      return extracted;
    } catch (err) {
      const status = err.statusType || classifyErrorStatus(err.message);
      blockedOrFailed.push({ source: host, url: targetUrl, status, reason: err.message });
      const classified = classifyStatusSource(host, targetUrl, '');
      if (classified) {
        retailerStatuses.push({
          retailer: classified.displayName,
          category: classified.category,
          url: targetUrl,
          status,
          message: err.message,
        });
      }
      if (isSeedUrl) return null;
      return null;
    }
  };

  if (parsedInput.mode === 'multi_url') {
    await Promise.all(parsedInput.urls.map((u) => processUrl(u)));
  } else if (parsedInput.mode === 'url') {
    const seedUrl = parsedInput.urls[0];
    const seedOffer = await processUrl(seedUrl, { isSeedUrl: true });
    if (!skipCrossRetailerSearch) {
      let crossQuery = '';
      if (seedOffer?.title) {
        const cleanedTitle = cleanText(seedOffer.title)
          .replace(/\s*[:|\-]\s*(Buy\b.*|Amazon\.in|Flipkart\.com|Croma|Reliance Digital|Myntra|Tata CLiQ).*$/i, '')
          .replace(/[()[\]{}]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const words = cleanedTitle.split(' ').filter(Boolean).slice(0, 9);
        if (seedOffer.brand && !words.some((w) => w.toLowerCase() === seedOffer.brand.toLowerCase())) {
          words.unshift(seedOffer.brand);
        }
        const colour = seedOffer.specs?.colour;
        if (colour && !words.some((w) => w.toLowerCase() === colour.toLowerCase())) {
          words.push(colour);
        }
        crossQuery = words.join(' ').slice(0, 120);
      } else {
        try {
          const slugParts = new URL(seedUrl).pathname
            .split('/')
            .filter((seg) => seg && !/^(dp|gp|product|p|buy|itm[a-z0-9]+|p-[a-z0-9]+|b0[a-z0-9]{8}|\d+)$/i.test(seg));
          const longestSeg = slugParts.sort((a, b) => b.length - a.length)[0] || '';
          crossQuery = cleanText(longestSeg.replace(/[-_]+/g, ' ')).split(' ').slice(0, 9).join(' ');
        } catch {
          crossQuery = '';
        }
      }

      if (crossQuery) {
        const searchRes = await searchAcrossPublicEngines(crossQuery, signal, fetchHtmlFn);
        for (const errItem of searchRes.engineErrors) {
          blockedOrFailed.push(errItem);
          const classified = classifyStatusSource(errItem.source, '', '');
          if (classified) {
            retailerStatuses.push({
              retailer: classified.displayName,
              category: classified.category,
              url: null,
              status: errItem.status,
              message: errItem.reason,
            });
          }
        }
        let seedHost = seedOffer?.retailer || '';
        if (!seedHost && seedUrl) {
          try {
            seedHost = new URL(seedUrl).hostname.replace(/^www\./, '');
          } catch {
            seedHost = '';
          }
        }
        const otherUrls = searchRes.urls.filter((u) => {
          try {
            return !seedHost || new URL(u).hostname.replace(/^www\./, '').toLowerCase() !== seedHost.toLowerCase();
          } catch {
            return false;
          }
        });
        await Promise.all(otherUrls.slice(0, 12).map((u) => processUrl(u, { relevanceQuery: crossQuery })));
      }
    }
  } else {
    const searchRes = await searchAcrossPublicEngines(parsedInput.query, signal, fetchHtmlFn);
    for (const errItem of searchRes.engineErrors) {
      blockedOrFailed.push(errItem);
      const classified = classifyStatusSource(errItem.source, '', '');
      if (classified) {
        retailerStatuses.push({
          retailer: classified.displayName,
          category: classified.category,
          url: null,
          status: errItem.status,
          message: errItem.reason,
        });
      }
    }
    await Promise.all(searchRes.urls.map((u) => processUrl(u, { relevanceQuery: parsedInput.query })));
  }

  const uniqueOffers = deduplicateOffers(offers);
  const pricedOffers = uniqueOffers.filter((o) => o.currentPrice !== null);
  const offerCurrencies = Array.from(
    new Set(pricedOffers.map((o) => String(o.currency || '').trim().toUpperCase()).filter(Boolean))
  );
  const hasMissingOfferCurrency = pricedOffers.some((o) => !String(o.currency || '').trim());
  const offersCurrencyUniform = pricedOffers.length > 0 && !hasMissingOfferCurrency && offerCurrencies.length === 1;
  let lowestOfferUrl = null;
  if (pricedOffers.length > 0 && (offersCurrencyUniform || pricedOffers.length === 1)) {
    const sorted = [...pricedOffers].sort((a, b) => a.currentPrice - b.currentPrice);
    lowestOfferUrl = sorted[0].url;
  }

  const primary = uniqueOffers.find((o) => o.image || o.brand || o.title) || uniqueOffers[0] || null;
  const officialSite =
    uniqueOffers.find((o) => o.manufacturerUrl)?.manufacturerUrl ||
    (primary?.brand
      ? uniqueOffers.find((o) => o.retailer.includes(primary.brand.toLowerCase().replace(/\s+/g, '')))?.url || null
      : null);

  const productKey = buildProductHistoryKey({
    brand: primary?.brand,
    model: primary?.model,
    gtin: primary?.gtin,
    title: primary?.title,
    variant: primary?.variant,
    query: parsedInput.query,
  });

  const priceHistory = await recordAndBuildPriceHistory({
    productKey,
    productTitle: primary?.title || parsedInput.query,
    offers: uniqueOffers,
    checkedAt,
    dbClient,
    dedupeUnchanged: Boolean(options.dedupeUnchanged),
  });

  const primarySpecs = extractProductSpecs(
    primary?.title || parsedInput.query,
    primary?.url || ''
  );

  const similarProducts = discoverSimilarProducts({
    primary: primary ? { ...primary, specs: primary.specs || primarySpecs } : null,
    candidates: discoveredCandidates,
    offers: uniqueOffers,
  });

  const exactVariantNotFound =
    uniqueOffers.length === 0 &&
    retailerStatuses.some((r) => r.status === 'product_mismatch');

const sourceGroups = {
    retailers: deduplicateRetailerStatuses(retailerStatuses.filter((s) => s.category === 'retailer')),
    searchSources: deduplicateRetailerStatuses(retailerStatuses.filter((s) => s.category === 'search')),
    referenceSources: deduplicateRetailerStatuses(retailerStatuses.filter((s) => s.category === 'manufacturer')),
  };

  return {
    query: parsedInput.query,
    mode: parsedInput.mode,
    exactVariantNotFound,
    productKey,
    lastCheckedAt: checkedAt,
    product: primary
      ? {
          title: primary.title,
          brand: primary.brand || null,
          model: primary.model || null,
          sku: primary.sku || null,
          gtin: primary.gtin || null,
          category: primary.category || primarySpecs.category || 'General',
          variant: primary.variant || null,
          specs: primary.specs || primarySpecs,
          image: primary.image || null,
          officialWebsite: officialSite,
          launchDate: uniqueOffers.find((o) => o.launchDate)?.launchDate || null,
          countryOfManufacture: uniqueOffers.find((o) => o.countryOfOrigin)?.countryOfOrigin || null,
        }
      : null,
    lowestVerifiedPriceUrl: lowestOfferUrl,
    offersCurrencyUniform,
    offersCurrency: offersCurrencyUniform ? offerCurrencies[0] : null,
    offers: uniqueOffers.map((o) => ({
      ...o,
      isLowestVerified: lowestOfferUrl !== null && o.url === lowestOfferUrl,
    })),
    retailerStatuses: deduplicateRetailerStatuses(retailerStatuses),
    sourceGroups,
    priceHistory,
    similarProducts,
    unavailableOrBlocked: blockedOrFailed,
  };
}

/**
 * Group genuinely verified non-duplicate candidate products into:
 * - sameBrand
 * - otherBrands
 * - sameCategory
 * Never invents or fabricates products or prices.
 */
export function discoverSimilarProducts({ primary, candidates = [], offers = [] }) {
  const sameBrand = [];
  const otherBrands = [];
  const sameCategory = [];

  if (!candidates || candidates.length === 0) {
    return { sameBrand, otherBrands, sameCategory };
  }

  const offerUrls = new Set(offers.map((o) => o.url));
  const primaryTitleNorm = cleanText(primary?.title || '').toLowerCase();
  const primaryBrandNorm = cleanText(primary?.brand || '').toLowerCase();
  const primaryCategory = primary?.specs?.category || '';

  const seenUrls = new Set();
  for (const item of candidates) {
    if (
      !item ||
      item.currentPrice === null ||
      item.currentPrice <= 0 ||
      !item.url ||
      !isLikelyProductListingUrl(item.url) ||
      isGenericUiTitle(item.title) ||
      offerUrls.has(item.url) ||
      seenUrls.has(item.url)
    ) {
      continue;
    }
    const itemTitleNorm = cleanText(item.title || '').toLowerCase();
    if (!itemTitleNorm || itemTitleNorm === primaryTitleNorm) continue;
    seenUrls.add(item.url);

    const itemSpecs = item.specs || extractProductSpecs(item.title, item.url);
    // Reject obvious smartphone storage typos such as "256 MB"
    if (itemSpecs.category === 'Smartphones' && /\b\d+\s*mb\b/i.test(item.title || '')) {
      continue;
    }

    const card = {
      title: item.title,
      brand: item.brand || null,
      variant: item.variant || null,
      specs: itemSpecs,
      image: item.image || null,
      currentPrice: item.currentPrice,
      currency: item.currency || 'INR',
      retailer: item.retailerName || item.retailer,
      url: item.url,
      category: itemSpecs.category || 'Electronics',
    };

    const itemBrandNorm = cleanText(item.brand || '').toLowerCase();
    if (primaryBrandNorm && itemBrandNorm && itemBrandNorm === primaryBrandNorm) {
      if (sameBrand.length < 6) sameBrand.push(card);
    } else if (primaryBrandNorm && itemBrandNorm && itemBrandNorm !== primaryBrandNorm) {
      if (otherBrands.length < 6) otherBrands.push(card);
    }

    if (primaryCategory && card.category === primaryCategory) {
      if (sameCategory.length < 6) sameCategory.push(card);
    }
  }

  return { sameBrand, otherBrands, sameCategory };
}

export async function trackProduct(
  {
    userId,
    productKey,
    productTitle,
    productUrl = null,
    currentPrice = null,
    currency = 'INR',
    targetPrice = null,
  },
  dbClient = db
) {
  const uid = String(userId || 'local-guest');
  const key = String(productKey || '').trim();
  const title = String(productTitle || '').trim();
  if (!key || !title) {
    throw new Error('productKey and productTitle are required to track a product.');
  }

  const numericTarget =
    targetPrice !== null && targetPrice !== '' && Number.isFinite(Number(targetPrice)) && Number(targetPrice) > 0
      ? Number(targetPrice)
      : null;
  const numericCurrent =
    currentPrice !== null && Number.isFinite(Number(currentPrice)) && Number(currentPrice) > 0
      ? Number(currentPrice)
      : null;
  const now = new Date().toISOString();
  const queryValue = sanitizeHttpUrl(productUrl) || title;

  const existing = await dbClient.queryOne(
    `SELECT id FROM tracked_products WHERE user_id = ? AND product_key = ?`,
    [uid, key]
  );

  if (existing) {
    await dbClient.execute(
      `UPDATE tracked_products
       SET product_title = ?, query = ?, target_price = ?, currency = ?,
           last_lowest_price = COALESCE(?, last_lowest_price), last_checked_at = ?
       WHERE id = ? AND user_id = ?`,
      [title, queryValue, numericTarget, currency || 'INR', numericCurrent, now, existing.id, uid]
    );
    return dbClient.queryOne(`SELECT * FROM tracked_products WHERE id = ?`, [existing.id]);
  }

  const id = crypto.randomUUID();
  try {
    await dbClient.execute(
      `INSERT INTO tracked_products
        (id, user_id, product_key, product_title, query, target_price, currency, last_lowest_price, last_checked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, uid, key, title, queryValue, numericTarget, currency || 'INR', numericCurrent, now, now]
    );
  } catch (insErr) {
    if (insErr?.code === '23505' || insErr?.code === 'SQLITE_CONSTRAINT_UNIQUE' || insErr?.code === 'SQLITE_CONSTRAINT') {
      const err = new Error('This product is already being tracked.');
      err.status = 409;
      throw err;
    }
    throw insErr;
  }
  return dbClient.queryOne(`SELECT * FROM tracked_products WHERE id = ?`, [id]);
}

export async function listTrackedProducts(userId, dbClient = db) {
  const uid = String(userId || 'local-guest');
  const rows = await dbClient.query(
    `SELECT * FROM tracked_products WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
    [uid]
  );
  return (rows || []).map((r) => {
    const target = r.target_price !== null ? Number(r.target_price) : null;
    const lastLowest = r.last_lowest_price !== null ? Number(r.last_lowest_price) : null;
    const alertTriggered = target !== null && lastLowest !== null && lastLowest <= target;
    return {
      ...r,
      target_price: target,
      last_lowest_price: lastLowest,
      alertTriggered,
    };
  });
}

export async function untrackProduct(id, userId, dbClient = db) {
  const uid = String(userId || 'local-guest');
  const result = await dbClient.execute(`DELETE FROM tracked_products WHERE id = ? AND user_id = ?`, [id, uid]);
  return { deleted: Number(result?.changes || result?.rowCount || 0) > 0, id };
}

export async function syncTrackedProductCheck(
  { userId, trackedId = null, productKey = null, lastCheckedAt, lowestPrice = null, currency = null },
  dbClient = db
) {
  if (!lastCheckedAt || (!trackedId && !productKey)) return { updated: 0 };
  const uid = String(userId || 'local-guest');
  const numericLowest =
    lowestPrice !== null && Number.isFinite(Number(lowestPrice)) && Number(lowestPrice) > 0
      ? Number(lowestPrice)
      : null;
  const normCurrency = currency ? String(currency).trim().toUpperCase() : null;

  if (trackedId) {
    if (normCurrency && numericLowest !== null) {
      await dbClient.execute(
        `UPDATE tracked_products
         SET last_checked_at = ?,
             last_lowest_price = CASE
               WHEN currency IS NULL OR currency = '' OR UPPER(currency) = ? THEN COALESCE(?, last_lowest_price)
               ELSE last_lowest_price
             END
         WHERE user_id = ? AND (id = ? OR product_key = ?)`,
        [lastCheckedAt, normCurrency, numericLowest, uid, trackedId, productKey || '']
      );
    } else {
      await dbClient.execute(
        `UPDATE tracked_products
         SET last_checked_at = ?,
             last_lowest_price = COALESCE(?, last_lowest_price)
         WHERE user_id = ? AND (id = ? OR product_key = ?)`,
        [lastCheckedAt, numericLowest, uid, trackedId, productKey || '']
      );
    }
    return { updated: 1 };
  }

  if (normCurrency && numericLowest !== null) {
    await dbClient.execute(
      `UPDATE tracked_products
       SET last_checked_at = ?,
           last_lowest_price = CASE
             WHEN currency IS NULL OR currency = '' OR UPPER(currency) = ? THEN COALESCE(?, last_lowest_price)
             ELSE last_lowest_price
           END
       WHERE user_id = ? AND product_key = ?`,
      [lastCheckedAt, normCurrency, numericLowest, uid, productKey]
    );
  } else {
    await dbClient.execute(
      `UPDATE tracked_products
       SET last_checked_at = ?,
           last_lowest_price = COALESCE(?, last_lowest_price)
       WHERE user_id = ? AND product_key = ?`,
      [lastCheckedAt, numericLowest, uid, productKey]
    );
  }
  return { updated: 1 };
}

let priceTrackerTimer = null;
let priceTrackerCycleInProgress = false;

/**
 * Safely run one scheduled price check across tracked products without duplicating unchanged snapshots
 * or overwriting existing historical prices when a retailer is blocked/unavailable.
 */
export async function runTrackedProductPriceCheck({
  dbClient = db,
  compareFn = compareProductPrices,
  maxPerCycle = 10,
  signal,
} = {}) {
  if (priceTrackerCycleInProgress) {
    return { skipped: true, checked: 0, alertsTriggered: 0, errors: 0 };
  }
  priceTrackerCycleInProgress = true;
  let checked = 0;
  let alertsTriggered = 0;
  let errors = 0;

  try {
    const tracked = await dbClient.query(
      `SELECT id, user_id, product_key, product_title, query, target_price, currency, last_lowest_price, last_checked_at
       FROM tracked_products
       ORDER BY COALESCE(last_checked_at, created_at) ASC
       LIMIT ?`,
      [Math.max(1, Math.min(25, Number(maxPerCycle) || 10))]
    );

    for (const row of tracked || []) {
      if (signal?.aborted) break;
      const targetQuery = row.query || row.product_title;
      if (!targetQuery) continue;
      try {
        const result = await compareFn(targetQuery, signal, {
          dbClient,
          disableJsFallback: true,
          dedupeUnchanged: true,
        });
        const rowCurrency = String(row.currency || '').trim().toUpperCase();
        const priced = (result?.offers || []).filter((o) => {
          if (!o || o.currentPrice === null || !(Number(o.currentPrice) > 0)) return false;
          if (!rowCurrency) return true;
          const offCurrency = String(o.currency || '').trim().toUpperCase();
          return offCurrency === rowCurrency;
        });
        const lowest =
          priced.length > 0 ? Math.min(...priced.map((o) => Number(o.currentPrice))) : null;
        await syncTrackedProductCheck(
          {
            userId: row.user_id,
            trackedId: row.id,
            productKey: row.product_key,
            lastCheckedAt: result?.lastCheckedAt || new Date().toISOString(),
            lowestPrice: lowest,
          },
          dbClient
        );
        const target = row.target_price !== null ? Number(row.target_price) : null;
        if (target !== null && lowest !== null && lowest <= target) {
          alertsTriggered += 1;
        }
        checked += 1;
      } catch {
        errors += 1;
      }
    }
    return { skipped: false, checked, alertsTriggered, errors };
  } finally {
    priceTrackerCycleInProgress = false;
  }
}

export function startPriceTrackerScheduler(intervalMs = 6 * 60 * 60 * 1000) {
  if (priceTrackerTimer) return;
  const safeInterval = Math.max(60 * 1000, Number(intervalMs) || 6 * 60 * 60 * 1000);
  priceTrackerTimer = setInterval(() => {
    runTrackedProductPriceCheck().catch((err) => {
      console.warn('[PriceTracker] Scheduled check warning:', err?.message || err);
    });
  }, safeInterval);
  if (typeof priceTrackerTimer.unref === 'function') {
    priceTrackerTimer.unref();
  }
}

export function stopPriceTrackerScheduler() {
  if (priceTrackerTimer) {
    clearInterval(priceTrackerTimer);
    priceTrackerTimer = null;
  }
}
