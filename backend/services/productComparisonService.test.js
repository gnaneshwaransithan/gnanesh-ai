import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSearchSourceCooldowns,
  compareProductPrices,
  deduplicateOffers,
  discoverSimilarProducts,
  extractProductFromHtml,
  isChallengeOrCaptchaHtml,
  isRelevantProductOffer,
  listTrackedProducts,
  parseComparisonInput,
  recordAndBuildPriceHistory,
  sanitizeHttpUrl,
  searchAcrossPublicEngines,
  trackProduct,
  untrackProduct,
} from './productComparisonService.js';
import {
  RETAILER_ADAPTERS,
  extractProductSpecs,
  resolveRetailerDisplayName,
} from './retailerAdapters.js';

test('sanitizeHttpUrl accepts only absolute http/https URLs', () => {
  assert.equal(sanitizeHttpUrl('https://example.com/product'), 'https://example.com/product');
  assert.equal(sanitizeHttpUrl('http://shop.example.com/item?id=1'), 'http://shop.example.com/item?id=1');

  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeHttpUrl('JAVASCRIPT:alert(1)'), null);
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeHttpUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeHttpUrl('vbscript:msgbox(1)'), null);
  assert.equal(sanitizeHttpUrl('/relative/path'), null);
  assert.equal(sanitizeHttpUrl(''), null);
  assert.equal(sanitizeHttpUrl(null), null);
});

test('extractProductFromHtml rejects unsafe manufacturerUrl and image schemes while preserving valid data', () => {
  const unsafeHtml = `
    <html>
      <head>
        <meta property="og:image" content="data:image/svg+xml,<svg></svg>" />
        <script type="application/ld+json">
          {
            "@type": "Product",
            "name": "Test Headphones",
            "brand": { "@type": "Brand", "name": "Acme" },
            "image": "file:///tmp/evil.png",
            "manufacturer": { "@type": "Organization", "url": "javascript:alert(1)" },
            "offers": { "@type": "Offer", "price": "199.99", "priceCurrency": "USD" }
          }
        </script>
      </head>
    </html>
  `;

  const unsafeResult = extractProductFromHtml(unsafeHtml, 'https://retailer.example.com/p/1');
  assert.equal(unsafeResult.title, 'Test Headphones');
  assert.equal(unsafeResult.brand, 'Acme');
  assert.equal(unsafeResult.currentPrice, 199.99);
  assert.equal(unsafeResult.currency, 'USD');
  assert.equal(unsafeResult.image, null);
  assert.equal(unsafeResult.manufacturerUrl, null);

  const safeHtml = `
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@type": "Product",
            "name": "Safe Speaker",
            "image": "https://cdn.example.com/speaker.jpg",
            "manufacturer": { "@type": "Organization", "url": "https://manufacturer.example.com" },
            "offers": { "@type": "Offer", "price": "99", "priceCurrency": "USD" }
          }
        </script>
      </head>
    </html>
  `;

  const safeResult = extractProductFromHtml(safeHtml, 'https://retailer.example.com/p/2');
  assert.equal(safeResult.image, 'https://cdn.example.com/speaker.jpg');
  assert.equal(safeResult.manufacturerUrl, 'https://manufacturer.example.com/');
});

test('extractProductFromHtml extracts Flipkart DOM pricing and computes verified discount only when originalPrice > currentPrice', () => {
  const fkHtml = `
    <html>
      <body>
        <h1 class="yhB1nd"><span class="VU-ZEz">Apple iPhone 16 (Black, 128 GB)</span></h1>
        <div class="Nx9bqj CxhGGd">₹69,900</div>
        <div class="yRaY8j A6+E6v">₹79,900</div>
      </body>
    </html>
  `;
  const fk = extractProductFromHtml(fkHtml, 'https://www.flipkart.com/apple-iphone-16/p/itm123');
  assert.equal(fk.title, 'Apple iPhone 16 (Black, 128 GB)');
  assert.equal(fk.currentPrice, 69900);
  assert.equal(fk.originalPrice, 79900);
  assert.equal(fk.currency, 'INR');
  assert.equal(fk.discountPercent, 13);
});

