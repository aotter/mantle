-- Fake tickets for a fictional office. created_at and updated_at are integer microseconds.
INSERT INTO tickets (id, created_at, updated_at, title, body, area, ticketstatus) VALUES
  ('ticket-lamp', 1767225600000000, 1767225600000000, 'Replace the lobby lamp', 'The north stair lamp flickers.', 'Facilities', 'open'),
  ('ticket-badge', 1767312000000000, 1767312000000000, 'Reprint visitor badges', 'The front desk is out of blank badges.', 'Reception', 'open');
