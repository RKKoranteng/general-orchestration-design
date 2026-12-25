const test = require('node:test');
const assert = require('node:assert');
const { parameters } = require('../postgres/tuning');

const columns = [['customers', 'id'], ['customers', 'email'], ['orders', 'id'], ['orders', 'customer_id'], ['orders', 'total']].map(([table, name]) => ({ schema: 'public', table, name }));
const found = sql => parameters(sql, columns).map(p => p && ('value' in p ? p.value : `${p.table}.${p.column}${p.array ? '[]' : ''}`));

test('finds the column each parameter is compared with', () => {
  assert.deepEqual(found('SELECT id, email FROM customers WHERE email = $1'), ['customers.email']);
  assert.deepEqual(found('SELECT * FROM customers c JOIN orders AS o ON o.customer_id = c.id WHERE c.id = $1 AND o.total > $2 LIMIT $3'), ['customers.id', 'orders.total', 100]);
  assert.deepEqual(found('SELECT * FROM customers, orders o WHERE $1 = o.customer_id AND email LIKE $2'), ['orders.customer_id', 'customers.email']);
  assert.deepEqual(found('SELECT * FROM public.orders WHERE total BETWEEN $1 AND $2 AND id IN ($3, $4) AND customer_id = ANY($5)'), ['orders.total', 'orders.total', 'orders.id', 'orders.id', 'orders.customer_id[]']);
});
test('finds the column each parameter is written to', () => {
  assert.deepEqual(found('INSERT INTO orders (customer_id, total) VALUES ($1, $2), ($3, $4)'), ['orders.customer_id', 'orders.total', 'orders.customer_id', 'orders.total']);
  assert.deepEqual(found('INSERT INTO orders(customer_id,total) VALUES ($2,$1)'), ['orders.total', 'orders.customer_id']);
  assert.deepEqual(found('UPDATE customers SET email = $1 WHERE id = $2'), ['customers.email', 'customers.id']);
});
test("says so when it can't tell", () => {
  assert.deepEqual(found('SELECT * FROM orders WHERE lower(email) = $1'), [null]);
});