test('extractProductFromHtml leaves missing fields null without inventing data', () => {
  const minimalHtml = `<html><head><title>Some Product</title></head><body></body></html>`;
  const res = extractProductFromHtml(minimalHtml, 'https://shop.example.com/item');
  assert.equal(res.title, 'Some Product');
  assert.equal(res.currentPrice, null);
  assert.equal(res.originalPrice, null);
  assert.equal(res.discountPercent, null);
  assert.equal(res.brand, null);
  assert.equal(res.launchDate, null);
  assert.equal(res.countryOfOrigin, null);
});

test('isRelevantProductOffer rejects unrelated news, gov, account, playstation, brand-only, and wrong-model pages', () => {
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://ottawacitizen.com/news/iphone17-rumor', title: 'iPhone 17 news', currentPrice: null, hasProductSchema: false },
      'iphone17'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://hoshiarpur.nic.in/notice', title: 'District Notice', currentPrice: null, hasProductSchema: false },
      'iphone17'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://account.sony.com/login', title: 'Sign In - Sony Account', currentPrice: null, hasProductSchema: true },
      'Sony WH-1000XM5'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://www.playstation.com/en-in/', title: 'PlayStation Official Site', currentPrice: 49990, hasProductSchema: true },
      'Sony WH-1000XM5'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://www.apple.com/', title: 'Apple', brand: 'Apple', currentPrice: null, hasProductSchema: false },
      'iphone17'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://www.flipkart.com/apple-iphone-15/p/itm1', title: 'Apple iPhone 15 (128 GB)', currentPrice: 59900, hasProductSchema: true },
      'iphone17'
    ),
    false
  );
});

test('isRelevantProductOffer accepts exact matching product pages with verified price or product schema', () => {
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://www.flipkart.com/apple-iphone-17/p/itm1', title: 'Apple iPhone 17 (Black, 256 GB)', currentPrice: 89100, hasProductSchema: true },
      'iphone17'
    ),
    true
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://www.sony.co.in/headphones/products/wh-1000xm5', title: 'Sony WH-1000XM5 Wireless Headphones', currentPrice: null, hasProductSchema: true },
      'Sony WH-1000XM5'
    ),
    true
  );
});

test('deduplicateOffers removes duplicate retailer/URL/price variants while preserving distinct offers', () => {
  const input = [
    {
      retailer: 'flipkart.com',
      url: 'https://www.flipkart.com/sony-wh-1000xm5/p/itm1?pid=A',
      title: 'Sony WH-1000XM5',
      currentPrice: 26990,
    },
    {
      retailer: 'flipkart.com',
      url: 'https://www.flipkart.com/sony-wh-1000xm5/p/itm1?pid=B',
      title: 'Sony WH-1000XM5',
      currentPrice: 26990,
    },
    {
      retailer: 'flipkart.com',
      url: 'https://www.flipkart.com/sony-wh-1000xm5-silver/p/itm2?pid=C',
      title: 'Sony WH-1000XM5 Silver',
      currentPrice: 22990,
    },
  ];
  const deduped = deduplicateOffers(input);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].currentPrice, 26990);
  assert.equal(deduped[1].currentPrice, 22990);
});

test('extractProductFromHtml handles AggregateOffer, @graph, seller, and EUR/GBP currencies', () => {
  const html = `
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              {
                "@type": "Product",
                "name": "Bose QuietComfort Ultra",
                "brand": { "@type": "Brand", "name": "Bose" },
                "model": "QC-ULTRA",
                "offers": {
                  "@type": "AggregateOffer",
                  "lowPrice": "349.00",
                  "highPrice": "429.00",
                  "priceCurrency": "EUR",
                  "availability": "https://schema.org/InStock",
                  "seller": { "@type": "Organization", "name": "EuroAudio" }
                }
              }
            ]
          }
        </script>
      </head>
    </html>
  `;
  const res = extractProductFromHtml(html, 'https://shop.example.de/bose');
  assert.equal(res.currentPrice, 349);
  assert.equal(res.originalPrice, 429);
  assert.equal(res.currency, 'EUR');
  assert.equal(res.availability, 'InStock');
  assert.equal(res.seller, 'EuroAudio');
  assert.equal(res.extractionMethod, 'json-ld');
});

