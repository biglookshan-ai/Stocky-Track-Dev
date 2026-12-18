-- Preserve the go-live boundary across restarts, replays and delayed ShopifyQL rows.
CREATE TABLE IF NOT EXISTS order_moves (
  event_id bigint PRIMARY KEY REFERENCES inventory_events(id),
  group_gid text NOT NULL UNIQUE,
  order_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('working','applying','complete','review')),
  receipt jsonb NOT NULL,
  adjustment_id int UNIQUE REFERENCES adjustments(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  send_started_at timestamptz,
  sent_at timestamptz,
  send_error text
);
CREATE INDEX IF NOT EXISTS order_moves_order ON order_moves(order_id);
CREATE INDEX IF NOT EXISTS inventory_move_events ON inventory_events (occurred_at)
  WHERE reason='fulfillment_location_changed';
CREATE INDEX IF NOT EXISTS inventory_order_reference ON inventory_events(reference_document_id)
  WHERE reference_document_type='Order';
ALTER TABLE adjustments ADD COLUMN IF NOT EXISTS move_event_id bigint UNIQUE REFERENCES order_moves(event_id);
INSERT INTO adjustment_reasons (name,direction,active,position)
  VALUES ('调仓操作','any',false,9999) ON CONFLICT(name) DO NOTHING;
