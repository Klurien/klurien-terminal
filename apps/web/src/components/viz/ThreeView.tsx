"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import type { ThreeScene } from "@/lib/viz/types";

const HEIGHT = 280;

function colorFor(ratio: number, diverging = false): THREE.Color {
  const t = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  if (diverging) {
    const neutral = new THREE.Color("#313131");
    return t < 0.5
      ? new THREE.Color("#f0616d").lerp(neutral, t * 2)
      : neutral.lerp(new THREE.Color("#f2f2f2"), (t - 0.5) * 2);
  }
  return new THREE.Color("#242424").lerp(new THREE.Color("#ffffff"), t);
}

function sampleIndices(length: number, limit: number): number[] {
  if (length <= limit) return Array.from({ length }, (_, index) => index);
  const step = (length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => Math.round(index * step));
}

function extentOf(values: Array<number | null>): [number, number] {
  const finite = values.filter(
    (value): value is number => value != null && Number.isFinite(value),
  );
  if (finite.length === 0) return [0, 1];
  const minimum = Math.min(...finite);
  const maximum = Math.max(...finite);
  return minimum === maximum ? [minimum - 1, maximum + 1] : [minimum, maximum];
}

function buildSurface(scene: Extract<ThreeScene, { kind: "surface" }>): THREE.Mesh {
  const xs = sampleIndices(scene.xLabels.length, 48);
  const ys = sampleIndices(scene.yLabels.length, 36);
  const flat = scene.values.flat();
  const [minimum, maximum] = extentOf(flat);
  const geometry = new THREE.PlaneGeometry(9, 6, Math.max(1, xs.length - 1), Math.max(1, ys.length - 1));
  const positions = geometry.attributes.position;
  const colors: number[] = [];
  for (let index = 0; index < positions.count; index += 1) {
    const column = index % xs.length;
    const row = Math.floor(index / xs.length);
    const value = scene.values[ys[row]]?.[xs[column]] ?? null;
    const ratio = value == null ? 0 : (value - minimum) / (maximum - minimum || 1);
    positions.setZ(index, value == null ? 0 : Math.max(0.02, ratio) * 3.2);
    const color = colorFor(ratio, scene.diverging);
    colors.push(color.r, color.g, color.b);
  }
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  const material = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.96,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -1.4;
  return mesh;
}

function buildPoints(scene: Extract<ThreeScene, { kind: "points" }>): THREE.Points {
  const xs = scene.points.map((point) => point.x);
  const ys = scene.points.map((point) => point.y);
  const zs = scene.points.map((point) => point.z);
  const [xMin, xMax] = extentOf(xs);
  const [yMin, yMax] = extentOf(ys);
  const [zMin, zMax] = extentOf(zs);
  const normalize = (value: number, min: number, max: number) =>
    max === min ? 0 : ((value - min) / (max - min)) * 8 - 4;
  const positions: number[] = [];
  const colors: number[] = [];
  for (const point of scene.points) {
    positions.push(
      normalize(point.x, xMin, xMax),
      normalize(point.y, yMin, yMax) * 0.6 + 0.4,
      normalize(point.z, zMin, zMax),
    );
    const color = new THREE.Color(point.color ?? "#f2f2f2");
    colors.push(color.r, color.g, color.b);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  const material = new THREE.PointsMaterial({
    size: 0.14,
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    sizeAttenuation: true,
  });
  return new THREE.Points(geometry, material);
}

function buildBars3d(scene: Extract<ThreeScene, { kind: "bars3d" }>): THREE.InstancedMesh {
  const xs = sampleIndices(scene.xLabels.length, 14);
  const ys = sampleIndices(scene.yLabels.length, 14);
  const flat = scene.values.flat();
  const [minimum, maximum] = extentOf(flat);
  const maxAbs = Math.max(Math.abs(minimum), Math.abs(maximum), 1e-9);
  const geometry = new THREE.BoxGeometry(0.62, 1, 0.62);
  const material = new THREE.MeshLambertMaterial();
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, xs.length * ys.length));
  const matrix = new THREE.Matrix4();
  const color = new THREE.Color();
  let instance = 0;
  for (let row = 0; row < ys.length; row += 1) {
    for (let column = 0; column < xs.length; column += 1) {
      const value = scene.values[ys[row]]?.[xs[column]] ?? 0;
      const height = Math.max(0.05, (Math.abs(value) / maxAbs) * 4);
      matrix.compose(
        new THREE.Vector3(
          (column - (xs.length - 1) / 2) * 0.95,
          height / 2 - 1.4,
          (row - (ys.length - 1) / 2) * 0.95,
        ),
        new THREE.Quaternion(),
        new THREE.Vector3(1, height, 1),
      );
      mesh.setMatrixAt(instance, matrix);
      const ratio = (value - minimum) / (maximum - minimum || 1);
      color.copy(colorFor(ratio, scene.diverging));
      mesh.setColorAt(instance, color);
      instance += 1;
    }
  }
  mesh.count = instance;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