test('extractProductFromHtml extracts Shopify and WooCommerce embedded product data', () => {
  const shopifyHtml = `
    <html>
      <head><title>Keychron K2 Pro</title></head>
      <body>
        <script type="application/json" data-product-json>
          {
            "title": "Keychron K2 Pro Wireless",
            "vendor": "Keychron",
            "currency": "USD",
            "variants": [
              { "title": "Brown Switch / Black", "price": 9900, "compare_at_price": 11900, "available": true }
            ]
          }
        </script>
      </body>
    </html>
  `;
  const s = extractProductFromHtml(shopifyHtml, 'https://keychron.example.com/products/k2');
  assert.equal(s.currentPrice, 99);
  assert.equal(s.originalPrice, 119);
  assert.equal(s.brand, 'Keychron');
  assert.equal(s.variant, 'Brown Switch / Black');
  assert.equal(s.extractionMethod, 'shopify');

  const wooHtml = `
    <html>
      <body>
        <h1 class="product_title">Studio Monitor Stand</h1>
        <form class="variations_form" data-product_variations='[{"display_price":79.5,"display_regular_price":99.0,"is_in_stock":true,"price_html":"£79.50","attributes":{"attribute_pa_color":"Silver"}}]'></form>
      </body>
    </html>
  `;
  const w = extractProductFromHtml(wooHtml, 'https://audio.example.co.uk/product/stand');
  assert.equal(w.currentPrice, 79.5);
  assert.equal(w.originalPrice, 99);
  assert.equal(w.currency, 'GBP');
  assert.equal(w.variant, 'Silver');
  assert.equal(w.extractionMethod, 'woocommerce');
});

test('extractProductFromHtml ignores EMI and savings amounts in HTML selectors', () => {
  const html = `
    <html>
      <body>
        <h1>Test Laptop 16GB</h1>
        <div class="price">₹2,499 / month EMI</div>
        <div class="offer-price">₹74,990</div>
      </body>
    </html>
  `;
  const res = extractProductFromHtml(html, 'https://store.example.in/laptop');
  assert.equal(res.currentPrice, 74990);
  assert.equal(res.currency, 'INR');
});

test('isRelevantProductOffer rejects accessories and mismatched storage variants', () => {
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://shop.example.com/p/1', title: 'Silicone Case Cover for iPhone 16', currentPrice: 499, hasProductSchema: true },
      'iPhone 16 256GB'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://shop.example.com/p/2', title: 'Apple iPhone 16 (128GB)', currentPrice: 69900, hasProductSchema: true },
      'iPhone 16 256GB'
    ),
    false
  );
  assert.equal(
    isRelevantProductOffer(
      { url: 'https://shop.example.com/p/3', title: 'Apple iPhone 16 (256GB)', currentPrice: 79900, hasProductSchema: true },
      'iPhone 16 256GB'
    ),
    true
  );
});

test('parseComparisonInput detects single URL, multiple URLs, and product name queries', () => {
  const multi = parseComparisonInput('https://a.example.com/p1\nhttps://b.example.com/p2');
  assert.equal(multi.mode, 'multi_url');
  assert.equal(multi.urls.length, 2);

  const single = parseComparisonInput('https://a.example.com/p1');
  assert.equal(single.mode, 'url');

  const search = parseComparisonInput('Sony WH-1000XM5');
  assert.equal(search.mode, 'search');
});

