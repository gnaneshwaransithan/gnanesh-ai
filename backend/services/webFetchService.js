import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import * as cheerio from 'cheerio';

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 1.5 * 1024 * 1024; // 1.5 MB
const MAX_REDIRECTS = 3;
const MAX_EXTRACTED_CHARS = 20000;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

// Separate built-in Node BlockLists so IPv6 ::ffff:0:0/96 rules never shadow public IPv4 checks.
const PRIVATE_IPV4_BLOCKLIST = new net.BlockList();
PRIVATE_IPV4_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');          // "This" network (RFC 1122)
PRIVATE_IPV4_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');         // Private (RFC 1918)
PRIVATE_IPV4_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');      // CGNAT (RFC 6598)
PRIVATE_IPV4_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');        // Loopback (RFC 1122)
PRIVATE_IPV4_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');     // Link-local & cloud metadata (RFC 3927)
PRIVATE_IPV4_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');      // Private (RFC 1918)
PRIVATE_IPV4_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');       // IETF protocol assignments (RFC 6890)
PRIVATE_IPV4_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');       // TEST-NET-1 (RFC 5737)
PRIVATE_IPV4_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');     // Private (RFC 1918)
PRIVATE_IPV4_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4');      // Benchmarking (RFC 2544)
PRIVATE_IPV4_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');    // TEST-NET-2 (RFC 5737)
PRIVATE_IPV4_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');     // TEST-NET-3 (RFC 5737)
PRIVATE_IPV4_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');        // Multicast (RFC 5771)
PRIVATE_IPV4_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');        // Reserved / broadcast (RFC 1112)

const PRIVATE_IPV6_BLOCKLIST = new net.BlockList();
PRIVATE_IPV6_BLOCKLIST.addSubnet('::', 96, 'ipv6');              // Unspecified, loopback (::1), IPv4-compatible (::x.x.x.x)
PRIVATE_IPV6_BLOCKLIST.addSubnet('::ffff:0:0', 96, 'ipv6');      // IPv4-mapped IPv6 (dotted, hex, expanded, uppercase)
PRIVATE_IPV6_BLOCKLIST.addSubnet('64:ff9b::', 96, 'ipv6');       // NAT64 well-known prefix (RFC 6052)
PRIVATE_IPV6_BLOCKLIST.addSubnet('64:ff9b:1::', 48, 'ipv6');     // NAT64 local-use prefix (RFC 8215)
PRIVATE_IPV6_BLOCKLIST.addSubnet('100::', 64, 'ipv6');           // Discard-only prefix (RFC 6666)
PRIVATE_IPV6_BLOCKLIST.addSubnet('2001::', 32, 'ipv6');          // Teredo tunneling (RFC 4380)
PRIVATE_IPV6_BLOCKLIST.addSubnet('2001:2::', 48, 'ipv6');        // Benchmarking (RFC 5180)
PRIVATE_IPV6_BLOCKLIST.addSubnet('2001:10::', 28, 'ipv6');       // ORCHID deprecated (RFC 4843)
PRIVATE_IPV6_BLOCKLIST.addSubnet('2001:20::', 28, 'ipv6');       // ORCHIDv2 (RFC 7343)
PRIVATE_IPV6_BLOCKLIST.addSubnet('2001:db8::', 32, 'ipv6');      // Documentation (RFC 3849)
PRIVATE_IPV6_BLOCKLIST.addSubnet('2002::', 16, 'ipv6');          // 6to4 tunneling (RFC 3056 / deprecated RFC 7526)
PRIVATE_IPV6_BLOCKLIST.addSubnet('3fff::', 20, 'ipv6');          // Documentation (RFC 9637)
PRIVATE_IPV6_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');           // Unique local addresses (RFC 4193)
PRIVATE_IPV6_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');          // Link-local unicast (RFC 4291)
PRIVATE_IPV6_BLOCKLIST.addSubnet('fec0::', 10, 'ipv6');          // Deprecated site-local (RFC 3879)
PRIVATE_IPV6_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');           // Multicast (RFC 4291)

/**
 * Normalize a URL hostname before blocklist or IP checks:
 * lowercase, strip trailing DNS root dot(s), strip surrounding IPv6 brackets.
 */
export function normalizeHostnameForValidation(rawHostname) {
  let host = String(rawHostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host;
}

/**
 * Check if an IPv4 or IPv6 address (including mapped/compatible/NAT64/6to4/Teredo/expanded forms)
 * is private, loopback, link-local, metadata, CGNAT, documentation, discard, multicast, or reserved.
 */
export function isPrivateOrReservedIp(rawIp) {
  if (!rawIp) return true;
  let ip = String(rawIp).trim().toLowerCase();

  // Strip surrounding brackets if passed from URL.hostname
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  // Strip IPv6 zone index (e.g. fe80::1%eth0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  if (net.isIPv4(ip)) {
    return PRIVATE_IPV4_BLOCKLIST.check(ip, 'ipv4');
  }

  if (net.isIPv6(ip)) {
    return PRIVATE_IPV6_BLOCKLIST.check(ip, 'ipv6');
  }

  return true;
}

