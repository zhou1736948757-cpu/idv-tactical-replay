import {
  classifyFloor, samplePlayerAtTime,
  type FloorId, type Replay2DPayload, type ReplayPlayer, type StaticChairEntity, type Vec3,
} from '@idv/replay-renderer';
import defaults from '../../../shared/game-data/replay-measurements.json';
import { MAPS_DATA } from './maps';
import { replayCharacter } from './replay-characters';
import { projectReplayPoint, type ReplayLinkResult } from './replay-link';
import { normalizedToWorld3D } from './scene3d/calibration3d';
import { findPath3D, findTideLanding3D, type Path3DResult } from './scene3d/tactical3d';
import type { NavMesh3D, Vec3Point } from './scene3d/nav3d';

export const REPLAY_MEASUREMENT_DEFAULTS = defaults;
export type ReplayMeasurementParams = typeof defaults;
export type ReplayMeasurementKind = 'tide' | 'rescue' | 'cipher' | 'chair';
export const CHAIR_FACTORS = {
  cipher: '遗产机距离', coverage: '控机覆盖', basement: '地下室', intercept: '外围拦截', gate: '大门距离',
} as const;

interface Location { pos: Vec3Point; floor: FloorId }
interface Row { id: number; label: string; detail: string; path?: Vec3Point[]; point?: Vec3Point }
export interface ReplayMeasurement {
  kind: ReplayMeasurementKind;
  time: number;
  message: string;
  rows: Row[];
}

function roleSpeed(player: ReplayPlayer, params: ReplayMeasurementParams): number {
  const speed = replayCharacter(player.pid, player.camp)?.role.speed;
  return typeof speed === 'number' ? speed : player.camp === 1 ? params.hunterSpeedMps : params.survivorSpeedMps;
}

function lastMatching<T>(values: readonly T[], predicate: (value: T) => boolean): T | undefined {
  for (let i = values.length - 1; i >= 0; i--) {
    if (predicate(values[i]!)) return values[i];
  }
  return undefined;
}

/** Estimate the chair clock using observations at or before the requested instant. */
export function rescueDeadlines(
  chair: StaticChairEntity,
  t: number,
  fullSeconds: number,
  matchChairs: readonly StaticChairEntity[] = [chair],
) {
  const hang = chair.hang_intervals.find(iv => iv.start_t <= t && t < iv.end_t);
  if (!hang) return null;
  const observed = hang.progress_curve.filter(([time]) => time <= t);
  const last = observed.at(-1);
  let rate = 100 / fullSeconds;
  if (last) {
    const prev = lastMatching(observed, ([time, progress]) => time < last[0] && progress < last[1]);
    if (prev) rate = (last[1] - prev[1]) / (last[0] - prev[0]);
  }
  const previous = matchChairs.flatMap(c => c.hang_intervals)
    .filter(iv => iv !== hang && iv.victim_uid === hang.victim_uid && iv.end_t <= hang.start_t)
    .sort((a, b) => b.end_t - a.end_t)[0];
  const priorPct = previous?.progress_curve.at(-1)?.[1] ??
    (previous ? 100 * (previous.end_t - previous.start_t) / fullSeconds : 0);
  const startingPct = priorPct >= 50 ? 50 : 0;
  const [sampleTime, samplePct] = last ?? [hang.start_t, startingPct];
  const pct = Math.min(100, Math.max(0, samplePct + Math.max(0, t - sampleTime) * rate));
  return { half: Math.max(0, (50 - pct) / rate), full: (100 - pct) / rate, pct };
}

export function predictCipherProgress(progress: number, fixers: number, seconds: number, params: ReplayMeasurementParams): number {
  const rate = fixers > 0 ? params.decodePctPerSecond * (1 + (fixers - 1) * params.additionalDecoderMultiplier) : 0;
  return Math.min(100, Math.max(0, progress + Math.max(0, seconds) * rate));
}