interface ThreeViewProps {
  scene: ThreeScene;
  title: string;
}

/**
 * Lazy three.js adapter for the registry's 3D payloads. It builds one
 * declarative scene, allows orbiting, and disposes every geometry, material
 * and the renderer on unmount.
 */
export default function ThreeView({ scene, title }: ThreeViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      container.textContent = "3D needs WebGL2, which this browser did not provide.";
      return;
    }
    renderer.setPixelRatio(Math.min(1.75, window.devicePixelRatio || 1));
    renderer.setSize(container.clientWidth || 640, HEIGHT, false);
    renderer.domElement.className = "three-canvas";
    container.appendChild(renderer.domElement);

    const threeScene = new THREE.Scene();
    threeScene.background = new THREE.Color("#111111");
    const camera = new THREE.PerspectiveCamera(45, (container.clientWidth || 640) / HEIGHT, 0.1, 200);
    camera.position.set(8, 7.5, 9.5);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0.4, 0);
    controls.minDistance = 3;
    controls.maxDistance = 40;

    threeScene.add(new THREE.AmbientLight(0xffffff, 1.15));
    const keyLight = new THREE.DirectionalLight(0xffffff, 2);
    keyLight.position.set(6, 12, 8);
    threeScene.add(keyLight);
    const rimLight = new THREE.DirectionalLight(0xf2f2f2, 0.7);
    rimLight.position.set(-8, 4, -6);
    threeScene.add(rimLight);

    const grid = new THREE.GridHelper(14, 14, 0x2a2a2a, 0x1c1c1c);
    grid.position.y = -1.45;
    threeScene.add(grid);

    if (scene.kind === "surface") threeScene.add(buildSurface(scene));
    else if (scene.kind === "points") threeScene.add(buildPoints(scene));
    else threeScene.add(buildBars3d(scene));

    let frame = 0;
    const render = () => {
      frame = window.requestAnimationFrame(render);
      controls.update();
      renderer.render(threeScene, camera);
    };
    render();

    const observer = new ResizeObserver(() => {
      const width = container.clientWidth || 640;
      renderer.setSize(width, HEIGHT, false);
      camera.aspect = width / HEIGHT;
      camera.updateProjectionMatrix();
    });
    observer.observe(container);

    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      controls.dispose();
      threeScene.traverse((object) => {
        const disposable = object as THREE.Mesh;
        disposable.geometry?.dispose();
        const material = disposable.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(material)) material.forEach((entry) => entry.dispose());
        else material?.dispose();
      });
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [scene]);

  const axis = (name: string, value: string) => (
    <span>
      {name} · {value}
    </span>
  );

  return (
    <div className="three-view">
      <div
        className="three-canvas-wrap"
        ref={containerRef}
        role="img"
        aria-label={`${title}. Interactive 3D scene; drag to orbit, scroll to zoom.`}
      />
      <div className="three-legend">
        {axis("X", scene.xName)}
        {axis("Y", scene.yName)}
        {axis("Z", scene.zName)}
        <em>drag to orbit · scroll to zoom</em>
      </div>
    </div>
  );
}
