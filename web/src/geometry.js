// Mesh helpers shared by the script worker (and the Node tests).
// A "raw mesh" is { positions: Float32Array (xyz…), indices: Uint32Array }.
// Units are millimetres, Y up, the model resting on y = 0.

/** Merges vertices that share a position (within `tol` mm), dropping degenerate triangles. */
export function weld(raw, tol = 1e-4) {
  const { positions, indices } = raw;
  const map = new Map();
  const outPos = [];
  const remap = new Uint32Array(positions.length / 3);
  const inv = 1 / tol;
  for (let v = 0; v < positions.length / 3; v++) {
    const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2];
    const key = `${Math.round(x * inv)},${Math.round(y * inv)},${Math.round(z * inv)}`;
    let id = map.get(key);
    if (id === undefined) {
      id = outPos.length / 3;
      map.set(key, id);
      outPos.push(x, y, z);
    }
    remap[v] = id;
  }
  const outIdx = [];
  for (let t = 0; t < indices.length; t += 3) {
    const a = remap[indices[t]], b = remap[indices[t + 1]], c = remap[indices[t + 2]];
    if (a !== b && b !== c && a !== c) outIdx.push(a, b, c);
  }
  return { positions: new Float32Array(outPos), indices: new Uint32Array(outIdx) };
}

/** Tries to build a Manifold from a raw mesh. Returns { manifold } or { error }. */
export function toManifold(M, raw) {
  const welded = weld(raw);
  try {
    const mesh = new M.Mesh({ numProp: 3, vertProperties: welded.positions, triVerts: welded.indices });
    const manifold = new M.Manifold(mesh);
    const status = manifold.status();
    if (status !== 'NoError') return { error: status };
    return { manifold };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

/** Raw mesh from a Manifold (positions only). */
export function fromManifold(manifold) {
  const mesh = manifold.getMesh();
  const n = mesh.vertProperties.length / mesh.numProp;
  const positions = new Float32Array(n * 3);
  for (let v = 0; v < n; v++) {
    for (let k = 0; k < 3; k++) positions[v * 3 + k] = mesh.vertProperties[v * mesh.numProp + k];
  }
  return { positions, indices: new Uint32Array(mesh.triVerts) };
}

export function bounds(raw) {
  const p = raw.positions;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (p[i + k] < min[k]) min[k] = p[i + k];
      if (p[i + k] > max[k]) max[k] = p[i + k];
    }
  }
  return { min, max };
}

/** Counts edges used by other than exactly two triangles (after welding). */
function openEdgeFaces(welded) {
  const count = new Map();
  const idx = welded.indices;
  for (let t = 0; t < idx.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + ((e + 1) % 3)];
      const key = a < b ? a * 4294967296 + b : b * 4294967296 + a;
      count.set(key, (count.get(key) || 0) + 1);
    }
  }
  let bad = 0;
  for (const c of count.values()) if (c !== 2) bad++;
  return bad;
}

/** The facts shown in the viewer and sent to Claude. */
export function meshStats(M, raw) {
  const welded = weld(raw);
  const { min, max } = bounds(welded);
  const stats = {
    vertices: welded.positions.length / 3,
    triangles: welded.indices.length / 3,
    boundsMin: min,
    boundsMax: max,
    extents: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    watertight: false,
    badEdges: openEdgeFaces(welded),
    bodies: null,
    genus: null,
    volumeMM3: null,
    manifoldError: null,
  };
  const { manifold, error } = toManifold(M, raw);
  if (manifold) {
    stats.watertight = true;
    stats.volumeMM3 = manifold.volume();
    stats.bodies = manifold.decompose().length;
    stats.genus = manifold.genus();
    manifold.delete();
  } else {
    stats.manifoldError = error;
  }
  return stats;
}

/**
 * Rebuilds a closed, printable solid from a mesh that may have holes, flipped or
 * duplicate faces: voxelises it (inside = odd number of surface crossings along
 * a vertical ray per column, which tolerates small gaps), smooths the occupancy
 * and extracts its surface with Manifold.levelSet. `voxel` is the cell size in mm.
 */
export function voxelRepair(M, raw, voxel) {
  const f = voxelField(raw, voxel, 0);
  return f.toManifold(M, 0);
}