test('compareProductPrices supports JS-rendered fallback, invalid URLs, blocked sites, partial failures, and price history', async () => {
  const memoryRows = [];
  const mockDb = {
    async execute(_sql, params) {
      const [id, product_key, product_title, retailer, url, price, original_price, currency, availability, checked_at] = params;
      memoryRows.push({ id, product_key, product_title, retailer, url, price, original_price, currency, availability, checked_at });
    },
    async query(_sql, [key]) {
      return memoryRows.filter((r) => r.product_key === key);
    },
  };

  // Seed one prior price observation so previousPrice & priceChangePercent are verified
  memoryRows.push({
    id: 'seed-1',
    product_key: 'sony wh 1000xm5',
    product_title: 'Sony WH-1000XM5',
    retailer: 'retailer-a.example.com',
    url: 'https://retailer-a.example.com/sony',
    price: 300,
    original_price: 399,
    currency: 'USD',
    availability: 'InStock',
    checked_at: '2026-12-10T10:00:00.000Z',
  });

  const mockFetch = async (url) => {
    if (url.includes('retailer-a')) {
      return {
        finalUrl: url,
        statusCode: 200,
        html: `<html><head><script type="application/ld+json">{"@type":"Product","name":"Sony WH-1000XM5","brand":"Sony","model":"WH-1000XM5","offers":{"@type":"Offer","price":"279","priceCurrency":"USD","availability":"InStock"}}</script></head></html>`,
      };
    }
    if (url.includes('retailer-js')) {
      return {
        finalUrl: url,
        statusCode: 200,
        html: `<html><head><title>Sony WH-1000XM5</title></head><body><div id="app">Loading...</div></body></html>`,
      };
    }
    if (url.includes('blocked-site')) {
      throw new Error('Access denied (HTTP 403): "blocked-site.example.com" blocks automated requests.');
    }
    throw new Error('Invalid URL: ' + url);
  };

  const mockJsRender = async (url) => {
    if (url.includes('retailer-js')) {
      return {
        available: true,
        html: `<html><body><h1>Sony WH-1000XM5</h1><div class="product-price">$289.00</div></body></html>`,
      };
    }
    return { available: false, html: null };
  };

  const res = await compareProductPrices(
    'https://retailer-a.example.com/sony https://retailer-js.example.com/sony https://blocked-site.example.com/sony ftp://bad.example.com/x',
    undefined,
    {
      fetchHtmlFn: mockFetch,
      renderJsFn: mockJsRender,
      dbClient: mockDb,
      skipCrossRetailerSearch: true,
    }
  );

  assert.equal(res.mode, 'multi_url');
  assert.equal(res.offers.length, 2);
  assert.equal(res.lowestVerifiedPriceUrl, 'https://retailer-a.example.com/sony');
  assert.equal(res.offers.find((o) => o.retailer === 'retailer-js.example.com')?.extractionMethod, 'js-rendered');
  assert.equal(res.unavailableOrBlocked.length, 2);
  assert.equal(res.retailerStatuses.find((r) => r.retailer === 'blocked-site.example.com')?.status, 'access_blocked');
  assert.equal(res.retailerStatuses.find((r) => r.url === 'ftp://bad.example.com/x')?.status, 'invalid_url');

  // Price history assertions
  assert.equal(res.priceHistory.available, true);
  assert.equal(res.priceHistory.lowestPrice, 279);
  assert.equal(res.priceHistory.highestPrice, 300);
  assert.ok(res.priceHistory.totalObservations >= 3);
  assert.ok(res.priceHistory.byRetailer.length === 2);

  // Direct recordAndBuildPriceHistory empty-check test
  const emptyHist = await recordAndBuildPriceHistory({
    productKey: 'nonexistent-item',
    offers: [],
    checkedAt: new Date().toISOString(),
    dbClient: mockDb,
  });
  assert.equal(emptyHist.available, false);
});

test('extractProductSpecs parses RAM, storage, colour, connectivity, and category', () => {
  const specs = extractProductSpecs(
    'iQOO Z11x 5G (Prismatic Green, 8GB RAM, 256 GB Storage)',
    'https://example.com/iqoo/smartphones/buy-iqoo-z11x-5g'
  );
  assert.equal(specs.ram, '8GB RAM');
  assert.equal(specs.storage, '256GB');
  assert.equal(specs.colour, 'Prismatic Green');
  assert.equal(specs.connectivity, '5G');
  assert.equal(specs.category, 'Smartphones');
});

test('RETAILER_ADAPTERS and resolveRetailerDisplayName support multi-store discovery', () => {
  assert.ok(RETAILER_ADAPTERS.length >= 4);
  assert.equal(resolveRetailerDisplayName('www.amazon.in'), 'Amazon India');
  assert.equal(resolveRetailerDisplayName('www.flipkart.com'), 'Flipkart');
  assert.equal(resolveRetailerDisplayName('www.croma.com'), 'Croma');
  assert.equal(resolveRetailerDisplayName('www.reliancedigital.in'), 'Reliance Digital');
  assert.equal(resolveRetailerDisplayName('www.tatacliq.com'), 'Tata CLiQ');
});