export async function validateAndResolveUrl(rawUrl, options = {}) {
  const dnsLookup = options.dnsLookup || dns.lookup;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked protocol "${parsed.protocol}". Only HTTP and HTTPS URLs are allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }

  const host = normalizeHostnameForValidation(parsed.hostname);
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked internal hostname: ${host}`);
  }

  const literalFamily = net.isIP(host);
  if (literalFamily) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Blocked private or reserved IP address: ${host}`);
    }
    return {
      parsed,
      pinnedIp: { address: host, family: literalFamily },
    };
  }

  let records;
  try {
    records = await dnsLookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve domain "${host}".`);
  }

  if (!records || records.length === 0) {
    throw new Error(`No DNS records found for "${host}".`);
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Blocked URL "${host}" because it resolves to a private or internal IP.`);
    }
  }

  return {
    parsed,
    pinnedIp: { address: records[0].address, family: records[0].family },
  };
}

export function buildPinnedRequestOptions(parsed, pinnedIp, method = 'GET') {
  const isHttps = parsed.protocol === 'https:';
  const requestHost = normalizeHostnameForValidation(parsed.hostname);
  const isIpLiteral = net.isIP(requestHost) !== 0;

  return {
    hostname: requestHost,
    port: parsed.port || (isHttps ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method,
    // Omit TLS SNI servername for IP literals (RFC 6066 disallows IP literals in SNI).
    servername: isHttps && !isIpLiteral ? requestHost : undefined,
    lookup: (_hostname, opts, cb) => {
      if (opts && opts.all) {
        cb(null, [{ address: pinnedIp.address, family: pinnedIp.family }]);
      } else {
        cb(null, pinnedIp.address, pinnedIp.family);
      }
    },
    headers: {
      Host: parsed.host,
      'User-Agent': 'GnaneshAI-WebReader/1.0 (+https://localhost)',
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  };
}

function requestPinnedUrl({ parsed, pinnedIp, signal, maxBytes = MAX_RESPONSE_BYTES, method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;

    const req = transport.request(
      buildPinnedRequestOptions(parsed, pinnedIp, method),
      (res) => {
        const statusCode = res.statusCode || 0;
        const headers = res.headers || {};

        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          res.resume();
          resolve({ redirectLocation: headers.location, statusCode });
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            req.destroy(new Error(`Website response exceeded the ${Math.round(maxBytes / (1024 * 1024) * 10) / 10} MB size limit.`));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          resolve({
            statusCode,
            headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });

        res.on('error', (err) => reject(err));
      }
    );

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('Website request timed out after 8 seconds.'));
    });

    const onAbort = () => req.destroy(new Error('Request aborted.'));
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('Request aborted.'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('close', cleanupAbort);
    req.on('error', (err) => {
      cleanupAbort();
      reject(err);
    });
    req.end();
  });
}

