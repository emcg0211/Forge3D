// Loading, normalising and exporting meshes with three.js.
// Conventions: millimetres, Y up, model resting on y = 0, centred in X and Z.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

const loader = new GLTFLoader();

export async function loadGLB(blob) {
  const buffer = await blob.arrayBuffer();
  try {
    const gltf = await loader.parseAsync(buffer, '');
    gltf.scene.updateMatrixWorld(true);
    return gltf.scene;
  } catch (e) {
    throw new Error('The model file could not be read as GLB: ' + (e?.message || e));
  }
}

/** STL files are normally Z-up (slicer convention): turn them Y-up for the viewer and Claude. */
export async function loadSTL(blob) {
  let geometry;
  try {
    geometry = new STLLoader().parse(await blob.arrayBuffer());
  } catch (e) {
    throw new Error('The file could not be read as STL: ' + (e?.message || e));
  }
  if (!geometry.attributes.position?.count) throw new Error('The STL file contains no triangles.');
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, PRINT_MATERIAL());
  mesh.rotation.x = -Math.PI / 2;
  const root = new THREE.Group();
  root.add(mesh);
  root.updateMatrixWorld(true);
  return root;
}

function meshesOf(root) {
  const list = [];
  root.traverse((o) => { if (o.isMesh && o.geometry?.attributes?.position) list.push(o); });
  return list;
}

/** Scales the model so its height (Y) is `heightMM`, sits it on y = 0 and centres it. */
export function normalize(root, heightMM) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root, true);
  if (box.isEmpty()) throw new Error('The model has no geometry.');
  const size = box.getSize(new THREE.Vector3());
  if (!(size.y > 0)) throw new Error('The model is flat (zero height), so it cannot be scaled.');
  const s = heightMM / size.y;
  const wrapper = new THREE.Group();
  wrapper.add(root);
  // The box above already includes root's own transform, so the wrapper only adds scale and offset.
  wrapper.scale.setScalar(s);
  const center = box.getCenter(new THREE.Vector3());
  wrapper.position.set(-center.x * s, -box.min.y * s, -center.z * s);
  wrapper.updateMatrixWorld(true);
  return wrapper;
}

/** World-space triangle soup for the geometry engine: { positions, indices }. */
export function extractMesh(root) {
  root.updateMatrixWorld(true);
  const positions = [];
  const indices = [];
  const v = new THREE.Vector3();
  for (const mesh of meshesOf(root)) {
    const g = mesh.geometry;
    const pos = g.attributes.position;
    const base = positions.length / 3;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      positions.push(v.x, v.y, v.z);
    }
    const flip = mesh.matrixWorld.determinant() < 0;
    const push = (a, b, c) => (flip ? indices.push(base + a, base + c, base + b) : indices.push(base + a, base + b, base + c));
    if (g.index) {
      for (let i = 0; i + 2 < g.index.count; i += 3) push(g.index.getX(i), g.index.getX(i + 1), g.index.getX(i + 2));
    } else {
      for (let i = 0; i + 2 < pos.count; i += 3) push(i, i + 1, i + 2);
    }
  }
  if (!indices.length) throw new Error('The model contains no triangles.');
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

export const PRINT_MATERIAL = () => new THREE.MeshStandardMaterial({ color: 0xb4b9c2, roughness: 0.6, metalness: 0.05 });

export function meshToObject(raw) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(raw.positions, 3));
  g.setIndex(new THREE.BufferAttribute(raw.indices, 1));
  // Split normals at sharp edges so flat faces look flat and curves look smooth.
  const soft = g.toNonIndexed();
  soft.computeVertexNormals();
  const mesh = new THREE.Mesh(soft, PRINT_MATERIAL());
  mesh.name = 'Forge3D model';
  const root = new THREE.Group();
  root.add(mesh);
  return root;
}

export async function exportGLB(root) {
  const exporter = new GLTFExporter();
  const result = await exporter.parseAsync(root, { binary: true, onlyVisible: true });
  return new Blob([result], { type: 'model/gltf-binary' });
}

/** Binary STL, rotated from Y-up to Z-up (the usual slicer convention). */
export function exportSTL(raw) {
  const { positions: p, indices: idx } = raw;
  const triCount = idx.length / 3;
  const buffer = new ArrayBuffer(84 + triCount * 50);
  const view = new DataView(buffer);
  const header = 'Forge3D STL, millimetres, Z up';
  for (let i = 0; i < header.length; i++) view.setUint8(i, header.charCodeAt(i));
  view.setUint32(80, triCount, true);
  // (x, y, z) Y-up -> (x, -z, y) Z-up: a +90 degree turn about X.
  let minZ = Infinity;
  for (let i = 1; i < p.length; i += 3) minZ = Math.min(minZ, p[i]);
  const at = (vi) => [p[vi * 3], -p[vi * 3 + 2], p[vi * 3 + 1] - minZ];
  let o = 84;
  for (let t = 0; t < triCount; t++) {
    const a = at(idx[t * 3]), b = at(idx[t * 3 + 1]), c = at(idx[t * 3 + 2]);
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    for (const n of [nx, ny, nz]) { view.setFloat32(o, n, true); o += 4; }
    for (const vtx of [a, b, c]) for (const n of vtx) { view.setFloat32(o, n, true); o += 4; }
    view.setUint16(o, 0, true); o += 2;
  }
  return new Blob([buffer], { type: 'model/stl' });
}
