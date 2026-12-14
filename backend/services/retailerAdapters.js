import * as cheerio from 'cheerio';

function cleanText(val = '') {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

/**
 * Extract structured product specifications (RAM, storage, colour, connectivity, category)
 * from product title, metadata, and URL slug.
 */
export function extractProductSpecs(title = '', url = '') {
  const combined = `${cleanText(title)} ${cleanText(url).replace(/[-_/]+/g, ' ')}`;
  const specs = {};

  const ramMatch = combined.match(/\b(\d+\s*GB\s*RAM)\b/i);
  if (ramMatch) specs.ram = ramMatch[1].replace(/\s+/g, ' ').toUpperCase();

  const storageMatches = combined.match(/\b(\d+\s*(?:GB|TB))\b/gi) || [];
  const storage = storageMatches.find((m) => !ramMatch || !ramMatch[1].toLowerCase().startsWith(m.toLowerCase()));
  if (storage) specs.storage = storage.replace(/\s+/g, '').toUpperCase();

  const colorMatch = combined.match(
    /\b(Prismatic Green|Midnight Black|Obsidian Black|Titanium Black|Natural Titanium|Starlight|Silver|Blue|Green|Black|White|Gold|Purple|Pink|Red|Gray|Grey|Cyan)\b/i
  );
  if (colorMatch) specs.colour = colorMatch[1];

  if (/\b5G\b/i.test(combined)) specs.connectivity = '5G';

  let category = 'Electronics';
  if (/\b(smartphone|phone|iphone|galaxy\s*s|iqoo|oneplus|redmi|realme|pixel|vivo|oppo|5g)\b/i.test(combined)) {
    category = 'Smartphones';
  } else if (/\b(headphone|earbud|airpod|wh-1000xm\d*|noise\s*cancel|bose|audio|speaker)\b/i.test(combined)) {
    category = 'Audio & Headphones';
  } else if (/\b(laptop|macbook|thinkpad|notebook|ideapad|vivobook|pavilion)\b/i.test(combined)) {
    category = 'Laptops';
  } else if (/\b(camera|dslr|nikon|canon|sony\s*alpha|lens)\b/i.test(combined)) {
    category = 'Cameras';
  } else if (/\b(watch|smartwatch|band|wearable)\b/i.test(combined)) {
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
];

export function inferBrandFromText(text = '') {
  const clean = cleanText(text);
  for (const b of KNOWN_BRANDS) {
    if (new RegExp(`\\b${b}\\b`, 'i').test(clean)) return b;
  }
  return null;
}
