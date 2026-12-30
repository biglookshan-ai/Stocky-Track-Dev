// A Shopify transfer of committed order lines is not a stock transfer of
// physical parts. Only the latter can require a compensating adjustment.
export const UK = 'gid://shopify/Location/43451853';
export const CN = 'gid://shopify/Location/37034445';
const legacyApp = '1215218';
const shopifyWeb = '1830279';
const variant = (id) => 'gid://shopify/ProductVariant/' + id;
const list = (raw) => {
  if (raw == null) return [];
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(data)) throw Error('Invalid recipe');
  return data;
};
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const code = (loc) => (loc === UK ? 'UK' : loc === CN ? 'CN' : loc.split('/').pop());
const warehouse = (loc) => (loc === UK ? 'CineGearPro Shop' : loc === CN ? 'CN Warehouse' : code(loc));
export const issue = (r, reason) => {
  if (!r.issues.includes(reason)) r.issues.push(reason);
};
function lineIssue(r, line, reason) {
  issue(r, reason);
  line.problems ??= [];
  if (!line.problems.includes(reason)) line.problems.push(reason);
}
export function baseReceipt(event) {
  return {
    eventId: String(event.id),
    orderName: 'Order ' + event.order_id,
    at: event.occurred_at,
    actor: event.staff_name || event.app_name || 'Shopify',
    route: '仓库待核对',
    lines: [],
    issues: [],
    adjustments: [],
  };
}
function recipeMap(parts, ordered) {
  const map = new Map();
  for (const part of parts) {
    const qty = Number(ordered ? part.quantity_in_bundle : part.quantity);
    const id = variant(part.variant_id);
    if (
      !/^[1-9]\d{0,15}$/.test(String(part.variant_id)) ||
      !Number.isSafeInteger(Number(part.variant_id)) ||
      !positive(qty) ||
      map.has(id)
    )
      throw Error('Ambiguous components');
    map.set(id, { id, qty, sku: part.sku, title: part.title, barcode: part.barcode });
  }
  return map;
}
// SKU is a label, never a stock key. Keep the original line IDs even when
// Shopify posts one pair of balances for several lines of the same variant.
function orderGroups(products, fail) {
  const groups = [],
    byItem = new Map(),
    ids = new Set();
  for (const [i, p] of products.entries()) {
    const v = p.variant,
      item = v?.inventoryItem?.id;
    const row = { id: p.id, no: String(i + 1), qty: p.quantity };
    if (!/^gid:\/\/shopify\/LineItem\/[1-9]\d*$/.test(p.id) || ids.has(p.id) || !positive(row.qty))
      fail('原订单行编号重复、缺失或数量无效');
    ids.add(p.id);
    const g = item && byItem.get(item);
    if (!g) {
      const next = { p, rows: [row], qty: p.quantity };
      groups.push(next);
      if (item) byItem.set(item, next);
      continue;
    }
    if (
      !p.sku ||
      p.sku !== g.p.sku ||
      !v.id ||
      v.id !== g.p.variant.id ||
      v.barcode !== g.p.variant.barcode ||
      !v.inventoryItem.tracked ||
      JSON.stringify(v.recipe) !== JSON.stringify(g.p.variant.recipe)
    )
      fail('重复商品的选项、SKU 或套装配方不一致');
    g.rows.push(row);
    g.qty += p.quantity;
    if (!positive(g.qty)) fail('重复商品合计数量无效');
  }
  return groups;
}

