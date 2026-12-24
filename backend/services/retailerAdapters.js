import * as cheerio from 'cheerio';

function cleanText(val = '') {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function isHostDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function isAmazonHost(host) {
  return /^(?:[a-z0-9-]+\.)*amazon\.(?:com|in|co\.uk|de|fr|it|es|ca|co\.jp|com\.au|com\.br|com\.mx|ae|sa|sg|nl|se|pl|com\.tr)$/i.test(
    host
  );
}

/**
 * Canonicalize known retailer product URLs so tracking slugs/params do not create duplicates.
 */
export function canonicalizeRetailerUrl(rawUrl = '') {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    u.hash = '';
    if (isAmazonHost(host)) {
      const asinMatch = u.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      if (asinMatch?.[1]) {
        const amazonHost = /^amazon\./i.test(host) ? `www.${host}` : host;
        return `https://${amazonHost}/dp/${asinMatch[1].toUpperCase()}`;
      }
    }
    if (isHostDomain(host, 'flipkart.com') && u.pathname.includes('/p/')) {
      const pid = u.searchParams.get('pid');
      const p = u.pathname.replace(/\/+$/, '');
      return pid
        ? `https://www.flipkart.com${p}?pid=${encodeURIComponent(pid)}`
        : `https://www.flipkart.com${p}`;
    }
    if (
      isHostDomain(host, 'croma.com') ||
      isHostDomain(host, 'reliancedigital.in') ||
      isHostDomain(host, 'myntra.com') ||
      isHostDomain(host, 'tatacliq.com')
    ) {
      const isApex = /^(?:croma\.com|reliancedigital\.in|myntra\.com|tatacliq\.com)$/i.test(host);
      return `https://${isApex ? `www.${host}` : host}${u.pathname.replace(/\/+$/, '')}`;
    }
    return `${u.protocol}//${host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * Extract structured product specifications (RAM, storage, capacity, size, colour, connectivity, category)
 * from product title, metadata, and URL slug across all supported product categories.
 */
export function extractProductSpecs(title = '', url = '') {
  const combined = `${cleanText(title)} ${cleanText(url).replace(/[-_/]+/g, ' ')}`;
  const specs = {};

  const ramMatch = combined.match(/\b(\d+\s*GB\s*RAM)\b/i);
  if (ramMatch) specs.ram = ramMatch[1].replace(/\s+/g, ' ').toUpperCase();

  const storageMatches = combined.match(/\b(\d+\s*(?:GB|TB))\b/gi) || [];
  const storage = storageMatches.find(
    (m) => !ramMatch || !ramMatch[1].toLowerCase().startsWith(m.toLowerCase())
  );
  if (storage) specs.storage = storage.replace(/\s+/g, '').toUpperCase();

  const bagCapacityMatch = combined.match(/\b(\d{1,3}(?:\.\d)?)\s*(?:l|ltr|litre|litres|liter|liters)\b/i);
  if (bagCapacityMatch) specs.capacity = `${bagCapacityMatch[1]}L`;

  const applianceCapMatch = combined.match(/\b(\d(?:\.\d)?)\s*(ton|kg|inch|inches|w|watt|watts)\b/i);
  if (applianceCapMatch && !specs.capacity) {
    const unit = applianceCapMatch[2].toLowerCase();
    const normUnit =
      unit.startsWith('inch') ? 'inch' : unit.startsWith('watt') ? 'W' : unit === 'w' ? 'W' : unit;
    specs.capacity = `${applianceCapMatch[1]} ${normUnit}`;
  }

  const sizeMatch = combined.match(/\b(?:UK|US|EU)\s*\d{1,2}(?:\.\d)?\b/i) ||
    combined.match(/\bsize\s*[:\-]?\s*(XS|S|M|L|XL|XXL|XXXL|[2-4]\d)\b/i);
  if (sizeMatch) {
    specs.size = cleanText(sizeMatch[1] || sizeMatch[0]).toUpperCase();
  }

  const colorMatch = combined.match(
    /\b(Prismatic Green|Midnight Black|Obsidian Black|Titanium Black|Natural Titanium|Navy Blue|Olive Green|Forest Green|Starlight|Silver|Blue|Green|Black|White|Gold|Purple|Pink|Red|Gray|Grey|Cyan|Orange|Yellow|Brown|Beige|Maroon|Teal|Khaki|Charcoal)\b/i
  );
  if (colorMatch) {
    specs.colour = colorMatch[1].replace(/\bgrey\b/i, 'Grey');
  }

  if (/\b5G\b/i.test(combined)) specs.connectivity = '5G';

  let category = 'General';
  if (/\b(smartphone|mobile\s*phone|iphone|galaxy\s*s\d*|iqoo|oneplus|redmi|realme|pixel|vivo|oppo|5g)\b/i.test(combined)) {
    category = 'Smartphones';
  } else if (/\b(laptop|macbook|thinkpad|notebook|ideapad|vivobook|pavilion|chromebook|ultrabook)\b/i.test(combined)) {
    category = 'Laptops';
  } else if (/\b(headphone|earbud|earphone|airpod|wh-1000xm\d*|noise\s*cancel|bose|speaker|soundbar)\b/i.test(combined)) {
    category = 'Audio & Headphones';
  } else if (/\b(trekking|rucksack|backpack|duffel|luggage|suitcase|trolley\s*bag|travel\s*bag|hiking\s*bag|daypack)\b/i.test(combined)) {
    category = 'Bags & Luggage';
  } else if (/\b(shoe|shoes|sneaker|running\s*shoe|boot|sandal|slipper|loafer|footwear)\b/i.test(combined)) {
    category = 'Shoes & Footwear';
  } else if (/\b(shirt|t-?shirt|jeans|trouser|jacket|hoodie|kurta|saree|dress|apparel|clothing|sweater|shorts)\b/i.test(combined)) {
    category = 'Clothing & Apparel';
  } else if (/\b(refrigerator|fridge|washing\s*machine|air\s*conditioner|split\s*ac|microwave|oven|mixer|grinder|vacuum|purifier|geyser|heater|kettle|toaster|iron|dishwasher|induction|chimney|smart\s*tv|television)\b/i.test(combined)) {
    category = 'Home Appliances';
  } else if (/\b(camera|dslr|nikon|canon|sony\s*alpha|mirrorless|lens)\b/i.test(combined)) {
    category = 'Cameras';
  } else if (/\b(watch|smartwatch|fitness\s*band|wearable)\b/i.test(combined)) {
    category = 'Wearables';
  } else if (/\b(book|novel|attic|velvet|paperback|hardcover)\b/i.test(combined)) {
    category = 'Books';
  }
  specs.category = category;

  return specs;
}

/**
 * Provider-Adapter Registry:
 * Allows adding new shopping websites/search sources without modifying core comparison orchestration.
 */
export const RETAILER_ADAPTERS = [
  {
    id: 'flipkart',
    name: 'Flipkart',
    domains: ['flipkart.com'],
    searchUrl: (q) => `https://www.flipkart.com/search?q=${encodeURIComponent(q)}`,
    extractSearchUrls(html) {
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
    },
  },
  {
    id: 'amazon-in',
    name: 'Amazon India',
    domains: ['amazon.in'],
    searchUrl: (q) => `https://www.amazon.in/s?k=${encodeURIComponent(q)}`,
    extractSearchUrls(html) {
      const $ = cheerio.load(html);
      const urls = [];
      const seen = new Set();
      $('a[href*="/dp/"], a[href*="/gp/product/"]').each((_, el) => {
        if (urls.length >= 2) return;
        const href = cleanText($(el).attr('href'));
        if (!href) return;
        try {
          const abs = new URL(href, 'https://www.amazon.in');
          const m = abs.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
          if (!m) return;
          const cleanUrl = `https://www.amazon.in/dp/${m[1].toUpperCase()}`;
          if (!seen.has(cleanUrl)) {
            seen.add(cleanUrl);
            urls.push(cleanUrl);
          }
        } catch {
          // ignore
        }
      });
      return urls;
    },
  },
  {
    id: 'croma',
    name: 'Croma',
    domains: ['croma.com'],
    searchUrl: (q) => `https://www.croma.com/searchB?q=${encodeURIComponent(q)}%3Arelevance`,
    extractSearchUrls(html) {
      const $ = cheerio.load(html);
      const urls = [];
      $('a[href*="/p/"]').each((_, el) => {
        if (urls.length >= 2) return;
        const href = cleanText($(el).attr('href'));
        if (!href) return;
        try {
          const abs = new URL(href, 'https://www.croma.com');
          abs.search = '';
          abs.hash = '';
          if (!urls.includes(abs.href)) urls.push(abs.href);
        } catch {
          // ignore
        }
      });
      return urls;
    },
  },
  {
    id: 'reliancedigital',
    name: 'Reliance Digital',
    domains: ['reliancedigital.in'],
    searchUrl: (q) => `https://www.reliancedigital.in/search?q=${encodeURIComponent(q)}:relevance`,
    extractSearchUrls(html) {
      const $ = cheerio.load(html);
      const urls = [];
      $('a[href*="/p/"], a[href*="/product/"]').each((_, el) => {
        if (urls.length >= 2) return;
        const href = cleanText($(el).attr('href'));
        if (!href) return;
        try {
          const abs = new URL(href, 'https://www.reliancedigital.in');
          abs.search = '';
          abs.hash = '';
          if (!urls.includes(abs.href)) urls.push(abs.href);
        } catch {
          // ignore
        }
      });
      return urls;
    },
  },
  {
    id: 'myntra',
    name: 'Myntra',
    domains: ['myntra.com'],
    searchUrl: (q) => `https://www.myntra.com/${encodeURIComponent(cleanText(q).replace(/\s+/g, '-'))}`,
    extractSearchUrls(html) {
      const $ = cheerio.load(html);
      const urls = [];
      $('a[href*="/buy"]').each((_, el) => {
        if (urls.length >= 2) return;
        const href = cleanText($(el).attr('href'));
        if (!href) return;
        try {
          const abs = new URL(href, 'https://www.myntra.com');
          abs.search = '';
          abs.hash = '';
          if (!urls.includes(abs.href)) urls.push(abs.href);
        } catch {
          // ignore
        }
      });
      return urls;
    },
  },
  {
    id: 'tatacliq',
    name: 'Tata CLiQ',
    domains: ['tatacliq.com'],
    searchUrl: (q) =>
      `https://www.tatacliq.com/search/?searchCategory=all&text=${encodeURIComponent(q)}`,
    extractSearchUrls(html) {
      const $ = cheerio.load(html);
      const urls = [];
      $('a[href*="/p-"]').each((_, el) => {
        if (urls.length >= 2) return;
        const href = cleanText($(el).attr('href'));
        if (!href) return;
        try {
          const abs = new URL(href, 'https://www.tatacliq.com');
          abs.search = '';
          abs.hash = '';
          if (!urls.includes(abs.href)) urls.push(abs.href);
        } catch {
          // ignore
        }
      });
      return urls;
    },
  },
];