test('isChallengeOrCaptchaHtml detects Xerve VerificationCompleted gate', () => {
  const xerveGate = `<html><head><title>VerificationCompleted</title></head><body>${'x'.repeat(50000)}</body></html>`;
  assert.equal(isChallengeOrCaptchaHtml(xerveGate, 200), true);
  assert.equal(isChallengeOrCaptchaHtml('<html><head><title>iQOO Z11x 5G</title></head><body>Normal</body></html>', 200), false);
});

test('recordAndBuildPriceHistory computes 7d/30d/90d windows, averagePrice, and priceChanges', async () => {
  const now = Date.now();
  const rows = [
    { retailer: 'amazon.in', price: 24999, currency: 'INR', checked_at: new Date(now - 20 * 86400000).toISOString() },
    { retailer: 'amazon.in', price: 22999, currency: 'INR', checked_at: new Date(now - 2 * 86400000).toISOString() },
  ];
  const mockDb = {
    async execute() {},
    async query() {
      return rows;
    },
  };
  const hist = await recordAndBuildPriceHistory({
    productKey: 'iqoo-z11x-5g',
    productTitle: 'iQOO Z11x 5G',
    offers: [{ retailer: 'amazon.in', currentPrice: 22999, currency: 'INR' }],
    checkedAt: new Date(now).toISOString(),
    dbClient: mockDb,
  });
  assert.equal(hist.available, true);
  assert.equal(hist.hasHistory, true);
  assert.equal(hist.averagePrice, 23999);
  assert.equal(hist.windows['7d'], null);
  assert.ok(hist.windows['30d']);
  assert.ok(hist.windows['90d']);
  assert.equal(hist.windows['30d'].lowestPrice, 22999);
  assert.equal(hist.windows['30d'].highestPrice, 24999);
  assert.equal(hist.priceChanges.length, 1);
  assert.equal(hist.priceChanges[0].previousPrice, 24999);
  assert.equal(hist.priceChanges[0].newPrice, 22999);
});

test('discoverSimilarProducts groups verified candidates without inventing items', () => {
  const primary = {
    title: 'iQOO Z11x 5G',
    brand: 'iQOO',
    specs: { category: 'Smartphones' },
  };
  const candidates = [
    {
      title: 'iQOO Z10x 5G',
      brand: 'iQOO',
      currentPrice: 14999,
      currency: 'INR',
      retailer: 'amazon.in',
      retailerName: 'Amazon India',
      url: 'https://www.amazon.in/dp/B000000001',
      specs: { category: 'Smartphones' },
    },
    {
      title: 'Realme 14 Pro 5G',
      brand: 'Realme',
      currentPrice: 21999,
      currency: 'INR',
      retailer: 'flipkart.com',
      retailerName: 'Flipkart',
      url: 'https://www.flipkart.com/realme/p/itm123',
      specs: { category: 'Smartphones' },
    },
    {
      title: 'Unpriced Phone',
      brand: 'Vivo',
      currentPrice: null,
      currency: null,
      retailer: 'croma.com',
      url: 'https://www.croma.com/p/999',
      specs: { category: 'Smartphones' },
    },
    {
      title: 'flipkart.com',
      brand: null,
      currentPrice: 19999,
      currency: 'INR',
      retailer: 'flipkart.com',
      url: 'https://www.flipkart.com/',
      specs: { category: 'Smartphones' },
    },
    {
      title: 'Mobile Phones Online',
      brand: null,
      currentPrice: 15999,
      currency: 'INR',
      retailer: 'amazon.in',
      url: 'https://www.amazon.in/mobile-phones-store',
      specs: { category: 'Smartphones' },
    },
    {
      title: 'IQOO Z11x 5G (Prismatic Green, 256 MB) (8 GB RAM)',
      brand: 'iQOO',
      currentPrice: 33999,
      currency: 'INR',
      retailer: 'flipkart.com',
      url: 'https://www.flipkart.com/iqoo-z11x-5g-prismatic-green-256-mb/p/itm999',
      specs: { category: 'Smartphones' },
    },
  ];
  const sim = discoverSimilarProducts({ primary, candidates, offers: [] });
  assert.equal(sim.sameBrand.length, 1);
  assert.equal(sim.sameBrand[0].title, 'iQOO Z10x 5G');
  assert.equal(sim.otherBrands.length, 1);
  assert.equal(sim.otherBrands[0].title, 'Realme 14 Pro 5G');
  assert.equal(sim.sameCategory.length, 2);
});