function matchesTimeline(t, groups, items, separateOnly = false) {
  const ids = t.moved_line_item_ids,
    entries = t.list_item_content;
  if (
    !Array.isArray(ids) ||
    !Array.isArray(entries) ||
    (!ids.length && !separateOnly) ||
    !entries.length ||
    ids.some((id) => !Number.isSafeInteger(Number(id)) || !/^[1-9]\d*$/.test(String(id)))
  )
    return false;
  const selected = new Set(ids.map((id) => 'gid://shopify/LineItem/' + id));
  if (selected.size !== ids.length || entries.some((x) => !positive(x?.quantity))) return false;
  let matched = 0,
    used = 0;
  for (const line of items) {
    const group = groups.find((g) => g.rows[0].no === line.no);
    const rows = separateOnly ? group.rows : group.rows.filter((x) => selected.has(x.id));
    const quantities = entries
      .filter((x) => x.sku === line.sku)
      .map((x) => x.quantity)
      .sort((a, b) => a - b);
    if (
      !rows.length ||
      !quantities.length ||
      items.some((x) => x !== line && x.sku === line.sku) ||
      quantities.reduce((s, n) => s + n, 0) !== line.moved
    )
      return false;
    const limits = rows.map((x) => x.qty).sort((a, b) => a - b);
    // The API can send one combined SKU or one quantity per selected ID.
    // Only the total is used. Never guess which identical line supplied it.
    if (quantities.length === 1) {
      if (line.moved < rows.length || line.moved > limits.reduce((s, n) => s + n, 0)) return false;
    } else if (quantities.length !== limits.length || quantities.some((n, i) => n > limits[i])) return false;
    matched += rows.length;
    used += quantities.length;
    if (group.rows.length > 1) line.selected = rows.map((x) => x.no);
  }
  return (separateOnly ? matched === items.length : matched === ids.length) && used === entries.length;
}

// If a move is posted in several legs, require a complete, contiguous chain
// in each state. The final balance must be unique even if rows arrive reversed.
function pairedMove(postings, from, to, line, maxRows) {
  if (
    !from ||
    !to ||
    from === to ||
    !postings.length ||
    postings.some(
      (x) =>
        x.reason !== 'fulfillment_location_changed' ||
        x.attribution !== 'shopifyql' ||
        x.variant !== line.variantId ||
        !Number.isSafeInteger(x.after) ||
        (x.state === 'committed' && x.after < 0),
    )
  )
    return null;
  let counted = 0,
    amounts;
  const moves = [];
  for (const loc of [from, to])
    for (const state of ['available', 'committed']) {
      const sign = (loc === from ? 1 : -1) * (state === 'available' ? 1 : -1);
      const rows = postings
        .filter((x) => x.loc === loc && x.state === state)
        .sort((a, b) => sign * (a.after - b.after));
      if (
        !rows.length ||
        rows.length > maxRows ||
        rows.some((x, i) => !positive(sign * x.delta) || (i > 0 && rows[i - 1].after + x.delta !== x.after))
      )
        return null;
      const sizes = rows.map((x) => sign * x.delta).sort((a, b) => a - b);
      if (amounts && (amounts.length !== sizes.length || sizes.some((n, i) => n !== amounts[i]))) return null;
      amounts = sizes;
      counted += rows.length;
      if (state === 'available')
        moves.push({
          location: code(loc),
          delta: sign * sizes.reduce((s, n) => s + n, 0),
          after: rows.at(-1).after,
        });
    }
  return counted === postings.length && positive(moves[0].delta) && moves[0].delta <= line.qty ? moves : null;
}

function purchaseLocation(line, purchased, at) {
  const rows = purchased.filter((x) => x.item === line.item);
  const loc = rows[0]?.loc;
  if (
    ![UK, CN].includes(loc) ||
    rows.some(
      (x) =>
        x.variant !== line.variantId ||
        x.loc !== loc ||
        !x.event ||
        x.event !== rows[0].event ||
        x.attribution !== 'shopifyql' ||
        !(ms(x.at) < ms(at)),
    )
  )
    return;
  const sizes = (state, sign) =>
    rows
      .filter((x) => x.state === state)
      .map((x) => sign * x.delta)
      .sort((a, b) => a - b);
  const sold = sizes('available', -1),
    reserved = sizes('committed', 1);
  if (
    sold.length > (line.rows?.length || 1) ||
    rows.length !== sold.length * 2 ||
    sold.length !== reserved.length ||
    sold.some((n, i) => !positive(n) || n !== reserved[i]) ||
    sold.reduce((s, n) => s + n, 0) !== line.qty
  )
    return;
  return loc;
}

