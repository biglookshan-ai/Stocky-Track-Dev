// A Shopify transfer of committed order lines is not a stock transfer of
// physical parts. Only the latter can require a compensating adjustment.
export const UK = 'gid://shopify/Location/43451853';
export const CN = 'gid://shopify/Location/37034445';
const legacyApp = '1215218';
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
export function planMove(event, order, audit) {
  const r = baseReceipt(event);
  const fail = (reason) => issue(r, reason);
  const active = audit.filter((a) => a.event === r.eventId);
  const moved = active.filter((a) => a.state === 'available');
  const from = moved.find((a) => a.delta > 0)?.loc,
    to = moved.find((a) => a.delta < 0)?.loc;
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
  const count = new Map();
  const seen = new Set();
  const seenParts = new Set();
  for (const p of products) {
    const key = p.variant?.inventoryItem?.id;
    if (key) count.set(key, (count.get(key) || 0) + 1);
  }
  const purchased = audit.filter((a) => a.reason === 'purchase' && a.event !== r.eventId);
  for (const [idx, p] of products.entries()) {
    const v = p.variant,
      item = v?.inventoryItem?.id;
    const changes = item ? moved.filter((a) => a.item === item) : [];
    const line = {
      no: String(idx + 1),
      title: p.title,
      sku: p.sku,
      barcode: v?.barcode,
      qty: p.quantity,
      moved: 0,
      source: '本次未调仓',
      moves: [],
      variantId: v?.id,
      item,
    };
    r.lines.push(line);
    if (changes.length) {
      seen.add(item);
      const n = changes.find((a) => a.loc === from)?.delta;
      const postings = active.filter((a) => a.item === item);
      const matches = (loc, state, delta) =>
        postings.filter(
          (a) =>
            a.loc === loc &&
            a.state === state &&
            a.delta === delta &&
            a.attribution === 'shopifyql' &&
            a.reason === 'fulfillment_location_changed',
        ).length === 1;
      if (
        !positive(n) ||
        n > p.quantity ||
        count.get(item) !== 1 ||
        postings.length !== 4 ||
        !matches(from, 'available', n) ||
        !matches(to, 'available', -n) ||
        !matches(from, 'committed', -n) ||
        !matches(to, 'committed', n)
      ) {
        line.moved = null;
        line.source = '待核对';
        fail('订单行重复或两仓占用流水不完整');
      } else {
        line.moved = n;
        line.source = 'Shopify 自动处理';
        if (changes.some((a) => !Number.isInteger(a.after))) fail('缺少可用库存变动后的数量');
      }
      if (count.get(item) === 1)
        line.moves = changes
          .sort((a, b) => b.delta - a.delta)
          .map((a) => ({ location: code(a.loc), delta: a.delta, after: a.after }));
    }
    const ordered = recipes.filter((x) => String(x?.bundle_variant_id) === v?.id?.split('/').pop());
    if (!ordered.length && !v?.recipe && !/^PK\d/i.test(v?.barcode || '')) continue;
    let parts, current;
    try {
      parts = recipeMap(ordered, true);
      current = recipeMap(list(v?.recipe?.jsonValue), false);
    } catch {
      fail('套装组件或用量不明确');
      continue;
    }
    if (
      !parts.size ||
      current.size !== parts.size ||
      [...parts.values()].some((x) => current.get(x.id)?.qty !== x.qty)
    )
      fail('下单时与当前套装清单缺失或不一致');
    for (const [j, part] of [...parts.values()].entries()) {
      if (seenParts.has(part.id) || products.some((x) => x.variant?.id === part.id))
        fail('组件在多处出现，需核对分摊');
      seenParts.add(part.id);
      const qty = part.qty * p.quantity;
      const units = line.moved == null ? null : part.qty * line.moved;
      r.lines.push({
        no: line.no + '.' + (j + 1),
        part: true,
        parent: line.no,
        title: part.title || part.sku,
        sku: part.sku,
        barcode: part.barcode,
        variantId: part.id,
        qty,
        moved: units,
        source: units === 0 ? '本次未调仓' : '待核对',
        moves: [],
      });
    }
  }
  if (active.some((a) => !seen.has(a.item)) || !seen.size) fail('调仓流水与订单商品不匹配');
  // Check the independent order timeline as well as the two-sided ledger.
  const events = order.events.nodes.filter((x) => x.action === 'fulfillment_order_moved');
  const timeline = events.find((x) => Math.abs(+new Date(x.createdAt) - new Date(r.at)) <= 2000)
    ?.arguments?.[0];
  const items = r.lines.filter((x) => !x.part && x.moved);
  if (
    events.length !== 1 ||
    !timeline ||
    'gid://shopify/Location/' + timeline.origin_location_id !== from ||
    'gid://shopify/Location/' + timeline.destination_location_id !== to ||
    timeline.total_quantity !== items.reduce((n, x) => n + x.moved, 0) ||
    timeline.moved_line_item_ids?.length !== items.length ||
    !items.every(
      (x) =>
        timeline.moved_line_item_ids.some(
          (id) => 'gid://shopify/LineItem/' + id === products[Number(x.no) - 1].id,
        ) &&
        timeline.list_item_content?.filter((y) => y.sku === x.sku && y.quantity === x.moved).length === 1,
    )
  )
    fail('订单时间线与调仓流水不唯一或不一致');
  if (recipes.some((x) => !products.some((p) => p.variant?.id === variant(x?.bundle_variant_id))))
    fail('原套装不在当前订单中');
  const parts = r.lines.filter((x) => x.part && x.moved);
  const debits = audit.filter((a) => a.app === legacyApp);
  if (debits.length && !recipes.length) fail('有套装扣减，缺少原订单组件表');
  if (!parts.length) return r;
  if (products.some((p) => p.requiresShipping && !p.variant?.inventoryItem?.tracked))
    fail('订单含有无法核对的库存项');
  if (
    order.cancelledAt ||
    order.displayFulfillmentStatus !== 'UNFULFILLED' ||
    products.some(
      (p) => p.currentQuantity !== p.quantity || (p.requiresShipping && p.unfulfilledQuantity !== p.quantity),
    )
  )
    fail('订单已变更、取消或已开始履约');
  if (
    from !== UK ||
    to !== CN ||
    audit.some((a) => a.reason === 'fulfillment_location_changed' && a.event !== r.eventId)
  )
    fail('反向或多次调仓，需核对历次组件调整');
  if (audit.some((a) => a.event !== r.eventId && a.reason !== 'purchase' && a.app !== legacyApp))
    fail('本单还有其他库存操作');
  for (const part of parts) {
    const parent = r.lines.find((x) => x.no === part.parent);
    const purchase = purchased.filter((x) => x.item === parent.item);
    if (
      purchase.length !== 2 ||
      !['available', 'committed'].every((state) =>
        purchase.some(
          (x) =>
            x.state === state &&
            x.loc === UK &&
            x.attribution === 'shopifyql' &&
            x.delta === (state === 'available' ? -parent.qty : parent.qty),
        ),
      )
    )
      fail('套装原始订单占用不匹配');
  }
  if (debits.some((a) => !seenParts.has(a.variant))) fail('发现清单以外的套装组件流水');
  for (const part of r.lines.filter((x) => x.part)) {
    const rows = debits.filter((a) => a.variant === part.variantId);
    if (
      !positive(part.qty) ||
      rows.length !== 2 ||
      !['available', 'on_hand'].every((state) =>
        rows.some(
          (a) =>
            a.state === state &&
            a.delta === -part.qty &&
            a.reason === 'correction' &&
            a.attribution === 'shopifyql' &&
            a.loc === UK &&
            +new Date(a.at) < +new Date(r.at) &&
            +new Date(a.at) >= +new Date(order.createdAt),
        ),
      )
    )
      fail('未确认 Bundles.app 在 UK 的原始组件扣减');
    part.item = rows[0]?.item;
  }
  return r;
}

