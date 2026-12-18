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
  const matches = events.filter((x) => Math.abs(ms(x.createdAt) - ms(r.at)) <= 2000);
  const timeline = matches[0]?.arguments?.[0];
  const items = r.lines.filter((x) => !x.part && x.moved);
  if (
    matches.length !== 1 ||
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
    audit.some((a) => !['purchase', 'fulfillment_location_changed'].includes(a.reason) && a.app !== legacyApp)
  )
    fail('本单还有其他库存操作');
  // The initial location comes from both the parent's commitment and the
  // component debit. Never assume that the first warehouse was London.
  for (const parent of r.lines.filter((x) => !x.part && r.lines.some((p) => p.parent === x.no))) {
    const purchase = purchased.filter((x) => x.item === parent.item);
    const origin = purchase[0]?.loc;
    if (
      ![UK, CN].includes(origin) ||
      purchase.length !== 2 ||
      !['available', 'committed'].every((state) =>
        purchase.some(
          (x) =>
            x.state === state &&
            x.loc === origin &&
            x.event === purchase[0].event &&
            x.variant === parent.variantId &&
            x.attribution === 'shopifyql' &&
            +new Date(x.at) < +new Date(r.at) &&
            x.delta === (state === 'available' ? -parent.qty : parent.qty),
        ),
      )
    )
      fail('套装原始订单占用不匹配');
    parent.origin = origin;
  }
  if (debits.some((a) => !seenParts.has(a.variant))) fail('发现清单以外的套装组件流水');
  for (const part of r.lines.filter((x) => x.part)) {
    const rows = debits.filter((a) => a.variant === part.variantId);
    const origin = r.lines.find((x) => x.no === part.parent)?.origin;
    if (
      !positive(part.qty) ||
      rows.length !== 2 ||
      !rows[0]?.item ||
      !['available', 'on_hand'].every((state) =>
        rows.some(
          (a) =>
            a.state === state &&
            a.delta === -part.qty &&
            a.reason === 'correction' &&
            a.attribution === 'shopifyql' &&
            a.loc === origin &&
            a.item === rows[0].item &&
            a.event === rows[0].event &&
            +new Date(a.at) < +new Date(r.at) &&
            +new Date(a.at) >= +new Date(order.createdAt),
        ),
      )
    )
      fail('未确认 Bundles.app 在原发货仓的组件扣减');
    part.item = rows[0]?.item;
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
function confirmedMove(step, saved, nextAt) {
  const receipt = saved.receipt;
  if (
    step.issues.length ||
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
    for (const [loc, delta] of legsFor(r, part)) {
      const level = loc === UK ? v.inventoryItem.uk : v.inventoryItem.cn;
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
        !(+new Date(level.updatedAt) < +new Date(r.at))
      ) {
        issue(r, '组件仓位未启用、库存已变动或两端数据不一致');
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
