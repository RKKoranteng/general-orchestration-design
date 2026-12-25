// Made-up results that show how the Insight page looks before anything is connected. The page labels them as samples,
// and uses them until the pipeline saves its first record.
const MIN = 60000, HOUR = 60 * MIN, started = Date.now();

const query = (host, lifecycle, database, sql, meanMs, targetMs, breachedHours, status, statusHours, more = {}) => ({
  host, lifecycle, database, fingerprint: `sample-${status}`, sql, meanMs, targetMs, since: started - breachedHours * HOUR,
  status, at: statusHours === null ? undefined : started - statusHours * HOUR, ...more,
});
const REPORT = `SELECT o.id, o.placed_at, c.name, sum(i.quantity * i.unit_price) AS total
FROM orders o
JOIN customers c ON c.id = o.customer_id
JOIN order_items i ON i.order_id = o.id
WHERE o.status = $1 AND o.placed_at >= $2
GROUP BY o.id, o.placed_at, c.name
ORDER BY o.placed_at DESC
LIMIT $3`;
const queries = [
  query('sample-prod-01', 'prod', 'orders', REPORT, 2340, 400, 3, 'review', 1, { detail: 'Index idx_orders_status_placed_at on orders, 94% faster in testing', pr: { number: 42 } }),
  query('sample-dev-01', 'dev', 'catalog', 'SELECT * FROM products WHERE lower(name) LIKE $1', 4800, 4000, 5, 'breached', null, { detail: 'This database is in observe mode, so breaches are only recorded' }),
  query('sample-prod-01', 'prod', 'orders', 'SELECT * FROM sessions WHERE token = $1', 612, 200, 1, 'building', 0.4),
  query('sample-test-01', 'test', 'orders', 'SELECT count(*) FROM audit_log WHERE actor_id = $1 AND created_at > $2', 5120, 2000, 2, 'optimizing', 0.8),
  query('sample-prod-02', 'prod', 'billing', 'SELECT * FROM invoices WHERE customer_id = $1 AND paid_at IS NULL', 890, 400, 7, 'checking', 0.3, { detail: 'Index idx_invoices_customer_id on invoices is in place and being measured', pr: { number: 41 } }),
  query('sample-prod-02', 'prod', 'billing', 'UPDATE stock SET reserved = reserved + $1 WHERE sku = $2', 38, 400, 30, 'done', 24, { detail: 'Index idx_stock_sku on stock. Now 98% faster in production', pr: { number: 39 } }),
];

module.exports = {
  insight: () => ({ sample: true, checked: Date.now() - 2 * MIN, unchecked: [], queries, alerts: [{ name: 'Golden Copy', state: 'failed', at: started - 6 * HOUR }] }),
};
