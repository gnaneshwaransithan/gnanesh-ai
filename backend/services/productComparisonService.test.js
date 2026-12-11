import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deduplicateOffers,
  extractProductFromHtml,
  isRelevantProductOffer,
  sanitizeHttpUrl,
} from './productComparisonService.js';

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
