import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Clock,
  ExternalLink,
  Loader2,
  Search,
  Tag,
  Trash2,
  TrendingDown,
  X,
} from 'lucide-react';
import { api } from '../services/api.js';

const RETAILER_FILTERS = [
  'All Retailers',
  'Flipkart',
  'Amazon India',
  'Croma',
  'Reliance Digital',
  'Myntra',
  'Tata CLiQ',
];

function safeExternalHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function formatStatusLabel(status) {
  const map = {
    price_found: 'Verified',
    price_unavailable: 'Unavailable',
    access_blocked: 'Blocked / Restricted',
    invalid_url: 'Invalid URL',
    product_mismatch: 'Mismatch',
    timed_out: 'Timed Out',
    error: 'Error',
  };
  return map[status] || status || 'Checked';
}

function formatCurrencyPrice(currency, price) {
  if (price === null || price === undefined || Number.isNaN(Number(price))) return '—';
  const num = Number(price);
  if (!currency || currency === 'INR' || currency === '₹') {
    return `₹${num.toLocaleString('en-IN')}`;
  }
  return `${currency} ${num.toLocaleString()}`;
}

function PriceHistoryChart({ points = [], currency = 'INR' }) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const values = points.map((p) => Number(p.price)).filter((n) => Number.isFinite(n));
  if (values.length === 0) return null;

  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = maxVal - minVal || 1;
  const width = 420;
  const height = 84;
  const padX = 12;
  const padY = 12;

  const coords = points.map((p, i) => {
    const x =
      points.length === 1
        ? width / 2
        : padX + (i / (points.length - 1)) * (width - padX * 2);
    const y =
      height - padY - ((Number(p.price) - minVal) / span) * (height - padY * 2);
    return { x, y, price: Number(p.price), retailer: p.retailer };
  });

  const polyline = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPoints = `${coords[0].x.toFixed(1)},${height} ${polyline} ${coords[
    coords.length - 1
  ].x.toFixed(1)},${height}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="price-comp-chart-svg"
      aria-label="Price history trend chart"
    >
      <defs>
        <linearGradient id="priceCompAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="rgba(139, 92, 246, 0.28)" />
          <stop offset="100%" stopColor="rgba(139, 92, 246, 0.0)" />
        </linearGradient>
      </defs>
      {coords.length >= 2 && <polygon fill="url(#priceCompAreaGrad)" points={areaPoints} />}
      <polyline
        fill="none"
        stroke="var(--accent-primary)"
        strokeWidth="2.2"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={polyline}
      />
      {coords.map((c, idx) => (
        <circle key={idx} cx={c.x} cy={c.y} r="3.5" fill="var(--accent-primary)">
          <title>{`${c.retailer}: ${formatCurrencyPrice(currency, c.price)}`}</title>
        </circle>
      ))}
    </svg>
  );
}

export default function ProductComparisonPage() {
  const [query, setQuery] = useState('');
  const [retailerFilter, setRetailerFilter] = useState('All Retailers');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [comparison, setComparison] = useState(null);
  const [historyWindow, setHistoryWindow] = useState('30d');
  const [targetPrice, setTargetPrice] = useState('');
  const [trackingBusy, setTrackingBusy] = useState(false);
  const [trackMessage, setTrackMessage] = useState('');
  const [trackedItems, setTrackedItems] = useState([]);
  const [checkingTrackedId, setCheckingTrackedId] = useState(null);

  const loadTracked = async () => {
    try {
      const res = await api.tools.listTrackedProducts();
      setTrackedItems(Array.isArray(res?.items) ? res.items : []);
    } catch {
      // ignore if guest/uninitialized
    }
  };

  useEffect(() => {
    loadTracked();
  }, []);

  const runComparison = async (nextQuery, { trackedId = null } = {}) => {
    const q = String(nextQuery || '').trim();
    if (!q || loading) return;
    const tokens = q.split(/[\n,\s]+/).map((s) => s.trim()).filter(Boolean);
    const hasDangerousScheme = tokens.some((t) => /^(?:javascript|data|vbscript):/i.test(t));
    const hasInvalidScheme = tokens.some(
      (t) =>
        /^(?:javascript|data|vbscript|file|ftp|mailto|tel|about|blob):/i.test(t) ||
        (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !/^https?:\/\//i.test(t))
    );
    const hasValidHttpUrl = tokens.some((t) => /^https?:\/\//i.test(t) || /^www\./i.test(t));
    if (hasDangerousScheme || (hasInvalidScheme && !hasValidHttpUrl)) {
      setQuery(q);
      setComparison(null);
      setError('Only http:// and https:// product URLs are supported.');
      return;
    }
    setQuery(q);
    setLoading(true);
    setCheckingTrackedId(trackedId);
    setError('');
    setTrackMessage('');
    setComparison(null);
    setRetailerFilter('All Retailers');
    try {
      const res = await api.tools.compareProducts({
        query: q,
        includeAi: false,
        ...(trackedId ? { trackedId } : {}),
      });
      setComparison(res.comparison);
      await loadTracked();
    } catch (err) {
      setError(err.message || 'Product comparison failed.');
    } finally {
      setLoading(false);
      setCheckingTrackedId(null);
    }
  };

  const handleSearch = async (e) => {
    e.preventDefault();
    await runComparison(query);
  };

  const handleTrackProduct = async () => {
    if (!comparison?.productKey || !comparison?.product?.title || trackingBusy) return;
    const lowestOffer =
      comparison.offers?.find((o) => o.isLowestVerified) ||
      comparison.offers?.find((o) => o.currentPrice !== null) ||
      comparison.offers?.[0];
    setTrackingBusy(true);
    setTrackMessage('');
    try {
      await api.tools.trackProduct({
        productKey: comparison.productKey,
        productTitle: comparison.product.title,
        brand: comparison.product.brand,
        model: comparison.product.model,
        variant: comparison.product.variant,
        image: comparison.product.image,
        productUrl: lowestOffer?.url || null,
        currentPrice: lowestOffer?.currentPrice ?? null,
        currency: lowestOffer?.currency || comparison.priceHistory?.currency || 'INR',
        targetPrice: targetPrice ? Number(targetPrice) : null,
        retailer: lowestOffer?.retailerName || lowestOffer?.retailer || null,
      });
      setTrackMessage('Added to Price Alerts & Watchlist.');
      await loadTracked();
    } catch (err) {
      setTrackMessage(err.message || 'Could not track product.');
    } finally {
      setTrackingBusy(false);
    }
  };

  const handleUntrack = async (id) => {
    try {
      await api.tools.untrackProduct(id);
      setTrackedItems((prev) => prev.filter((item) => item.id !== id));
    } catch {
      // ignore
    }
  };

  const kpiStats = useMemo(() => {
    if (!comparison) {
      return {
        bestPrice: '—',
        highestPrice: '—',
        savings: '—',
        savingsPct: null,
        availableCount: 0,
        totalStores: 0,
        blockedCount: 0,
        currency: 'INR',
      };
    }
    const offers = comparison.offers || [];
    const pricedOffers = offers.filter((o) => Number.isFinite(Number(o.currentPrice)) && Number(o.currentPrice) > 0);
    const currencySet = new Set(
      pricedOffers.map((o) => String(o.currency || '').trim().toUpperCase()).filter(Boolean)
    );
    const hasMissingCurrency = pricedOffers.some((o) => !String(o.currency || '').trim());
    const mixedCurrency =
      comparison.offersCurrencyUniform === false ||
      (pricedOffers.length > 1 && (hasMissingCurrency || currencySet.size > 1));
    const priced = mixedCurrency ? [] : pricedOffers.map((o) => Number(o.currentPrice));
    const currency =
      offers.find((o) => o.currency)?.currency || comparison.priceHistory?.currency || 'INR';
    const min = priced.length > 0 ? Math.min(...priced) : null;
    const max = priced.length > 0 ? Math.max(...priced) : null;
    const savingsVal = min !== null && max !== null && max > min ? max - min : 0;
    const savingsPct = max && savingsVal > 0 ? Math.round((savingsVal / max) * 1000) / 10 : null;

    const retailerStatuses =
      comparison.sourceGroups?.retailers || comparison.retailerStatuses || [];
    const blockedCount = retailerStatuses.filter((r) => r.status !== 'price_found').length;
    const availableCount = offers.length;
    const totalStores = Math.max(availableCount, availableCount + blockedCount);

    return {
      bestPrice: mixedCurrency ? 'N/A' : min !== null ? formatCurrencyPrice(currency, min) : '—',
      highestPrice: mixedCurrency ? 'N/A' : max !== null ? formatCurrencyPrice(currency, max) : '—',
      savings: mixedCurrency ? 'N/A' : savingsVal > 0 ? formatCurrencyPrice(currency, savingsVal) : formatCurrencyPrice(currency, 0),
      savingsPct: mixedCurrency ? null : savingsPct,
      availableCount,
      totalStores,
      blockedCount,
      currency,
      mixedCurrency,
    };
  }, [comparison]);

  const filteredOffers = useMemo(() => {
    const offers = comparison?.offers || [];
    if (retailerFilter === 'All Retailers') return offers;
    const needle = retailerFilter.toLowerCase().replace(' india', '');
    return offers.filter((o) =>
      String(o.retailerName || o.retailer || '')
        .toLowerCase()
        .includes(needle)
    );
  }, [comparison, retailerFilter]);

  const relatedCards = useMemo(() => {
    if (!comparison) return [];
    const sp = comparison.similarProducts;
    const tagged = [];
    if (Array.isArray(sp)) {
      for (const item of sp) tagged.push({ ...item, matchLabel: 'Similar' });
    } else if (sp && typeof sp === 'object') {
      for (const item of sp.sameBrand || []) tagged.push({ ...item, matchLabel: 'Same Brand' });
      for (const item of sp.sameCategory || []) tagged.push({ ...item, matchLabel: 'Same Category' });
      for (const item of sp.otherBrands || []) tagged.push({ ...item, matchLabel: 'Alternative' });
    }
    if (Array.isArray(comparison.moreCategoryProducts)) {
      for (const item of comparison.moreCategoryProducts) {
        tagged.push({ ...item, matchLabel: 'Same Category' });
      }
    }
    const seen = new Set();
    const unique = [];
    for (const item of tagged) {
      if (!item?.url || seen.has(item.url)) continue;
      seen.add(item.url);
      unique.push(item);
    }
    return unique.slice(0, 6);
  }, [comparison]);

  return (
    <div className="page-scroll">
      <div className="price-comp-shell">
        {/* Page Header */}
        <header style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="feature-icon-badge"
            style={{ background: 'linear-gradient(135deg, #6366F1, #8B5CF6)' }}
          >
            <Tag size={19} color="#FFFFFF" />
          </div>
          <div>
            <h1 className="card-title" style={{ fontSize: 19, marginBottom: 2 }}>
              Product Price Comparison
            </h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
              Search by product name, brand, or direct product URL. Only verified data from
              accessible pages is displayed; unavailable or blocked sources are clearly reported.
            </p>
          </div>
        </header>

        {/* Two-Column Main Grid */}
        <div className="price-comp-grid">
          {/* LEFT COLUMN */}
          <div className="price-comp-left">
            {/* Search Box + Retailer Filter Pills */}
            <form className="card price-comp-card" onSubmit={handleSearch}>
              <label className="form-label" htmlFor="product-query">
                Product Name, Brand, or Product URL(s)
              </label>
              <div className="price-comp-search-row">
                <div className="price-comp-input-wrap">
                  <Search size={15} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                  <input
                    id="product-query"
                    type="text"
                    className="price-comp-search-input"
                    placeholder="e.g., Sony WH-1000XM5, iPhone 16, or paste retailer URLs separated by space or comma"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    required
                  />
                  {query && (
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ padding: 2 }}
                      onClick={() => setQuery('')}
                      aria-label="Clear search"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
                <button type="submit" className="btn-primary" disabled={loading || !query.trim()}>
                  {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
                  <span>{loading ? 'Checking...' : 'Compare Prices'}</span>
                </button>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                e.g., Sony WH-1000XM5, iPhone 16, or paste retailer URLs separated by space or comma
              </div>

              <div className="price-comp-filter-pills">
                {RETAILER_FILTERS.map((rf) => (
                  <button
                    key={rf}
                    type="button"
                    className={`img-studio-preset-pill ${retailerFilter === rf ? 'active' : ''}`}
                    onClick={() => setRetailerFilter(rf)}
                  >
                    {rf}
                  </button>
                ))}
              </div>
            </form>

            {error && (
              <div className="alert alert-error">
                <AlertCircle size={15} />
                <span>{error}</span>
              </div>
            )}

            {/* Product Overview Card */}
            {comparison ? (
              <section className="card price-comp-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 700, textTransform: 'uppercase', color: 'var(--text-muted)', letterSpacing: '0.04em' }}>
                    {comparison.product?.brand || 'Verified Product'}
                  </span>
                  {kpiStats.availableCount > 0 && (
                    <span className="price-comp-green-pill">Lowest Price Found</span>
                  )}
                </div>

                <h2 style={{ fontSize: 16.5, fontWeight: 700, margin: 0, lineHeight: 1.35 }}>
                  {comparison.product?.title || comparison.query}
                </h2>

                <div className="price-comp-product-body">
                  {safeExternalHttpUrl(comparison.product?.image) ? (
                    <div className="price-comp-product-img-box">
                      <img
                        src={safeExternalHttpUrl(comparison.product.image)}
                        alt={comparison.product.title || 'Product'}
                      />
                    </div>
                  ) : (
                    <div className="price-comp-product-img-box">
                      <Tag size={28} color="var(--text-muted)" />
                    </div>
                  )}

                  <div className="price-comp-product-meta">
                    {comparison.product?.category && (
                      <div>
                        Category: <strong>{comparison.product.category}</strong>
                      </div>
                    )}
                    <div>
                      Model: <strong>{comparison.product?.model || comparison.product?.sku || 'Not verified'}</strong>
                    </div>
                    {comparison.product?.gtin && (
                      <div>
                        GTIN: <strong>{comparison.product.gtin}</strong>
                      </div>
                    )}
                    {comparison.product?.variant && (
                      <div>
                        Variant: <strong>{comparison.product.variant}</strong>
                      </div>
                    )}
                    {comparison.product?.specs && (
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        {comparison.product.specs.colour && (
                          <span className="feature-pill" style={{ fontSize: 11 }}>
                            Colour: {comparison.product.specs.colour}
                          </span>
                        )}
                        {comparison.product.specs.capacity && (
                          <span className="feature-pill" style={{ fontSize: 11 }}>
                            Capacity: {comparison.product.specs.capacity}
                          </span>
                        )}
                        {comparison.product.specs.size && (
                          <span className="feature-pill" style={{ fontSize: 11 }}>
                            Size: {comparison.product.specs.size}
                          </span>
                        )}
                        {comparison.product.specs.ram && (
                          <span className="feature-pill" style={{ fontSize: 11 }}>
                            RAM: {comparison.product.specs.ram}
                          </span>
                        )}
                        {comparison.product.specs.storage && (
                          <span className="feature-pill" style={{ fontSize: 11 }}>
                            Storage: {comparison.product.specs.storage}
                          </span>
                        )}
                      </div>
                    )}
                    {comparison.product?.launchDate && (
                      <div>
                        Launch Date: <strong>{comparison.product.launchDate}</strong>
                      </div>
                    )}
                    {safeExternalHttpUrl(comparison.product?.officialWebsite) && (
                      <div>
                        Official:{' '}
                        <a
                          href={safeExternalHttpUrl(comparison.product.officialWebsite)}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{ color: 'var(--accent-primary)' }}
                        >
                          Manufacturer Site <ExternalLink size={11} />
                        </a>
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--text-muted)', fontSize: 11.5 }}>
                      <Clock size={12} />
                      <span>Last Checked: {new Date(comparison.lastCheckedAt).toLocaleString()}</span>
                    </div>
                  </div>
                </div>

                {/* Track Price Alerts & Threshold */}
                <div className="price-comp-track-bar">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={handleTrackProduct}
                    disabled={trackingBusy}
                  >
                    <Bell size={14} color="var(--accent-primary)" />
                    <span>{trackingBusy ? 'Saving...' : 'Track Price Alerts'}</span>
                  </button>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      Alert threshold:
                    </span>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      className="form-input"
                      style={{ width: 110, padding: '5px 8px', fontSize: 12 }}
                      placeholder="e.g. 1200"
                      value={targetPrice}
                      onChange={(e) => setTargetPrice(e.target.value)}
                    />
                  </div>
                </div>
                {trackMessage && (
                  <div style={{ fontSize: 12, color: '#16A34A', fontWeight: 500 }}>
                    {trackMessage}
                  </div>
                )}
              </section>
            ) : (
              <section className="card price-comp-card" style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                  Product Details &amp; Price Alerts
                </div>
                <div>
                  Enter any product name (e.g. <em>iQOO Z11x 5G 8GB 256GB</em>) or paste direct
                  product URLs above to verify live prices across retailers.
                </div>
              </section>
            )}

            {/* Similar Products Card */}
            {relatedCards.length > 0 && (
              <section className="card price-comp-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div style={{ fontSize: 14, fontWeight: 700 }}>Similar Products &amp; Alternatives</div>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Not exact matches</span>
                </div>
                <div className="price-comp-similar-grid">
                  {relatedCards.map((item) => (
                    <div
                      key={item.url}
                      className="price-comp-similar-item"
                      onClick={() => runComparison(item.url)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') runComparison(item.url);
                      }}
                    >
                      {safeExternalHttpUrl(item.image) && (
                        <img src={safeExternalHttpUrl(item.image)} alt={item.title} />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div className="price-comp-similar-title">{item.title}</div>
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-primary)', marginTop: 2 }}>
                          {formatCurrencyPrice(item.currency, item.currentPrice)}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <span>{item.retailer}</span>
                          {item.matchLabel && (
                            <span style={{ color: 'var(--accent-primary)', fontWeight: 600 }}>
                              • {item.matchLabel}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* RIGHT COLUMN */}
          <div className="price-comp-right">
            {/* 4 KPI Summary Cards */}
            <div className="price-comp-kpi-grid">
              <div className="card price-comp-kpi-card">
                <span className="price-comp-kpi-label">Best Price Found</span>
                <strong className="price-comp-kpi-val" style={{ color: '#16A34A' }}>
                  {kpiStats.bestPrice}
                </strong>
                <span className="price-comp-green-pill">Lowest Price</span>
              </div>

              <div className="card price-comp-kpi-card">
                <span className="price-comp-kpi-label">Highest Price</span>
                <strong className="price-comp-kpi-val">{kpiStats.highestPrice}</strong>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  Market variation
                </span>
              </div>

              <div className="card price-comp-kpi-card">
                <span className="price-comp-kpi-label">Potential Savings</span>
                <strong className="price-comp-kpi-val" style={{ color: '#16A34A' }}>
                  {kpiStats.savings}
                </strong>
                {kpiStats.savingsPct ? (
                  <span className="price-comp-green-pill">{kpiStats.savingsPct}% Off</span>
                ) : (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Compare offers
                  </span>
                )}
              </div>

              <div className="card price-comp-kpi-card">
                <span className="price-comp-kpi-label">Retailer Availability</span>
                <strong className="price-comp-kpi-val">
                  {comparison ? `${kpiStats.availableCount} / ${kpiStats.totalStores} Stores` : '—'}
                </strong>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {comparison
                    ? `${kpiStats.availableCount} Available • ${kpiStats.blockedCount} Unavailable`
                    : 'Ready to scan'}
                </span>
              </div>
            </div>

            {/* Retailer Price Comparison Card */}
            <section className="card price-comp-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h2 style={{ fontSize: 15, fontWeight: 700, margin: 0 }}>
                  {loading
                    ? 'Retailer Price Comparison (Checking…)'
                    : !comparison
                      ? 'Retailer Price Comparison'
                      : retailerFilter !== 'All Retailers' && filteredOffers.length !== kpiStats.availableCount
                        ? `Retailer Price Comparison (${filteredOffers.length} of ${kpiStats.availableCount} ${kpiStats.availableCount === 1 ? 'Store' : 'Stores'} Verified)`
                        : `Retailer Price Comparison (${kpiStats.availableCount} ${kpiStats.availableCount === 1 ? 'Store' : 'Stores'} Verified)`}
                </h2>
              </div>

              {loading ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 20, color: 'var(--text-secondary)' }}>
                  <Loader2 size={16} className="spin" />
                  <span>Checking accessible retailers and verifying product prices...</span>
                </div>
              ) : !comparison ? (
                <div style={{ padding: '18px 0', fontSize: 13, color: 'var(--text-secondary)' }}>
                  Search for a product name or paste product URLs on the left to compare verified
                  prices across stores.
                </div>
              ) : filteredOffers.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  {comparison.exactVariantNotFound
                    ? 'No exact match found for the requested product variant (RAM, storage, or colour) across accessible retailers.'
                    : retailerFilter !== 'All Retailers'
                    ? `No verified offers matched "${retailerFilter}". Select "All Retailers" to view all stores.`
                    : 'No verified offers found from accessible sources for this query. Try pasting a direct product URL.'}
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 10 }}>
                  {filteredOffers.map((offer, idx) => {
                    const storeHref = safeExternalHttpUrl(offer.url);
                    const storeName = offer.retailerName || offer.retailer || 'Retailer';
                    let storeDomain = offer.retailer || '';
                    if (storeHref) {
                      try {
                        storeDomain = new URL(storeHref).hostname.replace(/^www\./, '');
                      } catch {
                        // keep offer.retailer
                      }
                    }
                    const logoUrl = storeDomain
                      ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(storeDomain)}&sz=64`
                      : '';
                    return (
                      <div
                        key={`${offer.url}-${idx}`}
                        className={`price-comp-offer-row ${offer.isLowestVerified ? 'best' : ''}`}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 }}>
                          <div className="price-comp-store-badge" style={{ background: '#FFFFFF', padding: 4 }}>
                            {logoUrl ? (
                              <img
                                src={logoUrl}
                                alt={`${storeName} logo`}
                                style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 4 }}
                                onError={(e) => {
                                  e.currentTarget.style.display = 'none';
                                  if (e.currentTarget.nextSibling) {
                                    e.currentTarget.nextSibling.style.display = 'inline';
                                  }
                                }}
                              />
                            ) : null}
                            <span style={{ display: logoUrl ? 'none' : 'inline' }}>
                              {storeName.slice(0, 2).toUpperCase()}
                            </span>
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: 13.5 }}>{storeName}</strong>
                              {offer.isLowestVerified && (
                                <span className="price-comp-green-pill">Verified Best Price</span>
                              )}
                            </div>
                            <div className="price-comp-offer-sub">
                              {offer.title || comparison.product?.title}
                              {offer.availability ? ` • ${offer.availability}` : ''}
                              {offer.deliveryCharge ? ` • Delivery: ${offer.deliveryCharge}` : ''}
                              {offer.discountPercent ? ` • ${offer.discountPercent}% off` : ''}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                              Last verified:{' '}
                              {offer.lastCheckedAt
                                ? new Date(offer.lastCheckedAt).toLocaleString()
                                : new Date(comparison.lastCheckedAt).toLocaleString()}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
                          <div style={{ textAlign: 'right' }}>
                            <div style={{ fontSize: 16, fontWeight: 700, color: offer.isLowestVerified ? '#16A34A' : 'var(--text-primary)' }}>
                              {formatCurrencyPrice(offer.currency, offer.currentPrice)}
                            </div>
                            {offer.originalPrice && offer.originalPrice > offer.currentPrice && (
                              <div style={{ fontSize: 11, color: 'var(--text-muted)', textDecoration: 'line-through' }}>
                                {formatCurrencyPrice(offer.currency, offer.originalPrice)}
                              </div>
                            )}
                          </div>
                          {storeHref && (
                            <a
                              href={storeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={offer.isLowestVerified ? 'btn-primary' : 'btn-secondary'}
                              style={{ padding: '7px 14px', fontSize: 12.5, textDecoration: 'none' }}
                            >
                              <span>{offer.isLowestVerified ? 'Buy Now' : 'View on Store'}</span>
                              <ExternalLink size={12} />
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Price History & Trend Tracker + Crawler Status */}
            {comparison && (
              <section className="card price-comp-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14.5, fontWeight: 700 }}>
                    <TrendingDown size={16} color="var(--accent-primary)" />
                    <span>Price History &amp; Trend Tracker</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {[
                      { id: '7d', label: 'Last 7 days' },
                      { id: '30d', label: 'Last 30 days' },
                      { id: '90d', label: 'Last 90 days' },
                      { id: 'all', label: 'All History' },
                    ].map((w) => (
                      <button
                        key={w.id}
                        type="button"
                        className={`img-studio-preset-pill ${historyWindow === w.id ? 'active' : ''}`}
                        onClick={() => setHistoryWindow(w.id)}
                      >
                        {w.label}
                      </button>
                    ))}
                  </div>
                </div>

                {(() => {
                  const ph = comparison.priceHistory;
                  if (!ph) {
                    return (
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        Tracking starts from the first verified price observation.
                      </div>
                    );
                  }
                  const curCode = ph.currency || kpiStats.currency;
                  const winStats = ph.windows?.[historyWindow] || null;
                  const hasHistory = Boolean(ph.hasHistory ?? ph.historyAvailable);
                  const cur = winStats ? winStats.currentPrice : ph.currentPrice;
                  const low = winStats ? winStats.lowestPrice : ph.lowestPrice;
                  const high = winStats ? winStats.highestPrice : ph.highestPrice;
                  const firstVal = winStats?.firstPrice ?? ph.firstPrice ?? ph.currentPrice;
                  const changePct = winStats ? winStats.dropPercent : ph.overallChangePercent;
                  const changeAmt = winStats
                    ? typeof winStats.changeAmount === 'number'
                      ? winStats.changeAmount
                      : null
                    : ph.overallChangeAmount;
                  const isIncomparable =
                    (winStats && winStats.comparable === false) ||
                    (!winStats && ph.priceTrend === 'unavailable');
                  const chartPoints = winStats?.points || ph.points || [];
                  const pointRetailers = new Set(
                    chartPoints
                      .map((p) => String(p?.retailer || '').trim().toLowerCase())
                      .filter(Boolean)
                  );
                  const pointCurrencies = new Set(
                    chartPoints
                      .map((p) => String(p?.currency || '').trim().toUpperCase())
                      .filter(Boolean)
                  );
                  const hasMissingCurrency = chartPoints.some(
                    (p) => !String(p?.currency || '').trim()
                  );
                  const isSingleComparableSeries =
                    chartPoints.length >= 2 &&
                    !hasMissingCurrency &&
                    pointRetailers.size === 1 &&
                    pointCurrencies.size === 1 &&
                    (winStats ? winStats.seriesComparable !== false : ph.seriesComparable !== false);
                  const canDrawChart =
                    isSingleComparableSeries && (hasHistory || historyWindow === 'all');
                  const isMixedSeries =
                    chartPoints.length >= 2 && !isSingleComparableSeries;
                  const isMixedCurrency =
                    hasMissingCurrency ||
                    pointCurrencies.size > 1 ||
                    (winStats ? winStats.currencyUniform === false : ph.currencyUniform === false);

                  return (
                    <div style={{ display: 'grid', gap: 12 }}>
                      <div className="price-comp-history-grid">
                        <div>
                          {canDrawChart ? (
                            <PriceHistoryChart points={chartPoints} currency={curCode} />
                          ) : isMixedSeries ? (
                            <div className="price-comp-history-empty">
                              Chart unavailable as a single trend because observations span{' '}
                              {pointRetailers.size > 1
                                ? `${pointRetailers.size} different retailers`
                                : hasMissingCurrency || pointCurrencies.size > 1
                                  ? 'multiple or missing currencies'
                                  : 'incomparable observations'}
                              . Check per-retailer verified prices above.
                            </div>
                          ) : (
                            <div className="price-comp-history-empty">
                              {ph.note ||
                                `Tracking started on ${String(ph.dateRange?.from || comparison.lastCheckedAt).slice(0, 10)}. Trends build across multiple dates.`}
                            </div>
                          )}
                        </div>
                        <div className="price-comp-history-stats">
                          <div>
                            <span>First Observed</span>
                            <strong>
                              {isMixedCurrency || firstVal == null
                                ? 'N/A'
                                : formatCurrencyPrice(curCode, firstVal)}
                            </strong>
                          </div>
                          <div>
                            <span>Current</span>
                            <strong>
                              {isMixedCurrency || cur == null
                                ? 'N/A'
                                : formatCurrencyPrice(curCode, cur)}
                            </strong>
                          </div>
                          <div>
                            <span>Lowest</span>
                            <strong>
                              {isMixedCurrency || low == null
                                ? 'N/A'
                                : formatCurrencyPrice(curCode, low)}
                            </strong>
                          </div>
                          <div>
                            <span>Highest</span>
                            <strong>
                              {isMixedCurrency || high == null
                                ? 'N/A'
                                : formatCurrencyPrice(curCode, high)}
                            </strong>
                          </div>
                          <div>
                            <span>Change</span>
                            <strong
                              title={
                                isIncomparable
                                  ? 'Overall delta requires first and latest observations from the same retailer and currency.'
                                  : undefined
                              }
                              style={{
                                color:
                                  typeof changeAmt === 'number' && changeAmt < 0
                                    ? '#16A34A'
                                    : typeof changeAmt === 'number' && changeAmt > 0
                                      ? '#DC2626'
                                      : 'var(--text-primary)',
                              }}
                            >
                              {isIncomparable
                                ? 'N/A'
                                : typeof changeAmt === 'number' && changeAmt !== 0
                                  ? `${changeAmt > 0 ? '+' : '-'}${formatCurrencyPrice(curCode, Math.abs(changeAmt))}${typeof changePct === 'number' ? ` (${changePct > 0 ? '+' : ''}${changePct}%)` : ''}`
                                  : (winStats ? winStats.comparable !== false && winStats.changeAmount === 0 : ph.priceTrend === 'stable')
                                    ? 'Stable (0%)'
                                    : '—'}
                            </strong>
                          </div>
                          <div>
                            <span>Status</span>
                            <strong>
                              {ph.historyStage === 'trend_available'
                                ? 'Trend Available'
                                : ph.historyStage === 'limited_history'
                                ? 'Limited History'
                                : 'Tracking Started'}
                            </strong>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Crawler & Store Status Pills (deduplicated server-side; never double-rendered) */}
                <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 8 }}>
                    Crawler &amp; Store Status
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {(comparison.sourceGroups?.retailers || comparison.retailerStatuses || []).map(
                      (rs, i) => {
                        const isOk = rs.status === 'price_found';
                        const isBlocked = rs.status === 'access_blocked';
                        const statusHref = safeExternalHttpUrl(rs.url);
                        const pillClass = isOk
                          ? 'audit-tag-green'
                          : isBlocked
                            ? 'audit-tag-red'
                            : 'audit-tag-amber';
                        const label = `● ${rs.retailer}: ${formatStatusLabel(rs.status)}`;
                        return statusHref ? (
                          <a
                            key={`${rs.retailer}-${i}`}
                            href={statusHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={pillClass}
                            style={{ textDecoration: 'none' }}
                            title={rs.message}
                          >
                            {label}
                          </a>
                        ) : (
                          <span
                            key={`${rs.retailer}-${i}`}
                            className={pillClass}
                            title={rs.message}
                          >
                            {label}
                          </span>
                        );
                      }
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* Tracked Products Watchlist */}
            {trackedItems.length > 0 && (
              <section className="card price-comp-card">
                <div style={{ fontSize: 14.5, fontWeight: 700 }}>
                  Tracked Products Watchlist ({trackedItems.length})
                </div>
                <div style={{ display: 'grid', gap: 8 }}>
                  {trackedItems.map((item) => (
                    <div key={item.id} className="audit-history-item">
                      <div style={{ minWidth: 180, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13 }}>{item.product_title}</strong>
                          {item.alertTriggered && (
                            <span className="price-comp-green-pill">Target Reached</span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                          Lowest: {formatCurrencyPrice(item.currency, item.last_lowest_price)}
                          {item.target_price !== null
                            ? ` • Target: ${formatCurrencyPrice(item.currency, item.target_price)}`
                            : ''}
                          {item.last_checked_at
                            ? ` • Checked: ${new Date(item.last_checked_at).toLocaleString()}`
                            : ''}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ padding: '5px 10px', fontSize: 12 }}
                          disabled={loading}
                          onClick={() =>
                            runComparison(item.query || item.product_title, { trackedId: item.id })
                          }
                        >
                          {loading && checkingTrackedId === item.id ? 'Checking...' : 'Check Now'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ padding: 5 }}
                          onClick={() => handleUntrack(item.id)}
                          title="Remove from watchlist"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
