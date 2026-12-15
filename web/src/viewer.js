// The 3D preview: orbit / zoom / pan with mouse or touch, wireframe toggle, print-bed grid.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

export class Viewer {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x1b1d22);
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    // Soft studio reflections, so metallic/PBR materials from generators don't render near-black.
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.45;
    pmrem.dispose();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100000);
    this.camera.position.set(150, 120, 200);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.screenSpacePanning = true;

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 0.9));
    const key = new THREE.DirectionalLight(0xffffff, 1.3);
    key.position.set(1, 2, 1.5);
    this.camera.add(key);  // headlight follows the camera
    this.scene.add(this.camera);
    const top = new THREE.DirectionalLight(0xffffff, 0.6);
    top.position.set(0, 1, 0);
    this.scene.add(top);

    this.grid = null;
    this.model = null;
    this.wireframe = false;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    const loop = () => {
      this.rafId = requestAnimationFrame(loop);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    loop();
  }

  resize() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setModel(object, { keepCamera = false } = {}) {
    const oldSpan = this.model ? this.spanOf(this.model) : 0;
    if (this.model) {
      this.scene.remove(this.model);
      this.model.traverse((o) => {
        o.geometry?.dispose();
        for (const m of [].concat(o.material || [])) { for (const k in m) if (m[k]?.isTexture) m[k].dispose(); m.dispose(); }
      });
    }
    this.model = object;
    if (!object) return;
    this.scene.add(object);
    this.applyWireframe();
    const box = new THREE.Box3().setFromObject(object, true);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const span = Math.max(size.x, size.y, size.z, 1);

    if (this.grid) { this.scene.remove(this.grid); this.grid.geometry.dispose(); }
    const cell = span > 400 ? 50 : span > 80 ? 10 : 5;
    const gridSize = Math.ceil((span * 2.2) / cell) * cell;
    this.grid = new THREE.GridHelper(gridSize, gridSize / cell, 0x50545e, 0x30333a);
    this.grid.position.y = box.min.y - 0.01;
    this.scene.add(this.grid);

    // Keep the user's view when switching between similar versions; re-frame if the size changed a lot.
    if (!keepCamera || Math.abs(span - oldSpan) > 0.1 * Math.max(span, oldSpan)) this.frame();
  }

  spanOf(object) {
    const size = new THREE.Box3().setFromObject(object, true).getSize(new THREE.Vector3());
    return Math.max(size.x, size.y, size.z, 1);
  }

  /** Points the camera at the whole model. */
  frame() {
    if (!this.model) return;
    const box = new THREE.Box3().setFromObject(this.model, true);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const span = Math.max(size.x, size.y, size.z, 1);
    {
      const dist = span * 2.1;
      this.controls.target.copy(center);
      this.camera.position.set(center.x + dist * 0.55, center.y + dist * 0.35, center.z + dist * 0.75);
      this.camera.near = span / 1000;
      this.camera.far = span * 100;
      this.camera.updateProjectionMatrix();
      this.controls.update();
    }
  }

  setWireframe(on) { this.wireframe = on; this.applyWireframe(); }

  applyWireframe() {
    this.model?.traverse((o) => { for (const m of [].concat(o.material || [])) m.wireframe = this.wireframe; });
  }

  resetView() { this.frame(); }
}