function cleanText(val = '') {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function trimAtBoundary(text, maxChars) {
  if (!text || text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastPeriod = slice.lastIndexOf('. ');
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastPeriod > maxChars * 0.7 ? lastPeriod + 1 : lastSpace > maxChars * 0.7 ? lastSpace : maxChars;
  return `${slice.slice(0, cut).trim()}...`;
}

function extractLinksFromScope($, scope, finalUrl, limit = 30) {
  const results = [];
  const seen = new Set();
  scope.find('a[href]').each((_, el) => {
    if (results.length >= limit) return;
    const href = $(el).attr('href');
    const label = cleanText($(el).text());
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
    try {
      const resolved = new URL(href, finalUrl).href;
      if (!seen.has(resolved)) {
        seen.add(resolved);
        results.push({ label: label || resolved, url: resolved });
      }
    } catch {
      // ignore invalid relative URLs
    }
  });
  return results;
}

export function extractContentFromHtml(html, finalUrl) {
  const $ = cheerio.load(html);

  // Extract JSON-LD structured contact/address/org info before stripping <script> tags
  const jsonLdContacts = { emails: [], phones: [], addresses: [] };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).html() || '{}');
      const items = Array.isArray(parsed) ? parsed : parsed['@graph'] || [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.email) jsonLdContacts.emails.push(String(item.email).replace(/^mailto:/i, ''));
        if (item.telephone) jsonLdContacts.phones.push(String(item.telephone));
        if (item.address) {
          if (typeof item.address === 'string') {
            jsonLdContacts.addresses.push(cleanText(item.address));
          } else if (typeof item.address === 'object') {
            const addrParts = [
              item.address.streetAddress,
              item.address.addressLocality,
              item.address.addressRegion,
              item.address.postalCode,
              item.address.addressCountry,
            ]
              .filter(Boolean)
              .map(cleanText);
            if (addrParts.length) jsonLdContacts.addresses.push(addrParts.join(', '));
          }
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  });

  // Strip scripts, styles, hidden/non-content media, and mobile-only duplicate blocks
  $(
    'script, style, noscript, iframe, svg, object, embed, template, [hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"], .elementor-hidden-desktop'
  ).remove();

  const htmlLang = cleanText($('html').attr('lang')) || '';
  const title = cleanText($('title').first().text());
  const metaDescription = cleanText($('meta[name="description"]').attr('content')) || '';
  const ogTitle = cleanText($('meta[property="og:title"]').attr('content')) || '';
  const ogDescription = cleanText($('meta[property="og:description"]').attr('content')) || '';
  const canonicalUrl = cleanText($('link[rel="canonical"]').attr('href')) || '';

  const fullBodyText = cleanText($('body').text());

  // 1. Separate Header / Navigation and Footer before extracting Main Content
  const navScope = $('header nav, nav, [role="navigation"]');
  const navigationLinks = extractLinksFromScope($, navScope, finalUrl, 25);

  const footerScope = $('footer, [role="contentinfo"]');
  const footerLinks = extractLinksFromScope($, footerScope, finalUrl, 25);
  const footerText = cleanText(footerScope.text());

  // Extract <address> tags from full DOM (often in footer or contact section)
  const htmlAddresses = [];
  $('address').each((_, el) => {
    const t = cleanText($(el).text());
    if (t && t.length >= 6) htmlAddresses.push(t);
  });

  // Remove header, nav, footer, sidebar, cookie/modal overlays from a cloned DOM for clean main-content extraction
  const $mainDoc = cheerio.load($.html());
  $mainDoc(
    'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="contentinfo"], [class*="cookie"], [id*="cookie"]'
  ).remove();

  const mainRoot =
    $mainDoc('main, [role="main"], article, .entry-content, #content, #main').first().length > 0
      ? $mainDoc('main, [role="main"], article, .entry-content, #content, #main').first()
      : $mainDoc('body');

  const mainText = cleanText(mainRoot.text());
  const effectiveRoot = mainText.length >= 120 ? mainRoot : $mainDoc('body');
  const effectiveMainText = cleanText(effectiveRoot.text()) || fullBodyText;

  // 2. Deduplicated headings, paragraphs, list items, tables, and hierarchical sections
  const headings = [];
  const seenHeadings = new Set();

  const paragraphs = [];
  const seenParagraphs = new Set();

  const listItems = [];
  const seenListItems = new Set();

  const tables = [];
  const structuredSections = [];
  let currentSection = {
    level: 'OVERVIEW',
    heading: title || 'Main Content',
    paragraphs: [],
    bullets: [],
    tables: [],
  };

  const pushCurrentSection = () => {
    if (
      currentSection.paragraphs.length > 0 ||
      currentSection.bullets.length > 0 ||
      currentSection.tables.length > 0 ||
      currentSection.level !== 'OVERVIEW'
    ) {
      structuredSections.push(currentSection);
    }
  };

  effectiveRoot.find('h1, h2, h3, h4, h5, h6, p, ul, ol, table, dl').each((_, el) => {
    const tag = el.tagName.toLowerCase();

    if (/^h[1-6]$/.test(tag)) {
      const t = cleanText($mainDoc(el).text());
      if (!t) return;
      const key = `${tag}:${t.toLowerCase()}`;
      if (!seenHeadings.has(key) && headings.length < 200) {
        seenHeadings.add(key);
        headings.push(`${tag.toUpperCase()}: ${t}`);
      }
      pushCurrentSection();
      currentSection = {
        level: tag.toUpperCase(),
        heading: t,
        paragraphs: [],
        bullets: [],
        tables: [],
      };
      return;
    }

    if (tag === 'p') {
      const t = cleanText($mainDoc(el).text());
      const key = t.toLowerCase();
      if (t.length >= 15 && !seenParagraphs.has(key) && paragraphs.length < 80) {
        seenParagraphs.add(key);
        paragraphs.push(t);
        if (currentSection.paragraphs.length < 15) {
          currentSection.paragraphs.push(t);
        }
      }
      return;
    }

    if (tag === 'ul' || tag === 'ol') {
      $mainDoc(el)
        .children('li')
        .each((__, li) => {
          const t = cleanText($mainDoc(li).text());
          const key = t.toLowerCase();
          if (t && !seenListItems.has(key) && listItems.length < 80) {
            seenListItems.add(key);
            listItems.push(`- ${t}`);
            if (currentSection.bullets.length < 20) {
              currentSection.bullets.push(t);
            }
          }
        });
      return;
    }

    if (tag === 'dl') {
      const dts = $mainDoc(el).find('dt');
      const dds = $mainDoc(el).find('dd');
      const dlRows = [];
      dts.each((idx, dt) => {
        const k = cleanText($mainDoc(dt).text());
        const v = cleanText($mainDoc(dds[idx]).text());
        if (k || v) dlRows.push([k, v]);
      });
      if (dlRows.length > 0 && tables.length < 10) {
        const tbl = { headers: ['Specification', 'Details'], rows: dlRows };
        tables.push(tbl);
        currentSection.tables.push(tbl);
      }
      return;
    }

    if (tag === 'table') {
      const headers = [];
      const rows = [];
      $mainDoc(el)
        .find('tr')
        .each((rIdx, tr) => {
          const cells = [];
          $mainDoc(tr)
            .find('th, td')
            .each((__, cell) => cells.push(cleanText($mainDoc(cell).text())));
          if (!cells.some(Boolean)) return;
          if (rIdx === 0 && $mainDoc(tr).find('th').length > 0) {
            headers.push(...cells);
          } else {
            rows.push(cells);
          }
        });
      if (rows.length > 0 && tables.length < 10) {
        const tbl = { headers, rows };
        tables.push(tbl);
        currentSection.tables.push(tbl);
      }
    }
  });
  pushCurrentSection();

  // 3. Semantic classification of buttons, CTAs, tabs, FAQs, downloads, navigation actions, and other controls
  const conversionCtas = [];
  const navControls = [];
  const tabControls = [];
  const faqControls = [];
  const downloadControls = [];
  const otherControls = [];
  const seenControls = new Set();

  const classifyAndStoreControl = (el) => {
    const $el = $mainDoc(el);
    const tag = el.tagName.toLowerCase();
    const role = ($el.attr('role') || '').toLowerCase();
    const type = ($el.attr('type') || '').toLowerCase();
    const cls = ($el.attr('class') || '').toLowerCase();
    const ariaLabel = cleanText($el.attr('aria-label'));
    const rawText = cleanText($el.text()) || cleanText($el.attr('value')) || ariaLabel;
    if (!rawText) return;

    const hrefAttr = $el.attr('href');
    let resolvedHref = null;
    if (hrefAttr && !hrefAttr.startsWith('#') && !hrefAttr.startsWith('javascript:')) {
      try {
        resolvedHref = new URL(hrefAttr, finalUrl).href;
      } catch {
        resolvedHref = null;
      }
    }

    const displayLabel = resolvedHref ? `${rawText} (${resolvedHref})` : rawText;
    const dedupKey = `${tag}:${rawText.toLowerCase()}:${resolvedHref || ''}`;
    if (seenControls.has(dedupKey)) return;
    seenControls.add(dedupKey);

    const isStyledButton =
      tag === 'button' ||
      role === 'button' ||
      cls.includes('btn') ||
      cls.includes('button') ||
      cls.includes('cta') ||
      cls.includes('elementor-button');

    const isInNav =
      $el.closest('nav, [role="navigation"], .breadcrumb, .pagination').length > 0 ||
      /^(menu|main menu|toggle|open menu|close|previous|next|back|skip to content)$/i.test(rawText);

    // 1) FAQ / Accordion Controls (check before tabs because some accordion plugins set role="tab")
    const isFaqOrAccordion =
      tag === 'summary' ||
      cls.includes('accordion') ||
      cls.includes('faq') ||
      $el.closest('details, .elementor-accordion, .e-n-accordion, .uael-accordion, [class*="accordion"], [class*="faq"]').length > 0 ||
      (!isInNav &&
        !cls.includes('tab') &&
        $el.closest('[role="tablist"]').length === 0 &&
        $el.attr('aria-expanded') !== undefined);

    if (isFaqOrAccordion) {
      if (faqControls.length < 40) faqControls.push(displayLabel);
      return;
    }

    // 2) Tabs / Audience Selectors / Filters
    const hasTabContext =
      role === 'tab' ||
      $el.attr('aria-selected') !== undefined ||
      $el.attr('data-tab') !== undefined ||
      $el.attr('data-filter') !== undefined ||
      (!isStyledButton && (cls.includes('tab') || cls.includes('filter'))) ||
      $el.closest('[role="tablist"], [class*="filter"]').length > 0 ||
      (!isStyledButton && !isInNav && $el.attr('aria-controls') !== undefined);

    if (hasTabContext) {
      if (tabControls.length < 30) tabControls.push(displayLabel);
      return;
    }

    // 3) Navigation Actions
    if (isInNav) {
      if (navControls.length < 25) navControls.push(displayLabel);
      return;
    }

    // 4) Download / Resource Actions
    const isDownloadOrResource =
      $el.attr('download') !== undefined ||
      (resolvedHref && /\.(pdf|docx?|xlsx?|csv|zip|rar|tar|gz|pptx?)(\?|#|$)/i.test(resolvedHref)) ||
      (isStyledButton &&
        (/\b(download|whitepaper|whitepapers|brief|briefing|playbook|brochure|datasheet|ebook|e-book|case study|specification|specifications)\b/i.test(
          rawText
        ) ||
          /\b(download|whitepaper|briefing|playbook|brochure|datasheet)\b/i.test(resolvedHref || '')));

    if (isDownloadOrResource) {
      if (downloadControls.length < 25) downloadControls.push(displayLabel);
      return;
    }

    // 5) Conversion CTAs (form submits, consultation/booking/enquiry/solution-exploration CTAs)
    const isFormSubmit =
      (tag === 'input' && type === 'submit') ||
      (tag === 'button' && type === 'submit' && $el.closest('form').length > 0) ||
      (tag === 'button' && !type && $el.closest('form').length > 0);
    const hasConversionDestination =
      Boolean(resolvedHref) &&
      /\/(contact|schedule|book|demo|quote|consult|pricing|signup|sign-up|register|trial|partner|get-started|enquir|inquir|solutions)/i.test(
        resolvedHref
      );
    const hasConversionIntent =
      /\b(contact|schedule|book|demo|start|get-started|get started|sign-up|sign up|signup|register|buy|order|pricing|quote|trial|consult|review|request|deploy|launch|talk|call|explore|meet|partner|discuss|enquir|inquir|get in touch|speak)\b/i.test(
        `${rawText} ${resolvedHref || ''}`
      );
    const isConversionAction =
      isFormSubmit ||
      hasConversionDestination ||
      (isStyledButton && hasConversionIntent && !/^review full specifications$/i.test(rawText));

    if (isConversionAction) {
      if (conversionCtas.length < 30) conversionCtas.push(displayLabel);
      return;
    }

    // 6) Remaining links with resolved destinations -> Navigation Actions
    if (tag === 'a' && resolvedHref) {
      if (navControls.length < 25) navControls.push(displayLabel);
      return;
    }

    // 7) Other Interactive Controls
    if (otherControls.length < 25) {
      otherControls.push(displayLabel);
    }
  };

  effectiveRoot
    .find(
      'button, summary, [role="button"], [role="tab"], a.btn, a.button, a.elementor-button, a[class*="btn"], a[class*="cta"], input[type="submit"]'
    )
    .each((_, el) => classifyAndStoreControl(el));

  // 4. Main content links (deduplicated)
  const mainLinks = extractLinksFromScope($mainDoc, effectiveRoot, finalUrl, 35);

  const isJsRendered =
    fullBodyText.length < 150 &&
    (/id=["'](?:root|app|__next)["']/i.test(html) ||
      html.includes('__NEXT_DATA__') ||
      /enable javascript/i.test(html));

  // 5. Deterministic Classification: Strict Pricing, Technical Specs, Features, Benefits, Contacts
  const allMainLines = Array.from(
    new Set([...headings, ...paragraphs, ...listItems.map((l) => l.slice(2))])
  );

  // Only match actual monetary prices or explicit numeric rates (avoid generic "monthly plans" / "all plans")
  const pricingMentions = allMainLines
    .filter((line) =>
      /(?:(?:\$|€|£|₹)\s*\d[\d,.]*|\b\d[\d,.]*\s*(?:USD|EUR|GBP|INR|Rs\.?)\b|\b\d[\d,.]*\s*(?:\/mo|\/month|\/yr|\/year|per\s+month|per\s+year)\b)/i.test(
        line
      )
    )
    .slice(0, 20);

  const technicalSpecs = allMainLines
    .filter((line) =>
      /\b(cpu|vcpu|ram|memory|nvme|ssd|storage|bandwidth|gbps|mbps|tb|gb|uptime|sla|kvm|dedicated|silicon|hypervisor|snapshot|backup|ipv4|ipv6|latency|throughput|architecture|hardware)\b/i.test(
        line
      )
    )
    .slice(0, 25);

  const features = allMainLines
    .filter(
      (line) =>
        /\b(feature|service|product|cloud|vps|bare\s*metal|server|hosting|managed|security|firewall|ddos|api|dashboard|monitoring|automation|scaling)\b/i.test(
          line
        ) && !technicalSpecs.includes(line)
    )
    .slice(0, 25);

  const benefits = allMainLines
    .filter((line) =>
      /\b(benefit|advantage|zero\s+contention|faster|reliable|reliability|predictable|tailored|dedicated\s+compute|high\s+availability|cost|save|consistent|support|guarantee)\b/i.test(
        line
      )
    )
    .slice(0, 20);

  const contactSourceText = `${footerText} ${fullBodyText}`;
  const emails = Array.from(
    new Set([
      ...jsonLdContacts.emails,
      ...(contactSourceText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []),
    ])
  ).slice(0, 10);
  const phones = Array.from(
    new Set([
      ...jsonLdContacts.phones,
      ...(contactSourceText.match(/(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g) ||
        []),
    ])
  ).slice(0, 10);
  const addresses = Array.from(new Set([...jsonLdContacts.addresses, ...htmlAddresses])).slice(0, 5);
  const contactLinks = [...mainLinks, ...footerLinks]
    .filter((l) => /contact|support|sales|mailto:|tel:/i.test(`${l.label} ${l.url}`))
    .filter((l, idx, arr) => arr.findIndex((x) => x.url === l.url) === idx)
    .slice(0, 10);

  const truncationNotices = [];
  if (effectiveMainText.length > MAX_EXTRACTED_CHARS) {
    truncationNotices.push(
      `Raw body text fallback was trimmed from ${effectiveMainText.length.toLocaleString()} to ${MAX_EXTRACTED_CHARS.toLocaleString()} characters for response-size safety.`
    );
  }

  const sectionsPromptText = structuredSections
    .map((sec) => {
      const lines = [`[${sec.level}] ${sec.heading}`];
      if (sec.paragraphs.length) lines.push(...sec.paragraphs);
      if (sec.bullets.length) lines.push(...sec.bullets.map((b) => `- ${b}`));
      for (const tbl of sec.tables) {
        if (tbl.headers.length) lines.push(`Table: ${tbl.headers.join(' | ')}`);
        lines.push(...tbl.rows.map((r) => r.join(' | ')));
      }
      return lines.join('\n');
    })
    .join('\n\n');

  const extractedText = trimAtBoundary(
    [
      `URL: ${finalUrl}`,
      title ? `Title: ${title}` : '',
      metaDescription ? `Meta Description: ${metaDescription}` : '',
      sectionsPromptText ? `Main Content Sections:\n${sectionsPromptText}` : '',
      mainLinks.length
        ? `Main Content Links:\n${mainLinks.map((l) => `${l.label} (${l.url})`).join('\n')}`
        : '',
      !structuredSections.length && effectiveMainText ? `Page Text:\n${effectiveMainText}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    MAX_EXTRACTED_CHARS
  );

  return {
    url: finalUrl,
    title: title || finalUrl,
    metaDescription,
    isJsRendered,
    extractedText,
    structured: {
      url: finalUrl,
      htmlLang,
      title: title || '',
      metaDescription: metaDescription || '',
      ogTitle,
      ogDescription,
      canonicalUrl,
      headings,
      structuredSections,
      paragraphs,
      listItems,
      tables,
      conversionCtas,
      navControls,
      tabControls,
      faqControls,
      downloadControls,
      otherControls,
      links: mainLinks,
      navigationLinks,
      footerLinks,
      pricingMentions,
      technicalSpecs,
      features,
      benefits,
      emails,
      phones,
      addresses,
      contactLinks,
      truncationNotices,
      bodyText: trimAtBoundary(effectiveMainText, MAX_EXTRACTED_CHARS),
    },
  };
}

export async function fetchRawHtmlSecure(rawUrl, signal, options = {}) {
  const {
    maxBytes = 3 * 1024 * 1024,
    allowXml = false,
    allowJson = false,
    validateFn = validateAndResolveUrl,
    requestFn = requestPinnedUrl,
  } = options;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const startMs = Date.now();
    const { parsed, pinnedIp } = await validateFn(currentUrl);
    const res = await requestFn({ parsed, pinnedIp, signal, maxBytes });
    const responseTimeMs = Date.now() - startMs;

    if (res.redirectLocation) {
      if (hop === MAX_REDIRECTS) {
        throw new Error('Too many redirects while fetching the website.');
      }
      currentUrl = new URL(res.redirectLocation, parsed.href).href;
      continue;
    }

    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new Error(
        `Access denied (HTTP ${res.statusCode}): "${parsed.hostname}" requires login or blocks automated requests.`
      );
    }

    if (res.statusCode >= 400) {
      throw new Error(`Could not read "${parsed.hostname}" (HTTP ${res.statusCode}).`);
    }

    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    const isHtmlOrText =
      !contentType ||
      contentType.includes('text/html') ||
      contentType.includes('application/xhtml') ||
      contentType.includes('text/plain');
    const isXml =
      allowXml && (contentType.includes('application/xml') || contentType.includes('text/xml'));
    const isJson = allowJson && contentType.includes('application/json');

    if (!isHtmlOrText && !isXml && !isJson) {
      throw new Error(
        `Unsupported content type "${contentType.split(';')[0]}" for webpage analysis.`
      );
    }

    return {
      finalUrl: parsed.href,
      statusCode: res.statusCode,
      headers: res.headers,
      html: res.body,
      responseTimeMs,
      byteLength: Buffer.byteLength(res.body || '', 'utf8'),
    };
  }

  throw new Error('Too many redirects while fetching the website.');
}

export async function checkLinkStatusSecure(rawUrl, signal, options = {}) {
  const { validateFn = validateAndResolveUrl, requestFn = requestPinnedUrl } = options;
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const { parsed, pinnedIp } = await validateFn(currentUrl);
    let res = await requestFn({ parsed, pinnedIp, signal, method: 'HEAD', maxBytes: 64 * 1024 });
    if (res.statusCode === 405 || res.statusCode === 501) {
      res = await requestFn({ parsed, pinnedIp, signal, method: 'GET', maxBytes: 128 * 1024 });
    }
    if (res.redirectLocation) {
      if (hop === MAX_REDIRECTS) {
        return { url: rawUrl, ok: false, statusCode: 0, error: 'Too many redirects' };
      }
      currentUrl = new URL(res.redirectLocation, parsed.href).href;
      continue;
    }
    return {
      url: rawUrl,
      finalUrl: parsed.href,
      ok: res.statusCode >= 200 && res.statusCode < 400,
      statusCode: res.statusCode,
    };
  }
  return { url: rawUrl, ok: false, statusCode: 0, error: 'Too many redirects' };
}

export async function fetchAndAnalyzeUrl(rawUrl, signal, options = {}) {
  const { validateFn = validateAndResolveUrl, requestFn = requestPinnedUrl } = options;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const { parsed, pinnedIp } = await validateFn(currentUrl);
    const res = await requestFn({ parsed, pinnedIp, signal });

    if (res.redirectLocation) {
      if (hop === MAX_REDIRECTS) {
        throw new Error('Too many redirects while fetching the website.');
      }
      currentUrl = new URL(res.redirectLocation, parsed.href).href;
      continue;
    }

    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new Error(
        `Access denied (HTTP ${res.statusCode}): "${parsed.hostname}" requires login or blocks automated requests.`
      );
    }

    if (res.statusCode >= 400) {
      throw new Error(`Could not read "${parsed.hostname}" (HTTP ${res.statusCode}).`);
    }

    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/html') &&
      !contentType.includes('application/xhtml') &&
      !contentType.includes('text/plain')
    ) {
      throw new Error(
        `Unsupported content type "${contentType.split(';')[0]}" for webpage analysis.`
      );
    }

    const extracted = extractContentFromHtml(res.body, parsed.href);
    if (extracted.isJsRendered) {
      return {
        ...extracted,
        warning:
          'This website appears to be JavaScript-rendered (SPA), so static HTML extraction returned minimal text. Full headless browser rendering is not enabled yet.',
      };
    }

    return extracted;
  }

  throw new Error('Failed to fetch website.');
}

export function extractUrlsFromMessage(text = '') {
  const withoutCodeBlocks = String(text || '').replace(/```[\s\S]*?```/g, ' ');
  const matches = withoutCodeBlocks.match(/https?:\/\/[^\s<>"'`)\]]+/gi) || [];
  const unique = [];
  const seen = new Set();

  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;!?]+$/, '');
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      unique.push(cleaned);
    }
    if (unique.length >= 3) break;
  }
  return unique;
}

