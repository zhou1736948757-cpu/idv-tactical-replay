import { classifyFloor, samplePlayerAtTime, type Replay2DPayload, type ReplayTimelineEvent, type Vec3 } from '@idv/replay-renderer';
import registry from '../../../shared/game-data/hunter-skills.json';

type Style = { label: string; color: string; displaySeconds: number };
const casts: Record<string, Style | undefined> = registry.casts;
const entities: Record<string, Style | undefined> = registry.entities;

export function replaySkillStyle(event: ReplayTimelineEvent, pid: number): Style {
  const entity = typeof event.meta.entity_type === 'number';
  const id = entity ? event.meta.entity_type : event.meta.skill_id;
  const style = (entity ? entities : casts)[`${pid}:${id}`];
  return style ?? {
    ...registry.default,
    label: `${entity ? '技能实体' : '技能'} #${id ?? '?'}`,
  };
}

export interface ReplaySkillMarker {
  id: number;
  pos: Vec3;
  floor: ReturnType<typeof classifyFloor>;
  start: number;
  end: number;
  label: string;
  color: string;
  persistent: boolean;
}

const cache = new WeakMap<Replay2DPayload, ReplaySkillMarker[]>();

export function activeHunterSkills(replay: Replay2DPayload, t: number): ReplaySkillMarker[] {
  let markers = cache.get(replay);
  if (!markers) {
    const hunters = new Map(replay.players.filter(p => p.camp === 1).map(p => [p.uid, p.pid]));
    markers = [];
    for (const e of replay.events) {
      if (e.actor_uid == null || e.type !== 'skill_cast') continue;
      const pid = hunters.get(e.actor_uid);
      if (pid === undefined) continue;
      const entity = typeof e.meta.entity_type === 'number';
      const pos = e.pos ?? (!entity
        ? samplePlayerAtTime(replay.trajectories[e.actor_uid], e.t)?.pos : null);
      if (!pos) continue;
      const style = replaySkillStyle(e, pid);
      const nativeEnd = e.meta.end_t;
      const persistent = entity && typeof nativeEnd === 'number' && nativeEnd >= e.t;
      markers.push({
        id: e.id, pos, floor: e.floor ?? classifyFloor(pos[1]), start: e.t,
        end: persistent ? nativeEnd : e.t + style.displaySeconds,
        label: style.label, color: style.color, persistent,
      });
    }
    cache.set(replay, markers);
  }
  return markers.filter(mark => mark.start <= t && t < mark.end);
}
