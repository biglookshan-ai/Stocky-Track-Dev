import { pool, q } from './db.js';
import { graphql, idempotencyKey } from './shopify.js';
import {
  buildInventoryAdjustmentInput,
  csvCell,
  newAdjustmentDisplayNumber,
  normalizeAdjustmentInput,
} from './adjustment-core.js';
import { listAdjustmentAttachments } from './adjustment-attachments.js';

const APP_HANDLE = process.env.SHOPIFY_APP_HANDLE || 'stock-track-cgp';

async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function participantSnapshot(client, person, fallbackStaffId = null) {
  const typedName = String(person?.name || '').trim();
  // A typed name always wins. fallbackStaffId (the Shopify login account) is a
  // last resort only — the account is shared by several employees, so the real
  // person is chosen in the form, never inferred from who is signed in.
  const staffId = person?.staffId || (typedName ? null : fallbackStaffId);
  if (staffId) {
    const staff = await client.query(
      `SELECT id, display_name FROM staff WHERE id=$1`,
      [staffId],
    );
    if (!staff.rowCount) throw new Error('所选员工不存在');
    // Re-activate rather than reject: a deactivated person can still be picked
    // deliberately, and blocking the save here loses the user's whole draft.
    await client.query('UPDATE staff SET active=true WHERE id=$1 AND NOT active', [staffId]);
    return {
      staffId: staff.rows[0].id,
      name: person?.name || staff.rows[0].display_name,
    };
  }
  const name = String(person?.name || '').trim().slice(0, 120);
  if (!name) throw new Error('请填写记录员工');
  // A hand-typed name becomes a real (local) staff record so it can simply be
  // picked from the dropdown next time instead of being retyped. Matching is
  // case-insensitive to avoid kay/Kay duplicates.
  const existing = await client.query(
    'SELECT id FROM staff WHERE lower(display_name)=lower($1) LIMIT 1', [name],
  );
  if (existing.rowCount) {
    await client.query('UPDATE staff SET active=true WHERE id=$1', [existing.rows[0].id]);
    return { staffId: existing.rows[0].id, name };
  }
  const created = await client.query(
    `INSERT INTO staff (shopify_user_id, display_name, role, active)
     VALUES (NULL, $1, 'member', true) RETURNING id`, [name],
  );
  return { staffId: created.rows[0].id, name };
}

async function saveParticipants(client, adjustmentId, input, loginStaffId, isNew) {
  let recordedBy = input.recordedBy;
  if (!recordedBy && !isNew) {
    const current = await client.query(
      `SELECT staff_id, display_name_snapshot AS name
       FROM adjustment_participants
       WHERE adjustment_id=$1 AND role='recorded_by'`,
      [adjustmentId],
    );
    recordedBy = current.rows[0]
      ? { staffId: current.rows[0].staff_id, name: current.rows[0].name }
      : null;
  }
  const recorded = await participantSnapshot(client, recordedBy, loginStaffId);
  await client.query(
    `DELETE FROM adjustment_participants
     WHERE adjustment_id=$1 AND role IN ('recorded_by','handled_by')`,
    [adjustmentId],
  );
  await client.query(
    `INSERT INTO adjustment_participants
       (adjustment_id, role, staff_id, display_name_snapshot)
     VALUES ($1,'recorded_by',$2,$3)`,
    [adjustmentId, recorded.staffId, recorded.name],
  );
  for (const person of input.handledBy) {
    const handled = await participantSnapshot(client, person);
    await client.query(
      `INSERT INTO adjustment_participants
         (adjustment_id, role, staff_id, display_name_snapshot)
       VALUES ($1,'handled_by',$2,$3)`,
      [adjustmentId, handled.staffId, handled.name],
    );
  }
}

function adjustmentReference(shop, id) {
  const handle = String(shop).replace(/\.myshopify\.com$/i, '');
  return `https://admin.shopify.com/store/${encodeURIComponent(handle)}/apps/${APP_HANDLE}/adjustments/${id}`;
}