/**
 * Generate a structured local website analysis report from extracted HTML facts
 * when AI quota is temporarily exhausted (no external APIs or invented content).
 */
export function buildLocalWebsiteFallbackReport(urlResults = []) {
  const parts = [
    '> **Notice:** AI analysis is temporarily unavailable. Showing locally generated website analysis.',
  ];

  for (const res of urlResults) {
    if (res.error) {
      parts.push(`## Website Access Error: ${res.url}\n- ${res.error}`);
      continue;
    }

    const s = res.structured || {};
    const h1 = (s.headings || []).find((h) => h.startsWith('H1:'));
    const missing = [];

    if (!s.metaDescription) missing.push('Meta description');
    if (!s.headings?.length) missing.push('Headings (H1–H4)');
    if (!s.paragraphs?.length) missing.push('Paragraph content');
    if (!s.listItems?.length) missing.push('Lists / bullet points');
    if (!s.technicalSpecs?.length && !s.tables?.length) missing.push('Technical specifications');
    if (!s.pricingMentions?.length) missing.push('Pricing information');
    if (!s.emails?.length && !s.phones?.length && !s.contactLinks?.length) {
      missing.push('Contact information');
    }
    if (
      !s.conversionCtas?.length &&
      !s.navControls?.length &&
      !s.tabControls?.length &&
      !s.faqControls?.length &&
      !s.downloadControls?.length &&
      !s.otherControls?.length
    ) {
      missing.push('Interactive controls / CTAs');
    }

    const lines = [];
    lines.push(`## Website Analysis: ${s.title || res.url}`);
    lines.push(`- **Website URL:** ${res.url}`);
    lines.push(`- **Page Title:** ${s.title || 'Not present in page HTML'}`);
    lines.push(
      `- **Meta Description:** ${
        s.metaDescription ||
        (s.ogDescription
          ? `Not present in <meta name="description"> (OpenGraph description: ${s.ogDescription})`
          : 'Not present in page HTML')
      }`
    );
    if (s.canonicalUrl) lines.push(`- **Canonical URL:** ${s.canonicalUrl}`);
    if (s.htmlLang) lines.push(`- **Language:** ${s.htmlLang}`);
    if (res.warning) {
      lines.push(`- **Extraction Warning:** ${res.warning}`);
    }

    lines.push('');
    lines.push('### Main Topic & Local Observation');
    lines.push(
      `*(Locally generated observation from extracted metadata)* This page is titled **"${
        s.title || res.url
      }"**${h1 ? ` with primary heading **"${h1.replace(/^H1:\s*/, '')}"**` : ''}${
        s.metaDescription ? ` and focuses on: ${s.metaDescription}` : '.'
      }`
    );

    lines.push('');
    lines.push('### Heading Hierarchy & Main Content Sections (H1–H6)');
    if (s.structuredSections?.length) {
      for (const sec of s.structuredSections) {
        const prefix =
          sec.level === 'H1'
            ? '####'
            : sec.level === 'H2'
              ? '#####'
              : '######';
        lines.push(`${prefix} [${sec.level}] ${sec.heading}`);
        for (const p of sec.paragraphs) lines.push(p);
        for (const b of sec.bullets) lines.push(`- ${b}`);
        for (const tbl of sec.tables) {
          if (tbl.headers.length) {
            lines.push(`| ${tbl.headers.join(' | ')} |`);
            lines.push(`| ${tbl.headers.map(() => '---').join(' | ')} |`);
          }
          for (const row of tbl.rows) {
            lines.push(`| ${row.join(' | ')} |`);
          }
        }
        lines.push('');
      }
    } else if (s.headings?.length) {
      lines.push(...s.headings.map((h) => `- ${h}`));
    } else {
      lines.push('- No structured headings were found in main content.');
    }

    lines.push('### Product / Service Features');
    if (s.features?.length) {
      lines.push(...s.features.map((f) => `- ${f}`));
    } else {
      lines.push('- Not found in extracted page content.');
    }

    lines.push('');
    lines.push('### Benefits');
    if (s.benefits?.length) {
      lines.push(...s.benefits.map((b) => `- ${b}`));
    } else {
      lines.push('- Not found in extracted page content.');
    }

    lines.push('');
    lines.push('### Technical Specifications');
    if (s.technicalSpecs?.length) {
      lines.push(...s.technicalSpecs.map((t) => `- ${t}`));
    } else {
      lines.push('- Not found in extracted page content.');
    }

    lines.push('');
    lines.push('### Pricing Information');
    if (s.pricingMentions?.length) {
      lines.push(...s.pricingMentions.map((p) => `- ${p}`));
    } else {
      lines.push('- Not found in extracted page content.');
    }

    lines.push('');
    lines.push('### Contact Information');
    if (s.emails?.length || s.phones?.length || s.addresses?.length || s.contactLinks?.length) {
      if (s.emails?.length) lines.push(`- **Emails:** ${s.emails.join(', ')}`);
      if (s.phones?.length) lines.push(`- **Phones:** ${s.phones.join(', ')}`);
      if (s.addresses?.length) lines.push(`- **Addresses:** ${s.addresses.join(' | ')}`);
      for (const cl of s.contactLinks || []) {
        lines.push(`- [${cl.label}](${cl.url})`);
      }
    } else {
      lines.push('- Not found in extracted page content.');
    }

    lines.push('');
    lines.push('### Conversion CTAs');
    if (s.conversionCtas?.length) {
      lines.push(...s.conversionCtas.map((b) => `- ${b}`));
    } else {
      lines.push('- No explicit conversion CTA links or form submit buttons detected.');
    }

    lines.push('');
    lines.push('### Navigation Actions');
    if (s.navControls?.length) {
      lines.push(...s.navControls.map((b) => `- ${b}`));
    } else {
      lines.push('- None detected in main content.');
    }

    lines.push('');
    lines.push('### Tabs / Audience Selectors / Filters');
    if (s.tabControls?.length) {
      lines.push(...s.tabControls.map((b) => `- ${b}`));
    } else {
      lines.push('- None detected.');
    }

    lines.push('');
    lines.push('### FAQ / Accordion Controls');
    if (s.faqControls?.length) {
      lines.push(...s.faqControls.map((b) => `- ${b}`));
    } else {
      lines.push('- None detected.');
    }

    lines.push('');
    lines.push('### Download / Resource Actions');
    if (s.downloadControls?.length) {
      lines.push(...s.downloadControls.map((b) => `- ${b}`));
    } else {
      lines.push('- None detected.');
    }

    lines.push('');
    lines.push('### Other Interactive Controls');
    if (s.otherControls?.length) {
      lines.push(...s.otherControls.map((b) => `- ${b}`));
    } else {
      lines.push('- None detected.');
    }

    lines.push('');
    lines.push('### Main Content Links');
    if (s.links?.length) {
      lines.push(...s.links.map((l) => `- [${l.label}](${l.url})`));
    } else {
      lines.push('- No main content links extracted.');
    }

    if (s.navigationLinks?.length || s.footerLinks?.length) {
      lines.push('');
      lines.push('### Header Navigation & Footer Links');
      if (s.navigationLinks?.length) {
        lines.push(
          `- **Navigation:** ${s.navigationLinks
            .slice(0, 12)
            .map((l) => `[${l.label}](${l.url})`)
            .join(' • ')}`
        );
      }
      if (s.footerLinks?.length) {
        lines.push(
          `- **Footer:** ${s.footerLinks
            .slice(0, 12)
            .map((l) => `[${l.label}](${l.url})`)
            .join(' • ')}`
        );
      }
    }

    if (!s.structuredSections?.length) {
      lines.push('');
      lines.push('### Complete Extracted Main Content');
      lines.push(s.bodyText || res.extractedText || 'No readable text extracted.');
    }

    lines.push('');
    lines.push('### Missing, Truncated, or Unavailable Information');
    if (s.truncationNotices?.length) {
      lines.push(...s.truncationNotices.map((n) => `- **Truncation Notice:** ${n}`));
    }
    if (missing.length) {
      lines.push(...missing.map((m) => `- ${m} was not present in the extracted HTML.`));
    } else if (!s.truncationNotices?.length) {
      lines.push('- All primary content sections were extracted without truncation.');
    }

    parts.push(lines.join('\n'));
  }

  return parts.join('\n\n---\n\n');
}