// A separate line added after checkout has its own commitment. Prove the
// addition and its first full transfer independently. Never treat an edited
// parent, a recipe component, a removal or a quantity change as an add-on.
function independentAdditions(r, order, groups, audit, parents, parts) {
  const edits = audit.filter((a) => a.reason === 'order_edited');
  if (!edits.length) return null;
  const added = new Set();
  for (const item of new Set(edits.map((a) => a.item))) {
    const group = groups.find((g) => g.p.variant?.inventoryItem?.id === item);
    if (!item || !group || group.rows.length !== 1) return null;
    const { p } = group;
    const line = r.lines.find((l) => l.no === group.rows[0].no);
    if (
      !line?.sku ||
      !line.variantId ||
      !p.variant.inventoryItem.tracked ||
      !p.requiresShipping ||
      line.qty !== p.currentQuantity ||
      line.qty !== p.unfulfilledQuantity ||
      parents.has(line.no) ||
      parts.has(line.variantId) ||
      r.lines.some((l) => l !== line && (l.sku === line.sku || l.variantId === line.variantId))
    )
      return null;
    const rows = audit.filter((a) => a.item === item || a.variant === line.variantId);
    const pair = rows.filter((a) => a.reason === 'order_edited');
    if (
      pair.length !== 2 ||
      rows.some(
        (a) =>
          a.item !== item ||
          a.variant !== line.variantId ||
          !['order_edited', 'fulfillment_location_changed'].includes(a.reason),
      ) ||
      pair.some(
        (a) =>
          a.app !== shopifyWeb ||
          !Number.isSafeInteger(a.after) ||
          (a.state === 'committed' && a.after < line.qty) ||
          ms(a.at) !== ms(pair[0].at) ||
          !(ms(a.at) >= ms(order.createdAt)),
      ) ||
      audit.some((a) => a.event === pair[0].event && a.reason !== 'order_edited')
    )
      return null;
    const transfers = rows
      .filter((a) => a.reason === 'fulfillment_location_changed')
      .sort((a, b) => ms(a.at) - ms(b.at));
    const first = transfers[0];
    if (
      !first ||
      !(ms(first.at) <= ms(r.at)) ||
      !audit.some((a) => a.reason === 'purchase' && ms(a.at) < ms(pair[0].at))
    )
      return null;
    const origin = purchaseLocation(line, pair, first.at);
    if (!origin) return null;
    let from = origin;
    let previous = ms(pair[0].at);
    for (const event of new Set(transfers.map((a) => a.event))) {
      const batch = transfers.filter((a) => a.event === event);
      const to = from === UK ? CN : UK;
      if (
        !event ||
        !(ms(batch[0].at) > previous) ||
        batch.some((a) => ms(a.at) !== ms(batch[0].at)) ||
        pairedMove(batch, from, to, line, 1)?.[0].delta !== line.qty
      )
        return null;
      previous = ms(batch[0].at);
      from = to;
    }
    added.add(line);
  }
  return added;
}

// Check the original component debit independently of any ordinary purchase.
// Bundles.app can debit a shared component once in total or once per kit.
// Every debit must have its own matching available/on_hand pair.
function matchDebits(r, part, debits, order) {
  const rows = debits.filter((a) => a.variant === part.variantId);
  const expected = new Map(),
    pairs = new Map();
  let maxPairs = 0;
  for (const term of part.terms) {
    const parent = r.lines.find((l) => l.no === term.parent);
    if (!parent?.origin || !positive(term.qty)) return false;
    maxPairs += parent.rows?.length || 1;
    expected.set(parent.origin, (expected.get(parent.origin) || 0) + term.qty);
  }
  if (!rows[0]?.item || rows.length > maxPairs * 2 || !positive(part.qty)) return false;
  for (const a of rows) {
    if (
      !a.event ||
      a.item !== rows[0].item ||
      !expected.has(a.loc) ||
      !positive(-a.delta) ||
      a.reason !== 'correction' ||
      a.attribution !== 'shopifyql' ||
      !(ms(a.at) < ms(r.at) && ms(a.at) >= ms(order.createdAt))
    )
      return false;
    const key = a.event + '|' + a.loc;
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key).push(a);
  }
  for (const pair of pairs.values()) {
    const a = pair[0];
    if (
      pair.length !== 2 ||
      !['available', 'on_hand'].every((state) => pair.some((x) => x.state === state && x.delta === a.delta))
    )
      return false;
    expected.set(a.loc, expected.get(a.loc) + a.delta);
  }
  if ([...expected.values()].some((n) => n !== 0)) return false;
  part.item = rows[0].item;
  return true;
}

