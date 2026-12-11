import React, { useState } from 'react';
import {
  AlertCircle,
  Clock,
  ExternalLink,
  Loader2,
  Search,
  ShieldAlert,
  Tag,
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

export default function ProductComparisonPage() {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [comparison, setComparison] = useState(null);

  const handleSearch = async (e) => {
    e.preventDefault();
    if (!query.trim() || loading) return;
    setLoading(true);
    setError('');
    setComparison(null);
    try {
      const res = await api.tools.compareProducts({ query: query.trim() });
      setComparison(res.comparison);
    } catch (err) {
      setError(err.message || 'Product comparison failed.');
    } finally {
      setLoading(false);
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
              Product Name, Brand, or Product URL
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                id="product-query"
                type="text"
                className="form-input"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="e.g. Sony WH-1000XM5 or https://..."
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
              </div>
            </div>

            {/* Offers List */}
            <div className="card" style={{ display: 'grid', gap: 10 }}>
              <div className="card-title">Accessible Retailer &amp; Product Results ({comparison.offers.length})</div>
              {comparison.offers.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  No verified offers found from accessible sources for this query. This does not mean
                  the product is unavailable—some retailers may have blocked automated requests or
                  omitted structured pricing. Try pasting a direct product URL.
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
                      <div style={{ minWidth: 200, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong>{offer.retailer}</strong>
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
                          Availability: {offer.availability || 'Unverified'} • Original Price:{' '}
                          {offer.originalPrice ? `${offer.currency} ${offer.originalPrice}` : 'Unverified'}
                          {offer.discountPercent ? ` (${offer.discountPercent}% off)` : ''}
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 16, fontWeight: 700, color: offer.currentPrice !== null ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                            {offer.currentPrice !== null
                              ? `${offer.currency || ''} ${offer.currentPrice}`
                              : 'Price unverified'}
                          </div>
                        </div>
                        {safeExternalHttpUrl(offer.url) ? (
                          <a
                            href={safeExternalHttpUrl(offer.url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn-secondary"
                            style={{ textDecoration: 'none' }}
                          >
                            <span>Visit</span>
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

            {/* Price History & Blocked/Unavailable Sources */}
            <div className="responsive-two-col">
              <div className="card">
                <div className="card-title">Historical Price Trends</div>
                <p style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  {comparison.priceHistory?.note}
                </p>
              </div>
              <div className="card">
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ShieldAlert size={15} color="var(--warning)" />
                  <span>Unavailable or Blocked Sources ({comparison.unavailableOrBlocked.length})</span>
                </div>
                {comparison.unavailableOrBlocked.length === 0 ? (
                  <p style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    All attempted sources responded.
                  </p>
                ) : (
                  <ul style={{ paddingLeft: 18, fontSize: 12, color: 'var(--text-secondary)', display: 'grid', gap: 4 }}>
                    {comparison.unavailableOrBlocked.map((b, i) => (
                      <li key={i}>
                        <strong>{b.source}</strong>: {b.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