/**
 * Signed-distance view of a (possibly broken) mesh on a voxel grid.
 * sample(p) is the approximate distance in mm from p to the surface, positive inside.
 * `grow` adds room around the model for outward offsets.
 */
export function voxelField(raw, voxel, grow = 0) {
  if (!(voxel > 0)) throw new Error('The voxel size must be a positive number of millimetres.');
  const { min, max } = bounds(raw);
  const pad = voxel * 2 + Math.max(0, grow);
  // Offset the grid by half a cell so flat faces fall between sample points, not on them.
  const lo = [min[0] - pad - voxel / 2, min[1] - pad - voxel / 2, min[2] - pad - voxel / 2];
  const nx = Math.ceil((max[0] - min[0] + 2 * pad) / voxel) + 1;
  const ny = Math.ceil((max[1] - min[1] + 2 * pad) / voxel) + 1;
  const nz = Math.ceil((max[2] - min[2] + 2 * pad) / voxel) + 1;
  if (nx * ny * nz > 12e6) throw new Error(`voxelRepair: ${voxel} mm is too fine for this model (${nx}×${ny}×${nz} cells). Use a larger voxel size.`);

  // Parity ray casting along each axis; a cell is inside when at least two of the
  // three axes agree, so a missing face or a small hole does not empty the model.
  const dims = [nx, ny, nz];
  const votes = new Uint8Array(nx * ny * nz);  // index (i*ny + j)*nz + k
  const p = raw.positions, idx = raw.indices;
  for (let axis = 0; axis < 3; axis++) {
    const ua = (axis + 1) % 3, va = (axis + 2) % 3;  // the two axes spanning the ray grid
    const nu = dims[ua], nv = dims[va];
    const hits = new Array(nu * nv);
    for (let t = 0; t < idx.length; t += 3) {
      const A = idx[t] * 3, B = idx[t + 1] * 3, C = idx[t + 2] * 3;
      const au = p[A + ua], av = p[A + va], bu = p[B + ua], bv = p[B + va], cu = p[C + ua], cv = p[C + va];
      const det = (bu - au) * (cv - av) - (cu - au) * (bv - av);
      if (Math.abs(det) < 1e-12) continue;  // parallel to the rays
      const i0 = Math.max(0, Math.ceil((Math.min(au, bu, cu) - lo[ua]) / voxel));
      const i1 = Math.min(nu - 1, Math.floor((Math.max(au, bu, cu) - lo[ua]) / voxel));
      const k0 = Math.max(0, Math.ceil((Math.min(av, bv, cv) - lo[va]) / voxel));
      const k1 = Math.min(nv - 1, Math.floor((Math.max(av, bv, cv) - lo[va]) / voxel));
      for (let i = i0; i <= i1; i++) {
        const u = lo[ua] + i * voxel;
        for (let k = k0; k <= k1; k++) {
          const v = lo[va] + k * voxel;
          const s = ((u - au) * (cv - av) - (cu - au) * (v - av)) / det;
          const r = ((bu - au) * (v - av) - (u - au) * (bv - av)) / det;
          if (s < -1e-9 || r < -1e-9 || s + r > 1 + 1e-9) continue;
          const w = p[A + axis] + s * (p[B + axis] - p[A + axis]) + r * (p[C + axis] - p[A + axis]);
          (hits[i * nv + k] ||= []).push(w);
        }
      }
    }
    const n = dims[axis];
    const cell = [0, 0, 0];
    for (let i = 0; i < nu; i++) {
      for (let k = 0; k < nv; k++) {
        const h = hits[i * nv + k];
        if (!h || h.length < 2) continue;
        h.sort((a, b) => a - b);
        // Collapse near-duplicate crossings (rays through shared edges, doubled faces).
        const ws = [h[0]];
        for (let m = 1; m < h.length; m++) if (h[m] - ws[ws.length - 1] > voxel * 1e-3) ws.push(h[m]);
        for (let m = 0; m + 1 < ws.length; m += 2) {
          const j0 = Math.max(0, Math.ceil((ws[m] - lo[axis]) / voxel));
          const j1 = Math.min(n - 1, Math.floor((ws[m + 1] - lo[axis]) / voxel));
          cell[ua] = i; cell[va] = k;
          for (let j = j0; j <= j1; j++) {
            cell[axis] = j;
            votes[(cell[0] * ny + cell[1]) * nz + cell[2]]++;
          }
        }
      }
    }
  }
  const occ = new Float32Array(votes.length);
  for (let c = 0; c < votes.length; c++) occ[c] = votes[c] >= 2 ? 1 : 0;

  // Exact Euclidean distance transforms (Felzenszwalb & Huttenlocher), in cells.
  const distTo = (target) => {
    const INF = 1e20;
    const d = new Float64Array(occ.length);
    for (let c = 0; c < occ.length; c++) d[c] = occ[c] === target ? 0 : INF;
    const n = Math.max(nx, ny, nz);
    const f = new Float64Array(n), out = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
    const pass = (len, idxOf) => {
      for (let q = 0; q < len; q++) f[q] = d[idxOf(q)];
      let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
      for (let q = 1; q < len; q++) {
        let sx = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        while (sx <= z[k]) {
          k--;
          sx = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        }
        k++; v[k] = q; z[k] = sx; z[k + 1] = INF;
      }
      k = 0;
      for (let q = 0; q < len; q++) {
        while (z[k + 1] < q) k++;
        const r = v[k];
        out[q] = (q - r) * (q - r) + f[r];
      }
      for (let q = 0; q < len; q++) d[idxOf(q)] = out[q];
    };
    for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) pass(nx, (q) => (q * ny + j) * nz + k);
    for (let i = 0; i < nx; i++) for (let k = 0; k < nz; k++) pass(ny, (q) => (i * ny + q) * nz + k);
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) pass(nz, (q) => (i * ny + j) * nz + q);
    return d;
  };
  const dOut = distTo(0);  // inside cells: squared distance to the nearest outside cell
  const dIn = distTo(1);   // outside cells: squared distance to the nearest inside cell
  const field = new Float32Array(occ.length);
  for (let c = 0; c < occ.length; c++) {
    field[c] = occ[c] ? (Math.sqrt(dOut[c]) - 0.5) * voxel : -(Math.sqrt(dIn[c]) - 0.5) * voxel;
  }

  // Trilinear sample of the signed distance, positive inside.
  const sample = (pt) => {
    const fx = (pt[0] - lo[0]) / voxel, fy = (pt[1] - lo[1]) / voxel, fz = (pt[2] - lo[2]) / voxel;
    const i = Math.min(nx - 2, Math.max(0, Math.floor(fx)));
    const j = Math.min(ny - 2, Math.max(0, Math.floor(fy)));
    const k = Math.min(nz - 2, Math.max(0, Math.floor(fz)));
    const tx = Math.min(1, Math.max(0, fx - i)), ty = Math.min(1, Math.max(0, fy - j)), tz = Math.min(1, Math.max(0, fz - k));
    const g = (a, b, c) => field[(a * ny + b) * nz + c];
    const c00 = g(i, j, k) * (1 - tx) + g(i + 1, j, k) * tx;
    const c10 = g(i, j + 1, k) * (1 - tx) + g(i + 1, j + 1, k) * tx;
    const c01 = g(i, j, k + 1) * (1 - tx) + g(i + 1, j, k + 1) * tx;
    const c11 = g(i, j + 1, k + 1) * (1 - tx) + g(i + 1, j + 1, k + 1) * tx;
    return (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
  };
  const hi = [lo[0] + (nx - 1) * voxel, lo[1] + (ny - 1) * voxel, lo[2] + (nz - 1) * voxel];
  return {
    sample,
    bounds: { min: lo, max: hi },
    /** Surface at signed distance `offset` (negative = grow outward, positive = shrink inward). */
    toManifold(M, offset = 0) {
      const result = M.Manifold.levelSet(sample, { min: lo, max: hi }, voxel, offset);
      if (result.isEmpty()) throw new Error('The voxel rebuild produced an empty solid: the mesh may be too open, the offset too large, or the voxel size too coarse.');
      return result;
    },
  };
}

/** Grows (positive mm) or shrinks (negative mm) a mesh by `distance`, via voxels. */
export function voxelOffset(M, raw, distance, voxel) {
  return voxelField(raw, voxel, Math.max(0, distance) + voxel).toManifold(M, -distance);
}
