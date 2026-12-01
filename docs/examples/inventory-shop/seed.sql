-- Fake catalog for Harbor Supplies. Stock is an integer. No real business, ledger, tax, or payments.
INSERT INTO items (id, created_at, updated_at, sku, name, stock) VALUES
  ('item-rope', 1767225600000000, 1767225600000000, 'HS-ROPE', 'Manila rope, 20 m', 40),
  ('item-lamp', 1767225600000000, 1767225600000000, 'HS-LAMP', 'Brass bulkhead lamp', 12),
  ('item-bucket', 1767225600000000, 1767225600000000, 'HS-BUCKET', 'Galvanized bucket', 25);
