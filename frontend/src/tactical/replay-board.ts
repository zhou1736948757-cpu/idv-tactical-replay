import type { Replay2DPayload, StaticSceneEntity, TrajectorySampleTuple, Vec3 } from '@idv/replay-renderer';
import { buildStandaloneMapPayload, MAPS_DATA, WORLD_UNITS_PER_METER } from './maps';
import { orientReplayVector, projectReplayPoint, replayBoardLink } from './replay-link';
import type { PilMapId } from './types';

/** A display-only projection. API/cache data and replay analysis retain native positions. */
export function registerReplayBoard(replay: Replay2DPayload, mapId: PilMapId) {
  const link = replayBoardLink(replay, mapId);
  if (!link) return null;
  const map = MAPS_DATA[mapId]!;
  const unitsPerPixel = map.widthM * WORLD_UNITS_PER_METER / map.mapSize[0];
  const { transform } = link;
  const position = ([x, y, z]: Vec3): [number, number, number] => {
    const [px, py] = projectReplayPoint([x, z], transform);
    return [px * unitsPerPixel, y, py * unitsPerPixel];
  };
  const direction = ([x, y, z]: Vec3): [number, number, number] => {
    const [dx, dz] = orientReplayVector([x, z], transform.dihedral);
    return [dx, y, dz];
  };
  const track = ([t, x, y, z, dx, dz, speed, yaw, fear]: TrajectorySampleTuple): TrajectorySampleTuple => {
    const [vx, , vz] = direction([dx, 0, dz]);
    const radians = (yaw ?? 0) * Math.PI / 180;
    const [cx, , cz] = direction([Math.sin(radians), 0, Math.cos(radians)]);
    return [t, ...position([x, y, z]), vx, vz, speed * transform.s * unitsPerPixel,
      yaw === null ? null : (Math.atan2(cx, cz) * 180 / Math.PI + 360) % 360, fear];
  };
  const entity = <T extends StaticSceneEntity>(item: T): T =>
    ({ ...item, pos: position(item.pos), dir: direction(item.dir) });
  const atlas = buildStandaloneMapPayload(mapId, {
    includeCiphers: false, includeChairs: false, includeGates: false, includeHatch: false, includeChests: false,
  });
  const { entities } = replay;
  const payload: Replay2DPayload = {
    ...replay,
    world: {
      ...replay.world,
      bounds: { ...atlas.world.bounds, min_y: replay.world.bounds.min_y, max_y: replay.world.bounds.max_y },
      map_underlay: atlas.world.map_underlay,
    },
    players: replay.players.map((p) => ({ ...p, spawn_pos: position(p.spawn_pos) })),
    entities: {
      ciphers: entities.ciphers.map(entity), chairs: entities.chairs.map(entity),
      chests: entities.chests.map(entity), exit_gates: entities.exit_gates.map(entity),
      windows: entities.windows.map(entity), pallets: entities.pallets.map(entity),
      hatch: entities.hatch ? entity(entities.hatch) : null,
    },
    trajectories: Object.fromEntries(Object.entries(replay.trajectories).map(([uid, samples]) => [uid, samples.map(track)])),
    events: replay.events.map((e) => ({ ...e, pos: e.pos ? position(e.pos) : null })),
  };
  return { payload, position, link };
}
