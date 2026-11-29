import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { samplePlayerAtTime, type Replay2DPayload, type Vec3 } from '@idv/replay-renderer';
import { buildBoardGeoContext } from '@/lib/board';
import { pidLabel } from '@/lib/format';
import { buildStandaloneMapPayload, MAPS_DATA } from '@/tactical/maps';
import { registerReplayBoard } from '@/tactical/replay-board';
import { computeReplayLink, projectReplayPoint, unprojectReplayPoint } from '@/tactical/replay-link';
import { measureReplay, predictCipherProgress, rescueDeadlines, REPLAY_MEASUREMENT_DEFAULTS } from '@/tactical/replay-measurements';
import { activeHunterSkills } from '@/tactical/replay-skills';
import { normalizedToWorld3D, resolveScene3DId, world3DToNormalized } from '@/tactical/scene3d/calibration3d';
import { buildNavMeshFromGlbBinary, NavMesh3D } from '@/tactical/scene3d/nav3d';
import { findTideLanding3D } from '@/tactical/scene3d/tactical3d';

function load(id: string): Replay2DPayload {
  return JSON.parse(readFileSync(`../backend/data/cache/${id}/replay_2d.json`, 'utf8'));
}

describe('live replay registration', () => {
  it.each(MAPS_DATA.map(map => [map.mapName, map] as const))('uses the atlas for %s', (_, map) => {
    const atlas = buildStandaloneMapPayload(map.mapId);
    const [w, h] = map.mapSize;
    const geo = buildBoardGeoContext(atlas, map.mapId);
    const transform = { s: 1 / (geo.refRect.max_x / w), dihedral: 4 + map.mapId % 4, tx: -18, ty: 34 };
    const rawPos = ([x, y, z]: Vec3): [number, number, number] => {
      const [rx, rz] = unprojectReplayPoint([x * w / geo.refRect.max_x, z * h / geo.refRect.max_z], transform);
      return [rx, y, rz];
    };
    const start = geo.relToWorld(0.35, 0.64, 28);
    const [rx, ry, rz] = rawPos(start);
    const [ox, oz] = unprojectReplayPoint([transform.tx, transform.ty], transform);
    const [ex, ez] = unprojectReplayPoint([transform.tx + transform.s, transform.ty], transform);
    const dx = ex - ox;
    const dz = ez - oz;
    const example = load('6b043c0584b889718112042a').players[0]!;
    const raw: Replay2DPayload = {
      ...atlas, match: { ...atlas.match, match_id: 'native-upload', source: 'uploaded' },
      players: [{ ...example, spawn_pos: [rx, ry, rz] }],
      trajectories: { [example.uid]: [[0, rx, ry, rz, dx, dz, 11, Math.atan2(dx, dz) * 180 / Math.PI, 0]] },
      entities: { ...atlas.entities, ciphers: atlas.entities.ciphers.map(c => ({ ...c, pos: rawPos(c.pos) })) },
      events: [{ id: 1, type: 'skill_cast', t: 0, actor_uid: example.uid, target_uid: null,
        object_uid: null, pos: [rx, ry, rz], floor: '2F', label_zh: '技能', meta: { skill_id: 99 } }],
    };
    const registered = registerReplayBoard(raw, map.mapId)!;
    expect(registered.link.confidence).toBeGreaterThan(0.99);
    expect(registered.link.transform.dihedral).toBe(transform.dihedral);
    expect(registered.payload.world.map_underlay).toEqual(atlas.world.map_underlay);
    const frame = buildBoardGeoContext(registered.payload, map.mapId, 0, true);
    const sample = samplePlayerAtTime(registered.payload.trajectories[example.uid], 0)!;
    expect(frame.worldToRel(sample.pos[0], sample.pos[2]).x).toBeCloseTo(0.35);
    expect(frame.worldToRel(sample.pos[0], sample.pos[2]).y).toBeCloseTo(0.64);
    expect(sample.dir[0]).toBeCloseTo(1);
    expect(sample.dir[1]).toBeCloseTo(0);
    expect(sample.camYawDeg).toBeCloseTo(90);
    expect(registered.payload.events[0]!.pos).toEqual(sample.pos);
    expect(activeHunterSkills(registered.payload, 0)[0]!.pos).toEqual(sample.pos);
    const world = normalizedToWorld3D(map.mapId, 0.35, 0.64);
    expect(world3DToNormalized(map.mapId, world.x, world.z).u).toBeCloseTo(0.35);
  });

  it('aligns every entity, trajectory, and event in the seven actual replay payloads', () => {
    const ids = readdirSync('../backend/data/cache').filter(id => /^[a-f0-9]{24}$/.test(id));
    expect(ids).toHaveLength(7);
    for (const id of ids) {
      const replay = load(id);
      const link = computeReplayLink(replay)!;
      const registered = registerReplayBoard(replay, link.mapId)!;
      const [w, h] = MAPS_DATA[link.mapId]!.mapSize;
      const geo = buildBoardGeoContext(registered.payload, link.mapId, 0, true);
      const check = (a: Vec3, b: Vec3) => {
        const [x, y] = projectReplayPoint([a[0], a[2]], link.transform);
        const pos = geo.relToWorld(x / w, y / h, a[1]);
        pos.forEach((value, i) => expect(b[i]).toBeCloseTo(value, 7));
      };
      const types = ['ciphers', 'chairs', 'chests', 'exit_gates', 'windows', 'pallets'] as const;
      for (const type of types) replay.entities[type].forEach((e, i) => check(e.pos, registered.payload.entities[type][i]!.pos));
      if (replay.entities.hatch) check(replay.entities.hatch.pos, registered.payload.entities.hatch!.pos);
      replay.events.forEach((e, i) => { if (e.pos) check(e.pos, registered.payload.events[i]!.pos!); });
      for (const [uid, samples] of Object.entries(replay.trajectories)) {
        for (const i of [0, Math.floor(samples.length / 2), samples.length - 1]) {
          check(samples[i]!.slice(1, 4) as unknown as Vec3, registered.payload.trajectories[uid]![i]!.slice(1, 4) as unknown as Vec3);
        }
      }
    }
  });
});