export function resolveRetailerDisplayName(hostname = '') {
  const h = hostname.toLowerCase();
  for (const adapter of RETAILER_ADAPTERS) {
    if (adapter.domains.some((d) => h.includes(d))) return adapter.name;
  }
  if (h.includes('amazon.com')) return 'Amazon US';
  if (h.includes('tatacliq.com')) return 'Tata CLiQ';
  if (h.includes('vijaysales.com')) return 'Vijay Sales';
  if (h.includes('myntra.com')) return 'Myntra';
  return hostname.replace(/^www\./, '');
}

const KNOWN_BRANDS = [
  'iQOO',
  'Samsung',
  'Apple',
  'Sony',
  'OnePlus',
  'Realme',
  'Redmi',
  'Xiaomi',
  'Vivo',
  'Oppo',
  'Google',
  'Motorola',
  'Nothing',
  'Bose',
  'JBL',
  'Sennheiser',
  'Nikon',
  'Canon',
  'Dell',
  'HP',
  'Lenovo',
  'Asus',
  'Acer',
  'MSI',
  'Matsun',
  'Wildcraft',
  'American Tourister',
  'Skybags',
  'Safari',
  'Quechua',
  'Decathlon',
  'Nike',
  'Adidas',
  'Puma',
  'Reebok',
  'ASICS',
  'Skechers',
  'New Balance',
  'Woodland',
  "Levi's",
  'Levis',
  'Allen Solly',
  'Peter England',
  'Van Heusen',
  'U.S. Polo Assn',
  'LG',
  'Whirlpool',
  'Bosch',
  'IFB',
  'Voltas',
  'Daikin',
  'Haier',
  'Panasonic',
  'Philips',
  'Dyson',
  'Prestige',
  'Havells',
];

export function inferBrandFromText(text = '') {
  const clean = cleanText(text);
  for (const b of KNOWN_BRANDS) {
    if (new RegExp(`\\b${b}\\b`, 'i').test(clean)) return b;
  }
  return null;
}