test('trackProduct, listTrackedProducts, and untrackProduct manage watchlist and target alerts', async () => {
  const store = [];
  const mockDb = {
    async queryOne(sql, params) {
      if (sql.includes('WHERE user_id = ? AND product_key = ?')) {
        return store.find((r) => r.user_id === params[0] && r.product_key === params[1]) || null;
      }
      if (sql.includes('WHERE id = ?')) {
        return store.find((r) => r.id === params[0]) || null;
      }
      return null;
    },
    async query(sql, params) {
      if (sql.includes('FROM tracked_products WHERE user_id = ?')) {
        return store.filter((r) => r.user_id === params[0]);
      }
      return [];
    },
    async execute(sql, params) {
      if (sql.startsWith('INSERT INTO tracked_products')) {
        store.push({
          id: params[0],
          user_id: params[1],
          product_key: params[2],
          product_title: params[3],
          query: params[4],
          target_price: params[5],
          currency: params[6],
          last_lowest_price: params[7],
          last_checked_at: params[8],
          created_at: params[9],
        });
      } else if (sql.startsWith('DELETE FROM tracked_products')) {
        const idx = store.findIndex((r) => r.id === params[0] && r.user_id === params[1]);
        if (idx >= 0) store.splice(idx, 1);
      }
    },
  };

  const tracked = await trackProduct(
    {
      userId: 'u1',
      productKey: 'iqoo-z11x',
      productTitle: 'iQOO Z11x 5G',
      currentPrice: 21999,
      targetPrice: 22500,
      currency: 'INR',
      retailer: 'Amazon India',
    },
    mockDb
  );
  assert.equal(tracked.product_title, 'iQOO Z11x 5G');

  const listed = await listTrackedProducts('u1', mockDb);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].alertTriggered, true);

  await untrackProduct(tracked.id, 'u1', mockDb);
  const afterDelete = await listTrackedProducts('u1', mockDb);
  assert.equal(afterDelete.length, 0);
});

test('isRelevantProductOffer enforces exact RAM, storage, and colour matching', () => {
  const query = 'iQOO Z11x 5G Prismatic Green 8GB RAM 256GB';
  const exactMatch = {
    url: 'https://www.flipkart.com/iqoo-z11x-5g/p/itm1',
    title: 'iQOO Z11x 5G (Prismatic Green, 256 GB) (8 GB RAM)',
    currentPrice: 24999,
  };
  const wrongStorage = {
    url: 'https://www.flipkart.com/iqoo-z11x-5g/p/itm2',
    title: 'iQOO Z11x 5G (Prismatic Green, 128 GB) (8 GB RAM)',
    currentPrice: 21999,
  };
  const wrongRam = {
    url: 'https://www.flipkart.com/iqoo-z11x-5g/p/itm3',
    title: 'iQOO Z11x 5G (Prismatic Green, 256 GB) (6 GB RAM)',
    currentPrice: 22999,
  };
  const wrongColour = {
    url: 'https://www.flipkart.com/iqoo-z11x-5g/p/itm4',
    title: 'iQOO Z11x 5G (Titan Black, 256 GB) (8 GB RAM)',
    currentPrice: 24999,
  };

  assert.equal(isRelevantProductOffer(exactMatch, query), true);
  assert.equal(isRelevantProductOffer(wrongStorage, query), false);
  assert.equal(isRelevantProductOffer(wrongRam, query), false);
  assert.equal(isRelevantProductOffer(wrongColour, query), false);
});