export function measureReplay(
  replay: Replay2DPayload,
  link: ReplayLinkResult,
  mesh: NavMesh3D,
  time: number,
  kind: ReplayMeasurementKind,
  params: ReplayMeasurementParams,
  options: { survivorUid: number | null; chairUid: number | null; mobility: boolean; manualMobilitySeconds: number },
): ReplayMeasurement {
  const [w, h] = MAPS_DATA[link.mapId]!.mapSize;
  const locate = ([x, y, z]: Vec3, floor = classifyFloor(y)): Location => {
    const [px, py] = projectReplayPoint([x, z], link.transform);
    const world = normalizedToWorld3D(link.mapId, px / w, py / h);
    return { pos: { ...world, y: mesh.medianFloorY + y }, floor };
  };
  const result = (message: string, rows: Row[] = []): ReplayMeasurement => ({ kind, time, message, rows });
  const running = replay.players.flatMap(player => {
    const sample = samplePlayerAtTime(replay.trajectories[player.uid], time);
    if (!sample || (player.camp === 2 && sample.fearState >= 2)) return [];
    return [{ player, location: locate(sample.pos) }];
  });
  const hunter = running.find(p => p.player.camp === 1);
  const survivors = running.filter(p => p.player.camp === 2);
  const chairs = replay.entities.chairs.map(chair => ({ chair, ...locate(chair.pos, chair.floor) }));
  const ciphers = replay.entities.ciphers.flatMap(cipher => {
    const observed = lastMatching(cipher.progress_curve, ([t]) => t <= time);
    if ((cipher.completed_at != null && cipher.completed_at <= time) || (observed?.[1] ?? 0) >= 100) return [];
    return [{ cipher, progress: observed?.[1] ?? 0, fixers: observed?.[2] ?? 0, ...locate(cipher.pos, cipher.floor) }];
  });
  const route = (from: Location, to: Location, speedMps: number, allowVault = false) =>
    findPath3D(mesh, from.pos, to.pos, {
      speedMps, allowVault, startFloor: from.floor, endFloor: to.floor,
      vaultPenaltySeconds: params.vaultPenaltySeconds,
    });
  const chairName = (chair: StaticChairEntity) => `椅 #${chair.uid} · ${chair.floor}`;
  const cipherName = (cipher: typeof ciphers[number]['cipher']) => `密码机 #${cipher.pos_id ?? cipher.uid}`;
  const secs = (s: number) => `${s.toFixed(1)} 秒`;
  const meters = (m: number) => Number.isFinite(m) ? `${m.toFixed(1)} m` : '无可用路线';
  const pathData = (path: Path3DResult) => ({ path: path.points, point: path.points.at(-1) });

  if (kind === 'tide') {
    const actor = survivors.find(p => p.player.uid === options.survivorUid);
    if (!actor) return result('请选择当前健康或受伤的求生者作为起点。');
    const landing = findTideLanding3D(mesh, actor.location.pos, chairs, params.tideSeconds, {
      startFloor: actor.location.floor, speedMps: roleSpeed(actor.player, params), allowVault: true,
      vaultPenaltySeconds: params.vaultPenaltySeconds,
    });
    if (!landing) return result('当前起点或狂欢之椅缺少所需的导航覆盖，无法计算全椅极值。');
    const nearest = chairs[landing.chairIndex]!.chair;
    return result(`从当前时刻模拟 ${params.tideSeconds} 秒搏命。按导航面候选点的最近椅距离取最大值。`, [{
      id: actor.player.uid, label: actor.player.player_name,
      detail: `到达 ${secs(landing.path.totalTimeS)} · 最近 ${chairName(nearest)} · 估算 ${meters(landing.clearanceM)}`,
      ...pathData(landing.path),
    }]);
  }

  if (kind === 'rescue') {
    const candidatesByChair = chairs.map(c => ({
      ...c, deadline: rescueDeadlines(c.chair, time, params.chairFullSeconds, replay.entities.chairs),
    }));
    const target = candidatesByChair.find(c => c.chair.uid === options.chairUid)
      ?? candidatesByChair.filter(c => c.deadline).sort((a, b) => a.deadline!.full - b.deadline!.full)[0];
    if (!target) return result('当前无人上挂。可先从列表或地图选一把椅子。');
    const { deadline } = target;
    const candidates = survivors.map(({ player, location }) => {
      const path = route(location, target, roleSpeed(player, params));
      const character = replayCharacter(player.pid, 2);
      const saving = options.mobility ? (character?.mobilitySavingSeconds ??
        (options.survivorUid === player.uid ? options.manualMobilitySeconds : 0)) : 0;
      const eta = Math.max(0, path.totalTimeS - saving);
      const finish = eta + params.rescueInteractionSeconds;
      const verdict = deadline ? finish < deadline.half ? '赶得上卡半'
        : finish < deadline.full ? '赶得上卡满' : '预计来不及' : '空椅';
      return { eta, id: player.uid, label: player.player_name, detail: path.reachable
        ? `步行 ${secs(path.totalTimeS)}${saving ? ` · ${character?.mobilitySkill ?? '位移'}情景 ${secs(eta)}` : ''} · ${verdict}`
        : '无可用步行路线', ...pathData(path) };
    }).sort((a, b) => a.eta - b.eta);
    return result(`${chairName(target.chair)}${deadline
      ? ` · 卡半余 ${secs(deadline.half)} · 卡满余 ${secs(deadline.full)} · 救援交互 ${secs(params.rescueInteractionSeconds)}`
      : ' · 当前空椅'}`, candidates);
  }

  if (kind === 'cipher') {
    if (!hunter) return result('该时刻没有可用的监管者位置。');
    const rows = ciphers.map(c => {
      const path = route(hunter.location, c, roleSpeed(hunter.player, params));
      const current = `${c.progress.toFixed(1)}% · ${c.fixers} 人在修`;
      const impact = path.reachable
        ? `到达 ${secs(path.totalTimeS)} · 预计 ${predictCipherProgress(c.progress, c.fixers, path.totalTimeS, params).toFixed(1)}%`
        : '无可用步行路线';
      return { eta: path.totalTimeS, id: c.cipher.uid, label: cipherName(c.cipher), detail: `${current} · ${impact}`, ...pathData(path) };
    }).sort((a, b) => a.eta - b.eta);
    return result(rows.length ? '按当前在修人数持续破译估算，到达时进度封顶 100%。' : '当前没有未完成密码机。', rows);
  }

  const gates = replay.entities.exit_gates.map(g => locate(g.pos, g.floor));
  const decay = (dist: number, scale: number) => Math.max(0, 1 - dist / scale);
  const rows = chairs.map(ch => {
    const distances = ciphers.map(c => ({ ...c, distance: route(ch, c, params.hunterSpeedMps).distanceM }));
    const nearest = Math.min(...distances.map(c => c.distance));
    const coverage = distances.filter(c => c.distance <= params.controlRadiusM).length;
    const gate = Math.min(...gates.map(g => route(ch, g, params.hunterSpeedMps).distanceM));
    const rescuer = Math.min(...survivors.map(s => route(s.location, ch, params.survivorSpeedMps).distanceM));
    const occupied = ch.chair.hang_intervals.some(iv => iv.start_t <= time && time < iv.end_t);
    const factors = {
      cipher: Math.max(0, ...distances.map(c => decay(c.distance, params.controlRadiusM) * (0.5 + 0.5 * c.progress / 100))),
      coverage: coverage / Math.max(1, ciphers.length),
      basement: ch.chair.is_basement ? 1 : 0,
      intercept: Number.isFinite(rescuer) ? 1 - decay(rescuer, params.rescueInterceptRadiusM) : 0,
      gate: Number.isFinite(gate) ? 1 - decay(gate, params.gateDistanceScaleM) : 0,
    };
    const score = (Object.keys(CHAIR_FACTORS) as Array<keyof typeof CHAIR_FACTORS>)
      .reduce((sum, key) => sum + factors[key] * params.chairWeights[key], 0);
    return { score, occupied, id: ch.chair.uid, label: chairName(ch.chair), point: ch.pos,
      detail: `${occupied ? '已占用 · ' : ''}${score.toFixed(1)} 分 · 最近机 ${meters(nearest)} · 覆盖 ${coverage}/${ciphers.length} · ${ch.chair.is_basement ? '地下室' : ch.floor} · 最近救人路线 ${meters(rescuer)} · 最近门 ${meters(gate)} · ${(Object.keys(CHAIR_FACTORS) as Array<keyof typeof CHAIR_FACTORS>).map(key => `${CHAIR_FACTORS[key]} ${(factors[key] * params.chairWeights[key]).toFixed(1)}`).join(' / ')}`,
    };
  }).sort((a, b) => Number(a.occupied) - Number(b.occupied) || b.score - a.score);
  return result(rows.length ? '可用椅优先。外围拦截用最近救援步行距离估算，路线未知的分项记 0。' : '录像没有狂欢之椅坐标。', rows);
}
