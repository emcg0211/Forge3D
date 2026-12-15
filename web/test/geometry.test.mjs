// Node checks for the geometry helpers the script worker uses. Run: npm test
import assert from 'node:assert/strict';
import Module from 'manifold-3d';
import { weld, meshStats, voxelRepair, voxelOffset, fromManifold } from '../src/geometry.js';

const M = await Module();
M.setup();
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

const cube = fromManifold(M.Manifold.cube([10, 20, 30], true));
// Unweld: every triangle gets its own vertices, as many generators export.
const pos = [], idx = [];
for (let t = 0; t < cube.indices.length; t++) { const v = cube.indices[t]; pos.push(...cube.positions.slice(v * 3, v * 3 + 3)); idx.push(t); }
const unwelded = { positions: new Float32Array(pos), indices: new Uint32Array(idx) };

assert.equal(weld(unwelded).positions.length / 3, 8, 'weld merges duplicate corners');
let s = meshStats(M, unwelded);
assert.equal(s.watertight, true); assert.equal(s.volumeMM3, 6000); assert.equal(s.bodies, 1); assert.deepEqual(s.extents, [10, 20, 30]);

const open = { positions: unwelded.positions, indices: unwelded.indices.slice(6) };
s = meshStats(M, open);
assert.equal(s.watertight, false); assert.ok(s.badEdges > 0); assert.equal(s.volumeMM3, null);

const repaired = voxelRepair(M, open, 0.5);
assert.equal(repaired.status(), 'NoError');
assert.equal(meshStats(M, fromManifold(repaired)).watertight, true, 'repair closes the mesh');

near(voxelRepair(M, cube, 0.5).volume(), 6000, 250, 'closed cube survives a voxel rebuild');
const sphere = M.Manifold.sphere(10, 64);
near(voxelRepair(M, fromManifold(sphere), 0.5).volume(), sphere.volume(), 60, 'sphere survives a voxel rebuild');

const big = M.Manifold.cube([40, 40, 40], true);
const inner = voxelOffset(M, fromManifold(big), -3, 1).boundingBox();
near(inner.max[0], 17, 0.3, 'inward offset of 3 mm'); near(inner.min[1], -17, 0.3, 'inward offset of 3 mm');
const outer = voxelOffset(M, fromManifold(big), 2, 1).boundingBox();
near(outer.max[2], 22, 0.3, 'outward offset of 2 mm');

const two = M.Manifold.union([M.Manifold.cube(5), M.Manifold.cube(5).translate([10, 0, 0])]);
assert.equal(meshStats(M, fromManifold(two)).bodies, 2, 'separate parts are counted');
console.log('geometry tests passed');