describe('native skill and role evidence', () => {
  it('requires matching verified camp and keeps unknown identifiers intact', () => {
    expect(pidLabel(147, 1)).toBe('台球手');
    expect(pidLabel(89, 2)).toBe('杂技演员');
    expect(pidLabel(147, 2)).toBe('PID #147');
    expect(pidLabel(126, 1)).toBe('PID #126');
  });

  it('starts and ends a native entity on the replay clock and supports seeking backwards', () => {
    const replay = load('6b043c0584b889718112042a');
    const entity = replay.events.find(e => e.type === 'skill_cast' && e.meta.entity_type === 1130)!;
    expect(entity.meta.end_t).toBeGreaterThan(entity.t);
    const at = (t: number) => activeHunterSkills(replay, t).find(m => m.id === entity.id);
    expect(at(entity.t - 0.01)).toBeUndefined();
    expect(at(entity.t)).toMatchObject({ label: '主球', persistent: true, pos: entity.pos });
    expect(at(Number(entity.meta.end_t))).toBeUndefined();
    expect(at(entity.t)).toBeDefined();
  });
});

describe('one-click replay measurements', () => {
  it('uses past chair observations and handles empty chairs, zero fixers and progress caps', () => {
    const chair = load('6b043c0584b889718112042a').entities.chairs.find(c => c.hang_intervals.length)!;
    chair.hang_intervals = [{ start_t: 10, end_t: 65, victim_uid: 2, rescued: false,
      progress_curve: [[10, 0], [20, 20], [40, 90]] }];
    expect(rescueDeadlines(chair, 9, 60)).toBeNull();
    expect(rescueDeadlines(chair, 25, 60)).toEqual({ half: 10, full: 35, pct: 30 });
    const otherChair = { ...chair, uid: chair.uid + 1, hang_intervals: [
      { start_t: 70, end_t: 100, victim_uid: 2, rescued: false, progress_curve: [] },
    ] };
    expect(rescueDeadlines(otherChair, 70, 60, [chair, otherChair])).toEqual({ half: 0, full: 30, pct: 50 });
    const params = REPLAY_MEASUREMENT_DEFAULTS;
    expect(predictCipherProgress(40, 0, 25, params)).toBe(40);
    expect(predictCipherProgress(20, 2, 10, params)).toBeGreaterThan(predictCipherProgress(20, 1, 10, params));
    expect(predictCipherProgress(99, 2, 30, params)).toBe(100);
  });

  it.each(readdirSync('../backend/data/cache').filter(id => /^[a-f0-9]{24}$/.test(id)))('measures real replay %s', id => {
    const replay = load(id);
    const link = computeReplayLink(replay)!;
    const scene = resolveScene3DId(link.mapId);
    const mesh = buildNavMeshFromGlbBinary(Uint8Array.from(readFileSync(`public/assets/maps-3d/${scene}.nav.glb`)).buffer);
    const time = 0;
    const options = { survivorUid: replay.players.find(p => p.camp === 2)!.uid,
      chairUid: replay.entities.chairs.find(c => c.floor === '1F')!.uid, mobility: false, manualMobilitySeconds: 0 };
    for (const kind of ['tide', 'rescue', 'cipher', 'chair'] as const) {
      const result = measureReplay(replay, link, mesh, time, kind, REPLAY_MEASUREMENT_DEFAULTS, options);
      expect(result.rows.length, kind + ' ' + result.message).toBeGreaterThan(0);
      expect(result.rows.some(row => row.point), kind).toBe(true);
    }
  });

  it('returns a Tide route within the requested budget', () => {
    const mesh = buildNavMeshFromGlbBinary(Uint8Array.from(readFileSync('public/assets/maps-3d/ordnance_factory1.nav.glb')).buffer);
    const origin = mesh.findNearestWalkable(-1500, 1800, mesh.medianFloorY, 500)!;
    if (!origin) throw new Error('fixture origin must be on the map');
    const result = findTideLanding3D(mesh, origin, [{ pos: origin, floor: origin.floor }], 20, {
      startFloor: origin.floor, speedMps: 3.8, allowVault: false,
    });
    expect(result?.path.totalTimeS).toBeLessThanOrEqual(20);
    expect(result?.clearanceM).toBeGreaterThan(0);
  });

  it('does not bridge a disconnected area to fabricate a Tide route', () => {
    const mesh = new NavMesh3D(Float32Array.from([
      0, 0, 0, 0, 0, 60, 60, 0, 0,
      300, 0, 0, 300, 0, 60, 360, 0, 0,
    ]));
    const landing = findTideLanding3D(mesh, { x: 10, y: 0, z: 10 },
      [{ pos: { x: 310, y: 0, z: 10 }, floor: '1F' }], 20,
      { startFloor: '1F', speedMps: 3.8, allowVault: false });
    expect(landing).toBeNull();
  });
});