function describeMove(event, order, audit) {
  const r = baseReceipt(event);
  const fail = (reason) => issue(r, reason);
  const active = audit.filter((a) => a.event === r.eventId);
  const moved = active.filter((a) => a.state === 'available');
  const from = moved.find((a) => a.delta > 0)?.loc,
    to = moved.find((a) => a.delta < 0)?.loc;
  r.from = from;
  r.to = to;
  if (from && to) r.route = warehouse(from) + ' → ' + warehouse(to);
  if (!from || !to || from === to || ![UK, CN].includes(from) || ![UK, CN].includes(to))
    fail('调仓仓库不完整或不属于 UK 与 CN');
  if (!order || order.id !== 'gid://shopify/Order/' + event.order_id) {
    fail('未能核对 Shopify 订单');
    return r;
  }
  r.orderName = order.name;
  if (!/^#CGP\d+$/.test(r.orderName)) fail('请核对订单编号');
  let recipes = [];
  try {
    recipes = list(order.kits?.jsonValue);
  } catch {
    fail('无法读取下单时套装明细');
  }
  const products = order.lineItems.nodes;
  const groups = orderGroups(products, fail);
  const seen = new Set();
  const components = new Map();
  const purchased = audit.filter((a) => a.reason === 'purchase' && a.event !== r.eventId);
  const mixed = event.mixed_moves === true;
  for (const { p, rows, qty } of groups) {
    const v = p.variant,
      item = v?.inventoryItem?.id;
    const postings = item ? active.filter((a) => a.item === item) : [];
    const line = {
      no: rows[0].no,
      title: p.title,
      sku: p.sku,
      barcode: v?.barcode,
      qty,
      moved: 0,
      source: '本次未调仓',
      moves: [],
      variantId: v?.id,
      item,
    };
    r.lines.push(line);
    if (rows.length > 1) {
      line.rows = rows;
      if (!mixed) lineIssue(r, line, '重复商品行合并功能启用前的调仓，请核对原记录');
    }
    if (postings.length) {
      seen.add(item);
      const moves = pairedMove(postings, from, to, line, rows.length);
      if (!moves) {
        line.moved = null;
        line.source = '待核对';
        lineIssue(r, line, '订单行重复或两仓占用流水不完整');
      } else {
        line.moves = moves;
        line.moved = moves[0].delta;
        line.source = 'Shopify 自动处理';
      }
    }
    const ordered = recipes.filter((x) => String(x?.bundle_variant_id) === v?.id?.split('/').pop());
    if (!ordered.length && !v?.recipe && !/^PK\d/i.test(v?.barcode || '')) continue;
    let parts, current;
    try {
      current = recipeMap(list(v?.recipe?.jsonValue), false);
      // Duplicated kit metadata is valid only for identical full recipes
      // repeated exactly once per actual instance of the order line.
      if (rows.length > 1 && current.size && ordered.length === rows.length * current.size) {
        for (const c of current.values()) {
          const same = ordered.filter((x) => variant(x.variant_id) === c.id);
          if (
            same.length !== rows.length ||
            same.some((x) => x.sku !== same[0].sku || Number(x.quantity_in_bundle) !== c.qty)
          )
            throw Error('Repeated recipe mismatch');
        }
        parts = recipeMap(
          [...current.keys()].map((id) => ordered.find((x) => variant(x.variant_id) === id)),
          true,
        );
      } else parts = recipeMap(ordered, true);
    } catch {
      lineIssue(r, line, '套装组件或用量不明确');
      continue;
    }
    if (
      !parts.size ||
      current.size !== parts.size ||
      [...parts.values()].some((x) => current.get(x.id)?.qty !== x.qty)
    )
      lineIssue(r, line, '下单时与当前套装清单缺失或不一致');
    for (const [j, part] of [...parts.values()].entries()) {
      const term = {
        parent: line.no,
        sku: line.sku,
        per: part.qty,
        qty: part.qty * line.qty,
        moved: line.moved == null ? null : part.qty * line.moved,
      };
      let entry = components.get(part.id);
      if (!entry) {
        entry = {
          no: line.no + '.' + (j + 1),
          part: true,
          parent: line.no,
          title: part.title || part.sku,
          sku: part.sku,
          barcode: part.barcode,
          variantId: part.id,
          qty: 0,
          moved: 0,
          terms: [],
          moves: [],
        };
        components.set(part.id, entry);
        r.lines.push(entry);
      } else if (
        entry.sku !== part.sku ||
        !entry.sku ||
        (entry.barcode && part.barcode && entry.barcode !== part.barcode)
      )
        lineIssue(r, entry, '共用组件的 SKU 或条码不一致');
      entry.terms.push(term);
      entry.qty += term.qty;
      entry.moved = entry.moved == null || term.moved == null ? null : entry.moved + term.moved;
      entry.source = entry.moved === 0 ? '本次未调仓' : '待核对';
    }
  }
  const parents = new Set([...components.values()].flatMap((c) => c.terms.map((t) => t.parent)));
  for (const part of components.values()) {
    const direct = r.lines.find((l) => !l.part && l.variantId === part.variantId);
    if (direct) {
      part.direct = direct.no;
      direct.component = part.no;
      if (parents.has(direct.no)) lineIssue(r, part, '订单内存在嵌套套装，需检查组件层级');
    }
    if ((direct || part.terms.length > 1) && !mixed) lineIssue(r, part, '组件在多处出现，需核对分摊');
  }
  if (active.some((a) => !seen.has(a.item)) || !seen.size) fail('调仓流水与订单商品不匹配');
  // Check the independent order timeline as well as the two-sided ledger.
  const events = order.events.nodes.filter((x) => x.action === 'fulfillment_order_moved');
  const matches = events.filter((x) => Math.abs(ms(x.createdAt) - ms(r.at)) <= 2000);
  const timeline = matches[0]?.arguments?.[0];
  const items = r.lines.filter((x) => !x.part && x.moved);
  const parts = r.lines.filter((x) => x.part && x.moved);
  const added =
    event.edited_moves === true && !r.issues.length
      ? independentAdditions(r, order, groups, audit, parents, components)
      : null;
  // Some Shopify timeline entries omit IDs on a separate add-on move.
  // This fallback only explains an already posted, read-only move. It can
  // never authorise a component adjustment, even in a reconstructed step.
  const separateOnly =
    !!added &&
    !parts.length &&
    items.length > 0 &&
    audit.every(
      (a) =>
        a.app === legacyApp ||
        ['purchase', 'fulfillment_location_changed', 'order_edited'].includes(a.reason),
    ) &&
    items.every((l) => added.has(l)) &&
    Array.isArray(timeline?.moved_line_item_ids) &&
    !timeline.moved_line_item_ids.length &&
    !order.cancelledAt &&
    order.displayFulfillmentStatus === 'UNFULFILLED';
  if (
    matches.length !== 1 ||
    !timeline ||
    'gid://shopify/Location/' + timeline.origin_location_id !== from ||
    'gid://shopify/Location/' + timeline.destination_location_id !== to ||
    timeline.total_quantity !== items.reduce((n, x) => n + x.moved, 0) ||
    !matchesTimeline(timeline, groups, items, separateOnly)
  )
    fail('订单时间线与调仓流水不唯一或不一致');
  if (recipes.some((x) => !products.some((p) => p.variant?.id === variant(x?.bundle_variant_id))))
    fail('原套装不在当前订单中');
  r.notes = [];
  if (added && !r.issues.length) {
    r.addedSkus = items.filter((l) => added.has(l)).map((l) => l.sku);
    if (r.addedSkus.length) r.notes.push('已核对追加商品 · ' + r.addedSkus.join('、'));
    if (separateOnly) {
      r.separateOnly = true;
      r.notes.push('仅移动追加商品，按双仓流水核对，未调整套装组件');
    }
  }
  for (const line of r.lines) {
    const label = line.sku || '第 ' + line.no + ' 行';
    if (line.rows) {
      r.notes.push(
        '重复商品 ' +
          label +
          ' · 第 ' +
          line.rows.map((x) => x.no).join('、') +
          ' 行合计 ' +
          line.qty +
          ' 件，本次' +
          (line.moved == null ? '数量待核对' : '调仓 ' + line.moved + ' 件'),
      );
    }
    if (line.terms?.length > 1) {
      const terms = line.terms.map((t) => {
        const parent = r.lines.find((p) => p.no === t.parent);
        return (t.sku || '第 ' + t.parent + ' 行') + ' ' + (parent.moved ?? '?') + ' 套 × ' + t.per;
      });
      r.notes.push(
        '共用组件 ' + label + ' · ' + terms.join(' + ') + ' = ' + (line.moved ?? '?') + ' 件（合并计算）',
      );
    }
    if (line.direct) {
      const direct = r.lines.find((l) => l.no === line.direct);
      r.notes.push(
        '组件另售 ' +
          label +
          ' · Shopify 独立行 ' +
          (direct.moved ?? '?') +
          ' 件，套装内 ' +
          (line.moved ?? '?') +
          ' 件，分开核对',
      );
    }
  }
  const debits = audit.filter((a) => a.app === legacyApp);
  if (debits.length && !recipes.length) fail('有套装扣减，缺少原订单组件表');
  if (!parts.length) {
    if (order.displayFulfillmentStatus === 'PARTIALLY_FULFILLED')
      r.notes.push('部分发货 · 请核对本次实际调动的未发商品');
    return r;
  }
  if (products.some((p) => p.requiresShipping && !p.variant?.inventoryItem?.tracked))
    fail('订单含有无法核对的库存项');
  if (order.cancelledAt) fail('订单已取消，请核对取消及库存退回流水');
  if (order.displayFulfillmentStatus === 'FULFILLED') fail('订单已发货，请核对履约流水');
  else if (
    order.displayFulfillmentStatus === 'PARTIALLY_FULFILLED' ||
    products.some((p) => p.requiresShipping && p.unfulfilledQuantity < p.currentQuantity)
  ) {
    const message = '订单已部分发货，请核对剩余未发数量';
    fail(message);
    for (const g of groups) {
      if (
        g.rows.some((x) => {
          const p = products[Number(x.no) - 1];
          return p.requiresShipping && p.unfulfilledQuantity < p.currentQuantity;
        })
      )
        lineIssue(
          r,
          r.lines.find((l) => l.no === g.rows[0].no),
          message,
        );
    }
  } else if (order.displayFulfillmentStatus !== 'UNFULFILLED') fail('订单履约状态异常，需核对未发数量');
  if (
    products.some(
      (p) =>
        p.currentQuantity !== p.quantity ||
        (p.requiresShipping &&
          (!Number.isSafeInteger(p.unfulfilledQuantity) || p.unfulfilledQuantity > p.currentQuantity)),
    )
  )
    fail('订单商品或数量已修改，请核对原始扣减');
  if (
    audit.some(
      (a) =>
        !['purchase', 'fulfillment_location_changed'].includes(a.reason) &&
        a.app !== legacyApp &&
        !(added && a.reason === 'order_edited'),
    )
  )
    fail('本单还有其他库存操作');
  // The initial location comes from both the parent's commitment and the
  // component debit. Never assume that the first warehouse was London.
  for (const line of r.lines.filter((l) => !l.part)) {
    if (!parents.has(line.no) && !line.component) continue;
    const origin = purchaseLocation(line, purchased, r.at);
    if (!origin)
      lineIssue(r, line, line.component ? '未核实另售组件的 Shopify 原始占用' : '套装原始订单占用不匹配');
    if (parents.has(line.no)) line.origin = origin;
  }
  if (debits.some((a) => !components.has(a.variant))) fail('发现清单以外的套装组件流水');
  for (const part of components.values()) {
    if (!matchDebits(r, part, debits, order)) {
      lineIssue(r, part, '未确认 Bundles.app 在原发货仓的组件扣减');
      continue;
    }
    const direct = r.lines.find((l) => !l.part && l.no === part.direct);
    if (direct && (direct.item !== part.item || direct.sku !== part.sku || !direct.sku))
      lineIssue(r, part, '另售商品与套装组件的库存编号或 SKU 不一致');
    if (r.lines.some((l) => l !== part && l.item === part.item && l !== direct))
      lineIssue(r, part, '不同选项关联同一库存编号，请核对');
  }
  return r;
}

const ms = (at) => +new Date(at);
const movedParts = (r) => r.lines.filter((x) => x.part && x.moved);
const legsFor = (r, part) => [
  [r.from, part.moved],
  [r.to, -part.moved],
];

// Reconstruct each earlier move from the Shopify ledger and timeline, then
// compare it with the saved receipt, adjustment details and confirmed legs.
function equalRows(a, b, keys) {
  return (
    Array.isArray(a) && a.length === b.length && b.every((v, i) => keys.every((k) => v[k] === a[i]?.[k]))
  );
}
function confirmedMove(step, saved, nextAt) {
  const receipt = saved.receipt;
  if (
    step.issues.length ||
    step.separateOnly ||
    saved.state !== 'complete' ||
    !saved.finished_at ||
    receipt.issues?.length !== 0 ||
    receipt.eventId !== step.eventId ||
    receipt.orderName !== step.orderName ||
    receipt.route !== step.route ||
    ms(receipt.at) !== ms(step.at) ||
    receipt.lines.length !== step.lines.length ||
    !step.lines.every((line, i) => {
      const old = receipt.lines[i];
      return (
        old.no === line.no &&
        old.variantId === line.variantId &&
        old.qty === line.qty &&
        old.moved === line.moved &&
        old.sku === line.sku &&
        old.parent === line.parent &&
        old.direct === line.direct &&
        JSON.stringify(old.selected) === JSON.stringify(line.selected) &&
        // JSONB object keys are unordered, so compare normalized tuples.
        (!line.rows ? !old.rows : equalRows(old.rows, line.rows, ['id', 'no', 'qty'])) &&
        (line.terms?.length > 1
          ? equalRows(old.terms, line.terms, ['parent', 'per', 'qty', 'moved', 'sku'])
          : !(old.terms?.length > 1)) &&
        (!line.moved || old.item === line.item)
      );
    })
  )
    return false;
  const parts = movedParts(step);
  if (!parts.length) return !saved.adjustment_id && !receipt.adjustments.length;
  if (
    !saved.adjustment_id ||
    saved.status !== 'applied' ||
    !/^gid:\/\/shopify\/InventoryAdjustmentGroup\/\d+$/.test(saved.shopify_group_gid) ||
    receipt.adjustments.length !== 1 ||
    receipt.adjustments[0] !== saved.display_number ||
    !(ms(saved.applied_at) >= ms(step.at) && ms(saved.applied_at) < ms(nextAt)) ||
    saved.legs.length !== parts.length * 2
  )
    return false;
  return parts.every((part) => {
    const old = receipt.lines.find((x) => x.no === part.no);
    return (
      old.moves.length === 2 &&
      legsFor(step, part).every(([loc, delta]) => {
        const leg = saved.legs.find((x) => x.loc === loc && x.item === part.item);
        return (
          leg?.confirmed &&
          leg.delta === delta &&
          Number.isInteger(leg.before) &&
          leg.before + delta === leg.after &&
          old.moves.some((x) => x.location === code(loc) && x.delta === delta && x.after === leg.after)
        );
      })
    );
  });
}

export function planMove(event, order, audit, history = []) {
  const r = describeMove(event, order, audit);
  if (r.issues.length) return r;
  const transfers = audit.filter((a) => a.reason === 'fulfillment_location_changed');
  const groups = new Map(transfers.map((a) => [a.event, a.at]));
  const timeline = order.events.nodes.filter((e) => e.action === 'fulfillment_order_moved');
  r.sequence = [...groups.values()].filter((at) => ms(at) <= ms(r.at)).length;
  if (!movedParts(r).length) return r; // Shopify handles these rows in either direction.
  if (event.bidirectional !== true && (groups.size !== 1 || r.from !== UK))
    issue(r, '双向功能启用前的调仓，仅核对原记录');
  if (
    order.events.nodes.length >= 50 ||
    timeline.length !== groups.size ||
    timeline.some(
      (e) => [...groups.values()].filter((at) => Math.abs(ms(at) - ms(e.createdAt)) <= 2000).length !== 1,
    ) ||
    groups.size !== history.length + 1 ||
    ms(groups.get(r.eventId)) !== ms(r.at) ||
    history.some(
      (h, i) =>
        ms(groups.get(h.id)) !== ms(h.occurred_at) ||
        !(ms(h.occurred_at) < ms(history[i + 1]?.occurred_at ?? r.at)),
    ) ||
    new Set([...history.map((h) => h.id), r.eventId]).size !== groups.size
  ) {
    const changedAgain = timeline.some((e) => ms(e.createdAt) > ms(r.at) + 2000);
    issue(
      r,
      changedAgain
        ? '本次处理完成前已再次改仓，请核对最终仓库和组件流水'
        : '调仓时间线或历次记录不完整，请核对两仓流水',
    );
    return r;
  }
  const kits = r.lines.filter((l) => l.origin);
  const inUK = new Map(kits.map((p) => [p.item, p.origin === UK ? p.qty : 0]));
  const appliedGroups = new Set();
  for (let i = 0; i <= history.length; i++) {
    const h = history[i];
    const step = h ? describeMove({ ...event, id: h.id, occurred_at: h.occurred_at }, order, audit) : r;
    if (
      h &&
      (!confirmedMove(step, h, history[i + 1]?.occurred_at ?? r.at) ||
        (h.adjustment_id && appliedGroups.has(h.shopify_group_gid)))
    ) {
      issue(r, '历史调仓 #' + h.id + ' 的处理结果或两仓补调未核实');
      return r;
    }
    if (h?.adjustment_id) {
      appliedGroups.add(h.shopify_group_gid);
      r.previousAdjustment = h.display_number;
    }
    // Validate per-kit balances, including partial moves. A receipt for a
    // different SKU cannot authorise a return or release extra components.
    for (const kit of kits) {
      const n = step.lines.find((x) => x.item === kit.item && !x.part).moved;
      const remaining = inUK.get(kit.item) + (step.from === UK ? -n : n);
      if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > kit.qty)
        issue(r, '本次调仓数量超出该套装在原仓的占用数量');
      inUK.set(kit.item, remaining);
    }
  }
  return r;
}

