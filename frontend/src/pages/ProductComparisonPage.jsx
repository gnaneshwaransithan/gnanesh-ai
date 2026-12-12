import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Clock,
  ExternalLink,
  Loader2,
  Search,
  ShieldAlert,
  Tag,
  Trash2,
} from 'lucide-react';
import { api } from '../services/api.js';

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
    price_found: 'Price found',
    price_unavailable: 'Price unavailable',
    access_blocked: 'Access blocked',
    invalid_url: 'Invalid URL',
    product_mismatch: 'Product mismatch',
    timed_out: 'Timed out',
  };
  return map[status] || status || 'Checked';
}

function PriceHistoryChart({ points = [], currency = 'USD' }) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const values = points.map((p) => Number(p.price)).filter((n) => Number.isFinite(n));
  if (values.length === 0) return null;

  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = maxVal - minVal || 1;
  const width = 360;
  const height = 100;
  const padX = 16;
  const padY = 14;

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

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      style={{
        width: '100%',
        height: 100,
        background: 'var(--bg-root)',
        borderRadius: 'var(--radius-sm)',
        border: '1px solid var(--border-subtle)',
      }}
      aria-label="Price history trend chart"
    >
      <polyline
        fill="none"
        stroke="var(--accent-primary)"
        strokeWidth="2.2"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={polyline}
      />
      {coords.map((c, idx) => (
        <circle key={idx} cx={c.x} cy={c.y} r="3.5" fill="var(--accent-secondary)">
          <title>{`${c.retailer}: ${currency} ${c.price}`}</title>
        </circle>
      ))}
    </svg>
  );
}

