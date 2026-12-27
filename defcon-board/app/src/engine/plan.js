// Accumulation plan: how the tiles of a plate are grouped into draw calls.
//
// The picture is sum_e w_e * L_e, L_e = sum of the emitter's tiles. Both backends draw it as
//
//   direct batches   up to BATCH tiles that share one rect and are stored 1:1; one draw per batch sums
//                    w_i * texelFetch(tile_i) in the shader and adds the result to the accumulation target
//   scaled groups    tiles stretched over a rect (size != rect size) that share rect and size. Bilinear
//                    interpolation is linear, so sum_i w_i * resize(tile_i) = resize(sum_i w_i * tile_i):
//                    the group is first summed 1:1 into a small scratch target, then stretched once with
//                    explicit texel fetches. This turns "every lit LED group touches every plate pixel"
//                    into one full-plate draw.
//   singles          a scaled tile that shares its geometry with no other tile is stretched directly
//
// Summing several tiles per draw also keeps the number of rounding steps low when the accumulation target
// is only 16-bit float.

export const BATCH = 16;

/**
 * @param {Array<{rect: number[], size: number[], scaled: boolean}>} tiles manifest tiles (index = position)
 * @returns {{
 *   direct: Array<{rect: number[], tiles: number[]}>,
 *   groups: Array<{rect: number[], size: number[], tiles: number[], batches: number[][]}>,
 *   singles: Array<{rect: number[], size: number[], tile: number}>,
 *   scratch: [number, number]   size of the scratch target the groups need (0, 0 when there is none)
 * }}
 */
export function buildPlan(tiles, batch = BATCH) {
  const directByRect = new Map();
  const scaledByKey = new Map();
  tiles.forEach((t, i) => {
    if (t.scaled) {
      const key = `${t.rect.join(",")}|${t.size.join(",")}`;
      let g = scaledByKey.get(key);
      if (!g) scaledByKey.set(key, (g = { rect: t.rect.slice(), size: t.size.slice(), tiles: [] }));
      g.tiles.push(i);
    } else {
      const key = t.rect.join(",");
      let g = directByRect.get(key);
      if (!g) directByRect.set(key, (g = { rect: t.rect.slice(), tiles: [] }));
      g.tiles.push(i);
    }
  });
  const chunk = (list) => {
    const out = [];
    for (let i = 0; i < list.length; i += batch) out.push(list.slice(i, i + batch));
    return out;
  };
  const direct = [];
  for (const g of directByRect.values()) {
    for (const c of chunk(g.tiles)) direct.push({ rect: g.rect, tiles: c });
  }
  const groups = [];
  const singles = [];
  let sw = 0;
  let sh = 0;
  for (const g of scaledByKey.values()) {
    if (g.tiles.length === 1) {
      singles.push({ rect: g.rect, size: g.size, tile: g.tiles[0] });
    } else {
      groups.push({ rect: g.rect, size: g.size, tiles: g.tiles, batches: chunk(g.tiles) });
      sw = Math.max(sw, g.size[0]);
      sh = Math.max(sh, g.size[1]);
    }
  }
  return { direct, groups, singles, scratch: [sw, sh] };
}

/**
 * The draws of a plate, built from its plan. Both backends use this list and add their own fields to the
 * items (uniform slots and bind groups in WebGPU, weight arrays in WebGL2).
 *
 *   items   every draw. {type: "batch", target: "acc" | "scratch", rect, tsize, tiles} sums up to BATCH tiles
 *           that are stored 1:1 into the accumulation target or into the scratch target;
 *           {type: "stretch", rect, tsize, src, tile} stretches one tile (tile >= 0) or the scratch target
 *           (tile -1) over rect. tsize is the size of the target the draw goes to.
 *   groups  {members, stretch, active}: the batches that sum a scaled group into the scratch target and the
 *           stretch that adds their sum to the accumulation target
 *   ops     what is added to the accumulation target, one entry per draw ({item, group, area, bound}, the
 *           last two filled in by orderOps): direct batches, single stretches and one stretch per group
 *
 * @param {ReturnType<typeof buildPlan>} plan
 * @param {number} width plate width
 * @param {number} height plate height
 */
export function buildItems(plan, width, height) {
  const items = [];
  const groups = [];
  for (const b of plan.direct) items.push({ type: "batch", target: "acc", rect: b.rect, tsize: [width, height], tiles: b.tiles });
  for (const g of plan.groups) {
    const members = g.batches.map((list) => ({
      type: "batch",
      target: "scratch",
      rect: [0, 0, g.size[0], g.size[1]],
      tsize: plan.scratch,
      tiles: list,
    }));
    const stretch = { type: "stretch", rect: g.rect, tsize: [width, height], src: g.size, tile: -1 };
    items.push(...members, stretch);
    groups.push({ members, stretch, active: false });
  }
  for (const s of plan.singles) items.push({ type: "stretch", rect: s.rect, tsize: [width, height], src: s.size, tile: s.tile });
  const ops = [];
  for (const it of items) if (it.target !== "scratch" && !(it.type === "stretch" && it.tile < 0)) ops.push({ item: it, group: null, area: 0, bound: 0 });
  for (const g of groups) ops.push({ item: g.stretch, group: g, area: 0, bound: 0 });
  return { items, groups, ops };
}