export function prepareParts(r, variants, locations, verified = new Map()) {
  const changes = [];
  for (const part of r.lines.filter((x) => x.part && x.moved)) {
    const v = variants.find((x) => x?.id === part.variantId);
    if (
      !v ||
      !part.sku ||
      !v.inventoryItem?.tracked ||
      v.inventoryItem.id !== part.item ||
      v.recipe ||
      v.sku !== part.sku ||
      !positive(part.moved) ||
      part.moved > part.qty
    ) {
      lineIssue(r, part, '组件编号、库存跟踪或嵌套关系异常');
      continue;
    }
    for (const [loc, delta] of legsFor(r, part)) {
      const level = loc === UK ? v.inventoryItem.uk : v.inventoryItem.cn;
      const cached = locations.find((x) => x.item === part.item && x.loc === loc);
      const before = level?.quantities.find((x) => x.name === 'available')?.quantity;
      const onHand = level?.quantities.find((x) => x.name === 'on_hand')?.quantity;
      const direct = part.direct && r.lines.find((l) => l.no === part.direct);
      if (direct?.moved) {
        // Shopify has just moved this item's independent commitment. Use the
        // verified post-move balance, never add this quantity a second time.
        const leg = direct.moves.find((m) => m.location === code(loc));
        if (!leg || leg.after !== before || !(Math.abs(ms(level?.updatedAt) - ms(r.at)) <= 2000)) {
          lineIssue(r, part, '另售组件的两仓余额或更新时间与 Shopify 调仓流水不一致');
          continue;
        }
      }
      if (
        !cached ||
        !level?.isActive ||
        !Number.isInteger(before) ||
        !Number.isInteger(onHand) ||
        before !== cached.available ||
        onHand !== cached.on_hand ||
        (!direct?.moved &&
          !(+new Date(level.updatedAt) < +new Date(r.at)) &&
          !verified.has(part.item + ':' + loc))
      ) {
        lineIssue(r, part, '组件仓位未启用、库存已变动或两端数据不一致');
        continue;
      }
      // Transfer the exact order debit even across zero. Shopify applies the
      // available delta once. Never issue a second adjustment for on_hand.
      changes.push({
        item: part.item,
        loc,
        itemId: cached.item_id,
        locationId: cached.location_id,
        delta,
        before,
        onHand,
        after: before + delta,
        location: code(loc),
      });
    }
  }
  if (changes.length > 250 || new Set(changes.map((x) => x.item + x.loc)).size !== changes.length)
    issue(r, '组件变动重复或数量超过单次限制');
  return r.issues.length ? [] : changes;
}