test('recordAndBuildPriceHistory does not present first observation as 7d/30d/90d history', async () => {
  const rows = [
    { retailer: 'amazon.in', price: 24999, currency: 'INR', checked_at: new Date().toISOString() },
  ];
  const mockDb = {
    async execute() {},
    async query() {
      return rows;
    },
  };
  const hist = await recordAndBuildPriceHistory({
    productKey: 'first-obs-item',
    productTitle: 'First Obs Item',
    offers: [{ retailer: 'amazon.in', currentPrice: 24999, currency: 'INR' }],
    checkedAt: rows[0].checked_at,
    dbClient: mockDb,
  });
  assert.equal(hist.available, true);
  assert.equal(hist.hasHistory, false);
  assert.equal(hist.isFirstObservation, true);
  assert.equal(hist.windows['7d'], null);
  assert.equal(hist.windows['30d'], null);
  assert.equal(hist.windows['90d'], null);
});

test('extractProductFromHtml skips generic "Add to your order" h1 and extracts #productTitle', () => {
  const html = `
    <html>
      <head><title>Sony WH-1000XM5 Wireless Headphones : Amazon.in</title></head>
      <body>
        <h1>Add to your order</h1>
        <span id="productTitle">Sony WH-1000XM5 Wireless Noise Cancelling Headphones</span>
        <span id="bylineInfo">Visit the Sony Store</span>
        <img id="landingImage" src="https://m.media-amazon.com/images/I/sony.jpg" />
        <div id="corePriceDisplay_desktop_feature_div"><span class="a-price-whole">24,999</span></div>
      </body>
    </html>`;
  const extracted = extractProductFromHtml(html, 'https://www.amazon.in/dp/B09XS7JWHH');
  assert.equal(extracted.title, 'Sony WH-1000XM5 Wireless Noise Cancelling Headphones');
  assert.equal(extracted.brand, 'Sony');
  assert.equal(extracted.currentPrice, 24999);
  assert.equal(extracted.image, 'https://m.media-amazon.com/images/I/sony.jpg');
});

test('recordAndBuildPriceHistory deduplicates identical prices within 1h and enforces 3-tier stages', async () => {
  const rows = [];
  const mockDb = {
    async queryOne(sql, params) {
      const matches = rows.filter((r) => r.product_key === params[0] && r.retailer === params[1]);
      return matches[matches.length - 1] || null;
    },
    async execute(sql, params) {
      rows.push({
        id: params[0],
        product_key: params[1],
        product_title: params[2],
        retailer: params[3],
        url: params[4],
        price: params[5],
        original_price: params[6],
        currency: params[7],
        availability: params[8],
        checked_at: params[9],
      });
    },
    async query(sql, params) {
      return rows.filter((r) => r.product_key === params[0]);
    },
  };

  const t0 = new Date(Date.now() - 20 * 86400000).toISOString();
  const t0Plus2Min = new Date(new Date(t0).getTime() + 120000).toISOString();
  const t0Plus5Min = new Date(new Date(t0).getTime() + 300000).toISOString();
  const t1 = new Date(Date.now() - 1 * 86400000).toISOString();

  // 1) First observation -> tracking_started
  const h1 = await recordAndBuildPriceHistory({
    productKey: 'iqoo-test',
    productTitle: 'iQOO Z11x 5G',
    offers: [{ retailer: 'flipkart.com', url: 'https://www.flipkart.com/p/1', currentPrice: 33799, currency: 'INR' }],
    checkedAt: t0,
    dbClient: mockDb,
  });
  assert.equal(h1.historyStage, 'tracking_started');
  assert.equal(h1.hasHistory, false);
  assert.equal(rows.length, 1);

  // 2) Repeated identical price 2 minutes later -> skipped insert, still tracking_started
  const h2 = await recordAndBuildPriceHistory({
    productKey: 'iqoo-test',
    productTitle: 'iQOO Z11x 5G',
    offers: [{ retailer: 'flipkart.com', url: 'https://www.flipkart.com/p/1', currentPrice: 33799, currency: 'INR' }],
    checkedAt: t0Plus2Min,
    dbClient: mockDb,
  });
  assert.equal(rows.length, 1);
  assert.equal(h2.historyStage, 'tracking_started');
  assert.equal(h2.hasHistory, false);

  // 3) Genuine price change 5 minutes later on same day -> inserted, limited_history (no 7D/30D/90D trend yet)
  const h3 = await recordAndBuildPriceHistory({
    productKey: 'iqoo-test',
    productTitle: 'iQOO Z11x 5G',
    offers: [{ retailer: 'flipkart.com', url: 'https://www.flipkart.com/p/1', currentPrice: 32999, currency: 'INR' }],
    checkedAt: t0Plus5Min,
    dbClient: mockDb,
  });
  assert.equal(rows.length, 2);
  assert.equal(h3.historyStage, 'limited_history');
  assert.equal(h3.hasHistory, false);
  assert.equal(h3.windows['30d'], null);

  // 4) Observation on a different calendar date -> trend_available
  const h4 = await recordAndBuildPriceHistory({
    productKey: 'iqoo-test',
    productTitle: 'iQOO Z11x 5G',
    offers: [{ retailer: 'flipkart.com', url: 'https://www.flipkart.com/p/1', currentPrice: 31999, currency: 'INR' }],
    checkedAt: t1,
    dbClient: mockDb,
  });
  assert.equal(rows.length, 3);
  assert.equal(h4.historyStage, 'trend_available');
  assert.equal(h4.hasHistory, true);
  assert.equal(h4.dateRange.distinctDays, 2);
  assert.ok(h4.windows['30d']);
  assert.equal(h4.windows['30d'].coverageDays, 2);
  assert.equal(h4.windows['30d'].lowestPrice, 31999);
  assert.equal(h4.windows['30d'].highestPrice, 33799);
});