export default function ProductComparisonPage() {
  const [query, setQuery] = useState('');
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
    setQuery(q);
    setLoading(true);
    setCheckingTrackedId(trackedId);
    setError('');
    setTrackMessage('');
    setComparison(null);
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
      setTrackMessage('Product added to your Price Tracker watchlist.');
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

  return (
    <div className="page-scroll">
      <div className="page-container" style={{ maxWidth: 960 }}>
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>
            Product Price Comparison
          </h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Search by product name, brand, or direct product URL. Only verified data from accessible
            pages is displayed; unavailable or blocked sources are clearly reported.
          </p>
        </div>

        <form className="card form-grid" onSubmit={handleSearch}>
          <div className="form-field">
            <label className="form-label" htmlFor="product-query">
              Product Name, Brand, or Product URL(s)
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <textarea
                id="product-query"
                rows={2}
                className="form-input"
                style={{ flex: 1, minWidth: 200, resize: 'vertical' }}
                placeholder="e.g. Sony WH-1000XM5 or paste one or more product URLs (separated by space or new line)"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                required
              />
              <button type="submit" className="btn-primary" disabled={loading || !query.trim()}>
                {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
                <span>{loading ? 'Checking...' : 'Compare Prices'}</span>
              </button>
            </div>
          </div>
        </form>

        {error && (
          <div className="alert alert-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {comparison && (
          <>
            {/* Product Overview Card */}
            <div className="card" style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              {safeExternalHttpUrl(comparison.product?.image) && (
                <img
                  src={safeExternalHttpUrl(comparison.product.image)}
                  alt={comparison.product.title || 'Product'}
                  style={{
                    width: 110,
                    height: 110,
                    objectFit: 'contain',
                    borderRadius: 'var(--radius-sm)',
                    background: '#fff',
                    padding: 6,
                    flexShrink: 0,
                  }}
                />
              )}
              <div style={{ flex: 1, minWidth: 220, display: 'grid', gap: 6 }}>
                <div style={{ fontSize: 16, fontWeight: 700 }}>
                  {comparison.product?.title || comparison.query}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                  <div>Brand: <strong>{comparison.product?.brand || 'Not verified from accessible sources'}</strong></div>
                  <div>Model / SKU: <strong>{comparison.product?.model || 'Not verified from accessible sources'}</strong></div>
                  {comparison.product?.variant && (
                    <div>Variant: <strong>{comparison.product.variant}</strong></div>
                  )}
                  {comparison.product?.specs && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                      {comparison.product.specs.ram && (
                        <span className="feature-pill" style={{ fontSize: 11 }}>RAM: {comparison.product.specs.ram}</span>
                      )}
                      {comparison.product.specs.storage && (
                        <span className="feature-pill" style={{ fontSize: 11 }}>Storage: {comparison.product.specs.storage}</span>
                      )}
                      {comparison.product.specs.colour && (
                        <span className="feature-pill" style={{ fontSize: 11 }}>Colour: {comparison.product.specs.colour}</span>
                      )}
                      {comparison.product.specs.connectivity && (
                        <span className="feature-pill" style={{ fontSize: 11 }}>{comparison.product.specs.connectivity}</span>
                      )}
                      {comparison.product.specs.category && (
                        <span className="feature-pill" style={{ fontSize: 11 }}>{comparison.product.specs.category}</span>
                      )}
                    </div>
                  )}
                  <div>Launch Date: <strong>{comparison.product?.launchDate || 'Not verified from accessible sources'}</strong></div>
                  <div>Country of Manufacture: <strong>{comparison.product?.countryOfManufacture || 'Not verified from accessible sources'}</strong></div>
                  <div>
                    Official Manufacturer Website:{' '}
                    {safeExternalHttpUrl(comparison.product?.officialWebsite) ? (
                      <a
                        href={safeExternalHttpUrl(comparison.product.officialWebsite)}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ color: 'var(--accent-secondary)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      >
                        <span>{safeExternalHttpUrl(comparison.product.officialWebsite)}</span>
                        <ExternalLink size={12} />
                      </a>
                    ) : (
                      <strong>Not verified from accessible sources</strong>
                    )}
                  </div>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Clock size={12} />
                  <span>Last checked: {new Date(comparison.lastCheckedAt).toLocaleString()}</span>
                </div>
                {comparison.product && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 }}>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      className="form-input"
                      style={{ width: 170, padding: '6px 10px', fontSize: 12.5 }}
                      placeholder="Target alert price (optional)"
                      value={targetPrice}
                      onChange={(e) => setTargetPrice(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={handleTrackProduct}
                      disabled={trackingBusy}
                    >
                      <Bell size={13} />
                      <span>{trackingBusy ? 'Saving...' : 'Track this product'}</span>
                    </button>
                    {trackMessage && (
                      <span style={{ fontSize: 12, color: 'var(--success)' }}>{trackMessage}</span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Offers List */}
            <div className="card" style={{ display: 'grid', gap: 10 }}>
              <div className="card-title">Accessible Retailer &amp; Product Results ({comparison.offers.length})</div>
              {comparison.offers.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  {comparison.exactVariantNotFound
                    ? 'No exact match found for the requested product variant (RAM, storage, or colour) across accessible retailers. Mismatched variants were excluded so a cheaper or different model is never shown as equivalent.'
                    : 'No verified offers found from accessible sources for this query. This does not mean the product is unavailable—some retailers may have blocked automated requests or omitted structured pricing. Try pasting a direct product URL.'}
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 10 }}>
                  {comparison.offers.map((offer, idx) => (
                    <div
                      key={`${offer.url}-${idx}`}
                      style={{
                        border: offer.isLowestVerified
                          ? '1px solid var(--success)'
                          : '1px solid var(--border-subtle)',
                        borderRadius: 'var(--radius-sm)',
                        padding: 12,
                        background: 'var(--bg-root)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 10,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 220, flex: 1 }}>
                        {safeExternalHttpUrl(offer.image) && (
                          <img
                            src={safeExternalHttpUrl(offer.image)}
                            alt={offer.title || offer.retailer}
                            style={{
                              width: 44,
                              height: 44,
                              objectFit: 'contain',
                              borderRadius: 6,
                              background: '#fff',
                              padding: 3,
                              flexShrink: 0,
                            }}
                          />
                        )}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <strong>{offer.retailerName || offer.retailer}</strong>
                            {offer.isLowestVerified && (
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  padding: '2px 7px',
                                  borderRadius: 4,
                                  background: 'var(--success-bg)',
                                  color: 'var(--success)',
                                }}
                              >
                                <Tag size={10} style={{ marginRight: 4 }} />
                                Lowest Verified Price
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                            {offer.title}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
                            Seller: {offer.seller || offer.retailerName || offer.retailer}
                            {offer.variant ? ` • Variant: ${offer.variant}` : ''} • Availability:{' '}
                            {offer.availability || 'Unverified'} • MRP:{' '}
                            {offer.originalPrice ? `${offer.currency} ${offer.originalPrice}` : 'Unverified'}
                            {offer.discountPercent ? ` (${offer.discountPercent}% off)` : ''}
                            {offer.deliveryCharge ? ` • Delivery: ${offer.deliveryCharge}` : ''}
                            {offer.lastCheckedAt ? ` • Checked: ${new Date(offer.lastCheckedAt).toLocaleTimeString()}` : ''}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 16, fontWeight: 700, color: offer.currentPrice !== null ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                            {offer.currentPrice !== null
                              ? `${offer.currency || ''} ${offer.currentPrice}`
                              : 'Price unavailable'}
                          </div>
                        </div>
                        {safeExternalHttpUrl(offer.url) ? (
                          <a
                            href={safeExternalHttpUrl(offer.url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn-primary"
                            style={{ textDecoration: 'none', padding: '7px 12px', fontSize: 12.5 }}
                          >
                            <span>Buy Now</span>
                            <ExternalLink size={13} />
                          </a>
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Link unavailable</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Price History & Retailer Statuses */}
            <div className="responsive-two-col">
              <div className="card" style={{ display: 'grid', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div className="card-title" style={{ marginBottom: 0 }}>Price Tracker &amp; History</div>
                  {comparison.priceHistory?.hasHistory && (
                    <div style={{ display: 'flex', gap: 4 }}>
                      {['7d', '30d', '90d'].map((win) => (
                        <button
                          key={win}
                          type="button"
                          onClick={() => setHistoryWindow(win)}
                          className={historyWindow === win ? 'btn-primary' : 'btn-secondary'}
                          style={{ padding: '4px 9px', fontSize: 11.5 }}
                        >
                          {win.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {comparison.priceHistory?.available ? (() => {
                  const hasHistory = Boolean(comparison.priceHistory.hasHistory);
                  const stage = comparison.priceHistory.historyStage || (hasHistory ? 'trend_available' : 'tracking_started');
                  const stageLabel =
                    stage === 'trend_available'
                      ? 'Historical trend available'
                      : stage === 'limited_history'
                        ? 'Limited history available'
                        : 'Tracking started';
                  const dateRange = comparison.priceHistory.dateRange;
                  const winStats = hasHistory ? (comparison.priceHistory.windows?.[historyWindow] || null) : null;
                  const curCode = comparison.priceHistory.currency;
                  const windowLabel = hasHistory ? ` (${historyWindow.toUpperCase()})` : '';
                  const windowDays = historyWindow === '7d' ? 7 : historyWindow === '30d' ? 30 : 90;

                  if (hasHistory && !winStats) {
                    return (
                      <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: 0 }}>
                        Insufficient observations in the last {windowDays} days (at least 2 distinct
                        dates within this window are required to display a trend). Try selecting 30D
                        or 90D.
                      </p>
                    );
                  }

                  const cur = winStats ? winStats.currentPrice : comparison.priceHistory.currentPrice;
                  const low = winStats ? winStats.lowestPrice : comparison.priceHistory.lowestPrice;
                  const high = winStats ? winStats.highestPrice : comparison.priceHistory.highestPrice;
                  const avg = winStats ? winStats.averagePrice : comparison.priceHistory.averagePrice;
                  const dropPct = winStats ? winStats.dropPercent : null;
                  const chartPoints = winStats?.points || comparison.priceHistory.points;
                  const obsCount = winStats ? winStats.observations : comparison.priceHistory.totalObservations;

                  return (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                        <span className="feature-pill" style={{ fontSize: 11 }}>{stageLabel}</span>
                        {dateRange?.from && (
                          <span style={{ color: 'var(--text-muted)' }}>
                            Range: {new Date(dateRange.from).toLocaleDateString()} – {new Date(dateRange.to).toLocaleDateString()} ({dateRange.distinctDays} day{dateRange.distinctDays === 1 ? '' : 's'})
                          </span>
                        )}
                        {winStats?.coverageDays && winStats.coverageDays < windowDays && (
                          <span style={{ color: 'var(--text-muted)' }}>
                            • Covers {winStats.coverageDays} day{winStats.coverageDays === 1 ? '' : 's'} of {windowDays}D window
                          </span>
                        )}
                      </div>
                      {!hasHistory && (
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: 0 }}>
                          {comparison.priceHistory.note ||
                            'Tracking started from the first verified observation. Historical trends will build across multiple dates.'}
                        </p>
                      )}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, fontSize: 12.5 }}>
                        <div>
                          Current: <strong>{curCode} {cur}</strong>
                        </div>
                        <div>
                          Previous:{' '}
                          <strong>
                            {comparison.priceHistory.previousPrice !== null
                              ? `${curCode} ${comparison.priceHistory.previousPrice}`
                              : 'First observation'}
                          </strong>
                        </div>
                        <div>
                          Lowest{windowLabel}: <strong>{curCode} {low}</strong>
                        </div>
                        <div>
                          Highest{windowLabel}: <strong>{curCode} {high}</strong>
                        </div>
                        {hasHistory && avg !== undefined && avg !== null && (
                          <div>
                            Average{windowLabel}: <strong>{curCode} {avg}</strong>
                          </div>
                        )}
                        {hasHistory && dropPct !== null && dropPct !== undefined && (
                          <div>
                            Price Change{windowLabel}: <strong>{dropPct > 0 ? `+${dropPct}%` : `${dropPct}%`}</strong>
                          </div>
                        )}
                        <div>
                          Observations{windowLabel}: <strong>{obsCount}</strong>
                        </div>
                      </div>
                      {hasHistory && Array.isArray(chartPoints) && chartPoints.length >= 2 && (
                        <PriceHistoryChart
                          points={chartPoints}
                          currency={curCode}
                        />
                      )}
                      {Array.isArray(comparison.priceHistory.priceChanges) &&
                        comparison.priceHistory.priceChanges.length > 0 && (
                          <div style={{ display: 'grid', gap: 4, fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            <strong>Observed Price Changes:</strong>
                            {comparison.priceHistory.priceChanges.slice(0, 5).map((chg, idx) => (
                              <div key={idx}>
                                {new Date(chg.date).toLocaleDateString()} • {chg.retailer}: {chg.currency}{' '}
                                {chg.previousPrice} → {chg.newPrice} ({chg.changePercent > 0 ? `+${chg.changePercent}%` : `${chg.changePercent}%`})
                              </div>
                            ))}
                          </div>
                        )}
                      {Array.isArray(comparison.priceHistory.byRetailer) &&
                        comparison.priceHistory.byRetailer.length > 0 && (
                          <div style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
                            {comparison.priceHistory.byRetailer.map((r) => (
                              <div key={r.retailer}>
                                <strong>{r.retailer}</strong>: {r.currency} {r.currentPrice} (Low:{' '}
                                {r.lowestPrice}, High: {r.highestPrice}, Checks: {r.observations})
                              </div>
                            ))}
                          </div>
                        )}
                    </>
                  );
                })() : (
                  <p style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {comparison.priceHistory?.note ||
                      'Tracking starts from the first verified price observation.'}
                  </p>
                )}
              </div>
              <div className="card" style={{ display: 'grid', gap: 10 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 0 }}>
                  <ShieldAlert size={15} color="var(--warning)" />
                  <span>
                    Per-Website Status ({(comparison.retailerStatuses || comparison.unavailableOrBlocked || []).length})
                  </span>
                </div>
                {comparison.sourceGroups ? (
                  <div style={{ display: 'grid', gap: 10 }}>
                    {[
                      { key: 'retailers', label: 'Retailers', items: comparison.sourceGroups.retailers || [] },
                      { key: 'searchSources', label: 'Search / Discovery Sources', items: comparison.sourceGroups.searchSources || [] },
                      { key: 'referenceSources', label: 'Manufacturer / Reference Sources', items: comparison.sourceGroups.referenceSources || [] },
                    ]
                      .filter((grp) => grp.items.length > 0)
                      .map((grp) => (
                        <div key={grp.key} style={{ display: 'grid', gap: 4 }}>
                          <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-primary)', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                            {grp.label} ({grp.items.length})
                          </div>
                          <ul style={{ paddingLeft: 18, margin: 0, fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                            {grp.items.map((rs, i) => (
                              <li key={i}>
                                <strong>{rs.retailer}</strong> [{formatStatusLabel(rs.status)}]: {rs.message}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    {comparison.retailerStatuses?.length === 0 && (
                      <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: 0 }}>
                        All attempted sources responded.
                      </p>
                    )}
                  </div>
                ) : Array.isArray(comparison.retailerStatuses) && comparison.retailerStatuses.length > 0 ? (
                  <ul style={{ paddingLeft: 18, fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                    {comparison.retailerStatuses.map((rs, i) => (
                      <li key={i}>
                        <strong>{rs.retailer}</strong> [{formatStatusLabel(rs.status)}]: {rs.message}
                      </li>
                    ))}
                  </ul>
                ) : comparison.unavailableOrBlocked.length === 0 ? (
                  <p style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    All attempted sources responded.
                  </p>
                ) : (
                  <ul style={{ paddingLeft: 18, fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                    {comparison.unavailableOrBlocked.map((b, i) => (
                      <li key={i}>
                        <strong>{b.source}</strong> [{formatStatusLabel(b.status)}]: {b.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* Similar Product Discovery */}
            {comparison.similarProducts && (
              <div style={{ display: 'grid', gap: 12 }}>
                {[
                  {
                    key: 'sameBrand',
                    title: `Similar from ${comparison.product?.brand || 'Same Brand'}`,
                    items: comparison.similarProducts.sameBrand || [],
                  },
                  {
                    key: 'otherBrands',
                    title: 'Similar from Other Brands',
                    items: comparison.similarProducts.otherBrands || [],
                  },
                  {
                    key: 'sameCategory',
                    title: `More in ${comparison.product?.specs?.category || 'Same Category'}`,
                    items: comparison.similarProducts.sameCategory || [],
                  },
                ]
                  .filter((sec) => sec.items.length > 0)
                  .map((sec) => (
                    <div key={sec.key} className="card" style={{ display: 'grid', gap: 10 }}>
                      <div className="card-title" style={{ marginBottom: 0 }}>{sec.title}</div>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                          gap: 10,
                        }}
                      >
                        {sec.items.map((item) => (
                          <div
                            key={item.url}
                            style={{
                              border: '1px solid var(--border-subtle)',
                              borderRadius: 'var(--radius-sm)',
                              padding: 10,
                              background: 'var(--bg-root)',
                              display: 'grid',
                              gap: 8,
                            }}
                          >
                            {safeExternalHttpUrl(item.image) && (
                              <img
                                src={safeExternalHttpUrl(item.image)}
                                alt={item.title}
                                style={{
                                  width: '100%',
                                  height: 100,
                                  objectFit: 'contain',
                                  background: '#fff',
                                  borderRadius: 6,
                                  padding: 4,
                                }}
                              />
                            )}
                            <div style={{ fontSize: 12.5, fontWeight: 600, lineHeight: 1.35 }}>
                              {item.title}
                            </div>
                            {(item.specs?.colour || item.specs?.ram || item.specs?.storage || item.variant) && (
                              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                {[item.specs?.colour, item.specs?.ram, item.specs?.storage, item.variant]
                                  .filter(Boolean)
                                  .join(' • ')}
                              </div>
                            )}
                            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent-secondary)' }}>
                              {item.currency} {item.currentPrice}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {item.retailer}
                            </div>
                            <button
                              type="button"
                              className="btn-secondary"
                              style={{ padding: '6px 10px', fontSize: 12 }}
                              onClick={() => runComparison(item.url)}
                            >
                              Compare
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </>
        )}

        {/* Tracked Products Watchlist */}
        {trackedItems.length > 0 && (
          <div className="card" style={{ display: 'grid', gap: 10 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>
              Tracked Products Watchlist ({trackedItems.length})
            </div>
            <div style={{ display: 'grid', gap: 8 }}>
              {trackedItems.map((item) => (
                <div
                  key={item.id}
                  style={{
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                    padding: 10,
                    background: 'var(--bg-root)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 10,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ minWidth: 200, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13 }}>{item.product_title}</strong>
                      {item.alertTriggered && (
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: '2px 7px',
                            borderRadius: 4,
                            background: 'var(--success-bg)',
                            color: 'var(--success)',
                          }}
                        >
                          Target Price Reached
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                      Last Lowest: {item.last_lowest_price !== null ? `${item.currency} ${item.last_lowest_price}` : 'Unverified'}
                      {item.target_price !== null ? ` • Target: ${item.currency} ${item.target_price}` : ''}
                      {item.last_checked_at ? ` • Checked: ${new Date(item.last_checked_at).toLocaleString()}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      disabled={loading}
                      onClick={() => runComparison(item.query || item.product_title, { trackedId: item.id })}
                    >
                      {loading && checkingTrackedId === item.id ? 'Checking...' : 'Check Now'}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '5px 8px', fontSize: 12 }}
                      onClick={() => handleUntrack(item.id)}
                      title="Remove from watchlist"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