export function prepareParts(r, variants, locations) {
  const changes = [];
  for (const part of r.lines.filter((x) => x.part && x.moved)) {
    const v = variants.find((x) => x?.id === part.variantId);
    if (
      !v ||
      !v.inventoryItem?.tracked ||
      v.inventoryItem.id !== part.item ||
      v.recipe ||
      v.sku !== part.sku ||
      !positive(part.moved) ||
      part.moved > part.qty
    ) {
      issue(r, '组件编号、库存跟踪或嵌套关系异常');
      continue;
    }
    for (const [loc, level, delta] of [
      [UK, v.inventoryItem.uk, part.moved],
      [CN, v.inventoryItem.cn, -part.moved],
    ]) {
      const cached = locations.find((x) => x.item === part.item && x.loc === loc);
      const before = level?.quantities.find((x) => x.name === 'available')?.quantity;
      const onHand = level?.quantities.find((x) => x.name === 'on_hand')?.quantity;
      if (
        !cached ||
        !level?.isActive ||
        !Number.isInteger(before) ||
        !Number.isInteger(onHand) ||
        before !== cached.available ||
        onHand !== cached.on_hand ||
        !(+new Date(level.updatedAt) < +new Date(r.at)) ||
        (delta < 0 && (before + delta < 0 || onHand + delta < 0))
      ) {
        issue(r, '组件库存不足、已变动或两端数据不一致');
        continue;
      }
      changes.push({
        item: part.item,
        loc,
        itemId: cached.item_id,
        locationId: cached.location_id,
        delta,
        before,
        after: before + delta,
        location: code(loc),
      });
    }
  }
  if (changes.length > 250 || new Set(changes.map((x) => x.item + x.loc)).size !== changes.length)
    issue(r, '组件变动重复或数量超过单次限制');
  return r.issues.length ? [] : changes;
}