test('searchAcrossPublicEngines applies per-engine timeouts and cooldown for repeated 403/timeout sources', async () => {
  clearSearchSourceCooldowns();
  const calls = new Map();
  const mockFetch = async (url, signal) => {
    const host = new URL(url).hostname;
    calls.set(host, (calls.get(host) || 0) + 1);
    if (host.includes('croma.com') || host.includes('reliancedigital.in')) {
      throw new Error(`Access denied (HTTP 403): "${host}" blocks automated requests.`);
    }
    if (host.includes('duckduckgo.com')) {
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      });
    }
    if (host.includes('flipkart.com')) {
      return {
        statusCode: 200,
        html: '<a href="/sony-wh-1000xm5/p/itm123?pid=ACC1">Sony</a>',
      };
    }
    return { statusCode: 200, html: '<html><body></body></html>' };
  };

  // Run 1 and Run 2 trigger failures for Croma, Reliance Digital, and DuckDuckGo
  const r1 = await searchAcrossPublicEngines('Sony WH-1000XM5', undefined, mockFetch, {
    searchTimeoutMs: 40,
    retailerTimeoutMs: 80,
    enableCooldown: true,
  });
  assert.ok(r1.urls.some((u) => u.includes('flipkart.com')));
  assert.ok(r1.engineErrors.some((e) => e.source === 'Croma Search' && e.status === 'access_blocked'));
  assert.ok(r1.engineErrors.some((e) => e.source === 'DuckDuckGo Lite' && e.status === 'timed_out'));

  await searchAcrossPublicEngines('Sony WH-1000XM5', undefined, mockFetch, {
    searchTimeoutMs: 40,
    retailerTimeoutMs: 80,
    enableCooldown: true,
  });

  // Run 3: Croma, Reliance Digital, and DuckDuckGo should be skipped via cooldown (call count stays at 2)
  const r3 = await searchAcrossPublicEngines('Sony WH-1000XM5', undefined, mockFetch, {
    searchTimeoutMs: 40,
    retailerTimeoutMs: 80,
    enableCooldown: true,
  });
  assert.equal(calls.get('www.croma.com'), 2);
  assert.equal(calls.get('www.reliancedigital.in'), 2);
  assert.equal(calls.get('lite.duckduckgo.com'), 2);
  assert.equal(calls.get('www.flipkart.com'), 3);
  assert.ok(r3.engineErrors.some((e) => e.source === 'Croma Search' && /cooldown/i.test(e.reason)));
  clearSearchSourceCooldowns();
});