async function validateAndInsertLines(client, adjustmentId, input) {
  const { rows: reasons } = await client.query(
    'SELECT id, direction FROM adjustment_reasons WHERE id=$1 AND active',
    [input.reasonId],
  );
  if (!reasons.length) throw new Error('Adjustment reason 不可用');
  if (reasons[0].direction === 'in' && input.lines.some((line) => line.delta < 0)) {
    throw new Error('该 Adjustment reason 只允许增加库存');
  }
  if (reasons[0].direction === 'out' && input.lines.some((line) => line.delta > 0)) {
    throw new Error('该 Adjustment reason 只允许减少库存');
  }
  const { rows: locations } = await client.query(
    'SELECT id, shopify_gid FROM locations WHERE id=$1 AND active AND shopify_gid IS NOT NULL',
    [input.locationId],
  );
  if (!locations.length) throw new Error('仓位不可用');

  const itemIds = input.lines.map((line) => line.itemId);
  const { rows: items } = await client.query(
    `SELECT i.id, i.unit_cost, i.tracked, i.status, i.shopify_inventory_item_gid,
            cl.available
     FROM items i
     LEFT JOIN current_levels cl ON cl.item_id=i.id AND cl.location_id=$2
     WHERE i.id=ANY($1::int[])`,
    [itemIds, input.locationId],
  );
  const itemMap = new Map(items.map((item) => [item.id, item]));
  for (const line of input.lines) {
    const item = itemMap.get(line.itemId);
    if (!item || item.status === 'deleted') throw new Error(`商品 ${line.itemId} 不存在`);
    if (!item.tracked || !item.shopify_inventory_item_gid) throw new Error(`商品 ${line.itemId} 不支持 Shopify 库存调整`);
    if (item.available === null || item.available === undefined) throw new Error(`商品 ${line.itemId} 在该仓位没有可调整库存`);
    await client.query(
      `INSERT INTO adjustment_lines
         (adjustment_id, item_id, location_id, qty_before, delta, qty_after, unit_cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        adjustmentId, line.itemId, input.locationId, item.available,
        line.delta, Number(item.available) + line.delta, item.unit_cost,
      ],
    );
  }
}

// Two distinct concepts, deliberately NOT one-to-one:
//   · accounts — Shopify login accounts (rows with shopify_user_id). Detected
//     automatically, never selectable as a person; several employees can share
//     one account.
//   · people   — the actual employees, managed by hand and picked per
//     adjustment (recorded by / handled by).
export async function listAdjustmentOptions() {
  const [reasons, locations, people, accounts] = await Promise.all([
    q(`SELECT id, name, direction, active, position
       FROM adjustment_reasons ORDER BY position, id`),
    q(`SELECT id, name FROM locations
       WHERE active AND shopify_gid IS NOT NULL ORDER BY name`),
    q(`SELECT id, shopify_user_id, employee_code, display_name, role, active
       FROM staff WHERE shopify_user_id IS NULL
       ORDER BY active DESC, lower(display_name), id`),
    q(`SELECT id, shopify_user_id, display_name, active
       FROM staff WHERE shopify_user_id IS NOT NULL
       ORDER BY lower(display_name), id`),
  ]);
  return {
    reasons: reasons.rows,
    locations: locations.rows,
    staff: people.rows,
    accounts: accounts.rows,
  };
}

export async function searchAdjustmentItems({ term, locationId, page = 1, limit = 50 }) {
  const location = Number(locationId);
  if (!Number.isInteger(location) || location <= 0) throw new Error('请选择仓位');
  const search = String(term || '').trim().slice(0, 120);
  const currentPage = Math.max(1, Number.parseInt(page, 10) || 1);
  const pageSize = Math.min(100, Math.max(10, Number.parseInt(limit, 10) || 50));
  if (!search) return { rows: [], total: 0, page: currentPage, pageSize, totalPages: 0 };
  // Shopify-style tokenized search: split on whitespace and require EVERY word
  // to appear somewhere in the combined searchable text (title + variant + sku +
  // barcode + vendor), in any order. So "dzofilm arles 100mm" matches
  // "DZOFILM ARLES 100mm T1.4 …" even though the words aren't a single run.
  const tokens = search.split(/\s+/).filter(Boolean).slice(0, 10);
  const params = [location, search];
  const tokenClauses = tokens.map((tok) => {
    params.push(`%${tok}%`);
    return `(concat_ws(' ', i.product_title, i.variant_title, i.sku, i.barcode, i.vendor) ILIKE $${params.length})`;
  });
  const where = tokenClauses.length ? `AND ${tokenClauses.join(' AND ')}` : '';
  params.push(pageSize, (currentPage - 1) * pageSize);
  const limitParam = params.length - 1;
  const offsetParam = params.length;
  const result = await q(
    `SELECT i.id, i.product_title, i.variant_title, i.barcode, i.sku, i.vendor,
            i.shopify_inventory_item_gid, cl.available, count(*) OVER()::int AS total
     FROM items i
     JOIN current_levels cl ON cl.item_id=i.id AND cl.location_id=$1
     WHERE i.status <> 'deleted' AND i.tracked AND i.shopify_inventory_item_gid IS NOT NULL
       AND cl.available IS NOT NULL
       ${where}
     ORDER BY
       CASE WHEN i.barcode=$2 THEN 0 WHEN i.sku=$2 THEN 1 ELSE 2 END,
       i.product_title, i.variant_title
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    params,
  );
  const total = Number(result.rows[0]?.total || 0);
  return {
    rows: result.rows.map(({ total: _total, ...row }) => row),
    total,
    page: currentPage,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

export async function saveAdjustmentDraft({ id = null, input: rawInput, staffId }) {
  const input = normalizeAdjustmentInput(rawInput);
  return transaction(async (client) => {
    let adjustmentId = Number(id);
    const isNew = !adjustmentId;
    if (adjustmentId) {
      const existing = await client.query(
        'SELECT id, status FROM adjustments WHERE id=$1 FOR UPDATE',
        [adjustmentId],
      );
      if (!existing.rowCount) throw new Error('调整单不存在');
      if (existing.rows[0].status !== 'draft') throw new Error('只有 Draft 调整单可以编辑');
      await client.query(
        `UPDATE adjustments
         SET reason_id=$2, notes=$3,
             apply_error=NULL, updated_at=now()
         WHERE id=$1`,
        [adjustmentId, input.reasonId, input.notes],
      );
      await client.query('DELETE FROM adjustment_lines WHERE adjustment_id=$1', [adjustmentId]);
    } else {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('inventory-adjustment-number'))`);
      const number = await client.query('SELECT COALESCE(max(number), 0)::int + 1 AS next FROM adjustments');
      const displayNumber = newAdjustmentDisplayNumber(number.rows[0].next);
      const created = await client.query(
        `INSERT INTO adjustments
           (number, display_number, reason_id, staff_id, created_by_staff_id,
            notes, status, idempotency_key, updated_at)
         VALUES ($1,$2,$3,$4,$4,$5,'draft',$6,now())
         RETURNING id`,
        [
          number.rows[0].next, displayNumber, input.reasonId,
          staffId || null, input.notes, idempotencyKey(),
        ],
      );
      adjustmentId = created.rows[0].id;
    }
    await saveParticipants(client, adjustmentId, input, staffId, isNew);
    await validateAndInsertLines(client, adjustmentId, input);
    return adjustmentId;
  });
}

function adjustmentFilters({
  status, reasonId, staffId, term, locationId, direction, dateFrom, dateTo,
}, params) {
  const filters = ['1=1'];
  const add = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (['draft', 'applying', 'applied', 'archived'].includes(status)) {
    filters.push(`a.status=${add(status)}`);
  }
  if (Number(reasonId) > 0) filters.push(`a.reason_id=${add(Number(reasonId))}`);
  if (Number(staffId) > 0) {
    const p = add(Number(staffId));
    filters.push(`(a.staff_id=${p} OR a.created_by_staff_id=${p}
      OR a.applied_by_staff_id=${p} OR EXISTS (
        SELECT 1 FROM adjustment_participants fp
        WHERE fp.adjustment_id=a.id AND fp.staff_id=${p}
      ))`);
  }
  if (Number(locationId) > 0) {
    const p = add(Number(locationId));
    filters.push(`EXISTS (
      SELECT 1 FROM adjustment_lines fl
      WHERE fl.adjustment_id=a.id AND fl.location_id=${p}
    )`);
  }
  if (direction === 'increase') {
    filters.push(`EXISTS (SELECT 1 FROM adjustment_lines fl
      WHERE fl.adjustment_id=a.id AND fl.delta > 0)`);
  } else if (direction === 'decrease') {
    filters.push(`EXISTS (SELECT 1 FROM adjustment_lines fl
      WHERE fl.adjustment_id=a.id AND fl.delta < 0)`);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom || ''))) {
    filters.push(`a.created_at >= ${add(`${dateFrom}T00:00:00Z`)}::timestamptz`);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateTo || ''))) {
    filters.push(`a.created_at < ${add(`${dateTo}T00:00:00Z`)}::timestamptz + interval '1 day'`);
  }
  const search = String(term || '').trim().slice(0, 100);
  if (search) {
    const p = add(`%${search}%`);
    filters.push(`(a.number::text ILIKE ${p} OR a.display_number ILIKE ${p}
      OR a.notes ILIKE ${p}
      OR EXISTS (
        SELECT 1 FROM staff fs
        WHERE fs.id IN (a.staff_id, a.created_by_staff_id, a.applied_by_staff_id)
          AND (fs.display_name ILIKE ${p} OR fs.employee_code ILIKE ${p}
               OR fs.shopify_user_id ILIKE ${p})
      )
      OR EXISTS (
        SELECT 1 FROM adjustment_participants fp
        WHERE fp.adjustment_id=a.id AND fp.display_name_snapshot ILIKE ${p}
      )
      OR EXISTS (
      SELECT 1 FROM adjustment_lines fl
      JOIN items fi ON fi.id=fl.item_id
      WHERE fl.adjustment_id=a.id
        AND (fi.barcode ILIKE ${p} OR fi.sku ILIKE ${p}
             OR fi.product_title ILIKE ${p} OR fi.variant_title ILIKE ${p}
             OR fi.vendor ILIKE ${p})
    ))`);
  }
  return filters.join(' AND ');
}

export async function listAdjustments(filters = {}) {
  const page = Math.max(1, Number(filters.page || 1));
  const pageSize = Math.min(100, Math.max(10, Number(filters.limit || 25)));
  const params = [];
  const where = adjustmentFilters(filters, params);
  const [count, rows] = await Promise.all([
    q(`SELECT count(*)::int total FROM adjustments a WHERE ${where}`, params),
    q(`SELECT a.id, a.number, a.display_number, a.status, a.notes,
              a.created_at, a.applied_at, a.apply_error, r.name AS reason,
              login.display_name AS login_account_name,
              created.display_name AS created_by_account_name,
              applied.display_name AS applied_by_account_name,
              participants.recorded_by_name, participants.handled_by_names,
              count(al.id)::int AS line_count,
              COALESCE(sum(al.delta), 0)::int AS total_delta,
              string_agg(DISTINCT l.name, ', ' ORDER BY l.name) AS locations
       FROM adjustments a
       LEFT JOIN adjustment_reasons r ON r.id=a.reason_id
       LEFT JOIN staff login ON login.id=a.staff_id
       LEFT JOIN staff created ON created.id=a.created_by_staff_id
       LEFT JOIN staff applied ON applied.id=a.applied_by_staff_id
       LEFT JOIN LATERAL (
         SELECT
           max(display_name_snapshot) FILTER (WHERE role='recorded_by') AS recorded_by_name,
           string_agg(display_name_snapshot, ', ' ORDER BY id)
             FILTER (WHERE role='handled_by') AS handled_by_names
         FROM adjustment_participants ap
         WHERE ap.adjustment_id=a.id
       ) participants ON true
       LEFT JOIN adjustment_lines al ON al.adjustment_id=a.id
       LEFT JOIN locations l ON l.id=al.location_id
       WHERE ${where}
       GROUP BY a.id, r.name, login.display_name, created.display_name,
                applied.display_name, participants.recorded_by_name,
                participants.handled_by_names
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize]),
  ]);
  return { rows: rows.rows, total: count.rows[0].total, page, pageSize };
}

export async function getAdjustment(id) {
  const adjustmentId = Number(id);
  const [header, lines, attachments, participants] = await Promise.all([
    q(`SELECT a.*, r.name AS reason, r.direction,
              login.display_name AS login_account_name,
              login.shopify_user_id AS login_shopify_user_id,
              created.display_name AS created_by_account_name,
              applied.display_name AS applied_by_account_name
       FROM adjustments a
       LEFT JOIN adjustment_reasons r ON r.id=a.reason_id
       LEFT JOIN staff login ON login.id=a.staff_id
       LEFT JOIN staff created ON created.id=a.created_by_staff_id
       LEFT JOIN staff applied ON applied.id=a.applied_by_staff_id
       WHERE a.id=$1`, [adjustmentId]),
    q(`SELECT al.*, i.product_title, i.variant_title, i.barcode, i.sku, i.vendor,
              i.source, i.shopify_product_gid, i.shopify_variant_gid,
              i.shopify_inventory_item_gid, l.name AS location,
              l.shopify_gid AS shopify_location_gid,
              cl.available AS current_available
       FROM adjustment_lines al
       JOIN items i ON i.id=al.item_id
       JOIN locations l ON l.id=al.location_id
       LEFT JOIN current_levels cl ON cl.item_id=al.item_id AND cl.location_id=al.location_id
       WHERE al.adjustment_id=$1
       ORDER BY al.id`, [adjustmentId]),
    listAdjustmentAttachments(adjustmentId),
    q(`SELECT ap.id, ap.role, ap.staff_id, ap.display_name_snapshot AS name
       FROM adjustment_participants ap
       WHERE ap.adjustment_id=$1
       ORDER BY CASE ap.role WHEN 'recorded_by' THEN 0 ELSE 1 END, ap.id`,
      [adjustmentId]),
  ]);
  if (!header.rowCount) return null;
  // Reversal links both ways: what this adjustment reverses, and what reverses it.
  const [reversalOf, reversedBy] = await Promise.all([
    header.rows[0].reversal_of_adjustment_id
      ? q('SELECT id, number, display_number, status FROM adjustments WHERE id=$1',
        [header.rows[0].reversal_of_adjustment_id])
      : { rows: [] },
    q(`SELECT id, number, display_number, status FROM adjustments
       WHERE reversal_of_adjustment_id=$1 AND status <> 'archived' ORDER BY id`,
      [adjustmentId]),
  ]);
  const people = participants.rows;
  return {
    ...header.rows[0],
    recorded_by: people.find((person) => person.role === 'recorded_by') || null,
    handled_by: people.filter((person) => person.role === 'handled_by'),
    lines: lines.rows,
    attachments,
    reversal_of: reversalOf.rows[0] || null,
    reversed_by: reversedBy.rows,
  };
}

async function prepareApply(id, shop, applyingStaffId, moveEventId) {
  return transaction(async (client) => {
    const header = await client.query(
      `SELECT a.*, r.name AS reason, s.display_name AS staff_name,
              s.shopify_user_id
       FROM adjustments a
       JOIN adjustment_reasons r ON r.id=a.reason_id
       LEFT JOIN staff s ON s.id=a.staff_id
       WHERE a.id=$1 FOR UPDATE OF a`,
      [id],
    );
    if (!header.rowCount) throw new Error('调整单不存在');
    const adjustment = header.rows[0];
    if (String(adjustment.move_event_id ?? '') !== String(moveEventId ?? ''))
      throw new Error('调仓单请在原调仓记录核对，不能手动重复提交');
    if (adjustment.status === 'applied') return { alreadyApplied: true, adjustment };
    if (adjustment.status === 'archived') throw new Error('已归档调整单不能提交');
    if (!['draft', 'applying'].includes(adjustment.status)) throw new Error('调整单状态不可提交');
    if (adjustment.status === 'draft' && applyingStaffId) {
      const actor = await client.query(
        'SELECT id, shopify_user_id, display_name FROM staff WHERE id=$1 AND active',
        [applyingStaffId],
      );
      if (!actor.rowCount) throw new Error('当前员工账号不可用于库存调整');
      await client.query(
        `UPDATE adjustments
         SET staff_id=$2, applied_by_staff_id=$2, updated_at=now()
         WHERE id=$1`,
        [id, applyingStaffId],
      );
      adjustment.staff_id = actor.rows[0].id;
      adjustment.shopify_user_id = actor.rows[0].shopify_user_id;
      adjustment.staff_name = actor.rows[0].display_name;
    }

    const lines = await client.query(
      `SELECT al.*, i.shopify_inventory_item_gid,
              l.shopify_gid AS shopify_location_gid,
              cl.available AS current_available
       FROM adjustment_lines al
       JOIN items i ON i.id=al.item_id
       JOIN locations l ON l.id=al.location_id
       LEFT JOIN current_levels cl ON cl.item_id=al.item_id AND cl.location_id=al.location_id
       WHERE al.adjustment_id=$1 ORDER BY al.id`,
      [id],
    );
    if (!lines.rowCount) throw new Error('调整单没有商品');
    for (const line of lines.rows) {
      if (!line.shopify_inventory_item_gid || !line.shopify_location_gid) {
        throw new Error('调整单包含无法写入 Shopify 的商品或仓位');
      }
      if (adjustment.status === 'draft') {
        if (line.current_available === null || line.current_available === undefined) {
          throw new Error('当前库存不可用，请先同步商品');
        }
        line.qty_before = Number(line.current_available);
        line.qty_after = line.qty_before + Number(line.delta);
        await client.query(
          'UPDATE adjustment_lines SET qty_before=$2, qty_after=$3 WHERE id=$1',
          [line.id, line.qty_before, line.qty_after],
        );
      } else if (line.qty_before === null || line.qty_after === null) {
        throw new Error('重试信息不完整，请联系管理员');
      }
    }
    const reference = adjustment.reference_document_uri || adjustmentReference(shop, id);
    const key = adjustment.idempotency_key || idempotencyKey();
    await client.query(
      `UPDATE adjustments
       SET status='applying', reference_document_uri=$2, idempotency_key=$3,
           apply_error=NULL, updated_at=now()
       WHERE id=$1`,
      [id, reference, key],
    );
    return {
      alreadyApplied: false,
      adjustment: { ...adjustment, reference_document_uri: reference, idempotency_key: key },
      lines: lines.rows,
    };
  });
}

async function finalizeApply(id, group) {
  return transaction(async (client) => {
    const header = await client.query(
      `SELECT a.*, r.name AS reason, s.display_name AS staff_name,
              s.shopify_user_id
       FROM adjustments a
       JOIN adjustment_reasons r ON r.id=a.reason_id
       LEFT JOIN staff s ON s.id=a.staff_id
       WHERE a.id=$1 FOR UPDATE OF a`,
      [id],
    );
    if (!header.rowCount) throw new Error('调整单不存在');
    const adjustment = header.rows[0];
    if (adjustment.status === 'applied') return;
    if (adjustment.status !== 'applying') throw new Error('调整单提交状态已变化');
    const occurredAt = group.createdAt || new Date().toISOString();
    const event = await client.query(
      `INSERT INTO inventory_events
         (shopify_group_gid, occurred_at, activity, reason, app_name,
          staff_shopify_id, staff_name, reference_document_uri,
          reference_document_type, reference_document_id, source_type, raw)
       VALUES ($1,$2,'manual_adjustment',$3,'CGP Inventory',$4,$5,$6,
               'Adjustment',$7,'adjustment',$8::jsonb)
       ON CONFLICT (shopify_group_gid) DO UPDATE SET
         reason=EXCLUDED.reason, staff_name=COALESCE(EXCLUDED.staff_name, inventory_events.staff_name),
         reference_document_uri=EXCLUDED.reference_document_uri
       RETURNING id`,
      [
        group.id, occurredAt, adjustment.reason, adjustment.shopify_user_id || null,
        adjustment.staff_name || null, adjustment.reference_document_uri,
        String(adjustment.number), JSON.stringify(group),
      ],
    );
    const eventId = event.rows[0].id;
    const lines = await client.query(
      `SELECT al.*
       FROM adjustment_lines al
       WHERE al.adjustment_id=$1 ORDER BY al.id`,
      [id],
    );
    for (const line of lines.rows) {
      const delta = Number(line.delta);
      await client.query(
        `UPDATE current_levels
         SET available=$3, updated_at=now()
         WHERE item_id=$1 AND location_id=$2`,
        [line.item_id, line.location_id, line.qty_after],
      );
      await client.query(
        `INSERT INTO inventory_ledger
           (item_id, location_id, state, delta, qty_after, occurred_at,
            source_type, source_ref, reason_code, staff_id, notes, attribution,
            attributed_at, event_id, app_name, actor_name, reference_document_uri)
         VALUES ($1,$2,'available',$3,$4,$5,'external_app',$6,$7,$8,$9,
                 'matched',now(),$10,'CGP Inventory',$11,$12)`,
        [
          line.item_id, line.location_id, delta, line.qty_after, occurredAt,
          `Adjustment #${adjustment.number}`, adjustment.reason,
          adjustment.staff_id || null, adjustment.notes || null, eventId,
          adjustment.staff_name || 'CGP Inventory', adjustment.reference_document_uri,
        ],
      );
    }
    await client.query(
      `UPDATE adjustments
       SET status='applied', applied_at=$2, shopify_group_gid=$3,
           apply_error=NULL, updated_at=now()
       WHERE id=$1`,
      [id, occurredAt, group.id],
    );
  });
}

export async function applyAdjustment({ id, ctx, staffId, moveEventId, request = graphql }) {
  const adjustmentId = Number(id);
  const prepared = await prepareApply(adjustmentId, ctx.shop, staffId, moveEventId);
  if (prepared.alreadyApplied) return { alreadyApplied: true, adjustment: await getAdjustment(adjustmentId) };
  const input = buildInventoryAdjustmentInput({
    lines: prepared.lines,
    reasonName: prepared.adjustment.reason,
    referenceDocumentUri: prepared.adjustment.reference_document_uri,
  });
  let data;
  try {
    const mutation = `
      mutation ApplyInventoryAdjustment(
        $input: InventoryAdjustQuantitiesInput!,
        $idempotencyKey: String!
      ) {
        inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
          inventoryAdjustmentGroup {
            id createdAt reason referenceDocumentUri
            changes { name delta quantityAfterChange }
          }
          userErrors { field message code }
        }
      }`;
    const query = moveEventId ? mutation.replace('quantityAfterChange', 'quantityAfterChange item { id } location { id }') : mutation;
    data = await request(ctx, query, { input, idempotencyKey: prepared.adjustment.idempotency_key });
  } catch (error) {
    await q('UPDATE adjustments SET apply_error=$2, updated_at=now() WHERE id=$1',
      [adjustmentId, error.message]).catch(() => {});
    // The request left but no answer came back: the stock may or may not have
    // moved. Callers tell this apart from an outright refusal via failureKind.
    const unknown = new Error(`Shopify 请求状态未知，可安全重试：${error.message}`);
    unknown.failureKind = 'unknown';
    throw unknown;
  }
  const payload = data.inventoryAdjustQuantities;
  if (payload.userErrors?.length) {
    const message = payload.userErrors.map((error) =>
      `${error.code || 'ERROR'}: ${error.message}`).join('；');
    await q(
      `UPDATE adjustments
       SET status=CASE WHEN move_event_id IS NULL THEN 'draft' ELSE 'archived' END,
           archived_at=CASE WHEN move_event_id IS NULL THEN archived_at ELSE now() END,
           apply_error=$2, idempotency_key=$3, updated_at=now()
       WHERE id=$1`,
      [adjustmentId, message, idempotencyKey()],
    );
    const rejected = new Error(message);
    rejected.failureKind = 'rejected';
    throw rejected;
  }
  if (!payload.inventoryAdjustmentGroup?.id) {
    const empty = new Error('Shopify 没有返回调整记录');
    empty.failureKind = 'unknown';
    throw empty;
  }
  if (moveEventId) {
    const changes = payload.inventoryAdjustmentGroup.changes?.filter(x => x.name === 'available') || [];
    if (changes.length !== prepared.lines.length || !prepared.lines.every(line => changes.some(x =>
      x.item?.id === line.shopify_inventory_item_gid && x.location?.id === line.shopify_location_gid &&
      x.delta === line.delta && x.quantityAfterChange === line.qty_after))) {
      // Shopify may leave quantityAfterChange null even after applying all legs.
      // Preserve the group identity for history matching. Do not resubmit.
      const unconfirmed = new Error('调仓结果待核对');
      unconfirmed.failureKind = 'unconfirmed';
      unconfirmed.expectedGroup = payload.inventoryAdjustmentGroup.id;
      unconfirmed.missingAfter = changes.some(x => x.quantityAfterChange == null);
      throw unconfirmed;
    }
  }
  await finalizeApply(adjustmentId, payload.inventoryAdjustmentGroup);
  return { alreadyApplied: false, adjustment: await getAdjustment(adjustmentId) };
}

export async function archiveAdjustment(id) {
  const result = await q(
    `UPDATE adjustments
     SET status='archived', archived_at=now(), updated_at=now()
     WHERE id=$1 AND status IN ('draft','applied')
     RETURNING id`,
    [Number(id)],
  );
  if (!result.rowCount) throw new Error('该调整单当前不能归档');
}

export async function createAdjustmentReason(input) {
  const name = String(input.name || '').trim().slice(0, 120);
  const direction = ['in', 'out', 'any'].includes(input.direction) ? input.direction : 'any';
  if (!name) throw new Error('原因名称不能为空');
  const result = await q(
    `INSERT INTO adjustment_reasons (name, direction, active, position)
     VALUES ($1,$2,true,(SELECT COALESCE(max(position),0)+1 FROM adjustment_reasons))
     RETURNING *`,
    [name, direction],
  );
  return result.rows[0];
}

export async function updateAdjustmentReason(id, input) {
  const name = String(input.name || '').trim().slice(0, 120);
  const direction = ['in', 'out', 'any'].includes(input.direction) ? input.direction : 'any';
  if (!name) throw new Error('原因名称不能为空');
  const result = await q(
    `UPDATE adjustment_reasons
     SET name=$2, direction=$3, active=$4
     WHERE id=$1 RETURNING *`,
    [Number(id), name, direction, input.active !== false],
  );
  if (!result.rowCount) throw new Error('原因不存在');
  return result.rows[0];
}

// Partial update: only the fields present in the payload are written, so the
// simplified settings form (name + active) never wipes other columns.
export async function updateStaff(id, input) {
  const displayName = String(input.displayName || '').trim().slice(0, 120);
  if (!displayName) throw new Error('员工名称不能为空');
  const sets = ['display_name=$2'];
  const params = [Number(id), displayName];
  if (input.employeeCode !== undefined) {
    params.push(String(input.employeeCode || '').trim().slice(0, 60) || null);
    sets.push(`employee_code=$${params.length}`);
  }
  if (input.active !== undefined) {
    params.push(Boolean(input.active));
    sets.push(`active=$${params.length}`);
  }
  const result = await q(
    `UPDATE staff SET ${sets.join(', ')} WHERE id=$1
     RETURNING id, shopify_user_id, employee_code, display_name, role, active`,
    params,
  );
  if (!result.rowCount) throw new Error('员工不存在');
  return result.rows[0];
}

export async function createStaff(input) {
  const displayName = String(input.displayName || '').trim().slice(0, 120);
  const employeeCode = String(input.employeeCode || '').trim().slice(0, 60) || null;
  if (!displayName) throw new Error('员工名称不能为空');
  const result = await q(
    `INSERT INTO staff (display_name, employee_code, role, active)
     VALUES ($1,$2,'member',true)
     RETURNING id, shopify_user_id, employee_code, display_name, role, active`,
    [displayName, employeeCode],
  );
  return result.rows[0];
}

export async function adjustmentsCsv(filters = {}) {
  const params = [];
  const where = adjustmentFilters(filters, params);
  const result = await q(
    `SELECT COALESCE(a.display_number, 'A' || lpad(a.number::text, 4, '0') || '-' || to_char(a.created_at, 'YYMMDD')) AS adjustment_number,
            a.status, a.created_at, a.applied_at, r.name AS reason,
            login.display_name AS login_account,
            participants.recorded_by_name, participants.handled_by_names, a.notes,
            l.name AS location, i.barcode, i.sku, i.vendor,
            i.product_title, i.variant_title,
            al.qty_before, al.delta, al.qty_after
     FROM adjustments a
     LEFT JOIN adjustment_reasons r ON r.id=a.reason_id
     LEFT JOIN staff login ON login.id=a.staff_id
     LEFT JOIN LATERAL (
       SELECT
         max(display_name_snapshot) FILTER (WHERE role='recorded_by') AS recorded_by_name,
         string_agg(display_name_snapshot, ', ' ORDER BY id)
           FILTER (WHERE role='handled_by') AS handled_by_names
       FROM adjustment_participants ap
       WHERE ap.adjustment_id=a.id
     ) participants ON true
     JOIN adjustment_lines al ON al.adjustment_id=a.id
     JOIN items i ON i.id=al.item_id
     JOIN locations l ON l.id=al.location_id
     WHERE ${where}
     ORDER BY a.created_at DESC, a.id DESC, al.id`,
    params,
  );
  const headers = [
    'Adjustment', 'Status', 'Created at', 'Applied at', 'Reason',
    'Shopify account', 'Recorded by', 'Handled by', 'Notes', 'Location',
    'Barcode', 'SKU', 'Brand', 'Product', 'Variant', 'Before', 'Delta', 'After',
  ];
  return [
    headers.map(csvCell).join(','),
    ...result.rows.map((row) => [
      row.adjustment_number, row.status, row.created_at?.toISOString?.() || row.created_at,
      row.applied_at?.toISOString?.() || row.applied_at, row.reason,
      row.login_account, row.recorded_by_name, row.handled_by_names, row.notes,
      row.location, row.barcode, row.sku, row.vendor, row.product_title,
      row.variant_title, row.qty_before, row.delta, row.qty_after,
    ].map(csvCell).join(',')),
  ].join('\r\n');
}

// ---- Virtual stock register -------------------------------------------------
// "Virtual stock" is inventory the shop can supply but does not physically hold
// as that SKU (B-Stock listings, units taken out of a larger kit, supplier
// stock). It is created with the 'Virtual stock adjustment' reason and must be
// revoked when the real unit sells or the item is discontinued. Until now the
// only trace was the note text, so 500+ units were left outstanding with no way
// to review them. The register is derived from the ledger: the net of every
// virtual-stock adjustment per item+location.
export const VIRTUAL_STOCK_REASON = 'Virtual stock adjustment';

// The External Warehouse holds no physical stock — anything sellable there is
// virtual: the listing shows availability and the unit is ordered from the
// supplier (or pulled out of a larger kit) once a customer buys. So the
// register is simply "what currently has stock in that warehouse"; no ledger
// analysis is needed or wanted.
export const DEFAULT_VIRTUAL_LOCATION = 'External Warehouse';

export async function virtualStockLocations() {
  const result = await q(`SELECT id, name FROM locations WHERE active ORDER BY
    (name = $1) DESC, name`, [DEFAULT_VIRTUAL_LOCATION]);
  return result.rows;
}

export async function listVirtualStock({ term = '', locationId = null } = {}) {
  const params = [];
  let locationClause;
  if (locationId) {
    params.push(Number(locationId));
    locationClause = `l.id = $${params.length}`;
  } else {
    params.push(DEFAULT_VIRTUAL_LOCATION);
    locationClause = `l.name = $${params.length}`;
  }
  let search = '';
  const clean = String(term || '').trim().slice(0, 80);
  if (clean) {
    params.push(`%${clean}%`);
    search = `AND (i.product_title ILIKE $${params.length} OR i.variant_title ILIKE $${params.length}
      OR i.sku ILIKE $${params.length} OR i.barcode ILIKE $${params.length})`;
  }
  const result = await q(`
    SELECT i.id AS item_id, i.product_title, i.variant_title, i.sku, i.barcode, i.source,
           l.id AS location_id, l.name AS location,
           cl.available::int AS virtual_qty, cl.updated_at,
           note.occurred_at AS last_at, note.notes AS last_note,
           note.adjustment_id AS last_adjustment_id,
           note.display_number AS last_adjustment_number
    FROM current_levels cl
    JOIN items i ON i.id = cl.item_id
    JOIN locations l ON l.id = cl.location_id
    LEFT JOIN LATERAL (
      SELECT lg.occurred_at, lg.notes, adj.id AS adjustment_id, adj.display_number
      FROM inventory_ledger lg
      LEFT JOIN inventory_events e ON e.id = lg.event_id
      LEFT JOIN adjustments adj ON adj.shopify_group_gid = e.shopify_group_gid
      WHERE lg.item_id = cl.item_id AND lg.location_id = cl.location_id
        AND lg.reason_code = $${params.length + 1}
      ORDER BY lg.occurred_at DESC, lg.id DESC LIMIT 1
    ) note ON true
    WHERE ${locationClause} AND cl.available > 0
      AND i.status <> 'deleted' ${search}
    ORDER BY cl.available DESC, i.product_title
    LIMIT 1000`, [...params, VIRTUAL_STOCK_REASON]);
  return result.rows;
}

// Build a draft that reverses the outstanding virtual quantity. A draft (not a
export const REVERSAL_REASON = 'Reversal';

// One-click reversal: build an editable DRAFT whose lines negate an applied
// adjustment, linked to the original so it shows as reversed and a second
// reversal is blocked. Nothing touches Shopify until the draft is submitted.
export async function buildReversalDraft({ adjustmentId, staffId, recordedBy, handledBy = [] }) {
  const id = Number(adjustmentId);
  const header = await q(
    `SELECT a.id, a.status, a.display_number, a.number, a.move_event_id FROM adjustments a WHERE a.id=$1`, [id]);
  if (!header.rowCount) throw new Error('调整单不存在');
  const original = header.rows[0];
  if (original.move_event_id) throw new Error('双仓调仓单不能用单仓撤销，请分别核对两仓');
  if (original.status !== 'applied') throw new Error('只有已提交的调整单可以撤销');
  const existing = await q(
    `SELECT id, display_number, status FROM adjustments
     WHERE reversal_of_adjustment_id=$1 AND status <> 'archived' ORDER BY id LIMIT 1`, [id]);
  if (existing.rowCount) {
    const found = existing.rows[0];
    throw new Error(`该调整单已有撤销单 ${found.display_number || `#${found.id}`}，请先处理或归档它`);
  }
  const lines = await q(
    `SELECT al.item_id, al.location_id, al.delta, i.status AS item_status,
            i.product_title, i.barcode, i.sku
     FROM adjustment_lines al JOIN items i ON i.id=al.item_id
     WHERE al.adjustment_id=$1 ORDER BY al.id`, [id]);
  if (!lines.rowCount) throw new Error('原调整单没有商品明细，无法撤销');
  const dead = lines.rows.filter((line) => line.item_status === 'deleted');
  if (dead.length) {
    const names = dead.map((line) => line.product_title || line.barcode || line.sku).join('、');
    throw new Error(`原单包含已从 Shopify 删除的商品（${names}），无法生成撤销单`);
  }
  let reason = await q(
    `SELECT id FROM adjustment_reasons WHERE name=$1`, [REVERSAL_REASON]);
  if (!reason.rowCount) {
    reason = await q(
      `INSERT INTO adjustment_reasons (name, direction, active, position)
       VALUES ($1, 'any', true, (SELECT COALESCE(max(position),0)+1 FROM adjustment_reasons))
       RETURNING id`, [REVERSAL_REASON]);
  } else {
    await q(`UPDATE adjustment_reasons SET active=true, direction='any' WHERE id=$1`,
      [reason.rows[0].id]);
  }
  const originalNumber = original.display_number
    || `A${String(original.number).padStart(4, '0')}`;
  // Default the people to whoever the original adjustment named — a better
  // guess than the login account, and the draft is editable before submitting.
  let people = { recordedBy, handledBy };
  if (!recordedBy) {
    const previous = await q(
      `SELECT role, staff_id, display_name_snapshot AS name
       FROM adjustment_participants WHERE adjustment_id=$1`, [id]);
    const recorded = previous.rows.find((row) => row.role === 'recorded_by');
    people = {
      recordedBy: recorded ? { staffId: recorded.staff_id, name: recorded.name } : null,
      handledBy: handledBy.length
        ? handledBy
        : previous.rows.filter((row) => row.role === 'handled_by')
          .map((row) => ({ staffId: row.staff_id, name: row.name })),
    };
  }
  const draftId = await saveAdjustmentDraft({
    input: {
      locationId: lines.rows[0].location_id,
      reasonId: reason.rows[0].id,
      notes: `Reversal of ${originalNumber}`,
      lines: lines.rows.map((line) => ({ itemId: line.item_id, delta: -line.delta })),
      ...people,
      handledBy: people.handledBy?.length ? people.handledBy : [people.recordedBy].filter(Boolean),
    },
    staffId,
  });
  await q('UPDATE adjustments SET reversal_of_adjustment_id=$2, updated_at=now() WHERE id=$1',
    [draftId, id]);
  return draftId;
}

// direct write) keeps the existing review-then-apply safeguard.
export async function buildVirtualStockRevokeDraft({ entries, staffId, recordedBy, handledBy = [] }) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('请选择要撤销的虚拟库存');
  const reason = await q('SELECT id FROM adjustment_reasons WHERE name = $1', [VIRTUAL_STOCK_REASON]);
  if (!reason.rowCount) throw new Error(`找不到「${VIRTUAL_STOCK_REASON}」原因，请先在设置中添加`);
  const all = await listVirtualStock({});
  const byKey = new Map(all.map((row) => [`${row.item_id}:${row.location_id}`, row]));
  const byLocation = new Map();
  for (const entry of entries) {
    const row = byKey.get(`${Number(entry.itemId)}:${Number(entry.locationId)}`);
    if (!row || !row.virtual_qty) continue;
    if (!byLocation.has(row.location_id)) byLocation.set(row.location_id, []);
    byLocation.get(row.location_id).push(row);
  }
  if (!byLocation.size) throw new Error('所选项目没有待撤销的虚拟库存');
  const created = [];
  for (const [locationId, rows] of byLocation) {
    const id = await saveAdjustmentDraft({
      input: {
        locationId,
        reasonId: reason.rows[0].id,
        notes: `撤销虚拟库存：${rows.map((r) => `${r.sku || r.barcode || r.product_title} ${-r.virtual_qty}`).join('、')}`,
        lines: rows.map((r) => ({ itemId: r.item_id, delta: -r.virtual_qty })),
        recordedBy,
        handledBy: handledBy.length ? handledBy : [recordedBy].filter(Boolean),
      },
      staffId,
    });
    created.push({ id, locationId, lines: rows.length });
  }
  return created;
}
