import { scene3DAssetUrls, type Scene3DId } from './calibration3d';
import { buildNavMeshFromGlbBinary, type NavMesh3D } from './nav3d';

const meshes = new Map<Scene3DId, Promise<NavMesh3D>>();

export function loadNavMesh3D(scene: Scene3DId): Promise<NavMesh3D> {
  const cached = meshes.get(scene);
  if (cached) {
    meshes.delete(scene);
    meshes.set(scene, cached);
    return cached;
  }
  const { navGlbUrl } = scene3DAssetUrls(scene);
  const pending = fetch(navGlbUrl).then(async (response) => {
    if (!response.ok) throw new Error(`3D 导航网格加载失败 (${response.status})`);
    return buildNavMeshFromGlbBinary(await response.arrayBuffer());
  }).catch((error) => {
    if (meshes.get(scene) === pending) meshes.delete(scene);
    throw error;
  });
  meshes.set(scene, pending);
  if (meshes.size > 2) meshes.delete(meshes.keys().next().value!);
  return pending;
}
