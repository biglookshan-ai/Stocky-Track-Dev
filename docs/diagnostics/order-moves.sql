-- On demand only. Run in a fresh psql -XqAt -v ON_ERROR_STOP=1 session.
-- One JSON object per formal move, including events not yet claimed by the worker.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL TIME ZONE 'UTC';

WITH bounds AS (
  SELECT (SELECT ts FROM sync_state WHERE key='order_moves_enabled') AS enabled,
         (SELECT ts FROM sync_state WHERE key='order_moves_fast_enabled') AS fast
), recent AS (
  SELECT e.id, e.occurred_at, e.recorded_at, e.occurred_at > b.fast AS fast_policy
  FROM inventory_events e CROSS JOIN bounds b
  WHERE e.reason='fulfillment_location_changed' AND e.reference_document_type='Order'
    AND e.occurred_at > b.enabled
  ORDER BY e.occurred_at DESC, e.id DESC
  LIMIT 500
), moves AS (
  SELECT e.*, m.created_at, m.finished_at, m.send_started_at, m.sent_at,
         m.state, m.receipt, m.send_error IS NOT NULL AS send_error,
         a.applied_at, a.created_at AS reserved_at,
         (m.receipt #> '{verification,previous}' IS NOT NULL
          OR m.sent_at < m.finished_at OR m.send_started_at < m.finished_at
          OR a.applied_at > m.finished_at) IS TRUE AS revised
  FROM recent e
  LEFT JOIN order_moves m ON m.event_id=e.id
  LEFT JOIN adjustments a ON a.id=m.adjustment_id AND a.move_event_id=e.id
)
SELECT json_build_object(
  'event', id, 'order', CASE WHEN receipt->>'orderName' ~ '^#CGP[0-9]+$' THEN receipt->>'orderName' END,
  'fast_policy', fast_policy, 'moved_at', occurred_at,
  'state', coalesce(state, 'unclaimed'), 'outcome', receipt->>'outcome',
  'waiting_history', receipt->'waitingHistory', 'verification', receipt#>>'{verification,source}',
  'revised_or_out_of_sequence', revised,
  'notification', CASE WHEN send_error THEN 'unconfirmed' WHEN sent_at IS NOT NULL THEN 'accepted'
                       WHEN send_started_at IS NOT NULL THEN 'started' ELSE 'not_started' END,
  'seconds', json_build_object(
    'history_arrival', extract(epoch FROM recorded_at-occurred_at),
    'worker_wait', extract(epoch FROM created_at-recorded_at),
    'checks_to_reservation', extract(epoch FROM reserved_at-created_at),
    'reservation_to_applied', extract(epoch FROM applied_at-reserved_at),
    'applied_to_verified', extract(epoch FROM finished_at-applied_at),
    'worker_to_finish', extract(epoch FROM finished_at-created_at),
    'notification_wait', CASE WHEN NOT revised THEN extract(epoch FROM send_started_at-finished_at) END,
    'notification_request', extract(epoch FROM sent_at-send_started_at),
    'move_to_notification', CASE WHEN NOT revised AND NOT send_error AND sent_at >= occurred_at
                                 THEN extract(epoch FROM sent_at-occurred_at) END
  ),
  'completed_in_120s', CASE WHEN NOT revised AND state='complete' AND NOT send_error
                           AND sent_at >= occurred_at AND finished_at IS NOT NULL
                           THEN sent_at <= occurred_at + interval '120 seconds' END
)
FROM moves ORDER BY occurred_at DESC, id DESC;
ROLLBACK;
